//! Server-side "engine start" recording: the hub collects every stream chunk of both channels while a recording runs
//! (independent of any browser), then a worker thread writes a self-contained `.to1r` file and the HTTP side serves it
//! as binary or CSV. See docs/API.md ("Recording").
//!
//! File format TO1R v1 (all integers little endian):
//!   0   b"TO1R" | u16 version (=1) | u16 reserved | u32 header_len | header_len bytes UTF-8 JSON (the file header)
//!   then records until EOF: u8 tag | u32 len | len bytes
//!     tag b'M' (0x4D): JSON, the "stream" meta valid for the chunks that follow: {"type":"stream","seg","from_index","nch",
//!                      "ch":[{zero,cpd,vdiv,on}],"tdiv","sr_nominal",...} + "probe":[p0,p1] + "t_unix"
//!     tag b'C' (0x43): one TO1S stream chunk exactly as on the WebSocket (40 byte header + CH1[n] + CH2[n] if nch=2 [+4 peak])
//!   Volts of a sample = (code - ch[k].zero) / ch[k].cpd * ch[k].vdiv (vdiv already includes the probe factor).
//!   Holes: chunk flag bit0 (SF_GAP) and/or a jump of `index`; every hole is also listed in header.gaps.

use crate::fmt::fmt_g;
use crate::state::HdrCh;
use crate::stream::{StreamChunk, SF_GAP, SF_PEAK, STREAM_HDR_LEN, STREAM_MAGIC};
use serde_json::{json, Value};
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

pub const MAGIC: &[u8; 4] = b"TO1R";
pub const VERSION: u16 = 1;
pub const TAG_META: u8 = b'M';
pub const TAG_CHUNK: u8 = b'C';
/// memory ceiling of one recording (real bytes of samples)
pub const MAX_BYTES: usize = 256 * 1024 * 1024;
pub const MAX_SECS_DEFAULT: f64 = 60.0;
pub const MAX_SECS_LIMIT: f64 = 120.0;
pub const PRE_DEFAULT: f64 = 1.0;
pub const PRE_MAX: f64 = 2.0;
/// files kept in the data dir (oldest are removed after a successful save)
pub const KEEP_FILES: usize = 20;
pub const KEEP_BYTES: u64 = 4 * 1024 * 1024 * 1024;

pub enum RecItem {
    Meta { json: Arc<str>, probe: [i64; 2], t_unix: f64 },
    Chunk(Arc<StreamChunk>),
}

pub struct Rec {
    pub id: String,
    pub owner: u64,
    pub start_unix: f64,
    pub started: Instant,
    pub max_secs: f64,
    pub pre_s: f64,
    pub pre_chunks: usize,
    pub pre_samples: u64,
    pub items: Vec<RecItem>,
    pub bytes: usize,
    pub samples: u64,
    pub chunks: usize,
    pub lost: u64,
    pub gaps: Vec<Value>,
    next: Option<(u32, u64)>,
}

/// copy that holds only the channels on the wire (a one-channel chunk keeps a zero-line CH2 fill server-side)
fn compact(ch: &Arc<StreamChunk>) -> Arc<StreamChunk> {
    if ch.nch >= 2 || ch.c2.is_empty() {
        ch.clone()
    } else {
        let mut c = (**ch).clone();
        c.c2 = Vec::new();
        Arc::new(c)
    }
}

impl Rec {
    pub fn new(id: String, owner: u64, max_secs: f64, pre_s: f64) -> Rec {
        Rec { id, owner, start_unix: crate::stream::wall_time(), started: Instant::now(), max_secs, pre_s, pre_chunks: 0,
            pre_samples: 0, items: vec![], bytes: 0, samples: 0, chunks: 0, lost: 0, gaps: vec![], next: None }
    }

    pub fn push_meta(&mut self, json: Arc<str>, probe: [i64; 2]) {
        self.items.push(RecItem::Meta { json, probe, t_unix: crate::stream::wall_time() });
    }

    pub fn push_chunk(&mut self, ch: &Arc<StreamChunk>, pre: bool) {
        let jump = match self.next {
            Some((seg, next)) if seg == ch.seg && ch.index > next => ch.index - next,
            _ => 0,
        };
        if ch.flags & SF_GAP != 0 || jump > 0 {
            self.lost += jump;
            self.gaps.push(json!({"seg": ch.seg, "index": ch.index, "lost": jump, "t_end": ch.t_end, "flag": ch.flags & SF_GAP != 0}));
        }
        self.next = Some((ch.seg, ch.index + ch.n as u64));
        self.bytes += ch.n * ch.nch as usize + if ch.pk.is_some() { 4 } else { 0 };
        self.samples += ch.n as u64;
        self.chunks += 1;
        if pre {
            self.pre_chunks += 1;
            self.pre_samples += ch.n as u64;
        }
        self.items.push(RecItem::Chunk(compact(ch)));
    }

