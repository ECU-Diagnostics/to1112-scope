//! Edge trigger: state -> FPGA register writes (port of server/trigger.py). Pure.

use crate::fmt::round_i;
use crate::hwmap;

pub const FCLK: f64 = 125_000_000.0;
pub const REG_HOLDOFF: u32 = 0x0A;
pub const REG_LEVEL_CH1: [u32; 4] = [0x13, 0x14, 0x15, 0x16];
pub const REG_LEVEL_CH2: [u32; 4] = [0x17, 0x18, 0x19, 0x1A];
pub const REG_CTRL: u32 = 0x1F;
pub const REG_ACQ: u32 = 0x2C;
pub const REG_TYPE: u32 = 0x2F;
pub const CTRL_MODE_2CH: i64 = 0x0002;
pub const SRC_EXT: i64 = 0x10;
pub const TYPE_EDGE: i64 = 0x0000;
pub const TYPE_PULSE: i64 = 0x0001;
pub const TYPE_FORCE: i64 = 0x0080;
/// pulse width, u32 ns, lo/hi pairs: 0x04 nominal, 0x06 upper (1.04), 0x08 lower (0.95)
pub const REG_PULSE_W: u32 = 0x04;
pub const REG_PULSE_COND: u32 = 0x1D;
pub const PULSE_W_MIN_S: f64 = 1e-8;
pub const PULSE_W_MAX_S: f64 = 4.0;
pub const SENS_TABLE: [i64; 10] = [24, 22, 20, 18, 16, 12, 11, 6, 6, 11];
pub const SENS_DEFAULT: i64 = 6;
pub const HOLDOFF_DEFAULT_S: f64 = 20e-9;
pub const HOLDOFF_MIN_PS: i128 = 8000;
pub const HOLDOFF_MAX_S: f64 = 10.0;
pub const TOTAL_DOTS: f64 = 4032.0;
pub const PRE_EXTRA: f64 = 16.0;
pub const SR_MIN: f64 = 1e3;
pub const SR_MAX: f64 = 125e6;

/// ("W", reg, val)
pub type Op = (u32, i64);

fn clampf(v: f64, lo: f64, hi: f64) -> f64 {
    if v < lo { lo } else if v > hi { hi } else { v }
}
fn clampi(v: i64, lo: i64, hi: i64) -> i64 {
    if v < lo { lo } else if v > hi { hi } else { v }
}

pub fn slope_code(slope: &str) -> Result<i64, String> {
    match slope {
        "rise" => Ok(0x00),
        "fall" => Ok(0x20),
        "both" => Ok(0x40),
        _ => Err(format!("bad slope '{}'", slope)),
    }
}

/// 0x1D: measured on the live FPGA (31.10) against a 58-2 signal
pub fn pulse_cond_code(cond: &str) -> Result<i64, String> {
    match cond {
        "eq" => Ok(0),
        "ne" => Ok(1),
        "gt" => Ok(2),
        "lt" => Ok(3),
        _ => Err(format!("bad pulse condition '{}'", cond)),
    }
}

pub fn pulse_regs(w: f64, cond: &str) -> Result<Vec<Op>, String> {
    let ns = clampf(w, PULSE_W_MIN_S, PULSE_W_MAX_S) * 1e9;
    let mut ops = vec![(REG_PULSE_COND, pulse_cond_code(cond)?)];
    for (i, k) in [1.0, 1.04, 0.95].iter().enumerate() {
        let v = round_i(ns * k);
        ops.push((REG_PULSE_W + 2 * i as u32, v & 0xFFFF));
        ops.push((REG_PULSE_W + 2 * i as u32 + 1, (v >> 16) & 0xFFFF));
    }
    Ok(ops)
}

pub fn sens_for_range(range_id: i64) -> i64 {
    if (0..SENS_TABLE.len() as i64).contains(&range_id) {
        SENS_TABLE[range_id as usize]
    } else {
        SENS_DEFAULT
    }
}

pub fn level_code(v: f64, zero: f64, cpd: f64, vdiv: f64) -> f64 {
    zero + v / vdiv * cpd
}

