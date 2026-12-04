//! On-device touchscreen UI (port of daemon/ui.lua + uiphys.lua), runs as its own low-priority thread.
//!
//! Layout 800x480: status line y0-21, grid 480x384 at (4,22), meter strip under it,
//! touch panel x490-800 (tabs, Run/Auto, page of buttons). See docs/reports/ui.md.
//!
//! Host priority rule: every FPGA access (register writes, frame grabs, counter reads) goes through
//! `Shared::ui_try_fpga()`, which refuses while the host is active (a host command is running, the
//! stream is on, or the last host command ended less than 1 s ago) and never blocks on the SPI
//! mutex. Settings touched meanwhile stay "dirty" and are applied once the host has been quiet.

pub mod auto;
mod autoscr;
pub mod dev;
mod fontcyr;
mod fonthex;
pub use fonthex::FONTHEX as FONTHEX_LINES;
pub mod gfx;
pub mod phys;
pub mod store;
pub mod tdiag;
pub mod tcal;

use crate::engine::{now_ns, HostView, Shared};
use dev::{DmmPort, DmmReading, Ev, FbInfo, TouchSrc};
use gfx::{drawnum, Font, Surface};
use phys::{Op, Phys, FEATURE, NVR};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::Arc;
use store::{clampf, round, Mode, Settings};

// wide grid on top, all controls in a bottom panel of 3 rows x 10 cells
pub const GX: i32 = 5;
pub const GY: i32 = 22;
pub const DIVX: i32 = 79;
pub const DIVY: i32 = 40;
pub const GW: i32 = 10 * DIVX;
pub const GH: i32 = 8 * DIVY;
const YC: f64 = GH as f64 / 2.0;
/// bottom panel: top of row 0, cell pitch, row pitch, button height
pub const PY0: i32 = GY + GH + 4;
pub const CW: i32 = 80;
pub const RH: i32 = 45;
const BH: i32 = 42;
/// top-left corner of cell (col, row) of the bottom panel; row 0 = tabs/run/readouts, 1-2 = page
pub fn cell(c: i32, r: i32) -> (i32, i32) {
    (c * CW, PY0 + r * RH)
}
/// samples per channel of a UI frame
pub const UI_N: usize = 4000;
/// at most this many redraws per second
const MIN_FRAME: f64 = 0.05;
/// redraw period when nobody touched the screen for IDLE_AFTER seconds (a still screen needs no 20 fps)
const IDLE_FRAME: f64 = 0.08;
const IDLE_AFTER: f64 = 3.0;
/// redraw period while a host program talks to the scope (UI is secondary then)
const HOST_FRAME: f64 = 0.12;

pub fn now() -> f64 {
    now_ns() as f64 * 1e-9
}

#[derive(Clone)]
pub struct UiCfg {
    pub fb: String,
    pub touch: String,
    pub dmm: String,
    pub i2c: String,
    pub tswap: bool,
    pub tflipx: bool,
    pub tflipy: bool,
    pub tmaxx: i32,
    pub tmaxy: i32,
    pub save_paths: Vec<String>,
    pub save_every: f64,
    pub cali_path: String,
    /// touch calibration file / host trigger flag (see tcal.rs, cal_step)
    pub tcal_path: String,
    pub tcal_flag: String,
    pub max_errors: u32,
    /// start on the «Авто» screen (the device); tests of the scope screen turn it off
    pub start_auto: bool,
}

impl Default for UiCfg {
    fn default() -> UiCfg {
        UiCfg {
            fb: "/dev/fb0".into(),
            touch: "/dev/input/event0".into(),
            dmm: "/dev/ttyS1".into(),
            i2c: "/dev/i2c-0".into(),
            tswap: false,
            tflipx: false,
            tflipy: false,
            tmaxx: 800,
            tmaxy: 480,
            // not /data: that FAT volume holds the stock firmware and went read-only with a FAT error on 28.10
            save_paths: vec!["/cache/ui_settings.lua".into(), "/tmp/ui_settings.lua".into()],
            save_every: 5.0,
            cali_path: "/dso/app/root/cali.dat".into(),
            tcal_path: "/cache/touch_cal".into(),
            tcal_flag: "/tmp/touch_cal.go".into(),
            max_errors: 5,
            start_auto: true,
        }
    }
}

#[derive(Clone, Copy)]
struct Col {
    bg: u32,
    panel2: u32,
    field: u32,
    grid: u32,
    axis: u32,
    tick: u32,
    c1: u32,
    c2: u32,
    txt: u32,
    dim: u32,
    btn: u32,
    sel: u32,
    red: u32,
    grn: u32,
    border: u32,
    segoff: u32,
    warn: u32,
    white: u32,
}

// ------------------------------------------------------------------ formatting
const PFX: [(f64, &str); 7] = [(1e9, "G"), (1e6, "M"), (1e3, "k"), (1.0, ""), (1e-3, "m"), (1e-6, "u"), (1e-9, "n")];

fn trimz(s: &str) -> String {
    if s.contains('.') {
        s.trim_end_matches('0').trim_end_matches('.').to_string()
    } else {
        s.to_string()
    }
}

/// engineering format: number string and unit with SI prefix
pub fn eng(v: f64, unit: &str) -> (String, String) {
    let a = v.abs();
    if a < 1e-13 {
        return ("0.000".into(), unit.into());
    }
    let (mut sc, mut p) = (1e-9, "n");
    for (s, pp) in PFX.iter() {
        if a >= s * 0.9995 {
            sc = *s;
            p = pp;
            break;
        }
    }
    let x = v / sc;
    let ax = x.abs();
    let s = if ax < 9.9995 {
        format!("{:.3}", x)
    } else if ax < 99.995 {
        format!("{:.2}", x)
    } else if ax < 999.95 {
        format!("{:.1}", x)
    } else {
        format!("{:.0}", x)
    };
    (s, format!("{}{}", p, unit))
}

fn engd(v: f64, unit: &str, maxc: usize) -> (String, String) {
    let (mut s, u) = eng(v, unit);
    while s.chars().filter(|&c| c != '.').count() > maxc && s.contains('.') {
        s.pop();
    }
    if s.ends_with('.') {
        s.pop();
    }
    (s, u)
}

fn engs(v: f64, unit: &str, maxn: usize) -> String {
    let (mut s, u) = eng(v, unit);
    while s.len() + u.len() > maxn && s.contains('.') {
        s.pop();
    }
    if s.ends_with('.') {
        s.pop();
    }
    format!("{}{}", s, u)
}

/// volts in Russian units for the big grid labels: 0.5 -> "500 мВ", 12.47 -> "12.47 В"
fn ru_v(v: f64, maxc: usize) -> String {
    let (n, p) = engd(v, "", maxc);
    let u = match p.as_str() {
        "k" => "кВ",
        "m" => "мВ",
        "u" => "мкВ",
        "n" => "нВ",
        _ => "В",
    };
    format!("{} {}", trimz(&n), u)
}

pub fn lab(v: f64, unit: &str) -> String {
    let (s, u) = eng(v, unit);
    format!("{}{}", trimz(&s), u)
}

