//! Synthetic signals for --mock (port of the synth/edge_find/MockRing code of scoped.py).
//! NOISE is bit-identical to Python's random.Random(1112).gauss(0, 1) sequence.

use crate::hwmap;
use crate::state::{ChanMeta, Meta};
use crate::stream::{build_g, build_g_pk, G_MAX, READ_ONLY, RING_LEN};
use std::collections::VecDeque;
use std::sync::OnceLock;

pub const NOISE_LEN: usize = 8191;
pub const MOCK_RATE_FACTOR: f64 = 1.0;
pub const SQ_F: f64 = 1000.0;
pub const SQ_HI: f64 = 2.0;
pub const SQ_LO: f64 = 0.0;
pub const SN_F: f64 = 3300.0;
pub const SN_A: f64 = 0.75;
pub const PERIOD: [f64; 2] = [1.0 / SQ_F, 1.0 / SN_F];
const TWOPI: f64 = 2.0 * std::f64::consts::PI;

// ---------------------------------------------------------------- MT19937 (CPython compatible)
pub struct Mt {
    mt: [u32; 624],
    idx: usize,
    gauss_next: Option<f64>,
}

impl Mt {
    fn init_genrand(s: u32) -> Mt {
        let mut mt = [0u32; 624];
        mt[0] = s;
        for i in 1..624 {
            mt[i] = 1812433253u32.wrapping_mul(mt[i - 1] ^ (mt[i - 1] >> 30)).wrapping_add(i as u32);
        }
        Mt { mt, idx: 624, gauss_next: None }
    }
    /// random.seed(int) -> init_by_array of 32-bit limbs of abs(seed)
    pub fn from_seed(seed: u64) -> Mt {
        let mut key: Vec<u32> = vec![(seed & 0xFFFF_FFFF) as u32];
        if seed >> 32 != 0 {
            key.push((seed >> 32) as u32);
        }
        let mut m = Mt::init_genrand(19650218);
        let (mut i, mut j) = (1usize, 0usize);
        let kl = key.len();
        let mut k = 624.max(kl);
        while k > 0 {
            m.mt[i] = (m.mt[i] ^ (m.mt[i - 1] ^ (m.mt[i - 1] >> 30)).wrapping_mul(1664525))
                .wrapping_add(key[j]).wrapping_add(j as u32);
            i += 1;
            j += 1;
            if i >= 624 {
                m.mt[0] = m.mt[623];
                i = 1;
            }
            if j >= kl {
                j = 0;
            }
            k -= 1;
        }
        k = 623;
        while k > 0 {
            m.mt[i] = (m.mt[i] ^ (m.mt[i - 1] ^ (m.mt[i - 1] >> 30)).wrapping_mul(1566083941)).wrapping_sub(i as u32);
            i += 1;
            if i >= 624 {
                m.mt[0] = m.mt[623];
                i = 1;
            }
            k -= 1;
        }
        m.mt[0] = 0x8000_0000;
        m.idx = 624;
        m
    }
    fn genrand(&mut self) -> u32 {
        if self.idx >= 624 {
            const UP: u32 = 0x8000_0000;
            const LO: u32 = 0x7fff_ffff;
            for kk in 0..624 {
                let y = (self.mt[kk] & UP) | (self.mt[(kk + 1) % 624] & LO);
                let mut v = self.mt[(kk + 397) % 624] ^ (y >> 1);
                if y & 1 != 0 {
                    v ^= 0x9908_b0df;
                }
                self.mt[kk] = v;
            }
            self.idx = 0;
        }
        let mut y = self.mt[self.idx];
        self.idx += 1;
        y ^= y >> 11;
        y ^= (y << 7) & 0x9d2c_5680;
        y ^= (y << 15) & 0xefc6_0000;
        y ^= y >> 18;
        y
    }
    pub fn random(&mut self) -> f64 {
        let a = (self.genrand() >> 5) as f64;
        let b = (self.genrand() >> 6) as f64;
        (a * 67108864.0 + b) * (1.0 / 9007199254740992.0)
    }
    pub fn gauss(&mut self) -> f64 {
        if let Some(z) = self.gauss_next.take() {
            return z;
        }
        let x2pi = self.random() * TWOPI;
        let g2rad = (-2.0 * (1.0 - self.random()).ln()).sqrt();
        let z = x2pi.cos() * g2rad;
        self.gauss_next = Some(x2pi.sin() * g2rad);
        z
    }
}

