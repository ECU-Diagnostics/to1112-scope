//! Hantek TO1112 hardware mapping (port of server/hwmap.py). Pure functions -> daemon op strings.

use crate::cali_dat::Cali;
use crate::fmt::{g3, round_i};

pub const FCLK: f64 = 125_000_000.0;
pub const SR_MAX: f64 = 125e6;
pub const SR_MIN: f64 = 1e3;
pub const NPTS: usize = 4000;
pub const XDIV: f64 = 10.0;
pub const YDIV: f64 = 8.0;
pub const SAMPLES_PER_DIV: f64 = 400.0;
pub const PRE_WIN: f64 = 2032.0;
pub const POST_WIN: f64 = 2016.0;

/// CH2 is byte 1 of the 595 word: a live 58-2 signal scaled with every range from 100 mV to 10 V (31.10).
pub const CH2_595_SHIFT_KNOWN: bool = true;
pub const ADC_GAIN_ENABLED: bool = false;

pub struct VRange {
    pub vdiv: f64,
    pub name: &'static str,
    pub adc_gain: i32,
    pub att2: u32,
    pub extra: u32,
}

macro_rules! vr {
    ($v:expr, $n:expr, $g:expr, $a:expr, $e:expr) => {
        VRange { vdiv: $v, name: $n, adc_gain: $g, att2: $a, extra: $e }
    };
}

pub const VRANGES: [VRange; 14] = [
    vr!(500e-6, "500uV", 13, 4, 1),
    vr!(1e-3, "1mV", 13, 4, 1),
    vr!(2e-3, "2mV", 13, 4, 1),
    vr!(5e-3, "5mV", 10, 4, 1),
    vr!(10e-3, "10mV", 7, 4, 1),
    vr!(20e-3, "20mV", 5, 6, 1),
    vr!(50e-3, "50mV", 2, 2, 1),
    vr!(0.1, "100mV", 0, 1, 1),
    vr!(0.2, "200mV", 5, 0, 1),
    vr!(0.5, "500mV", 2, 4, 2),
    vr!(1.0, "1V", 0, 6, 2),
    vr!(2.0, "2V", 5, 7, 2),
    vr!(5.0, "5V", 2, 1, 2),
    vr!(10.0, "10V", 0, 0, 2),
];
pub const DEFAULT_RANGE: usize = 10;

pub fn vdivs() -> Vec<f64> {
    VRANGES.iter().map(|r| r.vdiv).collect()
}

pub fn seq125(lo: f64, hi: f64) -> Vec<f64> {
    let mut out = Vec::new();
    let mut dec = 1e-12_f64;
    while dec <= hi * 10.0 {
        for m in [1.0, 2.0, 5.0] {
            let v = g3(m * dec);
            if lo * 0.999 <= v && v <= hi * 1.001 {
                out.push(v);
            }
        }
        dec *= 10.0;
    }
    out
}

pub fn tdivs() -> Vec<f64> {
    seq125(5e-9, 50.0)
}

/// Nearest value from a step list (log distance), first minimum wins.
pub fn snap(value: f64, steps: &[f64]) -> f64 {
    let v = value.max(1e-15);
    let mut best = steps[0];
    let mut bd = (best / v).ln().abs();
    for &s in &steps[1..] {
        let d = (s / v).ln().abs();
        if d < bd {
            best = s;
            bd = d;
        }
    }
    best
}

pub fn vrange_index(vdiv_bnc: f64) -> usize {
    let vs = vdivs();
    let s = snap(vdiv_bnc, &vs);
    vs.iter().position(|&x| x == s).unwrap()
}

pub fn hex16(reg: u32, val: i64) -> String {
    format!("W {:02x} {:04x}", reg, val & 0xFFFF)
}

/// Returns (actual_sr, ops).
pub fn timebase_for_sr(sr: f64, pre: f64, post: f64) -> (f64, Vec<String>) {
    let sr = sr.max(SR_MIN).min(SR_MAX);
    let d = round_i(250e6 / sr).max(2);
    let sr_act = 250e6 / d as f64;
    let a = round_i(FCLK * pre / sr_act);
    let b = round_i(FCLK * post / sr_act);
    let ops = vec![
        hex16(0x02, d),
        hex16(0x03, d >> 16),
        hex16(0x0D, a),
        hex16(0x0E, a >> 16),
        hex16(0x0F, a >> 32),
        hex16(0x10, b),
        hex16(0x11, b >> 16),
        hex16(0x12, b >> 32),
    ];
    (sr_act, ops)
}