    pub fn elapsed(&self) -> f64 {
        self.started.elapsed().as_secs_f64()
    }

    /// `Some(reason)` when a limit is reached
    pub fn limit_hit(&self) -> Option<&'static str> {
        if self.bytes >= MAX_BYTES {
            Some("size")
        } else if self.elapsed() >= self.max_secs {
            Some("time")
        } else {
            None
        }
    }

    pub fn status_json(&self) -> Value {
        json!({"on": true, "id": self.id, "owner": self.owner, "elapsed_s": (self.elapsed() * 10.0).round() / 10.0,
               "max_s": self.max_secs, "samples": self.samples, "bytes": self.bytes, "gaps": self.gaps.len(), "lost": self.lost,
               "pre_samples": self.pre_samples, "t_unix": self.start_unix})
    }

    pub fn into_job(self, reason: &str, mock: bool) -> SaveJob {
        let duration = self.elapsed();
        SaveJob { rec: self, reason: reason.to_string(), duration, mock }
    }
}

pub struct SaveJob {
    pub rec: Rec,
    pub reason: String,
    pub duration: f64,
    pub mock: bool,
}

pub struct Saved {
    pub id: String,
    pub path: PathBuf,
    pub file_bytes: u64,
    pub header: Value,
}

/// `rec-YYYYMMDD-HHMMSS` (UTC) from a unix time
pub fn make_id(unix: f64) -> String {
    let secs = unix.max(0.0) as i64;
    let (days, rem) = (secs.div_euclid(86400), secs.rem_euclid(86400));
    // civil from days (Howard Hinnant)
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = z.rem_euclid(146097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("rec-{:04}{:02}{:02}-{:02}{:02}{:02}", y, m, d, rem / 3600, rem % 3600 / 60, rem % 60)
}

pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub fn path_of(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{}.to1r", id))
}

/// free bytes on the filesystem of `dir` (None: unknown)
#[cfg(windows)]
pub fn free_bytes(dir: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetDiskFreeSpaceExW(dir: *const u16, avail: *mut u64, total: *mut u64, free: *mut u64) -> i32;
    }
    let w: Vec<u16> = dir.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut avail = 0u64;
    let ok = unsafe { GetDiskFreeSpaceExW(w.as_ptr(), &mut avail, std::ptr::null_mut(), std::ptr::null_mut()) };
    (ok != 0).then_some(avail)
}

/// free bytes on the filesystem of `dir` (None: unknown)
#[cfg(unix)]
pub fn free_bytes(dir: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(dir.as_os_str().as_bytes()).ok()?;
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut st) } != 0 {
        return None;
    }
    Some(st.f_bavail as u64 * st.f_frsize as u64)
}

fn file_header(job: &SaveJob) -> Value {
    let r = &job.rec;
    let mut nch = 1u8;
    let (mut sr_first, mut sr_last) = (0.0, 0.0);
    let mut segs: Vec<u32> = vec![];
    let mut first_meta = Value::Null;
    let mut pre_s = 0.0;
    let mut ci = 0usize;
    for it in r.items.iter() {
        match it {
            RecItem::Chunk(c) => {
                nch = nch.max(c.nch);
                if sr_first == 0.0 {
                    sr_first = c.sr;
                }
                sr_last = c.sr;
                if !segs.contains(&c.seg) {
                    segs.push(c.seg);
                }
                ci += 1;
                if ci <= r.pre_chunks {
                    pre_s += c.n as f64 / c.sr;
                }
            }
            RecItem::Meta { json, probe, t_unix } => {
                if first_meta.is_null() {
                    first_meta = meta_value(json, *probe, *t_unix);
                }
            }
        }
    }
    json!({"format": "TO1R", "version": VERSION, "id": r.id, "start_unix": r.start_unix, "duration_s": job.duration,
           "end_reason": job.reason, "owner": r.owner, "max_s": r.max_secs, "pre_s_requested": r.pre_s,
           "pre_s": pre_s, "pre_chunks": r.pre_chunks, "pre_samples": r.pre_samples,
           "samples": r.samples, "chunks": r.chunks, "nch": nch, "sr_first": sr_first, "sr_last": sr_last, "segs": segs,
           "n_gaps": r.gaps.len(), "lost_samples": r.lost, "gaps": r.gaps, "meta": first_meta, "mock": job.mock,
           "layout": "after the header: records u8 tag + u32 LE len + payload; 'M' = stream meta JSON (zero/cpd/vdiv/probe per channel), \
'C' = TO1S chunk as on the WebSocket; volts = (code - zero) / cpd * vdiv, vdiv includes the probe; holes = chunk flag bit0 / index jump"})
}

