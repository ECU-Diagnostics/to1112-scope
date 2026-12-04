//! «Авто»: car-diagnostics test catalogue for the on-device UI (port of the essentials of web/autopanel.js CATALOG)
//! and the pure helpers behind the page (settings application, rpm, edge statistics, text wrapping).
//! No hardware or drawing here; the screen itself is in autoscr.rs.
//!
//! Not ported on purpose: coil primary (needs a x100 probe, the device only knows x1/x10) and coil secondary
//! (needs the web «Зажигание» panel). Time/div is limited to the device list (5 ns..200 ms), so the 0.5 s/div
//! "roll" tests of the web use 200 ms/div here.

use super::phys::{self, NVR};
use super::store::{Mode, Settings};

#[derive(Clone, Copy, Debug)]
pub struct ChSet {
    /// 0 = DC, 1 = AC
    pub cpl: i32,
    /// on-screen volts per division (already multiplied by the probe), as in the web catalogue
    pub vdiv: f64,
    /// 1 or 10
    pub probe: i32,
    /// position of the 0 V line in divisions from the centre (positive = up)
    pub off: f64,
}

const fn ch(cpl: i32, vdiv: f64, probe: i32, off: f64) -> Option<ChSet> {
    Some(ChSet { cpl, vdiv, probe, off })
}

/// one live number on the page
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Num {
    Vpp,
    Vmin,
    Vmax,
    Mean,
    Freq,
    /// frequency of channel 2
    Freq2,
    Duty,
    /// pulse width = duty / freq
    Width,
    Rpm,
    /// lowest voltage since the test was applied / reset (battery cranking)
    Hold,
}

#[derive(Clone, Copy, Debug)]
pub struct AutoTest {
    pub name: &'static str,
    pub ch: [Option<ChSet>; 2],
    /// seconds per division, must be in phys::td()
    pub tdiv: f64,
    pub src: usize,
    pub fall: bool,
    /// trigger level in volts (on screen, i.e. with the probe applied)
    pub lvl_v: f64,
    /// channel whose numbers lead (0/1)
    pub main: usize,
    /// duty/width measure the LOW part (low-side driven loads: injector, PWM valve)
    pub low: bool,
    /// crank wheel: show rpm from freq, offer the wheel selector
    pub crank: bool,
    /// the web `v24` flag: with the 24 V network profile the scale and the trigger level are doubled
    pub v24: bool,
    pub hint: &'static str,
    pub norm: &'static str,
    pub nums: [Num; 6],
}

use Num::*;