pub fn noise() -> &'static [f64] {
    static N: OnceLock<Vec<f64>> = OnceLock::new();
    N.get_or_init(|| {
        let mut r = Mt::from_seed(1112);
        (0..NOISE_LEN).map(|_| r.gauss()).collect()
    })
}

/// small non-crypto RNG for the mock thread's jitter
pub struct Rng(u64);
impl Rng {
    pub fn new() -> Rng {
        let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos() as u64).unwrap_or(1);
        Rng(t ^ 0x9E37_79B9_7F4A_7C15 | 1)
    }
    pub fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    pub fn random(&mut self) -> f64 {
        (self.next_u64() >> 11) as f64 / 9007199254740992.0
    }
    pub fn below(&mut self, n: usize) -> usize {
        (self.random() * n as f64) as usize % n.max(1)
    }
    pub fn uniform(&mut self, a: f64, b: f64) -> f64 {
        a + (b - a) * self.random()
    }
}

/// Python float %
pub fn pymod(a: f64, b: f64) -> f64 {
    let mut r = a % b;
    if r != 0.0 && ((r < 0.0) != (b < 0.0)) {
        r += b;
    }
    r
}

#[inline]
fn clamp_code(x: f64) -> u8 {
    let i = x as i64;
    i.clamp(0, 255) as u8
}

/// n raw codes of channel ch from time t0 with noise offset j0 (deterministic).
pub fn synth_j0(ch: usize, t0: f64, n: usize, sr: f64, c: &ChanMeta, j0: usize) -> Vec<u8> {
    let scale = c.cpd / c.vdiv;
    let z = c.zero + 0.5;
    let bw = c.bwlimit;
    let sig = (if ch == 0 { 0.02 } else { 0.012 }) * (if bw { 0.5 } else { 1.0 });
    let nz = noise();
    let l = NOISE_LEN;
    let dt = 1.0 / sr;
    let mut out = vec![0u8; n];
    if c.coupling == "GND" {
        for i in 0..n {
            out[i] = clamp_code(z + nz[(j0 + i) % l] * sig * scale);
        }
    } else if ch == 0 {
        let t_per = PERIOD[0];
        let half = t_per / 2.0;
        let dc = if c.coupling == "AC" { -(SQ_HI + SQ_LO) / 2.0 } else { 0.0 };
        let tr = if bw { 60e-9 } else { 12e-9 };
        let (ar, tau, wr) = (if bw { 0.08 } else { 0.35 }, if bw { 250e-9 } else { 120e-9 }, 2.0 * std::f64::consts::PI * 11e6);
        let ring_end = 8.0 * tau;
        for i in 0..n {
            let t = t0 + i as f64 * dt;
            let ph = pymod(t, t_per);
            let (d, mut v, pv, sg) = if ph < half { (ph, SQ_HI, SQ_LO, 1.0) } else { (ph - half, SQ_LO, SQ_HI, -1.0) };
            if d < tr {
                v = pv + (v - pv) * d / tr;
            }
            if d < ring_end {
                v += sg * ar * (-d / tau).exp() * (wr * d).sin();
            }
            out[i] = clamp_code(z + (v + dc + nz[(j0 + i) % l] * sig) * scale);
        }
    } else {
        let w = 2.0 * std::f64::consts::PI * SN_F;
        for i in 0..n {
            out[i] = clamp_code(z + (SN_A * (w * (t0 + i as f64 * dt)).sin() + nz[(j0 + i) % l] * sig) * scale);
        }
    }
    out
}

pub fn synth(rng: &mut Rng, ch: usize, t0: f64, n: usize, sr: f64, c: &ChanMeta) -> Vec<u8> {
    let j0 = rng.below(NOISE_LEN);
    synth_j0(ch, t0, n, sr, c, j0)
}

pub fn edge_find(s: &[u8], a: usize, b: usize, lvl: f64, rise: bool, hyst: f64) -> Option<usize> {
    let end = b.min(s.len());
    if rise {
        let lo = lvl - hyst;
        let mut armed = false;
        for i in 0..end {
            let x = s[i] as f64;
            if x <= lo {
                armed = true;
            } else if x >= lvl && armed {
                if i >= a {
                    return Some(i);
                }
                armed = false;
            }
        }
    } else {
        let hi = lvl + hyst;
        let mut armed = false;
        for i in 0..end {
            let x = s[i] as f64;
            if x >= hi {
                armed = true;
            } else if x <= lvl && armed {
                if i >= a {
                    return Some(i);
                }
                armed = false;
            }
        }
    }
    None
}

pub const NVAR: usize = 12;

