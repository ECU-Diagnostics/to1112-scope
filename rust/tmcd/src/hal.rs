//! Hardware abstraction: SPI bus + chip select, USB-TMC device, watchdog.
//! Real implementations talk to spidev / /dev/mem / usb_tmc / /dev/watchdog;
//! `mock.rs` provides test doubles for the same traits.

use std::ffi::CString;
use std::time::{Duration, Instant};

pub trait Bus: Send {
    /// One chip-select framed SPI transfer of `rx.len()` bytes. The bytes sent are `hdr`
    /// (at most 8) followed by zeros. Returns false on ioctl failure.
    fn xfer(&mut self, hdr: &[u8], rx: &mut [u8], speed: u32) -> bool;
    /// Select the chip-select backend ("mmap" or "sysfs"); returns the mode name.
    fn cs_select(&mut self, want_mmap: bool) -> &'static str;
    fn cs_mode(&self) -> &'static str;
    /// spidev bufsiz (bytes per transfer), 4096 unless the module parameter says otherwise.
    fn bufsiz(&self) -> usize;
    /// Write-only transfer of `tx` as is (any length up to the buffer size), nothing read back.
    /// Used by the cold-boot replay; false on failure.
    fn write(&mut self, _tx: &[u8], _speed: u32) -> bool {
        false
    }
    /// Select the transfer backend: "direct" (SPI1 FIFO polled through /dev/mem) or "dev" (spidev ioctl).
    fn spi_select(&mut self, _want_direct: bool) -> &'static str {
        "dev"
    }
    fn spi_mode(&self) -> &'static str {
        "dev"
    }
    /// reason the direct backend was refused ("" if none)
    fn spi_why(&self) -> String {
        String::new()
    }
    /// debug: 3 spidev + 3 direct reads of a register with `len` bytes, equality matrix
    fn spi_diag(&mut self, _len: usize, _reg: u8) -> String {
        String::new()
    }
}

pub trait Usb: Send {
    /// like read(2): > 0 bytes of a host message, <= 0 nothing pending
    fn read(&mut self, buf: &mut [u8]) -> isize;
    /// like write(2): > 0 bytes accepted, <= 0 gadget busy (retry)
    fn write(&mut self, buf: &[u8]) -> isize;
}

pub trait Wd: Send {
    fn pet(&mut self);
}

// ------------------------------------------------------------------ real devices

const CS_PIN: u32 = 135; // PE7 = 32*4 + 7
const PIO_PAGE: libc::off_t = 0x01C2_0000;
const PE_CFG0: usize = 0x890;
const PE_DAT: usize = 0x8A0;
const CS_BIT: u32 = 0x80;

