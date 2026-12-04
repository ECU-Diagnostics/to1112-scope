//! Policy for the ws `raw` command: what may be forwarded to the daemon verbatim.
//!
//! Default (no `--allow-shell`): read-only and normal commands pass; `X` (root shell on the scope) and `Q`
//! (stops the watchdog feed = reboot) are refused; `W`/`A`/`S` (also inside `B`) pass only for the
//! registers and words this server itself writes (hwmap.rs, trigger.rs, maxrate.rs, device.rs).
//! With `--allow-shell` everything passes except the "never" lists below: init-only registers of the PLL / LUT
//! / ADC reset and shell payloads that touch NAND (mtd/ubi), SPI0, /dev/mem or the power-rail MCU (i2c).
//! The shell filter is a seat belt against typos and sloppy scripts, not a sandbox.
//! Errors start with `raw_denied:` (hub.rs turns them into {"type":"error","code":"raw_denied"}).

use crate::hwmap;

/// FPGA registers the server writes in normal operation (W). Keep in sync with the generators; the test
/// below runs those generators and fails on a register missing here.
pub const W_ALLOWED: &[(u32, u32)] = &[
    (0x00, 0x03), // acq mode / peak / timebase divider (hwmap, maxrate, ch1x2)
    (0x04, 0x09), // pulse trigger width
    (0x0A, 0x0B), // trigger holdoff
    (0x0D, 0x1A), // pre/post window u48, trigger levels
    (0x1D, 0x1D), // pulse trigger condition
    (0x1F, 0x1F), // trigger ctrl
    (0x2C, 0x2C), // acq / auto
    (0x2F, 0x2F), // trigger type
    (0x40, 0x4B), // gain / offset correction
    (0x72, 0x73), // offset DACs
    (0x7D, 0x7D), // decimation
];
/// W registers that only the cold init writes (PLL 0x50..0x59, LUT 0x76, 0x7A, fill 0xA9): refused even with --allow-shell.
pub const W_NEVER: &[(u32, u32)] = &[(0x50, 0x59), (0x76, 0x76), (0x7A, 0x7A), (0xA9, 0xA9)];
/// ADC (HMCAD1520) registers written by ch1x2 / maxrate / gain code.
pub const A_ALLOWED: &[u32] = &[0x2B, 0x31, 0x33, 0x3A, 0x3B];
/// A 00 resets / powers down the ADC.
pub const A_NEVER: &[u32] = &[0x00];
/// Substrings (lower case) of an X payload that are refused even with --allow-shell.
pub const SHELL_NEVER: &[&str] = &[
    "/dev/mtd", "mtdblock", "/dev/ubi", "/dev/mem", "/dev/kmem", "/dev/port", "devmem", "/dev/i2c", "i2cset", "i2ctransfer",
    "flash_erase", "flashcp", "nandwrite", "nanddump", "mtd_debug", "ubiformat", "ubiupdatevol", "ubimkvol", "ubirmvol",
    "ubiattach", "ubidetach", "1c05000", "1c050",
];

fn deny(m: String) -> Result<(), String> {
    Err(format!("raw_denied:{}", m))
}

fn in_ranges(r: &[(u32, u32)], x: u32) -> bool {
    r.iter().any(|&(a, b)| x >= a && x <= b)
}

fn is_ws(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\n' | '\u{b}' | '\u{c}' | '\r')
}

/// daemon rule (proto::hexarg): 1..8 hex digits
fn hex(s: &str, max: u64) -> Option<u64> {
    if s.is_empty() || s.len() > 8 || !s.bytes().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let v = u64::from_str_radix(s, 16).ok()?;
    (v <= max).then_some(v)
}

