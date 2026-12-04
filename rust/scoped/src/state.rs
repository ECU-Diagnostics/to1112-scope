//! Scope state, calibration store and the hardware config builder (port of scoped.py sections
//! "calibration", "state", "hw config").

use crate::cali_dat::Cali;
use crate::fmt::{g6, py_round, round_i};
use crate::hwmap;
use crate::trigger;
use serde_json::{json, Map, Value};
use std::path::PathBuf;

pub const STREAM_TDIV: f64 = 5e-3;
pub const NCH: usize = 2;

pub fn py_repr_str(s: &str) -> String {
    if s.contains('\'') && !s.contains('"') {
        format!("\"{}\"", s)
    } else {
        format!("'{}'", s.replace('\\', "\\\\").replace('\'', "\\'"))
    }
}

// ------------------------------------------------------------------ calibration
pub struct Calib {
    pub path: Option<PathBuf>,
    pub persist: bool,
    pub data: Value,
}

impl Calib {
    pub fn new(path: Option<PathBuf>, defaults: [(i64, i64); 2], persist: bool) -> Calib {
        let ch: Vec<Value> = defaults.iter().map(|&(z, c)| json!({"default": {"zero": z, "cpd": c}})).collect();
        let mut c = Calib { path: path.clone(), persist, data: json!({ "ch": ch }) };
        if persist {
            if let Some(p) = &path {
                match std::fs::read_to_string(p) {
                    Ok(txt) => match serde_json::from_str::<Value>(&txt) {
                        Ok(d) => {
                            if d.get("ch").and_then(|x| x.as_array()).map_or(false, |a| a.len() >= NCH) {
                                c.data = d;
                            }
                            crate::info!("calibration loaded from {}", p.display());
                        }
                        Err(e) => crate::error_!("bad calibration file {}: {} (using defaults)", p.display(), e),
                    },
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                        crate::warn_!("no {}, using defaults", p.display())
                    }
                    Err(e) => crate::error_!("bad calibration file {}: {} (using defaults)", p.display(), e),
                }
            }
        }
        c
    }

    pub fn get(&self, ch: usize, rname: &str) -> (f64, f64) {
        let d = &self.data["ch"][ch];
        fn truthy(v: Option<&Value>) -> Option<&Value> { v.filter(|x| x.as_object().map_or(false, |o| !o.is_empty())) }
        let e = truthy(d.get(rname)).or_else(|| truthy(d.get("default")));
        match e {
            Some(e) => (
                e.get("zero").and_then(|x| x.as_f64()).unwrap_or(128.0),
                e.get("cpd").and_then(|x| x.as_f64()).unwrap_or(25.0),
            ),
            None => (128.0, 25.0),
        }
    }

    /// residual zero error (codes) measured with the offset DAC at 0; added to ZERO_RAW when
    /// the DAC is driven (0 if the file has none).  Optional key "zero_res" of a range entry.
    pub fn res(&self, ch: usize, rname: &str) -> f64 {
        let d = &self.data["ch"][ch];
        d.get(rname).and_then(|e| e.get("zero_res")).or_else(|| d.get("default").and_then(|e| e.get("zero_res")))
            .and_then(|x| x.as_f64()).unwrap_or(0.0)
    }

    pub fn set(&mut self, ch: usize, rname: &str, zero: Option<f64>, cpd: Option<f64>) {
        self.set_full(ch, rname, zero, cpd, None, None);
    }

    /// like `set`, plus the optional extras `zero_res` and `src` ("meas"|"interp"); keys the
    /// entry already has (and this call does not change) are kept.
    pub fn set_full(&mut self, ch: usize, rname: &str, zero: Option<f64>, cpd: Option<f64>, zero_res: Option<f64>,
                    src: Option<&str>) {
        let (z0, c0) = self.get(ch, rname);
        let z = py_round(zero.unwrap_or(z0), 2);
        let c = py_round(cpd.unwrap_or(c0), 3);
        let mut e = match self.data["ch"][ch].get(rname) {
            Some(Value::Object(o)) => o.clone(),
            _ => serde_json::Map::new(),
        };
        e.insert("zero".into(), json!(z));
        e.insert("cpd".into(), json!(c));
        if let Some(r) = zero_res {
            e.insert("zero_res".into(), json!(py_round(r, 2)));
        }
        if let Some(s) = src {
            e.insert("src".into(), json!(s));
        }
        self.data["ch"][ch][rname] = Value::Object(e);
        self.save();
    }

    /// merge `meta` (date, refs, ...) into data["meta"]; `cores[k]` (per-ADC-core offsets of
    /// channel k, stored, not applied yet) into data.ch[k]["cores"]
    pub fn set_meta(&mut self, meta: Option<&Value>, cores: Option<&Value>) {
        if let Some(Value::Object(m)) = meta {
            if !self.data["meta"].is_object() {
                self.data["meta"] = json!({});
            }
            for (k, v) in m {
                self.data["meta"][k.as_str()] = v.clone();
            }
        }
        if let Some(Value::Array(a)) = cores {
            for (k, v) in a.iter().enumerate().take(NCH) {
                if v.is_object() {
                    self.data["ch"][k]["cores"] = v.clone();
                }
            }
        }
        self.save();
    }

    /// date string of the last calibration run (file key meta.date), if any
    pub fn date(&self) -> Option<String> {
        self.data["meta"]["date"].as_str().map(|s| s.to_string())
    }

    pub fn save(&self) {
        if !self.persist {
            return;
        }
        let Some(p) = &self.path else { return };
        let mut tmp = p.clone().into_os_string();
        tmp.push(".tmp");
        let tmp = PathBuf::from(tmp);
        let mut txt = serde_json::to_string_pretty(&self.data).unwrap_or_default();
        txt.push('\n');
        if std::fs::write(&tmp, txt).and_then(|_| std::fs::rename(&tmp, p)).is_ok() {
            crate::info!("calibration saved to {}", p.display());
        }
    }
}

