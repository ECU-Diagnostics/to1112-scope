//! Port of daemon/uiphys.lua: pure physics / register tables for the on-device UI.
//! No I/O except `load_cali`. Ops: W reg,val | A adcreg,val | S 595 word.

use std::sync::OnceLock;

pub struct Feature {
    pub ch2_595: bool,
    pub adc_gain: bool,
    pub offset_dac: bool,
    pub cali_dat: bool,
    pub trig: bool,
    pub counter: bool,
    pub gen: bool,
    pub dmm: bool,
    pub dmm_i2c: bool,
}
pub const FEATURE: Feature = Feature {
    ch2_595: true,
    adc_gain: true,
    offset_dac: true,
    cali_dat: true,
    trig: true,
    counter: true,
    gen: true,
    dmm: true,
    dmm_i2c: true,
};

pub const CPD: f64 = 25.0;
pub const ZERO_RAW: i64 = 128;
pub const BOOT_ZERO: [i64; 2] = [174, 82];
pub const CH2_SHIFT: u32 = 8;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Op {
    W(u32, u32),
    A(u32, u32),
    S(u32),
}

/// vdiv, adc gain code, att2, extra
pub const VR: [(f64, i64, i64, i64); 14] = [
    (5e-4, 13, 4, 1),
    (1e-3, 13, 4, 1),
    (2e-3, 13, 4, 1),
    (5e-3, 10, 4, 1),
    (1e-2, 7, 4, 1),
    (2e-2, 5, 6, 1),
    (5e-2, 2, 2, 1),
    (0.1, 0, 1, 1),
    (0.2, 5, 0, 1),
    (0.5, 2, 4, 2),
    (1.0, 0, 6, 2),
    (2.0, 5, 7, 2),
    (5.0, 2, 1, 2),
    (10.0, 0, 0, 2),
];
pub const NVR: i32 = 14;
pub const DEF_RI: i32 = 11;
pub const DEF_TI: i32 = 17;

/// vertical volts per division of 1-based range `ri`
pub fn vdiv(ri: i32) -> f64 {
    VR[(ri.clamp(1, NVR) - 1) as usize].0
}

fn dec_list(exps: std::ops::RangeInclusive<i32>) -> Vec<f64> {
    let mut v = Vec::new();
    for e in exps {
        for m in [1, 2, 5] {
            v.push(format!("{}e{}", m, e).parse::<f64>().unwrap());
        }
    }
    v
}

/// time/div list: 1-2-5 from 5 ns to 200 ms
pub fn td() -> &'static [f64] {
    static T: OnceLock<Vec<f64>> = OnceLock::new();
    T.get_or_init(|| dec_list(-9..=0).into_iter().filter(|&v| v >= 5e-9 * 0.999 && v <= 0.2 * 1.001).collect())
}

/// generator frequency list 0.1 Hz .. 10 MHz
pub fn gf() -> &'static [f64] {
    static T: OnceLock<Vec<f64>> = OnceLock::new();
    T.get_or_init(|| {
        let mut v = dec_list(-1..=6);
        v.push(1e7);
        v
    })
}

fn band(a: i64, b: i64) -> i64 {
    a & b
}

pub fn chan_byte(ri: i32, cpl: i32, bw: bool) -> i64 {
    let r = VR[(ri - 1) as usize];
    let mut att2 = r.2;
    if cpl == 2 {
        att2 = 5;
    }
    let mut b = band(att2, 7) + 0x10 + (r.3 << 6);
    if cpl == 0 {
        b += 0x20;
    }
    if bw {
        b += 8;
    }
    b & 0xFF
}

pub struct ChFe {
    pub ri: i32,
    pub cpl: i32,
    pub bw: bool,
}

pub fn word(c1: &ChFe, c2: &ChFe) -> u32 {
    let mut w = chan_byte(c1.ri, c1.cpl, c1.bw);
    if FEATURE.ch2_595 {
        w += chan_byte(c2.ri, c2.cpl, c2.bw) << CH2_SHIFT;
    } else {
        w += 0xB6 << 8;
    }
    w as u32
}

