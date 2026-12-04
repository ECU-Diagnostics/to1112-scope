#![cfg(feature = "mock")]
//! On-device UI: rendering into an in-memory framebuffer, synthetic touch, host-active gating.
use std::sync::Arc;
use std::time::Duration;
use tmcd::engine::Shared;
use tmcd::mock::*;
use tmcd::ui::dev::{FbInfo, MemTouch};
use tmcd::ui::gfx::Surface;
use tmcd::ui::{cell, now, store, Ui, UiCfg};

fn tmp(name: &str) -> String {
    let d = std::env::temp_dir().join(format!("tmcd-uitest-{}-{}", std::process::id(), name));
    let _ = std::fs::remove_file(&d);
    d.to_string_lossy().into_owned()
}

fn mk(bpp: usize, name: &str) -> (Ui, MemTouch) {
    let info = if bpp == 2 {
        FbInfo { xres: 800, yres: 480, bpp: 16, line: 1600, rgb: [(11, 5), (5, 6), (0, 5)] }
    } else {
        FbInfo { xres: 800, yres: 480, bpp: 32, line: 3200, rgb: [(16, 8), (8, 8), (0, 8)] }
    };
    let t = MemTouch::default();
    let cfg = UiCfg {
        save_paths: vec![tmp(name)],
        cali_path: "/nonexistent".into(),
        dmm: "/nonexistent".into(),
        i2c: "/nonexistent".into(),
        start_auto: false,
        ..UiCfg::default()
    };
    (Ui::new(Surface::own(800, 480, bpp), &info, Some(Box::new(t.clone())), None, cfg), t)
}

fn shared(r: &Rig) -> Arc<Shared> {
    r.sh.lock().unwrap().clone().expect("shared")
}

fn pump(ui: &mut Ui, sh: &Shared, ms: u64) {
    let end = std::time::Instant::now() + Duration::from_millis(ms);
    while std::time::Instant::now() < end {
        ui.step(sh, now());
        std::thread::sleep(Duration::from_millis(3));
    }
}

fn tap(ui: &mut Ui, t: &MemTouch, sh: &Shared, x: i32, y: i32) {
    t.press(x, y);
    pump(ui, sh, 30);
    t.release();
    pump(ui, sh, 30);
}

#[test]
fn font_table_is_complete() {
    let mut n = 0;
    for l in tmcd::ui::FONTHEX_LINES.iter() {
        n += l.len();
    }
    assert_eq!(n, 96 * 16 * 2);
}

#[test]
fn lists_and_format() {
    assert_eq!(tmcd::ui::phys::td()[16], 1e-3);
    assert!(tmcd::ui::phys::gf().len() > 10);
    assert_eq!(store::fmt_g10(0.1), "0.1");
    assert_eq!(tmcd::ui::lab(0.002, "s"), "2ms");
}

#[test]
fn renders_both_depths() {
    let rig = Rig::start(false);
    let sh = shared(&rig);
    for bpp in [2usize, 4] {
        let (mut ui, _t) = mk(bpp, "render");
        pump(&mut ui, &sh, 150);
        let fb = ui.fb_surface();
        let mut lit = 0;
        for y in (0..480).step_by(3) {
            for x in (0..800).step_by(3) {
                if fb.get(x, y) != fb.get(0, 479) {
                    lit += 1;
                }
            }
        }
        assert!(lit > 2000, "bpp {} lit {}", bpp, lit);
        // CH tab is selected (blue) at page 1; TRG tab is not
        assert_ne!(fb.get(cell(0, 0).0 + 6, cell(0, 0).1 + 6), fb.get(64 + 6, cell(0, 0).1 + 6));
    }
}

#[test]
fn button_changes_setting_and_saves() {
    let rig = Rig::start(false);
    std::thread::sleep(Duration::from_millis(1200));
    let sh = shared(&rig);
    let (mut ui, t) = mk(4, "btn");
    pump(&mut ui, &sh, 200);
    let ri0 = ui.s.ch[0].ri;
    tap(&mut ui, &t, &sh, cell(7, 1).0 + 10, cell(7, 1).1 + 10); // V+
    assert_eq!(ui.s.ch[0].ri, ri0 + 1);
    // TRG tab then SRC toggle
    tap(&mut ui, &t, &sh, 64 + 10, cell(0, 0).1 + 10);
    assert_eq!(ui.s.page, 2);
    tap(&mut ui, &t, &sh, cell(4, 1).0 + 10, cell(4, 1).1 + 10);
    assert_eq!(ui.s.trig.src, 1);
    ui.save_now();
    let back = store::load(&ui.cfg.save_paths);
    assert_eq!(back.ch[0].ri, ri0 + 1);
    assert_eq!(back.trig.src, 1);
    // the idle UI programmed the FPGA
    assert!(!rig.m.lock().unwrap().writes.is_empty());
}

