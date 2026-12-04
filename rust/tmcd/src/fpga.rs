//! FPGA register / ring-buffer access over SPI (phoenix protocol, see docs/FACTS.md).
//! SPI side of the on-scope daemon: FPGA register access and sample readout.

use crate::hal::Bus;

pub const NMAX: usize = 5000;
pub const RING: u32 = 0x14000;
/// ring units per sample of one lane in frame mode (measured 28.10 with ring peeks)
pub const FRAME_STEP: u32 = 2;
/// room for a full G chunk plus the optional 8-byte HW min/max trailer (GP 1)
pub const OUTSZ: usize = 16 + 2 * NMAX + PK_LEN;
/// G trailer: regs 0x15..0x18 as u16 LE, present when header flags bit3 (G_FLAG_PK) is set
pub const PK_LEN: usize = 8;
pub const G_FLAG_PK: u8 = 8;
/// gap by time: flag when the elapsed time x measured rate reaches this fraction of the ring
const G_GAP_FRAC: f64 = 0.9;
/// rate estimate window, s
const G_RATE_WIN: f64 = 0.025;
/// lower bound of the rate used for that check (units/s), so a rate that decayed to ~0 cannot hide a long absence
const G_RATE_FLOOR: f64 = 20_000.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SpiErr;
pub type Res<T> = Result<T, SpiErr>;

pub struct Fpga {
    pub bus: Box<dyn Bus>,
    pub speed: u32,
    /// samples per channel for F? frames (command N)
    pub n: usize,
    /// SPI transfer counter (diagnostics, bench)
    pub nspi: u64,
    /// max samples per bulk transfer (bufsiz - 16)
    pub chunk: usize,
    /// trigger window fine shift in ring units (O command), added to the read_ring start
    pub trig_off: i32,
    /// ring units per lane sample in F? frames (command U): FRAME_STEP with CH1/CH2 interleaved, 1 in the
    /// 1ch 250 MS/s mode (a frame there is one piece unless it crosses the ring end, where step 2 split it
    /// at half the distance and moved the rest x/2 samples early: ~5% of frames, edge 270..990 early)
    pub fstep: u32,
    /// stream cursor (G / GS)
    pub g_last: Option<u32>,
    /// samples handed out (and skipped) since the stream reset, mod RING: the G header ptr
    pub g_pos: u32,
    /// monotonic time of the last stream read (cursor move); with `g_rate` it detects a reader that was
    /// away for about a ring turn or more, which the modular `n` cannot show (audit 01 #1)
    g_t: Option<std::time::Instant>,
    /// measured ring fill rate, units/s (EMA of n/dt over good steps) and the last window's sample
    g_rate: Option<f64>,
    g_rate_last: f64,
    /// window being accumulated for the rate estimate: units, seconds
    g_acc: (u64, f64),
    /// channels read from the ring (command C): bit0 CH1, bit1 CH2; frames carry only these lanes
    pub chm: u8,
    /// append the HW min/max regs 0x15..0x18 to every G chunk (command GP 1; off by default)
    pub gpeak: bool,
}

impl Fpga {
    pub fn new(bus: Box<dyn Bus>) -> Fpga {
        let bs = bus.bufsiz();
        let mut chunk = 4080;
        if bs > 4096 {
            chunk = (bs - 16).min(NMAX);
        } else if bs < 4096 && bs > 272 {
            chunk = bs - 16; // test doubles with a smaller bufsiz
        }
        Fpga { bus, speed: 40_000_000, n: 4000, nspi: 0, chunk, g_last: None, g_pos: 0, g_t: None, g_rate: None, g_rate_last: 0.0, g_acc: (0, 0.0), chm: 3, gpeak: false, trig_off: 0, fstep: FRAME_STEP }
    }

    pub fn bufsiz(&self) -> usize {
        self.chunk + 16
    }

    /// header byte 11: lane count, high nibble = channel mask when not both (old hosts never send C)
    pub fn lanes_byte(&self) -> u8 {
        if self.chm == 3 { 2 } else { 1 | self.chm << 4 }
    }

    /// read every selected channel, lanes packed after the header (last lane first, see read_chan)
    fn read_lanes(&mut self, start: u32, buf: &mut [u8], n: usize, step: u32) -> Res<()> {
        let chans: &[u32] = match self.chm { 1 => &[0], 2 => &[1], _ => &[0, 1] };
        for (i, &ch) in chans.iter().enumerate().rev() {
            self.read_chan(start, ch, buf, 16 + i * n, n, step)?;
        }
        Ok(())
    }

    #[inline]
    fn xfr(&mut self, hdr: &[u8], rx: &mut [u8]) -> Res<()> {
        self.nspi += 1;
        if self.bus.xfer(hdr, rx, self.speed) {
            Ok(())
        } else {
            Err(SpiErr)
        }
    }

