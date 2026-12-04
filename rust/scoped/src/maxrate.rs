//! Max-rate / deep-memory mode planner (port of server/maxrate.py). Pure; not used by the server loop.
#![allow(dead_code)]

use crate::fmt::round_i;

pub const FCLK: f64 = 125e6;
pub const SEG_LIMIT_NOPSRAM: i64 = 20000;

pub fn m_table(cls: &str, nch: usize) -> f64 {
    match (cls, nch) {
        ("low", 1) => 250e6,
        ("low", 2) => 125e6,
        ("low", _) => 62.5e6,
        (_, 1) => 1e9,
        (_, 2) => 500e6,
        (_, _) => 250e6,
    }
}

pub fn adc_reg31(nch: usize) -> i64 {
    match nch {
        1 => 0x0001,
        2 => 0x0102,
        _ => 0x0204,
    }
}

pub fn ch_bit(c: usize) -> i64 {
    match c {
        1 => 0x04,
        2 => 0x08,
        3 => 0x10,
        _ => 0x20,
    }
}

pub fn max_rate(nch: usize, depth: i64, cls: &str) -> f64 {
    let n = nch.clamp(1, 4);
    if depth > SEG_LIMIT_NOPSRAM {
        return match n {
            1 => 250e6,
            2 => 125e6,
            _ => 62.5e6,
        };
    }
    m_table(cls, n)
}

pub fn reg0_code(nch: usize, e: f64) -> i64 {
    if nch == 1 {
        if e >= 1e9 { 0 } else if e >= 500e6 { 1 } else if e >= 250e6 { 2 } else { 3 }
    } else if nch == 2 {
        if e >= 500e6 { 0 } else if e >= 250e6 { 1 } else { 2 }
    } else if e >= 250e6 {
        0
    } else {
        1
    }
}

pub fn extract_factor(depth: i64) -> i64 {
    if depth <= 4000 {
        return 1;
    }
    let t = depth + 32;
    for f in 2..t {
        if t % f == 0 && t / f <= 4000 {
            return f;
        }
    }
    1
}

fn w(r: u32, v: i64) -> String {
    format!("W {:02x} {:04x}", r, v & 0xFFFF)
}
fn u32ops(r: u32, v: i64) -> Vec<String> {
    vec![w(r, v), w(r + 1, v >> 16)]
}
fn u48ops(r: u32, v: i64) -> Vec<String> {
    let v = v.min(0xFFFF_FFFF_FFFF);
    vec![w(r, v), w(r + 1, v >> 16), w(r + 2, v >> 32)]
}

pub struct Info {
    pub max_rate: f64,
    pub extract: i64,
    pub reg2: i64,
    pub wait_ms: i64,
    pub read_lanes: usize,
}

pub fn set_mode(nch: usize, sr: f64, depth: i64, cls: &str, enabled: Option<&[usize]>, reg0_cur: i64, peak: bool)
    -> Result<(f64, Vec<String>, Info), String> {
    if !matches!(nch, 1 | 2 | 4) {
        return Err("nch must be 1, 2 or 4".into());
    }
    if depth < 32 || depth > SEG_LIMIT_NOPSRAM {
        return Err("depth must be 32..20000 (psram path not planned)".into());
    }
    let en: Vec<usize> = match enabled {
        Some(e) if !e.is_empty() => e.to_vec(),
        _ => (1..=nch).collect(),
    };
    if en.len() != nch {
        return Err("enabled must have nch entries".into());
    }
    let m = max_rate(nch, depth, cls);
    let mut e = sr.max(1.0).min(m);
    let reg2 = if e <= 125e6 { round_i(250e6 / e) } else { 0 };
    if reg2 != 0 {
        e = 250e6 / reg2 as f64;
    }
    let half = ((depth + 32) / 2) as f64;
    let a = round_i(FCLK * (half + 16.0) / e);
    let b = round_i(FCLK * half / e);
    let mut chmask = 0;
    for &c in &en {
        chmask |= ch_bit(c);
    }
    let r0 = (reg0_cur & !(0x3C | 0x3)) | chmask | reg0_code(nch, e);
    let mut ops = vec![format!("A {:02x} {:04x}", 0x31, adc_reg31(nch)), w(0x00, r0)];
    ops.extend(u32ops(0x02, reg2));
    ops.push(w(0x7D, extract_factor(depth)));
    ops.extend(u48ops(0x0D, a));
    ops.extend(u48ops(0x10, b));
    ops.push(w(0x01, if peak { 0x55 } else { 0x00 }));
    let info = Info { max_rate: m, extract: extract_factor(depth), reg2, wait_ms: 100, read_lanes: nch };
    Ok((e, ops, info))
}