pub fn adc_ops(r1: i32, r2: i32) -> Vec<Op> {
    if !FEATURE.adc_gain {
        return vec![];
    }
    let g1 = VR[(r1 - 1) as usize].1;
    let g2 = VR[(r2 - 1) as usize].1;
    vec![Op::A(0x55, 0x0020), Op::A(0x33, 0x0001), Op::A(0x2B, ((g1 & 15) + ((g2 & 15) << 4)) as u32)]
}

fn u48(base: u32, v: f64) -> [Op; 3] {
    let lo = v.rem_euclid(65536.0);
    let mid = (v / 65536.0).floor().rem_euclid(65536.0);
    let hi = (v / 4294967296.0).floor().rem_euclid(65536.0);
    [Op::W(base, lo as u32), Op::W(base + 1, mid as u32), Op::W(base + 2, hi as u32)]
}

/// returns actual sample rate and the register ops
pub fn timebase(tdiv: f64) -> (f64, Vec<Op>) {
    let mut sr = 400.0 / tdiv;
    if sr > 125e6 {
        sr = 125e6;
    } else if sr < 1e3 {
        sr = 1e3;
    }
    let d = ((250e6 / sr + 0.5).floor()).max(2.0);
    let sra = 250e6 / d;
    let mut ops = vec![Op::W(2, (d % 65536.0) as u32), Op::W(3, (d / 65536.0).floor() as u32)];
    ops.extend_from_slice(&u48(0x0D, (125e6 * 2032.0 / sra + 0.5).floor()));
    ops.extend_from_slice(&u48(0x10, (125e6 * 2016.0 / sra + 0.5).floor()));
    (sra, ops)
}

// ------------------------------------------------------------ offset DAC
const DEF_ZERO: i64 = 0x7FFF;
const DEF_UP: i64 = 0x83B8;
const DEF_DN: i64 = 0x7CEC;
const DEF_AMP: i64 = 0x400;
const GAIN_REGS: [[u32; 4]; 2] = [[0x40, 0x41, 0x44, 0x46], [0x42, 0x43, 0x48, 0x4A]];

#[derive(Clone)]
pub struct Cali {
    zero: [i64; 56],
    up: [i64; 56],
    dn: [i64; 56],
    amp: [i64; 56],
    bias: bool,
    ampok: bool,
}

#[derive(Default)]
pub struct Phys {
    cali: Option<Cali>,
}

impl Phys {
    pub fn new() -> Phys {
        Phys { cali: None }
    }

    /// parse /dso/app/root/cali.dat (layout from re/offset_calib.md)
    pub fn load_cali(&mut self, path: &str) -> bool {
        if !FEATURE.cali_dat {
            return false;
        }
        let d = match std::fs::read(path) {
            Ok(d) => d,
            Err(_) => return false,
        };
        self.load_cali_bytes(&d)
    }

    pub fn load_cali_bytes(&mut self, d: &[u8]) -> bool {
        if d.len() < 0x141C {
            return false;
        }
        let u16 = |o: usize| d[o] as i64 + d[o + 1] as i64 * 256;
        let u32 = |o: usize| u16(o) + u16(o + 2) * 65536;
        if u32(0) != 0x12345678 || u32(0x13E8) != 0x89ABCDEF {
            return false;
        }
        let flags = u32(0x1418);
        let ver = u32(4);
        let base = 8 + 0x6A0;
        let mut t = Cali {
            zero: [0; 56],
            up: [0; 56],
            dn: [0; 56],
            amp: [0; 56],
            bias: flags & 1 != 0,
            ampok: flags & 2 != 0 && ver == 0x101,
        };
        for i in 0..56 {
            t.up[i] = u16(base + 0x400 + 2 * i);
            t.zero[i] = u16(base + 0x470 + 2 * i);
            t.dn[i] = u16(base + 0x4E0 + 2 * i);
            t.amp[i] = u32(base + 0x5C0 + 4 * i);
        }
        self.cali = Some(t);
        // Settings (no access to Phys) needs the same cpd for its offset limit
        let mut tab = [CPD; 28];
        for ch in 0..2 {
            for ri in 1..=NVR {
                tab[ch * 14 + (ri - 1) as usize] = self.cpd(ch, ri);
            }
        }
        *CPD_TAB.write().unwrap() = tab;
        true
    }

