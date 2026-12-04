//! Threaded daemon core: SPI reader thread + USB-TMC command/writer thread + watchdog thread.
//! Protocol and reply bytes follow daemon/tmcd3.lua exactly (see docs/API.md section 1).
//!
//! Locking order (never reversed): `fpga` -> `slot`. `wake`, `pool`, `rd_err` are leaf locks.
//!
//! Dataflow for F?:
//!   reader thread:  poll status -> read ring (SPI) -> re-arm -> put the frame into `slot`
//!   command thread: take frame from `slot` -> write header+data to usb_tmc
//! so the SPI read of frame k+1 overlaps the USB write of frame k.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU32, Ordering::SeqCst};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use crate::fpga::{g_len, write_frame_header, Fpga, SpiErr, NMAX, OUTSZ, PK_LEN, RING};
use crate::hal::{Usb, Wd};
use crate::proto::{self, Item};

pub const REQMAX: usize = 4096;
pub const WCHUNK: usize = 16384;
pub const DMAX: usize = 8192;
pub const XMAX: usize = 8000;
pub const X_TIMEOUT_NS: u64 = 25_000_000_000;
pub const PRE_AGE_NS: u64 = 500_000_000;
pub const SPIN_NS: u64 = 6_000_000;
/// idle this long: poll slowly
const IDLE_NS: u64 = 1_000_000_000;
pub const PUSH_MIN: usize = 1000;
pub const PUSH_MS: u32 = 20;
/// a worker thread silent for this long stops the watchdog from being petted (real hang)
pub const STALE_NS: u64 = 2_000_000_000;
pub const PET_PERIOD: Duration = Duration::from_millis(100);
/// RAM stream buffer (command GB): bytes per lane. The FPGA ring holds ~33 ms at 2.5 MS/s; the reader thread
/// drains it into this buffer so a host-side stall of up to BB_LANE/sr seconds costs no samples.
pub const BB_LANE: usize = 4 << 20;
/// no G for this long: the drain stops (paused or gone host; F? stops it at once); the next G restarts it with a gap.
/// Longer than any stall the buffer is meant to ride out.
const BB_IDLE_NS: u64 = 3_000_000_000;
/// data bytes one drain step may read: 3/4 of the ring per lane in both modes (2.5 MS/s: ~25 ms late is fine)
/// GB Z: most samples per lane in one reply. 1 lane 30696 = 3 whole 10240-byte TMC messages with the peak trailer:
/// one host round carries 3 messages (29.10 night: 1 lane at 16000 got 1 message per round, 2.4M at most)
pub const BB_ZMAX: usize = 30696;
const BB_ROOM: usize = 2 * (RING as usize * 3 / 4);

/// RAM copy of the gapless stream, filled by the reader thread (drain_step), emptied by G
pub struct BigBuf {
    lane: [VecDeque<u8>; 2],
    /// header byte 11 of the data inside (lane count + mask)
    lanes: u8,
    /// G flags waiting for the next reply: bit0 gap, bit1 re-arm
    flags: u8,
    d: u16,
    e: u16,
    /// samples handed out (TO1G ptr field in GB mode)
    pos: u32,
    /// bumped by every reset: a drain read that started before it is dropped
    gen: u32,
    need_reset: bool,
    last_ns: u64,
    // statistics for `GB ?`
    fovf: u32,
    rovf: u32,
    lag_max_us: u64,
    fill_max: usize,
    drains: u64,
}

impl BigBuf {
    fn new() -> BigBuf {
        BigBuf { lane: [VecDeque::new(), VecDeque::new()], lanes: 2, flags: 0, d: 0, e: 0, pos: 0, gen: 0, need_reset: false,
            last_ns: 0, fovf: 0, rovf: 0, lag_max_us: 0, fill_max: 0, drains: 0 }
    }

    /// GB 0: give the RAM back (clear() keeps the capacity, up to 2 x BB_LANE)
    fn shrink(&mut self) {
        self.lane[0] = VecDeque::new();
        self.lane[1] = VecDeque::new();
    }

    fn reset(&mut self, lanes: u8) {
        self.lane[0].clear();
        self.lane[1].clear();
        self.lanes = lanes;
        self.gen = self.gen.wrapping_add(1);
        self.need_reset = true;
        self.last_ns = 0;
    }

    fn stats(&mut self, mode: u8) -> String {
        let r = format!("GB {} fovf={} rovf={} lagmax_us={} fillmax={} fill={} drains={} cap={}", mode, self.fovf, self.rovf,
            self.lag_max_us, self.fill_max, self.lane[0].len(), self.drains, BB_LANE);
        self.fovf = 0;
        self.rovf = 0;
        self.lag_max_us = 0;
        self.fill_max = 0;
        self.drains = 0;
        r
    }
}

impl From<SpiErr> for String {
    fn from(_: SpiErr) -> String {
        "spi ioctl failed".to_string()
    }
}
type CR<T> = Result<T, String>;

// ------------------------------------------------------------------ time
fn epoch() -> &'static Instant {
    static E: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
    E.get_or_init(Instant::now)
}
pub fn now_ns() -> u64 {
    epoch().elapsed().as_nanos() as u64 + 1
}
pub fn sleep_us(us: u64) {
    std::thread::sleep(Duration::from_micros(us));
}

// ------------------------------------------------------------------ shared state
/// ARMv5 has no 64-bit atomics: a tiny mutex-backed cell with the same load/store API.
pub struct AtomicU64(Mutex<u64>);
impl AtomicU64 {
    pub fn new(v: u64) -> Self {
        AtomicU64(Mutex::new(v))
    }
    pub fn load(&self, _o: std::sync::atomic::Ordering) -> u64 {
        *self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub fn store(&self, v: u64, _o: std::sync::atomic::Ordering) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = v;
    }
    pub fn compare_exchange(&self, cur: u64, new: u64, _s: std::sync::atomic::Ordering, _f: std::sync::atomic::Ordering) -> Result<u64, u64> {
        let mut g = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if *g == cur {
            *g = new;
            Ok(cur)
        } else {
            Err(*g)
        }
    }
}

pub struct Frame {
    pub buf: Vec<u8>,
    /// samples per channel
    pub n: usize,
    pub flags: u8,
    /// configuration generation the frame was acquired under
    pub gen: u32,
    /// stream chunk (header already in buf) instead of an F? frame
    pub push: bool,
    /// header byte 11 (Fpga::lanes_byte) at acquisition time
    pub lanes: u8,
}

impl Frame {
    pub fn new() -> Frame {
        Frame { buf: vec![0u8; OUTSZ], n: 0, flags: 0, gen: 0, push: false, lanes: 2 }
    }
}

/// samples per lane of the on-scope screen copy (= ui::UI_N)
pub const MIRROR_N: usize = 4000;
/// at most one mirror picture per this period (the UI redraws every 0.12 s while the host is active)
const MIRROR_NS: u64 = 100_000_000;
/// roll pictures: every 200 ms (the stream already loads the CPU)
const MIRROR_ROLL_NS: u64 = 200_000_000;
/// samples per second per lane the roll looks at
const MIRROR_SPS: f64 = 250e3;

/// What the host shows (command HV), so the on-scope screen can label and measure the mirrored data
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct HostView {
    /// sample rate of the data the host reads, S/s
    pub sr: f64,
    /// host time/div, s
    pub tdiv: f64,
    pub on: [bool; 2],
    /// V/div including the probe
    pub vdiv: [f64; 2],
    /// ADC codes per division and the code of 0 V
    pub cpd: [f64; 2],
    pub zero: [f64; 2],
}

/// Copy of what the host just received, for the on-scope screen: while the host is active the UI may not
/// read the FPGA (ui_try_fpga), so it draws this instead. Filled from memory only, never with an SPI access.
pub struct Mirror {
    /// CH1 samples then CH2 samples, `n` each (a channel the host did not read holds 128)
    pub d: Vec<u8>,
    pub n: usize,
    /// input samples per sample of `d` (min/max reduction)
    pub dec: f64,
    /// channels present: bit0 CH1, bit1 CH2
    pub chm: u8,
    /// bumped by every new picture
    pub seq: u32,
    /// from the gapless stream: a roll picture (newest at the right) instead of a triggered F? frame
    pub stream: bool,
    pub hv: Option<HostView>,
    t_ns: u64,
    roll: Roll,
    /// MV: channels of the still picture written so far, its length per channel
    vmask: u8,
    vn: usize,
}

