//! Hub: shared state, client fan-out, command handling, autoset, CSV export and WebSocket sessions
//! (port of the Hub/Client part of scoped.py). The device thread posts frames/chunks directly into
//! the Hub under its mutex; async client tasks only take the lock for short sections.

use crate::cali_dat::Cali;
use crate::fmt::{fmt_g, fmt_g6, g6, py_round};
use crate::frame::{Frame, Packet, PktHdr};
use crate::hwmap;
use crate::rec::{self, Rec, RecItem};
use crate::record::{RecWriter, Recorder};
use crate::state::{self, apply_set, build_cfg, num, py_repr_value, Caps, Calib, Cfg, HdrCh, State, NCH};
use crate::stream::{StreamChunk, StreamItem, StreamSink, STREAM_MERGE, STREAM_QLIMIT, STREAM_TDIV};
use axum::extract::ws::{Message, WebSocket};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant};
use tokio::sync::Notify;

pub const ACK_MAX_INFLIGHT: usize = 2;
const CTL_LIMIT: usize = 256;

// ---------------------------------------------------------------- threading event
pub struct Event {
    m: Mutex<bool>,
    cv: Condvar,
}

impl Event {
    pub fn new() -> Event {
        Event { m: Mutex::new(false), cv: Condvar::new() }
    }
    pub fn set(&self) {
        *self.m.lock().unwrap() = true;
        self.cv.notify_all();
    }
    pub fn clear(&self) {
        *self.m.lock().unwrap() = false;
    }
    pub fn is_set(&self) -> bool {
        *self.m.lock().unwrap()
    }
    /// wait up to `secs`; returns the flag
    pub fn wait(&self, secs: f64) -> bool {
        let g = self.m.lock().unwrap();
        if *g {
            return true;
        }
        let d = Duration::from_secs_f64(secs.max(0.0).min(86400.0));
        let (g, _) = self.cv.wait_timeout_while(g, d, |s| !*s).unwrap();
        *g
    }
}

pub type RawCb = Box<dyn FnOnce(String) + Send>;

pub struct Shared {
    pub args: crate::Args,
    pub hub: Mutex<Hub>,
    pub wake: Arc<Event>,
    pub stopping: Event,
    rawq: Mutex<VecDeque<(String, RawCb)>>,
    pub frame_ev: Arc<Notify>,
    next_client: AtomicU64,
}

pub struct HubSink<'a>(&'a Shared);

impl StreamSink for HubSink<'_> {
    fn post_stream(&mut self, item: StreamItem) {
        self.0.hub().post_stream(item);
    }
}

impl Shared {
    pub fn new(args: crate::Args, cali: Option<Cali>) -> Arc<Shared> {
        let wake = Arc::new(Event::new());
        let frame_ev = Arc::new(Notify::new());
        Arc::new_cyclic(|me| {
            let hub = Hub::new(&args, cali, wake.clone(), frame_ev.clone(), me.clone());
            Shared { args, hub: Mutex::new(hub), wake, stopping: Event::new(), rawq: Mutex::new(VecDeque::new()),
                frame_ev, next_client: AtomicU64::new(1) }
        })
    }
    pub fn hub(&self) -> MutexGuard<'_, Hub> {
        self.hub.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub fn cfg(&self) -> Arc<Cfg> {
        self.hub().cfg.clone()
    }
    pub fn sink(&self) -> HubSink<'_> {
        HubSink(self)
    }
    pub fn take_raw(&self) -> Option<(String, RawCb)> {
        self.rawq.lock().unwrap().pop_front()
    }
    pub fn post_status(&self, kv: &[(&str, Value)]) {
        self.hub().set_status(kv);
    }
    pub fn post_frame(&self, fr: Frame) {
        self.hub().on_frame(fr);
    }
    pub async fn raw(&self, c: &str) -> String {
        let (tx, rx) = tokio::sync::oneshot::channel::<String>();
        let cb: RawCb = Box::new(move |r| {
            let _ = tx.send(r);
        });
        self.rawq.lock().unwrap().push_back((c.to_string(), cb));
        self.wake.set();
        match tokio::time::timeout(Duration::from_secs(40), rx).await {
            Ok(Ok(r)) => r,
            _ => "TIMEOUT".to_string(),
        }
    }
}

// ---------------------------------------------------------------- client
pub enum SqItem {
    Text(Arc<str>),
    Chunk(Arc<StreamChunk>),
}

pub struct Client {
    pub notify: Arc<Notify>,
    pub ack_ev: Arc<Notify>,
    pub ack_mode: bool,
    pub sent_n: i64,
    pub sent_seq: Vec<f64>,
    pub nsent: u64,
    pub ndrop: u64,
    pub ctl: VecDeque<Arc<str>>,
    pub sq: VecDeque<SqItem>,
    pub sq_bytes: usize,
}

impl Client {
    fn new() -> Client {
        Client { notify: Arc::new(Notify::new()), ack_ev: Arc::new(Notify::new()), ack_mode: false, sent_n: -1,
            sent_seq: vec![], nsent: 0, ndrop: 0, ctl: VecDeque::new(), sq: VecDeque::new(), sq_bytes: 0 }
    }

    pub fn push_stream(&mut self, item: SqItem) {
        if let SqItem::Chunk(ch) = &item {
            if let Some(SqItem::Chunk(tail)) = self.sq.back() {
                if ch.follows(tail) && tail.n + ch.n <= STREAM_MERGE && tail.can_merge(ch) {
                    let merged = tail.merged(ch);
                    *self.sq.back_mut().unwrap() = SqItem::Chunk(Arc::new(merged));
                    self.sq_bytes += 2 * ch.n;
                    self.limit();
                    return;
                }
            }
            self.sq_bytes += 2 * ch.n;
        }
        self.sq.push_back(item);
        self.limit();
    }

    fn limit(&mut self) {
        while self.sq_bytes > STREAM_QLIMIT {
            let Some(i) = self.sq.iter().position(|it| matches!(it, SqItem::Chunk(_))) else { break };
            if let Some(SqItem::Chunk(c)) = self.sq.remove(i) {
                self.sq_bytes -= 2 * c.n;
                self.ndrop += 1;
            }
        }
    }

    fn push_ctl(&mut self, s: Arc<str>) {
        self.ctl.push_back(s);
        while self.ctl.len() > CTL_LIMIT {
            self.ctl.pop_front();
        }
        self.notify.notify_one();
    }
}

// ---------------------------------------------------------------- hub
pub struct RawFrame {
    pub fr: Frame,
    pub chans: [Vec<u8>; 2],
}

pub struct Hub {
    pub mock: bool,
    pub probe: crate::probe::Probe,
    pub caps: Caps,
    pub calib: Calib,
    pub cali: Option<Cali>,
    pub state: State,
    cfg_id: u64,
    pub cfg: Arc<Cfg>,
    single_from: u64,
    pub clients: HashMap<u64, Client>,
    pub latest: Option<Arc<Packet>>,
    last_raw: Option<Arc<RawFrame>>,
    raw_serial: u64,
    pkt_n: u64,
    n_acq: u64,
    stream_meta: Option<Arc<str>>,
    tail: VecDeque<Arc<StreamChunk>>,
    tail_n: usize,
    tail_meta: Option<[HdrCh; 2]>,
    was_stream: bool,
    pub status: Map<String, Value>,
    recorder: Option<RecWriter>,
    /// server-side start recording (docs/API.md "Recording")
    rec: Option<Rec>,
    rec_dir: PathBuf,
    rec_saving: usize,
    me: Weak<Shared>,
    /// hard cap of the stream tail in samples per channel (finding 3)
    tail_cap: usize,
    acc: crate::acq::AvgAcc,
    autoset_running: bool,
    /// stopped: the browser's drawn picture for the scope's own screen (cmd mirror_view), taken by the device thread
    pub mview: Option<[Option<Vec<f32>>; 2]>,
    wake: Arc<Event>,
    frame_ev: Arc<Notify>,
}

fn err_json(msg: &str) -> Arc<str> {
    json!({"type": "error", "msg": msg}).to_string().into()
}