    fn cget(&self, name: &str, ch: usize, ri: i32) -> i64 {
        let idx = ch * 14 + (ri - 1) as usize;
        if let Some(c) = &self.cali {
            if c.bias && name != "amp" {
                return match name {
                    "zero" => c.zero[idx],
                    "up" => c.up[idx],
                    _ => c.dn[idx],
                };
            }
            if c.ampok && name == "amp" {
                let v = c.amp[idx];
                return if v != 0 { v } else { DEF_AMP };
            }
        }
        match name {
            "zero" => DEF_ZERO,
            "up" => DEF_UP,
            "dn" => DEF_DN,
            _ => DEF_AMP,
        }
    }

    /// ADC codes per division of the raw (x1) codes: the nominal CPD belongs to amp-corrected codes,
    /// so cpd = CPD * 1024 / amp (same as scoped hwmap::soft_cpd). ch 0/1, ri 1-based.
    pub fn cpd(&self, ch: usize, ri: i32) -> f64 {
        CPD * 1024.0 / self.cget("amp", ch, ri) as f64
    }

    pub fn dac_code(&self, ch: usize, ri: i32, bias: i64) -> i64 {
        let z = self.cget("zero", ch, ri);
        let u = self.cget("up", ch, ri);
        let d = self.cget("dn", ch, ri);
        let code = if bias > 0 {
            z + bias * (u - z) / 69
        } else if bias < 0 {
            z + bias * (z - d) / 69
        } else {
            z
        };
        if code <= 0 {
            0
        } else if code > 0xFFFE {
            0xFFFF
        } else {
            code
        }
    }

    /// bias in ADC codes relative to 128. ch 0/1. Returns ops and the raw code of 0 V.
    pub fn offset_ops(&self, ch: usize, ri: i32, bias: i64, cpl: i32) -> (Vec<Op>, i64) {
        if !FEATURE.offset_dac {
            return (vec![], BOOT_ZERO[ch]);
        }
        let lim = bias_limit(ri) as i64;
        let bias = bias.clamp(-lim, lim);
        let mut ops = vec![Op::W(0x72 + ch as u32, self.dac_code(ch, ri, bias) as u32)];
        let zr = bias + ZERO_RAW;
        let (g, off);
        if cpl == 2 {
            g = 0;
            off = zr * 1024;
        } else {
            // factory gain correction is done in software (cpd below), the FPGA multiplier stays x1,
            // exactly as rust/scoped/src/hwmap.rs (SOFT_GAIN) so both programs agree on the codes
            g = 1024;
            off = zr * (1024 - g);
        }
        let off = off.rem_euclid(33554432);
        let r = GAIN_REGS[ch];
        ops.push(Op::W(r[0], g as u32));
        ops.push(Op::W(r[1], g as u32));
        ops.push(Op::W(r[2], (off % 65536) as u32));
        ops.push(Op::W(r[2] + 1, (off / 65536) as u32));
        ops.push(Op::W(r[3], (off % 65536) as u32));
        ops.push(Op::W(r[3] + 1, (off / 65536) as u32));
        (ops, zr)
    }
}

static CPD_TAB: std::sync::RwLock<[f64; 28]> = std::sync::RwLock::new([CPD * 1024.0 / DEF_AMP as f64; 28]);

/// cpd (codes per division of the raw x1 ADC codes) of the loaded calibration; ch 0/1, ri 1-based
pub fn cpd_of(ch: usize, ri: i32) -> f64 {
    CPD_TAB.read().unwrap()[ch.min(1) * 14 + (ri.clamp(1, NVR) - 1) as usize]
}

