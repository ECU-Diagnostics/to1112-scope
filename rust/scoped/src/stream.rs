//! Continuous G streaming: chunk format, daemon G reply parsing, rate estimator and
//! StreamSession (port of the "stream" section of scoped.py).

use crate::state::{Cfg, HdrCh, NCH};
use serde_json::json;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;

// ---------------------------------------------------------------- runtime options
// Process-wide, switchable at runtime (WS command `stream_opts`, CLI, env). Defaults keep the
// measured behaviour (28.10): G polling; one channel read at up to 1 MS/s (tmcd 2*NMAX per lane).
/// GS push streaming instead of G polling (off: on hardware it hung the link, power cycle needed)
pub static PUSH: AtomicBool = AtomicBool::new(false);
/// when only one channel is read (`C 1`/`C 2`) allow a higher stream rate
pub static SINGLE: AtomicBool = AtomicBool::new(true);
/// ask the daemon for the FPGA's hardware min/max regs (0x15..0x18) with every G chunk (`GP 1`) and carry them to
/// the browser (TO1S flag SF_PEAK): shows narrow glitches that fall between stream samples. Off by default.
pub static PEAK: AtomicBool = AtomicBool::new(false);
/// set by the hub while acq.mode == "peak": the stream then asks for the HW min/max trailer like with PEAK, so "Пик"
/// on a slow (stream) timebase shows glitches between the samples. Not a user option.
pub static PEAK_MODE: AtomicBool = AtomicBool::new(false);
/// EXPERIMENT (off): in stream mode with acq.mode == "peak" also write W 01 6D55 (FPGA peak detector). Whether the G ring then
/// holds min/max pairs per decimation interval and at what time scale is NOT verified on hardware; see docs/reports/peak.md.
pub static PEAK_REG: AtomicBool = AtomicBool::new(false);
/// `GS <min> <ms>`: chunk when >= min samples are ready, or after ms with >= 1
pub static GS_MIN: AtomicU32 = AtomicU32::new(1000);
pub static GS_MS: AtomicU32 = AtomicU32::new(20);
/// daemon RAM stream buffer (`GB <n>`): 0 off, 1 on, 2 on + real-time drain thread. Daemons without GB answer ERR
/// and keep reading the FPGA ring per G (~33 ms of slack at 2.5 MS/s).
pub static RAM: AtomicU32 = AtomicU32::new(1);
/// stream rate ceiling with one channel read (f64 bits), S/s delivered
pub static SINGLE_SR: AtomicU64 = AtomicU64::new(0x4143_12D0_0000_0000); // 2.5e6 (29.10 day, daemon with GB Z 30696 + the screen
// mirror): 210 s x1.000, GB fillmax 36 KB, no overflow. Before GB Z 30696 2.5M filled GB after ~55 s and 2.4e6 was the default;
// the old "2M stalls to x0.4" was the host waiting 5 s for a zero-length packet, not the rate

/// stream rate ceiling with two channels read (f64 bits), S/s per channel delivered
pub static DUAL_SR: AtomicU64 = AtomicU64::new(0x4133_12D0_0000_0000); // 1.25e6 (29.10 night): 150 s with no gap, GB under 20 KB.
// The device tops out at ~2.5 MB/s: 1.39M x2 gives x0.85 and 1.56M x2 x0.61 (GB full)

pub fn single_sr() -> f64 {
    f64::from_bits(SINGLE_SR.load(Ordering::Relaxed))
}

pub fn dual_sr() -> f64 {
    f64::from_bits(DUAL_SR.load(Ordering::Relaxed))
}

pub fn opts_json() -> serde_json::Value {
    json!({"push": PUSH.load(Ordering::Relaxed), "peak": PEAK.load(Ordering::Relaxed), "peak_mode": PEAK_MODE.load(Ordering::Relaxed), "peak_reg": PEAK_REG.load(Ordering::Relaxed), "single": SINGLE.load(Ordering::Relaxed),
           "gs_min": GS_MIN.load(Ordering::Relaxed), "gs_ms": GS_MS.load(Ordering::Relaxed),
           "single_sr": single_sr(), "dual_sr": dual_sr(), "ram": RAM.load(Ordering::Relaxed)})
}

/// Pseudo command for the `Ask` callback: read the next reply without writing a command
/// (a pushed GS chunk).
pub const READ_ONLY: &str = "\u{1}READ";
/// daemon sample ring (fpga.rs RING): header ptr is a position in it
pub const RING_LEN: i64 = 0x14000;
/// replies to drain after GX before giving up
const DRAIN_MAX: usize = 64;

pub const STREAM_TDIV: f64 = 5e-3;
/// G rate / frame-mode timebase formula, used until the estimator has 2 s of data. 27.10 logs showed
/// the ring pointer at 2x the formula, read as 2x the rate; it is the interleaved ring (2 units per
/// sample of a lane, as in frames): the daemon reading 1 unit/sample sent each step twice as long,
/// its second half one ring turn old (29.10, 1 kHz square read as 2 kHz). The daemon now reads at fstep.
pub const STREAM_NOMINAL_X: f64 = 1.0;
pub const STREAM_MAGIC: &[u8; 4] = b"TO1S";
pub const STREAM_HDR_LEN: usize = 40;
pub const G_HDR_LEN: usize = 16;
pub const G_MAX: usize = 5000;
/// `GB Z n`: samples per lane the host asks for in one GB-mode G reply (tmcd BB_ZMAX = 30696 since 29.10 night)
pub const G_ZN: usize = 30696;
/// BB_ZMAX of the daemons before 29.10 night: `GB Z` above it answers ERR, the host retries with this cap
pub const G_ZN_OLD: usize = 16000;
/// tmcd's usb_tmc gadget hands a reply out in 10240-byte messages; a part-filled last message costs a whole USB round
/// (29.10: 1ch 2.5M with n=16000 = 10240 + 5776 -> x0.82 and the GB overflowing; n=10216 -> x0.97, 0 gaps)
pub const TMC_MSG: usize = 10240;
/// read size for stream replies: 3 whole TMC messages (30720 bytes), plus headroom
pub const G_READ_MAX: usize = 32768;
/// largest n (<= zmax) whose reply incl. the peak trailer fills whole TMC messages and fits G_READ_MAX:
/// zmax G_ZN -> 1 lane 30696, 2 lanes 15348 (3 msgs); G_ZN_OLD -> 1 lane 10216 (1 msg), 2 lanes 15348
pub fn g_zn_for(lanes: usize, zmax: usize) -> usize {
    let per = |k: usize| (k * TMC_MSG - G_HDR_LEN - G_PK_LEN) / lanes;
    (1..).take_while(|&k| k * TMC_MSG <= G_READ_MAX).map(per).take_while(|&n| n <= zmax).last().unwrap_or(G_MAX)
}
pub const SF_GAP: u8 = 1;
pub const SF_REARM: u8 = 2;
pub const SF_RESUME: u8 = 4;
/// chunk carries a 4-byte trailer after CH2: CH1 min, CH1 max, CH2 min, CH2 max (HW codes between the samples)
pub const SF_PEAK: u8 = 8;
/// daemon G reply: flags bit3 = 8-byte trailer (regs 0x15..0x18, u16 LE) after the lanes
pub const G_FLAG_PK: u8 = 8;
pub const G_PK_LEN: usize = 8;
/// per-client stream queue (bytes of samples); 16 MiB = ~6 s at the maximum dual-channel rate (audit 05 #7)
pub const STREAM_QLIMIT: usize = 16 * 1024 * 1024;
pub const STREAM_MERGE: usize = 65536;

#[derive(Clone, Debug)]
pub struct StreamChunk {
    pub seg: u32,
    pub index: u64,
    pub n: usize,
    pub flags: u8,
    pub sr: f64,
    pub sr_src: u8,
    pub t_end: f64,
    pub c1: Vec<u8>,
    /// kept as zero-line fill when `nch` is 1 (server-side consumers index both channels); not sent
    pub c2: Vec<u8>,
    /// channels on the wire: 1 = CH1 only (CH2 not read), 2 = CH1 + CH2
    pub nch: u8,
    /// HW min/max codes between the samples [c1 min, c1 max, c2 min, c2 max] (PEAK option)
    pub pk: Option<[u8; 4]>,
}

