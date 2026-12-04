//! tmcd: Rust port of daemon/tmcd3.lua (Hantek TO1112 on-scope TMC daemon).
/// stderr/stdout lines that never panic or fail the caller (EPIPE on a dead supervisor pipe would
/// kill the reader thread and stop the watchdog)
#[macro_export]
macro_rules! tlog {
    ($($a:tt)*) => {{ use std::io::Write as _; let _ = writeln!(std::io::stderr(), $($a)*); }};
}
#[macro_export]
macro_rules! tout {
    ($($a:tt)*) => {{ use std::io::Write as _; let _ = writeln!(std::io::stdout(), $($a)*); }};
}
pub mod coldinit;
mod coldseq;
pub mod engine;
pub mod fpga;
pub mod hal;
pub mod proto;
pub mod ui;
#[cfg(feature = "mock")]
pub mod mock;

use crate::engine::{reader_thread, watchdog_thread, Cmd, Shared};
use crate::fpga::Fpga;
use crate::hal::{Bus, Usb, Wd};
use std::sync::Arc;

pub struct Config {
    /// file written on the first V reply (swap supervisor handshake)
    pub marker: Option<String>,
    pub ui: bool,
}

/// Run the daemon on the calling thread until `Q`. Returns the shared state (tests inspect it).
pub fn run(bus: Box<dyn Bus>, usb: Box<dyn Usb>, wd: Box<dyn Wd>, cfg: Config, ready: &dyn Fn(&Arc<Shared>)) {
    let mut fpga = Fpga::new(bus);
    match fpga.rreg(0x0C) {
        Ok(id) => crate::tlog!("TMCD3_FPGA_ID {:04X}", id),
        Err(_) => crate::tlog!("TMCD3_FPGA_ID read failed"),
    }
    let _ = fpga.arm();
    crate::tlog!("TMCD3_INIT_SKIP fpga_init hook is not supported by the Rust daemon");
    let sh = Shared::new(fpga);
    let s2 = sh.clone();
    let wdt = std::thread::spawn(move || watchdog_thread(s2, wd));
    let s3 = sh.clone();
    std::thread::spawn(move || reader_thread(s3));
    if cfg.ui {
        let _ = ui::spawn(sh.clone());
    }
    let mut cmd = Cmd::new(sh.clone(), usb, cfg.marker);
    crate::tout!("TMCD3_READY");
    ready(&sh);
    cmd.run();
    sh.kick();
    let _ = wdt.join();
}