#[test]
fn no_register_writes_while_host_active() {
    let mut rig = Rig::start(false);
    std::thread::sleep(Duration::from_millis(1200));
    let sh = shared(&rig);
    let (mut ui, t) = mk(4, "host");
    pump(&mut ui, &sh, 300);
    // host command: UI must stay silent for the next second
    assert_eq!(&rig.ask("R 2c")[..], &rig.ask("R 2c")[..]);
    let w0 = rig.m.lock().unwrap().writes.len();
    let ri0 = ui.s.ch[0].ri;
    tap(&mut ui, &t, &sh, cell(7, 1).0 + 10, cell(7, 1).1 + 10); // V+
    pump(&mut ui, &sh, 500);
    assert_eq!(ui.s.ch[0].ri, ri0 + 1, "touch still changes the setting");
    assert_eq!(rig.m.lock().unwrap().writes.len(), w0, "no writes during host activity");
    // after the quiet period the pending change reaches the hardware
    std::thread::sleep(Duration::from_millis(700));
    pump(&mut ui, &sh, 400);
    assert!(rig.m.lock().unwrap().writes.len() > w0, "pending settings applied after host idle");
}

#[test]
fn atomic_save_and_failure_keeps_dirty() {
    let p = tmp("atomic");
    let s = store::Settings::defaults();
    assert_eq!(store::save(&s, &[p.clone()], None), Some(p.clone()));
    assert!(!std::path::Path::new(&format!("{}.tmp", p)).exists(), "tmp renamed away");
    assert_eq!(store::load(&[p.clone()]), { let mut d = s.clone(); d.norm(); d });
    // every path unwritable: None, and the old file is untouched
    let bad = "/nonexistent-dir/x/ui.cfg".to_string();
    assert_eq!(store::save(&s, &[bad.clone()], Some(&bad)), None);
    // a truncated file on disk loads as defaults instead of panicking
    let full = std::fs::read(&p).unwrap();
    for n in 0..full.len() {
        std::fs::write(&p, &full[..n]).unwrap();
        let _ = store::load(&[p.clone()]);
    }
    let _ = std::fs::remove_file(&p);
}

#[test]
fn syn_dropped_releases_touch() {
    let rig = Rig::start(false);
    std::thread::sleep(Duration::from_millis(1200));
    let sh = shared(&rig);
    let (mut ui, t) = mk(4, "syn");
    pump(&mut ui, &sh, 200);
    t.press(cell(7, 1).0 + 10, cell(7, 1).1 + 10); // V+ (auto-repeat)
    pump(&mut ui, &sh, 30);
    // the release is lost: SYN_DROPPED instead
    t.0.lock().unwrap().push((0, 3, 0));
    pump(&mut ui, &sh, 30);
    let ri = ui.s.ch[0].ri;
    pump(&mut ui, &sh, 800);
    assert_eq!(ui.s.ch[0].ri, ri, "no auto-repeat after SYN_DROPPED");
}

// ---- touch calibration
fn mkc(name: &str) -> (Ui, MemTouch, String, String) {
    let info = FbInfo { xres: 800, yres: 480, bpp: 32, line: 3200, rgb: [(16, 8), (8, 8), (0, 8)] };
    let t = MemTouch::default();
    let (cp, fl) = (tmp(&format!("{}-cal", name)), tmp(&format!("{}-flag", name)));
    let _ = std::fs::remove_file(&fl);
    let cfg = UiCfg {
        save_paths: vec![tmp(name)],
        cali_path: "/nonexistent".into(),
        dmm: "/nonexistent".into(),
        i2c: "/nonexistent".into(),
        tcal_path: cp.clone(),
        tcal_flag: fl.clone(),
        start_auto: false,
        ..UiCfg::default()
    };
    (Ui::new(Surface::own(800, 480, 4), &info, Some(Box::new(t.clone())), None, cfg), t, cp, fl)
}

/// raw sensor with swapped axes + offsets: rx = 470 - 0.8*y, ry = 20 + 0.55*x
fn raw_of(x: f64, y: f64) -> (i32, i32) {
    ((470.0 - 0.8 * y) as i32, (20.0 + 0.55 * x) as i32)
}