// ------------------------------------------------------------------ state
#[derive(Clone, Debug)]
pub struct Chan {
    pub vdiv: f64,
    pub coupling: String,
    pub bwlimit: bool,
    pub on: bool,
    pub offset: f64,
    pub probe: i64,
}

#[derive(Clone, Debug)]
pub struct Trig {
    pub mode: String,
    pub source: usize,
    pub slope: String,
    pub level: f64,
    pub pos: f64,
    /// hold-off after a trigger, seconds; None = hardware default (20 ns)
    pub holdoff: Option<f64>,
    /// pulse-width trigger: width, seconds; None = edge. Polarity comes from slope (rise = high pulse)
    pub pulse_w: Option<f64>,
    pub pulse_cond: String,
}

/// Trigger level limits (volts at the input): the ADC window is +-4 divisions around the screen centre,
/// shifted by the channel offset (screen position = (v + offset) / vdiv). A level outside it never fires.
pub const TRIG_WIN_DIV: f64 = 4.0;

#[derive(Clone, Debug)]
pub struct State {
    pub tdiv: f64,
    pub ch: [Chan; 2],
    pub trig: Trig,
    pub acq_mode: String,
    pub avg_n: usize,
    /// frame mode "1 channel 250 MS/s" requested (OFF by default); see `ch1x2_active`
    pub ch1x2: bool,
    pub ch1x2_lane1_first: bool,
    /// codes added to lane 1; None = auto
    pub ch1x2_off: Option<i32>,
    pub run: bool,
}

impl State {
    /// The 250 MS/s 1-channel mode is on only where the hardware allows it: CH2 off, trigger on CH1,
    /// frame mode (not stream/roll) and the fastest tdiv range.
    pub fn ch1x2_active(&self) -> bool {
        self.ch1x2 && !self.ch[1].on && self.trig.source == 0 && self.tdiv <= hwmap::CH1X2_TDIV_MAX * 1.001
            && !matches!(self.acq_mode.as_str(), "stream" | "roll")
    }

    /// Pull the trigger level back into the ADC window of the source channel (after vdiv / offset / probe /
    /// source / level changes), so the instrument never silently stops triggering.
    pub fn clamp_trig_level(&mut self) {
        let c = &self.ch[self.trig.source.min(1)];
        let (lo, hi) = (-TRIG_WIN_DIV * c.vdiv - c.offset, TRIG_WIN_DIV * c.vdiv - c.offset);
        self.trig.level = g6(self.trig.level.max(lo).min(hi));
    }

    pub fn new() -> State {
        let ch = || Chan { vdiv: 1.0, coupling: "DC".into(), bwlimit: false, on: true, offset: 0.0, probe: 1 };
        State {
            tdiv: 2e-4,
            ch: [ch(), ch()],
            trig: Trig { mode: "auto".into(), source: 0, slope: "rise".into(), level: 1.0, pos: 0.5, holdoff: None, pulse_w: None, pulse_cond: "gt".into() },
            acq_mode: "normal".into(),
            avg_n: 16,
            ch1x2: false,
            ch1x2_lane1_first: false,
            ch1x2_off: None,
            run: true,
        }
    }