pub fn level_regs(code: f64, sens: i64, ch: usize) -> Vec<Op> {
    let mid = clampi(round_i(code), 0, 255);
    let sens = clampi(sens, 0, 127);
    let hi = clampi(mid + sens, 0, 255);
    let lo = clampi(mid - sens, 0, 255);
    let a = lo | (mid << 8);
    let b = mid | (hi << 8);
    let r = if ch == 1 { REG_LEVEL_CH2 } else { REG_LEVEL_CH1 };
    vec![(r[0], a), (r[1], b), (r[2], a), (r[3], b)]
}

/// source: 0, 1 or 2 = EXT
pub fn ctrl_word(source: i64, slope: &str) -> Result<i64, String> {
    let src = match source {
        0 => 0x00,
        1 => 0x04,
        2 => SRC_EXT,
        _ => return Err("bad source".into()),
    };
    Ok(CTRL_MODE_2CH | src | slope_code(slope)?)
}

pub fn holdoff_regs(seconds: f64) -> Vec<Op> {
    let mut ps = (clampf(seconds, 0.0, HOLDOFF_MAX_S) * 1e12 + 0.5) as i128;
    ps = if ps < HOLDOFF_MIN_PS + 1 { HOLDOFF_MIN_PS } else { ps / 4000 * 4000 };
    let v = (((ps * 125_000_000) as f64) / 1e12 - 1.0 + 1e-6) as i64;
    let v = v.max(0) & 0xFFFF_FFFF;
    vec![(REG_HOLDOFF, v & 0xFFFF), (REG_HOLDOFF + 1, v >> 16)]
}

pub fn acq_mode_reg(mode: &str, reg2c: i64) -> Result<Op, String> {
    if !matches!(mode, "auto" | "normal" | "single") {
        return Err(format!("bad trigger mode '{}'", mode));
    }
    Ok((REG_ACQ, (reg2c & 0xFFFE) | if mode == "auto" { 1 } else { 0 }))
}

pub fn position_regs(pos: f64, sr: f64) -> Vec<Op> {
    let sr = clampf(sr, SR_MIN, SR_MAX);
    let pre = clampf(round_i(clampf(pos, 0.0, 1.0) * TOTAL_DOTS) as f64, 0.0, TOTAL_DOTS);
    let post = TOTAL_DOTS - pre;
    let a = round_i(FCLK * (pre + PRE_EXTRA) / sr);
    let b = round_i(FCLK * post / sr);
    let mut out = Vec::new();
    for (base, v) in [(0x0Du32, a), (0x10, b)] {
        out.push((base, v & 0xFFFF));
        out.push((base + 1, (v >> 16) & 0xFFFF));
        out.push((base + 2, (v >> 32) & 0xFFFF));
    }
    out
}

pub fn force_cmd() -> Vec<Op> {
    vec![(REG_TYPE, TYPE_FORCE)]
}
pub fn unforce_cmd() -> Vec<Op> {
    vec![(REG_TYPE, TYPE_EDGE)]
}
pub fn trig_addr(reg0e: i64, tdc: i64) -> i64 {
    (reg0e << 3) + tdc
}

#[derive(Clone, Debug)]
pub struct ChCal {
    pub zero: f64,
    pub cpd: f64,
    pub vdiv: f64,
    pub range_id: Option<usize>,
    pub probe: f64,
}

#[derive(Clone, Debug)]
pub struct TrigIn {
    pub mode: String,
    pub source: i64,
    pub slope: String,
    pub level: f64,
    pub pos: f64,
    pub holdoff: Option<f64>,
    pub pulse_w: Option<f64>,
    pub pulse_cond: String,
    pub sens: Option<i64>,
    pub mirror: bool,
}