impl StreamChunk {
    pub fn encode(&self) -> Vec<u8> {
        let mut v = Vec::with_capacity(STREAM_HDR_LEN + self.nch as usize * self.n + 4);
        v.extend_from_slice(STREAM_MAGIC);
        v.extend_from_slice(&self.index.to_le_bytes());
        v.extend_from_slice(&self.seg.to_le_bytes());
        v.extend_from_slice(&(self.n as u32).to_le_bytes());
        v.push(if self.pk.is_some() { self.flags | SF_PEAK } else { self.flags & !SF_PEAK });
        v.push(self.nch);
        v.push(self.sr_src);
        v.push(0);
        v.extend_from_slice(&self.sr.to_le_bytes());
        v.extend_from_slice(&self.t_end.to_le_bytes());
        v.extend_from_slice(&self.c1);
        if self.nch >= 2 {
            v.extend_from_slice(&self.c2);
        }
        if let Some(p) = &self.pk {
            v.extend_from_slice(p);
        }
        v
    }
    pub fn follows(&self, prev: &StreamChunk) -> bool {
        prev.seg == self.seg && prev.index + prev.n as u64 == self.index
    }
    /// chunks with min/max stay separate: the trailer describes one G interval
    pub fn can_merge(&self, nxt: &StreamChunk) -> bool {
        self.pk.is_none() && nxt.pk.is_none()
    }
    pub fn merged(&self, nxt: &StreamChunk) -> StreamChunk {
        let mut c1 = self.c1.clone();
        c1.extend_from_slice(&nxt.c1);
        let mut c2 = self.c2.clone();
        c2.extend_from_slice(&nxt.c2);
        StreamChunk {
            seg: self.seg, index: self.index, n: self.n + nxt.n, flags: self.flags | nxt.flags,
            sr: nxt.sr, sr_src: nxt.sr_src, t_end: nxt.t_end, c1, c2, nch: self.nch.max(nxt.nch), pk: None,
        }
    }
}

pub struct GReply {
    pub ptr: u32,
    pub flags: u8,
    pub c1: Vec<u8>,
    pub c2: Vec<u8>,
    /// regs 0x15..0x18 when the daemon appended them (GP 1)
    pub pk: Option<[u16; 4]>,
}

pub fn parse_g(r: &[u8], fill: [u8; 2]) -> Option<GReply> {
    if r.len() < G_HDR_LEN || &r[..4] != b"TO1G" {
        return None;
    }
    let ptr = u32::from_le_bytes([r[4], r[5], r[6], r[7]]);
    let n = u16::from_le_bytes([r[8], r[9]]) as usize;
    let flags = r[10];
    // one lane (`C 1`/`C 2`) may carry up to 2*G_MAX samples (tmcd: same out buffer)
    let lanes = if r[11] & 0x0F == 2 { 2 } else { 1 };
    if n > G_ZN || n * lanes > 2 * G_ZN {
        return None;
    }
    let [c1, c2] = crate::frame::unpack(&r[G_HDR_LEN..], n, r[11], fill)?;
    let mut pk = None;
    let at = G_HDR_LEN + nl_of(r[11]) * n;
    if flags & G_FLAG_PK != 0 && r.len() >= at + G_PK_LEN {
        pk = Some([0, 1, 2, 3].map(|i| u16::from_le_bytes([r[at + 2 * i], r[at + 2 * i + 1]])));
    }
    Some(GReply { ptr, flags, c1, c2, pk })
}

/// full length of a G reply from its header (None: not a G reply). tmcd's usb_tmc gadget hands a large GB Z reply
/// over in 10240-byte TMC messages, so the host must keep reading until this many bytes are in.
pub fn g_total_len(r: &[u8]) -> Option<usize> {
    if r.len() < G_HDR_LEN || &r[..4] != b"TO1G" {
        return None;
    }
    let n = u16::from_le_bytes([r[8], r[9]]) as usize;
    let pk = if r[10] & G_FLAG_PK != 0 { G_PK_LEN } else { 0 };
    Some(G_HDR_LEN + nl_of(r[11]) * n + pk)
}

fn nl_of(b11: u8) -> usize {
    (b11 & 0x0F) as usize
}

pub fn build_g(ptr: u64, flags: u8, c1: &[u8], c2: &[u8]) -> Vec<u8> {
    build_g_pk(ptr, flags, c1, c2, None)
}

/// like build_g, with the daemon's optional min/max trailer (flag bit3 + 4 regs u16 LE)
pub fn build_g_pk(ptr: u64, flags: u8, c1: &[u8], c2: &[u8], pk: Option<[u16; 4]>) -> Vec<u8> {
    let mut v = Vec::with_capacity(G_HDR_LEN + c1.len() + c2.len() + G_PK_LEN);
    v.extend_from_slice(b"TO1G");
    v.extend_from_slice(&((ptr & 0xFFFF_FFFF) as u32).to_le_bytes());
    v.extend_from_slice(&(c1.len() as u16).to_le_bytes());
    v.push(if pk.is_some() { flags | G_FLAG_PK } else { flags });
    v.push(2);
    v.extend_from_slice(&0u16.to_le_bytes());
    v.extend_from_slice(&0u16.to_le_bytes());
    v.extend_from_slice(c1);
    v.extend_from_slice(c2);
    if let Some(p) = pk {
        for r in p {
            v.extend_from_slice(&r.to_le_bytes());
        }
    }
    v
}

// ---------------------------------------------------------------- rate estimator
pub struct RateEstimator {
    pts: VecDeque<(f64, u64)>,
    cum: u64,
    held: Option<f64>,
}

impl RateEstimator {
    const MIN_SPAN: f64 = 2.0;
    const MAX_SPAN: f64 = 8.0;
    pub fn new() -> Self {
        RateEstimator { pts: VecDeque::new(), cum: 0, held: None }
    }
    pub fn reset(&mut self) {
        *self = Self::new();
    }
    pub fn gap(&mut self) {
        self.pts.clear();
    }
    pub fn add(&mut self, t: f64, n: u64) {
        self.cum += n;
        // n arrived before t: the first chunk only opens the span, counting it would inflate the rate
        if self.pts.is_empty() {
            self.pts.push_back((t, self.cum));
            return;
        }
        self.pts.push_back((t, self.cum));
        while self.pts.len() > 2 && t - self.pts[1].0 >= Self::MAX_SPAN {
            self.pts.pop_front();
        }
        let (t0, c0) = self.pts[0];
        if t - t0 >= Self::MIN_SPAN {
            self.held = Some((self.cum - c0) as f64 / (t - t0));
        }
    }
    pub fn rate(&self) -> Option<f64> {
        self.held
    }
}

// ---------------------------------------------------------------- session
pub enum StreamItem {
    Meta { json: String, ch: [HdrCh; 2] },
    Chunk(Arc<StreamChunk>),
}

pub trait StreamSink {
    fn post_stream(&mut self, item: StreamItem);
}

#[derive(Debug)]
pub enum StreamErr {
    Unsupported(String),
    Io(String),
}

impl std::fmt::Display for StreamErr {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        match self {
            StreamErr::Unsupported(s) | StreamErr::Io(s) => write!(f, "{}", s),
        }
    }
}

pub type Ask<'a> = &'a mut dyn FnMut(&str) -> Result<Vec<u8>, String>;
pub type Clock = Arc<dyn Fn() -> f64 + Send + Sync>;

pub fn mono_clock() -> Clock {
    let t0 = std::time::Instant::now();
    Arc::new(move || t0.elapsed().as_secs_f64() + 1000.0)
}

pub fn wall_time() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0)
}