pub fn cross_time(m: &Meta) -> f64 {
    let rise = m.slope == "rise";
    if m.source == 0 {
        return if rise { 0.0 } else { PERIOD[0] / 2.0 };
    }
    let a = (m.level / SN_A).clamp(-1.0, 1.0).asin();
    let ph = if rise { a } else { std::f64::consts::PI - a };
    pymod(ph, TWOPI) / (TWOPI * SN_F)
}

/// One triggered acquisition: (2*NPTS bytes, triggered)
pub fn variant(rng: &mut Rng, m: &Meta) -> (Vec<u8>, bool) {
    let sr = m.sr;
    let n = hwmap::NPTS;
    let src = m.source;
    let t = PERIOD[src];
    let pre = crate::fmt::round_i(m.trig_pos * n as f64) as usize;
    let search = ((t * sr) as usize + 64).min(8000);
    let base = (rng.uniform(10.0, 1000.0) / t).floor() * t + cross_time(m);
    let t_arm = base - rng.random() * (0.4 * t).min(0.5 * search as f64 / sr);
    let t_s = t_arm - pre as f64 / sr;
    let s = synth(rng, src, t_s, n + search, sr, &m.ch[src]);
    let idx = edge_find(&s, pre, pre + search, m.level_code, m.slope == "rise", 2.0);
    let trig = idx.is_some();
    let start = match idx { Some(i) => i - pre, None => rng.below(search) };
    let mut a = s[start..(start + n).min(s.len())].to_vec();
    let mut b = synth(rng, 1 - src, t_s + start as f64 / sr, n, sr, &m.ch[1 - src]);
    let out = if src == 0 { a.append(&mut b); a } else { b.append(&mut a); b };
    (out, trig)
}

/// A TO12 reply of the 1ch 250 MS/s mode: CH1 synthesised at 2x the lane rate, the even samples in
/// lane 0, the odd ones in lane 1 (which reads `core_off` codes higher, like the second ADC core).
pub fn ch1x2_reply(rng: &mut Rng, seq: u32, m: &Meta, core_off: i32) -> Vec<u8> {
    let n = hwmap::NPTS;
    let sr = m.sr;
    let t = PERIOD[0];
    let t_s = (rng.uniform(10.0, 1000.0) / t).floor() * t + cross_time(m) - n as f64 / 2.0 / sr;
    // as on the hardware: lane 0 = n contiguous samples, odd ones from the second core; lane 1 = lane 0 shifted by one
    let s: Vec<u8> = synth(rng, 0, t_s, n + 1, sr, &m.ch[0])
        .iter()
        .enumerate()
        .map(|(i, &x)| if i % 2 == 1 { (x as i32 + core_off).clamp(0, 255) as u8 } else { x })
        .collect();
    let (l0, l1) = (s[..n].to_vec(), s[1..].to_vec());
    let mut r = b"TO12".to_vec();
    r.extend_from_slice(&seq.to_le_bytes());
    r.extend_from_slice(&(n as u16).to_le_bytes());
    r.extend_from_slice(&[crate::frame::FLAG_TRIG, 0x32, 0, 0, 0, 0]);
    r.extend_from_slice(&l0);
    r.extend_from_slice(&l1);
    r
}

// ---------------------------------------------------------------- ring emulating the daemon G command
pub struct MockRing {
    rate: Option<f64>,
    t_ref: f64,
    last: i64,
    rng: Rng,
    /// GS push state (mimics tmcd: any command ends push; a chunk may already be in the gadget)
    push: bool,
    push_min: i64,
    /// GB Z samples per lane (0 = off)
    pub zn: usize,
    /// emulate an old daemon: GB Z answers ERR
    pub no_gbz: bool,
    /// GB Z limit (tmcd BB_ZMAX): a larger n answers ERR like decarg; 16000 = daemons before 29.10 night
    pub zmax: usize,
    queue: VecDeque<Vec<u8>>,
    /// test knobs
    pub inflight: bool,
    pub gs_supported: bool,
    /// `GP 1`: chunks carry HW min/max regs (the mock reports the chunk extremes plus `spike`)
    pub gp: bool,
    /// test knob: extra HW max code above the sampled max (a glitch between samples)
    pub spike: u8,
}

impl MockRing {
    pub fn new() -> MockRing {
        MockRing { rate: None, t_ref: 0.0, last: 0, rng: Rng::new(), push: false, push_min: 1000, zn: 0, no_gbz: false, zmax: crate::stream::G_ZN, queue: VecDeque::new(),
            inflight: true, gs_supported: true, gp: false, spike: 0 }
    }