    pub fn to_json(&self) -> Value {
        let ch: Vec<Value> = self
            .ch
            .iter()
            .map(|c| {
                json!({"vdiv": c.vdiv, "coupling": c.coupling, "bwlimit": c.bwlimit, "on": c.on,
                       "offset": c.offset, "probe": c.probe})
            })
            .collect();
        json!({"tdiv": self.tdiv, "ch": ch,
               "trig": {"mode": self.trig.mode, "source": self.trig.source, "slope": self.trig.slope,
                        "level": self.trig.level, "pos": self.trig.pos, "holdoff": self.trig.holdoff,
                        "pulse_w": self.trig.pulse_w, "pulse_cond": self.trig.pulse_cond},
               "acq": {"mode": self.acq_mode, "avg_n": self.avg_n, "ch1x2": self.ch1x2,
                       "ch1x2_order": if self.ch1x2_lane1_first { "10" } else { "01" },
                       "ch1x2_off": self.ch1x2_off, "ch1x2_active": self.ch1x2_active()}, "run": self.run})
    }
}

type R<T> = Result<T, String>;

pub fn num(v: &Value) -> R<f64> {
    match v {
        Value::Number(n) => match n.as_f64() {
            Some(f) if f.is_finite() => Ok(f),
            _ => Err("number expected".into()),
        },
        _ => Err("number expected".into()),
    }
}

fn boolean(v: &Value) -> R<bool> {
    v.as_bool().ok_or_else(|| "bool expected".to_string())
}

fn choice(v: &Value, opts: &[&str]) -> R<String> {
    if let Some(s) = v.as_str() {
        if opts.contains(&s) {
            return Ok(s.to_string());
        }
    }
    let l: Vec<String> = opts.iter().map(|o| py_repr_str(o)).collect();
    Err(format!("expected one of [{}]", l.join(", ")))
}

pub fn py_repr_value(v: &Value) -> String {
    match v {
        Value::String(s) => py_repr_str(s),
        Value::Null => "None".into(),
        Value::Bool(b) => if *b { "True".into() } else { "False".into() },
        other => other.to_string(),
    }
}

pub fn apply_set(st: &mut State, path: &Value, value: &Value) -> R<()> {
    let ps = path.as_str();
    let p: Vec<&str> = ps.map(|s| s.split('.').collect()).unwrap_or_default();
    if ps == Some("tdiv") {
        let v = num(value)?;
        if v <= 0.0 {
            return Err("tdiv must be > 0".into());
        }
        st.tdiv = hwmap::snap(v, &hwmap::tdivs());
    } else if p.len() == 3 && p[0] == "ch" {
        if p[1] != "0" && p[1] != "1" {
            return Err("channel must be 0 or 1".into());
        }
        let c = &mut st.ch[if p[1] == "0" { 0 } else { 1 }];
        match p[2] {
            "vdiv" => {
                let v = num(value)?;
                if v <= 0.0 {
                    return Err("vdiv must be > 0".into());
                }
                c.vdiv = g6(hwmap::snap(v / c.probe as f64, &hwmap::vdivs()) * c.probe as f64);
                st.clamp_trig_level();
            }
            "probe" => {
                let v = num(value)?;
                // x100: ignition primary / injector flyback (hundreds of volts) through a x100 probe or divider
                if v != 1.0 && v != 10.0 && v != 100.0 {
                    return Err("probe must be 1, 10 or 100".into());
                }
                c.vdiv = g6(c.vdiv / c.probe as f64 * v);
                c.offset = g6(c.offset / c.probe as f64 * v);
                c.probe = v as i64;
                st.clamp_trig_level();
            }
            "coupling" => c.coupling = choice(value, &["DC", "AC", "GND"])?,
            "bwlimit" => c.bwlimit = boolean(value)?,
            "on" => c.on = boolean(value)?,
            "offset" => {
                let lim = hwmap::YDIV * c.vdiv;
                c.offset = g6(num(value)?.max(-lim).min(lim));
                st.clamp_trig_level();
            }
            _ => return Err("unknown path".into()),
        }
    } else if p.len() == 2 && p[0] == "trig" {
        match p[1] {
            "mode" => st.trig.mode = choice(value, &["auto", "normal", "single"])?,
            "source" => {
                let ok = match value {
                    Value::Number(n) => matches!(n.as_f64(), Some(f) if f == 0.0 || f == 1.0),
                    _ => false,
                };
                if !ok {
                    return Err("source must be 0 or 1".into());
                }
                st.trig.source = value.as_f64().unwrap() as usize;
                st.clamp_trig_level();
            }
            "slope" => st.trig.slope = choice(value, &["rise", "fall", "both"])?,
            "level" => {
                st.trig.level = num(value)?;
                st.clamp_trig_level();
            }
            "holdoff" => {
                st.trig.holdoff = match value {
                    Value::Null => None,
                    v => Some(g6(num(v)?.max(0.0).min(crate::trigger::HOLDOFF_MAX_S))),
                };
            }
            "pulse_w" => {
                st.trig.pulse_w = match value {
                    Value::Null => None,
                    v => Some(g6(num(v)?.max(crate::trigger::PULSE_W_MIN_S).min(crate::trigger::PULSE_W_MAX_S))),
                };
            }
            "pulse_cond" => st.trig.pulse_cond = choice(value, &["gt", "lt", "eq", "ne"])?,
            "pos" => st.trig.pos = num(value)?.max(0.0).min(1.0),
            _ => return Err("unknown path".into()),
        }
    } else if ps == Some("acq.mode") {
        st.acq_mode = choice(value, &["normal", "peak", "avg", "stream", "roll"])?;
    } else if ps == Some("acq.avg_n") {
        st.avg_n = (num(value)?.round() as i64).clamp(crate::acq::AVG_MIN as i64, crate::acq::AVG_MAX as i64) as usize;
    } else if ps == Some("acq.ch1x2") {
        st.ch1x2 = boolean(value)?;
    } else if ps == Some("acq.ch1x2_order") {
        st.ch1x2_lane1_first = choice(value, &["01", "10"])? == "10";
    } else if ps == Some("acq.ch1x2_off") {
        st.ch1x2_off = match value {
            Value::Null => None,
            Value::String(t) if t == "auto" => None,
            v => Some((num(v)?.round() as i64).clamp(-(crate::ch1x2::OFF_MAX as i64), crate::ch1x2::OFF_MAX as i64) as i32),
        };
    } else if ps == Some("run") {
        st.run = boolean(value)?;
    } else {
        return Err(format!("unknown path {}", py_repr_value(path)));
    }
    Ok(())
}