pub fn trigger_regs(t: &TrigIn, chcal: &[ChCal], sr: Option<f64>, reg2c: i64) -> Result<Vec<Op>, String> {
    if t.source != 0 && t.source != 1 {
        return Err("source must be 0 or 1".into());
    }
    let src = t.source as usize;
    slope_code(&t.slope)?;
    let c = &chcal[src];
    let sens = match t.sens {
        Some(s) => s,
        None => {
            let rid = match c.range_id {
                Some(r) => r as i64,
                None => hwmap::vrange_index(c.vdiv / c.probe) as i64,
            };
            sens_for_range(rid)
        }
    };
    let code = level_code(t.level, c.zero, c.cpd, c.vdiv);
    let mut ops: Vec<Op> = vec![(REG_TYPE, if t.pulse_w.is_some() { TYPE_PULSE } else { TYPE_EDGE })];
    if let Some(w) = t.pulse_w {
        ops.extend(pulse_regs(w, &t.pulse_cond)?);
    }
    ops.extend(level_regs(code, sens, src));
    if t.mirror {
        ops.extend(level_regs(code, sens, 1 - src));
    }
    // a pulse has a polarity, not an edge: "both" means nothing to the FPGA here
    let slope = if t.pulse_w.is_some() && t.slope == "both" { "rise" } else { t.slope.as_str() };
    ops.push((REG_CTRL, ctrl_word(t.source, slope)?));
    ops.extend(holdoff_regs(t.holdoff.unwrap_or(HOLDOFF_DEFAULT_S)));
    ops.push(acq_mode_reg(&t.mode, reg2c)?);
    if let Some(sr) = sr {
        ops.extend(position_regs(t.pos, sr));
    }
    Ok(ops)
}

pub fn ops_to_strings(ops: &[Op]) -> Vec<String> {
    ops.iter().map(|&(r, v)| format!("W {:02x} {:04x}", r, v & 0xFFFF)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ti(pulse_w: Option<f64>, slope: &str) -> TrigIn {
        TrigIn { mode: "normal".into(), source: 1, slope: slope.into(), level: 0.0, pos: 0.5, holdoff: None,
                 pulse_w, pulse_cond: "gt".into(), sens: None, mirror: false }
    }
    fn regs(t: &TrigIn) -> Vec<Op> {
        let c = ChCal { zero: 128.0, cpd: 25.0, vdiv: 1.0, range_id: Some(3), probe: 1.0 };
        trigger_regs(t, &[c.clone(), c], None, 0).unwrap()
    }
    fn get(ops: &[Op], r: u32) -> Option<i64> {
        ops.iter().find(|o| o.0 == r).map(|o| o.1)
    }

    #[test]
    fn pulse_regs_are_ns_with_window() {
        let ops = pulse_regs(1.5e-3, "gt").unwrap();
        let u32_at = |r: u32| get(&ops, r).unwrap() | get(&ops, r + 1).unwrap() << 16;
        assert_eq!(get(&ops, REG_PULSE_COND), Some(2));
        assert_eq!(u32_at(0x04), 1_500_000);
        assert_eq!(u32_at(0x06), 1_560_000);
        assert_eq!(u32_at(0x08), 1_425_000);
    }

    #[test]
    fn pulse_width_stays_inside_u32() {
        let ops = pulse_regs(100.0, "ne").unwrap();
        assert!((get(&ops, 0x06).unwrap() | get(&ops, 0x07).unwrap() << 16) < 1 << 32);
        assert!(pulse_regs(1e-3, "wide").is_err());
    }

    #[test]
    fn edge_trigger_writes_no_pulse_regs() {
        let ops = regs(&ti(None, "rise"));
        assert_eq!(get(&ops, REG_TYPE), Some(TYPE_EDGE));
        assert!(ops.iter().all(|o| !(0x04..=0x09).contains(&o.0) && o.0 != REG_PULSE_COND));
    }

    #[test]
    fn pulse_polarity_follows_slope() {
        let ctrl = |slope: &str| get(&regs(&ti(Some(1e-3), slope)), REG_CTRL).unwrap();
        assert_eq!(get(&regs(&ti(Some(1e-3), "fall")), REG_TYPE), Some(TYPE_PULSE));
        assert_eq!(ctrl("fall") & 0x60, 0x20);
        assert_eq!(ctrl("rise") & 0x60, 0);
        assert_eq!(ctrl("both") & 0x60, 0);
    }
}
