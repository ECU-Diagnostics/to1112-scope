#![cfg(feature = "mock")]
//! Protocol checks against the mock FPGA/USB (real clock, real threads).
use std::time::{Duration, Instant};
use tmcd::mock::*;

fn s(v: &[u8]) -> String {
    String::from_utf8_lossy(v).into_owned()
}
fn u16le(b: &[u8], o: usize) -> usize {
    b[o] as usize | (b[o + 1] as usize) << 8
}
fn u32le(b: &[u8], o: usize) -> u32 {
    u16le(b, o) as u32 | (u16le(b, o + 2) as u32) << 16
}

fn check_frame(f: &[u8], n: usize, flags: u8, start: u32) -> u32 {
    assert_eq!(&f[0..4], b"TO12", "magic");
    assert_eq!(f.len(), 16 + 2 * n, "len");
    assert_eq!(u16le(f, 8), n);
    assert_eq!(f[10], flags, "flags");
    assert_eq!(f[11], 2);
    for i in 0..n {
        let a = start as usize + 2 * i;
        assert_eq!(f[16 + i], ((a % 0x14000) % 251) as u8, "ch1 sample {}", i);
        assert_eq!(f[16 + n + i], (((a + 1) % 0x14000) % 251) as u8, "ch2 sample {}", i);
    }
    u32le(f, 4)
}

#[test]
fn protocol() {
    let mut r = Rig::start(false);
    let ring = 0x14000u32;
    // F? with the trigger at reg0F<<3=0x800, n=4000, 2 units/sample -> start 0x800-4000
    let f = r.ask("F?");
    let seq = check_frame(&f, 4000, 1, (0x800i64 - 4000).rem_euclid(ring as i64) as u32);
    assert!(seq >= 1);
    assert_eq!(s(&r.ask("N 5000")), "OK");
    // wrapping window
    r.m.lock().unwrap().regs[0x0F] = ((ring - 100) / 8) as u16;
    let f = r.ask("F?");
    let tp = ((ring - 100) / 8) * 8;
    let start = (tp as i64 - 5000).rem_euclid(ring as i64) as u32;
    let s2 = check_frame(&f, 5000, 1, start);
    assert_eq!(s2, seq + 1);
    assert_eq!(s(&r.ask("N 4000")), "OK");
    // W/R
    assert_eq!(s(&r.ask("W 2c 1234")), "OK");
    assert_eq!(s(&r.ask("R 2c")), "1234");
    for (q, e) in [
        ("W", "ERR missing reg"),
        ("W zz 1", "ERR bad hex reg"),
        ("R", "ERR missing reg"),
        ("Xyz\n", "ERR unknown command"), ("X", "ERR exec syntax"),
        ("N 0", "ERR range npts"),
        ("N 99999", "ERR range npts"),
        ("T -1", "ERR bad ms"),
        ("R 40", "ERR range reg"),
        ("FOO", "ERR unknown command"),
        ("B", "ERR batch syntax"),
        ("   ", "ERR empty"),
        ("Z 5", "ERR range hz"),
    ] {
        assert_eq!(s(&r.ask(q)), e, "{:?}", q);
    }
    // batch: atomic reject / apply
    r.m.lock().unwrap().regs[5] = 0x7777;
    assert_eq!(s(&r.ask("B W 5 2;S zz")), "ERR batch item 2: bad hex word");
    assert_eq!(r.m.lock().unwrap().regs[5], 0x7777);
    let a0 = r.m.lock().unwrap().arms;
    assert_eq!(s(&r.ask("B W 01 0002; S 0000B6B6 ;A 2b 0011;")), "OK");
    assert_eq!(r.m.lock().unwrap().regs[1], 2);
    assert_eq!(r.m.lock().unwrap().arms, a0 + 1);
    let mut big = String::from("B ");
    for _ in 0..301 {
        big.push_str("W 1 1;");
    }
    assert_eq!(s(&r.ask(&big)), "ERR batch too long");
    assert_eq!(s(&r.ask("V")), "TMCD3 1");
    let f = r.ask("  f? \r\n");
    assert_eq!(&f[0..4], b"TO12");
    // timeouts
    r.m.lock().unwrap().dur = Duration::from_secs(2);
    r.ask("W 31 0001");
    let t = Instant::now();
    let f = r.ask("F?");
    assert_eq!(f[10], 6, "timeout snapshot flags");
    assert!(t.elapsed() < Duration::from_millis(600));
    assert_eq!(s(&r.ask("T 5000")), "OK");
    r.m.lock().unwrap().dur = Duration::from_millis(300);
    r.ask("W 31 0002");
    let f = r.ask("F?");
    assert_eq!(f[10], 1);
    r.m.lock().unwrap().trig = false;
    r.ask("W 31 0003");
    let f = r.ask("F?");
    assert_eq!(f[10], 2, "auto-done");
    r.m.lock().unwrap().trig = true;
    r.ask("T 100");
    r.m.lock().unwrap().dur = Duration::from_millis(0);
    // SPI errors
    r.m.lock().unwrap().fail_reg_read = Some(0x0D);
    assert_eq!(s(&r.ask("R 0d")), "ERR lua: spi ioctl failed");
    let f = r.ask("F?");
    assert_eq!(s(&f), "ERR lua: spi ioctl failed");
    assert!(r.recv(Duration::from_millis(300)).is_none(), "exactly one ERR");
    r.m.lock().unwrap().fail_reg_read = None;
    assert_eq!(s(&r.ask("V")), "TMCD3 1");
    let f = r.ask("F?");
    assert_eq!(&f[0..4], b"TO12");
    // info
    let i = s(&r.ask("I"));
    assert!(i.starts_with("TMCD3 2 cs=sysfs bufsiz=4096 chunk=4080 pre=1 spin=0.006 nmax=5000"), "{}", i);
    assert_eq!(s(&r.ask("K")), "K sysfs");
    assert_eq!(s(&r.ask("K 0")), "K sysfs");
    assert_eq!(s(&r.ask("P")), "P 1");
    let e = r.ask("E 5000");
    assert_eq!(e.len(), 5000);
    assert_eq!(&e[0..4], b"TO1E");
    assert_eq!(s(&r.ask("E 3")), "ERR range n");
    r.m.lock().unwrap().regs[0x0F] = 0x1000;
    let m = s(&r.ask("M 5"));
    let p: Vec<&str> = m.split(' ').collect();
    assert_eq!(p[0], "M");
    assert_eq!(p[3], (2 * 4016 + 12).to_string());
    assert_eq!(p[4], "5", "xfers per iteration {}", m);
    // exec / dump
    assert_eq!(s(&r.ask("X echo hi")), "Xhi\n");
    let t = Instant::now();
    assert_eq!(s(&r.ask("X sleep 1; echo late")), "Xlate\n");
    assert!(t.elapsed() >= Duration::from_millis(900));
    std::fs::write("/tmp/tmcd_dump_test", b"0123456789abcdef").unwrap();
    assert_eq!(s(&r.ask("D /tmp/tmcd_dump_test 4 6")), "D456789");
    assert_eq!(s(&r.ask("D /nonexistent/x 0 4")), "ERR open /nonexistent/x");
    assert_eq!(s(&r.ask("D /tmp/tmcd_dump_test 0 0")), "ERR range len");
    // a FIFO must not block the cmd thread (O_NONBLOCK open + regular-file check)
    let fifo = format!("/tmp/tmcd_fifo_test_{}", std::process::id());
    let _ = std::fs::remove_file(&fifo);
    assert!(std::process::Command::new("mkfifo").arg(&fifo).status().unwrap().success());
    let t = Instant::now();
    assert_eq!(s(&r.ask(&format!("D {} 0 4", fifo))), "ERR not a file");
    assert!(t.elapsed() < Duration::from_millis(500));
    let _ = std::fs::remove_file(&fifo);
    // oversized request: one ERR, and the daemon is still in sync
    assert_eq!(s(&r.ask(&format!("R 2c {}", " ".repeat(5000)))), "ERR too long");
    assert_eq!(s(&r.ask("V")), "TMCD3 1");
    // W/ A/ S single
    assert_eq!(s(&r.ask("A 2b 0011")), "OK");
    assert_eq!(s(&r.ask("S 0000B6B6")), "OK");
    // watchdog gap
    let pets = r.pets.lock().unwrap().clone();
    let mut gap = Duration::ZERO;
    for w in pets.windows(2) {
        gap = gap.max(w[1] - w[0]);
    }
    assert!(gap < Duration::from_millis(500), "pet gap {:?}", gap);
    assert!(r.m.lock().unwrap().max_len <= 4096);
    assert_eq!(r.m.lock().unwrap().bad_cs, 0);
    assert_eq!(s(&r.ask("Q")), "BYE");
    r.th.take().unwrap().join().unwrap();
}