pub struct StreamSession {
    pub seg: u32,
    pub index: u64,
    pub active: bool,
    pub tkey: Option<(f64, f64)>,
    mkey: Option<String>,
    pub paused_at: Option<f64>,
    pend: u8,
    est: RateEstimator,
    last_t: f64,
    /// start of the last G round trip (poll period is start-to-start)
    poll_t0: f64,
    sr_nom: f64,
    next_log: f64,
    bad: u32,
    gnd: [Option<u8>; 2],
    /// channels sent to the browser for the current segment (see `stream_nch`)
    nch: u8,
    /// zero-line codes for channels the daemon left out (C mask)
    fill: [u8; 2],
    pub rate_factor: Option<f64>,
    mono: Clock,
    /// daemon is in GS push mode (chunks arrive without requests)
    pushing: bool,
    /// header ptr of the last chunk (gap detection in push mode)
    last_ptr: Option<u32>,
    push_strikes: u32,
    /// GP 1 was sent to the daemon (it forgets it on restart: link_lost clears)
    peak_on: bool,
    /// GB Z n last sent to the daemon (None: unknown, link_lost clears)
    zn_on: Option<usize>,
    /// GB mode last sent to the daemon (None: unknown, link_lost clears)
    ram_on: Option<u32>,
    /// test/override of the global PUSH flag
    pub push_override: Option<bool>,
    /// test/override of the global PEAK flag
    pub peak_override: Option<bool>,
    /// the pause was caused by a lost link (not by STOP): `resume` then marks a gap
    link_gap: bool,
}

/// Channels on the wire: the daemon reads CH shown + trigger source (see `UsbReader::sync_chm`). Only when that is
/// CH1 alone is a lone lane sent (the browser indexes lane k as CH k+1); otherwise both, CH2 as zero-line fill.
pub fn stream_nch(m: &crate::state::Meta) -> u8 {
    let only_ch1 = !m.hdr_ch[1].on && m.source != 1;
    if only_ch1 { 1 } else { NCH as u8 }
}

fn tkey(cfg: &Cfg) -> (f64, f64) {
    (cfg.meta.sr, cfg.meta.tdiv)
}

fn mkey(cfg: &Cfg) -> String {
    format!("{:?}{:?}", cfg.meta.hdr_ch, cfg.meta.trig_pos)
}

/// seconds between the starts of two G polls at `sr` samples/s per lane (70% of the daemon cap)
pub fn poll_period(sr: f64) -> f64 {
    (40.0 / sr).max(0.010).min(0.05).min(3500.0 / sr)
}

impl StreamSession {
    pub fn new(mono: Clock) -> Self {
        StreamSession {
            seg: 0, index: 0, active: false, tkey: None, mkey: None, paused_at: None, pend: 0,
            est: RateEstimator::new(), last_t: 0.0, poll_t0: 0.0, sr_nom: 1.0, next_log: 0.0, bad: 0, gnd: [None, None], nch: NCH as u8, fill: [128, 128],
            rate_factor: None, mono, pushing: false, last_ptr: None, push_strikes: 0, peak_on: false, ram_on: None, zn_on: None, push_override: None, peak_override: None, link_gap: false,
        }
    }

    pub fn pushing(&self) -> bool {
        self.pushing
    }

    fn peak_wanted(&self) -> bool {
        self.peak_override.unwrap_or_else(|| PEAK.load(Ordering::Relaxed) || PEAK_MODE.load(Ordering::Relaxed))
    }

    fn push_wanted(&self) -> bool {
        self.push_override.unwrap_or_else(|| PUSH.load(Ordering::Relaxed))
    }

    fn push_off(&mut self, why: &str) {
        crate::warn_!("stream push disabled, back to G polling: {}", why);
        if self.push_override.is_some() {
            self.push_override = Some(false);
        } else {
            PUSH.store(false, Ordering::Relaxed);
        }
    }

    /// USB link reset / reconnect / resync / bad G replies: the daemon's push state is unknown (any command ends it).
    /// The segment is KEPT: the session is paused like on STOP and `step` resumes it in the same seg with `index`
    /// advanced by the elapsed time and SF_GAP|SF_RESUME (the browser then keeps its history and marks a hole).
    /// A new seg starts only if the timebase or channel set really changed (checked in `step`).
    pub fn link_lost(&mut self) {
        self.reset_push();
        if self.active {
            if self.paused_at.is_none() {
                self.paused_at = Some((self.mono)());
            }
            self.link_gap = true;
        }
    }

    /// Leaving stream mode (frame mode) or a hard reset: the next stream start is a new segment.
    pub fn hard_reset(&mut self) {
        self.reset_push();
        self.deactivate();
    }

    fn reset_push(&mut self) {
        self.pushing = false;
        self.peak_on = false;
        self.ram_on = None;
        self.zn_on = None;
        self.last_ptr = None;
        self.bad = 0;
    }

    pub fn timebase_matches(&self, cfg: &Cfg) -> bool {
        self.tkey == Some(tkey(cfg))
    }

    pub fn deactivate(&mut self) {
        self.active = false;
        self.paused_at = None;
        self.link_gap = false;
    }

    /// (sr, src): src 0 nominal, 1 measured, 2 pinned
    pub fn rate(&self) -> (f64, u8) {
        if let Some(f) = self.rate_factor {
            return (self.sr_nom * f, 2);
        }
        match self.est.rate() {
            Some(r) if r != 0.0 => (r, 1),
            _ => (self.sr_nom * STREAM_NOMINAL_X, 0),
        }
    }

    pub fn pause(&mut self) {
        if self.active && self.paused_at.is_none() {
            self.paused_at = Some((self.mono)());
        }
    }

    fn post_meta(&mut self, cfg: &Cfg, sink: &mut dyn StreamSink) {
        let m = &cfg.meta;
        self.mkey = Some(mkey(cfg));
        self.fill = crate::frame::zero_fill(m);
        self.gnd = [0, 1].map(|k| if m.ch[k].sw_gnd { Some(((m.ch[k].zero + 0.5) as i64 & 0xFF) as u8) } else { None });
        self.nch = stream_nch(m);
        let nch = self.nch as usize;
        let chs: Vec<serde_json::Value> = m.hdr_ch.iter().take(nch).map(|c| c.to_json()).collect();
        // m.sr is the register-side rate; G delivers STREAM_NOMINAL_X times it (see `rate`)
        let j = json!({"type": "stream", "seg": self.seg, "from_index": self.index, "nch": nch,
                       "ch": chs, "tdiv": m.tdiv, "sr_nominal": m.sr * STREAM_NOMINAL_X,
                       "trig_pos": m.trig_pos, "acq": m.acq, "stream_tdiv": STREAM_TDIV});
        sink.post_stream(StreamItem::Meta { json: j.to_string(), ch: m.hdr_ch.clone() });
    }

    /// switch the daemon's RAM buffer to the wanted mode (before a G R, which then starts it clean)
    fn sync_ram(&mut self, nch: u8, ask: &mut Ask) -> Result<(), StreamErr> {
        let want = RAM.load(Ordering::Relaxed);
        let zn = g_zn_for(nch as usize, G_ZN);
        if self.ram_on != Some(want) || (want != 0 && self.zn_on != Some(zn)) {
            let r = ask(&format!("GB {}", want)).map_err(StreamErr::Io)?;
            if !r.starts_with(b"GB") {
                crate::warn_!("stream: daemon has no GB command ({:?})", String::from_utf8_lossy(&r[..r.len().min(24)]));
            } else if want != 0 {
                // large replies (fewer USB requests); a daemon before 29.10 night caps n at 16000, an old one has no
                // GB Z at all (ERR: keep the 5000-sample replies, quietly)
                let mut z = ask(&format!("GB Z {}", zn)).map_err(StreamErr::Io)?;
                let old = g_zn_for(nch as usize, G_ZN_OLD);
                if !z.starts_with(b"GBZ") && old != zn {
                    z = ask(&format!("GB Z {}", old)).map_err(StreamErr::Io)?;
                }
                if !z.starts_with(b"GBZ") {
                    crate::debug_!("stream: daemon has no GB Z ({:?})", String::from_utf8_lossy(&z[..z.len().min(24)]));
                }
                self.zn_on = Some(zn);
            }
            self.ram_on = Some(want);
        }
        Ok(())
    }