fn open_retry(path: &str, flags: i32, secs: f64, pet: &mut dyn FnMut()) -> i32 {
    let c = CString::new(path).unwrap();
    let t0 = Instant::now();
    loop {
        let fd = unsafe { libc::open(c.as_ptr(), flags | libc::O_CLOEXEC) };
        if fd >= 0 || t0.elapsed().as_secs_f64() >= secs {
            return fd;
        }
        pet();
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn write_file(path: &str, s: &str) {
    let _ = std::fs::write(path, s);
}

// SPI1 controller (sun6i layout, F1C100s: 64-byte FIFOs); the kernel driver keeps CCR/TCR
// configured from its last transfer, the direct path only runs counters, FIFO and XCH.
const SPI1_PAGE: libc::off_t = 0x01C0_6000;
const SPI1_PM: &str = "/sys/devices/platform/soc/1c06000.spi/power/control";
const R_GCR: usize = 0x04;
const R_TCR: usize = 0x08;
const R_IER: usize = 0x10;
const R_ISR: usize = 0x14;
const R_FCR: usize = 0x18;
const R_FSR: usize = 0x1C;
const R_MBC: usize = 0x30;
const R_MTC: usize = 0x34;
const R_BCC: usize = 0x38;
const R_TXD: usize = 0x200;
const R_RXD: usize = 0x300;
const XCH: u32 = 1 << 31;
const FIFO_RST: u32 = 1 << 31 | 1 << 15;
const FIFO: usize = 64;
const RF_DRQ_EN: u32 = 1 << 8;
const ISR_RX_OVF_UDF: u32 = 1 << 8 | 1 << 9;

// NDMA (F1C100s): ports SPI1 = 5, SRAM = 16 (whycan.com t_6903, suniv patch); channel 3, which the kernel
// driver (no users here: IRQ 30 never fires) would hand out last. The RX buffer is SRAM A 0x4000..0x5FFF,
// not in /proc/iomem (boot ROM/SPL leftovers only).
const DMA_PAGE: libc::off_t = 0x01C0_2000;
const D_PEND: usize = 0x4;
const D_CH: usize = 0x100 + 3 * 0x20;
const D_DONE: u32 = 3 << 6; // ch3 half + full transfer pending
const D_LOADING: u32 = 1 << 31;
const DMA_SRAM: libc::off_t = 0x4000;
const DMA_BUF: usize = 8192;
/// below this a polled transfer is cheaper than setting up the channel
const DMA_MIN: usize = 256;
/// (burst code, bytes per DRQ) tried in order: 4 words per request, then 1 word
const DMA_MODES: [(u32, usize); 2] = [(1, 16), (0, 4)];

pub struct SpiBus {
    fd: i32,
    spi: *mut u8, // mmap of the SPI1 page, or null
    direct: bool,
    /// why the last direct-mode self-test failed (empty when it passed)
    pub dwhy: String,
    /// speed the kernel last programmed into CCR; direct transfers only run at this speed
    dspeed: u32,
    csfd: i32,
    pio: *mut u8, // mmap of the PIO page, or null
    dat: *mut u32,
    mmap_cs: bool,
    tx: Vec<u8>,
    bufsiz: usize,
    dmar: *mut u8, // DMA controller page, or null
    sram: *mut u8, // DMA_BUF bytes of SRAM A, or null
    /// index into DMA_MODES when RX runs through NDMA (only together with `direct`)
    dma: Option<usize>,
    /// DMA wait: 0 = spin on the pending bit, 1 = sleep most of the transfer then spin, 2 = sleep then yield
    dwait: u8,
    /// DMA stats since the last select: transfers, sum and max of the wall time in us
    dstat: (u64, u64, u64),
}
unsafe impl Send for SpiBus {}

#[repr(C)]
struct SpiXfer {
    tx: u64,
    rx: u64,
    len: u32,
    speed: u32,
    delay: u16,
    bits: u8,
    cs_change: u8,
    txn: u8,
    rxn: u8,
    pad: u16,
}

const SPI_IOC_MESSAGE_1: u32 = 0x4020_6b00;
const SPI_IOC_WR_MODE: u32 = 0x4001_6b01;
const SPI_IOC_WR_BITS: u32 = 0x4001_6b03;

impl SpiBus {
    pub fn open(spidev: &str) -> Result<SpiBus, String> {
        Self::open_pet(spidev, &mut || {})
    }

    /// `pet` runs while waiting for the device nodes (the watchdog thread is not up yet)
    pub fn open_pet(spidev: &str, pet: &mut dyn FnMut()) -> Result<SpiBus, String> {
        // CS pin via sysfs (always needed: the mmap self-test drives it through sysfs)
        write_file("/sys/class/gpio/export", &CS_PIN.to_string());
        write_file(&format!("/sys/class/gpio/gpio{}/direction", CS_PIN), "high"); // "out" would drive CS low (asserted)
        let csfd = open_retry(&format!("/sys/class/gpio/gpio{}/value", CS_PIN), libc::O_WRONLY, 0.0, &mut || {});
        if csfd < 0 {
            return Err("gpio cs".into());
        }
        let fd = open_retry(spidev, libc::O_RDWR, 3.0, pet);
        if fd < 0 {
            return Err("spidev".into());
        }
        // phoenix sets mode 3 / 8 bits once at start; without it the controller keeps its reset mode
        let (mode, bits) = (3u8, 8u8);
        unsafe {
            libc::ioctl(fd, SPI_IOC_WR_MODE as _, &mode as *const u8);
            libc::ioctl(fd, SPI_IOC_WR_BITS as _, &bits as *const u8);
        }
        let mut bufsiz = 4096;
        if let Ok(s) = std::fs::read_to_string("/sys/module/spidev/parameters/bufsiz") {
            if let Ok(v) = s.trim().parse::<usize>() {
                if v > 4096 {
                    bufsiz = v;
                }
            }
        }
        let mut b = SpiBus {
            fd,
            csfd,
            pio: std::ptr::null_mut(),
            dat: std::ptr::null_mut(),
            mmap_cs: false,
            spi: std::ptr::null_mut(),
            direct: false,
            dwhy: String::new(),
            dspeed: 0,
            tx: vec![0u8; 8192.max(bufsiz + 64)],
            bufsiz,
            dmar: std::ptr::null_mut(),
            sram: std::ptr::null_mut(),
            dma: None,
            dwait: 1,
            dstat: (0, 0, 0),
        };
        let want = std::fs::metadata("/tmp/tmcd3_sysfs").is_err();
        b.cs_select(want);
        // runtime PM would gate the controller clock after every message (and the direct path
        // needs it running); "on" keeps it resumed until reboot
        write_file(SPI1_PM, "on");
        let want = std::fs::metadata("/tmp/tmcd3_spidev").is_err();
        b.spi_select(want);
        Ok(b)
    }

    fn cs_sysfs(&self, hi: bool) {
        let c = if hi { b"1" } else { b"0" };
        unsafe { libc::write(self.csfd, c.as_ptr() as *const libc::c_void, 1) };
    }

    fn dat_bit(&self) -> bool {
        unsafe { std::ptr::read_volatile(self.dat) & CS_BIT != 0 }
    }

    fn try_mmap(&mut self) -> bool {
        if self.pio.is_null() {
            let c = CString::new("/dev/mem").unwrap();
            let mfd = unsafe { libc::open(c.as_ptr(), libc::O_RDWR | libc::O_SYNC | libc::O_CLOEXEC) };
            if mfd < 0 {
                return false;
            }
            let p = unsafe {
                libc::mmap(
                    std::ptr::null_mut(),
                    4096,
                    libc::PROT_READ | libc::PROT_WRITE,
                    libc::MAP_SHARED,
                    mfd,
                    PIO_PAGE,
                )
            };
            unsafe { libc::close(mfd) };
            if p == libc::MAP_FAILED || p.is_null() {
                return false;
            }
            let b = p as *mut u8;
            let cfg = unsafe { std::ptr::read_volatile(b.add(PE_CFG0) as *const u32) };
            if (cfg >> 28) & 7 != 1 {
                unsafe { libc::munmap(p, 4096) };
                return false;
            }
            self.pio = b;
            self.dat = unsafe { b.add(PE_DAT) as *mut u32 };
        }
        // self-test: the DAT bit must follow the sysfs value 1,0,1
        self.cs_sysfs(true);
        if !self.dat_bit() {
            return false;
        }
        self.cs_sysfs(false);
        if self.dat_bit() {
            self.cs_sysfs(true);
            return false;
        }
        self.cs_sysfs(true);
        self.dat_bit()
    }

    #[inline(always)]
    fn cs_lo(&self) {
        if self.mmap_cs {
            unsafe {
                let v = std::ptr::read_volatile(self.dat);
                std::ptr::write_volatile(self.dat, v & !CS_BIT);
            }
        } else {
            self.cs_sysfs(false);
        }
    }

    #[inline(always)]
    fn cs_hi(&self) {
        if self.mmap_cs {
            unsafe {
                let v = std::ptr::read_volatile(self.dat);
                std::ptr::write_volatile(self.dat, v | CS_BIT);
            }
        } else {
            self.cs_sysfs(true);
        }
    }
}

impl SpiBus {
    #[inline(always)]
    fn rd(&self, o: usize) -> u32 {
        unsafe { std::ptr::read_volatile(self.spi.add(o) as *const u32) }
    }
    #[inline(always)]
    fn wr(&self, o: usize, v: u32) {
        unsafe { std::ptr::write_volatile(self.spi.add(o) as *mut u32, v) }
    }

    fn dev_xfer(&mut self, hdr: &[u8], rx: &mut [u8], speed: u32) -> bool {
        for b in self.tx[..8].iter_mut() {
            *b = 0;
        }
        self.tx[..hdr.len()].copy_from_slice(hdr);
        let x = SpiXfer {
            tx: self.tx.as_ptr() as usize as u64,
            rx: rx.as_mut_ptr() as usize as u64,
            len: rx.len() as u32,
            speed,
            delay: 0,
            bits: 8,
            cs_change: 0,
            txn: 0,
            rxn: 0,
            pad: 0,
        };
        self.cs_lo();
        let r = unsafe { libc::ioctl(self.fd, SPI_IOC_MESSAGE_1 as _, &x as *const SpiXfer) };
        self.cs_hi();
        if r >= 0 {
            self.dspeed = speed;
        }
        r >= 0
    }

    /// One transfer by polling the FIFOs (CS already low). `hdr` then zeros go out; at most
    /// FIFO bytes are ever in flight, so neither FIFO can overflow. False = controller not in
    /// the expected idle state or no progress (the caller falls back to spidev).
    fn direct_xfer(&mut self, hdr: &[u8], rx: &mut [u8]) -> bool {
        let n = rx.len();
        if self.rd(R_GCR) & 3 != 3 || self.rd(R_IER) != 0 || self.rd(R_TCR) & XCH != 0 {
            return false;
        }
        self.wr(R_ISR, !0);
        let fcr = self.rd(R_FCR) & !FIFO_RST;
        self.wr(R_FCR, fcr | FIFO_RST);
        self.wr(R_MBC, n as u32);
        self.wr(R_MTC, n as u32);
        self.wr(R_BCC, n as u32);
        let txb = unsafe { self.spi.add(R_TXD) };
        let rxb = unsafe { self.spi.add(R_RXD) };
        let mut sent = 0;
        while sent < hdr.len().min(n) {
            unsafe { std::ptr::write_volatile(txb, hdr[sent]) };
            sent += 1;
        }
        let push = |sent: &mut usize, got: usize| {
            while *sent + 4 <= n && *sent + 4 - got <= FIFO {
                unsafe { std::ptr::write_volatile(txb as *mut u32, 0) };
                *sent += 4;
            }
            while *sent < n && *sent - got < FIFO {
                unsafe { std::ptr::write_volatile(txb, 0) };
                *sent += 1;
            }
        };
        push(&mut sent, 0);
        self.wr(R_TCR, self.rd(R_TCR) | XCH);
        let mut got = 0;
        let mut idle = 0u32;
        while got < n {
            let c = (self.rd(R_FSR) & 0xFF) as usize;
            if c == 0 {
                idle += 1;
                if idle > 200_000 {
                    crate::tlog!("TMCD3_WARN direct SPI: no rx progress at {}/{}", got, n);
                    self.direct_abort(fcr);
                    return false;
                }
                continue;
            }
            idle = 0;
            let c = c.min(n - got);
            let mut k = 0;
            while k + 4 <= c {
                let v = unsafe { std::ptr::read_volatile(rxb as *const u32) };
                rx[got..got + 4].copy_from_slice(&v.to_le_bytes());
                got += 4;
                k += 4;
            }
            while k < c {
                rx[got] = unsafe { std::ptr::read_volatile(rxb) };
                got += 1;
                k += 1;
            }
            push(&mut sent, got);
        }
        // wait for transfer complete (TC, bit 12) so CS never rises under the last byte
        let mut spin = 0u32;
        while self.rd(R_ISR) & 1 << 12 == 0 && spin < 10_000 {
            spin += 1;
        }
        // all n bytes are in, so the data is good even if TC is late: only make sure XCH is down
        // for the next transfer (treating this as a stall dropped to spidev on a healthy bus)
        if spin >= 10_000 {
            self.wr(R_TCR, self.rd(R_TCR) & !XCH);
        }
        true
    }

    /// A stalled direct transfer: drop XCH and soft-reset (GCR bit 31, self-clearing) so the spidev
    /// fallback does not meet a half-run exchange; the kernel driver reprograms the rest per transfer.
    fn direct_abort(&mut self, fcr: u32) {
        self.wr(R_TCR, self.rd(R_TCR) & !XCH);
        self.wr(R_FCR, fcr | FIFO_RST);
        // the kernel sets GCR (enable/master) only on runtime resume: put it back if the reset cleared it
        let gcr = self.rd(R_GCR) & !(1 << 31);
        self.wr(R_GCR, gcr | 1 << 31);
        for _ in 0..1000 {
            if self.rd(R_GCR) & 1 << 31 == 0 {
                break;
            }
        }
        self.wr(R_GCR, gcr);
    }

    fn drd(&self, o: usize) -> u32 {
        unsafe { std::ptr::read_volatile(self.dmar.add(o) as *const u32) }
    }
    fn dwr(&self, o: usize, v: u32) {
        unsafe { std::ptr::write_volatile(self.dmar.add(o) as *mut u32, v) }
    }

    /// One transfer with RX drained by NDMA into SRAM (CS already low): only `hdr` goes through the TX
    /// FIFO, the rest of the burst is the controller's dummy zeros (MBC > MTC). The thread sleeps for most of
    /// the transfer instead of polling FSR. The tail below one DRQ unit is read by PIO. False = not started
    /// or failed (FIFO overflow, no completion): the caller drops to the polled path.
    fn dma_xfer(&mut self, hdr: &[u8], rx: &mut [u8], mode: usize) -> bool {
        let n = rx.len();
        let (burst, unit) = DMA_MODES[mode];
        let nd = n / unit * unit;
        if nd == 0 || n > DMA_BUF || hdr.len() > FIFO || self.dspeed == 0 {
            return false;
        }
        if self.rd(R_GCR) & 3 != 3 || self.rd(R_IER) != 0 || self.rd(R_TCR) & XCH != 0 || self.drd(D_CH) & D_LOADING != 0 {
            return false;
        }
        self.wr(R_ISR, !0);
        let fcr = self.rd(R_FCR) & !FIFO_RST;
        self.wr(R_FCR, fcr | FIFO_RST);
        self.wr(R_FCR, (fcr & !0x1FF) | RF_DRQ_EN | unit as u32);
        self.wr(R_MBC, n as u32);
        self.wr(R_MTC, hdr.len() as u32);
        self.wr(R_BCC, hdr.len() as u32);
        let txb = unsafe { self.spi.add(R_TXD) };
        for &b in hdr {
            unsafe { std::ptr::write_volatile(txb, b) };
        }
        self.dwr(D_PEND, D_DONE);
        self.dwr(D_CH + 4, SPI1_PAGE as u32 + R_RXD as u32);
        self.dwr(D_CH + 8, DMA_SRAM as u32);
        self.dwr(D_CH + 0xC, nd as u32);
        // dst: 32-bit, linear, SRAM; src: 32-bit, IO (fixed address), SPI1
        self.dwr(D_CH, D_LOADING | 2 << 24 | burst << 23 | 16 << 16 | 2 << 8 | burst << 7 | 1 << 5 | 5);
        let ts = Instant::now();
        self.wr(R_TCR, self.rd(R_TCR) | XCH);
        let t = Duration::from_nanos(n as u64 * 8_000_000_000 / self.dspeed as u64);
        if self.dwait > 0 && t > Duration::from_micros(150) {
            std::thread::sleep(t * 3 / 4);
        }
        let t0 = Instant::now();
        while self.drd(D_PEND) & 2 << 6 == 0 {
            // the thread can be preempted for ms here: only a re-read after the deadline counts as a stall
            if t0.elapsed() > t * 4 + Duration::from_millis(50) && self.drd(D_PEND) & 2 << 6 == 0 {
                crate::tlog!("TMCD3_WARN dma SPI: no completion n={} left={}", n, self.drd(D_CH + 0xC));
                self.dwr(D_CH, 0);
                self.dwr(D_PEND, D_DONE);
                self.direct_abort(fcr);
                return false;
            }
            if self.dwait == 2 {
                std::thread::yield_now();
            }
        }
        self.dwr(D_PEND, D_DONE);
        let rxb = unsafe { self.spi.add(R_RXD) };
        let mut got = nd;
        let mut idle = 0u32;
        while got < n {
            if self.rd(R_FSR) & 0xFF == 0 {
                idle += 1;
                if idle > 200_000 {
                    self.direct_abort(fcr);
                    return false;
                }
                continue;
            }
            rx[got] = unsafe { std::ptr::read_volatile(rxb) };
            got += 1;
        }
        let mut spin = 0u32;
        while self.rd(R_ISR) & 1 << 12 == 0 && spin < 10_000 {
            spin += 1;
        }
        if spin >= 10_000 {
            self.wr(R_TCR, self.rd(R_TCR) & !XCH);
        }
        let bad = self.rd(R_ISR) & ISR_RX_OVF_UDF;
        self.wr(R_FCR, fcr);
        if bad != 0 {
            crate::tlog!("TMCD3_WARN dma SPI: fifo flags {:x} n={}", bad, n);
            return false;
        }
        for i in (0..nd).step_by(4) {
            let v = unsafe { std::ptr::read_volatile(self.sram.add(i) as *const u32) };
            rx[i..i + 4].copy_from_slice(&v.to_le_bytes());
        }
        let us = ts.elapsed().as_micros() as u64;
        self.dstat = (self.dstat.0 + 1, self.dstat.1 + us, self.dstat.2.max(us));
        true
    }

    fn map_dma(&mut self) -> bool {
        if !self.dmar.is_null() {
            return true;
        }
        let c = CString::new("/dev/mem").unwrap();
        let mfd = unsafe { libc::open(c.as_ptr(), libc::O_RDWR | libc::O_SYNC | libc::O_CLOEXEC) };
        if mfd < 0 {
            return false;
        }
        let rw = libc::PROT_READ | libc::PROT_WRITE;
        let d = unsafe { libc::mmap(std::ptr::null_mut(), 4096, rw, libc::MAP_SHARED, mfd, DMA_PAGE) };
        let m = unsafe { libc::mmap(std::ptr::null_mut(), DMA_BUF, rw, libc::MAP_SHARED, mfd, DMA_SRAM) };
        unsafe { libc::close(mfd) };
        if d == libc::MAP_FAILED || m == libc::MAP_FAILED {
            unsafe {
                if d != libc::MAP_FAILED {
                    libc::munmap(d, 4096);
                }
                if m != libc::MAP_FAILED {
                    libc::munmap(m, DMA_BUF);
                }
            }
            return false;
        }
        self.dmar = d as *mut u8;
        self.sram = m as *mut u8;
        true
    }

    /// Same register-read comparison as the direct self-test, for each DMA mode in turn; the first mode
    /// that passes every length is used.
    fn dma_selftest(&mut self) -> Result<usize, String> {
        let speed = 40_000_000;
        let mut why = String::new();
        'mode: for mode in 0..DMA_MODES.len() {
            for &(reg, len) in &[(2u8, 256usize), (0x10, 257), (2, 263), (0x10, 1000), (2, 4080), (0x10, 4096), (2, 8192)] {
                let hdr = [0xA0, reg << 2, 0, 0];
                let mut a = vec![0u8; len];
                let mut b = vec![0x5Au8; len];
                let mut c = vec![0u8; len];
                if !self.dev_xfer(&hdr, &mut a[..len.min(4096)], speed) {
                    return Err("spidev".into());
                }
                self.cs_lo();
                let ok = self.dma_xfer(&hdr, &mut b, mode);
                self.cs_hi();
                if !ok {
                    why = format!("dma{} fail len={}", mode, len);
                    continue 'mode;
                }
                if !self.dev_xfer(&hdr, &mut c[..len.min(4096)], speed) {
                    return Err("spidev".into());
                }
                if a[2..4] == c[2..4] && b[2..4] != a[2..4] {
                    why = format!("dma{} mismatch reg={:x} len={}: dev {:02x?} dma {:02x?}", mode, reg, len, &a[..4], &b[..4]);
                    continue 'mode;
                }
            }
            return Ok(mode);
        }
        Err(why)
    }

    fn map_spi(&mut self) -> bool {
        if !self.spi.is_null() {
            return true;
        }
        let c = CString::new("/dev/mem").unwrap();
        let mfd = unsafe { libc::open(c.as_ptr(), libc::O_RDWR | libc::O_SYNC | libc::O_CLOEXEC) };
        if mfd < 0 {
            return false;
        }
        let p = unsafe {
            libc::mmap(std::ptr::null_mut(), 4096, libc::PROT_READ | libc::PROT_WRITE, libc::MAP_SHARED, mfd, SPI1_PAGE)
        };
        unsafe { libc::close(mfd) };
        if p == libc::MAP_FAILED || p.is_null() {
            return false;
        }
        self.spi = p as *mut u8;
        true
    }

    /// Register reads through both paths must give the same value (rx[2..4]; past it the FPGA
    /// streams live samples) for lengths around the FIFO size and word boundaries, and long
    /// transfers must complete.
    fn direct_selftest(&mut self) -> Result<(), String> {
        let speed = 40_000_000;
        for &(reg, len) in &[(2u8, 4usize), (0x10, 4), (2, 5), (2, 7), (0x10, 63), (2, 64), (0x10, 65), (2, 131), (0x10, 1000),
            (2, 4096)]
        {
            let hdr = [0xA0, reg << 2, 0, 0];
            let mut a = vec![0u8; len];
            let mut b = vec![0x5Au8; len];
            let mut c = vec![0u8; len];
            if !self.dev_xfer(&hdr, &mut a, speed) {
                return Err("spidev".into());
            }
            self.cs_lo();
            let ok = self.direct_xfer(&hdr, &mut b);
            self.cs_hi();
            if !ok {
                return Err(format!("stall len={} gcr={:x} tcr={:x} ier={:x} fsr={:x}", len, self.rd(R_GCR), self.rd(R_TCR),
                    self.rd(R_IER), self.rd(R_FSR)));
            }
            if !self.dev_xfer(&hdr, &mut c, speed) {
                return Err("spidev".into());
            }
            if a[2..4] == c[2..4] && b[2..4] != a[2..4] {
                return Err(format!("mismatch reg={:x} len={}: dev {:02x?} direct {:02x?}", reg, len, &a[..4], &b[..4]));
            }
        }
        Ok(())
    }
}

impl Bus for SpiBus {
    fn xfer(&mut self, hdr: &[u8], rx: &mut [u8], speed: u32) -> bool {
        if rx.len() > self.tx.len() {
            return false;
        }
        if let Some(m) = self.dma.filter(|_| self.direct && speed == self.dspeed && rx.len() >= DMA_MIN && rx.len() <= DMA_BUF) {
            self.cs_lo();
            let ok = self.dma_xfer(hdr, rx, m);
            self.cs_hi();
            if ok {
                return true;
            }
            self.dma = None;
            crate::tlog!("TMCD3_WARN dma SPI failed, back to polled direct");
        }
        if self.direct && speed == self.dspeed && !rx.is_empty() {
            self.cs_lo();
            let ok = self.direct_xfer(hdr, rx);
            self.cs_hi();
            if ok {
                return true;
            }
            self.direct = false;
            crate::tlog!("TMCD3_WARN direct SPI stalled, back to spidev");
        }
        self.dev_xfer(hdr, rx, speed)
    }

    fn write(&mut self, tx: &[u8], speed: u32) -> bool {
        if tx.len() > self.tx.len() {
            return false;
        }
        self.tx[..tx.len()].copy_from_slice(tx);
        let x = SpiXfer {
            tx: self.tx.as_ptr() as usize as u64,
            rx: 0,
            len: tx.len() as u32,
            speed,
            delay: 0,
            bits: 8,
            cs_change: 0,
            txn: 0,
            rxn: 0,
            pad: 0,
        };
        self.cs_lo();
        let r = unsafe { libc::ioctl(self.fd, SPI_IOC_MESSAGE_1 as _, &x as *const SpiXfer) };
        self.cs_hi();
        self.tx[..tx.len()].fill(0); // dev_xfer clocks tx[..len] out: no stale replay bytes behind a header
        if r >= 0 {
            self.dspeed = speed;
        }
        r >= 0
    }

    fn cs_select(&mut self, want_mmap: bool) -> &'static str {
        self.mmap_cs = false;
        self.cs_sysfs(true);
        if want_mmap && self.try_mmap() {
            self.mmap_cs = true;
            self.cs_hi();
            return "mmap";
        }
        self.cs_sysfs(true);
        "sysfs"
    }

    fn cs_mode(&self) -> &'static str {
        if self.mmap_cs {
            "mmap"
        } else {
            "sysfs"
        }
    }

    fn bufsiz(&self) -> usize {
        self.bufsiz
    }

    fn spi_select(&mut self, want_direct: bool) -> &'static str {
        self.direct = false;
        self.dma = None;
        self.dwhy.clear();
        if want_direct {
            if !self.map_spi() {
                self.dwhy = "no /dev/mem".into();
            } else {
                match self.direct_selftest() {
                    Ok(()) => self.direct = true,
                    Err(e) => self.dwhy = e,
                }
                // RX through NDMA on top of the direct path; /tmp/tmcd3_nodma keeps it off
                if self.direct && std::fs::metadata("/tmp/tmcd3_nodma").is_err() {
                    self.dwait = std::fs::read_to_string("/tmp/tmcd3_dmawait").ok().and_then(|v| v.trim().parse().ok()).unwrap_or(1);
                    self.dstat = (0, 0, 0);
                    if !self.map_dma() {
                        self.dwhy = "dma: no map".into();
                    } else {
                        match self.dma_selftest() {
                            Ok(m) => self.dma = Some(m),
                            Err(e) => self.dwhy = e,
                        }
                    }
                }
            }
        }
        self.spi_mode()
    }

    fn spi_why(&self) -> String {
        if self.dma.is_some() {
            let (n, sum, mx) = self.dstat;
            return format!("mode={} wait={} n={} avg_us={} max_us={} speed={}", self.dma.unwrap_or(0), self.dwait, n,
                sum / n.max(1), mx, self.dspeed);
        }
        self.dwhy.clone()
    }

    fn spi_diag(&mut self, len: usize, reg: u8) -> String {
        if !self.map_spi() || len == 0 || len > 4096 {
            return "no".into();
        }
        let hdr = [0xA0, reg << 2, 0, 0];
        let mut v: Vec<Vec<u8>> = Vec::new();
        let mut isr = Vec::new();
        for i in 0..6 {
            let mut b = vec![0u8; len];
            if i % 2 == 0 {
                self.dev_xfer(&hdr, &mut b, 40_000_000);
            } else {
                self.cs_lo();
                let ok = self.direct_xfer(&hdr, &mut b);
                self.cs_hi();
                isr.push(format!("{}:{:x}", ok, self.rd(R_ISR)));
            }
            v.push(b);
        }
        let mut out = format!("isr {:?} eq", isr);
        for i in 0..6 {
            out += " ";
            for j in 0..6 {
                out += if v[i] == v[j] { "1" } else { "0" };
            }
        }
        out + &format!(" dev0 {:02x?}", &v[0][..len.min(48)])
    }

    fn spi_mode(&self) -> &'static str {
        if self.dma.is_some() {
            "dma"
        } else if self.direct {
            "direct"
        } else {
            "dev"
        }
    }
}

