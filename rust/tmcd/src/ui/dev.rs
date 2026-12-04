//! Device access for the UI: framebuffer (mmap), evdev touch, DMM serial/I2C, FS9721 parser.

use super::gfx::Surface;
use std::ffi::CString;

/// How the screen is laid out; also what tests hand in for an in-memory framebuffer.
pub struct FbInfo {
    pub xres: i32,
    pub yres: i32,
    pub bpp: u32,
    pub line: usize,
    /// (offset, length) of red, green, blue
    pub rgb: [(u32, u32); 3],
}

fn cpath(p: &str) -> CString {
    CString::new(p).unwrap()
}

#[repr(C)]
struct FixInfo {
    id: [u8; 16],
    smem_start: libc::c_ulong,
    smem_len: u32,
    typ: u32,
    type_aux: u32,
    visual: u32,
    xpanstep: u16,
    ypanstep: u16,
    ywrapstep: u16,
    line_length: u32,
    mmio_start: libc::c_ulong,
    mmio_len: u32,
    accel: u32,
    caps: u16,
    res: [u16; 2],
}

/// open + mmap /dev/fb0; returns the surface (full framebuffer) and the format
pub fn open_fb(path: &str) -> Result<(Surface, FbInfo), String> {
    unsafe {
        let fd = libc::open(cpath(path).as_ptr(), libc::O_RDWR | libc::O_CLOEXEC);
        if fd < 0 {
            return Err("no fb".into());
        }
        let mut v = [0u32; 40];
        if libc::ioctl(fd, 0x4600 as _, v.as_mut_ptr()) != 0 {
            return Err("FBIOGET_VSCREENINFO".into());
        }
        let mut fx: FixInfo = std::mem::zeroed();
        if libc::ioctl(fd, 0x4602 as _, &mut fx as *mut FixInfo) != 0 {
            return Err("FBIOGET_FSCREENINFO".into());
        }
        let line = fx.line_length as usize;
        let len = (fx.smem_len as usize).max(line * v[3] as usize).max(line * v[1] as usize);
        let p = libc::mmap(std::ptr::null_mut(), len, libc::PROT_READ | libc::PROT_WRITE, libc::MAP_SHARED, fd, 0);
        if p == libc::MAP_FAILED {
            return Err("mmap fb".into());
        }
        let info = FbInfo {
            xres: v[0] as i32,
            yres: v[1] as i32,
            bpp: v[6],
            line,
            rgb: [(v[8], v[9]), (v[11], v[12]), (v[14], v[15])],
        };
        let bpp = match info.bpp {
            16 => 2,
            24 | 32 => 4,
            b => return Err(format!("unsupported bpp {}", b)),
        };
        let w = info.xres.min(800);
        let h = info.yres.min(480);
        Ok((Surface::raw(p as *mut u8, len, w, h, line, bpp), info))
    }
}

// ------------------------------------------------------------------ touch
/// (type, code, value) input events
pub type Ev = (u16, u16, i32);

pub trait TouchSrc {
    fn read(&mut self, out: &mut Vec<Ev>);
    /// (max x, max y) from EVIOCGABS if known
    fn range(&self) -> (Option<i32>, Option<i32>) {
        (None, None)
    }
    /// pollable fd, if any (idle wait wakes on touch instead of polling every few ms)
    fn fd(&self) -> Option<i32> {
        None
    }

    /// a read failed for good (ENODEV, EIO ...): returns the errno once and clears it; 0 = fine
    fn take_error(&mut self) -> i32 {
        0
    }
}

pub struct EvDev {
    fd: i32,
    err: i32,
    maxx: Option<i32>,
    maxy: Option<i32>,
}

#[cfg(target_pointer_width = "32")]
type TvT = i32;
#[cfg(not(target_pointer_width = "32"))]
type TvT = i64;

#[repr(C)]
#[derive(Clone, Copy)]
struct InputEvent {
    s: TvT,
    us: TvT,
    typ: u16,
    code: u16,
    value: i32,
}

impl EvDev {
    pub fn open(path: &str) -> Option<EvDev> {
        unsafe {
            let fd = libc::open(cpath(path).as_ptr(), libc::O_RDONLY | libc::O_NONBLOCK | libc::O_CLOEXEC);
            if fd < 0 {
                return None;
            }
            let mut ai = [0i32; 6];
            let mut maxx = None;
            let mut maxy = None;
            for code in [0x35u32, 0] {
                if libc::ioctl(fd, (0x8018_4540u32 + code) as _, ai.as_mut_ptr()) == 0 && ai[2] > 0 {
                    maxx = Some(ai[2] + 1);
                    break;
                }
            }
            for code in [0x36u32, 1] {
                if libc::ioctl(fd, (0x8018_4540u32 + code) as _, ai.as_mut_ptr()) == 0 && ai[2] > 0 {
                    maxy = Some(ai[2] + 1);
                    break;
                }
            }
            Some(EvDev { fd, err: 0, maxx, maxy })
        }
    }
}