/// stream -> roll picture: MIRROR_N/2 buckets of `b` samples, each kept as (min, max) in time order
struct Roll {
    b: usize,
    /// look at every s-th sample only (min/max of a bucket from a subset)
    s: usize,
    lb: u8,
    cnt: [usize; 2],
    /// open bucket per lane: first sample, min, max
    first: [u8; 2],
    lo: [u8; 2],
    hi: [u8; 2],
    ring: [Vec<u8>; 2],
    /// next bucket to write, buckets written (<= MIRROR_N/2)
    w: usize,
    filled: usize,
}

impl Roll {
    fn new() -> Roll {
        Roll { b: 0, s: 1, lb: 0, cnt: [0; 2], first: [0; 2], lo: [0; 2], hi: [0; 2], ring: [vec![128; MIRROR_N], vec![128; MIRROR_N]], w: 0, filled: 0 }
    }

    fn reset(&mut self, b: usize, s: usize, lb: u8) {
        self.b = b;
        self.s = s;
        self.lb = lb;
        self.cnt = [0; 2];
        self.w = 0;
        self.filled = 0;
    }

    /// lane-major chunk, n samples per lane. Runs in the SCHED_FIFO drain: no per-sample bookkeeping beyond
    /// min/max; a bucket's pair is ordered by its first vs last sample (rising -> (min, max))
    fn feed(&mut self, d: &[u8], n: usize) {
        let nl = lanes(self.lb);
        let (b, w0) = (self.b, self.w);
        let mut w = w0;
        let mut closed = 0;
        for i in 0..nl {
            let src = &d[i * n..(i + 1) * n];
            let (mut cnt, mut first, mut lo, mut hi) = (self.cnt[i], self.first[i], self.lo[i], self.hi[i]);
            w = w0;
            closed = 0;
            let mut p = 0;
            while p < src.len() {
                let part = &src[p..p + (b - cnt).min(src.len() - p)];
                if cnt == 0 {
                    first = part[0];
                    lo = 255;
                    hi = 0;
                }
                for &v in part.iter().step_by(self.s) {
                    lo = lo.min(v);
                    hi = hi.max(v);
                }
                cnt += part.len();
                p += part.len();
                if cnt == b {
                    let (x, y) = if first <= part[part.len() - 1] { (lo, hi) } else { (hi, lo) };
                    self.ring[i][2 * w] = x;
                    self.ring[i][2 * w + 1] = y;
                    w = (w + 1) % (MIRROR_N / 2);
                    closed += 1;
                    cnt = 0;
                }
            }
            self.cnt[i] = cnt;
            self.first[i] = first;
            self.lo[i] = lo;
            self.hi[i] = hi;
        }
        self.w = w;
        self.filled = (self.filled + closed).min(MIRROR_N / 2);
    }
}

/// lane index -> channel for header byte 11
fn lane_chans(lb: u8) -> &'static [usize] {
    if lanes(lb) == 2 {
        &[0, 1]
    } else if lb >> 4 == 2 {
        &[1]
    } else {
        &[0]
    }
}

/// reduce `src` to `out.len()` samples (even), keeping each bucket's min and max in time order
fn minmax_into(src: &[u8], out: &mut [u8]) {
    let n = src.len();
    let m = out.len();
    if n <= m {
        out[..n].copy_from_slice(src);
        return;
    }
    for j in 0..m / 2 {
        let a = j * 2 * n / m;
        let b = &src[a..((j + 1) * 2 * n / m).max(a + 1)];
        let (mut lo, mut hi, mut ilo, mut ihi) = (255u8, 0u8, 0, 0);
        for (i, &v) in b.iter().enumerate() {
            if v < lo {
                lo = v;
                ilo = i;
            }
            if v > hi {
                hi = v;
                ihi = i;
            }
        }
        let (x, y) = if ilo <= ihi { (lo, hi) } else { (hi, lo) };
        out[2 * j] = x;
        out[2 * j + 1] = y;
    }
}

impl Mirror {
    fn new() -> Mirror {
        Mirror { d: vec![128u8; 2 * MIRROR_N], n: 0, dec: 1.0, chm: 0, seq: 0, stream: false, hv: None, t_ns: 0, roll: Roll::new(), vmask: 0, vn: 0 }
    }

    /// publish a triggered frame: lane-major `src`, n per lane, reduced to at most MIRROR_N
    fn put_frame(&mut self, src: &[u8], n: usize, lb: u8) {
        let m = n.min(MIRROR_N);
        self.d.fill(128);
        self.chm = 0;
        for (i, &c) in lane_chans(lb).iter().enumerate() {
            minmax_into(&src[i * n..(i + 1) * n], &mut self.d[c * m..(c + 1) * m]);
            self.chm |= 1 << c;
        }
        self.n = m;
        self.dec = n as f64 / m as f64;
        self.stream = false;
        self.seq = self.seq.wrapping_add(1);
    }

    /// MV: channel `k` of a still picture of the host (it is stopped, nothing else feeds the mirror): `v` = n codes,
    /// (min, max) pairs spanning the host's 10 divisions; published once every channel of `chm` arrived
    fn put_view(&mut self, chm: u8, k: usize, v: &[u8]) -> bool {
        let Some(hv) = self.hv else { return false };
        let n = v.len();
        if chm == 0 || chm > 3 || k > 1 || chm & 1 << k == 0 || n < 16 || n > MIRROR_N || n % 2 != 0 {
            return false;
        }
        if chm.trailing_zeros() as usize == k {
            self.d.fill(128); // the UI copies d only after seq changes
            self.vmask = 0;
            self.vn = n;
        } else if n != self.vn || self.vmask & (chm & ((1 << k) - 1)) == 0 {
            return false;
        }
        self.d[k * n..(k + 1) * n].copy_from_slice(v);
        self.vmask |= 1 << k;
        if self.vmask == chm {
            self.n = n;
            self.chm = chm;
            self.dec = hv.sr * hv.tdiv * 10.0 / n as f64;
            self.stream = true;
            self.roll.b = 0;
            self.seq = self.seq.wrapping_add(1);
            self.vmask = 0;
        }
        true
    }

    /// publish the roll ring, oldest bucket first (not yet written buckets stay 128 on the left)
    fn put_roll(&mut self) {
        let r = &self.roll;
        let m = MIRROR_N;
        self.d.fill(128);
        self.chm = 0;
        let skip = m / 2 - r.filled;
        for (i, &c) in lane_chans(r.lb).iter().enumerate() {
            for k in 0..r.filled {
                let q = (r.w + m / 2 - r.filled + k) % (m / 2);
                self.d[c * m + 2 * (skip + k)] = r.ring[i][2 * q];
                self.d[c * m + 2 * (skip + k) + 1] = r.ring[i][2 * q + 1];
            }
            self.chm |= 1 << c;
        }
        self.n = m;
        self.dec = r.b as f64 / 2.0;
        self.stream = true;
        self.seq = self.seq.wrapping_add(1);
    }
}

pub struct Shared {
    pub fpga: Mutex<Fpga>,
    slot: Mutex<Option<Box<Frame>>>,
    cv: Condvar,
    wake: Mutex<bool>,
    wcv: Condvar,
    pool: Mutex<VecDeque<Box<Frame>>>,
    rd_err: Mutex<Option<String>>,
    pub quit: AtomicBool,
    pub pre_en: AtomicBool,
    want_pre: AtomicBool,
    demand: AtomicBool,
    push: AtomicBool,
    gen: AtomicU32,
    push_min: AtomicU32,
    push_ms: AtomicU32,
    push_last: AtomicU64,
    /// end time of the last host command (monotonic ns), see audit F-4
    pub tf: AtomicU64,
    /// the command thread is inside a command right now (F? waits included)
    pub busy: AtomicBool,
    pub hb_cmd: AtomicU64,
    pub hb_rd: AtomicU64,
    /// frames delivered to the host / grabbed by the UI (diagnostics)
    pub frames: AtomicU32,
    pub bb: Mutex<BigBuf>,
    /// GB mode: 0 off (G reads the FPGA ring directly), 1 RAM buffer, 2 RAM buffer + SCHED_FIFO drain
    bb_mode: AtomicU32,
    /// time of the last G in GB mode (0 = drain stopped). Non-zero is set only by the command thread
    /// (do_bb_stream); zeroed by the drain on idle (compare_exchange) or by any direct ring reader.
    bb_t: AtomicU64,
    /// host-set (pre_en, trig_off) parked by host_left(), restored on the next host command
    parked: Mutex<Option<(bool, i32)>>,
    /// latest host data for the on-scope screen (see Mirror); writers only try_lock, never wait
    pub mirror: Mutex<Mirror>,
    /// time/div steps asked on the scope's touch screen while the host drives it, taken by the host with `UR`
    pub ui_tstep: AtomicI32,
}