impl Hub {
    fn new(args: &crate::Args, cali: Option<Cali>, wake: Arc<Event>, frame_ev: Arc<Notify>, me: Weak<Shared>) -> Hub {
        let mock = args.mock;
        let caps = if mock { Caps::all() } else { Caps::hw(cali.is_some()) };
        let calib = if mock {
            Calib::new(None, [(128, 25), (128, 25)], false)
        } else {
            Calib::new(Some(args.calib.clone().into()), [(174, 25), (82, 25)], true)
        };
        let state = State::new();
        let cfg = Arc::new(build_cfg(1, &state, &calib, &caps, cali.as_ref()));
        let mut status = Map::new();
        status.insert("usb".into(), json!("starting"));
        status.insert("msg".into(), json!(""));
        status.insert("daemon".into(), Value::Null);
        status.insert("fps".into(), json!(0.0));
        status.insert("acq_fps".into(), json!(0.0));
        status.insert("clients".into(), json!(0));
        status.insert("drops".into(), json!(0));
        status.insert("rec".into(), json!({"on": false}));
        let recorder = args.record.as_ref().and_then(|p| match Recorder::new(p) {
            Ok(r) => {
                let w = me.clone();
                Some(RecWriter::spawn(r, 512, move |e| {
                    crate::error_!("record: {} (recording stopped)", e);
                    if let Some(sh) = w.upgrade() {
                        sh.hub().set_status(&[("rec_file_err", json!(format!("--record: {} (запись в файл остановлена)", e)))]);
                    }
                }))
            }
            Err(e) => {
                crate::error_!("record: {}", e);
                None
            }
        });
        let rec_dir = match &args.rec_dir {
            Some(d) => PathBuf::from(d),
            None => std::path::Path::new(&args.calib).parent().unwrap_or(std::path::Path::new("")).join("recordings"),
        };
        let was_stream = false;
        Hub { probe: crate::probe::Probe::new(), mock, caps, calib, cali, state, cfg_id: 1, cfg, single_from: 0, clients: HashMap::new(), latest: None,
            last_raw: None, raw_serial: 0, pkt_n: 0, n_acq: 0, stream_meta: None, tail: VecDeque::new(), tail_n: 0,
            tail_meta: None, was_stream, status, recorder, rec: None, rec_dir, rec_saving: 0, me, tail_cap: TAIL_MAX_SAMPLES, acc: crate::acq::AvgAcc::new(), autoset_running: false, mview: None, wake, frame_ev }
    }

    // ---- config / state
    pub fn rebuild(&mut self) {
        self.cfg_id += 1;
        self.cfg = Arc::new(build_cfg(self.cfg_id, &self.state, &self.calib, &self.caps, self.cali.as_ref()));
        if self.state.run {
            self.mview = None; // a still picture of the stopped record must not come back at the next stop
        }
        crate::stream::PEAK_MODE.store(self.state.acq_mode == "peak", Ordering::Relaxed);
        if self.cfg.meta.stream != self.was_stream {
            self.was_stream = self.cfg.meta.stream;
            self.latest = None;
            self.stream_meta = None;
            self.tail.clear();
            self.tail_n = 0;
            for c in self.clients.values_mut() {
                c.sq.clear();
                c.sq_bytes = 0;
            }
        }
        if self.rec.is_some() && !self.cfg.meta.stream {
            self.rec_stop("mode");
        } else if self.rec.is_some() && !self.state.run {
            self.rec_stop("run_stop");
        }
        self.wake.set();
    }

    pub fn state_msg(&self) -> String {
        json!({"type": "state", "state": self.state.to_json(), "caps": self.caps.to_json(),
               "tdivs": hwmap::tdivs(), "vdivs": hwmap::vdivs(), "stream_tdiv": STREAM_TDIV,
               "calibrated": self.calib.date()})
            .to_string()
    }

    pub fn status_msg(&self) -> String {
        let mut m = self.status.clone();
        m.remove("type");
        m.insert("type".into(), json!("status"));
        Value::Object(m).to_string()
    }

    pub fn broadcast(&mut self, s: Arc<str>) {
        for c in self.clients.values_mut() {
            c.push_ctl(s.clone());
        }
    }

    pub fn push_state(&mut self) {
        let s: Arc<str> = self.state_msg().into();
        self.broadcast(s);
    }

    pub fn send_ctl(&mut self, cid: u64, s: Arc<str>) {
        if let Some(c) = self.clients.get_mut(&cid) {
            c.push_ctl(s);
        }
    }

    pub fn set_status(&mut self, kv: &[(&str, Value)]) {
        let mut changed = false;
        for (k, v) in kv {
            if self.status.get(*k) != Some(v) {
                changed = true;
            }
            self.status.insert((*k).to_string(), v.clone());
        }
        if changed {
            if kv.iter().any(|(k, _)| *k == "usb") {
                crate::info!("status: usb={} {}", self.status["usb"].as_str().unwrap_or(""),
                    self.status["msg"].as_str().unwrap_or(""));
            }
            let s: Arc<str> = self.status_msg().into();
            self.broadcast(s);
        }
    }

    // ---- stream
    pub fn post_stream(&mut self, item: StreamItem) {
        if !self.cfg.meta.stream {
            return;
        }
        match item {
            StreamItem::Meta { json, ch } => {
                let s: Arc<str> = json.into();
                self.stream_meta = Some(s.clone());
                self.tail_meta = Some(ch);
                let probe = self.probes();
                if let Some(r) = self.rec.as_mut() {
                    r.push_meta(s.clone(), probe);
                }
                for c in self.clients.values_mut() {
                    c.push_stream(SqItem::Text(s.clone()));
                    c.notify.notify_one();
                }
            }
            StreamItem::Chunk(ch) => self.on_chunk(ch),
        }
    }

    fn on_chunk(&mut self, ch: Arc<StreamChunk>) {
        self.n_acq += 1;
        self.probe.on_chunk(ch.seg, ch.index, ch.n, self.cfg.meta.sr * crate::stream::STREAM_NOMINAL_X, ch.t_end, ch.flags & crate::stream::SF_REARM != 0);
        self.status.insert("sr_eff".into(), json!(py_round(ch.sr, 3)));
        self.tail.push_back(ch.clone());
        self.tail_n += ch.n;
        // screen window, but at least the pre-roll of a recording; hard cap regardless of tdiv
        let need = (hwmap::XDIV * self.cfg.meta.tdiv * ch.sr * 1.05 + 16.0).max(rec::PRE_MAX * ch.sr + 16.0);
        trim_tail(&mut self.tail, &mut self.tail_n, need, self.tail_cap);
        if self.state.run {
            for c in self.clients.values_mut() {
                c.push_stream(SqItem::Chunk(ch.clone()));
                c.notify.notify_one();
            }
        }
        if let Some(w) = self.recorder.as_ref() {
            w.chunk(&ch);
        }
        if let Some(r) = self.rec.as_mut() {
            r.push_chunk(&ch, false);
            if let Some(why) = r.limit_hit() {
                self.rec_stop(why);
            }
        }
    }

    // ---- frames
    pub fn on_frame(&mut self, fr: Frame) {
        if fr.cfg.meta.stream {
            return;
        }
        self.n_acq += 1;
        let fr_cfg = fr.cfg.clone();
        let m = &fr_cfg.meta;
        let mut chans = [fr.chan(0).to_vec(), fr.chan(1).to_vec()];
        for k in 0..NCH {
            if m.ch[k].sw_gnd {
                chans[k] = vec![((m.ch[k].zero + 0.5) as i64 & 0xFF) as u8; fr.npts];
            }
        }
        let (seq, npts, flags, t_acq, trig) = (fr.seq, fr.npts, fr.flags, fr.t_acq, fr.triggered());
        let raw = Arc::new(RawFrame { fr, chans });
        self.last_raw = Some(raw.clone());
        self.raw_serial += 1;
        self.frame_ev.notify_waiters();
        if !self.state.run {
            return;
        }
        let mode = self.state.trig.mode.clone();
        if mode != "auto" {
            if !trig {
                return;
            }
            if mode == "single" && fr_cfg.id < self.single_from {
                return;
            }
        }
        let (body, fp) = self.accumulate(m, trig, &raw.chans);
        let hdr = PktHdr { seq, tdiv: m.tdiv, ch: m.hdr_ch.clone(), npts, sr: m.sr, triggered: trig, trig_pos: m.trig_pos };
        let pkt = Packet::new(self.pkt_n + 1, hdr, &m.acq, flags, body, fp, t_acq);
        self.publish(pkt);
        if mode == "single" {
            self.state.run = false;
            self.rebuild();
            self.push_state();
        }
    }