impl Drop for EvDev {
    fn drop(&mut self) {
        unsafe {
            libc::close(self.fd);
        }
    }
}

impl TouchSrc for EvDev {
    fn read(&mut self, out: &mut Vec<Ev>) {
        let mut buf = [InputEvent { s: 0, us: 0, typ: 0, code: 0, value: 0 }; 16];
        let sz = std::mem::size_of::<InputEvent>();
        // drain to EAGAIN (bounded): the kernel queue is 64 events, leaving some behind invites SYN_DROPPED
        for _ in 0..64 {
            let n = unsafe { libc::read(self.fd, buf.as_mut_ptr() as *mut libc::c_void, sz * 16) };
            if n < 0 {
                let en = std::io::Error::last_os_error().raw_os_error().unwrap_or(5);
                if en == libc::EINTR {
                    continue;
                }
                if en != libc::EAGAIN {
                    self.err = en;
                }
                break;
            }
            if n == 0 {
                self.err = libc::ENODEV; // EOF never happens on a live evdev node
                break;
            }
            for e in buf.iter().take(n as usize / sz) {
                out.push((e.typ, e.code, e.value));
            }
        }
    }
    fn range(&self) -> (Option<i32>, Option<i32>) {
        (self.maxx, self.maxy)
    }
    fn fd(&self) -> Option<i32> {
        Some(self.fd)
    }

    fn take_error(&mut self) -> i32 {
        std::mem::replace(&mut self.err, 0)
    }
}

// ------------------------------------------------------------------ DMM
pub struct DmmPort {
    fd: i32,
}

impl DmmPort {
    /// serial port 2400 8N1 raw, nonblocking
    pub fn open(path: &str) -> Option<DmmPort> {
        unsafe {
            let fd = libc::open(cpath(path).as_ptr(), libc::O_RDONLY | libc::O_NONBLOCK | libc::O_CLOEXEC);
            if fd < 0 {
                return None;
            }
            let mut t: libc::termios = std::mem::zeroed();
            if libc::tcgetattr(fd, &mut t) == 0 {
                t.c_iflag = 0;
                t.c_oflag = 0;
                t.c_lflag = 0;
                t.c_cflag = (libc::B2400 | libc::CS8 | libc::CREAD | libc::CLOCAL) as _;
                t.c_cc[libc::VMIN] = 0;
                t.c_cc[libc::VTIME] = 0;
                libc::tcsetattr(fd, libc::TCSANOW, &t);
            }
            Some(DmmPort { fd })
        }
    }
    pub fn read(&mut self) -> Vec<u8> {
        let mut b = [0u8; 64];
        let n = unsafe { libc::read(self.fd, b.as_mut_ptr() as *mut libc::c_void, 64) };
        if n > 0 {
            b[..n as usize].to_vec()
        } else {
            vec![]
        }
    }
}

/// I2C write of [1, code] to slave 0x0B on /dev/i2c-0 (function select / enable)
pub fn dmm_i2c_write(path: &str, code: u8) {
    unsafe {
        let fd = libc::open(cpath(path).as_ptr(), libc::O_RDWR | libc::O_CLOEXEC);
        if fd < 0 {
            return;
        }
        if libc::ioctl(fd, 0x0706 as _, 0x0Bu64 as libc::c_ulong) == 0 {
            let b = [1u8, code];
            libc::write(fd, b.as_ptr() as *const libc::c_void, 2);
        }
        libc::close(fd);
    }
}

#[derive(Clone, Debug, Default)]
pub struct DmmReading {
    pub val: String,
    pub unit: String,
    pub mode: String,
    pub t: f64,
    pub hex: String,
}

fn segmap(b: u8) -> Option<char> {
    Some(match b {
        0x7d => '0',
        0x05 => '1',
        0x5b => '2',
        0x1f => '3',
        0x27 => '4',
        0x3e => '5',
        0x7e => '6',
        0x15 => '7',
        0x7f => '8',
        0x3f => '9',
        0x68 => 'L',
        0x00 => ' ',
        _ => return None,
    })
}