/// Pseudo-op between daemon ops: the reader sleeps this many ms (ADC reg 0x31 needs >=100 ms to settle).
pub const SLEEP_OP: &str = "@sleep ";

/// Frame-mode "1 channel 250 MS/s" is offered up to this tdiv: the fastest frame range, where the
/// 2-channel divider is already at its floor (125 MS/s per lane).
pub const CH1X2_TDIV_MAX: f64 = 2.0e-6;
pub const CH1X2_SR: f64 = 250e6;

/// ADC 1-channel mode + FPGA regs for 250 MS/s on CH1 (modes.md 1a/1b). The two ring lanes then carry
/// CH1 from two ADC cores. The 1ch timebase (`ch1x2_timebase`) goes in the regular timebase group.
pub fn ch1x2_enter() -> Vec<String> {
    let mut o: Vec<String> = vec!["A 31 0001".into(), format!("{}150", SLEEP_OP)];
    o.extend(["A 3a 0010", "A 3a 1010", "A 3b 0010", "A 3b 1010"].map(String::from));
    o.extend([hex16(0x00, 0x0006), hex16(0x01, 0x6C00)]);
    o.push(hex16(0x7D, 1));
    o
}

/// Timebase regs of the 1ch mode: W 02/03 = 0, 0D = 0x3F8 (u48), 10 = 0x3F0 (u48)
pub fn ch1x2_timebase() -> Vec<String> {
    vec![hex16(0x02, 0), hex16(0x03, 0), hex16(0x0D, 0x3F8), hex16(0x0E, 0), hex16(0x0F, 0),
        hex16(0x10, 0x3F0), hex16(0x11, 0), hex16(0x12, 0)]
}

/// Back to the 2-channel ADC mode and the normal W 00 / W 01 / W 7D (coldseq values). The normal
/// timebase (W 02, 0D, 10) comes from the regular timebase group right after.
pub fn ch1x2_revert() -> Vec<String> {
    let mut o: Vec<String> = vec!["A 31 0102".into(), format!("{}150", SLEEP_OP)];
    o.extend(["A 3a 0010", "A 3a 1010", "A 3b 0008", "A 3b 0808"].map(String::from));
    o.extend([hex16(0x00, 0x000E), hex16(0x01, 0x6D00), hex16(0x7D, 1)]);
    o
}

pub fn set_timebase(tdiv: f64) -> (f64, Vec<String>) {
    timebase_for_sr(SAMPLES_PER_DIV / tdiv, PRE_WIN, POST_WIN)
}

/// Stream (G) rate ceiling, S/s per channel with both channels read: 800k was gapless with
/// start-to-start polling (measured 28.10, 60 s, before the 29.10 G step fix; the rate then looked
/// 2x). The live values are stream::DUAL_SR = 1.25e6 (both channels) and SINGLE_SR = 2.5e6 (one).
pub const STREAM_SR_MAX: f64 = 800e3;
/// Stream timebase: as fast as the link allows at every tdiv (the browser keeps the raw
/// samples ~40 s and per-4096 min/max/mean blocks ~45 min, so slow screens lose no peaks).
/// The register value targets sr/x_nominal; x_nominal is 1 since the G step fix (29.10: the daemon read
/// 1 ring unit per sample, so G looked like 2x the formula).
pub fn set_stream_timebase(x_nominal: f64, sr_max: f64) -> (f64, Vec<String>) {
    timebase_for_sr(sr_max / x_nominal, PRE_WIN, POST_WIN)
}

pub fn chan_byte(range_id: usize, coupling: &str, bwlimit: bool) -> u32 {
    let r = &VRANGES[range_id];
    let mut b = (r.att2 & 0x07) | 0x10 | (r.extra << 6);
    if coupling == "DC" {
        b |= 0x20;
    }
    if bwlimit {
        b |= 0x08;
    }
    b & 0xFF
}

/// Is it a byte `chan_byte` can give?
pub fn is_chan_byte(b: u32) -> bool {
    (0..VRANGES.len()).any(|r| ["DC", "AC"].iter().any(|c| [false, true].iter().any(|bw| chan_byte(r, c, *bw) == b)))
}