    fn begin(&mut self, cfg: &Cfg, mut ask: Ask, sink: &mut dyn StreamSink) -> Result<(), StreamErr> {
        self.sync_ram(stream_nch(&cfg.meta), &mut ask)?;
        let r = ask("G R").map_err(StreamErr::Io)?;
        if parse_g(&r, [0, 0]).is_none() {
            return Err(StreamErr::Unsupported(format!("{:?}", &r[..r.len().min(16)])));
        }
        self.seg += 1;
        self.index = 0;
        self.last_ptr = None;
        self.est.reset();
        self.pend = 0;
        self.sr_nom = cfg.meta.sr;
        self.tkey = Some(tkey(cfg));
        self.paused_at = None;
        self.link_gap = false;
        self.last_t = (self.mono)();
        self.active = true;
        crate::info!("stream seg {}: tdiv={} nominal sr={} S/s", self.seg, crate::fmt::fmt_g6(cfg.meta.tdiv),
            crate::fmt::fmt_g6(self.sr_nom));
        self.post_meta(cfg, sink);
        Ok(())
    }

    fn resume(&mut self, cfg: &Cfg, mut ask: Ask, sink: &mut dyn StreamSink) -> Result<(), StreamErr> {
        self.sync_ram(stream_nch(&cfg.meta), &mut ask)?;
        let r = ask("G R").map_err(StreamErr::Io)?;
        if parse_g(&r, [0, 0]).is_none() {
            return Err(StreamErr::Unsupported(format!("{:?}", &r[..r.len().min(16)])));
        }
        let now = (self.mono)();
        let (sr, _) = self.rate();
        let paused = self.paused_at.unwrap_or(now);
        self.index += (sr * (now - paused).max(0.0)) as u64;
        self.paused_at = None;
        self.last_ptr = None;
        self.pend |= SF_RESUME;
        if self.link_gap {
            self.pend |= SF_GAP;
            self.link_gap = false;
        }
        self.bad = 0;
        self.est.gap();
        self.last_t = now;
        self.post_meta(cfg, sink);
        Ok(())
    }

    /// One G round trip; posts a chunk. Returns number of samples.
    pub fn poll(&mut self, ask: Ask, sink: &mut dyn StreamSink) -> Result<usize, StreamErr> {
        self.poll_t0 = (self.mono)();
        let want = self.peak_wanted();
        if want != self.peak_on {
            // an old daemon answers ERR: the trailer then never arrives, nothing else changes
            let r = ask(if want { "GP 1" } else { "GP 0" }).map_err(StreamErr::Io)?;
            if want && !r.starts_with(b"GP") {
                crate::warn_!("stream peak: daemon has no GP command ({:?})", String::from_utf8_lossy(&r[..r.len().min(24)]));
            }
            self.peak_on = want;
        }
        let reply = ask("G").map_err(StreamErr::Io)?;
        self.on_reply(&reply, false, sink)
    }

    /// Handle one TO1G reply (polled or pushed); posts a chunk.
    fn on_reply(&mut self, reply: &[u8], push: bool, sink: &mut dyn StreamSink) -> Result<usize, StreamErr> {
        let g = parse_g(reply, self.fill);
        let t = (self.mono)();
        let Some(g) = g else {
            self.bad += 1;
            if self.bad >= 3 {
                return Err(StreamErr::Unsupported("bad G reply".into()));
            }
            return Ok(0);
        };
        self.bad = 0;
        let (mut c1, mut c2) = (g.c1, g.c2);
        let n = c1.len();
        let (sr, _) = self.rate();
        if let Some(z) = self.gnd[0] {
            c1 = vec![z; n];
        }
        if let Some(z) = self.gnd[1] {
            c2 = vec![z; n];
        }
        let mut f = self.pend;
        self.pend = 0;
        // time-based estimate of what was missed (G overrun)
        let est = ((sr * (t - self.last_t)) as i64 - n as i64).max(0);
        let mut lost = 0i64;
        if push {
            // pushed chunks: the ring position says exactly what was skipped (restart after a command,
            // daemon-side overrun); the time estimate only bounds it (ptr may jump after re-arm)
            if let Some(lp) = self.last_ptr {
                let start = (g.ptr as i64 - n as i64).rem_euclid(RING_LEN);
                let skipped = (start - lp as i64).rem_euclid(RING_LEN);
                if skipped > 0 {
                    lost = if skipped <= est * 3 / 2 + 2000 { skipped } else { est };
                }
                if g.flags & 1 != 0 && est > lost + RING_LEN / 2 {
                    lost += (est - lost) / RING_LEN * RING_LEN; // whole ring turns
                }
            } else if g.flags & 1 != 0 {
                lost = est;
            }
        } else if g.flags & 1 != 0 {
            lost = est;
        }
        self.last_ptr = Some(g.ptr);
        if lost > 0 || g.flags & 1 != 0 {
            self.index += lost as u64;
            f |= SF_GAP;
            self.est.gap();
            crate::debug_!("stream gap: ~{} samples lost", lost);
        }
        if g.flags & 2 != 0 {
            f |= SF_REARM;
            self.est.gap();
        }
        self.last_t = t;
        if n == 0 {
            self.pend = f;
            return Ok(0);
        }
        self.est.add(t, n as u64);
        let (sr, src) = self.rate();
        // CH1 = core 0 (reg 0x15), CH2 = core 3 (reg 0x18); hi byte = max, lo byte = min
        let pk = g.pk.filter(|_| self.peak_wanted()).map(|r| [r[0] as u8, (r[0] >> 8) as u8, r[3] as u8, (r[3] >> 8) as u8]);
        let ch = StreamChunk { seg: self.seg, index: self.index, n, flags: f, sr, sr_src: src, t_end: wall_time(), c1, c2, nch: self.nch, pk };
        self.index += n as u64;
        sink.post_stream(StreamItem::Chunk(Arc::new(ch)));
        if t >= self.next_log {
            self.next_log = t + 5.0;
            let m = self.est.rate();
            crate::info!("stream rate: nominal {} S/s, measured {}{}", crate::fmt::fmt_g(self.sr_nom, 4),
                match m {
                    Some(m) if m != 0.0 => format!("{} S/s (x{:.3})", crate::fmt::fmt_g(m, 4), m / self.sr_nom),
                    _ => "n/a (<2 s)".to_string(),
                },
                match self.rate_factor { Some(f) => format!(", pinned x{}", crate::fmt::fmt_g6(f)), None => String::new() });
        }
        Ok(n)
    }

    /// Switch the daemon to GS push. Falls back to G (and turns PUSH off) when it does not know GS.
    fn start_push(&mut self, ask: Ask, sink: &mut dyn StreamSink) -> Result<(), StreamErr> {
        let cmd = format!("GS {} {}", GS_MIN.load(Ordering::Relaxed), GS_MS.load(Ordering::Relaxed));
        let r = ask(&cmd).map_err(StreamErr::Io)?;
        if !r.starts_with(b"TO1G") {
            self.push_off(&format!("GS -> {:?}", String::from_utf8_lossy(&r[..r.len().min(24)])));
            return Ok(());
        }
        self.pushing = true;
        self.on_reply(&r, true, sink)?; // first chunk (usually n=0): sets last_ptr, accounts the restart gap
        crate::info!("stream: GS push on ({})", cmd);
        Ok(())
    }

