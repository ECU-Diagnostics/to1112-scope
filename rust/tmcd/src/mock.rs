//! Host-side test doubles: an FPGA model behind `Bus`, a USB-TMC channel, a watchdog recorder.
use crate::fpga::RING;
use crate::hal::{Bus, Usb, Wd};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub struct Model {
    pub regs: [u16; 256],
    pub armed_at: Option<Instant>,
    /// time after arm until the acquisition is done
    pub dur: Duration,
    pub trig: bool,
    pub nxfer: u64,
    pub max_len: usize,
    pub bad_cs: u64,
    pub fail_next: u32,
    pub fail_reg_read: Option<u32>,
    pub arms: u64,
    pub writes: Vec<(u8, u16)>,
    /// emulated SPI cost: base + per byte (ns)
    pub base_ns: u64,
    pub byte_ns: u64,
    pub bufsiz: usize,
    /// raw write-only transfers (Bus::write)
    pub raw: Vec<Vec<u8>>,
    /// ring units per returned byte of a bulk read: 2 for the interleaved ring (frames and G), 1 in the 1ch mode (U 1)
    pub step: u32,
}

impl Model {
    pub fn new(realistic: bool) -> Model {
        let mut regs = [0u16; 256];
        regs[0x0C] = 0x1234;
        regs[0x0E] = 0x0100 + 504; // end of the post window, 2*2016 units after the trigger
        regs[0x0F] = 0x0100;
        Model {
            regs,
            armed_at: None,
            dur: Duration::from_millis(0),
            trig: true,
            nxfer: 0,
            max_len: 0,
            bad_cs: 0,
            fail_next: 0,
            fail_reg_read: None,
            arms: 0,
            writes: vec![],
            base_ns: if realistic { 20_000 } else { 0 },
            byte_ns: if realistic { 440 } else { 0 },
            bufsiz: 4096,
            raw: vec![],
            step: crate::fpga::FRAME_STEP,
        }
    }
    pub fn sample(a: u32) -> u8 {
        ((a % RING) % 251) as u8
    }
}

pub struct MockBus {
    pub m: Arc<Mutex<Model>>,
}

fn wait_ns(ns: u64) {
    if ns >= 150_000 {
        std::thread::sleep(Duration::from_nanos(ns));
    } else {
        let t = Instant::now();
        while (t.elapsed().as_nanos() as u64) < ns {
            std::hint::spin_loop();
        }
    }
}

impl Bus for MockBus {
    fn xfer(&mut self, hdr: &[u8], rx: &mut [u8], _speed: u32) -> bool {
        let cost;
        {
            let mut m = self.m.lock().unwrap();
            m.nxfer += 1;
            if rx.len() > m.max_len {
                m.max_len = rx.len();
            }
            if rx.len() > m.bufsiz {
                m.bad_cs += 1;
                return false;
            }
            if m.fail_next > 0 {
                m.fail_next -= 1;
                return false;
            }
            for b in rx.iter_mut() {
                *b = 0;
            }
            match hdr[0] {
                0xA0 => {
                    let reg = (hdr[1] >> 2) as usize;
                    if m.fail_reg_read == Some(reg as u32) {
                        return false;
                    }
                    let v = if reg == 0x0D {
                        // bits 6, 7: PLLs locked (the board reads 0x10E0 after the cold init)
                        0xC0 | match m.armed_at {
                            Some(t) if t.elapsed() >= m.dur => 2 | (m.trig as u16),
                            _ => 0,
                        }
                    } else {
                        m.regs[reg]
                    };
                    rx[2] = v as u8;
                    rx[3] = (v >> 8) as u8;
                }
                0xA8 => {
                    if hdr[1] == 0x7A {
                        m.writes.push((0x7A, 0));
                    } else {
                        let v = (hdr[2] as u16) << 8 | hdr[3] as u16;
                        let r = hdr[1];
                        m.regs[r as usize] = v;
                        m.writes.push((r, v));
                        if r == 0x7E {
                            m.armed_at = Some(Instant::now());
                            m.arms += 1;
                        }
                    }
                }
                0xA1 => {
                    let a = (hdr[1] as u32) << 16 | (hdr[2] as u32) << 8 | hdr[3] as u32;
                    if a > RING {
                        m.bad_cs += 1;
                    }
                    for i in 16..rx.len() {
                        rx[i] = Model::sample(a + (i - 16) as u32 * m.step);
                    }
                }
                _ => {}
            }
            cost = m.base_ns + m.byte_ns * rx.len() as u64;
        }
        wait_ns(cost);
        true
    }
    fn write(&mut self, tx: &[u8], _speed: u32) -> bool {
        let mut m = self.m.lock().unwrap();
        m.nxfer += 1;
        if tx.len() > m.bufsiz {
            return false;
        }
        if tx.len() == 4 && tx[0] == 0xA8 && tx[1] != 0x7A {
            m.regs[tx[1] as usize] = (tx[2] as u16) << 8 | tx[3] as u16;
        }
        m.raw.push(tx.to_vec());
        true
    }
    fn cs_select(&mut self, _w: bool) -> &'static str {
        "sysfs"
    }
    fn cs_mode(&self) -> &'static str {
        "sysfs"
    }
    fn bufsiz(&self) -> usize {
        self.m.lock().unwrap().bufsiz
    }
}