#[test]
fn prefetch() {
    let mut r = Rig::start(false);
    r.ask("W 31 0001");
    r.ask("F?");
    // idle prefetch: one frame read and re-armed, then the SPI goes quiet
    std::thread::sleep(Duration::from_millis(100));
    let a = r.nxfer();
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(r.nxfer(), a, "no SPI while the slot is full");
    let a = r.nxfer();
    let f = r.ask("F?");
    assert_eq!(&f[0..4], b"TO12");
    std::thread::sleep(Duration::from_millis(100));
    let used = r.nxfer() - a;
    // prefetched frame: only the next prefetch cycle touches SPI
    assert!(used >= 5, "next prefetch should run, used {}", used);
    // W invalidates
    r.ask("W 31 0002");
    std::thread::sleep(Duration::from_millis(100));
    let a = r.nxfer();
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(r.nxfer(), a, "no prefetch after a state change");
    let a = r.nxfer();
    r.ask("F?");
    assert!(r.nxfer() - a >= 5, "F? after W reads inline/new");
    // P 0: no idle SPI
    r.ask("P 0");
    r.ask("F?");
    std::thread::sleep(Duration::from_millis(50));
    let a = r.nxfer();
    std::thread::sleep(Duration::from_millis(150));
    assert_eq!(r.nxfer(), a, "no idle SPI with P 0");
    assert_eq!(s(&r.ask("P")), "P 0");
    assert_eq!(s(&r.ask("Q")), "BYE");
    r.th.take().unwrap().join().unwrap();
}

