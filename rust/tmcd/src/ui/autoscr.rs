//! «Авто» screen of the on-device UI: list of car tests on the left, hint / norm / live numbers on the right.
//! Child module of `ui`, so it reuses the widget machinery (repaint only when a widget key changes) and the
//! dirty-group setters (`mark`) exactly like the scope screen does. Nothing here touches registers.

use super::auto::{self, AutoTest, Num, CATALOG};
use super::{ac, eng, lb, phys, trimz, Grp, Ui, Widget};
use std::sync::Arc;

/// tests per list page
pub const ROWS: usize = 7;
const LX: i32 = 4;
const LY: i32 = 24;
const LW: i32 = 390;
const LH: i32 = 50;
const LP: i32 = 52;
const IX: i32 = 402;
const IW: i32 = 394;
const NY: i32 = 264;
const NP: i32 = 46;
const BY: i32 = 404;
const BHT: i32 = 68;
/// live numbers are refreshed at most this often (s)
const LIVE_S: f64 = 0.25;

#[derive(Clone, Default, Debug)]
pub struct ChLive {
    pub vpp: f64,
    pub vmin: f64,
    pub vmax: f64,
    pub mean: f64,
    pub freq: Option<f64>,
    /// fraction of the period above the threshold
    pub duty: Option<f64>,
    pub ok: bool,
    /// a sample touched ADC code 0 or 255
    pub clip: bool,
}

#[derive(Clone, Default, Debug)]
pub struct Live {
    pub ch: [ChLive; 2],
    /// lowest value of the main channel since the test was applied / reset, as of the last refresh
    pub hold: Option<f64>,
    hold_run: Option<f64>,
}

/// SI prefix letters of eng() -> Russian ones
fn ru_unit(u: &str) -> String {
    let mut it = u.chars();
    match it.next() {
        Some('G') => format!("Г{}", it.as_str()),
        Some('M') => format!("М{}", it.as_str()),
        Some('k') => format!("к{}", it.as_str()),
        Some('m') => format!("м{}", it.as_str()),
        Some('u') => format!("мк{}", it.as_str()),
        Some('n') => format!("н{}", it.as_str()),
        _ => u.to_string(),
    }
}

/// value with a Russian unit, e.g. ru(0.0123, "В") = "12.3мВ"
pub fn ru(v: f64, unit: &str) -> String {
    let (s, u) = eng(v, unit);
    format!("{}{}", trimz(&s), ru_unit(&u))
}

impl Ui {
    /// (x, y, w, h, tappable) of every widget of the «Авто» screen, for the hit-test checks
    pub fn auto_boxes(&self) -> Vec<(i32, i32, i32, i32, bool)> {
        self.autow.iter().map(|b| (b.x, b.y, b.w, b.h, b.act.is_some())).collect()
    }