pub const CATALOG: &[AutoTest] = &[
    AutoTest {
        name: "ДПКВ индуктивный",
        ch: [ch(1, 2.0, 1, 0.0), None],
        tdiv: 0.05,
        src: 0,
        fall: false,
        lvl_v: 0.0,
        main: 0,
        low: false,
        crank: true,
        v24: false,        hint: "Щуп x1 на сигнальный провод, земля на массу кузова. Синус растёт с оборотами. Крутите стартером.",
        norm: "На пуске 0,5-2 В размах. Пропуск 1-2 зубьев на оборот (60-2, 36-1). Дрожание зубьев < 5%.",
        nums: [Rpm, Freq, Vpp, Vmax, Vmin, Mean],
    },
    AutoTest {
        name: "ДПКВ Холл",
        ch: [ch(0, 5.0, 1, -2.5), None],
        tdiv: 0.05,
        src: 0,
        fall: false,
        lvl_v: 2.5,
        main: 0,
        low: false,
        crank: true,
        v24: false,        hint: "Сигнальный провод датчика Холла, питание датчика подключено. Щуп x1, земля на массу.",
        norm: "Чистый прямоугольник 0 / 5 В (или 12 В), фронты без дребезга. Пропуск зубьев раз за оборот.",
        nums: [Rpm, Freq, Duty, Vmax, Vmin, Vpp],
    },
    AutoTest {
        name: "ДПКВ + ДПРВ (2 канала)",
        ch: [ch(0, 5.0, 1, -3.5), ch(0, 5.0, 1, 0.5)],
        tdiv: 0.05,
        src: 0,
        fall: false,
        lvl_v: 2.5,
        main: 0,
        low: false,
        crank: true,
        v24: false,        hint: "CH1 - ДПКВ, CH2 - ДПРВ (Холл 5 В). Земли обоих щупов на массу. Метка ДПРВ должна попадать в одно место относительно пропуска.",
        norm: "Положение метки ДПРВ стабильно от оборота к обороту (разброс < 1-2 град.). Уход - растянута цепь/ремень ГРМ.",
        nums: [Rpm, Freq, Freq2, Vpp, Duty, Vmax],
    },
    AutoTest {
        name: "ДПРВ Холл",
        ch: [ch(0, 5.0, 1, -2.5), None],
        tdiv: 0.05,
        src: 0,
        fall: false,
        lvl_v: 2.5,
        main: 0,
        low: false,
        crank: false,
        v24: false,        hint: "Сигнальный провод ДПРВ (Холл). Щуп x1, земля на массу. Прокрутите стартером или заведите.",
        norm: "Прямоугольник 0 / 5 В (или 12 В). Один период на 2 оборота коленвала, ровные фронты, скважность стабильна.",
        nums: [Freq, Duty, Vmax, Vmin, Vpp, Mean],
    },
    AutoTest {
        name: "ДМРВ / ДАД",
        ch: [ch(0, 2.0, 1, -2.0), None],
        tdiv: 0.05,
        src: 0,
        fall: false,
        lvl_v: 2.5,
        main: 0,
        low: false,
        crank: false,
        v24: false,        hint: "Сигнал ДМРВ/ДАД. Аналоговый: смотрите напряжение; частотный: частоту. Щуп x1, земля на массу. Подгазуйте.",
        norm: "ДМРВ на ХХ 1,0-1,5 В, плавно растёт с газом. ДАД ~1 В на ХХ, ~4 В при открытой дроссельной. Ступеньки - плохой датчик.",
        nums: [Mean, Vmin, Vmax, Vpp, Freq, Duty],
    },
    AutoTest {
        name: "ДПДЗ (дроссель)",
        ch: [ch(0, 2.0, 1, -2.0), None],
        tdiv: 0.2,
        src: 0,
        fall: false,
        lvl_v: 2.0,
        main: 0,
        low: false,
        crank: false,
        v24: false,        hint: "Сигнал ДПДЗ, зажигание включено. Плавно нажмите педаль газа до упора и отпустите.",
        norm: "От 0,4-0,7 В (закрыт) до 4,0-4,7 В (открыт), плавно, без выбросов и провалов.",
        nums: [Mean, Vmin, Vmax, Vpp, Freq, Duty],
    },
    AutoTest {
        name: "Лямбда-зонд (цирконий)",
        ch: [ch(0, 0.5, 1, -2.0), None],
        tdiv: 0.2,
        src: 0,
        fall: false,
        lvl_v: 0.45,
        main: 0,
        low: false,
        crank: false,
        v24: false,        hint: "Сигнальный провод зонда (не нагреватель!). Прогрейте двигатель, держите ~2000 об/мин.",
        norm: "Размах 0,1-0,9 В, не меньше 1 переключения в секунду, фронт < 100-120 мс. Вялый зонд - на замену.",
        nums: [Vmin, Vmax, Vpp, Mean, Freq, Duty],
    },
    AutoTest {
        name: "Датчик детонации",
        ch: [ch(1, 0.2, 1, 0.0), None],
        tdiv: 0.05,
        src: 0,
        fall: false,
        lvl_v: 0.1,
        main: 0,
        low: false,
        crank: false,
        v24: false,        hint: "Сигнальный провод датчика детонации. Щуп x1. Мягко постучите по блоку рядом с датчиком.",
        norm: "На ХХ тихая линия (десятки мВ), при стуке всплеск сотни мВ - единицы вольт. Нет реакции - обрыв или датчик.",
        nums: [Vpp, Vmax, Vmin, Freq, Mean, Duty],
    },
    AutoTest {
        name: "Форсунка (напряжение)",
        ch: [ch(0, 20.0, 10, -3.0), None],
        tdiv: 2e-3,
        src: 0,
        fall: true,
        lvl_v: 6.0,
        main: 0,
        low: true,
        crank: false,
        v24: true,        hint: "Щуп x10 на минусовой (управляемый) провод форсунки, земля на массу. Выброс отсечки до 60-80 В: только x10, не x1! Окно +-80 В; дизель/GDI и 24 В - кнопка Сеть 24 В.",
        norm: "ХХ: импульс 2-4 мс, шире при газе. Пик отсечки 40-80 В. Нет пика - обрыв катушки или драйвера.",
        nums: [Width, Freq, Vmax, Duty, Vmin, Mean],
    },
    AutoTest {
        name: "Форсунка (ток, клещи)",
        ch: [ch(0, 0.2, 1, -2.0), None],
        tdiv: 2e-3,
        src: 0,
        fall: false,
        lvl_v: 0.1,
        main: 0,
        low: false,
        crank: false,
        v24: false,        hint: "Токовые клещи на провод форсунки в CH1 (10 или 100 мВ/А по прибору). Клещи обнулить заранее.",
        norm: "Пик 3-4 А (высокоомные ~1 А) за 1 мс, затем удержание 1-2 А. Ровная ступенька без провалов.",
        nums: [Vmax, Width, Freq, Vpp, Mean, Duty],
    },
    AutoTest {
        name: "Клапан ШИМ / РХХ",
        ch: [ch(0, 5.0, 10, -3.0), None],
        tdiv: 5e-3,
        src: 0,
        fall: true,
        lvl_v: 6.0,
        main: 0,
        low: true,
        crank: false,
        v24: true,        hint: "Минусовой (управляемый) провод клапана, щуп x10 из-за выброса, земля на массу.",
        norm: "Частота 30-300 Гц (по клапану), скважность меняется с нагрузкой (РХХ ~30-50% на ХХ). Чистые фронты, выброс есть.",
        nums: [Duty, Freq, Width, Vmax, Vmin, Mean],
    },
    AutoTest {
        name: "АКБ при пуске",
        ch: [ch(0, 5.0, 1, -3.0), None],
        tdiv: 0.2,
        src: 0,
        fall: true,
        lvl_v: 10.0,
        main: 0,
        low: false,
        crank: false,
        v24: true,        hint: "Щуп x1 на клеммы АКБ (плюс - сигнал, минус - земля). Окно +-20 В, 24 В - кнопка Сеть. Сброс и прокрутите стартер 3-5 с.",
        norm: "Покой 12,4-12,8 В. На пуске не ниже 9,6 В (лето) / 9,0 В (зима). Ниже - слабая АКБ, клеммы или стартер.",
        nums: [Hold, Vmin, Vmax, Mean, Vpp, Freq],
    },
    AutoTest {
        name: "Компрессия (ток старт.)",
        ch: [ch(1, 0.1, 1, 0.0), None],
        tdiv: 0.2,
        src: 0,
        fall: false,
        lvl_v: 0.0,
        main: 0,
        low: false,
        crank: false,
        v24: false,        hint: "Клещи 1-10 мВ/А (на 100 мВ/А ток 100-300 А не влезет) на плюс стартера в CH1, канал в AC. Отключите зажигание/топливо, дроссель открыт, крутите 3-5 с.",
        norm: "Пики тока по цилиндрам одинаковы (+-10%). Низкий пик - хуже компрессия в этом цилиндре.",
        nums: [Vmax, Vmin, Mean, Vpp, Freq, Duty],
    },
    AutoTest {
        name: "Генератор (пульсации)",
        ch: [ch(0, 5.0, 1, -2.5), None],
        tdiv: 5e-3,
        src: 0,
        fall: false,
        lvl_v: 14.0,
        main: 0,
        low: false,
        crank: false,
        v24: true,        hint: "Щуп x1 на клеммы АКБ при работе двигателя 2000-2500 об/мин, включите ближний свет. Канал DC 5 В/дел, грубо. 24 В - Сеть.",
        norm: "13,8-14,7 В, пульсации < 0,5 В размах. Ровные провалы-зубцы - пробит диод выпрямителя.",
        nums: [Mean, Vpp, Vmax, Vmin, Freq, Duty],
    },
    AutoTest {
        name: "CAN, 2 провода",
        ch: [ch(0, 1.0, 1, -2.0), ch(0, 1.0, 1, -2.0)],
        tdiv: 1e-4,
        src: 0,
        fall: false,
        lvl_v: 3.0,
        main: 0,
        low: false,
        crank: false,
        v24: false,        hint: "CH1 - CAN_H (OBD-II конт. 6), CH2 - CAN_L (конт. 14), земли на массу (конт. 4/5).",
        norm: "CAN_H 2,5 -> 3,5 В, CAN_L 2,5 -> 1,5 В, разность ~2 В (доминанта) и ~0 В (рецессив). Без обрывов.",
        nums: [Vmax, Vmin, Vpp, Mean, Freq, Freq2],
    },
    AutoTest {
        name: "LIN",
        ch: [ch(0, 5.0, 1, -2.5), None],
        tdiv: 1e-3,
        src: 0,
        fall: true,
        lvl_v: 6.0,
        main: 0,
        low: false,
        crank: false,
        v24: true,        hint: "Сигнальный провод LIN (одиночный, уровни 12 В), щуп x1, земля на массу.",
        norm: "Рецессив ~ напряжению АКБ, доминанта < 20% от него. Скорость 9,6 / 19,2 кбит/с.",
        nums: [Vmax, Vmin, Freq, Duty, Mean, Vpp],
    },
];