    /// Frame body for the wire: u8 codes, or (avg mode) u16 fixed point of the last avg_n triggered frames.
    /// Untriggered auto frames are sent as they are and do not enter the average.
    fn accumulate(&mut self, m: &state::Meta, trig: bool, chans: &[Vec<u8>; 2]) -> (Vec<u8>, bool) {
        let mut raw = chans[0].clone();
        raw.extend_from_slice(&chans[1]);
        if m.acq != "avg" {
            self.acc.sync(0, "");
            return (raw, false);
        }
        if !trig {
            return (raw, false);
        }
        self.acc.sync(m.avg_n, &format!("{}|{}", m.sig, chans[0].len()));
        (self.acc.push(&raw), true)
    }

    fn publish(&mut self, pkt: Packet) {
        self.pkt_n = pkt.n;
        let pkt = Arc::new(pkt);
        self.latest = Some(pkt.clone());
        for c in self.clients.values_mut() {
            c.notify.notify_one();
        }
        if let Some(w) = self.recorder.as_ref() {
            w.packet(&pkt);
        }
    }

    fn arm_single(&mut self) {
        self.single_from = self.cfg_id + 1;
    }

    // ---- CSV export: a cheap snapshot under the mutex, the text is built by `ExportJob::render` outside of it
    pub fn export_job(&self) -> Option<ExportJob> {
        if self.cfg.meta.stream {
            let last = self.tail.back()?;
            let chs = self.tail_meta.clone()?;
            let want = crate::fmt::round_i(hwmap::XDIV * self.cfg.meta.tdiv * last.sr).max(1) as usize;
            let (mut got, mut take) = (0usize, vec![]);
            for c in self.tail.iter().rev() {
                take.push(c.clone());
                got += c.n;
                if got >= want {
                    break;
                }
            }
            take.reverse();
            return Some(ExportJob::Stream { tail: take, chs, want, tdiv: self.cfg.meta.tdiv });
        }
        Some(ExportJob::Frame(self.latest.clone()?))
    }

    pub fn export_csv(&self) -> Option<Vec<u8>> {
        self.export_job().map(|j| j.render())
    }

    // ---- start recording (finding 2; docs/API.md)
    fn probes(&self) -> [i64; 2] {
        [self.state.ch[0].probe, self.state.ch[1].probe]
    }

    pub fn rec_status(&self) -> Value {
        self.rec.as_ref().map_or_else(|| json!({"on": false}), |r| r.status_json())
    }

    /// refresh `status.rec` and push the status to everybody
    fn rec_publish(&mut self) {
        let v = self.rec_status();
        self.status.insert("rec".into(), v);
        let s: Arc<str> = self.status_msg().into();
        self.broadcast(s);
    }

    /// reject stream-changing commands of foreign clients while a recording runs
    pub fn rec_lock_check(&self, cid: u64, cmd: &str) -> Result<(), String> {
        let Some(r) = &self.rec else { return Ok(()) };
        let locked = matches!(cmd, "set" | "run" | "stop" | "single" | "autoset" | "raw" | "stream_opts" | "calib" | "calib_meta" | "calib_zero");
        if locked && r.owner != cid {
            return Err(format!("rec_locked:идёт запись пуска (клиент #{}, {:.0} из {:.0} с): управление заблокировано. \
                Остановить запись может любой клиент командой rec_stop", r.owner, r.elapsed(), r.max_secs));
        }
        Ok(())
    }

    pub fn rec_start(&mut self, cid: u64, max_s: f64, pre_s: f64) -> Result<(), String> {
        if let Some(r) = &self.rec {
            return Err(format!("запись уже идёт (клиент #{})", r.owner));
        }
        if self.autoset_running {
            return Err("идёт автонастройка: повторите после неё".into());
        }
        if !self.cfg.meta.stream {
            return Err("запись пуска работает в потоковом режиме (развёртка 5 мс/дел и медленнее)".into());
        }
        if !self.state.run {
            return Err("прибор остановлен: нажмите RUN и повторите".into());
        }
        let Some(meta) = self.stream_meta.clone() else { return Err("поток ещё не пошёл: подождите секунду".into()) };
        std::fs::create_dir_all(&self.rec_dir).map_err(|e| format!("каталог записей {}: {}", self.rec_dir.display(), e))?;
        if let Some(f) = rec::free_bytes(&self.rec_dir) {
            if f < 512 << 20 {
                return Err(format!("на диске мало места для записи: {} МБ свободно", f >> 20));
            }
        }
        let unix = crate::stream::wall_time();
        let mut id = rec::make_id(unix);
        while rec::path_of(&self.rec_dir, &id).exists() {
            id.push('b');
        }
        let max_s = max_s.clamp(1.0, rec::MAX_SECS_LIMIT);
        let pre_s = pre_s.clamp(0.0, rec::PRE_MAX);
        let mut r = Rec::new(id, cid, max_s, pre_s);
        r.push_meta(meta.clone(), self.probes());
        let meta_seg = serde_json::from_str::<Value>(&meta).ok().and_then(|v| v["seg"].as_u64());
        let last_seg = self.tail.back().map(|c| c.seg as u64);
        if pre_s > 0.0 && meta_seg.is_some() && meta_seg == last_seg {
            let (mut take, mut acc) = (vec![], 0.0);
            for c in self.tail.iter().rev() {
                if c.seg as u64 != meta_seg.unwrap() {
                    break;
                }
                take.push(c.clone());
                acc += c.n as f64 / c.sr;
                if acc >= pre_s {
                    break;
                }
            }
            for c in take.iter().rev() {
                r.push_chunk(c, true);
            }
        }
        crate::info!("rec {}: start by client #{} (max {} s, pre {} samples)", r.id, cid, max_s, r.pre_samples);
        let ev = json!({"type": "rec", "ev": "start", "id": r.id, "owner": cid, "max_s": max_s, "pre_s": pre_s,
                        "pre_samples": r.pre_samples, "t_unix": r.start_unix});
        self.rec = Some(r);
        self.broadcast(ev.to_string().into());
        self.rec_publish();
        Ok(())
    }

    /// end the recording and hand the data to a writer thread (no disk I/O under the mutex)
    pub fn rec_stop(&mut self, reason: &str) {
        let Some(r) = self.rec.take() else { return };
        let job = r.into_job(reason, self.mock);
        crate::info!("rec {}: stop ({}) {} samples, {} gaps", job.rec.id, reason, job.rec.samples, job.rec.gaps.len());
        let ev = json!({"type": "rec", "ev": "stop", "id": job.rec.id, "reason": reason, "owner": job.rec.owner,
                        "duration_s": (job.duration * 100.0).round() / 100.0, "samples": job.rec.samples,
                        "bytes": job.rec.bytes, "gaps": job.rec.gaps.len(), "lost": job.rec.lost});
        self.broadcast(ev.to_string().into());
        self.rec_publish();
        self.rec_saving += 1;
        let (me, dir) = (self.me.clone(), self.rec_dir.clone());
        let id0 = job.rec.id.clone();
        let spawn = std::thread::Builder::new().name("rec-save".into()).spawn(move || {
            let id = job.rec.id.clone();
            let res = rec::save(&dir, &job);
            if res.is_ok() {
                rec::prune(&dir, &id, rec::KEEP_FILES, rec::KEEP_BYTES);
            }
            let reason = job.reason.clone();
            drop(job);
            if let Some(sh) = me.upgrade() {
                sh.hub().rec_saved(&id, &reason, res);
            }
        });
        if let Err(e) = spawn {
            self.rec_saved(&id0, reason, Err(e));
        }
    }

    fn rec_saved(&mut self, id: &str, reason: &str, res: std::io::Result<rec::Saved>) {
        self.rec_saving = self.rec_saving.saturating_sub(1);
        let (ev, last) = match res {
            Ok(sv) => {
                let h = &sv.header;
                let last = json!({"id": sv.id, "file_bytes": sv.file_bytes, "samples": h["samples"], "duration_s": h["duration_s"],
                    "n_gaps": h["n_gaps"], "lost_samples": h["lost_samples"], "end_reason": reason,
                    "bin": format!("/rec/{}.to1r", sv.id), "csv": format!("/rec/{}.csv", sv.id), "t_unix": h["start_unix"]});
                crate::info!("rec {}: saved {} ({} bytes)", sv.id, sv.path.display(), sv.file_bytes);
                (json!({"type": "rec", "ev": "saved", "rec": last}), last)
            }
            Err(e) => {
                crate::error_!("rec {}: save failed: {}", id, e);
                let last = json!({"id": id, "error": e.to_string()});
                (json!({"type": "rec", "ev": "error", "id": id, "msg": format!("запись не сохранена: {}", e)}), last)
            }
        };
        self.status.insert("rec_last".into(), last);
        self.broadcast(ev.to_string().into());
        let s: Arc<str> = self.status_msg().into();
        self.broadcast(s);
    }