fn meta_value(json: &str, probe: [i64; 2], t_unix: f64) -> Value {
    let mut v: Value = serde_json::from_str(json).unwrap_or(Value::Null);
    if let Some(o) = v.as_object_mut() {
        o.insert("probe".into(), json!(probe));
        o.insert("t_unix".into(), json!(t_unix));
    }
    v
}

fn put_record<W: Write>(w: &mut W, tag: u8, payload: &[u8]) -> std::io::Result<()> {
    w.write_all(&[tag])?;
    w.write_all(&(payload.len() as u32).to_le_bytes())?;
    w.write_all(payload)
}

/// Write `<dir>/<id>.to1r` (via `.part` + fsync + rename). Runs in a worker thread.
pub fn save(dir: &Path, job: &SaveJob) -> std::io::Result<Saved> {
    std::fs::create_dir_all(dir)?;
    let header = file_header(job);
    let hb = header.to_string().into_bytes();
    let path = path_of(dir, &job.rec.id);
    let part = dir.join(format!("{}.to1r.part", job.rec.id));
    let res = (|| -> std::io::Result<u64> {
        let f = std::fs::File::create(&part)?;
        let mut w = BufWriter::with_capacity(1 << 20, f);
        w.write_all(MAGIC)?;
        w.write_all(&VERSION.to_le_bytes())?;
        w.write_all(&[0, 0])?;
        w.write_all(&(hb.len() as u32).to_le_bytes())?;
        w.write_all(&hb)?;
        for it in &job.rec.items {
            match it {
                RecItem::Meta { json, probe, t_unix } => put_record(&mut w, TAG_META, meta_value(json, *probe, *t_unix).to_string().as_bytes())?,
                RecItem::Chunk(c) => put_record(&mut w, TAG_CHUNK, &c.encode())?,
            }
        }
        w.flush()?;
        let f = w.into_inner().map_err(|e| e.into_error())?;
        f.sync_all()?;
        f.metadata().map(|m| m.len())
    })();
    match res {
        Ok(n) => {
            std::fs::rename(&part, &path)?;
            Ok(Saved { id: job.rec.id.clone(), path, file_bytes: n, header })
        }
        Err(e) => {
            let _ = std::fs::remove_file(&part);
            Err(e)
        }
    }
}

/// Remove the oldest recordings beyond KEEP_FILES / KEEP_BYTES (never `keep_id`).
pub fn prune(dir: &Path, keep_id: &str, max_files: usize, max_bytes: u64) {
    let mut v: Vec<(String, PathBuf, u64)> = list_files(dir).into_iter().map(|(id, p, n)| (id, p, n)).collect();
    v.sort_by(|a, b| b.0.cmp(&a.0)); // ids sort by time, newest first
    let (mut n, mut total) = (0usize, 0u64);
    for (id, p, sz) in v {
        n += 1;
        total += sz;
        if id != keep_id && (n > max_files || total > max_bytes) {
            let _ = std::fs::remove_file(p);
        }
    }
}

fn list_files(dir: &Path) -> Vec<(String, PathBuf, u64)> {
    let Ok(rd) = std::fs::read_dir(dir) else { return vec![] };
    rd.filter_map(|e| e.ok())
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            let id = name.strip_suffix(".to1r")?.to_string();
            let sz = e.metadata().ok()?.len();
            valid_id(&id).then(|| (id, e.path(), sz))
        })
        .collect()
}

/// header summaries of the stored recordings, newest first (for /rec/list.json)
pub fn list(dir: &Path) -> Value {
    let mut v = list_files(dir);
    v.sort_by(|a, b| b.0.cmp(&a.0));
    let items: Vec<Value> = v.into_iter().map(|(id, p, sz)| {
        let h = read_header(&p).unwrap_or(Value::Null);
        json!({"id": id, "bytes": sz, "bin": format!("/rec/{}.to1r", id), "csv": format!("/rec/{}.csv", id),
               "start_unix": h["start_unix"], "duration_s": h["duration_s"], "samples": h["samples"], "nch": h["nch"],
               "n_gaps": h["n_gaps"], "lost_samples": h["lost_samples"], "end_reason": h["end_reason"]})
    }).collect();
    json!({"files": items})
}

