//! UI settings and their persistence in the same Lua-table format as ui.lua
//! (`return {ch={[1]={...},...},...}` in /cache/ui_settings.lua, fallback /tmp; never /data, the FAT volume with the stock firmware).

use super::phys::{self, NVR};
use std::collections::{BTreeMap, HashMap};
use std::io::Write;

#[derive(Clone, Debug, PartialEq)]
pub struct Ch {
    pub on: bool,
    pub ri: i32,
    pub cpl: i32,
    pub bw: bool,
    pub probe: i32,
    pub off: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Mode {
    Auto,
    Normal,
    Single,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Trig {
    pub src: i32,
    pub fall: bool,
    pub mode: Mode,
    pub lvl: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Gen {
    pub on: bool,
    pub fi: i32,
    pub amp: f64,
    pub off: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Settings {
    pub ch: [Ch; 2],
    pub ti: i32,
    pub hoff: f64,
    pub run: bool,
    /// selected channel 1 or 2
    pub sel: usize,
    pub page: usize,
    pub trig: Trig,
    pub gen: Gen,
    pub dmm_fn: i32,
    pub zadj: [BTreeMap<i32, f64>; 2],
    /// last chosen «Авто» test (index into auto::CATALOG), -1 = none yet
    pub atest: i32,
    /// crank wheel for rpm: teeth including the missing ones, missing teeth
    pub teeth: i32,
    pub miss: i32,
    /// on-board network of the «Авто» tests: 12 or 24 V (web profile)
    pub volt: i32,
    /// lambda test: probe after the catalyst
    pub rear: bool,
}

pub fn round(v: f64) -> f64 {
    (v + 0.5).floor()
}
pub fn clampf(v: f64, lo: f64, hi: f64) -> f64 {
    if v < lo {
        lo
    } else if v > hi {
        hi
    } else {
        v
    }
}

impl Settings {
    pub fn defaults() -> Settings {
        let ch = |off| Ch { on: true, ri: phys::DEF_RI, cpl: 0, bw: false, probe: 1, off };
        Settings {
            ch: [ch(1.0), ch(-1.0)],
            ti: phys::DEF_TI,
            hoff: 0.0,
            run: true,
            sel: 1,
            page: 1,
            trig: Trig { src: 0, fall: false, mode: Mode::Auto, lvl: 0.0 },
            gen: Gen { on: false, fi: 13, amp: 1.0, off: 0.0 },
            dmm_fn: 0,
            zadj: [BTreeMap::new(), BTreeMap::new()],
            atest: -1,
            teeth: 60,
            miss: 2,
            volt: 12,
            rear: false,
        }
    }

    pub fn limitoff(&mut self, c: usize) {
        let ch = &mut self.ch[c];
        let mut lim = (phys::bias_limit(ch.ri) / phys::cpd_of(c, ch.ri) * 10.0).floor() / 10.0;
        if lim > 4.0 {
            lim = 4.0;
        }
        ch.off = clampf((ch.off * 50.0).round_half_up() / 50.0, -lim, lim);
    }

    pub fn norm(&mut self) {
        for c in 0..2 {
            {
                let ch = &mut self.ch[c];
                ch.ri = ch.ri.clamp(1, NVR);
                ch.cpl = ch.cpl.clamp(0, 2);
                ch.probe = if ch.probe == 10 { 10 } else { 1 };
            }
            self.limitoff(c);
        }
        self.ti = self.ti.clamp(1, phys::td().len() as i32);
        self.hoff = clampf(self.hoff, -5.0, 5.0);
        self.sel = if self.sel == 2 { 2 } else { 1 };
        self.page = self.page.clamp(1, 5);
        let t = &mut self.trig;
        t.src = if t.src == 1 { 1 } else { 0 };
        t.lvl = clampf(t.lvl, -4.0, 4.0);
        self.gen.fi = self.gen.fi.clamp(1, phys::gf().len() as i32);
        self.gen.amp = clampf(self.gen.amp, 0.05, 3.5);
        self.gen.off = clampf(self.gen.off, -3.0, 3.0);
        self.dmm_fn = self.dmm_fn.clamp(0, 11);
        if self.atest < 0 || self.atest as usize >= super::auto::CATALOG.len() {
            self.atest = -1;
        }
        self.teeth = self.teeth.clamp(2, 200);
        self.miss = self.miss.clamp(0, self.teeth - 1);
    }
}

trait RoundHalfUp {
    fn round_half_up(self) -> f64;
}
impl RoundHalfUp for f64 {
    fn round_half_up(self) -> f64 {
        (self + 0.5).floor()
    }
}

// ------------------------------------------------------------------ Lua table values
#[derive(Clone, Debug, PartialEq)]
pub enum Val {
    Num(f64),
    Bool(bool),
    Str(String),
    Nil,
    Table(HashMap<Key, Val>),
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Key {
    S(String),
    N(i64),
}

struct P<'a> {
    b: &'a [u8],
    i: usize,
}

impl<'a> P<'a> {
    fn ws(&mut self) {
        loop {
            while self.i < self.b.len() && (self.b[self.i] as char).is_ascii_whitespace() {
                self.i += 1;
            }
            if self.b.get(self.i..).map_or(false, |r| r.starts_with(b"--")) {
                while self.i < self.b.len() && self.b[self.i] != b'\n' {
                    self.i += 1;
                }
            } else {
                break;
            }
        }
    }
    fn eat(&mut self, c: u8) -> bool {
        self.ws();
        if self.i < self.b.len() && self.b[self.i] == c {
            self.i += 1;
            true
        } else {
            false
        }
    }
    fn word(&mut self) -> String {
        self.ws();
        let s = self.i;
        while self.i < self.b.len() && (self.b[self.i].is_ascii_alphanumeric() || self.b[self.i] == b'_') {
            self.i += 1;
        }
        String::from_utf8_lossy(&self.b[s..self.i]).into_owned()
    }
    fn number(&mut self) -> Option<f64> {
        self.ws();
        let s = self.i;
        while self.i < self.b.len() && (self.b[self.i].is_ascii_alphanumeric() || b"+-.".contains(&self.b[self.i])) {
            self.i += 1;
        }
        let t = std::str::from_utf8(&self.b[s..self.i]).ok()?;
        if let Some(h) = t.strip_prefix("0x") {
            return i64::from_str_radix(h, 16).ok().map(|v| v as f64);
        }
        // "nan"/"inf" are alphanumeric and would parse: settings must be finite
        t.parse::<f64>().ok().filter(|v| v.is_finite())
    }
    fn string(&mut self) -> Option<String> {
        let q = *self.b.get(self.i)?;
        self.i += 1;
        let mut o = Vec::new();
        while self.i < self.b.len() && self.b[self.i] != q {
            let c = self.b[self.i];
            self.i += 1;
            if c == b'\\' {
                let e = *self.b.get(self.i)?;
                self.i += 1;
                match e {
                    b'n' => o.push(b'\n'),
                    b't' => o.push(b'\t'),
                    b'0'..=b'9' => {
                        let mut v = (e - b'0') as u32;
                        for _ in 0..2 {
                            if let Some(d) = self.b.get(self.i).filter(|d| d.is_ascii_digit()) {
                                v = v * 10 + (d - b'0') as u32;
                                self.i += 1;
                            }
                        }
                        o.push(v as u8);
                    }
                    other => o.push(other),
                }
            } else {
                o.push(c);
            }
        }
        if self.i >= self.b.len() {
            return None; // unterminated (truncated file)
        }
        self.i += 1;
        Some(String::from_utf8_lossy(&o).into_owned())
    }
    fn value(&mut self, depth: u32) -> Option<Val> {
        if depth > 8 {
            return None;
        }
        self.ws();
        let c = *self.b.get(self.i)?;
        match c {
            b'{' => {
                self.i += 1;
                let mut t = HashMap::new();
                let mut pos = 1i64;
                loop {
                    if self.eat(b'}') {
                        break;
                    }
                    self.ws();
                    let c = *self.b.get(self.i)?;
                    if c == b'[' {
                        self.i += 1;
                        let k = if self.b.get(self.i).map_or(false, |&q| q == b'"' || q == b'\'') {
                            Key::S(self.string()?)
                        } else {
                            Key::N(self.number()? as i64)
                        };
                        if !self.eat(b']') || !self.eat(b'=') {
                            return None;
                        }
                        let v = self.value(depth + 1)?;
                        t.insert(k, v);
                    } else if c.is_ascii_alphabetic() || c == b'_' {
                        let save = self.i;
                        let w = self.word();
                        if self.eat(b'=') {
                            let v = self.value(depth + 1)?;
                            t.insert(Key::S(w), v);
                        } else {
                            self.i = save;
                            let v = self.value(depth + 1)?;
                            t.insert(Key::N(pos), v);
                            pos += 1;
                        }
                    } else {
                        let v = self.value(depth + 1)?;
                        t.insert(Key::N(pos), v);
                        pos += 1;
                    }
                    if !self.eat(b',') && !self.eat(b';') {
                        if !self.eat(b'}') {
                            return None;
                        }
                        break;
                    }
                }
                Some(Val::Table(t))
            }
            b'"' | b'\'' => Some(Val::Str(self.string()?)),
            _ if c.is_ascii_alphabetic() => match self.word().as_str() {
                "true" => Some(Val::Bool(true)),
                "false" => Some(Val::Bool(false)),
                "nil" => Some(Val::Nil),
                _ => None,
            },
            _ => Some(Val::Num(self.number()?)),
        }
    }
}

/// parse `return { ... }`
pub fn parse_lua(src: &str) -> Option<Val> {
    let mut p = P { b: src.as_bytes(), i: 0 };
    if p.word() != "return" {
        return None;
    }
    p.value(0)
}

fn tget<'a>(v: &'a Val, k: &str) -> Option<&'a Val> {
    match v {
        Val::Table(t) => t.get(&Key::S(k.to_string())),
        _ => None,
    }
}
fn nget(v: &Val, k: i64) -> Option<&Val> {
    match v {
        Val::Table(t) => t.get(&Key::N(k)),
        _ => None,
    }
}
fn num(v: Option<&Val>, d: f64) -> f64 {
    match v {
        Some(Val::Num(n)) => *n,
        _ => d,
    }
}
fn boolean(v: Option<&Val>, d: bool) -> bool {
    match v {
        Some(Val::Bool(b)) => *b,
        _ => d,
    }
}
fn string<'a>(v: Option<&'a Val>) -> Option<&'a str> {
    match v {
        Some(Val::Str(s)) => Some(s),
        _ => None,
    }
}