    /// Leave push mode: GX, drain what is already in the gadget (posted as data when `post`), until the GX
    /// acknowledge, then one G for the samples up to now.
    pub fn stop_push(&mut self, ask: Ask, sink: &mut dyn StreamSink, post: bool) -> Result<(), StreamErr> {
        if !self.pushing {
            return Ok(());
        }
        self.pushing = false;
        let mut r = ask("GX").map_err(StreamErr::Io)?;
        let mut acked = false;
        for _ in 0..DRAIN_MAX {
            if r.starts_with(b"GX") {
                acked = true;
                break;
            }
            if r.starts_with(b"TO1G") {
                if post {
                    let _ = self.on_reply(&r, true, sink);
                }
            } else {
                crate::info!("stream: dropped stray reply while stopping push ({} bytes)", r.len());
            }
            r = ask(READ_ONLY).map_err(StreamErr::Io)?;
        }
        self.bad = 0;
        if !acked {
            self.last_ptr = None;
            return Err(StreamErr::Io("GX not acknowledged".into()));
        }
        if post {
            self.poll(ask, sink)?;
        } else {
            self.last_ptr = None;
        }
        Ok(())
    }

    fn poll_push(&mut self, ask: Ask, sink: &mut dyn StreamSink) -> Result<usize, StreamErr> {
        let r = match ask(READ_ONLY) {
            Ok(r) => r,
            Err(e) => {
                self.pushing = false;
                self.push_strikes += 1;
                if self.push_strikes >= 2 {
                    self.push_off(&format!("push read failed twice: {}", e));
                }
                return Err(StreamErr::Io(format!("push read: {}", e)));
            }
        };
        if !r.starts_with(b"TO1G") {
            self.pushing = false;
            self.push_off(&format!("non-chunk reply while pushing: {:?}", String::from_utf8_lossy(&r[..r.len().min(24)])));
            return Err(StreamErr::Io("push stream broken".into()));
        }
        match self.on_reply(&r, true, sink) {
            Ok(n) => {
                if self.push_strikes > 0 && n > 0 {
                    self.push_strikes = 0;
                }
                Ok(n)
            }
            Err(_) => {
                self.pushing = false;
                self.push_off("unparsable pushed chunks");
                Err(StreamErr::Io("push stream broken".into()))
            }
        }
    }