/// crank wheels offered by the selector: (teeth including missing, missing)
pub const WHEELS: [(i32, i32); 5] = [(60, 2), (36, 1), (36, 2), (30, 2), (24, 0)];

pub fn next_wheel(teeth: i32, miss: i32) -> (i32, i32) {
    match WHEELS.iter().position(|&w| w == (teeth, miss)) {
        Some(i) => WHEELS[(i + 1) % WHEELS.len()],
        None => WHEELS[0],
    }
}

/// engine rpm from the tooth frequency of a crank wheel with `teeth` slots of which `miss` are missing
pub fn rpm_from_freq(freq: f64, teeth: i32, miss: i32) -> Option<f64> {
    let n = teeth - miss;
    if n <= 0 || miss < 0 || !freq.is_finite() || freq <= 0.0 {
        return None;
    }
    Some(freq * 60.0 / n as f64)
}

/// 1-based range index whose volts/div is closest (ratio) to `v`
pub fn ri_for(v: f64) -> i32 {
    let mut best = (f64::MAX, 1);
    for ri in 1..=NVR {
        let d = (phys::vdiv(ri) / v).ln().abs();
        if d < best.0 {
            best = (d, ri);
        }
    }
    best.1
}

/// 1-based time/div index closest to `t`
pub fn ti_for(t: f64) -> i32 {
    let mut best = (f64::MAX, 1);
    for (i, &x) in phys::td().iter().enumerate() {
        let d = (x / t).ln().abs();
        if d < best.0 {
            best = (d, i as i32 + 1);
        }
    }
    best.1
}