impl Shared {
    pub fn new(fpga: Fpga) -> Arc<Shared> {
        let t = now_ns();
        Arc::new(Shared {
            fpga: Mutex::new(fpga),
            slot: Mutex::new(None),
            cv: Condvar::new(),
            wake: Mutex::new(false),
            wcv: Condvar::new(),
            pool: Mutex::new(VecDeque::new()),
            rd_err: Mutex::new(None),
            quit: AtomicBool::new(false),
            pre_en: AtomicBool::new(true),
            want_pre: AtomicBool::new(false),
            demand: AtomicBool::new(false),
            push: AtomicBool::new(false),
            gen: AtomicU32::new(1),
            push_min: AtomicU32::new(PUSH_MIN as u32),
            push_ms: AtomicU32::new(PUSH_MS),
            push_last: AtomicU64::new(0),
            tf: AtomicU64::new(0),
            parked: Mutex::new(None),
            busy: AtomicBool::new(false),
            hb_cmd: AtomicU64::new(t),
            hb_rd: AtomicU64::new(t),
            frames: AtomicU32::new(0),
            bb: Mutex::new(BigBuf::new()),
            bb_mode: AtomicU32::new(0),
            bb_t: AtomicU64::new(0),
            mirror: Mutex::new(Mirror::new()),
            ui_tstep: AtomicI32::new(0),
        })
    }

    /// a frame the host got (lane-major payload, n per lane): copy it for the screen, at most every MIRROR_NS
    fn mirror_frame(&self, d: &[u8], n: usize, lb: u8) {
        let t = now_ns();
        let Ok(mut m) = self.mirror.try_lock() else { return };
        if n < 16 || (m.t_ns != 0 && t.saturating_sub(m.t_ns) < MIRROR_NS) {
            return;
        }
        m.t_ns = t;
        m.roll.b = 0; // the next stream starts a fresh roll
        m.put_frame(d, n, lb);
    }

    /// a drained stream chunk (lane-major, n per lane) -> roll buckets sized so the picture spans the host's
    /// 10 divisions (needs HV); published at most every MIRROR_ROLL_NS
    fn mirror_stream(&self, d: &[u8], n: usize, lb: u8) {
        let Ok(mut m) = self.mirror.try_lock() else { return };
        let Some(hv) = m.hv else { return };
        let b = ((hv.tdiv * 10.0 * hv.sr / (MIRROR_N / 2) as f64).round() as usize).max(2);
        // the drain is SCHED_FIFO: min/max of every sample cost ~26% CPU at 1.25M x2 on the scope (29.10) and the
        // host fell behind (x0.88); MIRROR_SPS per lane is plenty for the scope's own screen
        let st = ((hv.sr / MIRROR_SPS).ceil() as usize).clamp(1, (b / 2).max(1));
        if m.roll.b != b || m.roll.s != st || m.roll.lb != lb {
            m.roll.reset(b, st, lb);
        }
        m.roll.feed(d, n);
        let t = now_ns();
        if m.t_ns == 0 || t.saturating_sub(m.t_ns) >= MIRROR_ROLL_NS {
            m.t_ns = t;
            m.put_roll();
        }
    }

    pub fn kick(&self) {
        let mut g = self.wake.lock().unwrap_or_else(|e| e.into_inner());
        *g = true;
        self.wcv.notify_all();
    }

    fn park(&self, dur: Duration) {
        let mut g = self.wake.lock().unwrap_or_else(|e| e.into_inner());
        if !*g {
            let (g2, _) = self.wcv.wait_timeout(g, dur).unwrap_or_else(|e| e.into_inner());
            g = g2;
        }
        *g = false;
    }

    fn pool_get(&self) -> Box<Frame> {
        self.pool.lock().unwrap_or_else(|e| e.into_inner()).pop_front().unwrap_or_else(|| Box::new(Frame::new()))
    }

    fn pool_put(&self, f: Box<Frame>) {
        let mut p = self.pool.lock().unwrap_or_else(|e| e.into_inner());
        if p.len() < 4 {
            p.push_back(f);
        }
    }

    fn slot_take(&self) -> Option<Box<Frame>> {
        self.slot.lock().unwrap_or_else(|e| e.into_inner()).take()
    }

    fn slot_clear(&self) {
        if let Some(f) = self.slot_take() {
            self.pool_put(f);
        }
    }

    /// A command that changes what a frame means: drop the prefetched frame and stop prefetching.
    pub fn invalidate(&self) {
        self.want_pre.store(false, SeqCst);
        self.gen.fetch_add(1, SeqCst);
        self.slot_clear();
    }

    /// UI side, host active -> gone: give the screen its own prefetch/trigger offset (host's `P 0` / `O n` are for its
    /// own window); host_back() puts the host's values back before its next command.
    pub fn host_left(&self) {
        let mut f = self.fpga.lock().unwrap_or_else(|e| e.into_inner());
        let mut pk = self.parked.lock().unwrap_or_else(|e| e.into_inner());
        let cur = (self.pre_en.load(SeqCst), f.trig_off);
        if pk.is_none() && cur != (true, 0) {
            *pk = Some(cur);
            self.pre_en.store(true, SeqCst);
            f.trig_off = 0;
        }
    }

    /// Command thread: a host command arrives; undo host_left().
    fn host_back(&self) {
        let p = self.parked.lock().unwrap_or_else(|e| e.into_inner()).take(); // no lock held across fpga
        if let Some((pre, off)) = p {
            self.pre_en.store(pre, SeqCst);
            self.fpga.lock().unwrap_or_else(|e| e.into_inner()).trig_off = off;
        }
    }

    /// Stop the GB drain before a direct ring read (G/GS/GP). Returns holding the FPGA lock: the drain
    /// re-checks bb_t under that lock, so after this it is not inside a ring read and cannot start one.
    fn drain_stop_lock(&self) -> MutexGuard<'_, Fpga> {
        self.bb_t.store(0, SeqCst);
        self.fpga.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn beat_cmd(&self) {
        self.hb_cmd.store(now_ns(), SeqCst);
    }

    pub fn host_active(&self) -> bool {
        // bb_t != 0: the GB drain thread still reads the FPGA ring (up to BB_IDLE_NS after the last G)
        self.busy.load(SeqCst) || self.push.load(SeqCst) || self.bb_t.load(SeqCst) != 0 || now_ns().saturating_sub(self.tf.load(SeqCst)) <= 1_000_000_000
    }

    /// UI side: lock the FPGA for a short exclusive access, only while the host is idle.
    /// Returns None when the host is active or the SPI lock is taken.
    pub fn ui_try_fpga(&self) -> Option<MutexGuard<'_, Fpga>> {
        if self.host_active() {
            return None;
        }
        let g = self.fpga.try_lock().ok()?;
        if self.host_active() {
            return None;
        }
        Some(g)
    }

    pub fn is_pre_busy(&self) -> bool {
        self.want_pre.load(SeqCst) || self.demand.load(SeqCst)
    }
}

// ------------------------------------------------------------------ watchdog thread
pub fn watchdog_thread(sh: Arc<Shared>, mut wd: Box<dyn Wd>) {
    wd.pet();
    loop {
        std::thread::sleep(PET_PERIOD);
        if sh.quit.load(SeqCst) {
            break; // like Lua: `Q` ends the petting, the scope reboots shortly after
        }
        let t = now_ns();
        let ok = t.saturating_sub(sh.hb_cmd.load(SeqCst)) < STALE_NS && t.saturating_sub(sh.hb_rd.load(SeqCst)) < STALE_NS;
        if ok {
            wd.pet();
        }
    }
}

// ------------------------------------------------------------------ SPI reader thread
pub fn reader_thread(sh: Arc<Shared>) {
    let mut k: u32 = 0;
    let mut tmp = vec![0u8; 16 + BB_ROOM + PK_LEN];
    let (mut rt, mut dma) = (false, false);
    loop {
        if sh.quit.load(SeqCst) {
            break;
        }
        sh.hb_rd.store(now_ns(), SeqCst);
        let mode = sh.bb_mode.load(SeqCst);
        // GB 1 over DMA SPI is real-time too: the drain sleeps through each transfer, so it does not starve
        // the command thread and wakes in time. Back to normal as soon as the bus falls back to polling.
        if mode == 1 {
            if let Ok(f) = sh.fpga.try_lock() {
                dma = f.bus.spi_mode() == "dma";
            }
        }
        let want = mode == 2 || (mode == 1 && dma);
        if want != rt {
            rt = want;
            set_rt(rt);
        }
        let r = if mode != 0 && sh.bb_t.load(SeqCst) != 0 {
            drain_step(&sh, &mut tmp)
        } else if sh.push.load(SeqCst) {
            push_step(&sh)
        } else {
            prefetch_step(&sh, &mut k)
        };
        if let Err(e) = r {
            crate::tlog!("TMCD3_RD_ERR {}", e);
            if sh.demand.load(SeqCst) || sh.push.load(SeqCst) {
                *sh.rd_err.lock().unwrap_or_else(|e| e.into_inner()) = Some(e);
                sh.demand.store(false, SeqCst);
                sh.push.store(false, SeqCst);
                sh.cv.notify_all();
            } else {
                sh.want_pre.store(false, SeqCst);
            }
        }
    }
}