    /// Start/resume/retag as needed, poll once. Returns seconds to wait before the next poll
    /// (0 in push mode: the next chunk is read straight away).
    pub fn step(&mut self, cfg: &Cfg, ask: Ask, sink: &mut dyn StreamSink) -> Result<f64, StreamErr> {
        let want = self.push_wanted();
        if self.pushing && !want {
            self.stop_push(&mut *ask, sink, true)?;
        }
        if !self.active || self.tkey != Some(tkey(cfg)) || self.nch != stream_nch(&cfg.meta) {
            self.stop_push(&mut *ask, sink, self.active && self.paused_at.is_none())?;
            self.begin(cfg, &mut *ask, sink)?;
        } else if self.paused_at.is_some() {
            self.stop_push(&mut *ask, sink, false)?;
            self.resume(cfg, &mut *ask, sink)?;
        } else if self.mkey.as_deref() != Some(mkey(cfg).as_str()) {
            self.post_meta(cfg, sink);
        }
        if want && self.push_wanted() {
            if !self.pushing {
                self.start_push(&mut *ask, sink)?;
            }
            if self.pushing {
                self.poll_push(&mut *ask, sink)?;
                return Ok(0.0);
            }
        }
        self.poll(&mut *ask, sink)?;
        let (sr, _) = self.rate();
        // start-to-start: the round trip (3.7-6.4 ms) counts against the period, otherwise the
        // cycle is round trip + period and at 500k x 2 lanes the daemon's 5000-sample cap overflows
        Ok((poll_period(sr) - ((self.mono)() - self.poll_t0)).max(0.0))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{ChanMeta, Meta};
    use std::sync::Mutex;

    #[test]
    fn first_chunk_does_not_inflate_the_rate() {
        for n in [1000u64, 15348, 30696] {
            let (mut e, sr) = (RateEstimator::new(), 1_250_000.0);
            let mut t = 1.0;
            for _ in 0..(3.0 * sr / n as f64) as usize {
                e.add(t, n);
                t += n as f64 / sr;
            }
            let r = e.rate().unwrap();
            assert!((r / sr - 1.0).abs() < 1e-3, "n {}: {}", n, r);
        }
    }

    #[test]
    fn gb_z_fills_whole_tmc_messages() {
        assert_eq!(g_zn_for(1, G_ZN), 30696);
        assert_eq!(g_zn_for(2, G_ZN), 15348);
        assert_eq!(g_zn_for(1, G_ZN_OLD), 10216);
        assert_eq!(g_zn_for(2, G_ZN_OLD), 15348);
        for zmax in [G_ZN, G_ZN_OLD] {
            for lanes in [1, 2] {
                let n = g_zn_for(lanes, zmax);
                let len = G_HDR_LEN + lanes * n + G_PK_LEN;
                assert!(n <= zmax && len <= G_READ_MAX, "lanes {} n {} len {}", lanes, n, len);
                assert!((TMC_MSG - len % TMC_MSG) % TMC_MSG < lanes, "last message not full: len {}", len);
            }
        }
    }

    struct Sink(Vec<StreamItem>);
    impl StreamSink for Sink {
        fn post_stream(&mut self, item: StreamItem) {
            self.0.push(item);
        }
    }

    fn mkcfg(sr: f64, tdiv: f64, vdiv0: f64) -> Cfg {
        let h = |v: f64| HdrCh { zero: 128.0, cpd: 25.0, vdiv: v, on: true };
        let cm = ChanMeta { zero: 128.0, cpd: 25.0, vdiv: 1.0, coupling: "DC".into(), rid: 10, bwlimit: false,
            sw_gnd: false, range: "1V" };
        Cfg { id: 1, groups: vec![], run: true, meta: Meta {
            sr, tdiv, stream: true, trig_pos: 0.5, ch: [cm.clone(), cm], hdr_ch: [h(vdiv0), h(1.0)],
            acq: "normal".into(), avg_n: 16, ch1x2: None, source: 0, slope: "rise".into(), level: 0.0, level_code: 0.0, sig: String::new() } }
    }

    #[test]
    fn poll_period_is_start_to_start() {
        assert!((poll_period(500e3) - 0.007).abs() < 1e-9);
        assert!((poll_period(1e3) - 0.04).abs() < 1e-9);
        let clock = Arc::new(Mutex::new(100.0f64));
        let (c2, c3) = (clock.clone(), clock.clone());
        let mut s = StreamSession::new(Arc::new(move || *c2.lock().unwrap()));
        let mut sink = Sink(vec![]);
        let cfg = mkcfg(500e3, 0.05, 1.0);
        let mut ask = move |cmd: &str| -> Result<Vec<u8>, String> {
            if cmd == "G R" { return Ok(build_g(0, 0, &[], &[])); }
            if cmd.starts_with("GB") { return Ok(b"GB 1".to_vec()); }
            *c3.lock().unwrap() += 0.0064; // 6.4 ms round trip
            Ok(build_g(0, 0, &vec![1u8; 3000], &vec![2u8; 3000]))
        };
        s.step(&cfg, &mut ask, &mut sink).unwrap(); // begin
        let d = s.step(&cfg, &mut ask, &mut sink).unwrap();
        assert!(d < 0.001, "round trip already longer than the period: wait {}", d);
        // fast round trip: wait only the remainder
        let mut ask2 = { let c = clock.clone(); move |_: &str| -> Result<Vec<u8>, String> {
            *c.lock().unwrap() += 0.002;
            Ok(build_g(0, 0, &vec![1u8; 1000], &vec![2u8; 1000])) } };
        let d = s.step(&cfg, &mut ask2, &mut sink).unwrap();
        assert!((d - (poll_period(500e3) - 0.002)).abs() < 1e-6, "wait {}", d); // nominal = effective sr
    }

    fn chunk_of(sink: &Sink, k: usize) -> Arc<StreamChunk> {
        sink.0.iter().filter_map(|i| match i { StreamItem::Chunk(c) => Some(c.clone()), _ => None }).nth(k).unwrap()
    }

    #[test]
    fn link_loss_keeps_the_segment_and_marks_a_gap() {
        let clock = Arc::new(Mutex::new(100.0f64));
        let c2 = clock.clone();
        let mut s = StreamSession::new(Arc::new(move || *c2.lock().unwrap()));
        let mut sink = Sink(vec![]);
        let mut ask = |cmd: &str| -> Result<Vec<u8>, String> {
            if cmd == "G R" { return Ok(build_g(0, 0, &[], &[])); }
            if cmd.starts_with("GB") { return Ok(b"GB 1".to_vec()); }
            Ok(build_g(0, 0, &vec![1u8; 100], &vec![2u8; 100]))
        };
        let cfg = mkcfg(1e6, 0.05, 1.0);
        s.step(&cfg, &mut ask, &mut sink).unwrap(); // begin + chunk 0
        s.step(&cfg, &mut ask, &mut sink).unwrap(); // chunk 1
        let seg = s.seg;
        let c1 = chunk_of(&sink, 1);
        assert_eq!(seg, 1);
        // USB timeout -> resync -> link_lost; 0.5 s later the link is back
        s.link_lost();
        *clock.lock().unwrap() += 0.5;
        s.step(&cfg, &mut ask, &mut sink).unwrap();
        assert_eq!(s.seg, seg, "same timebase: the segment (browser history) must survive a link loss");
        let c2 = chunk_of(&sink, 2);
        assert_eq!(c2.seg, seg);
        assert!(c2.flags & SF_GAP != 0 && c2.flags & SF_RESUME != 0, "flags {}", c2.flags);
        // index advanced by ~sr * 0.5 s
        let jump = c2.index as i64 - (c1.index + c1.n as u64) as i64;
        assert!((jump - 500_000).abs() < 10_000, "jump {}", jump);
        // three bad G replies in a row (Unsupported) also keep the segment
        let mut bad = |cmd: &str| -> Result<Vec<u8>, String> {
            if cmd == "G R" { return Ok(build_g(0, 0, &[], &[])); }
            Ok(b"garbage".to_vec())
        };
        let mut errs = 0;
        for _ in 0..3 {
            if matches!(s.step(&cfg, &mut bad, &mut sink), Err(StreamErr::Unsupported(_))) { errs += 1; }
        }
        assert_eq!(errs, 1);
        s.link_lost(); // what device.rs does on Unsupported
        *clock.lock().unwrap() += 0.1;
        s.step(&cfg, &mut ask, &mut sink).unwrap();
        assert_eq!(s.seg, seg);
        // a real change of the timebase is a new segment
        s.link_lost();
        let other = mkcfg(0.5e6, 0.1, 1.0);
        s.step(&other, &mut ask, &mut sink).unwrap();
        assert_eq!(s.seg, seg + 1);
        // leaving stream mode (hard reset) also starts a new segment
        s.hard_reset();
        s.step(&other, &mut ask, &mut sink).unwrap();
        assert_eq!(s.seg, seg + 2);
    }

    #[test]
    fn ch2_off_sends_one_channel_and_switching_starts_a_segment() {
        let clock = Arc::new(Mutex::new(100.0f64));
        let c2 = clock.clone();
        let mut s = StreamSession::new(Arc::new(move || *c2.lock().unwrap()));
        let mut sink = Sink(vec![]);
        let mut ask = |cmd: &str| -> Result<Vec<u8>, String> {
            if cmd == "G R" { return Ok(build_g(0, 0, &[], &[])); }
            if cmd.starts_with("GB") { return Ok(b"GB 1".to_vec()); }
            Ok(build_g(0, 0, &vec![1u8; 100], &vec![2u8; 100]))
        };
        let mut one = mkcfg(1.25e6, 0.05, 1.0);
        one.meta.hdr_ch[1].on = false;
        s.step(&one, &mut ask, &mut sink).unwrap();
        s.step(&one, &mut ask, &mut sink).unwrap();
        let metas: Vec<serde_json::Value> = sink.0.iter().filter_map(|i| match i {
            StreamItem::Meta { json, .. } => Some(serde_json::from_str(json).unwrap()), _ => None }).collect();
        assert_eq!(metas.len(), 1);
        assert_eq!(metas[0]["nch"], 1);
        assert_eq!(metas[0]["ch"].as_array().unwrap().len(), 1);
        // the nominal is the register rate, same as the chunk rate before the estimate exists
        assert_eq!(metas[0]["sr_nominal"], 1.25e6);
        let ch = match sink.0.last().unwrap() { StreamItem::Chunk(c) => c.clone(), _ => panic!() };
        assert_eq!(ch.sr, 1.25e6);
        let v = ch.encode();
        assert_eq!(v[21], 1);
        assert_eq!(v.len(), STREAM_HDR_LEN + 100);
        assert!(v[STREAM_HDR_LEN..].iter().all(|&b| b == 1));
        // CH2 on again mid-stream: new segment with both channels
        let two = mkcfg(0.625e6, 0.05, 1.0);
        let seg = s.seg;
        s.step(&two, &mut ask, &mut sink).unwrap();
        assert_eq!(s.seg, seg + 1);
        let ch = match sink.0.last().unwrap() { StreamItem::Chunk(c) => c.clone(), _ => panic!() };
        assert_eq!(ch.encode()[21], 2);
        assert_eq!(ch.encode().len(), STREAM_HDR_LEN + 200);
        // same tkey but channel set changed: still a new segment
        let mut one2 = mkcfg(0.625e6, 0.05, 1.0);
        one2.meta.hdr_ch[1].on = false;
        s.step(&one2, &mut ask, &mut sink).unwrap();
        assert_eq!(s.seg, seg + 2);
        // CH2 off but it is the trigger source: both lanes are read, so both are sent
        let mut trg = mkcfg(0.625e6, 0.05, 1.0);
        trg.meta.hdr_ch[1].on = false;
        trg.meta.source = 1;
        assert_eq!(stream_nch(&trg.meta), 2);
        // only CH2 shown: lane order matters, keep two
        let mut c2only = mkcfg(0.625e6, 0.05, 1.0);
        c2only.meta.hdr_ch[0].on = false;
        assert_eq!(stream_nch(&c2only.meta), 2);
    }

    #[test]
    fn session_overrun_resume_and_pins() {
        let clock = Arc::new(Mutex::new(100.0f64));
        let c2 = clock.clone();
        let mut s = StreamSession::new(Arc::new(move || *c2.lock().unwrap()));
        let mut sink = Sink(vec![]);
        let replies: Arc<Mutex<VecDeque<Vec<u8>>>> = Arc::new(Mutex::new(VecDeque::new()));
        let g = |n: usize, fl: u8| build_g(0, fl, &vec![100u8; n], &vec![150u8; n]);
        let r2 = replies.clone();
        let mut ask = move |cmd: &str| -> Result<Vec<u8>, String> {
            if cmd.starts_with("GB") { return Ok(b"GB 1".to_vec()); }
            if cmd == "G R" { Ok(build_g(0, 0, &[], &[])) } else { Ok(r2.lock().unwrap().pop_front().unwrap()) }
        };
        let cfg = mkcfg(8000.0, 0.05, 1.0);
        replies.lock().unwrap().push_back(g(160, 0));
        s.step(&cfg, &mut ask, &mut sink).unwrap();
        assert!(matches!(sink.0[0], StreamItem::Meta { .. }) && matches!(sink.0[1], StreamItem::Chunk(_)));
        let last = |s: &Sink| match s.0.last().unwrap() { StreamItem::Chunk(c) => c.clone(), _ => panic!() };
        assert_eq!(last(&sink).index, 0);
        assert_eq!(last(&sink).sr_src, 0);
        for _ in 0..300 {
            *clock.lock().unwrap() += 0.01;
            replies.lock().unwrap().push_back(g(160, 0));
            s.step(&cfg, &mut ask, &mut sink).unwrap();
        }
        let l = last(&sink);
        assert!(l.sr_src == 1 && (l.sr / 16000.0 - 1.0).abs() < 0.01, "{}", l.sr);
        assert_eq!(l.index + l.n as u64, 160 * 301);
        *clock.lock().unwrap() += 0.5;
        replies.lock().unwrap().push_back(g(5000, 1));
        s.step(&cfg, &mut ask, &mut sink).unwrap();
        let o = last(&sink);
        assert!(o.flags & 1 != 0 && ((o.index - 160 * 301) as i64 - 3000).abs() < 200, "{}", o.index);
        let end = o.index + o.n as u64;
        s.pause();
        *clock.lock().unwrap() += 2.0;
        replies.lock().unwrap().push_back(g(160, 0));
        s.step(&cfg, &mut ask, &mut sink).unwrap();
        let r = last(&sink);
        assert!(r.flags & 4 != 0 && ((r.index - end) as i64 - 32000).abs() < 400, "{}", r.index - end);
        let cfg2 = mkcfg(8000.0, 0.05, 2.0);
        *clock.lock().unwrap() += 0.01;
        replies.lock().unwrap().push_back(g(160, 0));
        s.step(&cfg2, &mut ask, &mut sink).unwrap();
        let metas: Vec<&String> = sink.0.iter().filter_map(|i| match i { StreamItem::Meta { json, .. } => Some(json), _ => None }).collect();
        let m0: serde_json::Value = serde_json::from_str(metas[0]).unwrap();
        let ml: serde_json::Value = serde_json::from_str(metas[metas.len() - 1]).unwrap();
        assert_eq!(m0["seg"], ml["seg"]);
        assert_eq!(ml["ch"][0]["vdiv"], 2.0);
        s.rate_factor = Some(2.5);
        *clock.lock().unwrap() += 0.01;
        replies.lock().unwrap().push_back(g(160, 0));
        s.step(&cfg, &mut ask, &mut sink).unwrap();
        let p = last(&sink);
        assert!(p.sr_src == 2 && p.sr == 20000.0);
    }

    #[test]
    fn parse_g_single_lane_takes_twice_the_samples() {
        let mut r = build_g(7, 0, &vec![9u8; G_ZN], &[]);
        r[11] = 1 | 1 << 4; // one lane, CH1
        let g = parse_g(&r, [1, 2]).unwrap();
        assert_eq!(g.c1.len(), G_ZN);
        assert!(g.c2.iter().all(|&v| v == 2));
        let r3 = build_g(7, 0, &vec![9u8; G_ZN], &vec![9u8; G_ZN]);
        assert_eq!(parse_g(&r3, [0, 0]).unwrap().c2.len(), G_ZN, "GB Z: two lanes of G_ZN");
        let r2 = build_g(7, 0, &vec![9u8; G_ZN + 1], &vec![9u8; G_ZN + 1]);
        assert!(parse_g(&r2, [0, 0]).is_none(), "above the daemon's BB_ZMAX");
    }

    // ------------------------------------------------------------ HW min/max trailer (PEAK)
    #[test]
    fn parse_g_reads_the_peak_trailer_and_old_replies_have_none() {
        let r = build_g_pk(7, 0, &[1, 2, 3], &[4, 5, 6], Some([0xF010, 0, 0, 0xE820]));
        assert_eq!(r.len(), G_HDR_LEN + 6 + G_PK_LEN);
        let g = parse_g(&r, [0, 0]).unwrap();
        assert_eq!(g.c1, vec![1, 2, 3]);
        assert_eq!(g.pk, Some([0xF010, 0, 0, 0xE820]));
        assert_eq!(parse_g(&build_g(7, 0, &[1], &[2]), [0, 0]).unwrap().pk, None);
        // flag set but trailer cut off: samples still parse
        let cut = &r[..r.len() - 3];
        assert_eq!(parse_g(cut, [0, 0]).unwrap().pk, None);
    }

    #[test]
    fn chunk_encode_carries_the_peak_trailer_only_with_the_flag() {
        let mut c = StreamChunk { seg: 1, index: 0, n: 2, flags: 0, sr: 1.0, sr_src: 0, t_end: 0.0,
            c1: vec![1, 2], c2: vec![3, 4], nch: 2, pk: None };
        let v = c.encode();
        assert_eq!(v.len(), STREAM_HDR_LEN + 4);
        assert_eq!(v[20] & SF_PEAK, 0);
        c.pk = Some([10, 20, 30, 40]);
        let v = c.encode();
        assert_eq!(v.len(), STREAM_HDR_LEN + 8);
        assert_eq!(v[20] & SF_PEAK, SF_PEAK);
        assert_eq!(&v[STREAM_HDR_LEN + 4..], &[10, 20, 30, 40]);
        assert!(!c.can_merge(&c));
    }

    #[test]
    fn peak_option_sends_gp_once_and_chunks_carry_hw_extremes() {
        let mut r = Rig::new();
        r.s.push_override = Some(false);
        r.s.peak_override = Some(true);
        r.ring.spike = 40;
        for _ in 0..4 {
            r.advance(0.02);
            r.step().unwrap();
        }
        r.s.peak_override = Some(false);
        r.advance(0.02);
        r.step().unwrap();
        let log = r.log.clone();
        let nchunk = r.chunks().iter().filter(|c| c.pk.is_some()).count();
        assert!(nchunk >= 3, "{}", nchunk);
        assert_eq!(log.iter().filter(|c| *c == "GP 1").count(), 1);
        assert_eq!(log.iter().filter(|c| *c == "GP 0").count(), 1);
        let c = r.chunks().into_iter().find(|c| c.pk.is_some()).unwrap();
        let pk = c.pk.unwrap();
        assert_eq!(pk[0], *c.c1.iter().min().unwrap());
        assert_eq!(pk[1] as i32, (*c.c1.iter().max().unwrap() as i32 + 40).min(255));
        assert!(r.chunks().last().unwrap().pk.is_none(), "switched off again");
    }

    // ------------------------------------------------------------ GS push
    use crate::mock::MockRing;

    struct Rig {
        clock: Arc<Mutex<f64>>,
        s: StreamSession,
        sink: Sink,
        ring: MockRing,
        cfg: Cfg,
        fail_read: bool,
        log: Vec<String>,
    }

    impl Rig {
        fn new() -> Rig {
            let clock = Arc::new(Mutex::new(100.0f64));
            let c2 = clock.clone();
            let mut s = StreamSession::new(Arc::new(move || *c2.lock().unwrap()));
            s.push_override = Some(true);
            Rig { clock, s, sink: Sink(vec![]), ring: MockRing::new(), cfg: mkcfg(200000.0, 0.05, 1.0), fail_read: false, log: vec![] }
        }
        fn advance(&self, dt: f64) {
            *self.clock.lock().unwrap() += dt;
        }
        fn step(&mut self) -> Result<f64, StreamErr> {
            let (clock, meta, fail) = (self.clock.clone(), self.cfg.meta.clone(), self.fail_read);
            let (ring, log) = (&mut self.ring, &mut self.log);
            let mut ask = |c: &str| {
                log.push(c.to_string());
                if c == READ_ONLY && fail {
                    return Err("timed out".to_string());
                }
                let now = *clock.lock().unwrap();
                Ok(ring.ask(c, &meta, now))
            };
            self.s.step(&self.cfg, &mut ask, &mut self.sink)
        }
        fn stop(&mut self, post: bool) -> Result<(), StreamErr> {
            let (clock, meta) = (self.clock.clone(), self.cfg.meta.clone());
            let (ring, log) = (&mut self.ring, &mut self.log);
            let mut ask = |c: &str| {
                log.push(c.to_string());
                let now = *clock.lock().unwrap();
                Ok(ring.ask(c, &meta, now))
            };
            self.s.stop_push(&mut ask, &mut self.sink, post)
        }
        fn chunks(&self) -> Vec<Arc<StreamChunk>> {
            self.sink.0.iter().filter_map(|i| match i { StreamItem::Chunk(c) => Some(c.clone()), _ => None }).collect()
        }
    }

    fn assert_contiguous(cs: &[Arc<StreamChunk>]) {
        for w in cs.windows(2) {
            assert_eq!(w[0].index + w[0].n as u64, w[1].index, "hole without flag: {} + {} != {}", w[0].index, w[0].n, w[1].index);
        }
    }

    #[test]
    fn push_streams_contiguously_and_stops_cleanly() {
        let mut r = Rig::new();
        r.step().unwrap();
        assert!(r.s.pushing());
        assert!(r.log.iter().any(|c| c.starts_with("GS ")), "{:?}", r.log);
        for _ in 0..50 {
            r.advance(0.01);
            assert_eq!(r.step().unwrap(), 0.0);
        }
        let cs = r.chunks();
        assert_eq!(cs.len(), 50);
        assert!(cs.iter().all(|c| c.flags == 0 && c.n == 2000));
        assert_contiguous(&cs);
        // a command in flight: the stale chunk is posted, GX acknowledged, no hole, no duplicate
        r.advance(0.003);
        r.stop(true).unwrap();
        assert!(!r.s.pushing());
        let cs = r.chunks();
        assert_eq!(cs.len(), 51, "stale chunk (the G flush finds nothing new)");
        assert_contiguous(&cs);
        assert_eq!(r.ring.ask("R 0f", &r.cfg.meta.clone(), 0.0), b"ERR".to_vec());
    }

    #[test]
    fn gb_sends_gb_z_after_gb_and_big_replies_stream_without_holes() {
        let mut r = Rig::new();
        r.step().unwrap();
        let gb = r.log.iter().position(|c| c == "GB 1").expect("GB 1");
        let zn = g_zn_for(stream_nch(&r.cfg.meta) as usize, G_ZN);
        assert_eq!(r.log[gb + 1], format!("GB Z {}", zn));
        assert_eq!(r.ring.zn, zn);
        // a 60 ms stall: 6000 samples (> G_MAX) arrive in one reply, no gap flag
        r.advance(0.06);
        r.step().unwrap();
        let cs = r.chunks();
        assert!(cs.iter().any(|c| c.n > G_MAX), "{:?}", cs.iter().map(|c| c.n).collect::<Vec<_>>());
        assert!(cs.iter().all(|c| c.flags & SF_GAP == 0));
        assert_contiguous(&cs);
    }

    #[test]
    fn daemon_with_the_old_gb_z_cap_gets_the_old_size() {
        let mut r = Rig::new();
        r.ring.zmax = G_ZN_OLD;
        r.cfg.meta.hdr_ch[1].on = false; // 1 lane: 30696 is refused, 10216 is not
        r.step().unwrap();
        let nl = stream_nch(&r.cfg.meta) as usize;
        let zs: Vec<_> = r.log.iter().filter(|c| c.starts_with("GB Z")).cloned().collect();
        assert_eq!(zs, vec![format!("GB Z {}", g_zn_for(nl, G_ZN)), format!("GB Z {}", g_zn_for(nl, G_ZN_OLD))]);
        assert_eq!(r.ring.zn, g_zn_for(nl, G_ZN_OLD));
        r.step().unwrap();
        assert_eq!(r.log.iter().filter(|c| c.starts_with("GB Z")).count(), 2, "not re-sent every step");
    }

    #[test]
    fn old_daemon_without_gb_z_keeps_working() {
        let mut r = Rig::new();
        r.ring.no_gbz = true;
        r.step().unwrap();
        assert!(r.log.iter().any(|c| c.starts_with("GB Z")));
        assert_eq!(r.ring.zn, 0);
        for _ in 0..10 {
            r.advance(0.01);
            r.step().unwrap();
        }
        let cs = r.chunks();
        assert_eq!(cs.len(), 10);
        assert!(cs.iter().all(|c| c.n <= G_MAX));
        assert_contiguous(&cs);
    }

    #[test]
    fn push_restart_accounts_the_gap_with_ptr() {
        let mut r = Rig::new();
        r.step().unwrap();
        for _ in 0..5 {
            r.advance(0.01);
            r.step().unwrap();
        }
        r.advance(0.004);
        r.stop(true).unwrap();
        let end = { let c = r.chunks(); let l = c.last().unwrap().clone(); l.index + l.n as u64 };
        r.advance(0.005); // reconfiguration time: 1000 samples at 200 kS/s pass unread
        r.step().unwrap(); // restarts GS (first chunk n=0 carries the gap)
        r.advance(0.01);
        r.step().unwrap();
        let c = r.chunks();
        let l = c.last().unwrap();
        assert!(l.flags & SF_GAP != 0, "{}", l.flags);
        assert!((l.index as i64 - end as i64 - 1000).abs() <= 2, "gap {}", l.index as i64 - end as i64);
    }

    #[test]
    fn push_overrun_loses_exactly_what_the_ring_skipped() {
        let mut r = Rig::new();
        r.ring.no_gbz = true; // the 5000-sample cap is what overruns here
        r.step().unwrap();
        r.advance(0.01);
        r.step().unwrap();
        let end = { let l = r.chunks().last().unwrap().clone(); l.index + l.n as u64 };
        r.advance(0.1); // 20000 samples ready, the daemon hands out the newest 5000
        r.step().unwrap();
        let c = r.chunks();
        let l = c.last().unwrap();
        assert!(l.flags & SF_GAP != 0 && l.n == 5000);
        assert!((l.index as i64 - end as i64 - 15000).abs() <= 2, "{}", l.index as i64 - end as i64);
    }

    #[test]
    fn push_falls_back_to_g_when_gs_unknown() {
        let mut r = Rig::new();
        r.ring.gs_supported = false;
        r.advance(0.0);
        r.step().unwrap();
        assert!(!r.s.pushing() && r.s.push_override == Some(false));
        r.advance(0.01);
        r.step().unwrap();
        assert!(r.chunks().len() >= 1);
        assert_contiguous(&r.chunks());
    }

    #[test]
    fn push_read_errors_turn_push_off_after_two() {
        let mut r = Rig::new();
        r.step().unwrap();
        r.fail_read = true;
        r.advance(0.01);
        assert!(r.step().is_err());
        assert!(!r.s.pushing() && r.s.push_override == Some(true));
        // link recovery (resync) then another failing push
        r.s.link_lost();
        r.fail_read = false;
        r.advance(0.01);
        r.step().unwrap();
        assert!(r.s.pushing());
        r.fail_read = true;
        r.advance(0.01);
        assert!(r.step().is_err());
        assert_eq!(r.s.push_override, Some(false));
        r.fail_read = false;
        r.s.link_lost();
        r.advance(0.01);
        r.step().unwrap(); // G polling again
        assert!(!r.s.pushing());
    }

    #[test]
    fn push_switched_off_at_runtime_continues_with_g() {
        let mut r = Rig::new();
        r.step().unwrap();
        for _ in 0..3 {
            r.advance(0.01);
            r.step().unwrap();
        }
        r.s.push_override = Some(false);
        r.advance(0.01);
        r.step().unwrap();
        assert!(!r.s.pushing());
        r.advance(0.01);
        r.step().unwrap();
        let c = r.chunks();
        assert!(c.len() >= 5);
        assert_contiguous(&c);
        assert!(r.log.iter().any(|c| c == "GX"));
    }

    #[test]
    fn push_timebase_change_stops_push_and_starts_new_segment() {
        let mut r = Rig::new();
        r.step().unwrap();
        r.advance(0.01);
        r.step().unwrap();
        r.cfg = mkcfg(400000.0, 0.05, 1.0);
        r.advance(0.01);
        r.step().unwrap();
        let metas = r.sink.0.iter().filter(|i| matches!(i, StreamItem::Meta { .. })).count();
        assert_eq!(metas, 2);
        assert!(r.s.pushing());
        r.advance(0.01);
        r.step().unwrap();
        let c = r.chunks();
        assert_eq!(c.last().unwrap().seg, 2);
    }
}