// ---------------------------------------------------------------- reading
fn read_prefix<R: Read>(r: &mut R) -> std::io::Result<Value> {
    let mut h = [0u8; 12];
    r.read_exact(&mut h)?;
    if &h[..4] != MAGIC {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "not a TO1R file"));
    }
    let ver = u16::from_le_bytes([h[4], h[5]]);
    if ver != VERSION {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, format!("unsupported TO1R version {}", ver)));
    }
    let hl = u32::from_le_bytes([h[8], h[9], h[10], h[11]]) as usize;
    if hl > 16 << 20 {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "header too large"));
    }
    let mut b = vec![0u8; hl];
    r.read_exact(&mut b)?;
    serde_json::from_slice(&b).map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e.to_string()))
}

pub fn read_header(path: &Path) -> std::io::Result<Value> {
    read_prefix(&mut std::fs::File::open(path)?)
}

pub enum Record {
    Meta(Value),
    Chunk(StreamChunk),
}

/// parse a TO1S chunk (inverse of `StreamChunk::encode`); c2 of a one-channel chunk stays empty
pub fn parse_chunk(b: &[u8]) -> Option<StreamChunk> {
    if b.len() < STREAM_HDR_LEN || &b[..4] != STREAM_MAGIC {
        return None;
    }
    let index = u64::from_le_bytes(b[4..12].try_into().ok()?);
    let seg = u32::from_le_bytes(b[12..16].try_into().ok()?);
    let n = u32::from_le_bytes(b[16..20].try_into().ok()?) as usize;
    let flags = b[20];
    let nch = b[21];
    let sr_src = b[22];
    let sr = f64::from_le_bytes(b[24..32].try_into().ok()?);
    let t_end = f64::from_le_bytes(b[32..40].try_into().ok()?);
    let need = STREAM_HDR_LEN + nch as usize * n + if flags & SF_PEAK != 0 { 4 } else { 0 };
    if !(1..=2).contains(&nch) || b.len() != need {
        return None;
    }
    let c1 = b[40..40 + n].to_vec();
    let c2 = if nch >= 2 { b[40 + n..40 + 2 * n].to_vec() } else { vec![] };
    let pk = (flags & SF_PEAK != 0).then(|| { let t = 40 + nch as usize * n; [b[t], b[t + 1], b[t + 2], b[t + 3]] });
    Some(StreamChunk { seg, index, n, flags: flags & !SF_PEAK, sr, sr_src, t_end, c1, c2, nch, pk })
}

/// Visit all records of a file in order; returns the header.
pub fn read_records<R: Read>(r: R, mut f: impl FnMut(Record) -> std::io::Result<()>) -> std::io::Result<Value> {
    let mut r = BufReader::with_capacity(1 << 20, r);
    let header = read_prefix(&mut r)?;
    loop {
        let mut t = [0u8; 5];
        match r.read_exact(&mut t) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(e) => return Err(e),
        }
        let len = u32::from_le_bytes([t[1], t[2], t[3], t[4]]) as usize;
        let mut p = vec![0u8; len];
        r.read_exact(&mut p)?;
        let bad = || std::io::Error::new(std::io::ErrorKind::InvalidData, "bad record");
        match t[0] {
            TAG_META => f(Record::Meta(serde_json::from_slice(&p).map_err(|_| bad())?))?,
            TAG_CHUNK => f(Record::Chunk(parse_chunk(&p).ok_or_else(bad)?))?,
            _ => {} // unknown tag: skipped (forward compatibility)
        }
    }
    Ok(header)
}

// ---------------------------------------------------------------- CSV
fn hdr_from_meta(m: &Value) -> Option<[HdrCh; 2]> {
    let a = m.get("ch")?.as_array()?;
    let one = |i: usize| -> HdrCh {
        match a.get(i) {
            Some(c) => HdrCh { zero: c["zero"].as_f64().unwrap_or(128.0), cpd: c["cpd"].as_f64().unwrap_or(25.0).max(1e-9),
                vdiv: c["vdiv"].as_f64().unwrap_or(1.0), on: c["on"].as_bool().unwrap_or(true) },
            None => HdrCh { zero: 128.0, cpd: 25.0, vdiv: 1.0, on: false },
        }
    };
    Some([one(0), one(1)])
}