    /// 1 Hz: refresh the recording status, enforce the wall-clock limit even if no chunks arrive
    fn rec_tick(&mut self) {
        if let Some(r) = &self.rec {
            if let Some(why) = r.limit_hit() {
                self.rec_stop(why);
                return;
            }
            let v = r.status_json();
            self.status.insert("rec".into(), v);
        }
    }

    /// shutdown: flush the `--record` queue (bounded wait), end an active recording
    pub fn close_recorder(&mut self) {
        if self.rec.is_some() {
            self.rec_stop("shutdown");
        }
        if let Some(w) = self.recorder.take() {
            w.close(5.0);
        }
    }

    pub fn rec_dir(&self) -> PathBuf {
        self.rec_dir.clone()
    }

    pub fn rec_pending(&self) -> usize {
        self.rec_saving
    }
}

/// hard cap of the stream tail (samples per channel; the tail keeps two byte arrays per chunk, so ~32 MB)
pub const TAIL_MAX_SAMPLES: usize = 16_000_000;

/// drop the oldest chunks while the rest still covers `need` samples; `need` is capped at `max` (finding 3)
pub fn trim_tail(tail: &mut VecDeque<Arc<StreamChunk>>, tail_n: &mut usize, need: f64, max: usize) {
    let need = need.min(max as f64);
    while tail.len() > 1 && (*tail_n - tail[0].n) as f64 >= need {
        *tail_n -= tail.pop_front().unwrap().n;
    }
}

pub enum ExportJob {
    Frame(Arc<Packet>),
    Stream { tail: Vec<Arc<StreamChunk>>, chs: [HdrCh; 2], want: usize, tdiv: f64 },
}

impl ExportJob {
    pub fn render(&self) -> Vec<u8> {
        match self {
            ExportJob::Frame(pkt) => {
                let h = &pkt.hdr;
                let (n, sr) = (h.npts, h.sr);
                let off = h.trig_pos * n as f64;
                let l1 = crate::frame::volt_lut(&h.ch[0]);
                let l2 = crate::frame::volt_lut(&h.ch[1]);
                let mut out = String::with_capacity(n * 30 + 256);
                out.push_str(&format!("# TO1112 seq={} t_acq={:.4} sr={} tdiv={} triggered={}\n", h.seq, pkt.t_acq, fmt_g6(sr),
                    fmt_g6(h.tdiv), if h.triggered { "True" } else { "False" }));
                out.push_str(&csv_chs(&h.ch));
                out.push_str("time_s,ch1_V,ch2_V\n");
                for i in 0..n {
                    out.push_str(&fmt_g((i as f64 - off) / sr, 9));
                    out.push(',');
                    out.push_str(&pkt.volt(&l1, &h.ch[0], i));
                    out.push(',');
                    out.push_str(&pkt.volt(&l2, &h.ch[1], n + i));
                    out.push('\n');
                }
                out.into_bytes()
            }
            ExportJob::Stream { tail, chs, want, tdiv } => {
                let last = tail.last().unwrap();
                let sr = last.sr;
                let c1: Vec<u8> = tail.iter().flat_map(|c| c.c1.iter().copied()).collect();
                let c2: Vec<u8> = tail.iter().flat_map(|c| c.c2.iter().copied()).collect();
                let keep = c1.len().min(*want);
                let (c1, c2) = (&c1[c1.len() - keep..], &c2[c2.len() - keep..]);
                let l1 = crate::frame::volt_lut(&chs[0]);
                let l2 = crate::frame::volt_lut(&chs[1]);
                let first = last.index + last.n as u64 - keep as u64;
                let src = if last.sr_src == 1 { "measured" } else if last.sr_src == 2 { "pinned" } else { "nominal" };
                let mut out = String::with_capacity(keep * 30 + 256);
                out.push_str(&format!("# TO1112 stream first_index={} sr={} ({}) tdiv={}\n", first, fmt_g6(sr), src, fmt_g6(*tdiv)));
                out.push_str(&csv_chs(chs));
                out.push_str("time_s,ch1_V,ch2_V\n");
                for i in 0..keep {
                    out.push_str(&fmt_g((i as f64 - keep as f64 + 1.0) / sr, 9));
                    out.push(',');
                    out.push_str(&l1[c1[i] as usize]);
                    out.push(',');
                    out.push_str(&l2[c2[i] as usize]);
                    out.push('\n');
                }
                out.into_bytes()
            }
        }
    }
}

fn csv_chs(chs: &[HdrCh; 2]) -> String {
    let parts: Vec<String> = chs.iter().enumerate()
        .map(|(k, c)| format!("ch{} vdiv={} zero={} cpd={}", k + 1, fmt_g6(c.vdiv), fmt_g6(c.zero), fmt_g6(c.cpd)))
        .collect();
    format!("# {}\n", parts.join(", "))
}

// ---------------------------------------------------------------- commands
fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().map_or(true, |x| x != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(a)) => !a.is_empty(),
        Some(Value::Object(o)) => !o.is_empty(),
    }
}

fn ch_index(v: Option<&Value>) -> Option<usize> {
    match v {
        Some(Value::Number(n)) => match n.as_f64() {
            Some(x) if x == 0.0 => Some(0),
            Some(x) if x == 1.0 => Some(1),
            _ => None,
        },
        Some(Value::Bool(b)) => Some(*b as usize),
        _ => None,
    }
}

pub async fn wait_raw(sh: &Arc<Shared>, min_cfg: u64, n: u32, timeout: f64) -> Option<Arc<RawFrame>> {
    let end = Instant::now() + Duration::from_secs_f64(timeout);
    let mut got = 0;
    let mut seen = sh.hub().raw_serial;
    // Python clears the event first: only frames arriving from now on count
    loop {
        let notified = sh.frame_ev.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        {
            let h = sh.hub();
            if h.raw_serial != seen {
                seen = h.raw_serial;
                if let Some(lr) = &h.last_raw {
                    if lr.fr.cfg.id >= min_cfg {
                        got += 1;
                        if got >= n {
                            return Some(lr.clone());
                        }
                    }
                }
                continue;
            }
        }
        let rem = end.saturating_duration_since(Instant::now());
        if rem.is_zero() {
            return None;
        }
        if tokio::time::timeout(rem, notified).await.is_err() {
            return None;
        }
    }
}

pub async fn handle(sh: &Arc<Shared>, cid: u64, is_local: bool, text: &str) {
    if let Err(e) = handle_inner(sh, cid, is_local, text).await {
        let m = match e.strip_prefix("rec_locked:") {
            Some(rest) => json!({"type": "error", "code": "rec_locked", "msg": rest}).to_string().into(),
            None => match e.strip_prefix("raw_denied:") {
                Some(rest) => json!({"type": "error", "code": "raw_denied", "msg": format!("raw: {}", rest)}).to_string().into(),
                None => err_json(&e),
            },
        };
        sh.hub().send_ctl(cid, m);
    }
}