// ------------------------------------------------------------------ widgets
type LabFn = Arc<dyn Fn(&Ui) -> (String, &'static str)>;
type ActFn = Arc<dyn Fn(&mut Ui)>;
type KeyFn = Arc<dyn Fn(&Ui) -> String>;
type PaintFn = Arc<dyn Fn(&mut Ui, (i32, i32, i32, i32))>;

#[derive(Clone)]
pub struct Widget {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
    lab: Option<LabFn>,
    act: Option<ActFn>,
    key: Option<KeyFn>,
    paint: Option<PaintFn>,
    rep: bool,
    last: Option<String>,
}

impl Widget {
    fn new(x: i32, y: i32, w: i32, h: i32) -> Widget {
        Widget { x, y, w, h, lab: None, act: None, key: None, paint: None, rep: false, last: None }
    }
}

fn lb(f: impl Fn(&Ui) -> (String, &'static str) + 'static) -> LabFn {
    Arc::new(f)
}
fn ac(f: impl Fn(&mut Ui) + 'static) -> ActFn {
    Arc::new(f)
}

#[derive(Clone, Default)]
pub struct Stats {
    pub mean: f64,
    pub mn: f64,
    pub mx: f64,
    pub clip: bool,
    pub dc: f64,
    pub vpp: f64,
    pub vmax: f64,
    pub vmin: f64,
    pub vrms: f64,
    pub fmn: f64,
    pub fmx: f64,
    pub per: Option<f64>,
    pub freq: Option<f64>,
}

impl Stats {
    fn get(&self, k: &str) -> Option<f64> {
        match k {
            "dc" => Some(self.dc),
            "vpp" => Some(self.vpp),
            "vrms" => Some(self.vrms),
            "vmax" => Some(self.vmax),
            "vmin" => Some(self.vmin),
            "freq" => self.freq,
            "per" => self.per,
            _ => None,
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Grp {
    None,
    Fe,
    Tb,
    Trg,
    Gen,
}

#[derive(Default)]
struct Dirty {
    fe: bool,
    tb: bool,
    trg: bool,
    gen: bool,
}

#[derive(Clone, Copy)]
enum Drag {
    Off,
    Lvl,
    Hpos { sx: i32, h0: f64 },
}

#[derive(Default)]
struct Touch {
    slot: i32,
    rx: Option<i32>,
    ry: Option<i32>,
    mv: bool,
    down: bool,
    was: bool,
    /// slot of the finger being followed (the first one that came down)
    prim: Option<i32>,
    /// tracking id of that finger
    tid: i32,
    /// protocol A (SYN_MT_REPORT): a frame without coordinates means "released"
    typea: bool,
    ptf: bool,
}

type TouchOpen = Box<dyn FnMut() -> Option<Box<dyn TouchSrc>> + Send>;

/// touch calibration screen state
struct CalSt {
    n: usize,
    raw: Vec<(f64, f64)>,
    acc: (f64, f64, u32),
    wait_release: bool,
    t_in: f64,
    msg: String,
    done_at: Option<f64>,
    dirty: bool,
}

const CAL_HOLD_S: f64 = 4.0;
const CAL_IDLE_S: f64 = 60.0;
const CAL_MARGIN: i32 = 40;
const CAL_MAX_ERR: f64 = 20.0;

/// per screen column: where in the sample buffer it looks (depends only on n/timebase/offset, not on data)
#[derive(Clone, Copy)]
enum TCol {
    None,
    /// samples i0..=i1 fall into the column (min/max span)
    Dense(usize, usize),
    /// interpolate between k and k+1 with fraction f
    Lerp(usize, f64),
}

#[derive(Default)]
struct AutoSet {
    on: bool,
    ph: u32,
    it: u32,
    t0: f64,
}

const CPLN: [&str; 3] = ["DC", "AC", "GND"];

fn moden(m: Mode) -> &'static str {
    match m {
        Mode::Auto => "M:AUTO",
        Mode::Normal => "M:NORM",
        Mode::Single => "M:SNGL",
    }
}

pub struct Ui {
    pub cfg: UiCfg,
    fbs: Surface,
    wk: Surface,
    /// what the grid area of the framebuffer currently shows (same layout as wk); swapped with wk after each blit
    bgs: Surface,
    prev: Surface,
    pvalid: bool,
    tmap_key: Option<(usize, u64, u64)>,
    tmap: Vec<TCol>,
    tstep: usize,
    ltouch: f64,
    font: Font,
    col: Col,
    pub w: i32,
    pub h: i32,
    pub s: Settings,
    phys: Phys,
    // widgets
    alw: Vec<Widget>,
    pgw: Vec<Vec<Widget>>,
    wl: Vec<Widget>,
    pgsw: bool,
    wdirty: bool,
    statseg: Vec<(String, u32)>,
    statkey: String,
    // measurement state
    pub st: [Option<Stats>; 2],
    zero: [f64; 2],
    zero0: [f64; 2],
    reg2c: u32,
    r50: u32,
    sr: Option<f64>,
    fr: Vec<u8>,
    grabbuf: Vec<u8>,
    f_n: usize,
    fsr: f64,
    ftd: f64,
    fflags: u8,
    pub fps: f64,
    pub nf: u64,
    fcnt: u32,
    fpst: Option<f64>,
    gotf: Option<f64>,
    hwf: [Option<f64>; 2],
    cnt_init: bool,
    // control state
    d: Dirty,
    arm_req: bool,
    force_req: bool,
    newf: bool,
    wreset: bool,
    hw_init: bool,
    lapply: f64,
    redraw: bool,
    save: bool,
    lsave: f64,
    spath: Option<String>,
    pub hostact: bool,
    /// T-/T+ pressed while mirroring the host, handed to Shared::ui_tstep by step()
    host_ti: i32,
    /// Some while the grid shows the host's data (Shared::mirror): scale, labels and readouts follow the host
    mir: Option<HostView>,
    mir_seq: u32,
    tnow: f64,
    lgrab: f64,
    lrender: f64,
    stt: f64,
    tpoll: f64,
    dpoll: f64,
    cpoll: f64,
    asu: AutoSet,
    // touch
    touch: Option<Box<dyn TouchSrc>>,
    /// reopens the touch device after a read error (None = never)
    touch_open: Option<TouchOpen>,
    treopen: f64,
    tdiag: tdiag::Shr,
    t: Touch,
    tcal: Option<tcal::Cal>,
    cal: Option<CalSt>,
    hold: Option<(f64, i32, i32)>,
    hlock: bool,
    cflag: f64,
    evbuf: Vec<Ev>,
    drag: Option<Drag>,
    rep: Option<(ActFn, f64)>,
    // dmm
    dport: Option<DmmPort>,
    dbuf: Vec<u8>,
    pub dmm: Option<DmmReading>,
    // «Авто» screen
    auto_scr: bool,
    autow: Vec<Widget>,
    a_page: usize,
    live: autoscr::Live,
    a_last: f64,
    a_skip: u32,
}

impl Ui {
    /// real device: /dev/fb0 mmap, evdev touch, DMM serial port
    pub fn open(cfg: UiCfg) -> Result<Ui, String> {
        let (fb, info) = dev::open_fb(&cfg.fb)?;
        let touch = dev::EvDev::open(&cfg.touch).map(|t| Box::new(t) as Box<dyn TouchSrc>);
        let dp = if FEATURE.dmm { DmmPort::open(&cfg.dmm) } else { None };
        let path = cfg.touch.clone();
        let mut ui = Ui::new(fb, &info, touch, dp, cfg);
        ui.set_touch_opener(Box::new(move || dev::EvDev::open(&path).map(|t| Box::new(t) as Box<dyn TouchSrc>)));
        tdiag::publish(&ui.tdiag);
        Ok(ui)
    }

    /// how to reopen the touch device after a read error / when it was missing at start
    pub fn set_touch_opener(&mut self, f: TouchOpen) {
        self.touch_open = Some(f);
    }

    /// diagnostics handle (tests)
    pub fn touch_diag(&self) -> tdiag::Shr {
        self.tdiag.clone()
    }

    /// fb: full-screen surface (bpp 2 or 4 bytes), also used by tests with an in-memory buffer
    pub fn new(fb: Surface, info: &FbInfo, touch: Option<Box<dyn TouchSrc>>, dport: Option<DmmPort>, mut cfg: UiCfg) -> Ui {
        let bpp = fb.bpp;
        let (mut ro, mut rl) = info.rgb[0];
        let (mut go, mut gl) = info.rgb[1];
        let (mut bo, mut bl) = info.rgb[2];
        if rl == 0 || gl == 0 || bl == 0 {
            if bpp == 2 {
                (ro, rl, go, gl, bo, bl) = (11, 5, 5, 6, 0, 5);
            } else {
                (ro, rl, go, gl, bo, bl) = (16, 8, 8, 8, 0, 8);
            }
        }
        let rgb = |r: u32, g: u32, b: u32| ((r >> (8 - rl)) << ro) | ((g >> (8 - gl)) << go) | ((b >> (8 - bl)) << bo);
        let col = Col {
            bg: rgb(236, 239, 243),
            panel2: rgb(250, 251, 252),
            field: rgb(255, 255, 255),
            grid: rgb(218, 223, 230),
            axis: rgb(150, 160, 172),
            tick: rgb(120, 130, 142),
            c1: rgb(204, 128, 0),
            c2: rgb(0, 112, 204),
            txt: rgb(26, 30, 38),
            dim: rgb(104, 112, 124),
            btn: rgb(255, 255, 255),
            sel: rgb(36, 104, 200),
            red: rgb(200, 48, 48),
            grn: rgb(30, 146, 80),
            border: rgb(184, 192, 204),
            segoff: rgb(232, 235, 240),
            warn: rgb(214, 100, 0),
            white: rgb(255, 255, 255),
        };
        let (w, h) = (fb.w.min(800), fb.h.min(480));
        let mut phys = Phys::new();
        phys.load_cali(&cfg.cali_path);
        let mut touch = touch;
        if let Some(t) = &touch {
            let (mx, my) = t.range();
            if let Some(v) = mx {
                cfg.tmaxx = v;
            }
            if let Some(v) = my {
                cfg.tmaxy = v;
            }
        }
        let mut s = store::load(&cfg.save_paths);
        // the last «Авто» test is programmed at boot together with everything else (hw_init applies all groups)
        if cfg.start_auto {
            if let Some(t) = usize::try_from(s.atest).ok().and_then(|i| auto::CATALOG.get(i)) {
                auto::apply(&mut s, t);
            }
        }
        let tcal = tcal::load(&cfg.tcal_path);
        let mut ui = Ui {
            fbs: fb,
            wk: Surface::own(GW, GH, bpp),
            prev: Surface::own(GW, GH, bpp),
            pvalid: false,
            tmap_key: None,
            tmap: Vec::new(),
            tstep: 1,
            ltouch: -1e9,
            bgs: Surface::own(GW, GH, bpp),
            font: Font::new(),
            col,
            w,
            h,
            s,
            phys,
            alw: vec![],
            pgw: vec![],
            wl: vec![],
            pgsw: false,
            wdirty: true,
            statseg: vec![],
            statkey: String::new(),
            st: [None, None],
            zero: [128.0, 128.0],
            zero0: [128.0, 128.0],
            reg2c: 0,
            r50: 0,
            sr: None,
            fr: vec![0u8; 2 * UI_N],
            grabbuf: vec![0u8; 16 + 2 * UI_N],
            f_n: 0,
            fsr: 1000.0,
            ftd: 1e-3,
            fflags: 0,
            fps: 0.0,
            nf: 0,
            fcnt: 0,
            fpst: None,
            gotf: None,
            hwf: [None, None],
            cnt_init: false,
            d: Dirty::default(),
            arm_req: false,
            force_req: false,
            newf: false,
            wreset: false,
            hw_init: false,
            lapply: 0.0,
            redraw: true,
            save: false,
            lsave: now(),
            spath: None,
            hostact: false,
            host_ti: 0,
            mir: None,
            mir_seq: 0,
            tnow: now(),
            lgrab: 0.0,
            lrender: 0.0,
            stt: 0.0,
            tpoll: 0.0,
            dpoll: 0.0,
            cpoll: 0.0,
            asu: AutoSet::default(),
            touch: touch.take(),
            touch_open: None,
            treopen: 0.0,
            tdiag: Default::default(),
            t: Touch::default(),
            tcal,
            cal: None,
            hold: None,
            hlock: false,
            cflag: 0.0,
            evbuf: vec![],
            drag: None,
            rep: None,
            dport,
            dbuf: vec![],
            dmm: None,
            auto_scr: false,
            autow: vec![],
            a_page: 0,
            live: autoscr::Live::default(),
            a_last: 0.0,
            a_skip: 0,
            cfg,
        };
        // predicted sample rate / zero codes until the hardware has been programmed
        ui.sr = Some(phys::timebase(phys::td()[(ui.s.ti - 1) as usize]).0);
        for c in 0..2 {
            let ch = &ui.s.ch[c];
            let (_, z) = ui.phys.offset_ops(c, ch.ri, round(ch.off * ui.cpd(c)) as i64, ch.cpl);
            ui.zero0[c] = z as f64;
            ui.zero[c] = z as f64 + ui.s.zadj[c].get(&ch.ri).copied().unwrap_or(0.0);
        }
        ui.build_bg();
        let bg = ui.col.bg;
        let (fw, fh) = (ui.w, ui.h);
        ui.fbs.fillrect(0, 0, fw, fh, bg);
        ui.build_widgets();
        ui.status_update(now());
        if ui.cfg.start_auto {
            ui.build_auto_widgets();
            ui.enter_auto();
        } else {
            ui.set_page();
        }
        {
            let mut d = tdiag::lock(&ui.tdiag);
            d.dev_open = ui.touch.is_some();
            d.cal_path = ui.cfg.tcal_path.clone();
            d.cal_use = ui.tcal.map(|c| c.k);
        }
        ui
    }

    pub fn fb_surface(&self) -> &Surface {
        &self.fbs
    }
    fn sel0(&self) -> usize {
        self.s.sel - 1
    }

    // -------------------------------------------------------------- state changes
    fn mark(&mut self, g: Grp) {
        match g {
            Grp::Fe => self.d.fe = true,
            Grp::Tb => self.d.tb = true,
            Grp::Trg => self.d.trg = true,
            Grp::Gen => self.d.gen = true,
            Grp::None => {}
        }
        self.save = true;
        self.redraw = true;
        self.wdirty = true;
    }

    /// ADC codes per division of the raw codes of channel `c` (calibration gain applied in software, as in scoped)
    fn cpd(&self, c: usize) -> f64 {
        match &self.mir {
            Some(h) => h.cpd[c],
            None => self.phys.cpd(c, self.s.ch[c].ri),
        }
    }

    /// ADC code of 0 V on the grid now (the host's while mirroring)
    fn zcode(&self, c: usize) -> f64 {
        self.mir.as_ref().map_or(self.zero[c], |h| h.zero[c])
    }

    /// V per division including the probe, as shown now
    fn vdiv_now(&self, c: usize) -> f64 {
        self.mir.as_ref().map_or(phys::vdiv(self.s.ch[c].ri) * self.s.ch[c].probe as f64, |h| h.vdiv[c])
    }

    fn chon(&self, c: usize) -> bool {
        self.mir.as_ref().map_or(self.s.ch[c].on, |h| h.on[c])
    }

    fn trig_code(&self) -> f64 {
        clampf(round(128.0 + self.s.trig.lvl * self.cpd(self.s.trig.src as usize)), 1.0, 254.0)
    }

    // -------------------------------------------------------------- hardware (all through Shared::ui_try_fpga)
    /// run ops under one short lock; false if the host is active / the bus is busy / a transfer failed
    fn exec(&mut self, sh: &Shared, ops: &[Op]) -> bool {
        let mut g = match sh.ui_try_fpga() {
            Some(g) => g,
            None => return false,
        };
        let f: &mut crate::fpga::Fpga = &mut g;
        for op in ops {
            let r = match *op {
                Op::W(r, v) => {
                    let r2 = f.wreg(r, v);
                    if r2.is_ok() {
                        if r == 0x2C {
                            self.reg2c = v;
                        }
                        if r == 0x50 {
                            self.r50 = v;
                        }
                    }
                    r2
                }
                Op::A(r, v) => f.wadc(r, v),
                Op::S(w) => f.w595(w),
            };
            if r.is_err() {
                return false;
            }
        }
        true
    }

    fn arm(&mut self, sh: &Shared) -> bool {
        match sh.ui_try_fpga() {
            Some(mut g) => g.arm().is_ok(),
            None => false,
        }
    }

    fn apply_fe(&mut self, sh: &Shared) -> bool {
        let (c1, c2) = (&self.s.ch[0], &self.s.ch[1]);
        let mut ops = vec![Op::S(phys::word(
            &phys::ChFe { ri: c1.ri, cpl: c1.cpl, bw: c1.bw },
            &phys::ChFe { ri: c2.ri, cpl: c2.cpl, bw: c2.bw },
        ))];
        ops.extend(phys::adc_ops(c1.ri, c2.ri));
        let mut zs = [0i64; 2];
        for c in 0..2 {
            let ch = &self.s.ch[c];
            let (o, z) = self.phys.offset_ops(c, ch.ri, round(ch.off * self.cpd(c)) as i64, ch.cpl);
            ops.extend(o);
            zs[c] = z;
        }
        if !self.exec(sh, &ops) {
            return false;
        }
        for c in 0..2 {
            let ch = &self.s.ch[c];
            self.zero0[c] = zs[c] as f64;
            self.zero[c] = zs[c] as f64 + self.s.zadj[c].get(&ch.ri).copied().unwrap_or(0.0);
        }
        true
    }

    fn apply_tb(&mut self, sh: &Shared) -> bool {
        let (sr, ops) = phys::timebase(phys::td()[(self.s.ti - 1) as usize]);
        if !self.exec(sh, &ops) {
            return false;
        }
        self.sr = Some(sr);
        true
    }

    /// like exec() but first reads `reg` under the same lock and builds the ops from that fresh value
    /// (read-modify-write of 0x2C / 0x50 must not use bits cached before a host session changed them);
    /// a failed read writes nothing
    fn exec_rd(&mut self, sh: &Shared, reg: u32, build: impl FnOnce(u32) -> Vec<Op>) -> bool {
        let mut g = match sh.ui_try_fpga() {
            Some(g) => g,
            None => return false,
        };
        let f: &mut crate::fpga::Fpga = &mut g;
        let cur = match f.rreg(reg) {
            Ok(v) => v as u32,
            Err(_) => return false,
        };
        for op in build(cur) {
            let r = match op {
                Op::W(r, v) => {
                    let r2 = f.wreg(r, v);
                    if r2.is_ok() {
                        if r == 0x2C {
                            self.reg2c = v;
                        }
                        if r == 0x50 {
                            self.r50 = v;
                        }
                    }
                    r2
                }
                Op::A(r, v) => f.wadc(r, v),
                Op::S(w) => f.w595(w),
            };
            if r.is_err() {
                return false;
            }
        }
        true
    }

    fn apply_trg(&mut self, sh: &Shared) -> bool {
        let t = &self.s.trig;
        let ri = self.s.ch[t.src as usize].ri;
        let (src, fall, auto, code) = (t.src, t.fall, t.mode == Mode::Auto, self.trig_code());
        self.exec_rd(sh, 0x2C, move |r2c| phys::trigger_ops(src, fall, auto, code, ri, r2c))
    }

    fn apply_gen(&mut self, sh: &Shared) -> bool {
        let g = &self.s.gen;
        let mut ops = phys::gen_freq_ops(phys::gf()[(g.fi - 1) as usize]);
        ops.extend(phys::gen_amp_ops(phys::gen_amp_code(g.amp)));
        ops.extend(phys::gen_off_ops(g.off));
        let on = g.on;
        self.exec_rd(sh, 0x50, move |r50| {
            ops.push(Op::W(0x50, if on { r50 & 0xFFFE } else { r50 | 1 }));
            ops
        })
    }

    /// Program the FPGA from the settings. Only runs while the host is idle (exec() refuses otherwise);
    /// a dirty flag stays set when its group could not be written.
    /// Policy (last writer wins): a touch change made while the host is active stays dirty and is written when
    /// the host goes idle; groups the user did not touch are never re-applied, so a host session's front-end /
    /// timebase / trigger values are not overwritten by stale UI state. The UI's own `zero`/`sr` bookkeeping may
    /// differ from the FPGA after a host session until the user touches that group again.
    fn hw_step(&mut self, sh: &Shared, tm: f64) -> bool {
        let mut did = false;
        if !self.hw_init {
            let regs = match sh.ui_try_fpga() {
                Some(mut g) => (g.rreg(0x2C).ok(), g.rreg(0x50).ok()),
                None => return false,
            };
            // only a hint (apply_* re-read under the lock); a failed read is retried, never written back as 0
            match regs {
                (Some(a), Some(b)) => {
                    self.reg2c = a as u32;
                    self.r50 = b as u32;
                }
                _ => return false,
            }
            self.hw_init = true;
            self.d.fe = true;
            self.d.tb = true;
            self.d.trg = true;
            self.arm_req = true;
            did = true;
        }
        if self.force_req {
            if self.exec(sh, &[Op::W(0x2F, 0x80), Op::W(0x2F, 0)]) {
                self.force_req = false;
                self.arm_req = true;
                did = true;
            }
        }
        let any = self.d.fe || self.d.tb || self.d.trg || self.d.gen;
        if any && tm - self.lapply >= 0.08 {
            self.lapply = tm;
            let mut applied = false;
            if self.d.fe {
                if self.apply_fe(sh) {
                    self.d.fe = false;
                    applied = true;
                }
            }
            if self.d.tb {
                if self.apply_tb(sh) {
                    self.d.tb = false;
                    applied = true;
                }
            }
            if self.d.trg {
                if self.apply_trg(sh) {
                    self.d.trg = false;
                    applied = true;
                }
            }
            if self.d.gen {
                if !FEATURE.gen || self.apply_gen(sh) {
                    self.d.gen = false;
                    applied = true;
                }
            }
            if applied {
                self.arm_req = true;
                did = true;
            }
        }
        if self.arm_req && self.arm(sh) {
            self.arm_req = false;
            did = true;
        }
        did
    }

    /// host active: take the newest copy of what the host got (never touches the FPGA); false if nothing new
    fn take_mirror(&mut self, sh: &Shared) -> bool {
        let Ok(m) = sh.mirror.try_lock() else { return false };
        let Some(hv) = m.hv else { return false };
        if m.seq == self.mir_seq || m.n < 16 || m.n > UI_N {
            return false;
        }
        self.mir_seq = m.seq;
        let n = m.n;
        self.fr[..2 * n].copy_from_slice(&m.d[..2 * n]);
        self.f_n = n;
        self.fsr = hv.sr / m.dec;
        self.ftd = hv.tdiv;
        self.fflags = if m.stream { 2 } else { 1 };
        drop(m);
        self.mir = Some(hv);
        self.gotf = Some(self.tnow);
        self.wdirty = true;
        true
    }

    /// fetch a finished acquisition (both channels, UI_N samples); None if not ready / host active
    fn grab(&mut self, sh: &Shared) -> bool {
        let mut g = match sh.ui_try_fpga() {
            Some(g) => g,
            None => return false,
        };
        let f: &mut crate::fpga::Fpga = &mut g;
        let st = match f.rreg(0x0D) {
            Ok(v) => v,
            Err(_) => return false,
        };
        if st & 2 == 0 {
            return false;
        }
        let flags = if st & 1 != 0 { 1 } else { 2 };
        let saved = f.chm;
        f.chm = 3;
        let r = f.read_ring(&mut self.grabbuf, UI_N, true);
        f.chm = saved;
        if r.is_err() {
            return false;
        }
        let _ = f.arm();
        drop(g);
        self.fr.copy_from_slice(&self.grabbuf[16..16 + 2 * UI_N]);
        self.f_n = UI_N;
        self.fflags = flags;
        self.fsr = self.sr.unwrap_or(1000.0);
        self.ftd = phys::td()[(self.s.ti - 1) as usize];
        self.gotf = Some(self.tnow);
        if self.s.trig.mode == Mode::Single && self.fflags == 1 {
            self.s.run = false;
            self.mark(Grp::None);
        }
        true
    }

    /// grab retry interval: a quarter of the expected acquisition (10 divisions), 4..100 ms, so slow
    /// timebases do not burn SPI reads while the capture is still running
    fn grab_poll(&self) -> f64 {
        let td = phys::td()[(self.s.ti - 1).clamp(0, phys::td().len() as i32 - 1) as usize];
        (td * 10.0 / 4.0).clamp(0.004, 0.1)
    }

    fn counter_job(&mut self, sh: &Shared, tm: f64) {
        self.cpoll = tm;
        if !FEATURE.counter {
            return;
        }
        if !self.cnt_init {
            if !self.exec(sh, &phys::counter_gate_ops(100.0)) {
                return;
            }
            self.cnt_init = true;
        }
        let mut g = match sh.ui_try_fpga() {
            Some(g) => g,
            None => return,
        };
        for c in 0..2 {
            let r = phys::COUNTER_REG[c];
            if let (Ok(lo), Ok(hi)) = (g.rreg(r), g.rreg(r + 1)) {
                self.hwf[c] = Some((lo as f64 + hi as f64 * 65536.0) / 0.1);
            }
        }
        drop(g);
        self.wdirty = true;
    }

    // -------------------------------------------------------------- drawing: background, traces
    fn build_bg(&mut self) {
        let col = self.col;
        let s = &mut self.bgs;
        s.fillrect(0, 0, GW, GH, col.field);
        for i in 0..=10 {
            let mut x = i * DIVX;
            if x >= GW {
                x = GW - 1;
            }
            s.fillrect(x, 0, 1, GH, if i == 5 { col.axis } else { col.grid });
        }
        for j in 0..=8 {
            let mut y = j * DIVY;
            if y >= GH {
                y = GH - 1;
            }
            s.fillrect(0, y, GW, 1, if j == 4 { col.axis } else { col.grid });
        }
        for i in 0..50 {
            let x = i * DIVX / 5;
            s.fillrect(x, YC as i32 - 3, 1, 7, col.tick);
        }
        for j in 0..40 {
            let y = j * DIVY / 5;
            s.fillrect(GW / 2 - 3, y, 7, 1, col.tick);
        }
    }

    /// code -> screen row of channel `c` (its codes-per-division follows the range and the calibration)
    fn lut_for(&self, c: usize) -> [i32; 256] {
        let ypx = DIVY as f64 / self.cpd(c);
        let mut lut = [0i32; 256];
        for r in 0..256 {
            let y = (YC - (r as f64 - 128.0) * ypx + 0.5).floor() as i32;
            lut[r] = y.clamp(0, GH - 1);
        }
        lut
    }

    /// (re)build the column table when frame length / timebase / offset changed
    fn build_tmap(&mut self) {
        let n = self.f_n;
        let scr = self.fsr * self.ftd * 10.0;
        let hoff = if self.mir.is_some() { 0.0 } else { self.s.hoff };
        let key = (n, scr.to_bits(), hoff.to_bits());
        if self.tmap_key == Some(key) {
            return;
        }
        self.tmap_key = Some(key);
        let start = n as f64 / 2.0 - (0.5 + hoff / 10.0) * scr;
        let per = scr / GW as f64;
        let dense = per >= 1.0;
        self.tstep = if dense { ((per / 4.0).floor() as usize).max(1) } else { 1 };
        let nn = n as i64;
        self.tmap.clear();
        for x in 0..GW {
            let a = start + x as f64 * per;
            let col = if dense {
                let i0 = a.floor() as i64;
                let i1 = (a + per).floor() as i64 - 1;
                if i0 < 0 || i1 > nn - 1 || i1 < i0 {
                    TCol::None
                } else {
                    TCol::Dense(i0 as usize, i1 as usize)
                }
            } else {
                let pos = a + per * 0.5;
                let k = pos.floor() as i64;
                if k < 0 || k + 1 > nn - 1 {
                    TCol::None
                } else {
                    TCol::Lerp(k as usize, pos - k as f64)
                }
            };
            self.tmap.push(col);
        }
    }

    fn draw_trace(&mut self, c: usize) {
        let n = self.f_n;
        if !self.chon(c) || n < 16 {
            return;
        }
        self.build_tmap();
        let buf = &self.fr[c * n..(c + 1) * n];
        let color = if c == 0 { self.col.c1 } else { self.col.c2 };
        let lut = self.lut_for(c);
        let step = self.tstep;
        let mut prev: Option<i32> = None;
        for (x, col) in self.tmap.iter().enumerate() {
            let span: Option<(i32, i32, i32)> = match *col {
                TCol::None => {
                    prev = None;
                    None
                }
                TCol::Dense(i0, i1) => {
                    let (mut lo, mut hi) = (1000, -1);
                    let mut i = i0;
                    while i <= i1 {
                        let y = lut[buf[i] as usize];
                        lo = lo.min(y);
                        hi = hi.max(y);
                        i += step;
                    }
                    Some((lo, hi, lut[buf[i1] as usize]))
                }
                TCol::Lerp(k, f) => {
                    let ya = lut[buf[k] as usize] as f64;
                    let yb = lut[buf[k + 1] as usize] as f64;
                    let y = (ya + (yb - ya) * f + 0.5).floor() as i32;
                    Some((y, y, i32::MIN))
                }
            };
            if let Some((mut lo, mut hi, last)) = span {
                if let Some(p) = prev {
                    if p < lo {
                        lo = p;
                    } else if p > hi {
                        hi = p;
                    }
                }
                self.wk.vline(x as i32, lo, hi, color);
                prev = Some(if last != i32::MIN { last } else { (lo + hi).div_euclid(2) });
            }
        }
    }

    /// big "volts per square" per channel (top left) and a voltmeter of the selected channel (top right)
    fn draw_scale_box(&mut self) {
        let col = self.col;
        let mut y = 4;
        for c in 0..2 {
            if !self.chon(c) {
                continue;
            }
            let t = format!("{}: {}/кл", c + 1, ru_v(self.vdiv_now(c), 3));
            let w = t.chars().count() as i32 * 16;
            self.wk.fillrect(14, y - 2, w + 8, 36, col.field);
            self.font.ptext_s(&mut self.wk, 18, y, &t, if c == 0 { col.c1 } else { col.c2 }, 2);
            y += 36;
        }
        let c = if self.chon(self.sel0()) { self.sel0() } else if self.chon(0) { 0 } else { 1 };
        let Some(st) = self.st[c].clone() else { return };
        if !self.chon(c) || self.f_n < 16 {
            return;
        }
        let big = ru_v(st.dc, 4);
        let small = format!("п-п {}", ru_v(st.vpp, 3));
        let wb = big.chars().count() as i32 * 24;
        let ws = small.chars().count() as i32 * 16;
        let w = wb.max(ws) + 12;
        let x = GW - 22 - w;
        let fg = if st.clip { col.warn } else if c == 0 { col.c1 } else { col.c2 };
        self.wk.fillrect(x, 2, w, 88, col.field);
        self.font.ptext_s(&mut self.wk, x + w - 6 - wb, 4, &big, fg, 3);
        self.font.ptext_s(&mut self.wk, x + w - 6 - ws, 54, &small, fg, 2);
    }

    fn marker(&mut self, x: i32, y: i32, color: u32, ch: &str) {
        self.wk.fillrect(x, y - 8, 11, 16, color);
        self.font.ptext(&mut self.wk, x + 1, y - 8, ch, self.col.white);
    }

    fn draw_overlay(&mut self) {
        let col = self.col;
        for c in 0..2 {
            if self.chon(c) {
                let ypx = DIVY as f64 / self.cpd(c);
                let y = (YC - (self.zcode(c) - 128.0) * ypx + 0.5).floor() as i32;
                let y = y.clamp(8, GH - 9);
                self.marker(0, y, if c == 0 { col.c1 } else { col.c2 }, &(c + 1).to_string());
            }
        }
        self.draw_scale_box();
        if self.mir.is_some() {
            return; // the device's own trigger level / position mean nothing for the host's data
        }
        let t = self.s.trig.clone();
        let ly = ((YC - t.lvl * DIVY as f64 + 0.5).floor() as i32).clamp(8, GH - 9);
        let tc = if t.src == 0 { col.c1 } else { col.c2 };
        let mut x = 12;
        while x <= GW - 13 {
            self.wk.fillrect(x, ly, 3, 1, tc);
            x += 8;
        }
        self.marker(GW - 11, ly, tc, "T");
        let xt = ((0.5 + self.s.hoff / 10.0) * GW as f64 + 0.5).floor() as i32;
        if xt >= 5 && xt < GW - 5 {
            for r in 0..5 {
                self.wk.fillrect(xt - 4 + r, r, 9 - 2 * r, 1, col.txt);
            }
        }
        if !self.s.run {
            self.font.ptext(&mut self.wk, GW - 48, 14, "STOP", col.warn);
        }
        if self.f_n < 16 {
            self.font.ptext(&mut self.wk, GW / 2 - 80, 40, "waiting for trigger", col.dim);
        }
    }

    fn render_grid(&mut self) {
        let n = self.bgs.st * GH as usize;
        let (bgs, wk) = (&self.bgs, &mut self.wk);
        wk.bytes_mut()[..n].copy_from_slice(&bgs.bytes()[..n]);
        self.draw_trace(0);
        self.draw_trace(1);
        self.draw_overlay();
        if self.pvalid {
            self.fbs.blit_diff(&self.wk, &self.prev, GX, GY);
        } else {
            self.fbs.blit_rows(&self.wk, 0, GH, GX, GY);
        }
        std::mem::swap(&mut self.wk, &mut self.prev);
        self.pvalid = true;
    }

    // -------------------------------------------------------------- measurements
    fn calc_stats(&mut self, c: usize) {
        let n = self.f_n;
        if n < 16 {
            return;
        }
        let buf = &self.fr[c * n..(c + 1) * n];
        let sr = self.fsr;
        let scr = sr * self.ftd * 10.0;
        let hoff = if self.mir.is_some() { 0.0 } else { self.s.hoff };
        let start = n as f64 / 2.0 - (0.5 + hoff / 10.0) * scr;
        let mut i0 = (start.floor().max(0.0)) as usize;
        let mut i1 = ((start + scr).floor().min(n as f64 - 1.0)).max(0.0) as usize;
        if (i1 as i64 - i0 as i64) < 4 {
            i0 = 0;
            i1 = n - 1;
        }
        let stride = (((i1 - i0) as f64 / 400.0).floor() as usize).max(1);
        let (mut sum, mut sq, mut cnt, mut mn, mut mx) = (0.0f64, 0.0f64, 0.0f64, 255.0f64, 0.0f64);
        let mut i = i0;
        while i <= i1 {
            let v = buf[i] as f64;
            sum += v;
            sq += v * v;
            cnt += 1.0;
            mn = mn.min(v);
            mx = mx.max(v);
            i += stride;
        }
        let z = self.zcode(c);
        let k = self.vdiv_now(c) / self.cpd(c);
        let mean = sum / cnt;
        let mut st = Stats { mean, mn, mx, clip: mn <= 0.0 || mx >= 255.0, ..Default::default() };
        st.dc = (mean - z) * k;
        st.vpp = (mx - mn) * k;
        st.vmax = (mx - z) * k;
        st.vmin = (mn - z) * k;
        let ms = sq / cnt - 2.0 * z * mean + z * z;
        st.vrms = (if ms > 0.0 { ms } else { 0.0 }).sqrt() * k;
        let s2 = (n / 1500).max(1);
        let (mut a, mut b2) = (255.0f64, 0.0f64);
        let mut i = 0;
        while i < n {
            let v = buf[i] as f64;
            a = a.min(v);
            b2 = b2.max(v);
            i += s2;
        }
        st.fmn = a;
        st.fmx = b2;
        if b2 - a >= 4.0 {
            let mid = (a + b2) / 2.0;
            let h = ((b2 - a) / 4.0).max(2.0);
            let (lo, hi) = (mid - h, mid + h);
            let (mut armed, mut cn, mut first, mut last) = (false, 0, 0usize, 0usize);
            let mut i = 0;
            while i < n {
                let v = buf[i] as f64;
                if v < lo {
                    armed = true;
                } else if armed && v > hi {
                    if cn == 0 {
                        first = i;
                    }
                    last = i;
                    cn += 1;
                    armed = false;
                }
                i += s2;
            }
            if cn >= 2 {
                let per = (last - first) as f64 / (cn - 1) as f64 / sr;
                st.per = Some(per);
                st.freq = Some(1.0 / per);
            }
        }
        self.st[c] = Some(st);
    }

    /// everything done once per new acquisition after it was drawn
    fn frame_done(&mut self, tm: f64) {
        if self.mir.is_some() {
            // stats already taken before the render
        } else if self.asu.on {
            self.calc_stats(0);
            self.calc_stats(1);
            self.autoset_frame(tm);
        } else if self.auto_scr {
            self.auto_frame(tm);
        } else {
            let c = self.sel0();
            self.calc_stats(c);
        }
        self.nf += 1;
        self.fcnt += 1;
        let t0 = *self.fpst.get_or_insert(tm);
        if tm - t0 >= 1.0 {
            self.fps = self.fcnt as f64 / (tm - t0);
            self.fcnt = 0;
            self.fpst = Some(tm);
        }
        self.wdirty = true;
    }

    // -------------------------------------------------------------- autoset
    fn as_finish(&mut self) {
        let mut best = 0;
        let mut pp = -1.0;
        for c in 0..2 {
            if let Some(st) = &self.st[c] {
                if self.s.ch[c].on && st.fmx - st.fmn > pp {
                    pp = st.fmx - st.fmn;
                    best = c;
                }
            }
        }
        self.s.trig.src = best as i32;
        self.s.trig.mode = Mode::Auto;
        if let Some(st) = &self.st[best] {
            self.s.trig.lvl = clampf(round(((st.fmn + st.fmx) / 2.0 - 128.0) / self.cpd(best) * 50.0) / 50.0, -4.0, 4.0);
        }
        self.s.sel = best + 1;
        self.asu.on = false;
        self.mark(Grp::Trg);
    }

    fn autoset_start(&mut self) {
        self.asu = AutoSet { on: true, ph: 1, it: 0, t0: self.tnow };
        for c in 0..2 {
            self.s.ch[c].off = 0.0;
            if self.s.ch[c].cpl == 2 {
                self.s.ch[c].cpl = 0;
            }
        }
        self.s.run = true;
        self.s.trig.mode = Mode::Auto;
        if self.s.ti > 18 {
            self.s.ti = 17;
        }
        self.mark(Grp::Fe);
        self.d.tb = true;
        self.d.trg = true;
    }

    fn autoset_frame(&mut self, tm: f64) {
        if tm - self.asu.t0 > 30.0 {
            self.asu.on = false;
            return;
        }
        let td = phys::td();
        if self.asu.ph == 1 {
            let mut changed = false;
            for c in 0..2 {
                let ri = self.s.ch[c].ri;
                if let (true, Some(st)) = (self.s.ch[c].on, self.st[c].clone()) {
                    let mut new = ri;
                    if st.mn <= 0.0 || st.mx >= 255.0 {
                        new = (ri + 2).min(NVR);
                    } else {
                        let k = phys::vdiv(ri) / self.cpd(c);
                        let vmax = (st.mx - self.zero[c]) * k;
                        let vmin = (st.mn - self.zero[c]) * k;
                        let need = ((vmax - vmin) / 6.0).max(vmax.abs().max(vmin.abs()) / 3.8);
                        new = NVR;
                        for j in 1..=NVR {
                            if phys::vdiv(j) >= need {
                                new = j;
                                break;
                            }
                        }
                    }
                    if new != ri {
                        self.s.ch[c].ri = new;
                        changed = true;
                        self.s.limitoff(c);
                    }
                }
            }
            self.asu.it += 1;
            if changed && self.asu.it < 6 {
                self.mark(Grp::Fe);
                return;
            }
            self.asu.ph = 2;
            self.asu.it = 0;
        }
        let (mut src, mut pp) = (0, -1.0);
        for c in 0..2 {
            if let Some(st) = &self.st[c] {
                if self.s.ch[c].on && st.fmx - st.fmn > pp {
                    pp = st.fmx - st.fmn;
                    src = c;
                }
            }
        }
        let st = match &self.st[src] {
            Some(st) if pp >= 6.0 => st.clone(),
            _ => {
                self.as_finish();
                return;
            }
        };
        let nt = td.len() as i32;
        let mut new = self.s.ti;
        if let Some(per) = st.per {
            let want = per * 3.0 / 10.0;
            new = nt;
            for j in 1..=nt {
                if td[(j - 1) as usize] >= want * 0.999 {
                    new = j;
                    break;
                }
            }
            for j in 1..=nt {
                if td[(j - 1) as usize] >= 0.0499 {
                    new = new.min(j);
                    break;
                }
            }
        } else if td[(self.s.ti - 1) as usize] < 0.05 {
            new = (self.s.ti + 3).min(nt);
        } else {
            self.as_finish();
            return;
        }
        self.asu.it += 1;
        if new == self.s.ti || self.asu.it >= 6 {
            self.as_finish();
            return;
        }
        self.s.ti = new;
        self.mark(Grp::Tb);
    }

    // -------------------------------------------------------------- widgets
    fn sty(&self, s: &str) -> (u32, u32, u32) {
        let c = &self.col;
        match s {
            "s" => (c.sel, c.white, c.sel),
            "r" => (c.red, c.white, c.red),
            "g" => (c.grn, c.white, c.grn),
            "d" => (c.bg, c.txt, c.bg),
            "y" => (c.btn, c.c1, c.border),
            "c" => (c.btn, c.c2, c.border),
            "ys" => (c.c1, c.white, c.c1),
            "cs" => (c.c2, c.white, c.c2),
            "dy" => (c.bg, c.c1, c.bg),
            "dc" => (c.bg, c.c2, c.bg),
            "dd" => (c.bg, c.dim, c.bg),
            _ => (c.btn, c.txt, c.border),
        }
    }

    fn paint_btn(&mut self, b: (i32, i32, i32, i32), label: &str, style: &str) {
        let (bg, fg, bd) = self.sty(style);
        let (x, y, w, h) = b;
        if bd != bg {
            self.fbs.fillrect(x, y, w, h, bd);
            self.fbs.fillrect(x + 2, y + 2, w - 4, h - 4, bg);
        } else {
            self.fbs.fillrect(x, y, w, h, bg);
        }
        self.font.textc(&mut self.fbs, x + 2, y + 2, w - 4, h - 4, label, fg, bg, 2);
    }

    fn vlabel(&self, c: usize) -> String {
        lab(self.vdiv_now(c), "V")
    }
    fn tlabel(&self) -> String {
        lab(self.mir.as_ref().map_or(phys::td()[(self.s.ti - 1) as usize], |h| h.tdiv), "s")
    }

    /// page widget at (col, row) of the 10x2 page area (rows 1-2 of the bottom panel), `cs` cells wide
    fn wbtn(list: &mut Vec<Widget>, c: i32, r: i32, cs: i32, label: Option<LabFn>, act: Option<ActFn>, rep: bool) -> usize {
        let (x, y) = cell(c, r + 1);
        let mut b = Widget::new(x + 2, y, cs * CW - 4, BH);
        b.lab = label;
        b.act = act;
        b.rep = rep;
        list.push(b);
        list.len() - 1
    }

    fn build_widgets(&mut self) {
        let names = ["CH", "TRG", "MEA", "DMM", "GEN"];
        let mut a: Vec<Widget> = vec![];
        for i in 1..=5usize {
            let mut b = Widget::new(2 + (i as i32 - 1) * 64, PY0, 60, BH);
            let nm = names[i - 1];
            b.lab = Some(lb(move |u| (nm.to_string(), if u.s.page == i { "s" } else { "n" })));
            b.act = Some(ac(move |u| {
                u.s.page = i;
                u.mark(Grp::None);
                u.pgsw = true;
            }));
            a.push(b);
        }
        let mut b = Widget::new(322, PY0, 92, BH);
        b.lab = Some(lb(|u| if u.s.run { ("RUN".into(), "g") } else { ("STOP".into(), "r") }));
        b.act = Some(ac(|u| {
            u.s.run = !u.s.run;
            if u.s.run {
                u.arm_req = true;
            }
            u.mark(Grp::None);
        }));
        a.push(b);
        let mut b = Widget::new(418, PY0, 92, BH);
        b.lab = Some(lb(|u| if u.asu.on { ("AUTO...".into(), "s") } else { ("AUTO".into(), "n") }));
        b.act = Some(ac(|u| u.autoset_start()));
        a.push(b);
        // status line
        let mut b = Widget::new(0, 0, 800, 20);
        b.key = Some(Arc::new(|u: &Ui| u.statkey.clone()));
        b.paint = Some(Arc::new(|u: &mut Ui, _| {
            let bg = u.col.bg;
            u.fbs.fillrect(0, 0, 800, 20, bg);
            let mut x = 4;
            let segs = u.statseg.clone();
            for (t, c) in segs {
                x = u.font.text(&mut u.fbs, x, 2, &t, c, bg, 1);
            }
        }));
        a.push(b);
        // readouts of the selected channel, right of RUN/AUTO
        let cells: [(&'static str, &'static str, &'static str); 4] = [("Vdc", "dc", "V"), ("Vpp", "vpp", "V"), ("Vrms", "vrms", "V"), ("Freq", "freq", "Hz")];
        for (i, (name, k, unit)) in cells.into_iter().take(3).enumerate() {
            let mut b = Widget::new(514 + i as i32 * 71, PY0, 69, BH);
            b.key = Some(Arc::new(move |u: &Ui| {
                let st = u.st[u.sel0()].as_ref();
                match st.and_then(|s| s.get(k)) {
                    None => format!("-{}", u.s.sel),
                    Some(v) => format!("{}{}{}", engs(v, unit, 7), u.s.sel, if st.map(|s| s.clip).unwrap_or(false) { "c" } else { "" }),
                }
            }));
            b.paint = Some(Arc::new(move |u: &mut Ui, r| {
                let st = u.st[u.sel0()].clone();
                let v = st.as_ref().and_then(|s| s.get(k));
                let mut colr = if u.s.sel == 1 { u.col.c1 } else { u.col.c2 };
                let (p2, bd) = (u.col.panel2, u.col.border);
                u.fbs.fillrect(r.0, r.1, r.2, r.3, bd);
                u.fbs.fillrect(r.0 + 1, r.1 + 1, r.2 - 2, r.3 - 2, p2);
                u.font.text(&mut u.fbs, r.0 + 4, r.1 + 3, name, u.col.dim, p2, 1);
                let s = v.map(|v| engs(v, unit, 7)).unwrap_or_else(|| "---".into());
                if k == "vpp" && st.map(|s| s.clip).unwrap_or(false) {
                    colr = u.col.warn;
                }
                u.font.text(&mut u.fbs, r.0 + 4, r.1 + 22, &s, colr, p2, 1);
            }));
            a.push(b);
        }
        // «Авто» replaces the 4th readout cell (Freq is still on the MEA page and in the status of the auto screen)
        let mut b = Widget::new(514 + 3 * 71, PY0, 69, BH);
        b.lab = Some(lb(|_| ("Авто".into(), "s")));
        b.act = Some(ac(|u| u.enter_auto()));
        a.push(b);
        self.alw = a;

        let mut pg: Vec<Vec<Widget>> = vec![];
        // page 1: CH
        let mut l: Vec<Widget> = vec![];
        let w = Ui::wbtn;
        w(&mut l, 0, 0, 1, Some(lb(|u| ("CH1".into(), if u.s.sel == 1 { "ys" } else { "y" }))), Some(ac(|u| u.act_sel(1))), false);
        w(&mut l, 1, 0, 1, Some(lb(|u| ("CH2".into(), if u.s.sel == 2 { "cs" } else { "c" }))), Some(ac(|u| u.act_sel(2))), false);
        w(&mut l, 2, 0, 1, Some(lb(|u| if u.s.ch[u.sel0()].on { ("ON".into(), "g") } else { ("OFF".into(), "n") })), Some(ac(|u| {
            let c = u.sel0();
            u.s.ch[c].on = !u.s.ch[c].on;
            u.mark(Grp::None);
        })), false);
        w(&mut l, 3, 0, 1, Some(lb(|u| (CPLN[u.s.ch[u.sel0()].cpl as usize].into(), "n"))), Some(ac(|u| {
            let c = u.sel0();
            u.s.ch[c].cpl = (u.s.ch[c].cpl + 1) % 3;
            u.mark(Grp::Fe);
        })), false);
        w(&mut l, 4, 0, 1, Some(lb(|_| ("V-".into(), "n"))), Some(ac(|u| u.act_ri(-1))), true);
        w(&mut l, 5, 0, 2, Some(lb(|u| (format!("{}/d", u.vlabel(u.sel0())), if u.s.sel == 1 { "dy" } else { "dc" }))), None, false);
        w(&mut l, 7, 0, 1, Some(lb(|_| ("V+".into(), "n"))), Some(ac(|u| u.act_ri(1))), true);
        w(&mut l, 8, 0, 1, Some(lb(|u| (format!("x{}", u.s.ch[u.sel0()].probe), "n"))), Some(ac(|u| {
            let c = u.sel0();
            u.s.ch[c].probe = if u.s.ch[c].probe == 1 { 10 } else { 1 };
            u.mark(Grp::None);
        })), false);
        w(&mut l, 9, 0, 1, Some(lb(|u| ((if u.s.ch[u.sel0()].bw { "BW20" } else { "FULL" }).into(), "n"))), Some(ac(|u| {
            let c = u.sel0();
            u.s.ch[c].bw = !u.s.ch[c].bw;
            u.mark(Grp::Fe);
        })), false);
        w(&mut l, 0, 1, 1, Some(lb(|_| ("POS-".into(), "n"))), Some(ac(|u| u.act_off(-0.1))), true);
        w(&mut l, 1, 1, 2, Some(lb(|u| (format!("pos {:+.1}d", u.s.ch[u.sel0()].off), "dd"))), None, false);
        w(&mut l, 3, 1, 1, Some(lb(|_| ("POS+".into(), "n"))), Some(ac(|u| u.act_off(0.1))), true);
        w(&mut l, 4, 1, 1, Some(lb(|_| ("ZERO".into(), "n"))), Some(ac(|u| {
            let c = u.sel0();
            if let Some(st) = u.st[c].clone() {
                let ri = u.s.ch[c].ri;
                let z = clampf(st.mean - u.zero0[c], -40.0, 40.0);
                u.s.zadj[c].insert(ri, z);
                u.zero[c] = u.zero0[c] + z;
                u.mark(Grp::None);
            }
        })), false);
        w(&mut l, 5, 1, 1, Some(lb(|_| ("CTR".into(), "n"))), Some(ac(|u| {
            let c = u.sel0();
            u.s.ch[c].off = 0.0;
            u.mark(Grp::Fe);
        })), false);
        // time base on the main page too (also the TRG page): with the laptop connected it steps the laptop's scale
        w(&mut l, 6, 1, 1, Some(lb(|_| ("T-".into(), "n"))), Some(ac(|u| u.act_ti(-1))), true);
        w(&mut l, 7, 1, 2, Some(lb(|u| (format!("{}/d", u.tlabel()), "d"))), None, false);
        w(&mut l, 9, 1, 1, Some(lb(|_| ("T+".into(), "n"))), Some(ac(|u| u.act_ti(1))), true);
        pg.push(l);

        // page 2: TRIG
        let mut l: Vec<Widget> = vec![];
        w(&mut l, 0, 0, 1, Some(lb(|_| ("T-".into(), "n"))), Some(ac(|u| u.act_ti(-1))), true);
        w(&mut l, 1, 0, 2, Some(lb(|u| (format!("{}/d", u.tlabel()), "d"))), None, false);
        w(&mut l, 3, 0, 1, Some(lb(|_| ("T+".into(), "n"))), Some(ac(|u| u.act_ti(1))), true);
        w(&mut l, 4, 0, 1, Some(lb(|u| if u.s.trig.src == 0 { ("SRC1".into(), "y") } else { ("SRC2".into(), "c") })), Some(ac(|u| {
            u.s.trig.src = 1 - u.s.trig.src;
            u.mark(Grp::Trg);
        })), false);
        w(&mut l, 5, 0, 1, Some(lb(|u| ((if u.s.trig.fall { "FALL" } else { "RISE" }).into(), "n"))), Some(ac(|u| {
            u.s.trig.fall = !u.s.trig.fall;
            u.mark(Grp::Trg);
        })), false);
        w(&mut l, 6, 0, 2, Some(lb(|u| (moden(u.s.trig.mode).into(), "n"))), Some(ac(|u| {
            u.s.trig.mode = match u.s.trig.mode {
                Mode::Auto => Mode::Normal,
                Mode::Normal => Mode::Single,
                Mode::Single => Mode::Auto,
            };
            u.mark(Grp::Trg);
        })), false);
        w(&mut l, 8, 0, 1, Some(lb(|_| ("FORCE".into(), "n"))), Some(ac(|u| u.force_req = true)), false);
        w(&mut l, 9, 0, 1, Some(lb(|_| ("ARM".into(), "n"))), Some(ac(|u| {
            u.s.run = true;
            u.arm_req = true;
            u.mark(Grp::None);
        })), false);
        w(&mut l, 0, 1, 1, Some(lb(|_| ("LVL-".into(), "n"))), Some(ac(|u| u.act_lvl(-0.1))), true);
        w(&mut l, 1, 1, 2, Some(lb(|u| {
            let src = u.s.trig.src as usize;
            let ch = &u.s.ch[src];
            let v = (u.trig_code() - u.zero[src]) / u.cpd(src) * phys::vdiv(ch.ri) * ch.probe as f64;
            (engs(v, "V", 9), "d")
        })), None, false);
        w(&mut l, 3, 1, 1, Some(lb(|_| ("LVL+".into(), "n"))), Some(ac(|u| u.act_lvl(0.1))), true);
        w(&mut l, 4, 1, 1, Some(lb(|_| ("LVL50".into(), "n"))), Some(ac(|u| {
            if let Some(st) = u.st[u.s.trig.src as usize].clone() {
                u.s.trig.lvl = clampf(round(((st.fmn + st.fmx) / 2.0 - 128.0) / u.cpd(u.s.trig.src as usize) * 50.0) / 50.0, -4.0, 4.0);
                u.mark(Grp::Trg);
            }
        })), false);
        w(&mut l, 5, 1, 1, Some(lb(|_| ("H-".into(), "n"))), Some(ac(|u| u.act_hoff(-0.5))), true);
        w(&mut l, 6, 1, 2, Some(lb(|u| (format!("H {:+.1}d", u.s.hoff), "dd"))), None, false);
        w(&mut l, 8, 1, 1, Some(lb(|_| ("H+".into(), "n"))), Some(ac(|u| u.act_hoff(0.5))), true);
        w(&mut l, 9, 1, 1, Some(lb(|_| ("H=0".into(), "n"))), Some(ac(|u| {
            u.s.hoff = 0.0;
            u.mark(Grp::None);
        })), false);
        pg.push(l);

        // page 3: MEAS
        let mut l: Vec<Widget> = vec![];
        let mc: [(&'static str, &'static str, &'static str); 8] = [
            ("Vdc", "dc", "V"), ("Vpp", "vpp", "V"), ("Vrms", "vrms", "V"), ("Freq", "freq", "Hz"),
            ("Vmax", "vmax", "V"), ("Vmin", "vmin", "V"), ("Period", "per", "s"), ("HW cnt", "hw", "Hz"),
        ];
        for (i, (name, k, unit)) in mc.into_iter().enumerate() {
            let c = (i as i32 % 4) * 2;
            let r = i as i32 / 4;
            let ix = Ui::wbtn(&mut l, c, r, 2, None, None, false);
            let val = move |u: &Ui| -> Option<f64> {
                if k == "hw" {
                    u.hwf[u.sel0()]
                } else {
                    u.st[u.sel0()].as_ref().and_then(|s| s.get(k))
                }
            };
            l[ix].key = Some(Arc::new(move |u: &Ui| match val(u) {
                None => format!("-{}", u.s.sel),
                Some(v) => {
                    let (s, un) = engd(v, unit, 5);
                    format!("{}{}{}", s, un, u.s.sel)
                }
            }));
            l[ix].paint = Some(Arc::new(move |u: &mut Ui, r| {
                let v = val(u);
                let colr = if u.s.sel == 1 { u.col.c1 } else { u.col.c2 };
                let (p2, bd) = (u.col.panel2, u.col.border);
                u.fbs.fillrect(r.0, r.1, r.2, r.3, bd);
                u.fbs.fillrect(r.0 + 1, r.1 + 1, r.2 - 2, r.3 - 2, p2);
                // name and unit stacked on the left, value in 2x glyphs right-aligned
                u.font.text(&mut u.fbs, r.0 + 4, r.1 + 3, name, u.col.dim, p2, 1);
                let (s, un) = match v {
                    Some(v) => engd(v, unit, 5),
                    None => ("---".into(), String::new()),
                };
                u.font.text(&mut u.fbs, r.0 + 4, r.1 + 22, &un, u.col.txt, p2, 1);
                let tw = s.len() as i32 * 16;
                u.font.text(&mut u.fbs, r.0 + r.2 - 4 - tw, r.1 + 5, &s, colr, p2, 2);
            }));
        }
        w(&mut l, 8, 0, 2, Some(lb(|u| ("CH1".into(), if u.s.sel == 1 { "ys" } else { "y" }))), Some(ac(|u| u.act_sel(1))), false);
        w(&mut l, 8, 1, 2, Some(lb(|u| ("CH2".into(), if u.s.sel == 2 { "cs" } else { "c" }))), Some(ac(|u| u.act_sel(2))), false);
        pg.push(l);

        // page 4: DMM
        let mut l: Vec<Widget> = vec![];
        let big = Ui::wbtn(&mut l, 0, 0, 6, None, None, false);
        l[big].h = RH + BH;
        l[big].key = Some(Arc::new(|u: &Ui| match &u.dmm {
            None => "none".to_string(),
            Some(d) => format!("{}{}{}", d.val, d.unit, d.mode),
        }));
        l[big].paint = Some(Arc::new(|u: &mut Ui, r| {
            let d = u.dmm.clone();
            let (p2, bd) = (u.col.panel2, u.col.border);
            u.fbs.fillrect(r.0, r.1, r.2, r.3, bd);
            u.fbs.fillrect(r.0 + 1, r.1 + 1, r.2 - 2, r.3 - 2, p2);
            let s = d.as_ref().map(|d| d.val.clone()).unwrap_or_else(|| "----".into());
            drawnum(&mut u.fbs, r.0 + 8, r.1 + 12, &s, 5, 28, 62, 7, u.col.txt, u.col.segoff, p2);
            u.font.text(&mut u.fbs, r.0 + 8 + 5 * 42 + 8, r.1 + 14, d.as_ref().map(|d| d.unit.as_str()).unwrap_or(""), u.col.txt, p2, 2);
            u.font.text(&mut u.fbs, r.0 + 8 + 5 * 42 + 8, r.1 + 56, d.as_ref().map(|d| d.mode.as_str()).unwrap_or("no data from DMM"), u.col.dim, p2, 1);
        }));
        w(&mut l, 6, 0, 1, Some(lb(|_| ("FN-".into(), "n"))), Some(ac(|u| {
            u.s.dmm_fn = (u.s.dmm_fn + 11) % 12;
            u.dmm_write(u.s.dmm_fn as u8);
            u.mark(Grp::None);
        })), false);
        w(&mut l, 7, 0, 2, Some(lb(|u| (format!("fn code {}", u.s.dmm_fn), "dd"))), None, false);
        w(&mut l, 9, 0, 1, Some(lb(|_| ("FN+".into(), "n"))), Some(ac(|u| {
            u.s.dmm_fn = (u.s.dmm_fn + 1) % 12;
            u.dmm_write(u.s.dmm_fn as u8);
            u.mark(Grp::None);
        })), false);
        w(&mut l, 6, 1, 1, Some(lb(|_| ("ENA".into(), "n"))), Some(ac(|u| u.dmm_write(0x0C))), false);
        let hx = Ui::wbtn(&mut l, 7, 1, 3, None, None, false);
        l[hx].key = Some(Arc::new(|u: &Ui| u.dmm.as_ref().map(|d| d.hex.clone()).unwrap_or_default()));
        l[hx].paint = Some(Arc::new(|u: &mut Ui, r| {
            let bg = u.col.bg;
            u.fbs.fillrect(r.0, r.1, r.2, r.3, bg);
            let mut t = format!("raw {}", u.dmm.as_ref().map(|d| d.hex.as_str()).unwrap_or("-"));
            let n = (r.2 / 8) as usize;
            // two lines of 8-px glyphs at most
            let t2 = if t.len() > n { t.split_off(n.min(t.len())) } else { String::new() };
            u.font.text(&mut u.fbs, r.0, r.1 + 4, &t, u.col.dim, bg, 1);
            u.font.text(&mut u.fbs, r.0, r.1 + 22, &t2.chars().take(n).collect::<String>(), u.col.dim, bg, 1);
        }));
        pg.push(l);

        // page 5: GEN
        let mut l: Vec<Widget> = vec![];
        w(&mut l, 0, 0, 2, Some(lb(|u| if u.s.gen.on { ("GEN ON".into(), "g") } else { ("GEN OFF".into(), "n") })), Some(ac(|u| {
            u.s.gen.on = !u.s.gen.on;
            u.mark(Grp::Gen);
        })), false);
        w(&mut l, 2, 0, 1, Some(lb(|_| ("F-".into(), "n"))), Some(ac(|u| u.gen_step(0, -1.0))), true);
        w(&mut l, 3, 0, 2, Some(lb(|u| (lab(phys::gf()[(u.s.gen.fi - 1) as usize], "Hz"), "d"))), None, false);
        w(&mut l, 5, 0, 1, Some(lb(|_| ("F+".into(), "n"))), Some(ac(|u| u.gen_step(0, 1.0))), true);
        w(&mut l, 6, 0, 1, Some(lb(|_| ("sine".into(), "dd"))), None, false);
        w(&mut l, 7, 0, 3, Some(lb(|_| ("DDS regs UNVERIFIED".into(), "dd"))), None, false);
        w(&mut l, 0, 1, 1, Some(lb(|_| ("AMP-".into(), "n"))), Some(ac(|u| u.gen_step(1, -0.05))), true);
        w(&mut l, 1, 1, 2, Some(lb(|u| (format!("amp {:.2}V", u.s.gen.amp), "d"))), None, false);
        w(&mut l, 3, 1, 1, Some(lb(|_| ("AMP+".into(), "n"))), Some(ac(|u| u.gen_step(1, 0.05))), true);
        w(&mut l, 4, 1, 1, Some(lb(|_| ("OFS-".into(), "n"))), Some(ac(|u| u.gen_step(2, -0.1))), true);
        w(&mut l, 5, 1, 2, Some(lb(|u| (format!("ofs {:+.1}V", u.s.gen.off), "d"))), None, false);
        w(&mut l, 7, 1, 1, Some(lb(|_| ("OFS+".into(), "n"))), Some(ac(|u| u.gen_step(2, 0.1))), true);
        pg.push(l);
        self.pgw = pg;
    }

    fn act_sel(&mut self, c: usize) {
        self.s.sel = c;
        self.mark(Grp::None);
        self.wreset = true;
    }
    fn act_ri(&mut self, d: i32) {
        let c = self.sel0();
        self.s.ch[c].ri = (self.s.ch[c].ri + d).clamp(1, NVR);
        self.s.limitoff(c);
        self.mark(Grp::Fe);
    }
    fn act_off(&mut self, d: f64) {
        let c = self.sel0();
        self.s.ch[c].off += d;
        self.s.limitoff(c);
        self.mark(Grp::Fe);
    }
    fn act_ti(&mut self, d: i32) {
        if self.mir.is_some() {
            // the host owns the time base: ask it (UR), its next HV brings the new label
            self.host_ti += d;
            return;
        }
        self.s.ti = (self.s.ti + d).clamp(1, phys::td().len() as i32);
        self.mark(Grp::Tb);
    }
    fn act_lvl(&mut self, d: f64) {
        self.s.trig.lvl = clampf(round((self.s.trig.lvl + d) * 50.0) / 50.0, -4.0, 4.0);
        self.mark(Grp::Trg);
    }
    fn act_hoff(&mut self, d: f64) {
        self.s.hoff = clampf(self.s.hoff + d, -5.0, 5.0);
        self.mark(Grp::None);
    }
    fn gen_step(&mut self, which: u8, d: f64) {
        let g = &mut self.s.gen;
        match which {
            0 => g.fi = (g.fi as f64 + d).clamp(1.0, phys::gf().len() as f64) as i32,
            1 => g.amp = clampf(g.amp + d, 0.05, 3.5),
            _ => g.off = clampf(g.off + d, -3.0, 3.0),
        }
        self.mark(Grp::Gen);
    }
    fn dmm_write(&mut self, code: u8) {
        if FEATURE.dmm_i2c {
            dev::dmm_i2c_write(&self.cfg.i2c, code);
        }
    }

    fn set_page(&mut self) {
        let c = self.col.bg;
        self.fbs.fillrect(0, PY0 + RH, self.w, self.h - PY0 - RH, c);
        let mut wl = self.alw.clone();
        wl.extend(self.pgw[self.s.page - 1].iter().cloned());
        for b in wl.iter_mut() {
            b.last = None;
        }
        self.wl = wl;
        self.wdirty = true;
        self.pgsw = false;
    }

    fn status_update(&mut self, tm: f64) {
        let mut parts: Vec<(String, u32)> = vec![];
        for c in 0..2 {
            let ch = &self.s.ch[c];
            if self.chon(c) {
                parts.push((format!("{}:{} {}  ", c + 1, self.vlabel(c), CPLN[ch.cpl as usize]), if c == 0 { self.col.c1 } else { self.col.c2 }));
            } else {
                parts.push((format!("{}:off  ", c + 1), self.col.dim));
            }
        }
        parts.push((format!("{}/d  ", self.tlabel()), self.col.txt));
        let sr = self.mir.as_ref().map_or(self.sr.unwrap_or(1000.0), |h| h.sr);
        parts.push((format!("{}  ", lab(sr, "S/s")), self.col.dim));
        let ts = if !self.s.run {
            "Stop"
        } else if self.gotf.map(|g| tm - g < 0.5 + 2.0 * 10.0 * self.ftd).unwrap_or(false) {
            if self.fflags == 1 {
                "Trig'd"
            } else {
                "Auto"
            }
        } else {
            "Wait"
        };
        parts.push((format!("{}  ", ts), if ts == "Trig'd" { self.col.txt } else { self.col.warn }));
        parts.push((format!("{}fps  ", round(self.fps) as i64), self.col.dim));
        if self.mir.is_some() {
            parts.push(("ПК".into(), self.col.warn));
        } else if self.hostact {
            parts.push(("USB".into(), self.col.warn));
        }
        self.statkey = parts.iter().map(|p| format!("{}{}", p.0, p.1)).collect();
        self.statseg = parts;
    }

    fn refresh_widgets(&mut self, tm: f64) -> bool {
        self.status_update(tm);
        if self.wreset {
            self.wreset = false;
            for b in self.wl.iter_mut() {
                b.last = None;
            }
        }
        let mut did = false;
        for i in 0..self.wl.len() {
            let (lab, key, paint, rect) = {
                let b = &self.wl[i];
                (b.lab.clone(), b.key.clone(), b.paint.clone(), (b.x, b.y, b.w, b.h))
            };
            let (k, l, sty) = if let Some(kf) = key {
                (kf(self), String::new(), "n")
            } else if let Some(lf) = lab {
                let (l, s) = lf(self);
                (format!("{}|{}", l, s), l, s)
            } else {
                continue;
            };
            if self.wl[i].last.as_deref() != Some(&k) {
                self.wl[i].last = Some(k);
                if let Some(p) = paint {
                    p(self, rect);
                } else {
                    self.paint_btn(rect, &l, sty);
                }
                did = true;
            }
        }
        self.wdirty = false;
        did
    }

    // -------------------------------------------------------------- touch
    fn tmap(&self, rx: i32, ry: i32) -> (i32, i32) {
        let (x, y) = self.tmap_raw(rx, ry);
        (x.clamp(0, self.w - 1), y.clamp(0, self.h - 1))
    }

    /// raw -> pixel without the clamp to the screen (diagnostics tell "outside" from "inside")
    fn tmap_raw(&self, rx: i32, ry: i32) -> (i32, i32) {
        if let Some(k) = &self.tcal {
            // calibrated: affine map replaces scale/swap/flip
            let (x, y) = k.apply(rx as f64, ry as f64);
            return (x.floor() as i32, y.floor() as i32);
        }
        let c = &self.cfg;
        let (u, v, du, dv) = if c.tswap { (ry, rx, c.tmaxy, c.tmaxx) } else { (rx, ry, c.tmaxx, c.tmaxy) };
        // zero/garbage range would give NaN/inf: fall back to 1:1 pixels
        let (du, dv) = (if du > 0 { du } else { self.w }, if dv > 0 { dv } else { self.h });
        let mut x = u as f64 * self.w as f64 / du as f64;
        let mut y = v as f64 * self.h as f64 / dv as f64;
        if c.tflipx {
            x = self.w as f64 - 1.0 - x;
        }
        if c.tflipy {
            y = self.h as f64 - 1.0 - y;
        }
        (x.floor() as i32, y.floor() as i32)
    }

    /// what a press at (x, y) lands on: widget index / graph zone / nothing
    fn describe_hit(&self, x: i32, y: i32) -> String {
        if let Some(i) = self.wl.iter().position(|b| b.act.is_some() && x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h) {
            let b = &self.wl[i];
            let lab = match (&b.lab, &b.key) {
                (Some(l), _) => l(self).0,
                (None, Some(k)) => k(self),
                _ => String::new(),
            };
            return format!("btn#{} \"{}\" [{},{} {}x{}]", i, lab, b.x, b.y, b.w, b.h);
        }
        if x >= GX && x < GX + GW && y >= GY && y < GY + GH {
            let gx = x - GX;
            return if gx < 72 { "grid:offset" } else if gx > GW - 72 { "grid:level" } else { "grid:hpos" }.into();
        }
        "miss".into()
    }

    fn note_press(&mut self, tm: f64) {
        let (rx, ry) = (self.t.rx.unwrap_or(-1), self.t.ry.unwrap_or(-1));
        let (ux, uy) = self.tmap_raw(rx, ry);
        let (x, y) = self.tmap(rx, ry);
        let what = self.describe_hit(x, y);
        let h = tdiag::Hit { t: tm, rx, ry, x: ux, y: uy, clamped: (ux, uy) != (x, y), what };
        tdiag::push_hit(&mut tdiag::lock(&self.tdiag), h);
    }

    fn on_press(&mut self, x: i32, y: i32, tm: f64) {
        self.note_press(tm);
        let hit = self.wl.iter().find(|b| b.act.is_some() && x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h).cloned();
        if let Some(b) = hit {
            let act = b.act.clone().unwrap();
            act(self);
            self.wdirty = true;
            if b.rep {
                self.rep = Some((act, tm + 0.4));
            }
            return;
        }
        if !self.auto_scr && x >= GX && x < GX + GW && y >= GY && y < GY + GH {
            let gx = x - GX;
            self.drag = Some(if gx < 72 {
                Drag::Off
            } else if gx > GW - 72 {
                Drag::Lvl
            } else {
                Drag::Hpos { sx: x, h0: self.s.hoff }
            });
        }
    }

    fn on_drag(&mut self, x: i32, y: i32) {
        match self.drag {
            Some(Drag::Off) => {
                let c = self.sel0();
                self.s.ch[c].off = (GY as f64 + YC - y as f64) / DIVY as f64;
                self.s.limitoff(c);
                self.mark(Grp::Fe);
            }
            Some(Drag::Lvl) => {
                self.s.trig.lvl = clampf(round((GY as f64 + YC - y as f64) / DIVY as f64 * 50.0) / 50.0, -4.0, 4.0);
                self.mark(Grp::Trg);
            }
            Some(Drag::Hpos { sx, h0 }) => {
                self.s.hoff = clampf(round((h0 + (x - sx) as f64 / DIVX as f64) * 10.0) / 10.0, -5.0, 5.0);
                self.mark(Grp::None);
            }
            _ => {}
        }
    }

    /// forget the finger and everything derived from it (SYN_DROPPED, device reopened)
    fn touch_reset(&mut self) {
        self.t.down = false;
        self.t.was = false;
        self.t.mv = false;
        self.t.rx = None;
        self.t.ry = None;
        self.t.prim = None;
        self.t.ptf = false;
        self.drag = None;
        self.rep = None;
    }

    /// protocol A has no release event: a frame without any point is the release
    fn syn_a(&mut self) {
        if self.t.typea {
            self.t.down = self.t.ptf;
            if !self.t.down {
                self.t.prim = None;
            }
        }
        self.t.ptf = false;
    }

    fn touch_event(&mut self, ty: u16, code: u16, v: i32, tm: f64) {
        match ty {
            3 => {
                // the finger followed is the first one that came down, whatever slot the controller gave it
                let mine = match self.t.prim {
                    Some(p) => p == self.t.slot,
                    None => self.t.slot == 0,
                };
                if code == 0x2f {
                    self.t.slot = v;
                } else if code == 0x39 {
                    if v >= 0 {
                        if self.t.prim.is_none() {
                            self.t.prim = Some(self.t.slot);
                            self.t.tid = v;
                            self.t.down = true;
                        } else if mine {
                            if self.t.down && v != self.t.tid && self.t.was {
                                // a new contact while the old one never released (lost release): fresh press
                                self.t.was = false;
                                self.drag = None;
                                self.rep = None;
                            }
                            self.t.tid = v;
                            self.t.down = true;
                        }
                    } else if mine {
                        self.t.down = false;
                        self.t.prim = None;
                    }
                } else if !mine {
                } else if code == 0x35 || code == 0 {
                    self.t.rx = Some(v);
                    self.t.mv = true;
                    self.t.ptf = true;
                } else if code == 0x36 || code == 1 {
                    self.t.ry = Some(v);
                    self.t.mv = true;
                    self.t.ptf = true;
                }
            }
            1 if code == 0x14a => {
                self.t.down = v != 0;
                if v == 0 {
                    self.t.prim = None;
                }
            }
            0 if code == 2 => self.t.typea = true, // SYN_MT_REPORT
            0 if code == 3 => {
                // SYN_DROPPED: events were lost (maybe the release): treat as released, wait for a fresh touch
                self.touch_reset();
            }
            0 if code == 0 && self.cal.is_some() => {
                self.syn_a();
                self.cal_syn(tm)
            }
            0 if code == 0 => {
                self.syn_a();
                if let (Some(rx), Some(ry)) = (self.t.rx, self.t.ry) {
                    let (x, y) = self.tmap(rx, ry);
                    if self.t.down && !self.t.was {
                        self.t.was = true;
                        self.on_press(x, y, tm);
                    } else if self.t.down && self.t.was && self.t.mv {
                        self.on_drag(x, y);
                    } else if !self.t.down && self.t.was {
                        self.t.was = false;
                        self.drag = None;
                        self.rep = None;
                    }
                } else if !self.t.down {
                    self.t.was = false;
                    self.drag = None;
                    self.rep = None;
                }
                self.t.mv = false;
                if !self.t.down {
                    // a later BTN_TOUCH without fresh coordinates must not press at the old spot
                    self.t.rx = None;
                    self.t.ry = None;
                }
            }
            _ => {}
        }
    }

    // -------------------------------------------------------------- touch calibration
    // Entry: hold one finger still for CAL_HOLD_S anywhere on the screen (raw coordinates, works with a
    // broken map), or create the flag file (`X touch /tmp/touch_cal.go`). Then tap 4 crosses + the centre.
    fn cal_start(&mut self, tm: f64) {
        self.cal = Some(CalSt {
            n: 0,
            raw: vec![],
            acc: (0.0, 0.0, 0),
            wait_release: self.t.down,
            t_in: tm,
            msg: String::new(),
            done_at: None,
            dirty: true,
        });
        self.drag = None;
        self.rep = None;
        self.t.was = false;
        self.hold = None;
        self.hlock = true;
    }

    fn cal_exit(&mut self) {
        self.cal = None;
        self.t.was = false;
        self.t.rx = None;
        self.t.ry = None;
        self.hold = None;
        self.hlock = true;
        let c = self.col.bg;
        let (w, h) = (self.w, self.h);
        self.fbs.fillrect(0, 0, w, h, c);
        self.statkey.clear();
        self.set_page();
        self.redraw = true;
        self.wdirty = true;
    }

    /// SYN while the calibration screen is up: average the raw points of one tap, take it on release
    fn cal_syn(&mut self, tm: f64) {
        let down = self.t.down;
        let pt = match (self.t.rx, self.t.ry) {
            (Some(x), Some(y)) => Some((x as f64, y as f64)),
            _ => None,
        };
        if !down {
            self.t.rx = None;
            self.t.ry = None;
        }
        let Some(cs) = self.cal.as_mut() else { return };
        if cs.done_at.is_some() {
            return;
        }
        if cs.wait_release {
            if !down {
                cs.wait_release = false;
            }
            return;
        }
        if down {
            if let Some(p) = pt {
                if !self.t.was {
                    self.t.was = true;
                    cs.acc = (0.0, 0.0, 0);
                }
                cs.acc.0 += p.0;
                cs.acc.1 += p.1;
                cs.acc.2 += 1;
                cs.t_in = tm;
            }
        } else if self.t.was {
            self.t.was = false;
            let (sx, sy, n) = cs.acc;
            cs.acc = (0.0, 0.0, 0);
            if n > 0 {
                cs.raw.push((sx / n as f64, sy / n as f64));
                cs.n += 1;
                cs.dirty = true;
                cs.t_in = tm;
                if cs.n == 5 {
                    self.cal_finish(tm);
                }
            }
        }
    }

    fn cal_finish(&mut self, tm: f64) {
        let tg = tcal::targets(self.w, self.h, CAL_MARGIN);
        let Some(cs) = self.cal.as_mut() else { return };
        let fit = tcal::Cal::solve(&cs.raw[..4], &tg[..4]);
        let (msg, ok) = match fit {
            None => ("BAD TAPS - RETRY".to_string(), None),
            Some(c) => {
                let e = c.max_err(&cs.raw[4..], &tg[4..]);
                let ec = c.max_err(&cs.raw[..4], &tg[..4]);
                if e > CAL_MAX_ERR || ec > CAL_MAX_ERR {
                    (format!("ERROR {} PX - RETRY", e.max(ec).round() as i32), None)
                } else {
                    (format!("OK, ERROR {} PX", e.round() as i32), Some(c))
                }
            }
        };
        cs.msg = msg;
        cs.dirty = true;
        match ok {
            Some(c) => {
                if let Err(e) = tcal::save(&c, &self.cfg.tcal_path) {
                    eprintln!("TMCD3_UI_TCAL save {}: {}", self.cfg.tcal_path, e);
                    cs.msg.push_str(" - NOT SAVED");
                }
                cs.done_at = Some(tm + 2.0);
                self.tcal = Some(c);
                tdiag::lock(&self.tdiag).cal_use = Some(c.k);
            }
            None => {
                cs.n = 0;
                cs.raw.clear();
            }
        }
    }

    fn cal_draw(&mut self) {
        let (w, h) = (self.w, self.h);
        let (black, white, txt, dim, warn, grn) = (self.col.field, self.col.txt, self.col.txt, self.col.dim, self.col.warn, self.col.grn);
        let Some(cs) = self.cal.as_mut() else { return };
        if !cs.dirty {
            return;
        }
        cs.dirty = false;
        self.fbs.fillrect(0, 0, w, h, black);
        let tg = tcal::targets(w, h, CAL_MARGIN);
        let f = &self.font;
        if cs.done_at.is_none() {
            let (cx, cy) = (tg[cs.n.min(4)].0 as i32, tg[cs.n.min(4)].1 as i32);
            self.fbs.fillrect(cx - 24, cy - 1, 49, 3, white);
            self.fbs.fillrect(cx - 1, cy - 24, 3, 49, white);
            self.fbs.fillrect(cx - 3, cy - 3, 7, 7, warn);
        }
        f.text(&mut self.fbs, 150, 190, &format!("TOUCH CALIBRATION {}/5", cs.n.min(4) + 1), txt, black, 3);
        let hint = if cs.done_at.is_some() { "DONE" } else if cs.n == 4 { "TAP THE CENTRE CROSS TO CHECK" } else { "TAP THE CENTRE OF THE CROSS" };
        f.text(&mut self.fbs, 150, 230, hint, dim, black, 2);
        if !cs.msg.is_empty() {
            f.text(&mut self.fbs, 150, 260, &cs.msg, if cs.done_at.is_some() { grn } else { warn }, black, 2);
        }
        f.text(&mut self.fbs, 150, 300, "NO TOUCH FOR 60 S = CANCEL", dim, black, 1);
    }

    /// calibration trigger/timeouts + screen; true while the calibration screen owns the display
    fn cal_step(&mut self, tm: f64) -> bool {
        if self.cal.is_none() {
            if tm - self.cflag >= 0.5 {
                self.cflag = tm;
                if std::fs::remove_file(&self.cfg.tcal_flag).is_ok() {
                    self.cal_start(tm);
                }
            }
            // long still press, in raw coordinates
            if !self.t.down {
                self.hold = None;
                self.hlock = false;
            } else if !self.hlock {
                if let (Some(rx), Some(ry)) = (self.t.rx, self.t.ry) {
                    match self.hold {
                        Some((t0, ax, ay)) if (rx - ax).abs() < 60 && (ry - ay).abs() < 60 => {
                            if tm - t0 >= CAL_HOLD_S {
                                self.cal_start(tm);
                            }
                        }
                        _ => self.hold = Some((tm, rx, ry)),
                    }
                }
            }
        } else {
            if !self.t.down {
                self.hlock = false;
            }
            let (idle, fin) = {
                let cs = self.cal.as_ref().unwrap();
                (tm - cs.t_in >= CAL_IDLE_S, cs.done_at.map_or(false, |d| tm >= d))
            };
            if idle || fin {
                self.cal_exit();
            }
        }
        if self.cal.is_some() {
            self.cal_draw();
            return true;
        }
        false
    }

    fn poll_touch(&mut self, tm: f64) -> bool {
        self.tpoll = tm;
        let mut did = false;
        let mut evs = std::mem::take(&mut self.evbuf);
        evs.clear();
        let mut failed = 0;
        if let Some(t) = self.touch.as_mut() {
            t.read(&mut evs);
            failed = t.take_error();
        }
        if !evs.is_empty() {
            let mut d = tdiag::lock(&self.tdiag);
            d.ev += evs.len() as u64;
            d.syn += evs.iter().filter(|e| e.0 == 0 && e.1 == 0).count() as u64;
            d.last_ev = tm;
        }
        for e in evs.iter() {
            self.touch_event(e.0, e.1, e.2, tm);
            did = true;
            self.ltouch = tm;
        }
        if failed != 0 {
            // ENODEV / EIO: the node is gone or the driver was rebound. Drop the fd and reopen after a pause.
            self.touch = None;
            self.touch_reset();
            self.treopen = tm + 0.5;
            let mut d = tdiag::lock(&self.tdiag);
            d.rerr += 1;
            d.errno = failed;
            d.dev_open = false;
            eprintln!("TMCD3_UI_TOUCH read error {}, reopening", failed);
        } else if self.touch.is_none() && tm >= self.treopen {
            // (also covers a device that was missing at start). Silence alone never triggers this.
            let nt = self.touch_open.as_mut().and_then(|f| f());
            match nt {
                Some(t) => {
                    let (mx, my) = t.range();
                    if let Some(v) = mx {
                        self.cfg.tmaxx = v;
                    }
                    if let Some(v) = my {
                        self.cfg.tmaxy = v;
                    }
                    self.touch = Some(t);
                    self.touch_reset();
                    let mut d = tdiag::lock(&self.tdiag);
                    d.dev_open = true;
                    d.reopen += 1;
                    eprintln!("TMCD3_UI_TOUCH reopened");
                }
                None => self.treopen = tm + 1.0,
            }
        }
        self.evbuf = evs;
        if let Some((act, at)) = self.rep.clone() {
            if tm >= at {
                self.rep = Some((act.clone(), tm + 0.12));
                act(self);
                self.wdirty = true;
                did = true;
            }
        }
        did
    }

    fn dmm_poll(&mut self, tm: f64) {
        self.dpoll = tm;
        let raw = match self.dport.as_mut() {
            Some(p) => p.read(),
            None => vec![],
        };
        if raw.is_empty() {
            if self.dmm.as_ref().map(|d| tm - d.t > 3.0).unwrap_or(false) {
                self.dmm = None;
                self.wdirty = true;
            }
            return;
        }
        let mut buf = std::mem::take(&mut self.dbuf);
        buf.extend_from_slice(&raw);
        let (fr, rest) = dev::dmm_extract(&buf);
        self.dbuf = rest;
        if let Some(fr) = fr {
            if let Some(mut r) = dev::parse_fs9721(&fr) {
                r.t = tm;
                r.hex = fr.iter().take(14).map(|b| format!("{:x}", b & 15)).collect();
                self.dmm = Some(r);
                self.wdirty = true;
            }
        }
    }

    /// Test hook: push a frame as if it came from the scope (bypasses the FPGA).
    pub fn inject_frame(&mut self, ch1: &[u8], ch2: &[u8]) {
        let n = ch1.len().min(ch2.len()).min(UI_N);
        self.fr[..n].copy_from_slice(&ch1[..n]);
        self.fr[n..2 * n].copy_from_slice(&ch2[..n]);
        self.f_n = n;
        self.fsr = self.sr.unwrap_or(1000.0);
        self.ftd = phys::td()[(self.s.ti - 1) as usize];
        self.gotf = Some(self.tnow);
        self.newf = true;
        self.redraw = true;
    }

    /// minimum time between two grid redraws
    fn frame_gap(&self, tm: f64) -> f64 {
        if self.t.down || self.drag.is_some() || tm - self.ltouch < IDLE_AFTER {
            MIN_FRAME
        } else if self.hostact {
            HOST_FRAME
        } else {
            IDLE_FRAME
        }
    }

    /// fd to wait on for touch events while idle
    pub fn touch_fd(&self) -> Option<i32> {
        self.touch.as_ref().and_then(|t| t.fd())
    }

    /// touch fd became readable: make the next step read it at once
    pub fn wake_touch(&mut self) {
        self.tpoll = 0.0;
    }

    /// How long the thread may sleep after an idle step (ms): until the nearest deadline step() acts on.
    pub fn idle_ms(&self, tm: f64) -> i32 {
        let mut dl = tm + 0.05; // host_active / hw polling granularity
        let mut min = |t: f64| {
            if t < dl {
                dl = t;
            }
        };
        if self.cal.is_some() || self.t.down || self.hold.is_some() || self.drag.is_some() || self.pgsw {
            min(tm + 0.01);
        }
        if let Some((_, at)) = &self.rep {
            min(*at);
        }
        if !self.hostact {
            if self.s.run && !self.newf {
                min((self.lgrab + self.grab_poll()).max(self.lrender + self.frame_gap(tm)));
            }
            let pend = !self.hw_init || self.force_req || self.arm_req || self.d.fe || self.d.tb || self.d.trg || self.d.gen;
            if pend {
                min(tm + 0.01);
            }
            if self.s.page == 3 {
                min(self.cpoll + 0.5);
            }
        }
        if self.redraw {
            min(self.lrender + self.frame_gap(tm));
        }
        if self.wdirty {
            min(tm + 0.002);
        }
        min(self.stt + 0.25);
        min(self.cflag + 0.5);
        if self.dport.is_some() {
            min(self.dpoll + 0.05);
        }
        if self.save {
            min(self.lsave + self.cfg.save_every);
        }
        (((dl - tm) * 1000.0).ceil() as i32).clamp(2, 50)
    }

    /// Test/bench hook: render the grid now (as the scheduler would for a new frame).
    pub fn render_now(&mut self) {
        self.render_grid();
    }

    /// One scheduler pass. Returns true if it did any work.
    pub fn step(&mut self, sh: &Shared, tm: f64) -> bool {
        self.tnow = tm;
        let was = self.hostact;
        self.hostact = sh.host_active();
        if was && !self.hostact {
            sh.host_left();
            self.mir = None;
            self.wdirty = true;
        }
        if self.host_ti != 0 {
            if self.hostact {
                sh.ui_tstep.fetch_add(self.host_ti, std::sync::atomic::Ordering::SeqCst);
            }
            self.host_ti = 0;
        }
        let mut did = false;
        if tm - self.tpoll >= 0.006 {
            did |= self.poll_touch(tm);
        }
        if self.cal_step(tm) {
            self.pvalid = false; // calibration screen overwrites the grid area
            return did; // touch calibration screen owns the display
        }
        if self.pgsw {
            self.set_page();
            did = true;
        }
        // FPGA programming and grabbing only while the host is idle (ui_try_fpga re-checks under the lock)
        if !self.hostact {
            if self.hw_step(sh, tm) {
                did = true;
            }
            if self.s.run && !self.newf && tm - self.lrender >= self.frame_gap(tm) && tm - self.lgrab >= self.grab_poll() {
                self.lgrab = tm;
                if self.grab(sh) {
                    self.newf = true;
                    self.redraw = true;
                    did = true;
                }
            }
        }
        if self.hostact && self.s.run && !self.newf && tm - self.lrender >= self.frame_gap(tm) && self.take_mirror(sh) {
            self.newf = true;
            self.redraw = true;
            did = true;
        }
        if self.redraw && tm - self.lrender >= self.frame_gap(tm) {
            self.redraw = false;
            self.lrender = tm;
            if !self.auto_scr {
                if self.newf {
                    // the overlay's voltmeter shows this frame, not the previous one
                    self.calc_stats(0);
                    self.calc_stats(1);
                }
                self.render_grid();
            }
            if self.newf {
                self.newf = false;
                self.frame_done(tm);
            }
            did = true;
        }
        if tm - self.stt >= 0.25 {
            self.stt = tm;
            self.wdirty = true;
        }
        if self.wdirty && self.refresh_widgets(tm) {
            did = true;
        }
        if FEATURE.dmm && tm - self.dpoll >= 0.05 && self.dport.is_some() {
            self.dmm_poll(tm);
        }
        if self.s.page == 3 && !self.auto_scr && !self.hostact && tm - self.cpoll >= 0.5 {
            self.counter_job(sh, tm);
        }
        if self.save && tm - self.lsave >= self.cfg.save_every {
            self.lsave = tm;
            self.save_now();
        }
        did
    }

    /// force pending settings to disk (tests, shutdown)
    pub fn save_now(&mut self) {
        // all paths failing keeps `save` set (retried after save_every) and the last good path remembered
        match store::save(&self.s, &self.cfg.save_paths, self.spath.as_deref()) {
            Some(p) => {
                self.spath = Some(p);
                self.save = false;
            }
            None => self.save = true,
        }
    }
}

// ------------------------------------------------------------------ thread
/// Start the UI thread if /dev/fb0 exists and /tmp/tmcd3_noui does not.
pub fn spawn(sh: Arc<Shared>) -> Option<std::thread::JoinHandle<()>> {
    let cfg = UiCfg::default();
    if !std::path::Path::new(&cfg.fb).exists() || std::path::Path::new("/tmp/tmcd3_noui").exists() {
        return None;
    }
    std::thread::Builder::new().name("ui".into()).stack_size(256 * 1024).spawn(move || ui_main(sh, cfg)).ok()
}

fn cache_mounted() -> bool {
    std::fs::read_to_string("/proc/mounts").map(|m| m.lines().any(|l| l.split(' ').nth(1) == Some("/cache"))).unwrap_or(false)
}

fn lower_priority() {
    unsafe {
        let tid = libc::syscall(libc::SYS_gettid) as libc::id_t;
        libc::setpriority(libc::PRIO_PROCESS as _, tid, 10);
    }
}

/// while a host drives the scope the screen only mirrors its frames: SCHED_IDLE, so drawing never takes CPU from the
/// stream (29.10: the mirror at nice 10 cut 1.25M x2 to x0.65); back to nice 10 when the host leaves
fn idle_priority(on: bool) {
    unsafe {
        let p: libc::sched_param = std::mem::zeroed();
        let r = libc::pthread_setschedparam(libc::pthread_self(), if on { libc::SCHED_IDLE } else { libc::SCHED_OTHER }, &p);
        eprintln!("TMCD3_UI_IDLE {} rc={}", on, r);
    }
    if !on {
        lower_priority();
    }
}

fn ui_main(sh: Arc<Shared>, cfg: UiCfg) {
    lower_priority();
    // from flash we start before ubi1 is on /cache (native.sh mounts it only after TMCD3_READY, so this waits
    // here, not in main): without it the UI boots without the touch calibration (taps miss the buttons) and
    // without its settings, then saves the defaults over them
    if cfg.tcal_path.starts_with("/cache/") {
        let t = std::time::Instant::now();
        while !cache_mounted() && t.elapsed() < std::time::Duration::from_secs(30) && !sh.quit.load(std::sync::atomic::Ordering::SeqCst) {
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        eprintln!("TMCD3_UI /cache {} after {} ms", if cache_mounted() { "mounted" } else { "NOT mounted" }, t.elapsed().as_millis());
    }
    let max = cfg.max_errors;
    let mut ui = match catch_unwind(AssertUnwindSafe(|| Ui::open(cfg))) {
        Ok(Ok(u)) => u,
        Ok(Err(e)) => {
            eprintln!("TMCD3_UI_ERR {}", e);
            return;
        }
        Err(_) => {
            eprintln!("TMCD3_UI_ERR panic in init");
            return;
        }
    };
    eprintln!("TMCD3_UI_OK");
    let mut errs = 0u32;
    let mut idle = false;
    while !sh.quit.load(std::sync::atomic::Ordering::SeqCst) {
        if idle && !sh.host_active() {
            idle = false; // before step(): host_left() takes the FPGA lock, never hold it at SCHED_IDLE
            idle_priority(false);
        }
        let r = catch_unwind(AssertUnwindSafe(|| ui.step(&sh, now())));
        if ui.hostact && !idle {
            idle = true;
            idle_priority(true);
        }
        match r {
            Ok(did) => {
                if did {
                    std::thread::sleep(std::time::Duration::from_millis(2));
                } else {
                    let ms = ui.idle_ms(now());
                    match ui.touch_fd() {
                        Some(fd) => {
                            let mut p = libc::pollfd { fd, events: libc::POLLIN, revents: 0 };
                            let r = unsafe { libc::poll(&mut p, 1, ms) };
                            if r > 0 {
                                ui.wake_touch();
                                if p.revents & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL) != 0 {
                                    // dead fd would make poll return at once: fall back to plain sleep
                                    std::thread::sleep(std::time::Duration::from_millis(ms as u64));
                                }
                            }
                        }
                        None => std::thread::sleep(std::time::Duration::from_millis(ms as u64)),
                    }
                }
            }
            Err(_) => {
                errs += 1;
                eprintln!("TMCD3_UI_ERR step panic {}/{}", errs, max);
                if errs >= max {
                    eprintln!("TMCD3_UI_OFF");
                    return;
                }
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
        }
    }
    let _ = catch_unwind(AssertUnwindSafe(|| ui.save_now()));
}