/// merge a parsed table over the defaults (type-checked per field, as ui.lua merge())
pub fn from_val(t: &Val) -> Settings {
    let mut s = Settings::defaults();
    for c in 0..2 {
        if let Some(cv) = nget(tget(t, "ch").unwrap_or(&Val::Nil), c as i64 + 1) {
            let d = s.ch[c].clone();
            s.ch[c] = Ch {
                on: boolean(tget(cv, "on"), d.on),
                ri: num(tget(cv, "ri"), d.ri as f64) as i32,
                cpl: num(tget(cv, "cpl"), d.cpl as f64) as i32,
                bw: boolean(tget(cv, "bw"), d.bw),
                probe: num(tget(cv, "probe"), d.probe as f64) as i32,
                off: num(tget(cv, "off"), d.off),
            };
        }
    }
    s.ti = num(tget(t, "ti"), s.ti as f64) as i32;
    s.hoff = num(tget(t, "hoff"), s.hoff);
    s.sel = num(tget(t, "sel"), s.sel as f64) as usize;
    s.page = num(tget(t, "page"), s.page as f64).max(0.0) as usize;
    s.atest = num(tget(t, "atest"), -1.0) as i32;
    s.teeth = num(tget(t, "teeth"), 60.0) as i32;
    s.miss = num(tget(t, "miss"), 2.0) as i32;
    s.volt = if num(tget(t, "volt"), 12.0) as i32 == 24 { 24 } else { 12 };
    s.rear = num(tget(t, "rear"), 0.0) != 0.0;
    if let Some(tr) = tget(t, "trig") {
        s.trig.src = num(tget(tr, "src"), 0.0) as i32;
        s.trig.fall = string(tget(tr, "slope")) == Some("fall");
        s.trig.mode = match string(tget(tr, "mode")) {
            Some("normal") => Mode::Normal,
            Some("single") => Mode::Single,
            _ => Mode::Auto,
        };
        s.trig.lvl = num(tget(tr, "lvl"), 0.0);
    }
    if let Some(g) = tget(t, "gen") {
        s.gen.fi = num(tget(g, "fi"), s.gen.fi as f64) as i32;
        s.gen.amp = num(tget(g, "amp"), s.gen.amp);
        s.gen.off = num(tget(g, "off"), s.gen.off);
    }
    if let Some(d) = tget(t, "dmm") {
        s.dmm_fn = num(tget(d, "fn"), 0.0) as i32;
    }
    if let Some(z) = tget(t, "zadj") {
        for c in 0..2 {
            if let Some(Val::Table(m)) = nget(z, c as i64 + 1) {
                for (k, v) in m {
                    if let (Key::N(k), Val::Num(v)) = (k, v) {
                        s.zadj[c].insert(*k as i32, *v);
                    }
                }
            }
        }
    }
    s.run = true;
    s.gen.on = false;
    s.norm();
    s
}