#[test]
fn touch_cal_flag_solves_and_saves() {
    let rig = Rig::start(false);
    let sh = shared(&rig);
    let (mut ui, t, cp, fl) = mkc("calflag");
    assert!(tcmd_none(&cp));
    pump(&mut ui, &sh, 50);
    std::fs::write(&fl, "").unwrap();
    pump(&mut ui, &sh, 700);
    assert!(!std::path::Path::new(&fl).exists(), "flag consumed");
    for &(x, y) in tmcd::ui::tcal::targets(800, 480, 40).iter() {
        let (rx, ry) = raw_of(x, y);
        tap(&mut ui, &t, &sh, rx, ry);
    }
    let c = tmcd::ui::tcal::load(&cp).expect("cal file written");
    let p = c.apply(raw_of(700.0, 100.0).0 as f64, raw_of(700.0, 100.0).1 as f64);
    assert!((p.0 - 700.0).abs() < 3.0 && (p.1 - 100.0).abs() < 3.0, "{:?}", p);
    // after the calibration a tap on a widget lands where the map says (no panic, ui alive)
    pump(&mut ui, &sh, 2300);
    tap(&mut ui, &t, &sh, 100, 100);
}

fn tcmd_none(p: &str) -> bool {
    tmcd::ui::tcal::load(p).is_none()
}

#[test]
fn touch_cal_bad_taps_retry_and_garbage_file_ignored() {
    let rig = Rig::start(false);
    let sh = shared(&rig);
    let (mut ui, t, cp, fl) = mkc("calbad");
    std::fs::write(&fl, "").unwrap();
    pump(&mut ui, &sh, 700);
    let tg = tmcd::ui::tcal::targets(800, 480, 40);
    for (i, &(x, y)) in tg.iter().enumerate() {
        let (rx, ry) = raw_of(x, y);
        // third corner mis-tapped by 200 raw units
        tap(&mut ui, &t, &sh, rx, if i == 2 { ry + 200 } else { ry });
    }
    assert!(tcmd_none(&cp), "bad run must not be saved");
    // retry from the start succeeds
    for &(x, y) in tg.iter() {
        let (rx, ry) = raw_of(x, y);
        tap(&mut ui, &t, &sh, rx, ry);
    }
    assert!(!tcmd_none(&cp));
}

#[test]
fn touch_cal_absent_or_garbage_keeps_plain_map() {
    let rig = Rig::start(false);
    let sh = shared(&rig);
    // garbage file: ignored at load, plain scale map as before
    let info = FbInfo { xres: 800, yres: 480, bpp: 32, line: 3200, rgb: [(16, 8), (8, 8), (0, 8)] };
    let cp = tmp("calgarbage");
    std::fs::write(&cp, "tcal1 1 2 3").unwrap();
    let t = MemTouch::default();
    let cfg = UiCfg {
        save_paths: vec![tmp("calgarbage-s")],
        cali_path: "/nonexistent".into(),
        dmm: "/nonexistent".into(),
        i2c: "/nonexistent".into(),
        tcal_path: cp,
        tcal_flag: tmp("calgarbage-f"),
        start_auto: false,
        ..UiCfg::default()
    };
    let mut ui = Ui::new(Surface::own(800, 480, 4), &info, Some(Box::new(t.clone())), None, cfg);
    pump(&mut ui, &sh, 100);
    // same press as button_changes_setting_and_saves would do without any file: ui must stay normal
    tap(&mut ui, &t, &sh, 400, 240);
    pump(&mut ui, &sh, 50);
}

#[test]
fn touch_cal_long_hold_enters() {
    let rig = Rig::start(false);
    let sh = shared(&rig);
    let (mut ui, t, cp, _fl) = mkc("calhold");
    t.press(300, 200);
    pump(&mut ui, &sh, 4400);
    t.release();
    pump(&mut ui, &sh, 50);
    for &(x, y) in tmcd::ui::tcal::targets(800, 480, 40).iter() {
        let (rx, ry) = raw_of(x, y);
        tap(&mut ui, &t, &sh, rx, ry);
    }
    assert!(!tcmd_none(&cp), "hold entered calibration and it saved");
}

// ------------------------------------------------------------------ render golden + bench
fn lcg(s: &mut u32) -> u32 {
    *s = s.wrapping_mul(1664525).wrapping_add(1013904223);
    *s >> 16
}