/// row limit of the default CSV: a table program still opens it (one row per sample is ~900 MB for 26 s at 1.25 MS/s)
pub const CSV_ROWS: u64 = 100_000;

/// samples behind one row of the default CSV of this file (1 = every sample, the plain columns)
pub fn csv_bucket(h: &Value) -> usize {
    h["samples"].as_u64().unwrap_or(0).div_ceil(CSV_ROWS).max(1) as usize
}

/// codes -> volts of both channels: the text of the CSV columns and the numbers parsed back from it (both CSVs agree)
struct CsvLut {
    text: [Vec<String>; 2],
    volts: [Vec<f64>; 2],
}

impl CsvLut {
    fn new(h: &[HdrCh; 2]) -> CsvLut {
        let text = [crate::frame::volt_lut(&h[0]), crate::frame::volt_lut(&h[1])];
        let volts = [0, 1].map(|k| text[k].iter().map(|s| s.parse().unwrap_or(0.0)).collect());
        CsvLut { text, volts }
    }
}

/// walks the chunks of a recording with their volts table, start time (a hole moves it) and hole flag
fn csv_chunks<R: Read>(r: R, mut f: impl FnMut(&StreamChunk, &CsvLut, f64, bool) -> std::io::Result<()>) -> std::io::Result<()> {
    let mut lut: Option<CsvLut> = None;
    let mut t = 0.0f64;
    let mut next: Option<(u32, u64)> = None;
    read_records(r, |rec| {
        match rec {
            Record::Meta(m) => {
                if let Some(h) = hdr_from_meta(&m) {
                    lut = Some(CsvLut::new(&h));
                }
            }
            Record::Chunk(c) => {
                let l = lut.get_or_insert_with(|| {
                    let h = HdrCh { zero: 128.0, cpd: 25.0, vdiv: 1.0, on: true };
                    CsvLut::new(&[h.clone(), h])
                });
                let mut gap = c.flags & SF_GAP != 0;
                if let Some((seg, nx)) = next {
                    if seg == c.seg && c.index > nx {
                        t += (c.index - nx) as f64 / c.sr;
                        gap = true;
                    }
                }
                f(&c, l, t, gap)?;
                t += c.n as f64 / c.sr;
                next = Some((c.seg, c.index + c.n as u64));
            }
        }
        Ok(())
    })
    .map(|_| ())
}

/// Volts CSV of a recording with every sample, written block by block (called from a blocking thread, never under the hub mutex).
/// Columns: time_s (0 = first stored sample, pre-history included), ch1_V, ch2_V (empty for a one-channel chunk),
/// gap (1 on the first sample after a hole).
pub fn write_csv<R: Read, W: Write>(r: R, out: W) -> std::io::Result<()> {
    let mut w = BufWriter::with_capacity(256 * 1024, out);
    let mut line = String::new();
    csv_chunks(r, |c, l, t0, gap| {
        let dt = 1.0 / c.sr;
        for i in 0..c.n {
            line.clear();
            line.push_str(&fmt_g(t0 + i as f64 * dt, 9));
            line.push(',');
            line.push_str(&l.text[0][c.c1[i] as usize]);
            line.push(',');
            if c.nch >= 2 {
                line.push_str(&l.text[1][c.c2[i] as usize]);
            }
            line.push_str(if gap && i == 0 { ",1\n" } else { ",0\n" });
            w.write_all(line.as_bytes())?;
        }
        Ok(())
    })?;
    w.flush()
}

/// one channel of a row of the light CSV
#[derive(Clone, Copy)]
struct CsvCol {
    n: usize,
    sum: f64,
    min: f64,
    max: f64,
}

const CSV_COL0: CsvCol = CsvCol { n: 0, sum: 0.0, min: f64::INFINITY, max: f64::NEG_INFINITY };

impl CsvCol {
    fn add(&mut self, v: f64) {
        self.n += 1;
        self.sum += v;
        self.widen(v);
    }

    fn widen(&mut self, v: f64) {
        self.min = self.min.min(v);
        self.max = self.max.max(v);
    }

    /// ",mean,min,max" (empty fields for a channel without samples)
    fn push(&self, s: &mut String) {
        if self.n == 0 {
            s.push_str(",,,");
            return;
        }
        for v in [self.sum / self.n as f64, self.min, self.max] {
            s.push(',');
            s.push_str(&fmt_g(v, 5));
        }
    }
}