/// Reader's fpga lock: a long holder (M bench, Y self-test, slow B) must not stop hb_rd and with it the watchdog.
/// Capped at 10 s: a holder hung for good (the UI thread is not watched itself) must still end in a reboot.
fn lock_fpga_rd(sh: &Shared) -> MutexGuard<'_, Fpga> {
    let t0 = now_ns();
    loop {
        match sh.fpga.try_lock() {
            Ok(g) => return g,
            Err(std::sync::TryLockError::Poisoned(e)) => return e.into_inner(),
            Err(_) => {
                if now_ns() - t0 < 10_000_000_000 {
                    sh.hb_rd.store(now_ns(), SeqCst);
                }
                sleep_us(100);
            }
        }
    }
}

/// reader thread priority: SCHED_FIFO 10 (GB 2) or back to normal. pthread_* because musl's sched_setscheduler is a stub.
fn set_rt(on: bool) {
    #[cfg(target_os = "linux")]
    unsafe {
        let mut p: libc::sched_param = std::mem::zeroed(); // musl has extra SCHED_SPORADIC fields
        p.sched_priority = if on { 10 } else { 0 };
        let r = libc::pthread_setschedparam(libc::pthread_self(), if on { libc::SCHED_FIFO } else { libc::SCHED_OTHER }, &p);
        crate::tlog!("TMCD3_RT {} rc={}", on, r);
    }
}

/// GB mode: move everything the FPGA ring has into the RAM buffer
fn drain_step(sh: &Arc<Shared>, tmp: &mut [u8]) -> CR<()> {
    let t = now_ns();
    let bt = sh.bb_t.load(SeqCst);
    if bt == 0 {
        return Ok(());
    }
    if t.saturating_sub(bt) > BB_IDLE_NS {
        // host stopped polling: stop draining (next G restarts with a gap); CAS so a fresh G is not lost
        let _ = sh.bb_t.compare_exchange(bt, 0, SeqCst, SeqCst);
        return Ok(());
    }
    let (gen, reset) = {
        let mut b = sh.bb.lock().unwrap_or_else(|e| e.into_inner());
        (b.gen, std::mem::replace(&mut b.need_reset, false))
    };
    let got = {
        let mut f = lock_fpga_rd(sh);
        if sh.bb_t.load(SeqCst) == 0 {
            return Ok(()); // a direct reader (GP/GS/frame) took over the ring while we waited for the lock
        }
        match f.stream_fill_cap(tmp, reset, None, BB_ROOM) {
            Ok(n) => Ok((n.max(0) as usize, f.lanes_byte())),
            Err(e) => Err(e),
        }
    };
    let (n, lb) = match got {
        Ok(x) => x,
        Err(e) => {
            if reset {
                // the cursor reset was not carried out: ask again (else old samples would be appended under the new gen)
                let mut b = sh.bb.lock().unwrap_or_else(|e| e.into_inner());
                if b.gen == gen {
                    b.need_reset = true;
                }
            }
            return Err(e.into());
        }
    };
    let t = now_ns();
    {
        let mut b = sh.bb.lock().unwrap_or_else(|e| e.into_inner());
        if b.gen != gen {
            return Ok(()); // a G R came in meanwhile: this data belongs to the old stream
        }
        if lb != b.lanes {
            b.reset(lb); // channel mask changed under us (C): start over
            b.flags |= 1;
            return Ok(());
        }
        if b.last_ns != 0 {
            b.lag_max_us = b.lag_max_us.max((t - b.last_ns) / 1000);
        }
        b.last_ns = t;
        b.drains += 1;
        let fl = tmp[10];
        if fl & 1 != 0 && !reset {
            b.fovf += 1;
        }
        b.flags |= fl & 3;
        b.d = tmp[12] as u16 | (tmp[13] as u16) << 8;
        b.e = tmp[14] as u16 | (tmp[15] as u16) << 8;
        let nl = lanes(lb);
        if b.lane[0].len() + n > BB_LANE {
            // host gone slow for too long: drop the oldest, the reply carries a gap
            let k = (b.lane[0].len() + n - BB_LANE).min(b.lane[0].len());
            for i in 0..nl {
                b.lane[i].drain(..k);
            }
            b.rovf += 1;
            b.flags |= 1;
        }
        for i in 0..nl {
            b.lane[i].extend(&tmp[16 + i * n..16 + (i + 1) * n]);
        }
        let fill = b.lane[0].len();
        b.fill_max = b.fill_max.max(fill);
    }
    sh.mirror_stream(&tmp[16..], n, lb);
    if n < 2000 {
        sleep_us(1000);
    }
    Ok(())
}

fn place(sh: &Shared, fr: Box<Frame>) {
    let mut s = sh.slot.lock().unwrap_or_else(|e| e.into_inner());
    let ok = s.is_none() && fr.gen == sh.gen.load(SeqCst) && (!fr.push || sh.push.load(SeqCst));
    if ok {
        *s = Some(fr);
        drop(s);
        sh.cv.notify_all();
    } else {
        drop(s);
        sh.pool_put(fr);
    }
}

fn slot_busy(sh: &Shared) -> bool {
    sh.slot.lock().unwrap_or_else(|e| e.into_inner()).is_some()
}

fn prefetch_step(sh: &Arc<Shared>, k: &mut u32) -> CR<()> {
    let gen = sh.gen.load(SeqCst); // before the want_pre check: an invalidate after it makes this frame void
    let demand = sh.demand.load(SeqCst);
    let pre = sh.pre_en.load(SeqCst) && sh.want_pre.load(SeqCst);
    if !demand && !pre {
        *k = 0;
        sh.park(Duration::from_millis(20));
        return Ok(());
    }
    if !demand {
        // prefetch only while the host spoke recently; an old frame is dropped
        if now_ns().saturating_sub(sh.tf.load(SeqCst)) >= PRE_AGE_NS {
            sh.want_pre.store(false, SeqCst);
            sh.slot_clear();
            return Ok(());
        }
    }
    if slot_busy(sh) {
        sh.park(Duration::from_millis(5)); // consumer takes it and kicks us
        return Ok(());
    }
    let mut f = lock_fpga_rd(sh);
    if !(sh.demand.load(SeqCst) || (sh.pre_en.load(SeqCst) && sh.want_pre.load(SeqCst))) || slot_busy(sh) {
        return Ok(());
    }
    let st = f.rreg(0x0D)?;
    if st & 2 == 0 {
        drop(f);
        *k += 1;
        if demand {
            if *k > 50 {
                sleep_us(100);
            }
        } else {
            sleep_us(500);
        }
        return Ok(());
    }
    *k = 0;
    let mut fr = sh.pool_get();
    fr.push = false;
    fr.gen = gen;
    fr.n = f.n;
    fr.flags = if st & 1 != 0 { 1 } else { 2 };
    fr.lanes = f.lanes_byte();
    f.read_ring(&mut fr.buf, fr.n, true)?;
    f.arm()?;
    place(sh, fr); // still holding the SPI lock: a deadline snapshot cannot slip in between
    drop(f);
    Ok(())
}

fn push_step(sh: &Arc<Shared>) -> CR<()> {
    if slot_busy(sh) {
        sh.park(Duration::from_millis(5));
        return Ok(());
    }
    let mut f = lock_fpga_rd(sh);
    if !sh.push.load(SeqCst) || slot_busy(sh) {
        return Ok(());
    }
    let t = now_ns();
    let mut minn = sh.push_min.load(SeqCst) as usize;
    if t.saturating_sub(sh.push_last.load(SeqCst)) >= sh.push_ms.load(SeqCst) as u64 * 1_000_000 {
        minn = 1;
    }
    let mut fr = sh.pool_get();
    fr.gen = sh.gen.load(SeqCst);
    let n = f.stream_fill(&mut fr.buf, false, Some(minn))?;
    if n < 0 {
        drop(f);
        sh.pool_put(fr);
        sleep_us(50);
        return Ok(());
    }
    fr.n = n as usize;
    fr.lanes = f.lanes_byte();
    fr.push = true;
    sh.push_last.store(now_ns(), SeqCst);
    place(sh, fr);
    drop(f);
    Ok(())
}