/// chans = [(range_id, coupling, bwlimit); 2]
pub fn set_vdiv(chans: &[(usize, String, bool)]) -> Vec<String> {
    let mut word = chan_byte(chans[0].0, &chans[0].1, chans[0].2);
    word |= chan_byte(chans[1].0, &chans[1].1, chans[1].2) << 8;
    let mut ops = vec![format!("S {:08x}", word)];
    if ADC_GAIN_ENABLED {
        let g1 = VRANGES[chans[0].0].adc_gain;
        let g2 = VRANGES[chans[1].0].adc_gain;
        ops.push("A 33 0001".into());
        ops.push(format!("A 2b {:04x}", (g1 & 0xF) | ((g2 & 0xF) << 4)));
    }
    ops
}

// ---------------------------------------------------------------- offset
pub const CPD: f64 = 25.0;
pub const ZERO_RAW: i64 = 128;
pub const BIAS_MAX: f64 = 120.0;
pub const DAC_REG: [u32; 2] = [0x72, 0x73];
pub const GAIN_REGS: [[u32; 4]; 2] = [[0x40, 0x41, 0x44, 0x46], [0x42, 0x43, 0x48, 0x4A]];
/// The factory gain correction (cali amp, ~x1.1-1.17) in software instead of the FPGA multiplier:
/// the FPGA one rounds 8-bit codes after the multiply and leaves every ~5th-9th code missing.
/// The FPGA runs at x1 and the channel's cpd carries amp/1024 (see soft_cpd).
pub const SOFT_GAIN: bool = true;

/// cpd of the raw (x1) ADC codes: the calibrated cpd is for amp-corrected codes
pub fn soft_cpd(ch: usize, range_id: usize, cpd: f64, cali: Option<&Cali>) -> f64 {
    let default = Cali::default();
    cpd * 1024.0 / cali.unwrap_or(&default).amp(ch, range_id, 1) as f64
}

pub fn bias_limit(range_id: usize) -> i64 {
    let vb = VRANGES[range_id].vdiv * 1e6;
    let lim = if vb <= 128000.0 {
        23e6 / vb
    } else if vb <= 1.28e6 {
        230e6 / vb
    } else {
        1.15e9 / vb
    };
    lim.min(BIAS_MAX) as i64
}

pub fn offset_to_bias(range_id: usize, offset_v: f64) -> i64 {
    let bias = round_i(offset_v / VRANGES[range_id].vdiv * CPD);
    let lim = bias_limit(range_id);
    bias.max(-lim).min(lim)
}

pub fn offset_ops(ch: usize, range_id: usize, bias: i64, coupling: &str, cali: Option<&Cali>) -> Vec<String> {
    let default = Cali::default();
    let cal = cali.unwrap_or(&default);
    let lim = bias_limit(range_id);
    let bias = bias.max(-lim).min(lim);
    let mut ops = vec![hex16(DAC_REG[ch], cal.dac_code(ch, range_id, bias, 1) as i64)];
    // WRITE_GAIN_CORR is true
    let zr = bias + ZERO_RAW;
    let (g, off) = if coupling == "GND" {
        (0i64, zr * 1024)
    } else {
        let g = if SOFT_GAIN { 1024 } else { cal.amp(ch, range_id, 1) as i64 };
        (g, zr * (1024 - g))
    };
    let off = off & 0x1FFFFFF;
    let [rg1, rg2, ra, rb] = GAIN_REGS[ch];
    ops.push(hex16(rg1, g));
    ops.push(hex16(rg2, g));
    ops.push(hex16(ra, off));
    ops.push(hex16(ra + 1, off >> 16));
    ops.push(hex16(rb, off));
    ops.push(hex16(rb + 1, off >> 16));
    ops
}

pub fn set_offset(ch: usize, offset_codes: f64, range_id: Option<usize>, coupling: &str, cali: Option<&Cali>) -> Vec<String> {
    let rid = range_id.unwrap_or(DEFAULT_RANGE);
    offset_ops(ch, rid, round_i(offset_codes), coupling, cali)
}

/// Acq mode -> W 01. The FPGA peak detector is the low byte 0x55 on top of the coldseq value 0x6D00 (checked
/// on the device 29.10: noise sigma 0.4 -> 1.06 codes, even/odd samples split into min/max pairs; reg 0x01
/// reads back 0000, so it is always written whole). 1ch 250 MS/s owns W 01 (6C00, no decimation): nothing here.
pub fn set_acq_mode(mode: &str, ch1x2: bool) -> Vec<String> {
    if ch1x2 {
        return Vec::new();
    }
    vec![hex16(0x01, if mode == "peak" { 0x6D55 } else { 0x6D00 })]
}