/// the row of the light CSV being collected
struct CsvRow {
    t: f64,
    n: usize,
    gap: bool,
    col: [CsvCol; 2],
}

impl CsvRow {
    /// writes the row if it holds any sample and starts the next one
    fn write<W: Write>(&mut self, w: &mut W) -> std::io::Result<()> {
        if self.n == 0 {
            return Ok(());
        }
        let mut line = fmt_g(self.t, 9);
        self.col[0].push(&mut line);
        self.col[1].push(&mut line);
        line.push_str(if self.gap { ",1\n" } else { ",0\n" });
        *self = CsvRow { t: 0.0, n: 0, gap: false, col: [CSV_COL0; 2] };
        w.write_all(line.as_bytes())
    }
}

/// Volts CSV with one row per `bucket` samples, small enough for a table program. A hole closes the row.
/// Columns: time_s (first sample of the row), ch1_V (mean), ch1_min_V, ch1_max_V, the same for ch2 (empty for one-channel
/// chunks), gap (1 on the first row after a hole). Device peak bytes widen min/max, as in the to1r.js overview.
pub fn write_csv_light<R: Read, W: Write>(r: R, out: W, bucket: usize) -> std::io::Result<()> {
    let mut w = BufWriter::with_capacity(256 * 1024, out);
    let mut row = CsvRow { t: 0.0, n: 0, gap: false, col: [CSV_COL0; 2] };
    csv_chunks(r, |c, l, t0, gap| {
        if gap {
            row.write(&mut w)?;
            row.gap = true;
        }
        let dt = 1.0 / c.sr;
        for i in 0..c.n {
            if row.n == 0 {
                row.t = t0 + i as f64 * dt;
            }
            row.n += 1;
            row.col[0].add(l.volts[0][c.c1[i] as usize]);
            if c.nch >= 2 {
                row.col[1].add(l.volts[1][c.c2[i] as usize]);
            }
            if let (true, Some(p)) = (i == c.n >> 1, c.pk) {
                for q in 0..c.nch.min(2) as usize {
                    row.col[q].widen(l.volts[q][p[2 * q] as usize]);
                    row.col[q].widen(l.volts[q][p[2 * q + 1] as usize]);
                }
            }
            if row.n >= bucket {
                row.write(&mut w)?;
            }
        }
        Ok(())
    })?;
    row.write(&mut w)?;
    w.flush()
}