// ------------------------------------------------------------------ command / USB thread
pub struct Cmd {
    sh: Arc<Shared>,
    usb: Box<dyn Usb>,
    req: Vec<u8>,
    pend_n: usize,
    timeout_ms: u32,
    seq: u32,
    replied: bool,
    marker: Option<String>,
    /// GB Z: samples per lane in a GB-mode G reply (0 = default, NMAX / 2*NMAX for one lane)
    bb_zn: usize,
    /// reply buffer for the large GB replies (allocated on first use)
    zbuf: Vec<u8>,
}

/// payload lanes from header byte 11 (low nibble)
fn lanes(b: u8) -> usize {
    (b & 0x0F) as usize
}

fn errmsg(e: &str) -> Vec<u8> {
    let mut m: String = e.chars().map(|c| if (' '..='~').contains(&c) { c } else { '?' }).collect();
    m.truncate(200);
    format!("ERR lua: {}", m).into_bytes()
}

impl Cmd {
    pub fn new(sh: Arc<Shared>, usb: Box<dyn Usb>, marker: Option<String>) -> Cmd {
        Cmd {
            sh,
            usb,
            req: vec![0u8; REQMAX + 1],
            pend_n: 0,
            timeout_ms: 100,
            seq: 0,
            replied: false,
            marker,
            bb_zn: 0,
            zbuf: Vec::new(),
        }
    }

    /// write the whole buffer to usb_tmc: <= WCHUNK per write, retry while the gadget is busy
    fn send(&mut self, p: &[u8]) -> bool {
        let mut sent = 0;
        let mut tries = 0;
        while sent < p.len() {
            let n = (p.len() - sent).min(WCHUNK);
            let r = self.usb.write(&p[sent..sent + n]);
            if r > 0 {
                sent += r as usize;
                tries = 0;
            } else {
                tries += 1;
                if tries > 10000 {
                    return false;
                }
                self.sh.beat_cmd();
                sleep_us(500);
            }
        }
        true
    }

    fn reply(&mut self, s: &[u8]) {
        self.replied = true;
        self.send(s);
    }

    /// like send(), but a host command arriving during a busy gadget aborts the wait
    fn send_push(&mut self, p: &[u8]) -> bool {
        let mut sent = 0;
        while sent < p.len() {
            let n = (p.len() - sent).min(WCHUNK);
            let r = self.usb.write(&p[sent..sent + n]);
            if r > 0 {
                sent += r as usize;
            } else {
                let m = self.usb.read(&mut self.req[..REQMAX + 1]);
                if m > 0 {
                    self.pend_n = m as usize;
                    return false;
                }
                self.sh.beat_cmd();
                sleep_us(100);
            }
        }
        true
    }

    fn send_frame(&mut self, mut fr: Box<Frame>) {
        self.seq = self.seq.wrapping_add(1);
        write_frame_header(&mut fr.buf, self.seq, fr.n, fr.flags, fr.lanes);
        self.replied = true;
        let len = 16 + lanes(fr.lanes) * fr.n;
        self.send(&fr.buf[..len]);
        self.sh.mirror_frame(&fr.buf[16..len], fr.n, fr.lanes);
        self.sh.frames.fetch_add(1, SeqCst);
        self.sh.pool_put(fr);
    }

    /// deadline reached (or no prefetch): one status check, read + re-arm if done, else snapshot
    fn finish_inline(&mut self, mut f: MutexGuard<'_, Fpga>) -> CR<()> {
        let sh = self.sh.clone();
        let mut fr = sh.pool_get();
        fr.push = false;
        fr.gen = sh.gen.load(SeqCst);
        fr.n = f.n;
        fr.lanes = f.lanes_byte();
        let st = f.rreg(0x0D)?;
        if st & 2 != 0 {
            fr.flags = if st & 1 != 0 { 1 } else { 2 };
            f.read_ring(&mut fr.buf, fr.n, true)?;
            f.arm()?; // next acquisition overlaps the USB transfer
        } else {
            fr.flags = 6; // timeout/auto + incomplete; stays armed
            f.read_ring(&mut fr.buf, fr.n, false)?;
        }
        drop(f);
        self.send_frame(fr);
        Ok(())
    }

    fn do_frame(&mut self) -> CR<()> {
        let sh = self.sh.clone();
        sh.bb_t.store(0, SeqCst); // frame mode: the GB stream drain must not re-arm under the frames
        let pre_en = sh.pre_en.load(SeqCst);
        sh.want_pre.store(pre_en, SeqCst);
        let deadline = now_ns() + self.timeout_ms as u64 * 1_000_000;
        if pre_en {
            *sh.rd_err.lock().unwrap_or_else(|e| e.into_inner()) = None;
            sh.demand.store(true, SeqCst);
            sh.kick();
            loop {
                if let Some(fr) = sh.slot_take() {
                    if !fr.push && fr.gen == sh.gen.load(SeqCst) {
                        sh.demand.store(false, SeqCst);
                        sh.kick();
                        self.send_frame(fr);
                        return Ok(());
                    }
                    sh.pool_put(fr);
                    sh.kick();
                    continue;
                }
                if let Some(e) = sh.rd_err.lock().unwrap_or_else(|e| e.into_inner()).take() {
                    sh.demand.store(false, SeqCst);
                    return Err(e);
                }
                let t = now_ns();
                if t >= deadline {
                    break;
                }
                sh.beat_cmd();
                let w = Duration::from_nanos((deadline - t).min(20_000_000));
                let g = sh.slot.lock().unwrap_or_else(|e| e.into_inner());
                let _ = sh.cv.wait_timeout_while(g, w, |s| s.is_none() && sh.rd_err.lock().unwrap_or_else(|e| e.into_inner()).is_none()).unwrap_or_else(|e| e.into_inner());
            }
            sh.demand.store(false, SeqCst);
            let f = sh.fpga.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(fr) = sh.slot_take() {
                if !fr.push && fr.gen == sh.gen.load(SeqCst) {
                    drop(f);
                    sh.kick();
                    self.send_frame(fr);
                    return Ok(());
                }
                sh.pool_put(fr);
            }
            return self.finish_inline(f);
        }
        // prefetch disabled: Lua-style inline path
        let mut k = 0u32;
        loop {
            {
                let mut f = sh.fpga.lock().unwrap_or_else(|e| e.into_inner());
                let st = f.rreg(0x0D)?;
                if st & 2 != 0 || self.timeout_ms == 0 || now_ns() >= deadline {
                    return self.finish_inline(f);
                }
            }
            sh.beat_cmd();
            k += 1;
            if k > 50 {
                sleep_us(100);
            }
        }
    }

    /// G / GS first chunk: samples since the previous G (reset = "G R")
    /// G in GB mode: hand out the RAM buffer (same TO1G layout; ptr = samples handed out so far)
    fn do_bb_stream(&mut self, reset: bool) -> CR<()> {
        let sh = self.sh.clone();
        let t = now_ns();
        // only this thread sets bb_t non-zero; the drain may zero it (idle) at any moment, so CAS
        let mut live;
        loop {
            let cur = sh.bb_t.load(SeqCst);
            live = cur != 0;
            if !live {
                sh.bb_t.store(t, SeqCst);
                break;
            }
            if sh.bb_t.compare_exchange(cur, t, SeqCst, SeqCst).is_ok() {
                break;
            }
        }
        let zn = self.bb_zn;
        let mut zb = std::mem::take(&mut self.zbuf);
        let mut fr = sh.pool_get();
        let len;
        {
            let lb = if reset || !live { Some(sh.fpga.lock().unwrap_or_else(|e| e.into_inner()).lanes_byte()) } else { None };
            let mut b = sh.bb.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(lb) = lb {
                b.reset(lb);
                b.flags = if reset { 0 } else { 1 }; // the drain was stopped: samples were lost
            }
            let nl = lanes(b.lanes);
            let mut n;
            let buf: &mut Vec<u8> = if zn > 0 {
                n = b.lane[0].len().min(zn);
                if zb.len() < 16 + 2 * BB_ZMAX + PK_LEN {
                    zb.resize(16 + 2 * BB_ZMAX + PK_LEN, 0);
                }
                // a reply of exactly k*512 bytes ends without a short packet (the gadget path sends no ZLP):
                // hold one sample back, it goes out with the next reply
                if n > 0 && (16 + nl * n) % 512 == 0 {
                    n -= 1;
                }
                &mut zb
            } else {
                let cap = if nl == 2 { NMAX } else { 2 * NMAX };
                n = b.lane[0].len().min(cap);
                &mut fr.buf
            };
            buf[0..4].copy_from_slice(b"TO1G");
            buf[4..8].copy_from_slice(&b.pos.wrapping_add(n as u32).to_le_bytes());
            buf[8] = n as u8;
            buf[9] = (n >> 8) as u8;
            buf[10] = b.flags;
            buf[11] = b.lanes;
            buf[12] = b.d as u8;
            buf[13] = (b.d >> 8) as u8;
            buf[14] = b.e as u8;
            buf[15] = (b.e >> 8) as u8;
            for i in 0..nl {
                for (j, v) in b.lane[i].drain(..n).enumerate() {
                    buf[16 + i * n + j] = v;
                }
            }
            b.flags = 0;
            b.pos = b.pos.wrapping_add(n as u32);
            fr.n = n;
            fr.lanes = b.lanes;
            len = 16 + nl * n;
        }
        if !live {
            sh.kick();
        }
        self.replied = true;
        if zn > 0 {
            self.send(&zb[..len]);
            self.zbuf = zb;
        } else {
            self.send(&fr.buf[..len]);
        }
        sh.pool_put(fr);
        Ok(())
    }