/// on-screen volts/div ladder for a probe (the web `VDIV_BASE` times the probe)
fn ladder(probe: i32) -> Vec<f64> {
    (1..=NVR).map(|ri| phys::vdiv(ri) * probe as f64).collect()
}

/// channel settings of test `t` for the on-board network `volt` (12 or 24 V): as in the web `forProfile`,
/// tests flagged v24 get the nearest ladder step >= 2x volts/div and a doubled trigger level
pub fn profile(t: &AutoTest, volt: i32) -> ([Option<ChSet>; 2], f64) {
    let mut chs = t.ch;
    if volt != 24 || !t.v24 {
        return (chs, t.lvl_v);
    }
    for c in chs.iter_mut().flatten() {
        let lad = ladder(c.probe);
        let want = c.vdiv * 2.0 * 0.999;
        c.vdiv = lad.iter().copied().find(|&v| v >= want).unwrap_or(*lad.last().unwrap());
    }
    (chs, t.lvl_v * 2.0)
}

/// Put a test's front end, timebase and trigger into the settings (the caller marks Fe/Tb/Trg dirty).
/// The network profile is `s.volt`.
pub fn apply(s: &mut Settings, t: &AutoTest) {
    let (chs, lvl_v) = profile(t, s.volt);
    for c in 0..2 {
        match chs[c] {
            Some(cs) => {
                let h = &mut s.ch[c];
                h.on = true;
                h.cpl = cs.cpl;
                h.bw = false;
                h.probe = cs.probe;
                h.ri = ri_for(cs.vdiv / cs.probe as f64);
                h.off = cs.off;
            }
            None => s.ch[c].on = false,
        }
    }
    s.ti = ti_for(t.tdiv);
    s.hoff = 0.0;
    s.run = true;
    s.sel = t.main + 1;
    s.trig.src = t.src as i32;
    s.trig.fall = t.fall;
    s.trig.mode = Mode::Auto;
    // trigger level in divisions from the screen centre = position of 0 V + volts / (volts per division)
    let off = chs[t.src].map(|c| c.off).unwrap_or(0.0);
    let vd = chs[t.src].map(|c| c.vdiv).unwrap_or(1.0);
    s.trig.lvl = ((off + lvl_v / vd) * 50.0).round() / 50.0;
    s.norm();
}

/// verdict severity
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Lvl {
    Ok,
    Warn,
    Bad,
}

/// the numbers of the main channel a verdict is made of
#[derive(Clone, Copy, Debug, Default)]
pub struct VIn {
    pub vmin: f64,
    pub vmax: f64,
    pub vpp: f64,
    pub mean: f64,
    pub freq: Option<f64>,
    /// lowest value since the test was applied (cranking dip)
    pub hold: Option<f64>,
    /// the signal touches ADC code 0 or 255
    pub clip: bool,
}

pub const CLIP_TEXT: &str = "сигнал обрезан (уперся в коды 0/255) - увеличьте В/дел, числа и вердикт недостоверны";