#[test]
fn stream() {
    let mut r = Rig::start(false);
    {
        let mut m = r.m.lock().unwrap();
        m.regs[0x0F] = 0;
        m.step = 1;
    }
    assert_eq!(s(&r.ask("U 1")), "OK"); // drain mechanics below: 1 ring unit per sample
    let g = r.ask("GS 100 5");
    assert_eq!(&g[0..4], b"TO1G");
    assert_eq!(u16le(&g, 8), 0);
    r.m.lock().unwrap().regs[0x0F] = 0x40;
    let c = r.recv(Duration::from_secs(2)).expect("push chunk 1");
    assert_eq!(&c[0..4], b"TO1G");
    assert_eq!(u16le(&c, 8), 512);
    assert_eq!(c[16], 0);
    assert_eq!(c[17], 1);
    r.m.lock().unwrap().regs[0x0F] = 0x60;
    let c = r.recv(Duration::from_secs(2)).expect("push chunk 2");
    assert_eq!(u16le(&c, 8), 256);
    assert_eq!(c[16], (512 % 251) as u8);
    assert_eq!(s(&r.ask("GX")), "GX");
    // after GX nothing more is pushed
    r.m.lock().unwrap().regs[0x0F] = 0x80;
    std::thread::sleep(Duration::from_millis(100));
    // drain anything already in flight, then require silence
    while r.recv(Duration::from_millis(50)).is_some() {}
    r.m.lock().unwrap().regs[0x0F] = 0xA0;
    assert!(r.recv(Duration::from_millis(200)).is_none());
    assert_eq!(s(&r.ask("Q")), "BYE");
    r.th.take().unwrap().join().unwrap();
}

#[test]
fn bench_overlap() {
    // emulated costs: ~3.6 ms SPI, ~1.7 ms USB per 4000-pt frame
    let mut fps = [0.0f64; 2];
    for (k, pre) in ["P 0", "P 1"].iter().enumerate() {
        let mut r = Rig::start(true);
        r.ask(pre);
        r.ask("W 31 0001");
        for _ in 0..5 {
            r.ask("F?");
        }
        let n = 200;
        let t = Instant::now();
        for _ in 0..n {
            let f = r.ask("F?");
            assert_eq!(f.len(), 8016);
        }
        fps[k] = n as f64 / t.elapsed().as_secs_f64();
        r.ask("Q");
        r.th.take().unwrap().join().unwrap();
    }
    eprintln!("BENCH serial(P 0) {:.0} fps, overlapped(P 1) {:.0} fps", fps[0], fps[1]);
    assert!(fps[1] > fps[0] * 1.1, "overlap should beat serial: {:?}", fps);
}

#[test]
fn chmask() {
    let mut r = Rig::start(false);
    let start = (0x800i64 - 4000).rem_euclid(0x14000) as u32;
    let samp = |a: usize| ((a % 0x14000) % 251) as u8;
    for (m, lb, chadd) in [("1", 0x11u8, 0usize), ("2", 0x21, 1)] {
        assert_eq!(s(&r.ask(&format!("C {}", m))), "OK");
        assert!(s(&r.ask("I")).contains(&format!(" chm={} ", m)));
        let f = r.ask("F?");
        assert_eq!(f.len(), 16 + 4000, "one lane");
        assert_eq!(f[11], lb);
        for i in 0..4000 {
            assert_eq!(f[16 + i], samp(start as usize + 2 * i + chadd), "C {} sample {}", m, i);
        }
    }
    {
        let mut m = r.m.lock().unwrap();
        m.regs[0x0F] = 0;
        m.step = 1;
    }
    assert_eq!(s(&r.ask("U 1")), "OK"); // drain mechanics below: 1 ring unit per sample
    r.ask("G R");
    r.m.lock().unwrap().regs[0x0F] = 0x40;
    let g = r.ask("G");
    assert_eq!(u16le(&g, 8), 512);
    assert_eq!(g[11], 0x21);
    assert_eq!(g.len(), 16 + 512);
    assert_eq!(g[16], samp(1));
    assert_eq!(s(&r.ask("C 3")), "OK");
    {
        let mut m = r.m.lock().unwrap();
        m.regs[0x0F] = 0x100;
        m.step = 2;
    }
    assert_eq!(s(&r.ask("U 2")), "OK");
    check_frame(&r.ask("F?"), 4000, 1, start);
    for q in ["C 0", "C 4", "C"] {
        assert!(s(&r.ask(q)).starts_with("ERR"), "{}", q);
    }
    assert_eq!(s(&r.ask("Q")), "BYE");
    r.th.take().unwrap().join().unwrap();
}

#[test]
fn stream_peak_trailer() {
    let mut r = Rig::start(false);
    assert_eq!(s(&r.ask("GP")), "GP 0");
    {
        let mut m = r.m.lock().unwrap();
        m.regs[0x0F] = 0;
        m.step = 1;
        m.regs[0x15] = 0xF010;
        m.regs[0x18] = 0xE820;
    }
    assert_eq!(s(&r.ask("U 1")), "OK");
    r.ask("G R");
    r.m.lock().unwrap().regs[0x0F] = 0x40;
    // default: no trailer, flags bit3 clear (old hosts see the same bytes as before)
    let g = r.ask("G");
    assert_eq!(g.len(), 16 + 2 * 512);
    assert_eq!(g[10] & 8, 0);
    assert_eq!(s(&r.ask("GP 1")), "GP 1");
    r.m.lock().unwrap().regs[0x0F] = 0x80;
    let g = r.ask("G");
    assert_eq!(u16le(&g, 8), 512);
    assert_eq!(g[10] & 8, 8);
    assert_eq!(g.len(), 16 + 2 * 512 + 8);
    let t = &g[16 + 2 * 512..];
    assert_eq!(u16le(t, 0), 0xF010);
    assert_eq!(u16le(t, 6), 0xE820);
    assert_eq!(s(&r.ask("GP 0")), "GP 0");
    assert_eq!(s(&r.ask("Q")), "BYE");
    r.th.take().unwrap().join().unwrap();
}

