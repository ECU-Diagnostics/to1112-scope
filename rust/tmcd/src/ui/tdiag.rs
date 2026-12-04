//! Touch diagnostics: event counters, the last touches (raw / calibrated / what was under them),
//! reopen counters and the state of the calibration file. Read by the host command `J`.
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

pub struct Hit {
    pub t: f64,
    pub rx: i32,
    pub ry: i32,
    pub x: i32,
    pub y: i32,
    /// the calibrated position was outside the screen and got clamped
    pub clamped: bool,
    pub what: String,
}

#[derive(Default)]
pub struct Diag {
    pub dev_open: bool,
    /// all input events / SYN_REPORTs read from the device
    pub ev: u64,
    pub syn: u64,
    /// time (ui::now seconds) of the last event, 0 = none yet
    pub last_ev: f64,
    pub presses: u64,
    pub miss: u64,
    pub reopen: u32,
    pub rerr: u32,
    pub errno: i32,
    pub cal_path: String,
    /// map in use by the UI (None = plain scale map)
    pub cal_use: Option<[f64; 6]>,
    pub ring: VecDeque<Hit>,
}

pub type Shr = Arc<Mutex<Diag>>;

static CUR: Mutex<Option<Shr>> = Mutex::new(None);

/// publish the diag of the real UI for the host command
pub fn publish(d: &Shr) {
    *CUR.lock().unwrap_or_else(|e| e.into_inner()) = Some(d.clone());
}

pub fn lock(d: &Shr) -> std::sync::MutexGuard<'_, Diag> {
    d.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn push_hit(d: &mut Diag, h: Hit) {
    d.presses += 1;
    if h.what == "miss" {
        d.miss += 1;
    }
    if d.ring.len() >= 8 {
        d.ring.pop_front();
    }
    d.ring.push_back(h);
}

fn cal_file(path: &str, in_use: &Option<[f64; 6]>) -> String {
    let txt = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) => return format!("file {}: {}", path, e.kind()),
    };
    match super::tcal::Cal::parse(&txt) {
        None => format!("file {}: garbage ({} bytes)", path, txt.len()),
        Some(c) => {
            let used = match in_use {
                Some(k) if *k == c.k => "in use",
                Some(_) => "DIFFERS from the one in use",
                None => "NOT in use",
            };
            format!("file {}: ok {} [{}]", path, txt.trim(), used)
        }
    }
}

/// one-line report
pub fn report_of(d: &Shr, now: f64) -> String {
    let g = lock(d);
    let age = if g.last_ev > 0.0 { format!("{:.1}s", (now - g.last_ev).max(0.0)) } else { "never".into() };
    let mut s = format!(
        "TOUCH dev={} ev={} syn={} last={} press={} miss={} reopen={} rerr={} errno={} cal={}",
        if g.dev_open { "open" } else { "CLOSED" },
        g.ev,
        g.syn,
        age,
        g.presses,
        g.miss,
        g.reopen,
        g.rerr,
        g.errno,
        cal_file(&g.cal_path, &g.cal_use)
    );
    if g.cal_use.is_none() {
        s.push_str(" map=plain");
    }
    for (i, h) in g.ring.iter().rev().enumerate() {
        s.push_str(&format!(
            " | #{} {:.1}s ago raw={},{} px={},{}{} -> {}",
            i + 1,
            (now - h.t).max(0.0),
            h.rx,
            h.ry,
            h.x,
            h.y,
            if h.clamped { "(clamped)" } else { "" },
            h.what
        ));
    }
    s
}

/// report of the published (real) UI, if any
pub fn report() -> String {
    let c = CUR.lock().unwrap_or_else(|e| e.into_inner()).clone();
    match c {
        Some(d) => report_of(&d, super::now()),
        None => "TOUCH none (no ui)".into(),
    }
}