/// C printf("%.10g")
pub fn fmt_g10(v: f64) -> String {
    if !v.is_finite() {
        return "0".into();
    }
    if v == 0.0 {
        return "0".into();
    }
    let e = format!("{:.9e}", v); // d.ddddddddde[-]x
    let (mant, exp) = e.split_once('e').unwrap();
    let x: i32 = exp.parse().unwrap();
    if x < -4 || x >= 10 {
        let mant = trim_zeros(mant);
        format!("{}e{}{:02}", mant, if x < 0 { '-' } else { '+' }, x.abs())
    } else {
        let prec = (9 - x).max(0) as usize;
        trim_zeros(&format!("{:.*}", prec, v))
    }
}
fn trim_zeros(s: &str) -> String {
    if s.contains('.') {
        s.trim_end_matches('0').trim_end_matches('.').to_string()
    } else {
        s.to_string()
    }
}

pub fn serialize(s: &Settings) -> String {
    let ch = |c: &Ch| {
        format!(
            "{{on={},ri={},cpl={},bw={},probe={},off={}}}",
            c.on,
            c.ri,
            c.cpl,
            c.bw,
            c.probe,
            fmt_g10(c.off)
        )
    };
    let z = |m: &BTreeMap<i32, f64>| {
        let v: Vec<String> = m.iter().map(|(k, v)| format!("[{}]={}", k, fmt_g10(*v))).collect();
        format!("{{{}}}", v.join(","))
    };
    let mode = match s.trig.mode {
        Mode::Auto => "auto",
        Mode::Normal => "normal",
        Mode::Single => "single",
    };
    format!(
        "return {{ch={{[1]={},[2]={}}},ti={},hoff={},run={},sel={},page={},trig={{src={},slope=\"{}\",mode=\"{}\",lvl={}}},gen={{on={},fi={},amp={},off={}}},dmm={{fn={}}},zadj={{[1]={},[2]={}}},atest={},teeth={},miss={},volt={},rear={}}}\n",
        ch(&s.ch[0]),
        ch(&s.ch[1]),
        s.ti,
        fmt_g10(s.hoff),
        s.run,
        s.sel,
        s.page,
        s.trig.src,
        if s.trig.fall { "fall" } else { "rise" },
        mode,
        fmt_g10(s.trig.lvl),
        s.gen.on,
        s.gen.fi,
        fmt_g10(s.gen.amp),
        fmt_g10(s.gen.off),
        s.dmm_fn,
        z(&s.zadj[0]),
        z(&s.zadj[1]),
        s.atest,
        s.teeth,
        s.miss,
        s.volt,
        s.rear as i32,
    )
}