#[test]
#[ignore = "needs the cold-boot register table captured from your own scope (src/coldseq.rs is empty in the public repo)"]
fn cold_replay_writes_the_whole_table() {
    let m = std::sync::Arc::new(std::sync::Mutex::new(Model::new(false)));
    let mut b: Box<dyn tmcd::hal::Bus> = Box::new(MockBus { m: m.clone() });
    let mut pets = 0;
    let (id, _st) = tmcd::coldinit::fpga(b.as_mut(), &mut || pets += 1, false).unwrap();
    assert_eq!(id, 0x1234);
    let m = m.lock().unwrap();
    assert!(m.raw.len() > 300 && pets > 5);
    assert_eq!(m.raw[0], [0xA8, 0x76, 0, 0]);
    assert!(m.raw.iter().any(|w| w.len() == 2050 && w[..4] == [0xA9, 0x01, 0xFE, 0x07]));
    assert_eq!(m.raw.last().unwrap()[..], [0xA8, 0x56, 0x08, 0x01]);
    assert!(!m.raw.iter().any(|w| w[..4] == [0xA8, 0x7E, 0x07, 0xF8]), "replay must stop before the first arm");
}

#[test]
fn stream_ram_buffer() {
    // GB 1: the reader thread drains the FPGA ring into RAM, so a host that polls far less often than the ring
    // turns over still gets every sample, in order and without gap flags
    let mut r = Rig::start(false);
    let samp = |a: u64| ((a % 0x14000) % 251) as u8;
    assert_eq!(s(&r.ask("C 1")), "OK");
    {
        let mut m = r.m.lock().unwrap();
        m.regs[0x0F] = 0;
        m.step = 1;
    }
    assert_eq!(s(&r.ask("U 1")), "OK"); // drain mechanics below: 1 ring unit per sample
    assert!(s(&r.ask("GB 1")).starts_with("GB 1 "));
    let g = r.ask("G R");
    assert_eq!(u16le(&g, 8), 0);
    // G R only flags the reset; the drain thread takes the ring cursor on its next step. Wait for that step
    // (GB zeroes drains, and a step of the old gen never counts) or a writer step before it is not part of the stream
    let t0 = std::time::Instant::now();
    while !s(&r.ask("GB")).split(' ').any(|w| w.strip_prefix("drains=").is_some_and(|v| v != "0")) {
        assert!(t0.elapsed() < Duration::from_secs(2), "drain thread never ran after G R");
        std::thread::sleep(Duration::from_millis(1));
    }
    let mm = r.m.clone();
    // writer: 3 ring turns in 1024-unit steps (128 per reg0F), 2 ms apart
    let wr = std::thread::spawn(move || {
        for k in 1..=(3 * 0x14000 / 1024) as u32 {
            mm.lock().unwrap().regs[0x0F] = ((k * 128) % (0x14000 / 8)) as u16;
            std::thread::sleep(Duration::from_millis(2));
        }
    });
    std::thread::sleep(Duration::from_millis(400)); // host silent for 1.6 ring turns (50 ms of ring at 2.5 MS/s)
    let mut got: Vec<u8> = vec![];
    let mut flags = 0u8;
    let t0 = std::time::Instant::now();
    while got.len() < 3 * 0x14000 && t0.elapsed() < Duration::from_secs(5) {
        let g = r.ask("G");
        let n = u16le(&g, 8);
        assert_eq!(g[11], 0x11);
        assert_eq!(g.len(), 16 + n);
        flags |= g[10];
        got.extend_from_slice(&g[16..]);
        if n == 0 {
            std::thread::sleep(Duration::from_millis(1));
        }
    }
    wr.join().unwrap();
    assert_eq!(got.len(), 3 * 0x14000);
    assert_eq!(flags & 1, 0, "no gap");
    for (i, &v) in got.iter().enumerate() {
        assert_eq!(v, samp(i as u64), "sample {}", i);
    }
    let st = s(&r.ask("GB"));
    assert!(st.contains("fovf=0 rovf=0"), "{}", st);
    // a new G R starts over; F? stops the drain, the next plain G reports the gap
    assert_eq!(u16le(&r.ask("G R"), 8), 0);
    r.ask("F?");
    std::thread::sleep(Duration::from_millis(50));
    let g = r.ask("G");
    assert_eq!(g[10] & 1, 1, "gap after frame mode");
    assert!(s(&r.ask("GB 0")).starts_with("GB 0 "));
    assert_eq!(s(&r.ask("Q")), "BYE");
    r.th.take().unwrap().join().unwrap();
}