    /// Seconds a blocking pushed read would wait for `push_min` samples (0 if ready / not pushing).
    pub fn wait_needed(&self, m: &Meta, now: f64) -> f64 {
        let Some(rate) = self.rate else { return 0.0 };
        if !self.push || !self.queue.is_empty() {
            return 0.0;
        }
        let p = ((now - self.t_ref) * (m.sr * MOCK_RATE_FACTOR)) as i64;
        ((self.push_min - (p - self.last)) as f64 / rate).max(0.0)
    }

    fn chunk(&mut self, m: &Meta, now: f64) -> Vec<u8> {
        let rate = self.rate.unwrap();
        let p = ((now - self.t_ref) * rate) as i64;
        let mut n = p - self.last;
        let mut flags = 0u8;
        let cap = if self.zn > 0 { self.zn } else { G_MAX } as i64;
        if n > cap {
            flags = 1;
            n = cap;
        }
        let n = n.max(0) as usize;
        let t0 = (p - n as i64) as f64 / rate;
        let c1 = synth(&mut self.rng, 0, t0, n, rate, &m.ch[0]);
        let c2 = synth(&mut self.rng, 1, t0, n, rate, &m.ch[1]);
        self.last = p;
        if self.gp && n > 0 {
            // reg = max << 8 | min per ADC core; CH1 = core 0 (0x15), CH2 = core 3 (0x18)
            let r = |c: &[u8]| (*c.iter().max().unwrap() as u16).saturating_add((self.spike as u16).min(255)).min(255) << 8
                | *c.iter().min().unwrap() as u16;
            let pk = [r(&c1), 0, 0, r(&c2)];
            return build_g_pk(p as u64 % RING_LEN as u64, flags, &c1, &c2, Some(pk));
        }
        build_g(p as u64 % RING_LEN as u64, flags, &c1, &c2)
    }

    fn reset(&mut self, m: &Meta, now: f64) -> Vec<u8> {
        let rate = m.sr * MOCK_RATE_FACTOR;
        if self.rate != Some(rate) {
            self.rate = Some(rate);
            self.t_ref = now;
        }
        self.last = ((now - self.t_ref) * rate) as i64;
        build_g(self.last as u64 % RING_LEN as u64, 0, &[], &[])
    }

    fn command(&mut self, cmd: &str, m: &Meta, now: f64) -> Vec<u8> {
        if cmd == "G R" {
            return self.reset(m, now);
        }
        if cmd == "GX" {
            return b"GX".to_vec();
        }
        if cmd == "GP 1" || cmd == "GP 0" {
            self.gp = cmd == "GP 1";
            return cmd.as_bytes().to_vec();
        }
        if cmd == "GS" || cmd.starts_with("GS ") {
            if !self.gs_supported {
                return b"ERR unknown command".to_vec();
            }
            let mut it = cmd.split_whitespace().skip(1);
            self.push_min = it.next().and_then(|v| v.parse().ok()).filter(|&v: &i64| (1..=G_MAX as i64).contains(&v)).unwrap_or(1000);
            let r = self.reset(m, now);
            self.push = true;
            return r;
        }
        if self.rate.is_none() {
            return b"ERR".to_vec();
        }
        if cmd != "G" {
            return b"ERR".to_vec();
        }
        self.chunk(m, now)
    }

    pub fn ask(&mut self, cmd: &str, m: &Meta, now: f64) -> Vec<u8> {
        if let Some(a) = cmd.strip_prefix("GB Z") {
            if self.no_gbz {
                return b"ERR".to_vec();
            }
            if let Ok(v) = a.trim().parse::<usize>() {
                if v > self.zmax {
                    return b"ERR z out of range".to_vec();
                }
                self.zn = v;
            }
            return format!("GBZ {}", self.zn).into_bytes();
        }
        if let Some(a) = cmd.strip_prefix("GB ") {
            if a.trim() == "0" {
                self.zn = 0;
            }
            return format!("GB {}", a).into_bytes();
        }
        if cmd == READ_ONLY {
            if let Some(q) = self.queue.pop_front() {
                return q;
            }
            if self.push {
                return self.chunk(m, now);
            }
            return b"ERR not pushing".to_vec();
        }
        if self.push {
            // any command ends push; the chunk the daemon had already handed to the gadget comes first
            self.push = false;
            if self.inflight && self.rate.is_some() {
                let c = self.chunk(m, now);
                self.queue.push_back(c);
            }
            let r = self.command(cmd, m, now);
            self.queue.push_back(r);
            return self.queue.pop_front().unwrap();
        }
        self.command(cmd, m, now)
    }
}