fn comma(v: f64, d: usize) -> String {
    format!("{:.*}", d, v).replace('.', ",")
}

/// short verdict of a test (the on-device part of web `judge`; the heavy analyzers stay in the web).
/// `volt` = 12/24 network, `rear` = lambda probe after the catalyst. None = nothing to say beyond the «норма».
pub fn verdict(t: &AutoTest, volt: i32, rear: bool, v: &VIn) -> Option<(Lvl, String)> {
    let k = if volt == 24 && t.v24 { 2.0 } else { 1.0 };
    if v.clip {
        return Some((Lvl::Warn, CLIP_TEXT.to_string()));
    }
    let freq = v.freq.unwrap_or(0.0);
    let ok = || Some((Lvl::Ok, "норма".to_string()));
    match t.name {
        "АКБ при пуске" => {
            let m = v.hold.unwrap_or(v.vmin);
            if m < 9.0 * k {
                Some((Lvl::Bad, format!("просадка ниже {} В - АКБ/клеммы/стартер", comma(9.0 * k, 1))))
            } else if m < 9.6 * k {
                Some((Lvl::Warn, format!("просадка ниже {} В", comma(9.6 * k, 1))))
            } else {
                ok()
            }
        }
        "Генератор (пульсации)" => {
            let rng = format!("{}-{} В", comma(13.8 * k, 1), comma(14.7 * k, 1));
            if v.mean < 13.0 * k || v.mean > 15.0 * k {
                Some((Lvl::Bad, format!("напряжение вне {}", rng)))
            } else if v.mean < 13.8 * k || v.mean > 14.7 * k {
                Some((Lvl::Warn, format!("напряжение чуть вне {}", rng)))
            } else if v.vpp >= 0.5 * k {
                Some((Lvl::Warn, format!("пульсации >= {} В", comma(0.5 * k, 1))))
            } else {
                ok()
            }
        }
        "Лямбда-зонд (цирконий)" => {
            if rear {
                // after the catalyst: nearly flat ~0.5-0.7 V, slow wobble; switching like the front probe = dead catalyst
                if v.vmax < 0.2 {
                    Some((Lvl::Bad, "нет сигнала заднего зонда (< 0,2 В) - обрыв/холодный зонд".to_string()))
                } else if freq >= 1.0 && v.vpp >= 0.5 {
                    Some((Lvl::Warn, "задний зонд переключается как передний - катализатор потерял емкость".to_string()))
                } else {
                    Some((Lvl::Ok, "задний зонд: ровный сигнал без частых переключений - норма".to_string()))
                }
            } else if v.vpp < 0.3 {
                let t = if v.mean > 0.6 {
                    "зонд завис на богатой смеси (высокий уровень без переключений)"
                } else if v.mean < 0.3 {
                    "зонд завис на бедной смеси (низкий уровень без переключений)"
                } else {
                    "зонд не переключается (мертвый/холодный)"
                };
                Some((Lvl::Bad, t.to_string()))
            } else if freq < 1.0 {
                Some((Lvl::Warn, "переключений < 1 в секунду".to_string()))
            } else if v.vmin > 0.2 || v.vmax < 0.7 {
                Some((Lvl::Warn, "размах уже 0,1-0,9 В".to_string()))
            } else {
                ok()
            }
        }
        "Форсунка (напряжение)" => {
            if v.freq.is_none() {
                None
            } else if v.vmax < 30.0 * k {
                Some((Lvl::Bad, format!("пик отсечки < {} В - проверьте катушку форсунки/драйвер", 30.0 * k)))
            } else if v.vmax < 35.0 * k || v.vmax > 90.0 * k {
                Some((Lvl::Warn, format!("пик отсечки вне {}-{} В", 35.0 * k, 90.0 * k)))
            } else {
                ok()
            }
        }
        _ => None,
    }
}

/// ADC code of the trigger level of test `t` (`zero` = code of 0 V, `k` = volts per ADC code)
pub fn thr_code(t: &AutoTest, zero: f64, k: f64) -> f64 {
    zero + t.lvl_v / k
}