/// One W/A/S item, as the daemon parses it.
fn check_item(item: &str, allow_shell: bool) -> Result<(), String> {
    let mut w = item.split(is_ws).filter(|s| !s.is_empty());
    let op = w.next().unwrap_or("").to_ascii_uppercase();
    let x = w.next().unwrap_or("");
    let y = w.next().unwrap_or("");
    match op.as_str() {
        "W" | "A" => {
            let (Some(r), Some(_)) = (hex(x, 0xFF), hex(y, 0xFFFF)) else {
                return deny(format!("{} {} {}: неверный регистр или значение", op, x, y));
            };
            let r = r as u32;
            let (never, ok) = if op == "W" { (in_ranges(W_NEVER, r), in_ranges(W_ALLOWED, r)) } else { (A_NEVER.contains(&r), A_ALLOWED.contains(&r)) };
            if never {
                return deny(format!("регистр {} {:02x} служебный (PLL/LUT/сброс АЦП), запись через raw запрещена совсем", op, r));
            }
            if !ok && !allow_shell {
                return deny(format!("регистр {} {:02x} не пишется сервером в обычной работе; нужен запуск scoped с --allow-shell", op, r));
            }
            Ok(())
        }
        "S" => {
            let Some(word) = hex(x, 0xFFFF_FFFF) else { return deny("S: неверное слово".into()) };
            // the server writes chan_byte | chan_byte << 8 (relay 595 chain)
            if !(word <= 0xFFFF && hwmap::is_chan_byte((word >> 8) as u32)) && !allow_shell {
                return deny(format!("S {:08x}: слово реле не из штатного набора; нужен запуск scoped с --allow-shell", word));
            }
            Ok(())
        }
        _ => deny(format!("элемент пакета '{}' не W/A/S", op)),
    }
}