pub fn bias_limit(ri: i32) -> f64 {
    let vb = VR[(ri - 1) as usize].0 * 1e6;
    let lim = if vb <= 128000.0 {
        23e6 / vb
    } else if vb <= 1.28e6 {
        230e6 / vb
    } else {
        1.15e9 / vb
    };
    lim.min(120.0).floor()
}

// ------------------------------------------------------------ trigger
const SENS: [i64; 10] = [24, 22, 20, 18, 16, 12, 11, 6, 6, 11];
pub fn sens(ri: i32) -> i64 {
    *SENS.get((ri - 1) as usize).unwrap_or(&6)
}

fn level_regs(code: f64, sens: i64, ch: i32) -> [Op; 4] {
    let mid = ((code + 0.5).floor() as i64).clamp(0, 255);
    let hi = (mid + sens).clamp(0, 255);
    let lo = (mid - sens).clamp(0, 255);
    let a = lo + mid * 256;
    let b = mid + hi * 256;
    let r: [u32; 4] = if ch == 1 { [0x17, 0x18, 0x19, 0x1A] } else { [0x13, 0x14, 0x15, 0x16] };
    [Op::W(r[0], a as u32), Op::W(r[1], b as u32), Op::W(r[2], a as u32), Op::W(r[3], b as u32)]
}

/// src 0/1, fall slope?, auto mode?, raw level code, 1-based range of the source, current reg 0x2C
pub fn trigger_ops(src: i32, fall: bool, auto: bool, code: f64, ri: i32, reg2c: u32) -> Vec<Op> {
    if !FEATURE.trig {
        return vec![];
    }
    let mut ops = vec![Op::W(0x2F, 0)];
    ops.extend_from_slice(&level_regs(code, sens(ri), src));
    ops.extend_from_slice(&level_regs(code, sens(ri), 1 - src));
    ops.push(Op::W(0x1F, (2 + if src == 1 { 4 } else { 0 } + if fall { 0x20 } else { 0 }) as u32));
    ops.push(Op::W(0x0A, 1));
    ops.push(Op::W(0x0B, 0));
    ops.push(Op::W(0x2C, (reg2c & 0xFFFE) + if auto { 1 } else { 0 }));
    ops
}

// ------------------------------------------------------------ counter / generator
pub fn counter_gate_ops(ms: f64) -> Vec<Op> {
    let n = (ms * 125e6 / 1000.0 + 0.5).floor();
    vec![Op::W(0x24, (n % 65536.0) as u32), Op::W(0x25, (n / 65536.0).floor() as u32)]
}
pub const COUNTER_REG: [u32; 2] = [0x04, 0x06];
pub const DDS_FS_INC: f64 = 1407374.0;

pub fn gen_freq_ops(f: f64) -> Vec<Op> {
    let inc = (DDS_FS_INC * f + 0.5).floor();
    vec![
        Op::W(0x52, inc.rem_euclid(65536.0) as u32),
        Op::W(0x53, (inc / 65536.0).floor().rem_euclid(65536.0) as u32),
        Op::W(0x54, (inc / 4294967296.0).floor().rem_euclid(65536.0) as u32),
    ]
}
pub fn gen_amp_code(volts: f64) -> f64 {
    ((volts / 7.0 * 2048.0 + 0.5).floor()).clamp(1.0, 65535.0)
}
pub fn gen_amp_ops(code: f64) -> Vec<Op> {
    vec![Op::W(0x57, code.floor().clamp(0.0, 65535.0) as u32)]
}
pub fn gen_off_ops(volts: f64) -> Vec<Op> {
    let mut v = (volts * 2048.0 + 0.5).floor();
    if v < 0.0 {
        v += 4294967296.0;
    }
    vec![Op::W(0x58, v.rem_euclid(65536.0) as u32), Op::W(0x59, (v / 65536.0).floor().rem_euclid(65536.0) as u32)]
}