/// (frequency, high fraction) of an 8-bit trace from rising crossings of a hysteresis band around `thr`
/// (falls back to the mid level when `thr` is not inside the signal). Needs >= 2 rising edges.
pub fn edge_stats(buf: &[u8], sr: f64, thr: Option<f64>) -> (Option<f64>, Option<f64>) {
    if buf.len() < 16 || !(sr > 0.0) {
        return (None, None);
    }
    let (mut mn, mut mx) = (255u8, 0u8);
    for &v in buf {
        mn = mn.min(v);
        mx = mx.max(v);
    }
    let (mn, mx) = (mn as f64, mx as f64);
    let range = mx - mn;
    if range < 4.0 {
        return (None, None);
    }
    let mut mid = (mn + mx) / 2.0;
    let mut h = (range / 4.0).max(2.0);
    if let Some(t) = thr {
        let h2 = (range / 8.0).max(1.5);
        if t > mn + h2 && t < mx - h2 {
            mid = t;
            h = h2;
        }
    }
    let (lo, hi) = (mid - h, mid + h);
    let mut state: Option<bool> = None;
    let (mut cn, mut first, mut last) = (0usize, 0usize, 0usize);
    let (mut hi_cnt, mut hi_at_last) = (0usize, 0usize);
    for (i, &v) in buf.iter().enumerate() {
        let v = v as f64;
        if v < lo {
            state = Some(false);
        } else if v > hi {
            if state == Some(false) {
                if cn == 0 {
                    first = i;
                    hi_cnt = 0;
                }
                last = i;
                cn += 1;
                hi_at_last = hi_cnt;
            }
            state = Some(true);
        }
        if cn > 0 && state == Some(true) {
            hi_cnt += 1;
        }
    }
    if cn < 2 || last <= first {
        return (None, None);
    }
    let span = (last - first) as f64;
    (Some((cn - 1) as f64 * sr / span), Some((hi_at_last as f64 / span).clamp(0.0, 1.0)))
}

/// greedy word wrap to `width` chars (counted in chars, not bytes); words longer than the width are split
pub fn wrap(text: &str, width: usize) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    let mut cur = String::new();
    let mut n = 0usize;
    for w in text.split_whitespace() {
        let mut w = w.to_string();
        let mut wl = w.chars().count();
        while wl > width {
            if n > 0 {
                out.push(std::mem::take(&mut cur));
                n = 0;
            }
            let head: String = w.chars().take(width).collect();
            out.push(head);
            w = w.chars().skip(width).collect();
            wl = w.chars().count();
        }
        if n > 0 && n + 1 + wl > width {
            out.push(std::mem::take(&mut cur));
            n = 0;
        }
        if n > 0 {
            cur.push(' ');
            n += 1;
        }
        cur.push_str(&w);
        n += wl;
    }
    if n > 0 {
        out.push(cur);
    }
    out
}

