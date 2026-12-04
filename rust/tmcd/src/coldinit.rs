//! Cold start without phoenix: the board-MCU writes and the FPGA register init phoenix makes on
//! every boot, replayed byte for byte (captured with tools/ioshim, table in coldseq.rs).
//! Expects the system part already done (modules, USB gadget, cfg_fpga: daemon/autostart/native.sh).

use crate::coldseq::{Op, SEQ};
use crate::hal::Bus;
use std::time::Duration;

/// phoenix runs the whole init at 20 MHz
const SPEED: u32 = 20_000_000;
const MCU_ADDR: u16 = 0x0A;
/// MCU (i2c-0 0x0A) writes phoenix makes before the FPGA init, in order: power rails (0x17),
/// 0x27 = 1 (phoenix repeats it a few times over ~8 s, once is enough), 0x16 from the second thread.
/// With the ms phoenix leaves after each: the MCU is busy switching rails (a read 5 ms after the
/// last write echoed the register number, 0x17, instead of 0x3F).
const MCU_WRITES: [(u8, u8, u64); 5] = [(0x17, 0x3F, 100), (0x27, 0x01, 5), (0x17, 0x3F, 5), (0x17, 0xFF, 150), (0x16, 0xBF, 5)];

fn rreg(bus: &mut dyn Bus, reg: u8) -> Option<u16> {
    let mut r = [0u8; 4];
    if bus.xfer(&[0xA0, reg << 2, 0, 0], &mut r, SPEED) {
        Some(r[2] as u16 | (r[3] as u16) << 8)
    } else {
        None
    }
}

#[repr(C)]
struct I2cMsg {
    addr: u16,
    flags: u16,
    len: u16,
    buf: *mut u8,
}
#[repr(C)]
struct I2cRdwr {
    msgs: *mut I2cMsg,
    n: u32,
}
const I2C_RDWR: u32 = 0x0707;
const I2C_M_RD: u16 = 1;

fn i2c(fd: i32, w: &mut [u8], r: Option<&mut [u8]>) -> bool {
    let mut m = [
        I2cMsg { addr: MCU_ADDR, flags: 0, len: w.len() as u16, buf: w.as_mut_ptr() },
        I2cMsg { addr: MCU_ADDR, flags: I2C_M_RD, len: 0, buf: std::ptr::null_mut() },
    ];
    let mut n = 1;
    if let Some(r) = r {
        m[1].len = r.len() as u16;
        m[1].buf = r.as_mut_ptr();
        n = 2;
    }
    let mut x = I2cRdwr { msgs: m.as_mut_ptr(), n };
    unsafe { libc::ioctl(fd, I2C_RDWR as _, &mut x as *mut I2cRdwr) >= 0 }
}