/// hwmap.set_trigger hook (fallback when trigger.py fails): no registers known.
pub fn set_trigger() -> Vec<String> {
    Vec::new()
}

#[cfg(test)]
mod acq_tests {
    use super::*;
    #[test]
    fn peak_sets_the_low_byte_and_keeps_the_coldseq_value() {
        assert_eq!(set_acq_mode("peak", false), ["W 01 6d55"]);
        assert_eq!(set_acq_mode("normal", false), ["W 01 6d00"]);
        assert_eq!(set_acq_mode("avg", false), ["W 01 6d00"]);
        assert!(set_acq_mode("peak", true).is_empty());
    }
}

#[cfg(test)]
mod ch1x2_tests {
    use super::*;

    #[test]
    fn sequences() {
        let e = ch1x2_enter();
        assert_eq!(e[..2], ["A 31 0001", "@sleep 150"]);
        assert_eq!(e[2..6], ["A 3a 0010", "A 3a 1010", "A 3b 0010", "A 3b 1010"]);
        assert_eq!(e[6..], ["W 00 0006", "W 01 6c00", "W 7d 0001"]);
        let r = ch1x2_revert();
        assert_eq!(r[..2], ["A 31 0102", "@sleep 150"]);
        assert_eq!(r[2..6], ["A 3a 0010", "A 3a 1010", "A 3b 0008", "A 3b 0808"]);
        assert_eq!(r[6..], ["W 00 000e", "W 01 6d00", "W 7d 0001"]);
        // 1ch timebase = half the 2ch window regs, divider 0
        let (_, tb) = timebase_for_sr(SR_MAX, PRE_WIN, POST_WIN);
        assert_eq!(tb[2], "W 0d 07f0");
        assert_eq!(ch1x2_timebase()[2], "W 0d 03f8");
    }
}

/// Same table is in rust/tmcd/src/ui/auto.rs (tests::volts_match_the_server): one input, the same volts on the
/// scope screen and in the server. (ch, 1-based range, cali amp, code, volts/div, expected volts at zero 128)
#[cfg(test)]
mod volts_table_tests {
    use super::*;
    use crate::cali_dat;

    const TABLE: [(usize, usize, u32, f64, f64, f64); 5] = [
        (0, 11, 1160, 150.0, 1.0, 0.996875),
        (1, 12, 1200, 100.0, 2.0, -2.625),
        (0, 13, 0, 200.0, 5.0, 14.4),
        (1, 10, 1024, 40.0, 0.5, -1.76),
        (0, 9, 1085, 255.0, 0.2, 1.0765234375),
    ];

    fn blob() -> Vec<u8> {
        let mut d = vec![0u8; cali_dat::FILE_SIZE];
        d[0..4].copy_from_slice(&cali_dat::MAGIC_HEAD.to_le_bytes());
        d[4..8].copy_from_slice(&cali_dat::VERSION.to_le_bytes());
        d[0x13E8..0x13EC].copy_from_slice(&cali_dat::MAGIC_TAIL.to_le_bytes());
        d[0x1418..0x141C].copy_from_slice(&(cali_dat::FLAG_AMP | cali_dat::FLAG_BIAS).to_le_bytes());
        // mode 1 is the one the server uses
        let base = cali_dat::BLOB_OFF + cali_dat::MODE_SIZE;
        for &(ch, ri, amp, ..) in TABLE.iter() {
            let o = base + 0x5C0 + 4 * (ch * cali_dat::NVB + ri - 1);
            d[o..o + 4].copy_from_slice(&amp.to_le_bytes());
        }
        d
    }

    #[test]
    fn volts_match_the_device_screen() {
        let cali = cali_dat::parse(&blob()).unwrap();
        for &(ch, ri, _amp, code, vdiv, want) in TABLE.iter() {
            let cpd = soft_cpd(ch, ri - 1, CPD, Some(&cali));
            let v = (code - ZERO_RAW as f64) / cpd * vdiv;
            assert!((v - want).abs() < 1e-9, "ch{} range{} code{}: {} != {}", ch, ri, code, v, want);
        }
    }
}