fn test_frames() -> Vec<(Vec<u8>, Vec<u8>)> {
    let mut seed = 12345u32;
    let n = 4000usize;
    let mut v = vec![];
    // sine + noise / square with glitches / ramp clipping / flat
    let a: Vec<u8> = (0..n).map(|i| (128.0 + 70.0 * (i as f64 * 0.05).sin() + (lcg(&mut seed) % 5) as f64) as u8).collect();
    let b: Vec<u8> = (0..n).map(|i| if (i / 100) % 2 == 0 { 60 } else { 200 }).collect();
    v.push((a, b));
    let a: Vec<u8> = (0..n).map(|i| if i % 997 == 0 { 250 } else { 128 }).collect();
    let b: Vec<u8> = (0..n).map(|i| (i * 255 / n) as u8).collect();
    v.push((a, b));
    let a: Vec<u8> = (0..n).map(|i| ((i * 7) % 256) as u8).collect();
    let b: Vec<u8> = (0..n).map(|_| (lcg(&mut seed) % 256) as u8).collect();
    v.push((a, b));
    v.push((vec![128u8; n], vec![0u8; n]));
    v
}

fn fnv(b: &[u8]) -> u64 {
    let mut h = 0xcbf29ce484222325u64;
    for &x in b {
        h ^= x as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

/// Byte-exact picture of the screen for a set of frames/timebases/offsets (regression guard for the renderer).
fn golden_hashes(bpp: usize) -> Vec<u64> {
    let mut out = vec![];
    let frames = test_frames();
    for (fi, (a, b)) in frames.iter().enumerate() {
        for (ti, hoff) in [(17, 0.0), (17, 3.3), (10, -2.0), (24, 0.0), (1, 4.0), (12, 0.0)] {
            let (mut ui, _t) = mk(bpp, "golden");
            ui.s.ti = ti;
            ui.s.hoff = hoff;
            ui.s.ch[1].on = fi != 1;
            ui.inject_frame(a, b);
            ui.render_now();
            out.push(fnv(ui.fb_surface().bytes()));
            // second render of the same state must not change anything
            ui.render_now();
            assert_eq!(*out.last().unwrap(), fnv(ui.fb_surface().bytes()));
            // different frame afterwards (stale-pixel check for incremental drawing)
            let (a2, b2) = &frames[(fi + 1) % frames.len()];
            ui.inject_frame(a2, b2);
            ui.render_now();
            out.push(fnv(ui.fb_surface().bytes()));
        }
    }
    out
}

#[test]
fn render_golden() {
    for bpp in [2usize, 4] {
        let h = golden_hashes(bpp);
        eprintln!("GOLDEN bpp{} {:?}", bpp, h);
        if let Some(exp) = GOLDEN.iter().find(|g| g.0 == bpp) {
            assert_eq!(h, exp.1, "bpp {}", bpp);
        }
    }
}

/// recorded from the pre-optimisation renderer (pixel-by-pixel draw_trace, full blit); re-recorded 29.10 with the volts-per-square labels
const GOLDEN: &[(usize, &[u64])] = &[(2, &[11981823030117698642, 14697632902688892354, 4198523324561202158, 11407674254158773461, 12870272824633476368, 942293935139747137, 6782832361470872949, 719618467619538274, 7752024669846401740, 17794088499985151570, 8935157110196330553, 6988998227053983259, 5689335751952260811, 10948587843604984721, 15301085553649760951, 10052486742916919923, 10586158949769036884, 13357675962955838786, 8191615726349085917, 6511751841273561015, 2980776163113439068, 649316855081659042, 6904893595791703366, 17401727896395911515, 10974808426516816568, 8926172764670450983, 7957090603974751268, 10237576272397712740, 2015026853267902429, 9545135656231972712, 2684012662397248799, 14169335844034069773, 16247890988021361368, 9085787463245221564, 15157077625114807136, 8926172764670450983, 8926172764670450983, 11981823030117698642, 10237576272397712740, 4198523324561202158, 9545135656231972712, 12870272824633476368, 14169335844034069773, 6782832361470872949, 9085787463245221564, 7752024669846401740, 8926172764670450983, 8935157110196330553]), (4, &[575706244690209341, 5689266917287876461, 2831897794435099373, 3289955598097508859, 6830485921489805184, 15901851454736322568, 14841932285933392976, 2141026554958373621, 10595979095640617664, 5508757171976002137, 13653048819214128496, 2570967950993049773, 10276655126667271329, 14161943576478801075, 12074934767853814578, 6992440590728813158, 7757150968976079112, 3519190857248179802, 10277732714694469203, 1116054036383989297, 15849027716177792952, 7290679573767452685, 12030776702975585557, 1132368349875966734, 8072775131223746692, 17969430758198140493, 12617228033097588835, 8913713114051240823, 10355747709455360980, 9288682653662838688, 6800078287105264906, 1954367442526329943, 14325424821748568020, 12103922993375121620, 3680869934806828175, 17969430758198140493, 17969430758198140493, 575706244690209341, 8913713114051240823, 2831897794435099373, 9288682653662838688, 6830485921489805184, 1954367442526329943, 14841932285933392976, 12103922993375121620, 10595979095640617664, 17969430758198140493, 13653048819214128496])];

#[test]
#[ignore]
fn render_bench() {
    let frames = test_frames();
    for bpp in [2usize, 4] {
        let (mut ui, _t) = mk(bpp, "bench");
        ui.s.ti = 17;
        let n = 4000;
        let t0 = std::time::Instant::now();
        for i in 0..n {
            let (a, b) = &frames[i % frames.len()];
            ui.inject_frame(a, b);
            ui.render_now();
        }
        let dt = t0.elapsed().as_secs_f64() / n as f64;
        println!("BENCH bpp{} render {:.1} us/frame", bpp, dt * 1e6);
    }
}

// ---- touch robustness / diagnostics
fn feed(t: &MemTouch, evs: &[(u16, u16, i32)]) {
    t.0.lock().unwrap().extend_from_slice(evs);
}

fn vplus() -> (i32, i32) {
    (cell(7, 1).0 + 10, cell(7, 1).1 + 10)
}

fn start_ui(name: &str) -> (Rig, Ui, MemTouch, Arc<Shared>) {
    let rig = Rig::start(false);
    std::thread::sleep(Duration::from_millis(1200));
    let sh = shared(&rig);
    let (mut ui, t) = mk(4, name);
    pump(&mut ui, &sh, 200);
    (rig, ui, t, sh)
}

#[test]
fn lost_release_then_new_contact_presses_again() {
    let (_rig, mut ui, t, sh) = start_ui("lostrel");
    let (x, y) = vplus();
    let ri0 = ui.s.ch[0].ri;
    feed(&t, &[(3, 0x39, 5), (3, 0x35, x), (3, 0x36, y), (1, 0x14a, 1), (0, 0, 0)]);
    pump(&mut ui, &sh, 30);
    assert_eq!(ui.s.ch[0].ri, ri0 + 1);
    // no release at all, the next contact has another tracking id
    feed(&t, &[(3, 0x39, 6), (3, 0x35, x), (3, 0x36, y), (0, 0, 0)]);
    pump(&mut ui, &sh, 30);
    assert_eq!(ui.s.ch[0].ri, ri0 + 2, "new contact is a new press");
}

#[test]
fn finger_in_nonzero_slot_works() {
    let (_rig, mut ui, t, sh) = start_ui("slot2");
    let (x, y) = vplus();
    let ri0 = ui.s.ch[0].ri;
    feed(&t, &[(3, 0x2f, 2), (3, 0x39, 9), (3, 0x35, x), (3, 0x36, y), (1, 0x14a, 1), (0, 0, 0)]);
    pump(&mut ui, &sh, 30);
    assert_eq!(ui.s.ch[0].ri, ri0 + 1);
    feed(&t, &[(3, 0x39, -1), (1, 0x14a, 0), (0, 0, 0)]);
    pump(&mut ui, &sh, 30);
    // a second finger while the first is down is ignored
    feed(&t, &[(3, 0x2f, 0), (3, 0x39, 1), (3, 0x35, x), (3, 0x36, y), (1, 0x14a, 1), (0, 0, 0)]);
    pump(&mut ui, &sh, 30);
    assert_eq!(ui.s.ch[0].ri, ri0 + 2);
    feed(&t, &[(3, 0x2f, 3), (3, 0x39, 2), (3, 0x35, 10), (3, 0x36, 10), (0, 0, 0)]);
    feed(&t, &[(3, 0x2f, 0), (3, 0x39, -1), (1, 0x14a, 0), (0, 0, 0)]);
    pump(&mut ui, &sh, 30);
    assert_eq!(ui.s.ch[0].ri, ri0 + 2);
}

#[test]
fn protocol_a_empty_frame_releases() {
    let (_rig, mut ui, t, sh) = start_ui("typea");
    let (x, y) = vplus();
    let ri0 = ui.s.ch[0].ri;
    for n in 1..=2 {
        feed(&t, &[(3, 0x35, x), (3, 0x36, y), (0, 2, 0), (0, 0, 0)]);
        pump(&mut ui, &sh, 30);
        feed(&t, &[(0, 2, 0), (0, 0, 0)]);
        pump(&mut ui, &sh, 30);
        assert_eq!(ui.s.ch[0].ri, ri0 + n, "tap {}", n);
    }
}

#[test]
fn read_error_reopens_and_touch_works_again() {
    let (_rig, mut ui, t, sh) = start_ui("reopen");
    let t2 = MemTouch::default();
    let cnt = Arc::new(std::sync::atomic::AtomicU32::new(0));
    let (c2, t2c) = (cnt.clone(), t2.clone());
    ui.set_touch_opener(Box::new(move || {
        if c2.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
            None // first attempt fails: retried after a pause
        } else {
            Some(Box::new(t2c.clone()) as Box<dyn tmcd::ui::dev::TouchSrc>)
        }
    }));
    let (x, y) = vplus();
    let ri0 = ui.s.ch[0].ri;
    // finger down, then the device dies
    feed(&t, &[(3, 0x39, 1), (3, 0x35, x), (3, 0x36, y), (1, 0x14a, 1), (0, 0, 0), (tmcd::ui::dev::EV_FAIL, 0, 19)]);
    pump(&mut ui, &sh, 100);
    assert_eq!(ui.s.ch[0].ri, ri0 + 1);
    pump(&mut ui, &sh, 2800);
    assert!(cnt.load(std::sync::atomic::Ordering::SeqCst) >= 2);
    let ri1 = ui.s.ch[0].ri;
    tap(&mut ui, &t2, &sh, x, y);
    assert_eq!(ui.s.ch[0].ri, ri1 + 1, "works on the reopened device");
    let d = ui.touch_diag();
    let g = d.lock().unwrap();
    assert_eq!((g.rerr, g.reopen, g.errno, g.dev_open), (1, 1, 19, true));
}

#[test]
fn diag_report_tells_miss_from_button() {
    let (_rig, mut ui, t, sh) = start_ui("diag");
    let (x, y) = vplus();
    tap(&mut ui, &t, &sh, x, y);
    tap(&mut ui, &t, &sh, 300, 3);
    let r = tmcd::ui::tdiag::report_of(&ui.touch_diag(), now());
    assert!(r.starts_with("TOUCH dev=open"), "{}", r);
    assert!(r.contains("press=2 miss=1"), "{}", r);
    assert!(r.contains("btn#"), "{}", r);
    assert!(r.contains("raw=300,3 px=300,3 -> miss"), "{}", r);
    assert!(r.contains("cal=file /cache/touch_cal"), "{}", r);
    assert!(!r.contains('\n'));
}

#[test]
fn host_command_j_answers() {
    let mut rig = Rig::start(false);
    let r = rig.ask("J");
    assert!(String::from_utf8_lossy(&r).starts_with("TOUCH"), "{:?}", r);
}

fn mka(name: &str, path: &str) -> (Ui, MemTouch) {
    let info = FbInfo { xres: 800, yres: 480, bpp: 32, line: 3200, rgb: [(16, 8), (8, 8), (0, 8)] };
    let t = MemTouch::default();
    let cfg = UiCfg {
        save_paths: vec![path.to_string()],
        cali_path: "/nonexistent".into(),
        dmm: "/nonexistent".into(),
        i2c: "/nonexistent".into(),
        tcal_path: format!("/nonexistent-{}", name),
        ..UiCfg::default()
    };
    (Ui::new(Surface::own(800, 480, 4), &info, Some(Box::new(t.clone())), None, cfg), t)
}

fn lit(ui: &Ui, x0: i32, y0: i32, w: i32, h: i32) -> usize {
    let fb = ui.fb_surface();
    let bg = fb.get(0, 479);
    let mut n = 0;
    for y in y0..y0 + h {
        for x in x0..x0 + w {
            if fb.get(x, y) != bg {
                n += 1;
            }
        }
    }
    n
}

#[test]
fn starts_on_auto_screen_and_tap_applies_test() {
    let rig = Rig::start(false);
    std::thread::sleep(Duration::from_millis(1200));
    let sh = shared(&rig);
    let path = tmp("auto1");
    let (mut ui, t) = mka("auto1", &path);
    pump(&mut ui, &sh, 200);
    assert_eq!(ui.s.atest, -1);
    // the test list is drawn
    assert!(lit(&ui, 4, 24, 390, 360) > 3000);
    // tap row 3 (ДПРВ Холл)
    tap(&mut ui, &t, &sh, 100, 24 + 3 * 52 + 20);
    assert_eq!(ui.s.atest, 3);
    let test = &tmcd::ui::auto::CATALOG[3];
    assert_eq!(ui.s.ti, tmcd::ui::auto::ti_for(test.tdiv));
    assert_eq!(tmcd::ui::phys::vdiv(ui.s.ch[0].ri), test.ch[0].unwrap().vdiv);
    assert!(!ui.s.ch[1].on);
    assert!(ui.s.run);
    pump(&mut ui, &sh, 300);
    // survives a restart: stored and re-applied at boot
    ui.save_now();
    assert_eq!(store::load(&[path.clone()]).atest, 3);
    let (ui2, _t2) = mka("auto1b", &path);
    assert_eq!(ui2.s.atest, 3);
    assert_eq!(ui2.s.ti, ui.s.ti);
    let _ = std::fs::remove_file(&path);
}

#[test]
fn osc_button_switches_to_scope_and_back() {
    let rig = Rig::start(false);
    std::thread::sleep(Duration::from_millis(1200));
    let sh = shared(&rig);
    let path = tmp("auto2");
    let (mut ui, t) = mka("auto2", &path);
    pump(&mut ui, &sh, 200);
    // «Осц.» at x 296..398, y 404..472
    tap(&mut ui, &t, &sh, 340, 440);
    pump(&mut ui, &sh, 200);
    // scope screen: V+ works
    let ri0 = ui.s.ch[0].ri;
    tap(&mut ui, &t, &sh, cell(7, 1).0 + 10, cell(7, 1).1 + 10);
    assert_eq!(ui.s.ch[0].ri, ri0 + 1);
    // back through the «Авто» cell (4th cell of the top row)
    tap(&mut ui, &t, &sh, 514 + 3 * 71 + 10, cell(0, 0).1 + 10);
    pump(&mut ui, &sh, 200);
    tap(&mut ui, &t, &sh, 100, 24 + 20); // first test
    assert_eq!(ui.s.atest, 0);
    assert!(ui.s.ch[0].cpl == 1);
    let _ = std::fs::remove_file(&path);
}

#[test]
fn grid_is_repainted_in_full_after_the_auto_screen() {
    let rig = Rig::start(false);
    std::thread::sleep(Duration::from_millis(1200));
    let sh = shared(&rig);
    let path = tmp("auto_back");
    let (mut ui, t) = mka("auto_back", &path);
    pump(&mut ui, &sh, 200);
    tap(&mut ui, &t, &sh, 340, 440); // «Осц.»: scope screen, a few grid frames
    pump(&mut ui, &sh, 200);
    tap(&mut ui, &t, &sh, 514 + 3 * 71 + 10, cell(0, 0).1 + 10); // «Авто»: its screen paints over the grid area
    pump(&mut ui, &sh, 100);
    tap(&mut ui, &t, &sh, 340, 440); // back: the incremental redraw must not diff against the old frame
    pump(&mut ui, &sh, 200);
    // the horizontal grid line at 1 division, away from the end markers
    assert!(lit(&ui, 20, 22 + 40, 380, 1) >= 380, "grid is blank after returning from the auto screen");
    let _ = std::fs::remove_file(&path);
}

#[test]
fn wheel_button_cycles_presets() {
    let rig = Rig::start(false);
    std::thread::sleep(Duration::from_millis(1200));
    let sh = shared(&rig);
    let path = tmp("auto3");
    let (mut ui, t) = mka("auto3", &path);
    pump(&mut ui, &sh, 100);
    // wheel button is inactive until a crank test is chosen
    tap(&mut ui, &t, &sh, 700, 440);
    assert_eq!((ui.s.teeth, ui.s.miss), (60, 2));
    tap(&mut ui, &t, &sh, 100, 24 + 20); // ДПКВ индуктивный (crank)
    tap(&mut ui, &t, &sh, 700, 440);
    assert_eq!((ui.s.teeth, ui.s.miss), (36, 1));
    let _ = std::fs::remove_file(&path);
}

#[test]
fn auto_screen_buttons_fit_the_panel_and_a_finger() {
    let rig = Rig::start(false);
    std::thread::sleep(Duration::from_millis(1200));
    let _sh = shared(&rig);
    let path = tmp("auto_hit");
    let (ui, _t) = mka("auto_hit", &path);
    let boxes = ui.auto_boxes();
    let taps: Vec<_> = boxes.iter().filter(|b| b.4).collect();
    assert!(taps.len() >= 11, "{} buttons", taps.len());
    for b in &taps {
        assert!(b.0 >= 0 && b.1 >= 0 && b.0 + b.2 <= 800 && b.1 + b.3 <= 480, "outside 800x480: {:?}", b);
        assert!(b.2 >= 48 && b.3 >= 48, "too small for a finger: {:?}", b);
    }
    // no two widgets of the screen overlap (the status line is not a button but still must not cover one)
    for (i, a) in boxes.iter().enumerate() {
        for b in boxes.iter().skip(i + 1) {
            let ov = a.0 < b.0 + b.2 && b.0 < a.0 + a.2 && a.1 < b.1 + b.3 && b.1 < a.1 + a.3;
            assert!(!ov, "overlap: {:?} {:?}", a, b);
        }
    }
    let _ = std::fs::remove_file(&path);
}

fn save_ppm(s: &Surface, name: &str) {
    // 32 bpp test surface (x8r8g8b8) -> PPM, for a human look at the screen
    let Ok(dir) = std::env::var("TMCD_SHOT_DIR") else { return };
    let mut o = format!("P6\n{} {}\n255\n", s.w, s.h).into_bytes();
    for y in 0..s.h as usize {
        for x in 0..s.w as usize {
            let p = &s.bytes()[y * s.st + x * 4..];
            o.extend_from_slice(&[p[2], p[1], p[0]]);
        }
    }
    std::fs::write(format!("{}/{}.ppm", dir, name), o).unwrap();
}

#[test]
fn host_frames_reach_the_screen_through_the_mirror() {
    // while the laptop drives the scope the screen may not touch the FPGA: it must still follow the host's frames
    let (mut rig, mut ui, _t, sh) = start_ui("mirror");
    let h0 = fnv(ui.fb_surface().bytes());
    assert_eq!(s(&rig.ask("HV 1e8 1e-6 1 1 25 128 1 0.2 25 100")), "OK");
    let _ = rig.ask("F?");
    pump(&mut ui, &sh, 150);
    let h1 = fnv(ui.fb_surface().bytes());
    assert_ne!(h0, h1, "host frame drawn");
    save_ppm(ui.fb_surface(), "mirror1");
    // the host changes its scale: labels/trace follow (no FPGA access needed)
    std::thread::sleep(Duration::from_millis(110));
    assert_eq!(s(&rig.ask("HV 1e8 1e-6 1 5 25 128 1 0.2 25 100")), "OK");
    let _ = rig.ask("F?");
    pump(&mut ui, &sh, 150);
    let h2 = fnv(ui.fb_surface().bytes());
    assert_ne!(h1, h2, "new host scale shown");
    save_ppm(ui.fb_surface(), "mirror2");
    // no new host frame: the picture stays as it is
    pump(&mut ui, &sh, 100);
    assert_eq!(h2, fnv(ui.fb_surface().bytes()));
}
#[test]
fn time_buttons_step_the_host_scale_while_mirroring() {
    // with the laptop connected T-/T+ on the main page do not touch the scope's own time base: the host takes the
    // steps with UR and applies them to its scale (its next HV brings the label back)
    let (mut rig, mut ui, t, sh) = start_ui("tstep");
    assert_eq!(s(&rig.ask("UR")), "UR 0");
    assert_eq!(s(&rig.ask("HV 1e8 1e-6 1 1 25 128 1 0.2 25 100")), "OK");
    let _ = rig.ask("F?");
    pump(&mut ui, &sh, 150);
    let (tp, tm) = (cell(9, 2), cell(6, 2)); // page row 1 = screen row 2
    for (x, y) in [tp, tp, tm, tp] {
        tap(&mut ui, &t, &sh, x + 10, y + 10);
        let _ = rig.ask("V"); // keep the host active between taps
    }
    pump(&mut ui, &sh, 30);
    assert_eq!(s(&rig.ask("UR")), "UR 2");
    assert_eq!(s(&rig.ask("UR")), "UR 0");
}
#[test]
fn stopped_host_picture_reaches_the_screen() {
    // the host stopped: no frames, it sends what it draws (MV) and the screen shows it
    let (mut rig, mut ui, _t, sh) = start_ui("mview");
    assert_eq!(s(&rig.ask("HV 1e6 0.002 1 1 25 128 1 1 25 128")), "OK");
    let _ = rig.ask("F?");
    pump(&mut ui, &sh, 150);
    let h0 = fnv(ui.fb_surface().bytes());
    let hx: String = (0..1580).map(|i| format!("{:02x}", if (i / 158) % 2 == 0 { 78 } else { 178 })).collect();
    assert_eq!(s(&rig.ask(&format!("MV 1 0 {}", hx))), "OK");
    pump(&mut ui, &sh, 150);
    let h1 = fnv(ui.fb_surface().bytes());
    assert_ne!(h0, h1, "host picture drawn");
    save_ppm(ui.fb_surface(), "mview");
}
fn s(v: &[u8]) -> String {
    String::from_utf8_lossy(v).into_owned()
}