async fn handle_inner(sh: &Arc<Shared>, cid: u64, is_local: bool, text: &str) -> Result<(), String> {
    let msg: Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
    let Some(msg) = msg.as_object() else { return Err("JSON object expected".into()) };
    let cmd = msg.get("cmd");
    let cmd_s = cmd.and_then(|c| c.as_str()).unwrap_or("");
    let null = Value::Null;
    sh.hub().rec_lock_check(cid, cmd_s)?;
    match cmd_s {
        "set" => {
            let path = msg.get("path").unwrap_or(&null);
            let value = msg.get("value").unwrap_or(&null);
            let mut h = sh.hub();
            let old_mode = h.state.trig.mode.clone();
            apply_set(&mut h.state, path, value)?;
            if path.as_str() == Some("trig.mode") && value.as_str() == Some("single") && old_mode != "single" {
                h.state.run = true;
                h.arm_single();
            }
            if path.as_str() == Some("run") && truthy(Some(value)) && h.state.trig.mode == "single" {
                h.arm_single();
            }
            h.rebuild();
            h.push_state();
        }
        "run" => {
            let mut h = sh.hub();
            h.state.run = true;
            if h.state.trig.mode == "single" {
                h.arm_single();
            }
            h.rebuild();
            h.push_state();
        }
        "stop" => {
            let mut h = sh.hub();
            h.state.run = false;
            h.rebuild();
            h.push_state();
        }
        "single" => {
            let mut h = sh.hub();
            h.state.trig.mode = "single".into();
            h.state.run = true;
            h.arm_single();
            h.rebuild();
            h.push_state();
        }
        "autoset" => {
            {
                let mut h = sh.hub();
                if h.autoset_running {
                    return Err("autoset already running".into());
                }
                h.autoset_running = true;
            }
            let sh2 = sh.clone();
            tokio::spawn(async move {
                if let Err(e) = autoset(&sh2).await {
                    sh2.hub().send_ctl(cid, err_json(&e));
                }
                sh2.hub().autoset_running = false;
            });
        }
        "raw" => {
            let c = match msg.get("c") {
                Some(Value::String(s)) if !s.is_empty() && s.chars().count() <= 4000 => s.clone(),
                _ => return Err("raw: 'c' must be a command string".into()),
            };
            if !is_local && std::env::var("SCOPED_RAW_LAN").map_or(true, |v| v.is_empty()) {
                return Err("raw: allowed only from localhost (set SCOPED_RAW_LAN=1)".into());
            }
            crate::rawguard::check(&c, sh.args.allow_shell)?;
            let r = sh.raw(&c).await;
            let s: Arc<str> = json!({"type": "raw", "c": c, "r": r}).to_string().into();
            sh.hub().send_ctl(cid, s);
        }
        "stream_opts" => {
            // runtime switches for the stream transport: {"cmd":"stream_opts","push":true,"single":false,
            // "gs_min":1000,"gs_ms":20,"single_sr":800000}; any subset; replies with the current values
            use std::sync::atomic::Ordering::Relaxed;
            if !is_local && std::env::var("SCOPED_RAW_LAN").map_or(true, |v| v.is_empty()) {
                return Err("stream_opts: allowed only from localhost (set SCOPED_RAW_LAN=1)".into());
            }
            let mut rebuild = false;
            if let Some(v) = msg.get("push") {
                crate::stream::PUSH.store(truthy(Some(v)), Relaxed);
            }
            if let Some(v) = msg.get("peak_reg") {
                rebuild |= crate::stream::PEAK_REG.swap(truthy(Some(v)), Relaxed) != truthy(Some(v));
            }
            if let Some(v) = msg.get("peak") {
                crate::stream::PEAK.store(truthy(Some(v)), Relaxed);
            }
            if let Some(v) = msg.get("single") {
                let b = truthy(Some(v));
                rebuild |= crate::stream::SINGLE.swap(b, Relaxed) != b;
            }
            if let Some(v) = msg.get("ram") {
                let m = num(v)?.clamp(0.0, 2.0) as u32;
                rebuild |= crate::stream::RAM.swap(m, Relaxed) != m; // restart the stream: GB is sent before G R
            }
            if let Some(v) = msg.get("gs_min") {
                crate::stream::GS_MIN.store(num(v)?.clamp(1.0, 5000.0) as u32, Relaxed);
            }
            if let Some(v) = msg.get("gs_ms") {
                crate::stream::GS_MS.store(num(v)?.clamp(0.0, 60000.0) as u32, Relaxed);
            }
            if let Some(v) = msg.get("single_sr") {
                let x = num(v)?.clamp(100e3, 3e6);
                rebuild |= crate::stream::single_sr() != x;
                crate::stream::SINGLE_SR.store(x.to_bits(), Relaxed);
            }
            if let Some(v) = msg.get("dual_sr") {
                let x = num(v)?.clamp(100e3, 3e6);
                rebuild |= crate::stream::dual_sr() != x;
                crate::stream::DUAL_SR.store(x.to_bits(), Relaxed);
            }
            crate::info!("stream_opts: {}", crate::stream::opts_json());
            let mut h = sh.hub();
            if rebuild {
                h.rebuild(); // timebase of a one-channel stream changes
                h.push_state();
            } else {
                h.wake.set(); // the device thread re-reads PUSH on its next step
            }
            let s: Arc<str> = json!({"type": "stream_opts", "opts": crate::stream::opts_json()}).to_string().into();
            h.send_ctl(cid, s);
        }
        "mirror_view" => {
            // {"cmd":"mirror_view","p":[ch1, ch2]}: stopped, the browser's picture for the scope's screen; chN = null
            // or (low, high) pairs per column in divisions above the screen centre
            let Some(Value::Array(p)) = msg.get("p") else { return Err("mirror_view: 'p' must be [ch1, ch2]".into()) };
            if p.len() != 2 {
                return Err("mirror_view: 'p' must be [ch1, ch2]".into());
            }
            let mut v: [Option<Vec<f32>>; 2] = [None, None];
            for (k, c) in p.iter().enumerate() {
                match c {
                    Value::Null => {}
                    Value::Array(a) if a.len() >= 16 && a.len() <= crate::device::MV_MAX && a.len() % 2 == 0 => {
                        v[k] = Some(a.iter().map(|x| x.as_f64().unwrap_or(0.0).clamp(-6.0, 6.0) as f32).collect());
                    }
                    _ => return Err("mirror_view: a channel is null or 16..2000 numbers, even count".into()),
                }
            }
            if v[0].is_some() && v[1].is_some() && v[0].as_ref().map(|a| a.len()) != v[1].as_ref().map(|a| a.len()) {
                return Err("mirror_view: both channels must have the same length".into());
            }
            let mut h = sh.hub();
            if !h.state.run {
                h.mview = Some(v);
                h.wake.set();
            }
        }
        "ack" => {
            let mut h = sh.hub();
            if let Some(c) = h.clients.get_mut(&cid) {
                c.ack_mode = true;
                if let Some(seq) = msg.get("seq").and_then(|s| s.as_f64()) {
                    match c.sent_seq.iter().position(|&x| x == seq) {
                        Some(i) => { c.sent_seq.drain(..=i); }
                        // unknown seq (daemon seq reset / stale ack): don't leave the sender blocked
                        None => c.sent_seq.clear(),
                    }
                }
                c.ack_ev.notify_one();
                c.notify.notify_one();
            }
        }
        "calib" => {
            let mut h = sh.hub();
            let Some(ch) = ch_index(msg.get("ch")) else { return Err("calib: ch must be 0 or 1".into()) };
            let rname = match msg.get("range") {
                v if truthy(v) => match v.unwrap().as_str() {
                    Some(s) => s.to_string(),
                    None => return Err(format!("calib: unknown range {}", py_repr_value(v.unwrap()))),
                },
                _ => h.cfg.meta.ch[ch].range.to_string(),
            };
            let known = hwmap::VRANGES.iter().any(|r| r.name == rname) || rname == "default";
            if !known {
                return Err(format!("calib: unknown range {}", state::py_repr_str(&rname)));
            }
            let z = match msg.get("zero") { None | Some(Value::Null) => None, Some(v) => Some(num(v)?) };
            let c = match msg.get("cpd") { None | Some(Value::Null) => None, Some(v) => Some(num(v)?) };
            let zr = match msg.get("zero_res") { None | Some(Value::Null) => None, Some(v) => Some(num(v)?) };
            let src = msg.get("src").and_then(|v| v.as_str()).filter(|s| matches!(*s, "meas" | "interp"));
            h.calib.set_full(ch, &rname, z, c, zr, src);
            h.rebuild();
            h.push_state();
            let s: Arc<str> = json!({"type": "calib", "calib": h.calib.data}).to_string().into();
            h.send_ctl(cid, s);
        }
        "get_calib" => {
            let mut h = sh.hub();
            let s: Arc<str> = json!({"type": "calib", "calib": h.calib.data}).to_string().into();
            h.send_ctl(cid, s);
        }
        "calib_meta" => {
            // {"cmd":"calib_meta","meta":{"date":"2026-10-28T12:00:00",...},"cores":[{..},{..}]} (tools/hw/calib_run.py)
            let mut h = sh.hub();
            h.calib.set_meta(msg.get("meta"), msg.get("cores"));
            h.push_state();
            let s: Arc<str> = json!({"type": "calib", "calib": h.calib.data}).to_string().into();
            h.send_ctl(cid, s);
        }
        "calib_zero" => {
            let mut h = sh.hub();
            let Some(ch) = ch_index(msg.get("ch")) else { return Err("calib_zero: ch must be 0 or 1".into()) };
            let (mean, cm_vdiv, cm_cpd, cm_range): (f64, f64, f64, &'static str);
            if h.cfg.meta.stream {
                if h.tail.is_empty() {
                    return Err("calib_zero: no samples yet".into());
                }
                let (mut sum, mut cnt) = (0u64, 0usize);
                for c in h.tail.iter() {
                    let s = if ch == 0 { &c.c1 } else { &c.c2 };
                    sum += s.iter().map(|&x| x as u64).sum::<u64>();
                    cnt += s.len();
                }
                mean = sum as f64 / cnt as f64;
                let cm = &h.cfg.meta.ch[ch];
                (cm_vdiv, cm_cpd, cm_range) = (cm.vdiv, cm.cpd, cm.range);
            } else {
                let Some(lr) = h.last_raw.clone() else { return Err("calib_zero: no frame yet".into()) };
                let s = lr.fr.chan(ch);
                mean = s.iter().map(|&x| x as u64).sum::<u64>() as f64 / s.len() as f64;
                let cm = &lr.fr.cfg.meta.ch[ch];
                (cm_vdiv, cm_cpd, cm_range) = (cm.vdiv, cm.cpd, cm.range);
            }
            let corr = if h.caps.offset { h.state.ch[ch].offset / cm_vdiv * cm_cpd } else { 0.0 };
            let zero = mean - corr;
            if h.caps.offset {
                // DAC driven: zero is ZERO_RAW + offset code, only a residual error can be corrected
                h.calib.set_full(ch, cm_range, None, None, Some(zero - hwmap::ZERO_RAW as f64), None);
            } else {
                h.calib.set(ch, cm_range, Some(zero), None);
            }
            h.rebuild();
            h.push_state();
            let s: Arc<str> = json!({"type": "calib", "calib": h.calib.data}).to_string().into();
            h.send_ctl(cid, s);
        }
        "rec_start" => {
            // {"cmd":"rec_start","max_s":60,"pre_s":1.0}  (both optional)
            let max_s = match msg.get("max_s") { None | Some(Value::Null) => rec::MAX_SECS_DEFAULT, Some(v) => num(v)? };
            let pre_s = match msg.get("pre_s") { None | Some(Value::Null) => rec::PRE_DEFAULT, Some(v) => num(v)? };
            sh.hub().rec_start(cid, max_s, pre_s)?;
        }
        "rec_stop" => {
            // any client may stop it
            let mut h = sh.hub();
            if h.rec.is_none() {
                return Err("запись не идёт".into());
            }
            h.rec_stop("stop");
        }
        "get_state" => {
            let mut h = sh.hub();
            let s: Arc<str> = h.state_msg().into();
            h.send_ctl(cid, s);
        }
        _ => {
            let r = match cmd {
                None => "None".to_string(),
                Some(v) => py_repr_value(v),
            };
            return Err(format!("unknown cmd {}", r));
        }
    }
    Ok(())
}

// ---------------------------------------------------------------- autoset
async fn autoset(sh: &Arc<Shared>) -> Result<(), String> {
    {
        let mut h = sh.hub();
        let st = &mut h.state;
        st.run = true;
        st.trig.mode = "auto".into();
        st.acq_mode = "normal".into();
        for c in st.ch.iter_mut() {
            c.offset = 0.0;
            if c.coupling == "GND" {
                c.coupling = "DC".into();
            }
        }
        if st.tdiv >= STREAM_TDIV {
            st.tdiv = 1e-3;
        }
        h.rebuild();
        h.push_state();
    }
    let cfg_id = |sh: &Arc<Shared>| sh.hub().cfg_id;
    let no_frames = || "autoset: no frames".to_string();
    let vdivs = hwmap::vdivs();
    let tdivs = hwmap::tdivs();
    for _ in 0..6 {
        let got = wait_raw(sh, cfg_id(sh), 2, 4.0).await.ok_or_else(no_frames)?;
        let mut h = sh.hub();
        let mut changed = false;
        for n in 0..NCH {
            let c = h.state.ch[n].clone();
            if !c.on || (n == 1 && !h.caps.ch2_vdiv) {
                continue;
            }
            let m = &got.fr.cfg.meta.ch[n];
            let s = &got.chans[n];
            let mn = *s.iter().min().unwrap() as f64;
            let mx = *s.iter().max().unwrap() as f64;
            let steps: Vec<f64> = vdivs.iter().map(|v| v * c.probe as f64).collect();
            let mut i = 0;
            let mut best = f64::MAX;
            for (k, st) in steps.iter().enumerate() {
                let d = (st - m.vdiv).abs();
                if d < best {
                    best = d;
                    i = k;
                }
            }
            let new = if mn <= 0.0 || mx >= 255.0 {
                steps[(i + 2).min(steps.len() - 1)]
            } else {
                let vmax = (mx - m.zero) / m.cpd * m.vdiv;
                let vmin = (mn - m.zero) / m.cpd * m.vdiv;
                let need = ((vmax - vmin) / 6.0).max(vmax.abs().max(vmin.abs()) / 3.8);
                steps.iter().copied().find(|&v| v >= need).unwrap_or(*steps.last().unwrap())
            };
            let new = g6(new);
            if new != c.vdiv {
                h.state.ch[n].vdiv = new;
                changed = true;
            }
        }
        if !changed {
            break;
        }
        h.rebuild();
        h.push_state();
    }
    let mut got = wait_raw(sh, cfg_id(sh), 2, 4.0).await.ok_or_else(no_frames)?;
    let pp: Vec<i64> = {
        let h = sh.hub();
        (0..NCH).map(|n| {
            if h.state.ch[n].on {
                *got.chans[n].iter().max().unwrap() as i64 - *got.chans[n].iter().min().unwrap() as i64
            } else { -1 }
        }).collect()
    };
    let src = if pp[0] >= pp[1] { 0 } else { 1 };
    for _ in 0..6 {
        let s = &got.chans[src];
        let mn = *s.iter().min().unwrap() as f64;
        let mx = *s.iter().max().unwrap() as f64;
        if mx - mn < 6.0 {
            break;
        }
        let (mid, hh) = ((mn + mx) / 2.0, (mx - mn) / 4.0);
        let mut cross: Vec<usize> = vec![];
        let mut armed = false;
        for (i, &x) in s.iter().enumerate() {
            let x = x as f64;
            if x < mid - hh {
                armed = true;
            } else if armed && x > mid + hh {
                cross.push(i);
                armed = false;
            }
        }
        let cur = sh.hub().state.tdiv;
        let new;
        if cross.len() >= 3 {
            let per = (cross[cross.len() - 1] - cross[0]) as f64 / (cross.len() - 1) as f64 / got.fr.cfg.meta.sr;
            let n0 = tdivs.iter().copied().find(|&v| v >= per * 3.0 / hwmap::XDIV).unwrap_or(*tdivs.last().unwrap());
            let cap = tdivs[tdivs.iter().position(|&v| v == 0.05).unwrap_or(tdivs.len() - 1)];
            new = n0.min(cap);
        } else if cur < 0.05 {
            new = hwmap::snap(cur * 10.0, &tdivs);
        } else {
            break;
        }
        if new == cur {
            break;
        }
        {
            let mut h = sh.hub();
            h.state.tdiv = new;
            h.rebuild();
            h.push_state();
        }
        got = wait_raw(sh, cfg_id(sh), 2, 4.0).await.ok_or_else(no_frames)?;
    }
    let mut h = sh.hub();
    let m = &got.fr.cfg.meta.ch[src];
    let s = &got.chans[src];
    let mn = *s.iter().min().unwrap() as f64;
    let mx = *s.iter().max().unwrap() as f64;
    h.state.trig.source = src;
    h.state.trig.slope = "rise".into();
    h.state.trig.level = g6(py_round(((mn + mx) / 2.0 - m.zero) / m.cpd * m.vdiv, 4));
    h.state.clamp_trig_level();
    h.rebuild();
    h.push_state();
    Ok(())
}

// ---------------------------------------------------------------- websocket session
fn ws_text(s: &str) -> Message {
    Message::Text(s.to_string().into())
}

/// a client that stopped reading (phone left the Wi-Fi) must not hold its sender for the kernel's 15 minutes
const SEND_TIMEOUT: Duration = Duration::from_secs(15);
/// no frame at all (not even a pong) for this long: the session is dropped
const IDLE_TIMEOUT: Duration = Duration::from_secs(75);

async fn send_t(tx: &mut futures_util::stream::SplitSink<WebSocket, Message>, m: Message) -> bool {
    matches!(tokio::time::timeout(SEND_TIMEOUT, tx.send(m)).await, Ok(Ok(())))
}

pub async fn ws_session(sh: Arc<Shared>, ws: WebSocket, peer: std::net::SocketAddr) {
    let cid = sh.next_client.fetch_add(1, Ordering::Relaxed);
    let is_local = peer.ip().to_canonical().is_loopback();
    let (mut tx, mut rx) = ws.split();
    let (notify, ack_ev) = {
        let mut h = sh.hub();
        let c = Client::new();
        let r = (c.notify.clone(), c.ack_ev.clone());
        h.clients.insert(cid, c);
        let nc = h.clients.len();
        h.status.insert("clients".into(), json!(nc));
        crate::info!("client ({}, {}) connected ({} total)", peer.ip(), peer.port(), h.clients.len());
        r
    };
    // initial messages
    let (state_msg, status_msg) = {
        let mut h = sh.hub();
        let sm = h.state_msg();
        let st = h.status_msg();
        if h.cfg.meta.stream {
            if let Some(m) = h.stream_meta.clone() {
                let c = h.clients.get_mut(&cid).unwrap();
                c.push_stream(SqItem::Text(m));
                c.notify.notify_one();
            }
        } else if h.latest.is_some() {
            h.clients.get_mut(&cid).unwrap().notify.notify_one();
        }
        (sm, st)
    };
    let hello_msg = json!({"type": "hello", "cid": cid}).to_string();
    let last_rx = Arc::new(Mutex::new(Instant::now()));
    let sender = {
        let sh = sh.clone();
        let last_rx = last_rx.clone();
        tokio::spawn(async move {
            if !send_t(&mut tx, ws_text(&hello_msg)).await || !send_t(&mut tx, ws_text(&state_msg)).await || !send_t(&mut tx, ws_text(&status_msg)).await {
                return;
            }
            let mut ping = tokio::time::interval(Duration::from_secs(20));
            ping.tick().await;
            loop {
                tokio::select! {
                    _ = notify.notified() => {}
                    _ = ping.tick() => {
                        if last_rx.lock().unwrap().elapsed() > Duration::from_secs(40) {
                            let _ = tx.close().await;
                            return;
                        }
                        if !send_t(&mut tx, Message::Ping(Vec::new().into())).await { return; }
                        continue;
                    }
                }
                // drain control texts and stream items
                let (ctl, items, stream_mode) = {
                    let mut h = sh.hub();
                    let stream_mode = h.cfg.meta.stream;
                    let Some(c) = h.clients.get_mut(&cid) else { return };
                    let ctl: Vec<Arc<str>> = c.ctl.drain(..).collect();
                    let items: Vec<SqItem> = c.sq.drain(..).collect();
                    c.sq_bytes = 0;
                    c.nsent += (ctl.len() + items.len()) as u64;
                    (ctl, items, stream_mode)
                };
                for t in ctl {
                    if !send_t(&mut tx, ws_text(&t)).await { return; }
                }
                for it in items {
                    let m = match it {
                        SqItem::Text(t) => ws_text(&t),
                        SqItem::Chunk(c) => Message::Binary(c.encode().into()),
                    };
                    if !send_t(&mut tx, m).await { return; }
                }
                if stream_mode {
                    continue;
                }
                loop {
                    let wait = {
                        let h = sh.hub();
                        match h.clients.get(&cid) {
                            Some(c) => c.ack_mode && c.sent_seq.len() >= ACK_MAX_INFLIGHT,
                            None => return,
                        }
                    };
                    if !wait { break; }
                    // keep servicing ctl/ping while waiting; a lost/unknown ack must not stall forever
                    tokio::select! {
                        _ = ack_ev.notified() => {}
                        _ = notify.notified() => {
                            let ctl: Vec<Arc<str>> = {
                                let mut h = sh.hub();
                                match h.clients.get_mut(&cid) {
                                    Some(c) => { let v: Vec<_> = c.ctl.drain(..).collect(); c.nsent += v.len() as u64; v }
                                    None => return,
                                }
                            };
                            for t in ctl {
                                if !send_t(&mut tx, ws_text(&t)).await { return; }
                            }
                        }
                        _ = ping.tick() => {
                            if last_rx.lock().unwrap().elapsed() > Duration::from_secs(40) {
                                let _ = tx.close().await;
                                return;
                            }
                            if !send_t(&mut tx, Message::Ping(Vec::new().into())).await { return; }
                        }
                        _ = tokio::time::sleep(Duration::from_secs(1)) => {
                            let mut h = sh.hub();
                            match h.clients.get_mut(&cid) {
                                Some(c) => c.sent_seq.clear(),
                                None => return,
                            }
                        }
                    }
                }
                let pkt = {
                    let mut h = sh.hub();
                    let latest = h.latest.clone();
                    let Some(c) = h.clients.get_mut(&cid) else { return };
                    match latest {
                        Some(p) if p.n as i64 != c.sent_n => {
                            if c.sent_n >= 0 && p.n as i64 > c.sent_n + 1 {
                                c.ndrop += (p.n as i64 - c.sent_n - 1) as u64;
                            }
                            c.sent_n = p.n as i64;
                            if c.ack_mode {
                                c.sent_seq.push(p.hdr.seq as f64);
                            }
                            c.nsent += 1;
                            Some(p)
                        }
                        _ => None,
                    }
                };
                if let Some(p) = pkt {
                    let data = p.encode(crate::frame::now_unix());
                    if !send_t(&mut tx, Message::Binary(data.into())).await { return; }
                }
            }
        })
    };
    let mut sender = sender;
    loop {
        let m = tokio::select! {
            _ = &mut sender => break,
            r = tokio::time::timeout(IDLE_TIMEOUT, rx.next()) => match r {
                Ok(Some(m)) => m,
                Ok(None) => break,
                Err(_) => {
                    crate::info!("client ({}, {}) idle for {} s: dropped", peer.ip(), peer.port(), IDLE_TIMEOUT.as_secs());
                    break;
                }
            },
        };
        match m {
            Ok(Message::Text(t)) => {
                *last_rx.lock().unwrap() = Instant::now();
                handle(&sh, cid, is_local, t.as_str()).await;
            }
            Ok(Message::Close(_)) | Err(_) => break,
            Ok(_) => {
                *last_rx.lock().unwrap() = Instant::now();
            }
        }
        if sender.is_finished() {
            break;
        }
    }
    sender.abort();
    let mut h = sh.hub();
    if let Some(c) = h.clients.remove(&cid) {
        let nc = h.clients.len();
        h.status.insert("clients".into(), json!(nc));
        crate::info!("client ({}, {}) gone (sent {}, dropped {})", peer.ip(), peer.port(), c.nsent, c.ndrop);
    }
}

// ---------------------------------------------------------------- ticker
pub async fn ticker(sh: Arc<Shared>) {
    let (mut last_pub, mut last_acq) = {
        let h = sh.hub();
        (h.pkt_n, h.n_acq)
    };
    let mut t0 = Instant::now();
    loop {
        tokio::time::sleep(Duration::from_secs(1)).await;
        let t = Instant::now();
        let dt = t.duration_since(t0).as_secs_f64();
        t0 = t;
        let mut h = sh.hub();
        let fps = py_round((h.pkt_n - last_pub) as f64 / dt, 1);
        let acq = py_round((h.n_acq - last_acq) as f64 / dt, 1);
        let drops: u64 = h.clients.values().map(|c| c.ndrop).sum();
        h.status.insert("fps".into(), json!(fps));
        h.status.insert("acq_fps".into(), json!(acq));
        h.status.insert("drops".into(), json!(drops));
        if let Some(w) = h.recorder.as_ref() {
            let d = w.dropped.load(Ordering::Relaxed);
            h.status.insert("rec_file_drops".into(), json!(d));
        }
        h.rec_tick();
        last_pub = h.pkt_n;
        last_acq = h.n_acq;
        if !h.clients.is_empty() {
            let s: Arc<str> = h.status_msg().into();
            h.broadcast(s);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk(tag: &str) -> (Arc<Shared>, PathBuf) {
        let dir = std::env::temp_dir().join(format!("hub-rec-{}-{}", std::process::id(), tag));
        let _ = std::fs::remove_dir_all(&dir);
        let args = crate::Args { port: 0, host: "127.0.0.1".into(), mock: true, tmc_module: "tmc".into(), cali: None, web: String::new(),
            calib: String::new(), record: None, rec_dir: Some(dir.to_string_lossy().into_owned()), verbose: false, allow_shell: false, no_mirror: false, allow_hosts: vec![], stop_file: None };
        let sh = Shared::new(args, None);
        {
            let mut h = sh.hub();
            h.state.tdiv = 0.01;
            h.state.run = true;
            h.rebuild();
            assert!(h.cfg.meta.stream);
            h.clients.insert(1, Client::new());
            h.clients.insert(2, Client::new());
        }
        (sh, dir)
    }

    fn feed(sh: &Arc<Shared>, seg: u32, index: u64, n: usize, meta: bool) {
        let mut s = sh.sink();
        if meta {
            let ch = HdrCh { zero: 128.0, cpd: 25.0, vdiv: 1.0, on: true };
            let j = json!({"type": "stream", "seg": seg, "from_index": index, "nch": 2, "tdiv": 0.01, "sr_nominal": 1e5,
                           "ch": [{"zero": 128.0, "cpd": 25.0, "vdiv": 1.0, "on": true}, {"zero": 128.0, "cpd": 25.0, "vdiv": 1.0, "on": true}]});
            s.post_stream(StreamItem::Meta { json: j.to_string(), ch: [ch.clone(), ch] });
        }
        s.post_stream(StreamItem::Chunk(Arc::new(StreamChunk { seg, index, n, flags: 0, sr: 1e5, sr_src: 0, t_end: 1.0,
            c1: vec![130; n], c2: vec![120; n], nch: 2, pk: None })));
    }

    fn ctl(sh: &Arc<Shared>, cid: u64) -> Vec<Value> {
        let mut h = sh.hub();
        h.clients.get_mut(&cid).unwrap().ctl.drain(..).map(|s| serde_json::from_str(&s).unwrap()).collect()
    }

    fn wait_saved(sh: &Arc<Shared>) {
        for _ in 0..100 {
            if sh.hub().rec_pending() == 0 {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        panic!("recording not saved");
    }

    #[tokio::test]
    async fn foreign_clients_are_locked_out_and_anyone_can_stop() {
        let (sh, dir) = mk("lock");
        feed(&sh, 1, 0, 1000, true);
        handle(&sh, 1, true, r#"{"cmd":"rec_start","max_s":30,"pre_s":1}"#).await;
        assert!(ctl(&sh, 1).iter().all(|m| m["type"] != "error"), "start refused");
        assert!(sh.hub().rec.is_some());
        let _ = ctl(&sh, 2);
        for c in [r#"{"cmd":"set","path":"tdiv","value":0.05}"#, r#"{"cmd":"stop"}"#, r#"{"cmd":"run"}"#, r#"{"cmd":"autoset"}"#,
                  r#"{"cmd":"single"}"#, r#"{"cmd":"set","path":"ch.0.on","value":false}"#, r#"{"cmd":"raw","c":"X"}"#,
                  r#"{"cmd":"calib_zero","ch":0}"#, r#"{"cmd":"stream_opts","push":false}"#, r#"{"cmd":"rec_start"}"#] {
            handle(&sh, 2, true, c).await;
            let m = ctl(&sh, 2);
            let e = m.iter().find(|m| m["type"] == "error").unwrap_or_else(|| panic!("{} was not rejected", c));
            if !c.contains("rec_start") {
                assert_eq!(e["code"], "rec_locked", "{}", c);
            }
        }
        assert_eq!(sh.hub().state.tdiv, 0.01, "foreign set must not change the state");
        assert!(sh.hub().state.run);
        // read-only commands stay open
        handle(&sh, 2, true, r#"{"cmd":"get_state"}"#).await;
        assert!(ctl(&sh, 2).iter().any(|m| m["type"] == "state"));
        feed(&sh, 1, 1000, 1000, false);
        // any client stops it
        handle(&sh, 2, true, r#"{"cmd":"rec_stop"}"#).await;
        assert!(sh.hub().rec.is_none());
        wait_saved(&sh);
        let id = sh.hub().status["rec_last"]["id"].as_str().unwrap().to_string();
        let mut chunks = 0;
        let h = rec::read_records(std::fs::File::open(rec::path_of(&dir, &id)).unwrap(), |r| {
            if let rec::Record::Chunk(_) = r {
                chunks += 1
            }
            Ok(())
        }).unwrap();
        assert_eq!(chunks, 2, "pre-history chunk + one live chunk");
        assert_eq!(h["samples"], 2000);
        assert_eq!(h["pre_samples"], 1000);
        assert_eq!(h["end_reason"], "stop");
        // unlocked again, and a second stop is an error
        handle(&sh, 2, true, r#"{"cmd":"set","path":"tdiv","value":0.02}"#).await;
        assert_eq!(sh.hub().state.tdiv, 0.02);
        handle(&sh, 2, true, r#"{"cmd":"rec_stop"}"#).await;
        assert!(ctl(&sh, 2).iter().any(|m| m["type"] == "error"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn recording_survives_owner_disconnect_and_ends_by_time() {
        let (sh, dir) = mk("owner");
        feed(&sh, 1, 0, 500, true);
        handle(&sh, 1, true, r#"{"cmd":"rec_start","max_s":5}"#).await;
        sh.hub().clients.remove(&1); // the owner's phone vanished
        feed(&sh, 1, 500, 500, false);
        assert!(sh.hub().rec.is_some(), "owner drop must not end the recording");
        handle(&sh, 2, true, r#"{"cmd":"stop"}"#).await;
        assert!(ctl(&sh, 2).iter().any(|m| m["code"] == "rec_locked"));
        // wall-clock limit reached with no data flowing: the 1 Hz tick ends it
        sh.hub().rec.as_mut().unwrap().started = Instant::now() - Duration::from_secs(10);
        sh.hub().rec_tick();
        assert!(sh.hub().rec.is_none());
        wait_saved(&sh);
        assert_eq!(sh.hub().status["rec_last"]["end_reason"], "time");
        assert_eq!(sh.hub().status["rec"]["on"], false);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn start_needs_a_running_stream() {
        let (sh, dir) = mk("need");
        handle(&sh, 1, true, r#"{"cmd":"rec_start"}"#).await; // no data yet
        assert!(ctl(&sh, 1).iter().any(|m| m["type"] == "error"));
        feed(&sh, 1, 0, 100, true);
        handle(&sh, 1, true, r#"{"cmd":"stop"}"#).await;
        let _ = ctl(&sh, 1);
        handle(&sh, 1, true, r#"{"cmd":"rec_start"}"#).await;
        assert!(ctl(&sh, 1).iter().any(|m| m["type"] == "error"), "stopped instrument");
        assert!(sh.hub().rec.is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn owner_run_stop_ends_the_recording() {
        let (sh, dir) = mk("runstop");
        feed(&sh, 1, 0, 100, true);
        handle(&sh, 1, true, r#"{"cmd":"rec_start"}"#).await;
        handle(&sh, 1, true, r#"{"cmd":"stop"}"#).await;
        assert!(sh.hub().rec.is_none());
        wait_saved(&sh);
        assert_eq!(sh.hub().status["rec_last"]["end_reason"], "run_stop");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn tail_is_capped_whatever_the_timebase() {
        let mut t: VecDeque<Arc<StreamChunk>> = VecDeque::new();
        let mut n = 0usize;
        let mk = |i: u64| Arc::new(StreamChunk { seg: 1, index: i * 100, n: 100, flags: 0, sr: 1e5, sr_src: 0, t_end: 0.0,
            c1: vec![0; 100], c2: vec![0; 100], nch: 2, pk: None });
        for i in 0..1000 {
            let c = mk(i);
            n += c.n;
            t.push_back(c);
            // a 100 s/div screen would want 10^8 samples
            trim_tail(&mut t, &mut n, 1e8, 5000);
        }
        assert!(n <= 5000 + 100, "tail {} samples", n);
        assert!(n >= 5000, "but not less than the cap");
        assert_eq!(n, t.iter().map(|c| c.n).sum::<usize>());
        // the screen window keeps working below the cap
        let (mut t2, mut n2) = (VecDeque::new(), 0usize);
        for i in 0..100 {
            let c = mk(i);
            n2 += c.n;
            t2.push_back(c);
            trim_tail(&mut t2, &mut n2, 1000.0, 5000);
        }
        assert!((1000..1100).contains(&n2), "{}", n2);
    }

    #[tokio::test]
    async fn hub_tail_uses_the_cap() {
        let (sh, dir) = mk("tailcap");
        {
            let mut h = sh.hub();
            h.state.tdiv = 50.0;
            h.rebuild();
            h.tail_cap = 3000;
        }
        feed(&sh, 1, 0, 100, true);
        for i in 1..200u64 {
            feed(&sh, 1, i * 100, 100, false);
        }
        let h = sh.hub();
        assert!(h.tail_n <= 3100, "tail {}", h.tail_n);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