#[test]
fn host_leave_restores_local_prefetch_and_offset() {
    use std::sync::atomic::Ordering::SeqCst;
    let mut r = Rig::start(false);
    let sh = r.sh.lock().unwrap().clone().unwrap();
    let off = |sh: &tmcd::engine::Shared| sh.fpga.lock().unwrap().trig_off;
    assert_eq!(s(&r.ask("P 0")), "OK");
    assert_eq!(s(&r.ask("O 123")), "OK");
    assert!(!sh.pre_en.load(SeqCst) && off(&sh) == 123);
    // host gone: the screen gets its own defaults
    sh.host_left();
    assert!(sh.pre_en.load(SeqCst) && off(&sh) == 0);
    sh.host_left(); // repeated edge keeps the parked host values
    // host back: its values return before its first command is handled
    assert_eq!(s(&r.ask("O")), "ERR O offset");
    assert!(!sh.pre_en.load(SeqCst) && off(&sh) == 123);
    assert_eq!(s(&r.ask("P")), "P 0");
    // host changes values while active, leaves again: new values are parked
    r.ask("O 7");
    sh.host_left();
    assert_eq!(off(&sh), 0);
    r.ask("P");
    assert_eq!(off(&sh), 7);
    // nothing to park when the host never changed anything
    r.ask("P 1");
    r.ask("O 0");
    sh.host_left();
    r.ask("P");
    assert!(sh.pre_en.load(SeqCst) && off(&sh) == 0);
}

fn gb_rig() -> Rig {
    let mut r = Rig::start(false);
    assert_eq!(s(&r.ask("C 1")), "OK");
    {
        let mut m = r.m.lock().unwrap();
        m.regs[0x0F] = 0;
        m.step = 1;
    }
    assert_eq!(s(&r.ask("U 1")), "OK"); // drain mechanics below: 1 ring unit per sample
    assert!(s(&r.ask("GB 1")).starts_with("GB 1 "));
    assert_eq!(u16le(&r.ask("G R"), 8), 0); // drain is live now
    r
}

#[test]
fn gs_during_gb_stops_drain() {
    let mut r = gb_rig();
    r.m.lock().unwrap().regs[0x0F] = 0x20;
    std::thread::sleep(Duration::from_millis(50)); // drain eats the first 256
    let g = r.ask("GS 100 5");
    assert_eq!(&g[0..4], b"TO1G");
    r.m.lock().unwrap().regs[0x0F] = 0x40;
    let c = r.recv(Duration::from_secs(2)).expect("push chunk");
    assert_eq!(u16le(&c, 8), 256, "drain must not take ring data from the push stream");
    assert_eq!(c[16], (256 % 251) as u8);
    assert_eq!(s(&r.ask("GX")), "GX");
    assert_eq!(s(&r.ask("Q")), "BYE");
    r.th.take().unwrap().join().unwrap();
}

#[test]
fn gp_after_gb_reads_ring_directly() {
    let mut r = gb_rig();
    r.m.lock().unwrap().regs[0x0F] = 0x40;
    std::thread::sleep(Duration::from_millis(50)); // drain eats 512
    assert_eq!(s(&r.ask("GP 1")), "GP 1");
    r.m.lock().unwrap().regs[0x0F] = 0x80;
    std::thread::sleep(Duration::from_millis(50)); // a live drain would take these 512
    let g = r.ask("G");
    assert_eq!(u16le(&g, 8), 512);
    assert_eq!(g[10] & 8, 8, "peak trailer present");
    assert_eq!(g[16], (512 % 251) as u8);
    assert_eq!(s(&r.ask("GP 0")), "GP 0");
    assert_eq!(s(&r.ask("Q")), "BYE");
    r.th.take().unwrap().join().unwrap();
}

#[test]
fn g_after_idle_restarts_drain_with_gap() {
    let mut r = gb_rig();
    r.m.lock().unwrap().regs[0x0F] = 0x40;
    std::thread::sleep(Duration::from_millis(3600)); // > BB_IDLE_NS
    let g = r.ask("G");
    std::thread::sleep(Duration::from_millis(100)); // drain restarts and anchors on the ring head
    assert_eq!(g[10] & 1, 1, "gap flag after idle");
    r.m.lock().unwrap().regs[0x0F] = 0x80;
    std::thread::sleep(Duration::from_millis(100));
    let g = r.ask("G");
    assert_eq!(u16le(&g, 8), 512, "drain is live again");
    assert_eq!(g[10] & 1, 0);
    assert_eq!(s(&r.ask("Q")), "BYE");
    r.th.take().unwrap().join().unwrap();
}

#[test]
fn ch1x2_step1_frame_crosses_ring_end() {
    // 1ch 250 MS/s: one ring unit per lane sample (U 1); a window over the ring end must stay contiguous
    let mut r = Rig::start(false);
    let ring = 0x14000u32;
    assert_eq!(s(&r.ask("U 1")), "OK");
    for q in ["U 0", "U 3", "U"] {
        assert!(s(&r.ask(q)).starts_with("ERR"), "{}", q);
    }
    let wp = 0x40u32 << 3; // trigger 512 units after the wrap, window starts 1488 units before it
    {
        let mut m = r.m.lock().unwrap();
        m.step = 1;
        m.regs[0x0F] = (wp / 8) as u16;
    }
    let f = r.ask("F?");
    assert_eq!(u16le(&f, 8), 4000);
    let start = (wp as i64 - 2000).rem_euclid(ring as i64) as usize;
    for i in 0..4000 {
        assert_eq!(f[16 + i], (((start + i) % 0x14000) % 251) as u8, "ch1 sample {}", i);
        assert_eq!(f[16 + 4000 + i], (((start + i + 1) % 0x14000) % 251) as u8, "ch2 sample {}", i);
    }
    assert_eq!(s(&r.ask("Q")), "BYE");
    r.th.take().unwrap().join().unwrap();
}