/// 14-byte FS9721-like frame
pub fn parse_fs9721(f: &[u8]) -> Option<DmmReading> {
    if f.len() < 14 {
        return None;
    }
    let mut b = [0u8; 14];
    for i in 0..14 {
        b[i] = f[i] & 0x0F;
    }
    let dig = |i: usize| segmap(((b[i] & 7) << 4) | b[i + 1]);
    let (d1, d2, d3, d4) = (dig(1)?, dig(3)?, dig(5)?, dig(7)?);
    let mut s = String::new();
    s.push(d1);
    if b[3] & 8 != 0 {
        s.push('.');
    }
    s.push(d2);
    if b[5] & 8 != 0 {
        s.push('.');
    }
    s.push(d3);
    if b[7] & 8 != 0 {
        s.push('.');
    }
    s.push(d4);
    let val = if s.contains('L') {
        "OL".to_string()
    } else {
        let mut v: String = s.chars().filter(|&c| c != ' ').collect();
        if v.is_empty() {
            v = "0".into();
        }
        if b[1] & 8 != 0 {
            v = format!("-{}", v);
        }
        v
    };
    let u = if b[9] & 8 != 0 {
        "u"
    } else if b[9] & 4 != 0 {
        "n"
    } else if b[9] & 2 != 0 {
        "k"
    } else if b[10] & 8 != 0 {
        "m"
    } else if b[10] & 2 != 0 {
        "M"
    } else {
        ""
    };
    let base = if b[12] & 4 != 0 {
        "V"
    } else if b[12] & 8 != 0 {
        "A"
    } else if b[11] & 4 != 0 {
        "ohm"
    } else if b[11] & 8 != 0 {
        "F"
    } else if b[12] & 2 != 0 {
        "Hz"
    } else if b[13] & 8 != 0 {
        "C"
    } else if b[10] & 4 != 0 {
        "%"
    } else {
        ""
    };
    let mut mode = String::new();
    if b[0] & 8 != 0 {
        mode.push_str("AC");
    } else if b[0] & 4 != 0 {
        mode.push_str("DC");
    }
    if b[0] & 2 != 0 {
        mode.push_str(" AUTO");
    }
    if b[11] & 1 != 0 {
        mode.push_str(" HOLD");
    }
    if b[11] & 2 != 0 {
        mode.push_str(" REL");
    }
    if b[9] & 1 != 0 {
        mode.push_str(" DIODE");
    }
    if b[10] & 1 != 0 {
        mode.push_str(" BEEP");
    }
    Some(DmmReading { val, unit: format!("{}{}", u, base), mode, t: 0.0, hex: String::new() })
}

/// newest valid 14-byte frame in `buf`; returns (frame, rest)
pub fn dmm_extract(buf: &[u8]) -> (Option<Vec<u8>>, Vec<u8>) {
    let n = buf.len();
    let mut best: Option<(usize, usize)> = None;
    if n >= 14 {
        for p in 0..=n - 14 {
            if (0..14).all(|i| (buf[p + i] >> 4) as usize == i + 1) {
                best = Some((p, p + 14));
            }
        }
        if best.is_none() && n >= 15 {
            for p in 0..n - 14 {
                if buf[p] >> 4 == 1 && buf[p + 14] >> 4 == 1 {
                    best = Some((p, p + 14));
                }
            }
        }
    }
    if let Some((p, e)) = best {
        return (Some(buf[p..e].to_vec()), buf[e..].to_vec());
    }
    if n > 64 {
        return (None, buf[n - 30..].to_vec());
    }
    (None, buf.to_vec())
}

/// In-memory touch source (tests): push events through the shared queue.
#[derive(Clone, Default)]
pub struct MemTouch(pub std::sync::Arc<std::sync::Mutex<Vec<Ev>>>);

/// event type of the fake "read failed with errno = value" entry (tests)
pub const EV_FAIL: u16 = 0xFFFF;

impl MemTouch {
    /// touch down / move at raw coordinates, then SYN
    pub fn press(&self, x: i32, y: i32) {
        let mut q = self.0.lock().unwrap();
        q.push((3, 0x35, x));
        q.push((3, 0x36, y));
        q.push((1, 0x14a, 1));
        q.push((0, 0, 0));
    }
    pub fn release(&self) {
        let mut q = self.0.lock().unwrap();
        q.push((1, 0x14a, 0));
        q.push((0, 0, 0));
    }
}

impl TouchSrc for MemTouch {
    fn read(&mut self, out: &mut Vec<Ev>) {
        let mut q = self.0.lock().unwrap();
        let n = q.iter().position(|e| e.0 == EV_FAIL).unwrap_or(q.len());
        out.extend(q.drain(..n));
    }
    fn take_error(&mut self) -> i32 {
        let mut q = self.0.lock().unwrap();
        if q.first().map_or(false, |e| e.0 == EV_FAIL) {
            return q.remove(0).2;
        }
        0
    }
}