/// volts per ADC code of a channel (same formula as Ui::calc_stats); `cpd` = codes per division (Phys::cpd)
pub fn volts_per_code(vdiv_dev: f64, probe: i32, cpd: f64) -> f64 {
    vdiv_dev * probe as f64 / cpd
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalogue_is_valid() {
        assert!(CATALOG.len() >= 16);
        for t in CATALOG {
            assert!(t.name.chars().count() <= 23, "{} too long for the list", t.name);
            assert!(phys::td().iter().any(|&x| (x / t.tdiv - 1.0).abs() < 1e-6), "{} tdiv {}", t.name, t.tdiv);
            assert!(t.src < 2 && t.main < 2);
            assert!(t.ch[t.src].is_some() && t.ch[t.main].is_some(), "{}", t.name);
            for c in t.ch.iter().flatten() {
                assert!(c.probe == 1 || c.probe == 10);
                assert!(c.cpl == 0 || c.cpl == 1);
                let dev = c.vdiv / c.probe as f64;
                assert!(
                    (1..=NVR).any(|ri| (phys::vdiv(ri) / dev - 1.0).abs() < 1e-6),
                    "{}: vdiv {} (device {}) not on the ladder",
                    t.name,
                    c.vdiv,
                    dev
                );
                assert!(c.off.abs() <= 4.0);
            }
            let l = wrap(t.hint, 49);
            assert!(l.len() <= 5, "{}: hint {} lines", t.name, l.len());
            let n = wrap(&format!("Норма: {}", t.norm), 49);
            assert!(n.len() <= 4, "{}: norma {} lines", t.name, n.len());
            let mut s = Settings::defaults();
            apply(&mut s, t);
            assert!(s.trig.lvl.abs() <= 4.0, "{} trigger {} div", t.name, s.trig.lvl);
            let cs = t.ch[t.src].unwrap();
            assert!((s.trig.lvl - (cs.off + t.lvl_v / cs.vdiv)).abs() < 0.021, "{}", t.name);
            assert_eq!(phys::vdiv(s.ch[t.main].ri) * s.ch[t.main].probe as f64, t.ch[t.main].unwrap().vdiv);
            assert_eq!(s.ti, ti_for(t.tdiv));
            assert_eq!(s.sel, t.main + 1);
            assert!(s.ch[t.src].on);
        }
    }

    #[test]
    fn apply_switches_unused_channel_off() {
        let mut s = Settings::defaults();
        apply(&mut s, &CATALOG[0]);
        assert!(s.ch[0].on && !s.ch[1].on);
        assert_eq!(s.ch[0].cpl, 1);
        apply(&mut s, &CATALOG[2]);
        assert!(s.ch[0].on && s.ch[1].on);
    }

    #[test]
    fn rpm() {
        assert_eq!(rpm_from_freq(580.0, 60, 2), Some(600.0));
        assert_eq!(rpm_from_freq(35.0, 36, 1), Some(60.0));
        assert_eq!(rpm_from_freq(0.0, 60, 2), None);
        assert_eq!(rpm_from_freq(100.0, 2, 2), None);
        assert_eq!(next_wheel(60, 2), (36, 1));
        assert_eq!(next_wheel(24, 0), (60, 2));
        assert_eq!(next_wheel(7, 7), (60, 2));
    }

    #[test]
    fn edges_square_wave() {
        let sr = 1e5;
        let buf: Vec<u8> = (0..4000).map(|i| if i % 100 < 25 { 200u8 } else { 60u8 }).collect();
        let (f, d) = edge_stats(&buf, sr, None);
        assert!((f.unwrap() - 1000.0).abs() < 5.0, "{:?}", f);
        assert!((d.unwrap() - 0.25).abs() < 0.03, "{:?}", d);
        let (f, d) = edge_stats(&buf, sr, Some(130.0));
        assert!((f.unwrap() - 1000.0).abs() < 5.0);
        assert!((d.unwrap() - 0.25).abs() < 0.03);
        let (f, _) = edge_stats(&buf, sr, Some(5.0));
        assert!((f.unwrap() - 1000.0).abs() < 5.0);
        assert_eq!(edge_stats(&[128u8; 100], sr, None), (None, None));
        assert_eq!(edge_stats(&[1, 2, 3], sr, None), (None, None));
    }

    #[test]
    fn wrapping() {
        assert_eq!(wrap("aa bb cc", 5), vec!["aa bb", "cc"]);
        assert_eq!(wrap("", 5), Vec::<String>::new());
        assert_eq!(wrap("абвгдежз и", 4), vec!["абвг", "дежз", "и"]);
        assert!(wrap("Щуп x1 на сигнальный провод, земля на массу кузова", 20).iter().all(|l| l.chars().count() <= 20));
    }

    #[test]
    fn thr() {
        let k = volts_per_code(0.2, 1, phys::CPD);
        assert!((thr_code(&CATALOG[1], 128.0, k) - (128.0 + 2.5 / k)).abs() < 1e-9);
    }

    // (ch, 1-based range, cali amp, code, volts/div, expected volts at zero 128): the same table as
    // rust/scoped/src/hwmap.rs volts_table_tests
    const TABLE: [(usize, i32, u32, f64, f64, f64); 5] = [
        (0, 11, 1160, 150.0, 1.0, 0.996875),
        (1, 12, 1200, 100.0, 2.0, -2.625),
        (0, 13, 0, 200.0, 5.0, 14.4),
        (1, 10, 1024, 40.0, 0.5, -1.76),
        (0, 9, 1085, 255.0, 0.2, 1.0765234375),
    ];

    fn blob() -> Vec<u8> {
        let mut d = vec![0u8; 0x141C];
        d[0..4].copy_from_slice(&0x12345678u32.to_le_bytes());
        d[4..8].copy_from_slice(&0x101u32.to_le_bytes());
        d[0x13E8..0x13EC].copy_from_slice(&0x89ABCDEFu32.to_le_bytes());
        d[0x1418..0x141C].copy_from_slice(&3u32.to_le_bytes());
        let base = 8 + 0x6A0;
        for &(ch, ri, amp, ..) in TABLE.iter() {
            let o = base + 0x5C0 + 4 * (ch * 14 + (ri - 1) as usize);
            d[o..o + 4].copy_from_slice(&amp.to_le_bytes());
        }
        d
    }

    #[test]
    fn volts_match_the_server() {
        let mut p = phys::Phys::new();
        assert!(p.load_cali_bytes(&blob()));
        for &(ch, ri, _amp, code, vdiv, want) in TABLE.iter() {
            let k = volts_per_code(vdiv, 1, p.cpd(ch, ri));
            let v = (code - 128.0) * k;
            assert!((v - want).abs() < 1e-9, "ch{} range{} code{}: {} != {}", ch, ri, code, v, want);
            // the global table behind Settings::limitoff agrees
            assert!((phys::cpd_of(ch, ri) - p.cpd(ch, ri)).abs() < 1e-12);
        }
    }

    #[test]
    fn fpga_gain_stays_x1_like_the_server() {
        // the server writes gain 1024 (x1) and the offset 128*(1024-1024) = 0; a hardware gain here would
        // make the codes ~13% bigger than the cpd the volts are computed with
        let mut p = phys::Phys::new();
        assert!(p.load_cali_bytes(&blob()));
        let (ops, zero) = p.offset_ops(0, 11, 0, 0);
        assert_eq!(zero, 128);
        assert!(ops.contains(&phys::Op::W(0x40, 1024)));
        assert!(ops.contains(&phys::Op::W(0x44, 0)));
    }

    #[test]
    fn network_profile_24v() {
        let t = CATALOG.iter().find(|t| t.name == "АКБ при пуске").unwrap();
        let (c, lvl) = profile(t, 24);
        assert_eq!(c[0].unwrap().vdiv, 10.0);
        assert_eq!(lvl, 20.0);
        let (c, lvl) = profile(t, 12);
        assert_eq!((c[0].unwrap().vdiv, lvl), (5.0, 10.0));
        // a test without the flag is not scaled
        let k = CATALOG.iter().find(|t| t.name == "ДПКВ Холл").unwrap();
        assert_eq!(profile(k, 24).0[0].unwrap().vdiv, 5.0);
        // probe x10 injector: 20 -> next ladder step >= 40 on screen
        let i = CATALOG.iter().find(|t| t.name == "Форсунка (напряжение)").unwrap();
        assert_eq!(profile(i, 24).0[0].unwrap().vdiv, 50.0);
    }

    #[test]
    fn catalogue_fits_the_window_and_the_ladder() {
        for t in CATALOG {
            for volt in [12, 24] {
                let (chs, lvl) = profile(t, volt);
                for c in chs.iter().flatten() {
                    let ri = ri_for(c.vdiv / c.probe as f64);
                    let got = phys::vdiv(ri) * c.probe as f64;
                    assert!((got / c.vdiv - 1.0).abs() < 1e-6, "{}: vdiv {} is not on the ladder", t.name, c.vdiv);
                    assert!(c.off.abs() <= 4.0, "{}", t.name);
                }
                let mut s = Settings::defaults();
                s.volt = volt;
                apply(&mut s, t);
                assert!(s.trig.lvl.abs() <= 4.0, "{} trigger level out of screen: {} ({} V)", t.name, s.trig.lvl, lvl);
            }
            // description box: hint 5 lines, norm 3 lines, 49 chars each
            assert!(wrap(t.hint, 49).len() <= 5, "{} hint too long", t.name);
            assert!(wrap(&format!("Норма: {}", t.norm), 49).len() <= 3, "{} norm too long", t.name);
        }
    }

    #[test]
    fn verdicts() {
        let bat = CATALOG.iter().find(|t| t.name == "АКБ при пуске").unwrap();
        let mut v = VIn { hold: Some(8.5), ..Default::default() };
        assert_eq!(verdict(bat, 12, false, &v).unwrap().0, Lvl::Bad);
        assert_eq!(verdict(bat, 24, false, &v).unwrap().0, Lvl::Bad);
        v.hold = Some(10.0);
        assert_eq!(verdict(bat, 12, false, &v).unwrap().0, Lvl::Ok);
        assert_eq!(verdict(bat, 24, false, &v).unwrap().0, Lvl::Bad); // 24 V network: 10 V is a deep dip
        v.clip = true;
        assert_eq!(verdict(bat, 12, false, &v).unwrap(), (Lvl::Warn, CLIP_TEXT.to_string()));
        let lam = CATALOG.iter().find(|t| t.name.starts_with("Лямбда")).unwrap();
        let flat = VIn { vmin: 0.5, vmax: 0.7, vpp: 0.2, mean: 0.6, freq: None, ..Default::default() };
        assert_eq!(verdict(lam, 12, true, &flat).unwrap().0, Lvl::Ok);
        assert_eq!(verdict(lam, 12, false, &flat).unwrap().0, Lvl::Bad);
        let sw = VIn { vmin: 0.1, vmax: 0.9, vpp: 0.8, mean: 0.5, freq: Some(2.0), ..Default::default() };
        assert_eq!(verdict(lam, 12, false, &sw).unwrap().0, Lvl::Ok);
        assert_eq!(verdict(lam, 12, true, &sw).unwrap().0, Lvl::Warn);
    }
}