fn set_wp(r: &Rig, units: u32) {
    r.m.lock().unwrap().regs[0x0F] = ((units % 0x14000) / 8) as u16;
}

/// direct G, steady ~100k units/s, then the host is away for `stall_ms`; returns (gap flag, n) of the next reply
fn direct_g_run(stall_ms: u64) -> (u8, usize) {
    let mut r = Rig::start(false);
    assert_eq!(s(&r.ask("C 1")), "OK");
    r.m.lock().unwrap().step = 1;
    assert_eq!(s(&r.ask("U 1")), "OK");
    set_wp(&r, 0);
    assert_eq!(u16le(&r.ask("G R"), 8), 0);
    let mut wp = 0u32;
    for _ in 0..10 {
        std::thread::sleep(Duration::from_millis(20));
        wp += 2048;
        set_wp(&r, wp);
        let g = r.ask("G");
        assert_eq!(u16le(&g, 8), 2048);
        assert_eq!(g[10] & 1, 0, "steady stream has no gap");
    }
    std::thread::sleep(Duration::from_millis(stall_ms));
    wp += 128; // the ring position alone says "128 new samples"
    set_wp(&r, wp);
    let g = r.ask("G");
    assert_eq!(&g[0..4], b"TO1G");
    let out = (g[10] & 1, u16le(&g, 8));
    assert_eq!(s(&r.ask("Q")), "BYE");
    r.th.take().unwrap().join().unwrap();
    out
}

#[test]
fn direct_g_flags_gap_when_reader_was_away_a_ring_turn() {
    assert_eq!(direct_g_run(1000), (1, 128), "1 s at ~100k/s = 1.2 ring turns: gap, newest 128 delivered");
    assert_eq!(direct_g_run(100), (0, 128), "100 ms is well under a turn: no gap");
}