/// Is this raw command allowed to reach the daemon? `Err` starts with `raw_denied:`.
pub fn check(cmd: &str, allow_shell: bool) -> Result<(), String> {
    if cmd.contains('\0') {
        return deny("символ NUL в команде".into());
    }
    let t = cmd.trim_matches(is_ws);
    let op_end = t.find(is_ws).unwrap_or(t.len());
    let op = t[..op_end].to_ascii_uppercase();
    let rest = &t[op_end..];
    match op.as_str() {
        "X" | "Q" => {
            let what = if op == "X" { "X (оболочка root на приборе)" } else { "Q (останов и перезагрузка прибора)" };
            if !allow_shell {
                return deny(format!("команда {} отключена; для служебных инструментов запустите scoped с --allow-shell", what));
            }
            if op == "X" {
                let low = rest.to_ascii_lowercase();
                if let Some(bad) = SHELL_NEVER.iter().find(|p| low.contains(*p)) {
                    return deny(format!("X: '{}' (NAND/SPI0/память/питание) через raw запрещено совсем", bad));
                }
            }
            Ok(())
        }
        "W" | "A" | "S" => check_item(t, allow_shell),
        "B" => {
            if !rest.starts_with(is_ws) {
                return Ok(()); // daemon answers "ERR batch syntax"
            }
            rest.split(';').filter(|p| !p.chars().all(is_ws)).try_for_each(|p| check_item(p, allow_shell))
        }
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn denied(c: &str, a: bool) -> bool {
        match check(c, a) {
            Err(e) => {
                assert!(e.starts_with("raw_denied:"), "{}", e);
                true
            }
            Ok(()) => false,
        }
    }

    #[test]
    fn x_and_q_need_the_flag() {
        for c in ["X reboot", "x reboot", "  X\tls", "\nX ls", "Q", "q"] {
            assert!(denied(c, false), "{}", c);
            assert!(!denied(c, true), "{}", c);
        }
        assert!(!denied("XY", false)); // not X: the daemon says unknown command
    }

    #[test]
    fn plain_commands_pass() {
        for c in ["R 02", "V", "I", "GB", "GP 1", "F?", "N 4000", "D /proc/mtd 0 10", "H"] {
            assert!(!denied(c, false), "{}", c);
        }
    }

    #[test]
    fn w_whitelist() {
        assert!(!denied("W 2c 0001", false));
        assert!(!denied("w 7d 0001", false));
        assert!(!denied("W 0D 03F8", false));
        assert!(denied("W 7a 0000", false));
        assert!(denied("W 0c 0000", false));
        assert!(denied("W 2c", false)); // unparsable: refused
        assert!(denied("W 2c 10000", false));
        assert!(denied("W zz 1", false));
        assert!(!denied("W 0c 0000", true)); // outside the list but not init-only: with the flag
    }

    #[test]
    fn init_only_registers_never() {
        for c in ["W 50 0000", "W 59 0000", "W 76 0001", "W 7A 1", "W a9 0", "A 00 0001", "B W 2c 1;W 55 2"] {
            assert!(denied(c, false), "{}", c);
        }
        for c in ["W 50 0000", "W 59 0000", "W 76 0001", "W 7A 1", "W a9 0", "A 00 0001", "B W 2c 1;W 50 2"] {
            assert!(denied(c, true), "{}", c);
        }
    }

    #[test]
    fn batch_is_checked_per_item() {
        assert!(!denied("B W 2c 0001;W 2f 0000;S 0000b610;A 31 0001", false));
        assert!(denied("B W 2c 0001;W 0c 0000", false));
        assert!(denied("B W 2c 0001; ;X reboot", false));
        assert!(denied("B S 00000001", false));
        assert!(!denied("B S 00000001", true));
        assert!(!denied("B", false));
    }

    #[test]
    fn a_and_s() {
        assert!(!denied("A 3a 1010", false));
        assert!(denied("A 40 0001", false));
        assert!(!denied("A 40 0001", true));
        assert!(!denied("S 0000b6c8", false));
        assert!(!denied("S 000071c8", false)); // CH2 100 mV
        assert!(denied("S 0000ffc8", false));
        assert!(denied("S 12345678", false));
    }

    #[test]
    fn shell_never_touches_nand_spi_mem() {
        for c in ["X dd if=/dev/zero of=/dev/mtd3", "X cat /dev/mtdblock1", "X devmem 0x01C05000", "X flash_erase /dev/x 0 0",
                  "X nandwrite -p /dev/x f", "X i2cset -y 0 0x0a 0x17 0", "X echo 1 > /dev/MEM", "X ubiupdatevol a b", "X busybox devmem 0x1c05010"] {
            assert!(denied(c, true), "{}", c);
        }
        for c in ["X ls /tmp", "X cat /tmp/swaprs.log; tail -3 /tmp/tmcd-bb.out 2>/dev/null", "X touch /tmp/swap.ok; echo confirmed",
                  "X setsid sh /tmp/swaprs.sh a b </dev/null >/tmp/swaprs.log 2>&1 & echo launched"] {
            assert!(!denied(c, true), "{}", c);
        }
    }

    #[test]
    fn nul_refused() {
        assert!(denied("R 02\0X ls", true));
    }

    /// Whatever the server's own generators emit must pass the default policy.
    #[test]
    fn server_ops_pass_default_policy() {
        use crate::{hwmap, trigger};
        let mut ops: Vec<String> = vec![];
        ops.extend(hwmap::timebase_for_sr(1e6, 0.5, 0.5).1);
        ops.extend(hwmap::ch1x2_enter());
        ops.extend(hwmap::ch1x2_timebase());
        ops.extend(hwmap::ch1x2_revert());
        ops.extend(hwmap::set_acq_mode("peak", false));
        ops.extend(hwmap::set_acq_mode("normal", false));
        for ch in 0..2 {
            for rid in 0..hwmap::VRANGES.len() {
                for cp in ["DC", "AC", "GND"] {
                    ops.extend(hwmap::offset_ops(ch, rid, 30, cp, None));
                }
            }
        }
        for rid in 0..hwmap::VRANGES.len() {
            for cp in ["DC", "AC"] {
                ops.extend(hwmap::set_vdiv(&[(rid, cp.into(), true), (rid, cp.into(), false)]));
            }
        }
        for code in [0.0, 100.0, 255.0] {
            for ch in 0..2 {
                ops.extend(trigger::ops_to_strings(&trigger::level_regs(code, 3, ch)));
            }
        }
        ops.extend(trigger::ops_to_strings(&trigger::holdoff_regs(1e-3)));
        ops.extend(trigger::ops_to_strings(&trigger::position_regs(0.5, 1e6)));
        for cond in ["gt", "lt", "eq", "ne"] {
            ops.extend(trigger::ops_to_strings(&trigger::pulse_regs(1.5e-3, cond).unwrap()));
        }
        ops.extend(trigger::ops_to_strings(&trigger::force_cmd()));
        ops.extend(trigger::ops_to_strings(&trigger::unforce_cmd()));
        ops.extend(trigger::ops_to_strings(&[trigger::acq_mode_reg("auto", 0).unwrap(), trigger::acq_mode_reg("normal", 1).unwrap(),
            (trigger::REG_CTRL, trigger::ctrl_word(0, "rise").unwrap()), (trigger::REG_TYPE, trigger::TYPE_EDGE)]));
        let ops: Vec<String> = ops.into_iter().filter(|o| !o.starts_with(hwmap::SLEEP_OP)).collect();
        assert!(ops.len() > 100);
        for o in &ops {
            assert!(!denied(o, false), "server's own op refused: {}", o);
        }
        // and the batch form the device thread sends
        assert!(!denied(&format!("B {}", ops.join(";")), false));
    }
}