    fn do_stream(&mut self, reset: bool) -> CR<()> {
        let sh = self.sh.clone();
        let mut fr = sh.pool_get();
        let n = {
            let mut f = sh.drain_stop_lock(); // direct ring read: the GB drain must not share the ring
            f.stream_fill(&mut fr.buf, reset, None)?
        };
        self.replied = true;
        let len = g_len(&fr.buf, lanes(fr.buf[11]), n as usize);
        self.send(&fr.buf[..len]);
        sh.pool_put(fr);
        Ok(())
    }

    fn apply_item(f: &mut Fpga, it: Item) -> Result<(), SpiErr> {
        match it {
            Item::W(r, v) => f.wreg(r as u32, v as u32),
            Item::A(r, v) => f.wadc(r as u32, v as u32),
            Item::S(w) => f.w595(w),
        }
    }

    fn do_batch(&mut self, body: &[u8]) -> CR<Vec<u8>> {
        let items = match proto::parse_batch(body) {
            Ok(i) => i,
            Err(e) => return Ok(e.into_bytes()),
        };
        let sh = self.sh.clone();
        let mut f = sh.fpga.lock().unwrap_or_else(|e| e.into_inner());
        for it in items {
            Self::apply_item(&mut f, it)?;
            sh.beat_cmd();
        }
        f.arm()?; // discard the mixed-settings acquisition
        Ok(b"OK".to_vec())
    }