#[test]
fn gb_drain_flags_gap_when_it_was_starved_a_ring_turn() {
    let mut r = gb_rig();
    let mut wp = 0u32;
    for _ in 0..15 {
        std::thread::sleep(Duration::from_millis(20));
        wp += 4096;
        set_wp(&r, wp);
    }
    std::thread::sleep(Duration::from_millis(30));
    let sh = r.sh.lock().unwrap().clone().unwrap();
    {
        // a long command (M, slow B) holds the SPI lock: the drain waits, the FPGA keeps writing
        let _hold = sh.fpga.lock().unwrap();
        std::thread::sleep(Duration::from_millis(1000));
        wp += 128;
        set_wp(&r, wp);
    }
    std::thread::sleep(Duration::from_millis(100));
    let mut flags = 0u8;
    let mut total = 0usize;
    for _ in 0..10 {
        let g = r.ask("G");
        flags |= g[10];
        total += u16le(&g, 8);
        if total >= 15 * 4096 + 128 {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(flags & 1, 1, "gap must be reported");
    let st = s(&r.ask("GB"));
    assert!(st.contains("fovf=1"), "{}", st);
    assert_eq!(s(&r.ask("Q")), "BYE");
    r.th.take().unwrap().join().unwrap();
}

#[test]
fn gb_z_large_reply_is_opt_in() {
    let mut r = gb_rig(); // one lane, step 1
    std::thread::sleep(Duration::from_millis(50)); // the drain anchors its cursor at the ring head first
    set_wp(&r, 0x6000); // 24576 samples waiting
    std::thread::sleep(Duration::from_millis(100));
    // default: 2*NMAX for one lane, as before
    let g = r.ask("G");
    assert_eq!(u16le(&g, 8), 10000, "{:?}", &g[..16]);
    assert_eq!(g.len(), 16 + 10000);
    let e = r.ask("GB Z 99999");
    assert!(s(&e).starts_with("ERR"), "{:?}", s(&e));
    assert_eq!(s(&r.ask("GB Z 16000")), "GBZ 16000");
    let g = r.ask("G");
    assert_eq!(u16le(&g, 8), 14576, "the rest, below the cap");
    assert_eq!(g.len(), 16 + 14576);
    assert_eq!(g[16], (10000 % 251) as u8, "continues where the small reply stopped");
    assert_eq!(g[16 + 14575], (24575 % 251) as u8);
    assert_eq!(u32le(&g, 4), 24576);
    // a reply of exactly 16 + 496 = 512 bytes would end without a short packet: one sample is held back
    set_wp(&r, 0x6000 + 4096);
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(s(&r.ask("GB Z 496")), "GBZ 496");
    let g = r.ask("G");
    assert_eq!(u16le(&g, 8), 495);
    assert_ne!(g.len() % 512, 0);
    let g2 = r.ask("G");
    assert_eq!(g2[16], ((24576 + 495) % 251) as u8, "the held-back sample comes first next time");
    assert_eq!(u16le(&g2, 8), 495);
    // GB Z 0 = the old limits again
    assert_eq!(s(&r.ask("GB Z 0")), "GBZ 0");
    assert_eq!(u16le(&r.ask("G"), 8), 4096 - 2 * 495, "remaining backlog");
    assert!(s(&r.ask("GB 0")).starts_with("GB 0 "));
    assert_eq!(s(&r.ask("Q")), "BYE");
    r.th.take().unwrap().join().unwrap();
}

#[test]
fn gb_drain_keeps_the_reset_across_an_spi_error() {
    let mut r = gb_rig();
    std::thread::sleep(Duration::from_millis(50));
    set_wp(&r, 4096);
    std::thread::sleep(Duration::from_millis(50)); // drain cursor is now at 4096
    r.m.lock().unwrap().fail_reg_read = Some(0x0F);
    assert_eq!(u16le(&r.ask("G R"), 8), 0);
    std::thread::sleep(Duration::from_millis(30)); // the drain tries, fails, must keep asking for the reset
    set_wp(&r, 8192);
    r.m.lock().unwrap().fail_reg_read = None;
    std::thread::sleep(Duration::from_millis(50));
    let g = r.ask("G");
    assert_eq!(u16le(&g, 8), 0, "stale cursor would deliver 4096 old samples under the new stream");
    assert_eq!(s(&r.ask("Q")), "BYE");
    r.th.take().unwrap().join().unwrap();
}

#[test]
fn stream_reads_the_interleaved_ring_at_its_step() {
    // the stream ring is the frame one (2 units per lane sample): 1024 new units = 512 samples per lane, contiguous,
    // CH2 one unit after CH1, no stale second half (29.10: step 1 sent 1024 samples, the 2nd half a ring turn old)
    let mut r = Rig::start(false);
    let samp = |a: u64| ((a % 0x14000) % 251) as u8;
    r.m.lock().unwrap().regs[0x0F] = 0;
    assert_eq!(u16le(&r.ask("G R"), 8), 0);
    let mut pos = 0u64;
    for k in 1..=6u32 {
        set_wp(&r, (k * 1024 + 0x13000) % 0x14000); // crosses the ring end on the way
        let g = r.ask("G");
        let n = u16le(&g, 8);
        let n_exp = if k == 1 { (0x13000 + 1024) / 2 } else { 512 };
        let n_exp = n_exp.min(tmcd::fpga::NMAX);
        assert_eq!(n, n_exp, "step {}", k);
        assert_eq!(g[10] & 1, if k == 1 { 1 } else { 0 }, "step {}: only the first read is capped", k);
        let first = if k == 1 { (0x13000 + 1024 - 2 * n_exp) as u64 } else { pos };
        for i in 0..n {
            assert_eq!(g[16 + i], samp(first + 2 * i as u64), "ch1 step {} sample {}", k, i);
            assert_eq!(g[16 + n + i], samp(first + 2 * i as u64 + 1), "ch2 step {} sample {}", k, i);
        }
        pos = (first + 2 * n as u64) % 0x14000;
        // header ptr = samples since G R (skipped ones included): the host checks ptr - n against the last ptr
        assert_eq!(u32le(&g, 4) as usize, (0x13000 + 1024) / 2 + (k as usize - 1) * 512, "ptr step {}", k);
    }
    assert_eq!(s(&r.ask("Q")), "BYE");
    r.th.take().unwrap().join().unwrap();
}

fn mirror(r: &Rig) -> (u32, usize, f64, u8, bool, Vec<u8>, bool) {
    let sh = r.sh.lock().unwrap().clone().unwrap();
    let m = sh.mirror.lock().unwrap();
    (m.seq, m.n, m.dec, m.chm, m.stream, m.d.clone(), m.hv.is_some())
}

#[test]
fn mirror_copies_frames_for_the_screen() {
    // the on-scope screen may not read the FPGA while the host is active: it draws the copy of the host's frames
    let mut r = Rig::start(false);
    assert!(s(&r.ask("HV 1e6 0.001 1 1")).starts_with("ERR HV"));
    assert!(s(&r.ask("HV 1e6 0.001 1 1 0 128 0 5 25 128")).starts_with("ERR HV"), "cpd 0 refused");
    assert_eq!(s(&r.ask("HV 1e8 1e-6 1 1 25 120 0 5 25.6 128")), "OK");
    let (_, _, _, _, _, _, hv) = mirror(&r);
    assert!(hv);
    let f = r.ask("F?");
    let n = u16le(&f, 8);
    assert_eq!(n, 4000);
    let (seq, mn, dec, chm, stream, d, _) = mirror(&r);
    assert!(seq >= 1);
    assert_eq!((mn, dec, chm, stream), (4000, 1.0, 3, false));
    assert_eq!(&d[..2 * n], &f[16..16 + 2 * n], "both lanes as sent");
    // a 5000-sample frame is min/max-reduced to 4000, still in time order
    assert_eq!(s(&r.ask("N 5000")), "OK");
    std::thread::sleep(Duration::from_millis(110)); // one picture per 100 ms
    let f = r.ask("F?");
    let (seq2, mn, dec, _, _, d, _) = mirror(&r);
    assert!(seq2 > seq);
    assert_eq!((mn, dec), (4000, 1.25));
    let ch1 = &f[16..16 + 5000];
    let (lo, hi) = (*ch1[..2].iter().min().unwrap(), *ch1[..2].iter().max().unwrap());
    assert!(d[0].min(d[1]) == lo && d[0].max(d[1]) == hi, "first bucket {:?} vs {:?}", &d[..2], &ch1[..2]);
    assert_eq!(s(&r.ask("Q")), "BYE");
    r.th.take().unwrap().join().unwrap();
}

#[test]
fn mirror_takes_the_stopped_hosts_picture() {
    // the stopped host sends what it draws (MV): the screen keeps following its zoom/scroll of the record
    let mut r = Rig::start(false);
    let hx = |v: &[u8]| v.iter().map(|b| format!("{:02x}", b)).collect::<String>();
    let a: Vec<u8> = (0..1580).map(|i| (i % 200) as u8).collect();
    let b: Vec<u8> = (0..1580).map(|i| 255 - (i % 100) as u8).collect();
    assert!(s(&r.ask(&format!("MV 3 0 {}", hx(&a)))).starts_with("ERR MV"), "no HV yet");
    assert_eq!(s(&r.ask("HV 1e6 0.002 1 1 25 128 1 1 25 128")), "OK");
    let (seq0, ..) = mirror(&r);
    assert_eq!(s(&r.ask(&format!("MV 3 0 {}", hx(&a)))), "OK");
    assert_eq!(mirror(&r).0, seq0, "half a picture is not published");
    assert!(s(&r.ask(&format!("MV 3 1 {}", hx(&b[..1000])))).starts_with("ERR MV"), "lengths differ");
    assert_eq!(s(&r.ask(&format!("MV 3 1 {}", hx(&b)))), "OK");
    let (seq, n, dec, chm, stream, d, _) = mirror(&r);
    assert_eq!(seq, seq0.wrapping_add(1));
    assert_eq!((n, chm, stream), (1580, 3, true));
    assert!((dec - 1e6 * 0.002 * 10.0 / 1580.0).abs() < 1e-9, "spans the 10 divisions: {}", dec);
    assert_eq!(&d[..1580], &a[..]);
    assert_eq!(&d[1580..3160], &b[..]);
    // CH2 alone; CH2 before CH1 of a 2-channel picture is refused
    assert!(s(&r.ask(&format!("MV 3 1 {}", hx(&b)))).starts_with("ERR MV"));
    assert_eq!(s(&r.ask(&format!("MV 2 1 {}", hx(&b)))), "OK");
    let (seq2, _, _, chm, ..) = mirror(&r);
    assert_eq!((seq2, chm), (seq.wrapping_add(1), 2));
    for bad in ["MV 3 0 0g", "MV 3 0 123", "MV 4 0 0000", "MV 1 1 00000000000000000000000000000000", "MV 3 0"] {
        assert!(s(&r.ask(bad)).starts_with("ERR MV"), "{}", bad);
    }
    assert_eq!(s(&r.ask("Q")), "BYE");
    r.th.take().unwrap().join().unwrap();
}

#[test]
fn mirror_rolls_the_stream_over_the_host_screen() {
    let mut r = gb_rig();
    // 1 MS/s, 2 ms/div: 20000 samples on the host's screen -> 2000 buckets of 10
    assert_eq!(s(&r.ask("HV 1e6 0.002 1 1 25 128 0 1 25 128")), "OK");
    let mm = r.m.clone();
    let wr = std::thread::spawn(move || {
        for k in 1..=200u32 {
            mm.lock().unwrap().regs[0x0F] = ((k * 128) % (0x14000 / 8)) as u16;
            std::thread::sleep(Duration::from_millis(2));
        }
    });
    let t0 = Instant::now();
    loop {
        let _ = r.ask("G");
        let (seq, _, _, _, stream, _, _) = mirror(&r);
        if stream && seq >= 3 {
            break;
        }
        assert!(t0.elapsed() < Duration::from_secs(3), "no stream picture");
        std::thread::sleep(Duration::from_millis(2));
    }
    wr.join().unwrap();
    let (_, n, dec, chm, _, d, _) = mirror(&r);
    assert_eq!((n, dec, chm), (4000, 5.0, 1));
    assert!(d[4000..].iter().all(|&v| v == 128), "CH2 not read: flat");
    // samples count up mod 251; at 1 MS/s the roll looks at every 4th sample (MIRROR_SPS 250k), so a bucket of 10
    // spans x..x+8 (x+9 when a chunk boundary restarts the stride) unless it wraps
    let (mut ok, mut written) = (0, 0);
    for j in 0..2000 {
        let (x, y) = (d[2 * j], d[2 * j + 1]);
        if (x, y) == (128, 128) {
            continue;
        }
        written += 1;
        if (8..=9).contains(&(y as i32 - x as i32)) {
            ok += 1;
        }
    }
    assert!(written > 100 && ok * 10 >= written * 9, "{} of {} buckets ascending by 8..9", ok, written);
    assert_eq!(s(&r.ask("Q")), "BYE");
    r.th.take().unwrap().join().unwrap();
}