// ------------------------------------------------------------------ caps
#[derive(Clone, Copy, Debug)]
pub struct Caps {
    pub ch2_vdiv: bool,
    pub gnd: bool,
    pub offset: bool,
    pub trigger: bool,
    pub trig_pos: bool,
    pub peak: bool,
}

impl Caps {
    pub fn hw(offset: bool) -> Caps {
        Caps { ch2_vdiv: hwmap::CH2_595_SHIFT_KNOWN, gnd: false, offset, trigger: false, trig_pos: false, peak: true }
    }
    pub fn all() -> Caps {
        Caps { ch2_vdiv: true, gnd: true, offset: true, trigger: true, trig_pos: true, peak: true }
    }
    pub fn to_json(&self) -> Value {
        json!({"ch2_vdiv": self.ch2_vdiv, "gnd": self.gnd, "offset": self.offset,
               "trigger": self.trigger, "trig_pos": self.trig_pos, "peak": self.peak})
    }
}

// ------------------------------------------------------------------ cfg
#[derive(Clone, Debug)]
pub struct ChanMeta {
    pub zero: f64,
    pub cpd: f64,
    pub vdiv: f64,
    pub coupling: String,
    pub rid: usize,
    pub bwlimit: bool,
    pub sw_gnd: bool,
    pub range: &'static str,
}

#[derive(Clone, Debug, PartialEq)]
pub struct HdrCh {
    pub zero: f64,
    pub cpd: f64,
    pub vdiv: f64,
    pub on: bool,
}

impl HdrCh {
    pub fn to_json(&self) -> Value {
        json!({"zero": self.zero, "cpd": self.cpd, "vdiv": self.vdiv, "on": self.on})
    }
}

#[derive(Clone, Debug)]
pub struct Meta {
    pub sr: f64,
    pub tdiv: f64,
    pub stream: bool,
    pub trig_pos: f64,
    pub ch: [ChanMeta; 2],
    pub hdr_ch: [HdrCh; 2],
    pub acq: String,
    pub avg_n: usize,
    /// Some = 250 MS/s 1ch mode active: `sr` is then the 1ch rate, the CH1 trace is lane 0 (see ch1x2.rs)
    pub ch1x2: Option<crate::ch1x2::Ch1x2>,
    pub source: usize,
    pub slope: String,
    pub level: f64,
    pub level_code: f64,
    pub sig: String,
}