/// the CSV preamble (comment lines + column row) from the file header; time zero = recording start; bucket as in write_csv_light (1 = write_csv)
pub fn csv_preamble(h: &Value, bucket: usize) -> String {
    let chs = |k: usize| -> String {
        let c = &h["meta"]["ch"][k];
        let p = h["meta"]["probe"][k].as_i64().unwrap_or(1);
        if c.is_null() { format!("ch{} off", k + 1) } else {
            format!("ch{} vdiv={} zero={} cpd={} probe={}", k + 1, c["vdiv"], c["zero"], c["cpd"], p)
        }
    };
    let id = h["id"].as_str().unwrap_or("");
    let cols = if bucket > 1 {
        format!("# one row = {} samples of each channel: ch*_V is their mean, min/max keep short spikes, time_s is the first sample of the row; every sample: /rec/{}.full.csv\n\
                 time_s,ch1_V,ch1_min_V,ch1_max_V,ch2_V,ch2_min_V,ch2_max_V,gap\n", bucket, id)
    } else {
        "time_s,ch1_V,ch2_V,gap\n".to_string()
    };
    format!("# TO1112 recording id={} start_unix={} duration_s={:.3} samples={} sr={} nch={} gaps={} lost_samples={} end={}\n# {}, {}\n\
             # time_s: 0 = first stored sample, the first {} samples are the pre-history (before the start command); gap=1 marks the first sample after a hole\n{}",
        id, h["start_unix"], h["duration_s"].as_f64().unwrap_or(0.0), h["samples"], h["sr_first"], h["nch"],
        h["n_gaps"], h["lost_samples"], h["end_reason"].as_str().unwrap_or(""), chs(0), chs(1), h["pre_samples"], cols)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chunk(seg: u32, index: u64, n: usize, flags: u8, nch: u8, v1: u8, v2: u8) -> Arc<StreamChunk> {
        Arc::new(StreamChunk { seg, index, n, flags, sr: 1000.0, sr_src: 1, t_end: 1.5e9, c1: vec![v1; n],
            c2: vec![v2; n], nch, pk: None })
    }

    fn meta(nch: usize) -> Arc<str> {
        let all = json!([{"zero": 128.0, "cpd": 25.0, "vdiv": 1.0, "on": true}, {"zero": 100.0, "cpd": 50.0, "vdiv": 2.0, "on": true}]);
        let ch: Vec<Value> = all.as_array().unwrap()[..nch].to_vec();
        json!({"type": "stream", "seg": 1, "from_index": 0, "nch": nch, "ch": ch,
               "tdiv": 0.01, "sr_nominal": 1000.0, "trig_pos": 0.5, "acq": "stream", "stream_tdiv": 0.005}).to_string().into()
    }

    fn sample_rec() -> Rec {
        let mut r = Rec::new("rec-20261029-120000".into(), 7, 60.0, 1.0);
        r.push_meta(meta(2), [1, 10]);
        r.push_chunk(&chunk(1, 100, 50, 0, 2, 140, 110), true);
        r.push_chunk(&chunk(1, 150, 50, 0, 2, 141, 111), false);
        r.push_chunk(&chunk(1, 300, 50, SF_GAP, 2, 142, 112), false); // 100 samples lost
        r
    }

    #[test]
    fn id_from_unix() {
        assert_eq!(make_id(0.0), "rec-19700101-000000");
        assert_eq!(make_id(1_782_734_400.0 + 3661.0), make_id(1_782_734_400.0 + 3661.0));
        assert_eq!(make_id(1_700_000_000.0), "rec-20231114-221320");
        assert!(valid_id(&make_id(1.7e9)) && !valid_id("../x") && !valid_id(""));
    }

    #[test]
    fn gaps_are_accounted() {
        let r = sample_rec();
        assert_eq!(r.gaps.len(), 1);
        assert_eq!(r.lost, 100);
        assert_eq!(r.samples, 150);
        assert_eq!(r.bytes, 300);
        assert_eq!((r.pre_chunks, r.pre_samples), (1, 50));
    }

    #[test]
    fn file_round_trip() {
        let dir = std::env::temp_dir().join(format!("to1r-test-{}-{}", std::process::id(), 1));
        let _ = std::fs::remove_dir_all(&dir);
        let mut r = sample_rec();
        // one-channel chunk: the zero-line CH2 fill is not stored
        r.push_chunk(&chunk(1, 350, 10, 0, 1, 150, 128), false);
        let job = r.into_job("stop", true);
        let saved = save(&dir, &job).unwrap();
        assert!(saved.path.ends_with("rec-20261029-120000.to1r"));
        assert!(!dir.join("rec-20261029-120000.to1r.part").exists());
        let (mut metas, mut chunks) = (vec![], vec![]);
        let h = read_records(std::fs::File::open(&saved.path).unwrap(), |rec| {
            match rec { Record::Meta(m) => metas.push(m), Record::Chunk(c) => chunks.push(c) }
            Ok(())
        }).unwrap();
        assert_eq!(h["format"], "TO1R");
        assert_eq!(h["version"], 1);
        assert_eq!(h["samples"], 160);
        assert_eq!(h["n_gaps"], 1);
        assert_eq!(h["lost_samples"], 100);
        assert_eq!(h["gaps"][0]["lost"], 100);
        assert_eq!(h["end_reason"], "stop");
        assert_eq!(h["meta"]["probe"], json!([1, 10]));
        assert_eq!(h["meta"]["ch"][1]["zero"], 100.0);
        assert_eq!(read_header(&saved.path).unwrap()["id"], "rec-20261029-120000");
        assert_eq!(metas.len(), 1);
        assert_eq!(metas[0]["ch"][1]["vdiv"], 2.0);
        assert_eq!(chunks.len(), 4);
        assert_eq!((chunks[0].seg, chunks[0].index, chunks[0].n, chunks[0].nch), (1, 100, 50, 2));
        assert!(chunks[0].c1.iter().all(|&b| b == 140) && chunks[0].c2.iter().all(|&b| b == 110));
        assert!(chunks[2].flags & SF_GAP != 0 && chunks[2].index == 300);
        assert_eq!((chunks[3].nch, chunks[3].c2.len(), chunks[3].c1.len()), (1, 0, 10));
        // CSV: volts via the stored zero/cpd/vdiv, hole -> gap=1 and a time jump
        let mut csv = vec![];
        write_csv(std::fs::File::open(&saved.path).unwrap(), &mut csv).unwrap();
        let s = String::from_utf8(csv).unwrap();
        let rows: Vec<&str> = s.lines().collect();
        assert_eq!(rows.len(), 160);
        assert_eq!(rows[0], format!("{},{},{},0", fmt_g(0.0, 9), fmt_g(12.0 / 25.0, 5), fmt_g(10.0 / 50.0 * 2.0, 5)));
        assert!(rows[100].ends_with(",1"), "first sample after the hole: {}", rows[100]);
        // 150 samples at 1 kS/s + 100 lost -> t of row 100 = 0.1 + 0.1 (hole)
        assert!(rows[100].starts_with("0.2,"), "{}", rows[100]);
        assert!(rows[159].contains(",,0") || rows[159].ends_with(",0"));
        assert!(rows[159].split(',').nth(2).unwrap().is_empty(), "one-channel chunk: empty CH2");
        let pre = csv_preamble(&h, 1);
        assert!(pre.ends_with("time_s,ch1_V,ch2_V,gap\n") && pre.contains("probe=10"), "{}", pre);
        // light CSV: a hole closes the row, the one-channel tail keeps only CH1 in its own samples
        let mut csv = vec![];
        write_csv_light(std::fs::File::open(&saved.path).unwrap(), &mut csv, 40).unwrap();
        let s = String::from_utf8(csv).unwrap();
        let rows: Vec<Vec<&str>> = s.lines().map(|l| l.split(',').collect()).collect();
        assert_eq!(rows.len(), 5, "{}", s);
        assert_eq!(rows.iter().map(|r| r[7]).collect::<Vec<_>>(), ["0", "0", "0", "1", "0"], "{}", s);
        assert_eq!(rows[1][0], fmt_g(0.04, 9));
        assert!(rows[3][0].starts_with("0.2"), "{}", s);
        assert_eq!(rows[0][1..4], [fmt_g(12.0 / 25.0, 5), fmt_g(12.0 / 25.0, 5), fmt_g(12.0 / 25.0, 5)]);
        assert_eq!(rows[0][4], fmt_g(10.0 / 50.0 * 2.0, 5));
        let pre = csv_preamble(&h, 40);
        assert!(pre.ends_with("time_s,ch1_V,ch1_min_V,ch1_max_V,ch2_V,ch2_min_V,ch2_max_V,gap\n") && pre.contains("one row = 40 samples"), "{}", pre);
        assert_eq!(csv_bucket(&h), 1);
        assert_eq!(csv_bucket(&json!({"samples": 34052356u64})), 341);
        // listing
        let l = list(&dir);
        assert_eq!(l["files"][0]["id"], "rec-20261029-120000");
        assert_eq!(l["files"][0]["n_gaps"], 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn light_csv_row_keeps_spikes() {
        let mut c = CSV_COL0;
        for v in [1.0, 1.0, 1.0, 5.0] {
            c.add(v);
        }
        let mut row = CsvRow { t: 0.5, n: 4, gap: false, col: [c, CSV_COL0] };
        let mut out = vec![];
        row.write(&mut out).unwrap();
        row.write(&mut out).unwrap(); // nothing left: no second row
        assert_eq!(String::from_utf8(out).unwrap(), "0.5,2,1,5,,,,0\n");
    }

    #[test]
    fn bad_files_are_rejected() {
        assert!(read_records(&b"XXXX\x01\0\0\0\0\0\0\0"[..], |_| Ok(())).is_err());
        let mut v = b"TO1R".to_vec();
        v.extend_from_slice(&[9, 0, 0, 0, 2, 0, 0, 0, b'{', b'}']);
        assert!(read_records(&v[..], |_| Ok(())).is_err(), "future version");
        assert!(parse_chunk(b"TO1S").is_none());
    }

    #[test]
    fn prune_keeps_newest() {
        let dir = std::env::temp_dir().join(format!("to1r-prune-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        for i in 0..5 {
            std::fs::write(dir.join(format!("rec-2026102{}-000000.to1r", i)), b"x").unwrap();
        }
        prune(&dir, "rec-20261024-000000", 2, u64::MAX);
        let mut left: Vec<String> = list_files(&dir).into_iter().map(|x| x.0).collect();
        left.sort();
        assert_eq!(left, vec!["rec-20261023-000000", "rec-20261024-000000"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn limits() {
        let mut r = Rec::new("x".into(), 1, 60.0, 0.0);
        assert!(r.limit_hit().is_none());
        r.bytes = MAX_BYTES;
        assert_eq!(r.limit_hit(), Some("size"));
        let r2 = Rec::new("x".into(), 1, 0.0, 0.0);
        assert_eq!(r2.limit_hit(), Some("time"));
    }
}