/// Board MCU writes over /dev/i2c-0 (I2C_RDWR, as phoenix). Returns reg 0x17 read back (phoenix sees 0x3F).
pub fn mcu(pet: &mut dyn FnMut()) -> Result<u8, String> {
    let c = std::ffi::CString::new("/dev/i2c-0").unwrap();
    let fd = unsafe { libc::open(c.as_ptr(), libc::O_RDWR | libc::O_CLOEXEC) };
    if fd < 0 {
        return Err("open /dev/i2c-0".into());
    }
    let res = (|| {
        for &(r, v, ms) in &MCU_WRITES {
            let mut ok = false;
            for _ in 0..3 {
                pet(); // a hung adapter costs ~1 s per try
                if i2c(fd, &mut [r, v], None) {
                    ok = true;
                    break;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            if !ok {
                return Err(format!("write {:02x}={:02x}: {}", r, v, std::io::Error::last_os_error()));
            }
            std::thread::sleep(Duration::from_millis(ms));
            pet();
        }
        let mut b = [0u8; 1];
        if i2c(fd, &mut [0x17], Some(&mut b)) { Ok(b[0]) } else { Err("read 17".into()) }
    })();
    unsafe { libc::close(fd) };
    res
}

/// Board id from the tp-adc driver (phoenix: > 2000 = two-channel board). The driver fills the
/// buffer but returns 0 from read(), so the return value is ignored.
pub fn board_id() -> Option<u32> {
    let c = std::ffi::CString::new("/dev/tp_adc").unwrap();
    let fd = unsafe { libc::open(c.as_ptr(), libc::O_RDWR | libc::O_CLOEXEC) };
    if fd < 0 {
        return None;
    }
    let mut b = [0xFFu8; 4];
    let r = unsafe { libc::read(fd, b.as_mut_ptr() as *mut libc::c_void, 4) };
    unsafe { libc::close(fd) };
    if r < 0 || b == [0xFF; 4] {
        return None;
    }
    Some(u32::from_le_bytes(b))
}

/// Bitstream for this board, as phoenix picks it: two-channel boards read > 2000.
pub fn bitstream(id: u32) -> &'static str {
    if id > 2000 { "SCOPE_TOP_TWO_CHN.bin" } else { "psram_board_test.fs.bin" }
}

/// What /dso/app/cfg_fpga does: the driver takes a file name from /lib/firmware and loads it
/// itself (~0.8 s), write() returns 0 on success.
/// The driver copies 128 bytes whatever the count and uses them as a C string, and a failed
/// request_firmware oopses it (NULL fw in TN652_fpga_cfg_write): hence the zero-padded buffer
/// and the file check first.
pub fn load_bitstream(name: &str) -> Result<(), String> {
    let mut buf = [0u8; 128];
    if name.len() >= buf.len() || name.contains('\0') {
        return Err(format!("bad name {:?}", name));
    }
    if !std::path::Path::new("/lib/firmware").join(name).is_file() {
        return Err(format!("/lib/firmware/{} missing", name));
    }
    buf[..name.len()].copy_from_slice(name.as_bytes());
    let c = std::ffi::CString::new("/dev/tn652_fpga_cfg").unwrap();
    let fd = unsafe { libc::open(c.as_ptr(), libc::O_RDWR | libc::O_CLOEXEC) };
    if fd < 0 {
        return Err(format!("open /dev/tn652_fpga_cfg: {}", std::io::Error::last_os_error()));
    }
    let r = unsafe { libc::write(fd, buf.as_ptr() as *const libc::c_void, name.len()) };
    let e = std::io::Error::last_os_error();
    unsafe { libc::close(fd) };
    if r < 0 { Err(format!("load {}: {}", name, e)) } else { Ok(()) }
}

/// Pause after an op. `slow` keeps phoenix's own gaps (capped at 300 ms when captured, ~950 ms in all).
/// Otherwise the analog block keeps its captured waits, capped at 150 ms: 0x50 before the PLL words
/// (53 ms), the 0x7A PLL/ADC words (incl. 144 + 101 ms after the two ADC 0x31 writes, status bit 9
/// comes and goes there) and 0x2C between them. The rest get 1 ms: those gaps were phoenix being busy.
fn pause(tx: &[u8], ms: u16, slow: bool) -> u16 {
    if slow || ms == 0 {
        ms
    } else if matches!(tx.get(1), Some(&0x7A) | Some(&0x50) | Some(&0x2C)) {
        ms.min(150)
    } else {
        1
    }
}

/// Replay the captured FPGA init. `pet` is called between ops (watchdog).
/// Returns (id, status reg 0x0D) read after the replay.
pub fn fpga(bus: &mut dyn Bus, pet: &mut dyn FnMut(), slow: bool) -> Result<(u16, u16), String> {
    let id = rreg(bus, 0x0C).ok_or("id read failed")?;
    if id == 0 || id == 0xFFFF {
        return Err(format!("FPGA not configured (id {:04X}), cfg_fpga did not run?", id));
    }
    let mut buf = Vec::with_capacity(2 + 2 * 1024);
    for (i, op) in SEQ.iter().enumerate() {
        let (ok, ms) = match op {
            Op::W(tx, ms) => (bus.write(tx, SPEED), pause(tx, *ms, slow)),
            Op::Fill(hdr, pat, n, ms) => {
                buf.clear();
                buf.extend_from_slice(hdr);
                for _ in 0..*n {
                    buf.extend_from_slice(pat);
                }
                (bus.write(&buf, SPEED), pause(hdr, *ms, slow))
            }
        };
        if !ok {
            return Err(format!("spi write {} failed", i));
        }
        if ms > 0 {
            std::thread::sleep(Duration::from_millis(ms as u64));
        }
        if i % 32 == 0 {
            pet();
        }
    }
    let id2 = rreg(bus, 0x0C).ok_or("id read failed")?;
    let st = rreg(bus, 0x0D).ok_or("status read failed")?;
    if id2 != id {
        return Err(format!("id changed {:04X} -> {:04X}", id, id2));
    }
    // phoenix's own success test after the PLL words: bits 6 and 7
    if st & 0xC0 != 0xC0 {
        return Err(format!("status {:04X}: PLL not locked", st));
    }
    Ok((id2, st))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bitstream_pick() {
        assert_eq!(bitstream(2000), "psram_board_test.fs.bin");
        assert_eq!(bitstream(2001), "SCOPE_TOP_TWO_CHN.bin");
        assert_eq!(bitstream(0), "psram_board_test.fs.bin");
        assert_eq!(bitstream(u32::MAX), "SCOPE_TOP_TWO_CHN.bin");
    }

    #[test]
    fn pause_table() {
        let w = |r: u8| [0xA0u8 | 0x10, r, 0, 0]; // reg byte is tx[1]
        // slow keeps every captured gap
        assert_eq!(pause(&w(0x7A), 300, true), 300);
        assert_eq!(pause(&w(0x20), 77, true), 77);
        // fast: 0x7A/0x50/0x2C keep the gap up to 150, the rest 1 ms
        assert_eq!(pause(&w(0x7A), 144, false), 144);
        assert_eq!(pause(&w(0x7A), 300, false), 150);
        assert_eq!(pause(&w(0x50), 53, false), 53);
        assert_eq!(pause(&w(0x2C), 8, false), 8);
        assert_eq!(pause(&w(0x20), 300, false), 1);
        // ms == 0 stays 0 in both modes
        assert_eq!(pause(&w(0x7A), 0, false), 0);
        assert_eq!(pause(&w(0x20), 0, false), 0);
        // short tx (no reg byte) falls to the 1 ms rule
        assert_eq!(pause(&[0xA0], 20, false), 1);
    }
}