#[derive(Debug)]
pub struct Cfg {
    pub id: u64,
    pub groups: Vec<(&'static str, Vec<String>)>,
    pub meta: Meta,
    pub run: bool,
}

/// dict equality of group lists (order-insensitive)
pub fn groups_eq(a: &[(&'static str, Vec<String>)], b: &[(&'static str, Vec<String>)]) -> bool {
    a.len() == b.len() && a.iter().all(|(n, g)| b.iter().any(|(n2, g2)| n == n2 && g == g2))
}

/// Stream rate ceiling: channels the daemon reads are the shown ones plus the trigger source (see
/// `UsbReader::sync_chm`); with exactly one of them and the SINGLE option, the link carries 2x the samples.
pub fn stream_sr_max(st: &State) -> f64 {
    let nread = (0..NCH).filter(|&k| st.ch[k].on || k == st.trig.source).count();
    if nread == 1 && crate::stream::SINGLE.load(std::sync::atomic::Ordering::Relaxed) {
        crate::stream::single_sr()
    } else {
        crate::stream::dual_sr()
    }
}

pub fn build_cfg(cid: u64, st: &State, calib: &Calib, caps: &Caps, cali: Option<&Cali>) -> Cfg {
    let stream = st.acq_mode == "stream" || st.acq_mode == "roll" || st.tdiv >= STREAM_TDIV;
    let ch1x2 = if st.ch1x2_active() && !stream {
        Some(crate::ch1x2::Ch1x2 { lane1_first: st.ch1x2_lane1_first, off: st.ch1x2_off })
    } else {
        None
    };
    let (sr, tb_ops) = if ch1x2.is_some() {
        (hwmap::CH1X2_SR, hwmap::ch1x2_timebase())
    } else if stream {
        hwmap::set_stream_timebase(crate::stream::STREAM_NOMINAL_X, stream_sr_max(st))
    } else {
        hwmap::set_timebase(st.tdiv)
    };
    let mut chans: Vec<ChanMeta> = Vec::new();
    let mut hdr_ch: Vec<HdrCh> = Vec::new();
    let mut fe: Vec<(usize, String, bool)> = Vec::new();
    let mut groups: Vec<(&'static str, Vec<String>)> = vec![("timebase", tb_ops)];
    for n in 0..2 {
        let c = &st.ch[n];
        let mut rid = hwmap::vrange_index(c.vdiv / c.probe as f64);
        if n == 1 && !caps.ch2_vdiv {
            rid = hwmap::DEFAULT_RANGE;
        }
        let rname = hwmap::VRANGES[rid].name;
        let (zero, mut cpd) = calib.get(n, rname);
        if caps.offset && hwmap::SOFT_GAIN {
            cpd = hwmap::soft_cpd(n, rid, cpd, cali);
        }
        let vdiv = g6(hwmap::VRANGES[rid].vdiv * c.probe as f64);
        let mut off_codes = c.offset / vdiv * cpd;
        let lim = hwmap::bias_limit(rid) as f64;
        off_codes = off_codes.max(-lim).min(lim);
        let zero_eff;
        if caps.offset {
            let oc = round_i(off_codes);
            let name: &'static str = if n == 0 { "offset0" } else { "offset1" };
            groups.push((name, hwmap::set_offset(n, oc as f64, Some(rid), &c.coupling, cali)));
            zero_eff = hwmap::ZERO_RAW as f64 + oc as f64 + calib.res(n, rname);
        } else {
            zero_eff = zero;
        }
        let sw_gnd = c.coupling == "GND" && !caps.gnd;
        fe.push((rid, c.coupling.clone(), c.bwlimit));
        chans.push(ChanMeta {
            zero: zero_eff, cpd, vdiv, coupling: c.coupling.clone(), rid, bwlimit: c.bwlimit, sw_gnd, range: rname,
        });
        hdr_ch.push(HdrCh { zero: py_round(zero_eff, 2), cpd, vdiv, on: c.on });
    }
    groups.push(("frontend", hwmap::set_vdiv(&fe)));
    let mut t = st.trig.clone();
    let sc = &chans[t.source];
    let level_code = sc.zero + t.level / sc.vdiv * sc.cpd;
    let mut st2 = st.clone();
    if stream {
        let park = (255.0 - sc.zero) / sc.cpd * sc.vdiv;
        t = Trig { mode: "normal".into(), level: park, slope: "rise".into(), ..t };
        st2.trig = t.clone();
    }
    // position regs only where the device honours them (else hwmap PRE/POST_WIN stay); reg 0x2C bits are merged at apply time
    let pos_sr = if caps.trig_pos && !stream { Some(if ch1x2.is_some() { sr / 2.0 } else { sr }) } else { None };
    groups.push(("trigger", trigger_ops(&chans, &t, pos_sr)));
    // stream: the FPGA peak register only as an explicit experiment (stream::PEAK_REG); otherwise "Пик" in the stream is the
    // HW min/max trailer (stream::PEAK_MODE) on top of the full-rate samples
    let acq_mode = if stream && !(st.acq_mode == "peak" && crate::stream::PEAK_REG.load(std::sync::atomic::Ordering::Relaxed)) { "normal" } else { st.acq_mode.as_str() };
    groups.push(("acq", hwmap::set_acq_mode(acq_mode, ch1x2.is_some())));
    if ch1x2.is_some() {
        // ADC 1ch mode + W 00/01/7D, sent before the timebase regs; the reader reverts it whenever this group disappears
        groups.insert(0, ("ch1x2", hwmap::ch1x2_enter()));
    }
    let trig_pos = if caps.trig_pos { t.pos } else { 0.5 };
    let chans_a: [ChanMeta; 2] = [chans[0].clone(), chans[1].clone()];
    let sig = format!("{:?}", (sr, trig_pos, &chans_a, t.source, &t.slope, level_code, t.holdoff, t.pulse_w, &t.pulse_cond, &ch1x2));
    let meta = Meta {
        sr, tdiv: st.tdiv, stream, trig_pos, ch: chans_a, hdr_ch: [hdr_ch[0].clone(), hdr_ch[1].clone()],
        acq: st.acq_mode.clone(), avg_n: st.avg_n, ch1x2, source: t.source, slope: t.slope.clone(), level: t.level, level_code, sig,
    };
    Cfg { id: cid, groups, meta, run: st.run }
}

fn trigger_ops(chans: &[ChanMeta], t: &Trig, sr: Option<f64>) -> Vec<String> {
    let chcal: Vec<trigger::ChCal> = chans
        .iter()
        .map(|c| trigger::ChCal { zero: c.zero, cpd: c.cpd, vdiv: c.vdiv, range_id: Some(c.rid), probe: 1.0 })
        .collect();
    let ti = trigger::TrigIn {
        mode: t.mode.clone(), source: t.source as i64, slope: t.slope.clone(), level: t.level, pos: t.pos,
        holdoff: t.holdoff, pulse_w: t.pulse_w, pulse_cond: t.pulse_cond.clone(), sens: None, mirror: true,
    };
    match trigger::trigger_regs(&ti, &chcal, sr, 0) {
        Ok(ops) => trigger::ops_to_strings(&ops),
        Err(e) => {
            crate::error_!("trigger.py failed ({}): falling back to hwmap.set_trigger", e);
            hwmap::set_trigger()
        }
    }
}

pub fn obj() -> Map<String, Value> {
    Map::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pulse_paths_clamp_and_clear() {
        let mut st = State::new();
        apply_set(&mut st, &json!("trig.pulse_w"), &json!(1e-12)).unwrap();
        assert_eq!(st.trig.pulse_w, Some(crate::trigger::PULSE_W_MIN_S));
        apply_set(&mut st, &json!("trig.pulse_cond"), &json!("ne")).unwrap();
        assert_eq!(st.trig.pulse_cond, "ne");
        assert!(apply_set(&mut st, &json!("trig.pulse_cond"), &json!("wide")).is_err());
        apply_set(&mut st, &json!("trig.pulse_w"), &Value::Null).unwrap();
        assert_eq!(st.trig.pulse_w, None);
    }

    fn cfg_of(st: &State) -> Cfg {
        let calib = Calib::new(None, [(128, 25), (128, 25)], false);
        build_cfg(1, st, &calib, &Caps::hw(false), None)
    }

    fn fast() -> State {
        let mut st = State::new();
        st.tdiv = 1e-6;
        st.ch[1].on = false;
        st
    }

    fn tb_of(c: &Cfg) -> Vec<String> {
        c.groups.iter().find(|(n, _)| *n == "timebase").unwrap().1.clone()
    }

    fn acq_ops(c: &Cfg) -> Vec<String> {
        c.groups.iter().find(|(n, _)| *n == "acq").unwrap().1.clone()
    }

    #[test]
    fn peak_register_in_stream_only_as_explicit_experiment() {
        use std::sync::atomic::Ordering::Relaxed;
        let mut st = State::new();
        st.acq_mode = "peak".into();
        st.tdiv = 1e-3;
        assert_eq!(acq_ops(&cfg_of(&st)), ["W 01 6d55"]); // frame mode: FPGA peak detector
        st.tdiv = 0.05;
        crate::stream::PEAK_REG.store(false, Relaxed);
        let c = cfg_of(&st);
        assert!(c.meta.stream);
        assert_eq!(acq_ops(&c), ["W 01 6d00"]); // stream: normal register, HW min/max trailer instead
        crate::stream::PEAK_REG.store(true, Relaxed);
        assert_eq!(acq_ops(&cfg_of(&st)), ["W 01 6d55"]);
        crate::stream::PEAK_REG.store(false, Relaxed);
    }

    #[test]
    fn ch1x2_off_by_default() {
        let st = State::new();
        assert!(!st.ch1x2 && !st.ch1x2_active());
        let mut st = fast();
        assert!(!st.ch1x2_active()); // available but not requested
        assert!(cfg_of(&st).meta.ch1x2.is_none());
        assert!(!cfg_of(&st).groups.iter().any(|(n, _)| *n == "ch1x2"));
        st.ch1x2 = true;
        assert!(st.ch1x2_active());
    }

    #[test]
    fn ch1x2_validity() {
        let mut st = fast();
        st.ch1x2 = true;
        let c = cfg_of(&st);
        assert_eq!(c.meta.sr, 250e6);
        assert_eq!(c.groups[0].0, "ch1x2"); // ADC mode goes out before the timebase
        let tb = tb_of(&c);
        assert_eq!(tb[..2], ["W 02 0000".to_string(), "W 03 0000".to_string()]);
        assert_eq!(tb[2], "W 0d 03f8");
        assert_eq!(tb[5], "W 10 03f0");
        let mut s2 = st.clone();
        s2.ch[1].on = true; // CH2 on
        assert!(cfg_of(&s2).meta.ch1x2.is_none() && cfg_of(&s2).meta.sr == 125e6);
        let mut s3 = st.clone();
        s3.tdiv = 5e-6; // slower than the fastest range
        assert!(!s3.ch1x2_active());
        let mut s4 = st.clone();
        s4.acq_mode = "stream".into();
        assert!(!s4.ch1x2_active());
        let mut s5 = st.clone();
        s5.trig.source = 1;
        assert!(!s5.ch1x2_active());
        // the normal timebase is back once the mode is off
        let mut s6 = st.clone();
        s6.ch1x2 = false;
        assert_eq!(tb_of(&cfg_of(&s6))[0], "W 02 0002");
    }

    #[test]
    fn probe_x100_scales_vdiv() {
        let mut st = State::new();
        apply_set(&mut st, &json!("ch.0.vdiv"), &json!(2.0)).unwrap();
        apply_set(&mut st, &json!("ch.0.probe"), &json!(100)).unwrap();
        assert_eq!((st.ch[0].probe, st.ch[0].vdiv), (100, 200.0));
        apply_set(&mut st, &json!("ch.0.vdiv"), &json!(1000.0)).unwrap();
        assert_eq!(st.ch[0].vdiv, 1000.0);
        assert!(apply_set(&mut st, &json!("ch.0.probe"), &json!(50)).is_err());
    }

    #[test]
    fn trig_level_clamped_to_adc_window() {
        let mut st = State::new();
        apply_set(&mut st, &json!("ch.0.vdiv"), &json!(1.0)).unwrap();
        apply_set(&mut st, &json!("trig.level"), &json!(50.0)).unwrap();
        assert_eq!(st.trig.level, 4.0);
        apply_set(&mut st, &json!("trig.level"), &json!(-50.0)).unwrap();
        assert_eq!(st.trig.level, -4.0);
        // coarser V/div widens the window, finer V/div pulls the level back in
        apply_set(&mut st, &json!("trig.level"), &json!(4.0)).unwrap();
        apply_set(&mut st, &json!("ch.0.vdiv"), &json!(0.5)).unwrap();
        assert_eq!(st.trig.level, 2.0);
        // offset moves the window: screen centre shows -offset
        apply_set(&mut st, &json!("ch.0.offset"), &json!(1.0)).unwrap();
        assert_eq!(st.trig.level, 1.0); // hi = 4*0.5 - 1.0
        apply_set(&mut st, &json!("trig.level"), &json!(-50.0)).unwrap();
        assert_eq!(st.trig.level, -3.0); // lo = -2.0 - 1.0
        // probe x10 scales vdiv and offset together, level re-clamped
        apply_set(&mut st, &json!("ch.0.probe"), &json!(10)).unwrap();
        assert!(st.trig.level >= -4.0 * st.ch[0].vdiv - st.ch[0].offset);
        // switching the source to the channel with a smaller window
        let mut s2 = State::new();
        apply_set(&mut s2, &json!("ch.1.vdiv"), &json!(0.1)).unwrap();
        apply_set(&mut s2, &json!("trig.level"), &json!(3.0)).unwrap();
        apply_set(&mut s2, &json!("trig.source"), &json!(1)).unwrap();
        assert!((s2.trig.level - 0.4).abs() < 1e-9);
    }

    #[test]
    fn holdoff_and_both_slope() {
        let mut st = State::new();
        apply_set(&mut st, &json!("trig.holdoff"), &json!(0.0012)).unwrap();
        assert_eq!(st.trig.holdoff, Some(0.0012));
        let a = cfg_of(&st).meta.sig.clone();
        apply_set(&mut st, &json!("trig.holdoff"), &json!(0.002)).unwrap();
        assert_ne!(a, cfg_of(&st).meta.sig, "holdoff change must re-apply the config");
        apply_set(&mut st, &json!("trig.holdoff"), &json!(99.0)).unwrap();
        assert_eq!(st.trig.holdoff, Some(crate::trigger::HOLDOFF_MAX_S));
        apply_set(&mut st, &json!("trig.holdoff"), &Value::Null).unwrap();
        assert_eq!(st.trig.holdoff, None);
        assert!(apply_set(&mut st, &json!("trig.holdoff"), &json!("x")).is_err());
        apply_set(&mut st, &json!("trig.slope"), &json!("both")).unwrap();
        assert_eq!(st.to_json()["trig"]["slope"], "both");
        assert!(apply_set(&mut st, &json!("trig.slope"), &json!("up")).is_err());
    }

    #[test]
    fn ch1x2_paths() {
        let mut st = State::new();
        apply_set(&mut st, &json!("acq.ch1x2"), &json!(true)).unwrap();
        apply_set(&mut st, &json!("acq.ch1x2_order"), &json!("10")).unwrap();
        apply_set(&mut st, &json!("acq.ch1x2_off"), &json!(-1)).unwrap();
        assert!(st.ch1x2 && st.ch1x2_lane1_first && st.ch1x2_off == Some(-1));
        apply_set(&mut st, &json!("acq.ch1x2_off"), &json!(99)).unwrap();
        assert_eq!(st.ch1x2_off, Some(crate::ch1x2::OFF_MAX));
        apply_set(&mut st, &json!("acq.ch1x2_off"), &json!("auto")).unwrap();
        assert_eq!(st.ch1x2_off, None);
        assert!(apply_set(&mut st, &json!("acq.ch1x2_order"), &json!("x")).is_err());
        assert!(apply_set(&mut st, &json!("acq.ch1x2"), &json!(1)).is_err());
        let j = st.to_json();
        assert_eq!(j["acq"]["ch1x2_order"], "10");
        assert_eq!(j["acq"]["ch1x2_active"], false); // CH2 still on, tdiv slow
    }
}

#[cfg(test)]
mod calib_tests {
    use super::*;

    #[test]
    fn extras_are_backward_compatible_and_kept() {
        let mut c = Calib::new(None, [(174, 25), (82, 25)], false);
        assert_eq!(c.get(0, "1V"), (174.0, 25.0));
        assert_eq!(c.res(0, "1V"), 0.0);
        assert_eq!(c.date(), None);
        c.set_full(0, "1V", Some(171.4), None, Some(-0.6), Some("meas"));
        c.set(0, "1V", None, Some(24.37));              // old-style call keeps zero_res / src
        assert_eq!(c.get(0, "1V"), (171.4, 24.37));
        assert_eq!(c.res(0, "1V"), -0.6);
        assert_eq!(c.data["ch"][0]["1V"]["src"], "meas");
        assert_eq!(c.get(0, "2V"), (174.0, 25.0));       // default still used for other ranges
        c.set_meta(Some(&json!({"date": "2026-10-28T12:00:00"})), Some(&json!([{"k": 4, "off": [0.1, 0.0, -0.1, 0.0]}, null])));
        assert_eq!(c.date().as_deref(), Some("2026-10-28T12:00:00"));
        assert_eq!(c.data["ch"][0]["cores"]["k"], 4);
        assert!(c.data["ch"][1].get("cores").is_none());
    }
}