    fn do_dump(&mut self, s: &[u8]) -> Vec<u8> {
        use std::io::{Read, Seek, SeekFrom};
        let (path, off, len) = match proto::parse_dump(s) {
            Some(x) => x,
            None => return b"ERR dump syntax".to_vec(),
        };
        if len < 1 || len > DMAX as u64 {
            return b"ERR range len".to_vec();
        }
        // per request, O_NONBLOCK, regular files only: a FIFO/device must not block the cmd thread
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = match std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NONBLOCK).open(&path) {
            Ok(f) => f,
            Err(_) => return format!("ERR open {}", path).into_bytes(),
        };
        if !f.metadata().map(|m| m.is_file()).unwrap_or(false) {
            return b"ERR not a file".to_vec();
        }
        if f.seek(SeekFrom::Start(off)).is_err() {
            return b"ERR seek".to_vec();
        }
        let mut data = vec![0u8; len as usize];
        let mut got = 0;
        while got < data.len() {
            match f.read(&mut data[got..]) {
                Ok(0) => break,
                Ok(n) => got += n,
                Err(_) => {
                    got = 0;
                    break;
                }
            }
            self.sh.beat_cmd();
        }
        if got == 0 {
            return b"ERR read".to_vec();
        }
        data.truncate(got);
        let mut r = Vec::with_capacity(got + 1);
        r.push(b'D');
        r.extend_from_slice(&data);
        r
    }

    /// `X cmd`: sh -c "cmd 2>&1", first XMAX bytes. Keeps the heartbeat alive (audit F-2) and
    /// never blocks longer than X_TIMEOUT_NS; ends when the shell exits even if a background
    /// grandchild still holds the pipe.
    fn do_exec(&mut self, s: &[u8]) -> Vec<u8> {
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::io::AsRawFd;
        use std::process::{Command, Stdio};
        let cmd = match proto::parse_exec(s) {
            Some(c) => c,
            None => return b"ERR exec syntax".to_vec(),
        };
        let mut full = cmd.to_vec();
        full.extend_from_slice(b" 2>&1");
        let mut child = match Command::new("sh")
            .arg("-c")
            .arg(std::ffi::OsStr::from_bytes(&full))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()
        {
            Ok(c) => c,
            Err(_) => return b"ERR popen".to_vec(),
        };
        let fd = child.stdout.as_ref().unwrap().as_raw_fd();
        unsafe {
            let fl = libc::fcntl(fd, libc::F_GETFL);
            libc::fcntl(fd, libc::F_SETFL, fl | libc::O_NONBLOCK);
        }
        let mut data: Vec<u8> = Vec::new();
        let t0 = now_ns();
        let mut tmp = [0u8; 2048];
        let mut exited = false;
        loop {
            self.sh.beat_cmd();
            let mut pfd = libc::pollfd { fd, events: libc::POLLIN, revents: 0 };
            unsafe { libc::poll(&mut pfd, 1, 20) };
            loop {
                let want = (XMAX - data.len()).min(tmp.len());
                if want == 0 {
                    break;
                }
                let r = unsafe { libc::read(fd, tmp.as_mut_ptr() as *mut libc::c_void, want) };
                if r > 0 {
                    data.extend_from_slice(&tmp[..r as usize]);
                } else {
                    break;
                }
            }
            if data.len() >= XMAX {
                let _ = child.kill();
                break;
            }
            if exited {
                break;
            }
            if let Ok(Some(_)) = child.try_wait() {
                exited = true; // one more drain pass
                continue;
            }
            if now_ns() - t0 > X_TIMEOUT_NS {
                let _ = child.kill();
                break;
            }
        }
        let _ = child.wait();
        let mut r = Vec::with_capacity(data.len() + 1);
        r.push(b'X');
        r.extend_from_slice(&data);
        r
    }

    fn do_bench(&mut self, x: &[u8]) -> CR<Vec<u8>> {
        let v = match proto::decarg(x, 1, 2000, "n") {
            Ok(v) => v as u64,
            Err(e) => return Ok(format!("ERR {}", e).into_bytes()),
        };
        let sh = self.sh.clone();
        let mut f = sh.fpga.lock().unwrap_or_else(|e| e.into_inner());
        let n = f.n;
        let mut buf = vec![0u8; OUTSZ];
        let x0 = f.nspi;
        let t0 = Instant::now();
        for _ in 0..v {
            f.rreg(0x0D)?;
            f.read_ring(&mut buf, n, true)?;
            f.arm()?;
            sh.beat_cmd();
            sh.hb_rd.store(now_ns(), SeqCst); // the reader may be waiting for this lock
        }
        let t1 = Instant::now();
        let x1 = f.nspi;
        let m = 200u64;
        for _ in 0..m {
            f.rreg(0x0D)?;
        }
        let t2 = Instant::now();
        let iter_us = ((t1 - t0).as_secs_f64() / v as f64 * 1e6).floor() as u64;
        let small_us = ((t2 - t1).as_secs_f64() / m as f64 * 1e6).floor() as u64;
        Ok(format!("M {} {} {} {} {}", iter_us, small_us, 2 * (n + 16) + 12, (x1 - x0) / v, f.bus.cs_mode()).into_bytes())
    }

    fn handle(&mut self, n: usize) -> CR<()> {
        let sh = self.sh.clone();
        if sh.push.swap(false, SeqCst) {
            sh.gen.fetch_add(1, SeqCst); // any command ends push mode; queued chunks are void
            sh.slot_clear();
        }
        if n >= REQMAX {
            // swallow the rest of the message: a driver that splits it hands the tail over as a new
            // read, which would run as a command
            for _ in 0..64 {
                let m = self.usb.read(&mut self.req[..REQMAX + 1]);
                if m < (REQMAX + 1) as isize {
                    break;
                }
            }
            self.reply(b"ERR too long");
            return Ok(());
        }
        if n == 2 && self.req[0] == 0x46 && self.req[1] == 0x3F {
            return self.do_frame(); // "F?" hot path
        }
        let mut s: Vec<u8> = self.req[..n].to_vec();
        if let Some(z) = s.iter().position(|&c| c == 0) {
            s.truncate(z);
        }
        let s = proto::trim(&s).to_vec();
        let (op, x, _) = proto::words(&s);
        let op = match op {
            None => {
                self.reply(b"ERR empty");
                return Ok(());
            }
            Some(o) => proto::upper(o),
        };
        let keeps = matches!(op.as_slice(), b"F?" | b"R" | b"V" | b"T" | b"Z" | b"D" | b"K" | b"Y" | b"I" | b"P" | b"J" | b"HV" | b"UR" | b"MV");
        if !keeps {
            sh.invalidate(); // anything else may change the meaning of a prefetched frame
        }
        match op.as_slice() {
            b"F?" => return self.do_frame(),
            b"W" | b"S" | b"A" => match proto::parse_item(&s) {
                Err(e) => self.reply(format!("ERR {}", e).as_bytes()),
                Ok(it) => {
                    {
                        let mut f = sh.fpga.lock().unwrap_or_else(|e| e.into_inner());
                        Self::apply_item(&mut f, it)?;
                    }
                    self.reply(b"OK");
                }
            },
            b"R" => match proto::hexarg(x, 0x3F, "reg") {
                Err(e) => self.reply(format!("ERR {}", e).as_bytes()),
                Ok(r) => {
                    let v = sh.fpga.lock().unwrap_or_else(|e| e.into_inner()).rreg(r)?;
                    self.reply(format!("{:04X}", v).as_bytes());
                }
            },
            b"B" => {
                let r = self.do_batch(&s[1..])?;
                self.reply(&r);
            }
            b"N" => match proto::decarg(x, 1, NMAX as u64, "npts") {
                Err(e) => self.reply(format!("ERR {}", e).as_bytes()),
                Ok(v) => {
                    sh.fpga.lock().unwrap_or_else(|e| e.into_inner()).n = v as usize;
                    self.reply(b"OK");
                }
            },
            b"C" => match proto::decarg(x, 1, 3, "chmask") {
                Err(e) => self.reply(format!("ERR {}", e).as_bytes()),
                Ok(v) => {
                    sh.fpga.lock().unwrap_or_else(|e| e.into_inner()).chm = v as u8;
                    self.reply(b"OK");
                }
            },
            b"U" => match proto::decarg(x, 1, 2, "step") {
                Err(e) => self.reply(format!("ERR {}", e).as_bytes()),
                Ok(v) => {
                    sh.fpga.lock().unwrap_or_else(|e| e.into_inner()).fstep = v as u32;
                    self.reply(b"OK");
                }
            },
            b"T" => match proto::decarg(x, 0, 60000, "ms") {
                Err(e) => self.reply(format!("ERR {}", e).as_bytes()),
                Ok(v) => {
                    self.timeout_ms = v;
                    self.reply(b"OK");
                }
            },
            b"V" => {
                self.reply(b"TMCD3 1");
                if let Some(m) = self.marker.take() {
                    let _ = std::fs::write(m, b"ok\n");
                }
            }
            b"D" => {
                let r = self.do_dump(&s);
                self.reply(&r);
            }
            b"X" => {
                let r = self.do_exec(&s);
                self.reply(&r);
            }
            b"Z" => match proto::decarg(x, 1_000_000, 100_000_000, "hz") {
                Err(e) => self.reply(format!("ERR {}", e).as_bytes()),
                Ok(v) => {
                    sh.fpga.lock().unwrap_or_else(|e| e.into_inner()).speed = v;
                    self.reply(b"OK");
                }
            },
            b"G" => {
                let reset = s[1..].contains(&b'R');
                if sh.bb_mode.load(SeqCst) != 0 && !sh.fpga.lock().unwrap_or_else(|e| e.into_inner()).gpeak {
                    self.do_bb_stream(reset)?;
                } else {
                    self.do_stream(reset)?;
                }
            }
            b"GB" if x.eq_ignore_ascii_case(b"Z") => {
                // GB Z [n] (no n = query): large G replies in GB mode, n samples per lane (0 = off = NMAX rules). Opt-in per
                // connection state; old hosts never send it and keep the 5000-sample replies.
                let (_, _, arg) = proto::words(&s);
                match if arg.is_empty() { Ok(self.bb_zn as u32) } else { proto::decarg(arg, 0, BB_ZMAX as u64, "z") } {
                    Ok(v) => {
                        self.bb_zn = v as usize;
                        self.reply(format!("GBZ {}", self.bb_zn).as_bytes());
                    }
                    Err(e) => self.reply(format!("ERR {}", e).as_bytes()),
                }
            }
            b"GB" => {
                // RAM stream buffer: GB 0 off, GB 1 on, GB 2 on + real-time drain; GB = query (resets the stats)
                if !x.is_empty() {
                    let m = match x { b"1" => 1, b"2" => 2, _ => 0 };
                    if m == 0 {
                        self.bb_zn = 0;
                        sh.bb.lock().unwrap_or_else(|e| e.into_inner()).shrink();
                    }
                    sh.bb_mode.store(m, SeqCst);
                    sh.bb_t.store(0, SeqCst);
                    sh.kick();
                }
                let m = sh.bb_mode.load(SeqCst) as u8;
                let r = sh.bb.lock().unwrap_or_else(|e| e.into_inner()).stats(m);
                self.reply(r.as_bytes());
            }
            b"GS" => {
                let (a1, a2) = proto::parse_gs(&s);
                let min = match a1 {
                    Some(v) if v >= 1 && v <= NMAX as u64 => v as u32,
                    _ => PUSH_MIN as u32,
                };
                let ms = match a2 {
                    Some(v) if v <= 60000 => v as u32,
                    _ => PUSH_MS,
                };
                sh.push_min.store(min, SeqCst);
                sh.push_ms.store(ms, SeqCst);
                self.do_stream(true)?;
                sh.push_last.store(now_ns(), SeqCst);
                *sh.rd_err.lock().unwrap_or_else(|e| e.into_inner()) = None; // stale error of an earlier F? must not end this stream
                sh.push.store(true, SeqCst);
                sh.kick();
            }
            b"GX" => self.reply(b"GX"),
            b"GP" => {
                // HW min/max trailer in G chunks: GP 1 on, GP 0 off, GP = query
                let mut f = if x.is_empty() { sh.fpga.lock().unwrap_or_else(|e| e.into_inner()) } else { sh.drain_stop_lock() };
                if !x.is_empty() {
                    f.gpeak = x != b"0";
                }
                let v = if f.gpeak { "GP 1" } else { "GP 0" };
                drop(f);
                self.reply(v.as_bytes());
            }
            b"P" => {
                if x.is_empty() {
                    let v = if sh.pre_en.load(SeqCst) { "P 1" } else { "P 0" };
                    self.reply(v.as_bytes());
                } else {
                    let on = x != b"0";
                    sh.pre_en.store(on, SeqCst);
                    if !on {
                        sh.invalidate();
                    }
                    self.reply(b"OK");
                }
            }
            b"K" => {
                let mode = {
                    let mut f = sh.fpga.lock().unwrap_or_else(|e| e.into_inner());
                    if x == b"0" {
                        f.bus.cs_select(false);
                    } else if x == b"1" {
                        f.bus.cs_select(true);
                    }
                    f.bus.cs_mode()
                };
                self.reply(format!("K {}", mode).as_bytes());
            }
            b"Y" => {
                let mode = {
                    let mut f = sh.fpga.lock().unwrap_or_else(|e| e.into_inner());
                    if x == b"0" || x == b"1" {
                        f.bus.spi_select(x == b"1");
                    } else if x == b"d" {
                        let a: Vec<usize> =
                            String::from_utf8_lossy(&s).split_whitespace().skip(2).filter_map(|t| t.parse().ok()).collect();
                        let r = f.bus.spi_diag(*a.first().unwrap_or(&131), *a.get(1).unwrap_or(&2) as u8);
                        drop(f);
                        self.reply(format!("Y {}", r).as_bytes());
                        return Ok(());
                    }
                    format!("{} {}", f.bus.spi_mode(), f.bus.spi_why())
                };
                self.reply(format!("Y {}", mode.trim_end()).as_bytes());
            }
            b"I" => {
                let (mode, chunk, chm, spi) = {
                    let f = sh.fpga.lock().unwrap_or_else(|e| e.into_inner());
                    (f.bus.cs_mode(), f.chunk, f.chm, f.bus.spi_mode())
                };
                let pre = if sh.pre_en.load(SeqCst) { 1 } else { 0 };
                self.reply(
                    format!("TMCD3 2 cs={} bufsiz={} chunk={} pre={} spin={} nmax={} chm={} spi={}", mode, chunk + 16, chunk, pre,
                        "0.006", NMAX, chm, spi)
                        .as_bytes(),
                );
            }
            b"M" => {
                let r = self.do_bench(x)?;
                self.reply(&r);
            }
            b"H" => {
                // ring peek: "H <hexaddr> <hexchadd> <decn> [step]" -> hex bytes (keep n < 256: replies of
                // >= 512 bytes need a ZLP the gadget path does not send and hang)
                let a: Vec<&str> = std::str::from_utf8(&s).unwrap_or("").split_whitespace().skip(1).collect();
                let p = |i: usize, r: u32| a.get(i).and_then(|v| u32::from_str_radix(v, r).ok());
                let step = if a.len() > 3 { p(3, 10) } else { Some(crate::fpga::FRAME_STEP) };
                match (p(0, 16), p(1, 16), p(2, 10), step) {
                    (Some(addr), Some(ca), Some(n), Some(st)) if addr < crate::fpga::RING && ca < 4 && n >= 1 && n <= 4000 && (1..=2).contains(&st) => {
                        let mut b = vec![0u8; 16 + n as usize];
                        sh.fpga.lock().unwrap_or_else(|e| e.into_inner()).read_chan(addr, ca, &mut b, 16, n as usize, st)?;
                        let h: String = b[16..].iter().map(|v| format!("{:02x}", v)).collect();
                        self.reply(h.as_bytes());
                    }
                    _ => self.reply(b"ERR H addr chadd n"),
                }
            }
            b"O" => match std::str::from_utf8(x).ok().and_then(|v| v.parse::<i32>().ok()) {
                Some(v) if v.unsigned_abs() < crate::fpga::RING => {
                    sh.fpga.lock().unwrap_or_else(|e| e.into_inner()).trig_off = v;
                    self.reply(b"OK");
                }
                _ => self.reply(b"ERR O offset"),
            },
            b"E" => match proto::decarg(x, 4, (16 + 2 * NMAX) as u64, "n") {
                Err(e) => self.reply(format!("ERR {}", e).as_bytes()),
                Ok(v) => {
                    let mut b = vec![0u8; v as usize];
                    b[..4].copy_from_slice(b"TO1E");
                    self.reply(&b);
                }
            },
            b"J" => {
                // touch diagnostics (UI thread state): counters, last touches, calibration file
                let r = crate::ui::tdiag::report();
                self.reply(r.as_bytes());
            }
            b"HV" => {
                // HV sr tdiv on1 vdiv1 cpd1 zero1 on2 vdiv2 cpd2 zero2: what the host shows (on-scope mirror labels)
                let v: Vec<f64> = s.split(|c: &u8| c.is_ascii_whitespace()).filter(|w| !w.is_empty()).skip(1)
                    .filter_map(|w| std::str::from_utf8(w).ok()?.parse::<f64>().ok()).collect();
                let ok = v.len() == 10 && v.iter().all(|x| x.is_finite()) && v[0] > 0.0 && v[1] > 0.0 && v[4] > 0.0 && v[8] > 0.0
                    && v[3] > 0.0 && v[7] > 0.0;
                if ok {
                    let hv = HostView { sr: v[0], tdiv: v[1], on: [v[2] != 0.0, v[6] != 0.0], vdiv: [v[3], v[7]], cpd: [v[4], v[8]], zero: [v[5], v[9]] };
                    sh.mirror.lock().unwrap_or_else(|e| e.into_inner()).hv = Some(hv);
                    self.reply(b"OK");
                } else {
                    self.reply(b"ERR HV sr tdiv on1 vdiv1 cpd1 zero1 on2 vdiv2 cpd2 zero2");
                }
            }
            b"MV" => {
                // MV chm k hex: channel k of a still picture of the stopped host (see Mirror::put_view)
                let w: Vec<&[u8]> = s.split(|c: &u8| c.is_ascii_whitespace()).filter(|w| !w.is_empty()).collect();
                let num = |i: usize| w.get(i).and_then(|x| std::str::from_utf8(x).ok()?.parse::<u8>().ok());
                let hx = |c: u8| (c as char).to_digit(16).map(|d| d as u8);
                let v: Option<Vec<u8>> = w.get(3).filter(|h| h.len() % 2 == 0)
                    .and_then(|h| h.chunks(2).map(|p| Some(hx(p[0])? << 4 | hx(p[1])?)).collect());
                let ok = match (num(1), num(2), v) {
                    (Some(m), Some(k), Some(v)) if w.len() == 4 => sh.mirror.lock().unwrap_or_else(|e| e.into_inner()).put_view(m, k as usize, &v),
                    _ => false,
                };
                self.reply(if ok { &b"OK"[..] } else { &b"ERR MV chm k hex (after HV)"[..] });
            }
            b"UR" => {
                // the user's T-/T+ on the scope screen while mirroring: the host applies them to its own scale
                let n = sh.ui_tstep.swap(0, SeqCst);
                self.reply(format!("UR {}", n).as_bytes());
            }
            b"Q" => {
                self.reply(b"BYE");
                sh.quit.store(true, SeqCst);
                sh.kick();
            }
            _ => self.reply(b"ERR unknown command"),
        }
        Ok(())
    }

    fn push_service(&mut self) {
        let sh = self.sh.clone();
        match sh.slot_take() {
            Some(fr) => {
                if fr.push && fr.gen == sh.gen.load(SeqCst) {
                    sh.kick();
                    let len = g_len(&fr.buf, lanes(fr.lanes), fr.n);
                    self.send_push(&fr.buf[..len]);
                }
                sh.pool_put(fr);
            }
            None => {
                if let Some(e) = sh.rd_err.lock().unwrap_or_else(|e| e.into_inner()).take() {
                    // reader failed while pushing: Lua prints the error and leaves push mode
                    crate::tlog!("{}", String::from_utf8_lossy(&errmsg(&e)));
                    sh.push.store(false, SeqCst);
                    return;
                }
                let g = sh.slot.lock().unwrap_or_else(|e| e.into_inner());
                let _ = sh.cv.wait_timeout_while(g, Duration::from_micros(300), |s| s.is_none()).unwrap_or_else(|e| e.into_inner());
            }
        }
    }

    /// Main loop of the USB thread (runs on the caller's thread until Q).
    pub fn run(&mut self) {
        let sh = self.sh.clone();
        let mut t_act: u64 = 0;
        while !sh.quit.load(SeqCst) {
            sh.beat_cmd();
            let n = if self.pend_n > 0 {
                std::mem::replace(&mut self.pend_n, 0)
            } else {
                let r = self.usb.read(&mut self.req[..REQMAX + 1]);
                if r > 0 { r as usize } else { 0 }
            };
            if n > 0 {
                if trace() {
                    let k = n.min(24);
                    crate::tlog!("TMCD3_REQ {} {:?}", n, String::from_utf8_lossy(&self.req[..k]));
                }
                sh.busy.store(true, SeqCst);
                sh.host_back();
                self.req[n.min(REQMAX)] = 0;
                self.replied = false;
                if let Err(e) = self.handle(n) {
                    sh.push.store(false, SeqCst);
                    if !self.replied {
                        let m = errmsg(&e);
                        self.reply(&m);
                    }
                    crate::tlog!("{}", String::from_utf8_lossy(&errmsg(&e)));
                }
                sh.tf.store(now_ns(), SeqCst); // after handling (audit F-4)
                sh.busy.store(false, SeqCst);
                t_act = now_ns();
            } else if sh.push.load(SeqCst) {
                sh.tf.store(now_ns(), SeqCst);
                self.push_service();
            } else if now_ns().saturating_sub(t_act) >= IDLE_NS {
                sleep_us(2000); // idle scope: 500 wakeups/s instead of 5000, +2 ms on the first command
            } else if now_ns().saturating_sub(t_act) >= SPIN_NS {
                sleep_us(200);
            }
        }
    }
}

/// --trace: log every request head to stderr (swap debugging; /tmp is RAM, keep it off)
pub static TRACE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
fn trace() -> bool {
    TRACE.load(std::sync::atomic::Ordering::Relaxed)
}

#[allow(dead_code)]
pub const RING_SIZE: u32 = RING;