pub struct Chan {
    pub to_dev: VecDeque<Vec<u8>>,
    pub from_dev: Vec<(Instant, Vec<u8>)>,
    pub wr_base_ns: u64,
    pub wr_byte_ns: u64,
}

pub struct MockUsb {
    pub c: Arc<Mutex<Chan>>,
}

impl Usb for MockUsb {
    fn read(&mut self, buf: &mut [u8]) -> isize {
        match self.c.lock().unwrap().to_dev.pop_front() {
            Some(v) => {
                let n = v.len().min(buf.len());
                buf[..n].copy_from_slice(&v[..n]);
                n as isize
            }
            None => 0,
        }
    }
    fn write(&mut self, buf: &[u8]) -> isize {
        let cost = {
            let c = self.c.lock().unwrap();
            c.wr_base_ns + c.wr_byte_ns * buf.len() as u64
        };
        wait_ns(cost);
        self.c.lock().unwrap().from_dev.push((Instant::now(), buf.to_vec()));
        buf.len() as isize
    }
}

pub struct MockWd {
    pub pets: Arc<Mutex<Vec<Instant>>>,
}
impl Wd for MockWd {
    fn pet(&mut self) {
        self.pets.lock().unwrap().push(Instant::now());
    }
}

/// A running daemon on mock hardware.
pub struct Rig {
    pub m: Arc<Mutex<Model>>,
    pub c: Arc<Mutex<Chan>>,
    pub pets: Arc<Mutex<Vec<Instant>>>,
    pub sh: Arc<Mutex<Option<Arc<crate::engine::Shared>>>>,
    pub th: Option<std::thread::JoinHandle<()>>,
    taken: usize,
}

impl Rig {
    pub fn start(realistic: bool) -> Rig {
        let m = Arc::new(Mutex::new(Model::new(realistic)));
        let c = Arc::new(Mutex::new(Chan {
            to_dev: VecDeque::new(),
            from_dev: vec![],
            wr_base_ns: if realistic { 100_000 } else { 0 },
            wr_byte_ns: if realistic { 200 } else { 0 },
        }));
        let pets = Arc::new(Mutex::new(vec![]));
        let shs = Arc::new(Mutex::new(None));
        let (m2, c2, p2, s2) = (m.clone(), c.clone(), pets.clone(), shs.clone());
        let th = std::thread::spawn(move || {
            crate::run(
                Box::new(MockBus { m: m2 }),
                Box::new(MockUsb { c: c2 }),
                Box::new(MockWd { pets: p2 }),
                crate::Config { marker: None, ui: false },
                &move |sh| {
                    *s2.lock().unwrap() = Some(sh.clone());
                },
            );
        });
        let r = Rig { m, c, pets, sh: shs, th: Some(th), taken: 0 };
        while r.sh.lock().unwrap().is_none() {
            std::thread::sleep(Duration::from_millis(1));
        }
        r
    }

    pub fn send(&mut self, req: &[u8]) {
        self.c.lock().unwrap().to_dev.push_back(req.to_vec());
    }

    /// next device-to-host message (blocking up to `to`)
    pub fn recv(&mut self, to: Duration) -> Option<Vec<u8>> {
        let t = Instant::now();
        loop {
            {
                let c = self.c.lock().unwrap();
                if c.from_dev.len() > self.taken {
                    let v = c.from_dev[self.taken].1.clone();
                    drop(c);
                    self.taken += 1;
                    return Some(v);
                }
            }
            if t.elapsed() > to {
                return None;
            }
            std::thread::sleep(Duration::from_micros(100));
        }
    }

    pub fn ask(&mut self, req: &str) -> Vec<u8> {
        self.send(req.as_bytes());
        self.recv(Duration::from_secs(10)).unwrap_or_else(|| b"<<NO REPLY>>".to_vec())
    }

    pub fn nxfer(&self) -> u64 {
        self.m.lock().unwrap().nxfer
    }
}