fn log(msg: &str) {
    let _ = writeln!(std::io::stderr(), "TMCD3_UI_STORE {}", msg);
}

/// first path that loads wins (like load_settings); an unreadable/garbled file is logged and skipped
pub fn load(paths: &[String]) -> Settings {
    for p in paths {
        if let Ok(txt) = std::fs::read_to_string(p) {
            // the parser is bounds-checked; catch_unwind is a last line of defence so a bad file can never kill the UI
            let r = std::panic::catch_unwind(|| parse_lua(&txt));
            match r {
                Ok(Some(v @ Val::Table(_))) => return from_val(&v),
                _ => log(&format!("{}: unparsable, ignored", p)),
            }
        }
    }
    let mut s = Settings::defaults();
    s.norm();
    s
}

/// tmp file in the same dir + fsync + rename (+ fsync of the dir): a power cut leaves the old or the new file, never half
fn write_atomic(p: &str, data: &str) -> std::io::Result<()> {
    let path = std::path::Path::new(p);
    let tmp = format!("{}.tmp", p);
    let r = (|| {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(data.as_bytes())?;
        f.sync_all()?;
        drop(f);
        std::fs::rename(&tmp, p)
    })();
    if r.is_err() {
        let _ = std::fs::remove_file(&tmp);
        return r;
    }
    if let Some(d) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
        if let Ok(d) = std::fs::File::open(d) {
            let _ = d.sync_all();
        }
    }
    Ok(())
}

/// write to the remembered path (then the others) ; returns the path used, None if every path failed
/// (the caller must keep its dirty flag and retry)
pub fn save(s: &Settings, paths: &[String], remembered: Option<&str>) -> Option<String> {
    let data = serialize(s);
    let mut list: Vec<&str> = Vec::new();
    if let Some(r) = remembered {
        list.push(r);
    }
    list.extend(paths.iter().map(|p| p.as_str()).filter(|p| Some(*p) != remembered));
    for p in list {
        match write_atomic(p, &data) {
            Ok(()) => return Some(p.to_string()),
            Err(e) => log(&format!("save {}: {}", p, e)),
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncated_never_panics() {
        let full = serialize(&Settings::defaults());
        let b = full.as_bytes();
        for n in 0..=b.len() {
            let t = String::from_utf8_lossy(&b[..n]).into_owned();
            if let Some(v @ Val::Table(_)) = parse_lua(&t) {
                from_val(&v);
            }
        }
        // strings cut mid-way / garbage
        for t in ["return {trig={slope=\"fa", "return {a='x\\", "return {a=\"", "--", "return --", "return {[\"", "return {a=nan,b=inf}"] {
            let _ = parse_lua(t);
        }
    }

    #[test]
    fn nan_inf_rejected() {
        for t in ["return {hoff=nan}", "return {hoff=inf}", "return {hoff=-inf}", "return {hoff=infinity}"] {
            assert!(parse_lua(t).is_none(), "{}", t);
        }
        assert!(matches!(parse_lua("return {hoff=1.5}"), Some(Val::Table(_))));
    }
}