pub struct TmcDev {
    fd: i32,
}

impl TmcDev {
    pub fn open(path: &str) -> Result<TmcDev, String> {
        Self::open_pet(path, &mut || {})
    }

    pub fn open_pet(path: &str, pet: &mut dyn FnMut()) -> Result<TmcDev, String> {
        let fd = open_retry(path, libc::O_RDWR, 3.0, pet);
        if fd < 0 {
            return Err("usb_tmc".into());
        }
        Ok(TmcDev { fd })
    }
}

impl Usb for TmcDev {
    fn read(&mut self, buf: &mut [u8]) -> isize {
        unsafe { libc::read(self.fd, buf.as_mut_ptr() as *mut libc::c_void, buf.len()) as isize }
    }
    fn write(&mut self, buf: &[u8]) -> isize {
        unsafe { libc::write(self.fd, buf.as_ptr() as *const libc::c_void, buf.len()) as isize }
    }
}

pub struct WatchdogDev {
    fd: i32,
}

impl WatchdogDev {
    pub fn open(path: &str) -> WatchdogDev {
        // the previous daemon may still hold the device for a moment during a swap
        let fd = open_retry(path, libc::O_WRONLY, 3.0, &mut || {});
        WatchdogDev { fd }
    }
    pub fn ok(&self) -> bool {
        self.fd >= 0
    }
}

impl Wd for WatchdogDev {
    fn pet(&mut self) {
        if self.fd >= 0 {
            unsafe { libc::write(self.fd, b"k".as_ptr() as *const libc::c_void, 1) };
        }
    }
}

/// Close every inherited descriptor above stderr (the Lua daemon's popen children inherit
/// its usb_tmc / spidev / watchdog fds; a new daemon must not keep them alive).
pub fn close_inherited_fds() {
    if let Ok(rd) = std::fs::read_dir("/proc/self/fd") {
        let fds: Vec<i32> = rd
            .filter_map(|e| e.ok())
            .filter_map(|e| e.file_name().to_string_lossy().parse::<i32>().ok())
            .filter(|&f| f > 2)
            .collect();
        for f in fds {
            unsafe { libc::close(f) };
        }
    }
}