    pub(super) fn cur_test(&self) -> Option<&'static AutoTest> {
        usize::try_from(self.s.atest).ok().and_then(|i| CATALOG.get(i))
    }

    /// name, value text and colour of one live number
    fn num_cell(&self, n: Num, t: &AutoTest) -> (&'static str, String, u32) {
        let lv = &self.live;
        let m = &lv.ch[t.main];
        let none = "---".to_string();
        let mut colr = self.col.txt;
        let (name, val) = match n {
            Num::Vpp => ("Размах", if m.ok { ru(m.vpp, "В") } else { none }),
            Num::Vmin => ("Мин", if m.ok { ru(m.vmin, "В") } else { none }),
            Num::Vmax => ("Макс", if m.ok { ru(m.vmax, "В") } else { none }),
            Num::Mean => ("Средн", if m.ok { ru(m.mean, "В") } else { none }),
            Num::Freq => ("Частота", m.freq.map(|f| ru(f, "Гц")).unwrap_or(none)),
            Num::Freq2 => {
                colr = self.col.c2;
                ("Част.К2", lv.ch[1].freq.map(|f| ru(f, "Гц")).unwrap_or(none))
            }
            Num::Duty => ("Скваж", m.duty.map(|d| format!("{:.1}%", self.duty_of(t, d) * 100.0)).unwrap_or(none)),
            Num::Width => (
                "Импульс",
                match (m.freq, m.duty) {
                    (Some(f), Some(d)) if f > 0.0 => ru(self.duty_of(t, d) / f, "с"),
                    _ => none,
                },
            ),
            Num::Rpm => (
                "об/мин",
                m.freq.and_then(|f| auto::rpm_from_freq(f, self.s.teeth, self.s.miss)).map(|r| format!("{:.0}", r)).unwrap_or(none),
            ),
            Num::Hold => match lv.hold {
                Some(h) => {
                    let k = if self.s.volt == 24 { 2.0 } else { 1.0 };
                    if h < 9.0 * k {
                        colr = self.col.red;
                    } else if h < 9.6 * k {
                        colr = self.col.warn;
                    }
                    ("Просад", ru(h, "В"))
                }
                None => ("Просад", none),
            },
        };
        (name, val, colr)
    }

    /// verdict of the current test from the live numbers (None = only the «норма» text)
    pub(super) fn cur_verdict(&self) -> Option<(auto::Lvl, String)> {
        let t = self.cur_test()?;
        let m = &self.live.ch[t.main];
        if !m.ok {
            return None;
        }
        let v = auto::VIn { vmin: m.vmin, vmax: m.vmax, vpp: m.vpp, mean: m.mean, freq: m.freq, hold: self.live.hold, clip: m.clip };
        auto::verdict(t, self.s.volt, self.s.rear, &v)
    }

    fn duty_of(&self, t: &AutoTest, high: f64) -> f64 {
        if t.low {
            1.0 - high
        } else {
            high
        }
    }

    /// one-line summary of what the test programmed
    fn settings_line(t: &AutoTest) -> String {
        let mut s = String::new();
        for (i, c) in t.ch.iter().enumerate() {
            if let Some(c) = c {
                s += &format!("К{}:{} {}/д ", i + 1, if c.cpl == 1 { "AC" } else { "DC" }, ru(c.vdiv, "В"));
            }
        }
        s += &format!("{}/д синх К{} {}{}", ru(t.tdiv, "с"), t.src + 1, if t.fall { "↓" } else { "↑" }, ru(t.lvl_v, "В"));
        s
    }

    pub(super) fn build_auto_widgets(&mut self) {
        let mut v: Vec<Widget> = vec![];
        // the same status line as the scope screen
        if let Some(b) = self.alw.iter().find(|b| b.y == 0 && b.w == 800) {
            v.push(b.clone());
        }
        // test list
        for i in 0..ROWS {
            let mut b = Widget::new(LX, LY + i as i32 * LP, LW, LH);
            b.key = Some(Arc::new(move |u: &Ui| {
                let idx = u.a_page * ROWS + i;
                format!("{}|{}", idx, (idx as i32 == u.s.atest) as u8)
            }));
            b.paint = Some(Arc::new(move |u: &mut Ui, r| {
                let idx = u.a_page * ROWS + i;
                match CATALOG.get(idx) {
                    Some(t) => {
                        let (bg, fg, bd) = u.sty(if idx as i32 == u.s.atest { "s" } else { "n" });
                        u.fbs.fillrect(r.0, r.1, r.2, r.3, bd);
                        u.fbs.fillrect(r.0 + 2, r.1 + 2, r.2 - 4, r.3 - 4, bg);
                        u.font.text(&mut u.fbs, r.0 + 10, r.1 + 9, t.name, fg, bg, 2);
                    }
                    None => {
                        let bg = u.col.bg;
                        u.fbs.fillrect(r.0, r.1, r.2, r.3, bg);
                    }
                }
            }));
            b.act = Some(ac(move |u| {
                let idx = u.a_page * ROWS + i;
                if idx < CATALOG.len() {
                    u.apply_test(idx);
                }
            }));
            v.push(b);
        }
        // paging and screen switch
        let pages = (CATALOG.len() + ROWS - 1) / ROWS;
        let mut b = Widget::new(LX, BY, 90, BHT);
        b.lab = Some(lb(|_| ("<".into(), "n")));
        b.act = Some(ac(|u| {
            if u.a_page > 0 {
                u.a_page -= 1;
            }
        }));
        v.push(b);
        let mut b = Widget::new(LX + 94, BY, 100, BHT);
        b.lab = Some(lb(move |u| (format!("{}/{}", u.a_page + 1, pages), "d")));
        v.push(b);
        let mut b = Widget::new(LX + 198, BY, 90, BHT);
        b.lab = Some(lb(|_| (">".into(), "n")));
        b.act = Some(ac(move |u| {
            if u.a_page + 1 < pages {
                u.a_page += 1;
            }
        }));
        v.push(b);
        let mut b = Widget::new(LX + 292, BY, 102, BHT);
        b.lab = Some(lb(|_| ("Осц.".into(), "s")));
        b.act = Some(ac(|u| u.leave_auto()));
        v.push(b);

        // test description
        let mut b = Widget::new(IX, LY, IW, 236);
        b.key = Some(Arc::new(|u: &Ui| format!("{}|{}|{}|{:?}", u.s.atest, u.s.volt, u.s.rear as u8, u.cur_verdict())));
        b.paint = Some(Arc::new(|u: &mut Ui, r| {
            let (p2, bd, txt, dim, grn) = (u.col.panel2, u.col.border, u.col.txt, u.col.dim, u.col.grn);
            u.fbs.fillrect(r.0, r.1, r.2, r.3, bd);
            u.fbs.fillrect(r.0 + 1, r.1 + 1, r.2 - 2, r.3 - 2, p2);
            match u.cur_test() {
                None => {
                    u.font.text(&mut u.fbs, r.0 + 8, r.1 + 10, "Выберите тест слева", txt, p2, 2);
                    u.font.text(&mut u.fbs, r.0 + 8, r.1 + 50, "Настройки осциллографа выставятся", dim, p2, 1);
                    u.font.text(&mut u.fbs, r.0 + 8, r.1 + 68, "сами. Кнопка Осц. - обычный экран.", dim, p2, 1);
                }
                Some(t) => {
                    u.font.text(&mut u.fbs, r.0 + 8, r.1 + 6, t.name, txt, p2, 2);
                    u.font.text(&mut u.fbs, r.0 + 4, r.1 + 42, &Ui::settings_line(t), dim, p2, 1);
                    for (i, l) in auto::wrap(t.hint, 49).iter().take(5).enumerate() {
                        u.font.text(&mut u.fbs, r.0 + 4, r.1 + 64 + i as i32 * 16, l, txt, p2, 1);
                    }
                    for (i, l) in auto::wrap(&format!("Норма: {}", t.norm), 49).iter().take(3).enumerate() {
                        u.font.text(&mut u.fbs, r.0 + 4, r.1 + 150 + i as i32 * 16, l, grn, p2, 1);
                    }
                    if let Some((lv, tx)) = u.cur_verdict() {
                        let c = match lv {
                            auto::Lvl::Ok => grn,
                            auto::Lvl::Warn => u.col.warn,
                            auto::Lvl::Bad => u.col.red,
                        };
                        for (i, l) in auto::wrap(&tx, 49).iter().take(2).enumerate() {
                            u.font.text(&mut u.fbs, r.0 + 4, r.1 + 202 + i as i32 * 16, l, c, p2, 1);
                        }
                    }
                }
            }
        }));
        v.push(b);

        // live numbers, 2 columns x 3 rows
        for i in 0..6usize {
            let (cx, cy) = (IX + (i as i32 % 2) * 200, NY + (i as i32 / 2) * NP);
            let mut b = Widget::new(cx, cy, 194, NP - 2);
            b.key = Some(Arc::new(move |u: &Ui| match u.cur_test() {
                Some(t) => {
                    let (n, v, _) = u.num_cell(t.nums[i], t);
                    format!("{}|{}|{}", u.s.atest, n, v)
                }
                None => String::from("-"),
            }));
            b.paint = Some(Arc::new(move |u: &mut Ui, r| {
                let (p2, bd, dim) = (u.col.panel2, u.col.border, u.col.dim);
                u.fbs.fillrect(r.0, r.1, r.2, r.3, bd);
                u.fbs.fillrect(r.0 + 1, r.1 + 1, r.2 - 2, r.3 - 2, p2);
                if let Some(t) = u.cur_test() {
                    let (n, val, colr) = u.num_cell(t.nums[i], t);
                    u.font.text(&mut u.fbs, r.0 + 4, r.1 + 14, n, dim, p2, 1);
                    let w = super::gfx::Font::cw(&val) * 16;
                    u.font.text(&mut u.fbs, r.0 + r.2 - 6 - w, r.1 + 6, &val, colr, p2, 2);
                }
            }));
            v.push(b);
        }

        // actions
        let mut b = Widget::new(IX, BY, 190, BHT);
        b.lab = Some(lb(|_| ("Сброс".into(), "n")));
        b.act = Some(ac(|u| {
            if u.s.atest >= 0 {
                u.apply_test(u.s.atest as usize);
            }
        }));
        v.push(b);
        let mut b = Widget::new(IX + 198, BY, 196, BHT);
        b.lab = Some(lb(|u| match u.cur_test() {
            Some(t) if t.crank => (format!("Диск {}-{}", u.s.teeth, u.s.miss), "n"),
            Some(t) if t.v24 => (format!("Сеть {} В", u.s.volt), "n"),
            Some(t) if t.name.starts_with("Лямбда") => ((if u.s.rear { "Зонд задний" } else { "Зонд передний" }).to_string(), "n"),
            _ => (String::new(), "d"),
        }));
        b.act = Some(ac(|u| {
            match u.cur_test() {
                Some(t) if t.crank => {
                    let (t, m) = auto::next_wheel(u.s.teeth, u.s.miss);
                    u.s.teeth = t;
                    u.s.miss = m;
                    u.mark(Grp::None);
                }
                Some(t) if t.v24 => {
                    u.s.volt = if u.s.volt == 24 { 12 } else { 24 };
                    // the profile changes volts/div and the trigger level: program the test again
                    u.apply_test(u.s.atest as usize);
                }
                Some(t) if t.name.starts_with("Лямбда") => {
                    u.s.rear = !u.s.rear;
                    u.mark(Grp::None);
                }
                _ => {}
            }
        }));
        v.push(b);
        self.autow = v;
    }

    /// apply test `idx` through the same dirty groups the menu widgets use
    pub(super) fn apply_test(&mut self, idx: usize) {
        let t = &CATALOG[idx];
        auto::apply(&mut self.s, t);
        self.s.atest = idx as i32;
        self.asu.on = false;
        self.arm_req = true;
        self.mark(Grp::Fe);
        self.mark(Grp::Tb);
        self.mark(Grp::Trg);
        self.reset_live();
    }

    pub(super) fn reset_live(&mut self) {
        self.live = Live::default();
        self.st = [None, None];
        self.a_skip = 3;
        self.a_last = 0.0;
        self.wdirty = true;
    }

    pub(super) fn enter_auto(&mut self) {
        self.auto_scr = true;
        self.pvalid = false; // the whole screen is repainted: the next grid frame must be a full blit
        let (bg, w, h) = (self.col.bg, self.w, self.h);
        self.fbs.fillrect(0, 0, w, h, bg);
        // show the page that holds the chosen test
        if self.s.atest >= 0 {
            self.a_page = self.s.atest as usize / ROWS;
        }
        let mut wl = self.autow.clone();
        for b in wl.iter_mut() {
            b.last = None;
        }
        self.wl = wl;
        self.reset_live();
        self.pgsw = false;
        self.drag = None;
        self.rep = None;
    }

    pub(super) fn leave_auto(&mut self) {
        self.auto_scr = false;
        self.pvalid = false; // the auto screen overwrote the grid area: the incremental diff would leave it blank
        let (bg, w, h) = (self.col.bg, self.w, self.h);
        self.fbs.fillrect(0, 0, w, h, bg);
        self.set_page();
        self.redraw = true;
        self.wreset = true;
        self.drag = None;
        self.rep = None;
    }

    /// once per new frame while the «Авто» screen is shown: measurements at <= 4 Hz
    pub(super) fn auto_frame(&mut self, tm: f64) {
        let t = match self.cur_test() {
            Some(t) => t,
            None => return,
        };
        // frames grabbed before a pending change reached the hardware belong to the old setup
        if self.d.fe || self.d.tb || self.d.trg {
            self.a_skip = 3;
            return;
        }
        if self.a_skip > 0 {
            self.a_skip -= 1;
            return;
        }
        for c in 0..2 {
            if self.s.ch[c].on {
                self.calc_stats(c);
            } else {
                self.st[c] = None;
            }
        }
        // lowest voltage is tracked on every frame so a short cranking dip is not missed
        if let Some(st) = &self.st[t.main] {
            let m = st.vmin;
            self.live.hold_run = Some(self.live.hold_run.map_or(m, |h| h.min(m)));
        }
        if tm - self.a_last < LIVE_S {
            return;
        }
        self.a_last = tm;
        let n = self.f_n;
        for c in 0..2 {
            let ch = &self.s.ch[c];
            let mut l = ChLive::default();
            if let (true, Some(st)) = (ch.on, &self.st[c]) {
                l.ok = true;
                l.clip = st.clip;
                l.vpp = st.vpp;
                l.vmin = st.vmin;
                l.vmax = st.vmax;
                l.mean = st.dc;
                if n >= 16 && self.fr.len() >= (c + 1) * n {
                    let k = phys::vdiv(ch.ri) * ch.probe as f64 / self.cpd(c);
                    let thr = if c == t.src { Some(auto::thr_code(t, self.zero[c], k)) } else { None };
                    let (f, d) = auto::edge_stats(&self.fr[c * n..(c + 1) * n], self.fsr, thr);
                    l.freq = f;
                    l.duty = d;
                }
            }
            self.live.ch[c] = l;
        }
        self.live.hold = self.live.hold_run;
        self.wdirty = true;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn russian_units() {
        assert_eq!(ru(0.0123, "В"), "12.3мВ");
        assert_eq!(ru(2.5, "В"), "2.5В");
        assert_eq!(ru(1500.0, "Гц"), "1.5кГц");
        assert_eq!(ru(0.0000025, "с"), "2.5мкс");
        assert_eq!(ru(2.0e6, "Гц"), "2МГц");
        assert_eq!(ru(0.0, "В"), "0В");
    }

    #[test]
    fn settings_line_fits_the_panel() {
        for t in CATALOG {
            let s = Ui::settings_line(t);
            assert!(s.chars().count() <= 49, "{}: {}", t.name, s);
        }
    }
}