    /// phoenix fpga_read_u16bit: [A0, reg<<2, 0, 0], value = rx[2..3]
    pub fn rreg(&mut self, reg: u32) -> Res<u16> {
        let mut r = [0u8; 4];
        self.xfr(&[0xA0, (reg << 2) as u8, 0, 0], &mut r)?;
        Ok(r[2] as u16 | (r[3] as u16) << 8)
    }

    /// phoenix fpga_write_u16bit: [A8, reg, hi, lo]
    pub fn wreg(&mut self, reg: u32, val: u32) -> Res<()> {
        let mut r = [0u8; 4];
        self.xfr(&[0xA8, reg as u8, (val >> 8) as u8, val as u8], &mut r)
    }

    fn raw8(&mut self, h: [u8; 8]) -> Res<()> {
        let mut r = [0u8; 8];
        self.xfr(&h, &mut r)
    }

    /// 74HC595 word (fpga_write_spi_595_data)
    pub fn w595(&mut self, v: u32) -> Res<()> {
        self.raw8([0xA8, 0x7A, (v >> 8) as u8, v as u8, (v >> 24) as u8, (v >> 16) as u8, 0, 1])
    }

    /// ADC register (fpga_write_spi_adc_data)
    pub fn wadc(&mut self, reg: u32, val: u32) -> Res<()> {
        self.raw8([0xA8, 0x7A, val as u8, 0, reg as u8, (val >> 8) as u8, 0, 8])
    }

    /// bulk read of `rx.len()-16` samples at `addr`; samples land at rx[16..]
    fn bulk(&mut self, addr: u32, rx: &mut [u8]) -> Res<()> {
        self.xfr(&[0xA1, (addr >> 16) as u8, (addr >> 8) as u8, addr as u8, 0, 0, 0, 0], rx)
    }

    pub fn arm(&mut self) -> Res<()> {
        self.wreg(0x7E, 0x07F8)
    }

    /// Read `n` samples of one channel starting at ring address `addr0` (+ `chadd`) into
    /// buf[dstoff..], `step` ring units per sample. Pieces are read last-to-first so that the 16 junk bytes in front of
    /// every piece are overwritten by the previous piece (or by the header area).
    pub fn read_chan(&mut self, addr0: u32, chadd: u32, buf: &mut [u8], dstoff: usize, n: usize, step: u32) -> Res<()> {
        let mut offs = [0usize; 64];
        let mut lens = [0usize; 64];
        let mut addrs = [0u32; 64];
        let mut np = 0;
        let mut off = 0;
        let mut a = addr0;
        while off < n {
            let mut len = (n - off).min(self.chunk);
            let room = ((RING - a + step - 1) / step) as usize;
            if len > room {
                len = room; // split at the ring wrap
            }
            offs[np] = off;
            lens[np] = len;
            addrs[np] = a;
            np += 1;
            off += len;
            a += len as u32 * step;
            if a >= RING {
                a -= RING;
            }
        }
        for i in (0..np).rev() {
            let s = dstoff + offs[i] - 16;
            let e = dstoff + offs[i] + lens[i];
            self.bulk(addrs[i] + chadd, &mut buf[s..e])?;
        }
        Ok(())
    }

    /// Frame (0xA1) ring: CH1/CH2 interleaved, so a lane advances `fstep` ring units per sample.
    /// Once done, reg0F<<3 is the trigger point (reg0E<<3 = end of the post window, +2*POST);
    /// before that reg0F<<3 is the live write pointer. Window = trigger-centred / newest n samples.
    pub fn read_ring(&mut self, buf: &mut [u8], n: usize, done: bool) -> Res<()> {
        let wp = (self.rreg(0x0F)? as u32) << 3;
        let back = (if done { n / 2 } else { n }) as i64 * self.fstep as i64;
        let start = (wp as i64 + self.trig_off as i64 - back).rem_euclid(RING as i64) as u32;
        self.read_lanes(start, buf, n, self.fstep)
    }

    /// Gapless stream chunk (G / GS). Fills buf with "TO1G" header + data. Returns n samples,
    /// or -1 when fewer than `minn` are waiting. The flags byte is written AFTER the re-arm
    /// decision (audit F-1).
    pub fn stream_fill(&mut self, buf: &mut [u8], reset: bool, minn: Option<usize>) -> Res<i32> {
        self.stream_fill_cap(buf, reset, minn, 2 * NMAX)
    }

    /// stream_fill with `room` data bytes in buf (the GB drain reads up to 3/4 of the ring at once,
    /// so a late drain still loses nothing; a G reply is capped by the USB buffer)
    pub fn stream_fill_cap(&mut self, buf: &mut [u8], reset: bool, minn: Option<usize>, room: usize) -> Res<i32> {
        let p = ((self.rreg(0x0F)? as u32) << 3) % RING;
        // the ring is the same interleaved one as in frame mode: a lane advances `fstep` units per sample
        // (29.10: reading 1 unit per sample delivered each step twice as long, its 2nd half one ring turn old)
        let st = self.fstep.max(1);
        let now = std::time::Instant::now();
        let mut fl = 0u8;
        if self.g_last.is_none() || reset {
            self.g_last = Some(p);
            self.g_t = Some(now);
            self.g_acc = (0, 0.0);
            self.g_pos = 0;
        }
        let mut last = self.g_last.unwrap();
        let dt = self.g_t.map_or(0.0, |t| now.duration_since(t).as_secs_f64());
        let units = ((p as i64 - last as i64).rem_euclid(RING as i64)) as u32;
        let mut n = (units / st) as usize;
        if let Some(m) = minn {
            if n < m {
                return Ok(-1);
            }
        }
        // `units` is taken modulo the ring: a reader away for a whole turn looks like a small normal step. If, at the
        // measured fill rate (units/s), the FPGA wrote >= 0.9 ring since the last read, flag the gap (the newest n
        // samples before p are still valid and are delivered). No estimate yet (first step of a stream): no check.
        let mut timegap = false;
        if let Some(r) = self.g_rate {
            let r = r.max(self.g_rate_last).max(G_RATE_FLOOR);
            timegap = dt * r >= RING as f64 * G_GAP_FRAC;
        }
        if timegap {
            fl |= 1;
        }
        // the out buffer holds 2*NMAX bytes: one lane may take twice the samples
        let cap = (if self.chm == 3 { room / 2 } else { room }).min((RING / st) as usize * 3 / 4);
        if n > cap {
            last = ((last as i64 + ((n - cap) as u32 * st) as i64).rem_euclid(RING as i64)) as u32;
            self.g_pos = (self.g_pos + (n - cap) as u32) % RING;
            n = cap;
            fl |= 1;
        }
        if fl & 1 == 0 {
            // good step: feed the rate estimate (windows of >= 25 ms so bursty register updates average out)
            self.g_acc.0 += units as u64;
            self.g_acc.1 += dt;
            if self.g_acc.1 >= G_RATE_WIN {
                let smp = self.g_acc.0 as f64 / self.g_acc.1;
                self.g_rate = Some(self.g_rate.map_or(smp, |e| 0.75 * e + 0.25 * smp));
                self.g_rate_last = smp;
                self.g_acc = (0, 0.0);
            }
        } else {
            self.g_acc = (0, 0.0);
        }
        self.g_t = Some(now);
        if n > 0 {
            self.read_lanes(last, buf, n, st)?;
        }
        // a remainder below one sample stays for the next read
        self.g_last = Some(((last as u64 + n as u64 * st as u64) % RING as u64) as u32);
        self.g_pos = (self.g_pos + n as u32) % RING;
        // header ptr: sample position mod RING (the host checks ptr - n against the previous ptr)
        let ptr = self.g_pos;
        buf[0..4].copy_from_slice(b"TO1G");
        buf[4..8].copy_from_slice(&ptr.to_le_bytes());
        buf[8] = n as u8;
        buf[9] = (n >> 8) as u8;
        buf[11] = self.lanes_byte();
        let d = self.rreg(0x0D)?;
        let e = self.rreg(0x0E)?;
        if d & 2 != 0 {
            self.arm()?;
            fl |= 2;
        }
        if self.gpeak {
            // HW min/max per ADC core: hi byte = max, lo byte = min (ideas-hw.md 1; reset semantics unverified)
            let at = 16 + if self.chm == 3 { 2 * n } else { n };
            for (i, r) in (0x15u32..=0x18).enumerate() {
                let v = self.rreg(r)?;
                buf[at + 2 * i] = v as u8;
                buf[at + 2 * i + 1] = (v >> 8) as u8;
            }
            fl |= G_FLAG_PK;
        }
        buf[10] = fl;
        buf[12] = d as u8;
        buf[13] = (d >> 8) as u8;
        buf[14] = e as u8;
        buf[15] = (e >> 8) as u8;
        Ok(n as i32)
    }
}

/// bytes of a G reply: header, lanes, optional min/max trailer
pub fn g_len(buf: &[u8], lanes: usize, n: usize) -> usize {
    16 + lanes * n + if buf[10] & G_FLAG_PK != 0 { PK_LEN } else { 0 }
}

/// "TO12" frame header
pub fn write_frame_header(buf: &mut [u8], seq: u32, n: usize, flags: u8, lanes: u8) {
    buf[0..4].copy_from_slice(b"TO12");
    buf[4..8].copy_from_slice(&seq.to_le_bytes());
    buf[8] = n as u8;
    buf[9] = (n >> 8) as u8;
    buf[10] = flags;
    buf[11] = lanes;
    buf[12..16].copy_from_slice(&[0, 0, 0, 0]);
}
