use tmcd::hal::{close_inherited_fds, SpiBus, TmcDev, WatchdogDev};
use tmcd::{run, Config};

const USAGE: &str = "usage: tmcd [--cold | --cold-slow | --board-id | --load-fpga] [--no-ui] [--close-fds] [--trace] [--marker PATH]";

#[derive(Debug, PartialEq)]
enum Mode {
    Run,
    BoardId,
    LoadFpga,
}

#[derive(Debug)]
struct Opts {
    mode: Mode,
    ui: bool,
    cold: bool,
    slow: bool,
    close: bool,
    trace: bool,
    marker: Option<String>,
}

/// Err(flag) for an unknown argument (native.sh must see a failure, not a "usage" line as success).
fn parse_args<I: Iterator<Item = String>>(mut a: I) -> Result<Opts, String> {
    let mut o = Opts { mode: Mode::Run, ui: true, cold: false, slow: false, close: false, trace: false, marker: None };
    while let Some(x) = a.next() {
        match x.as_str() {
            "--no-ui" => o.ui = false,
            "--cold" => o.cold = true,
            "--cold-slow" => (o.cold, o.slow) = (true, true),
            "--board-id" => o.mode = Mode::BoardId,
            "--load-fpga" => o.mode = Mode::LoadFpga,
            "--close-fds" => o.close = true,
            "--trace" => o.trace = true,
            "--marker" => o.marker = a.next(),
            _ => return Err(x),
        }
    }
    Ok(o)
}

fn main() {
    let o = match parse_args(std::env::args().skip(1)) {
        Ok(o) => o,
        Err(x) => {
            tmcd::tlog!("unknown argument {}", x);
            tmcd::tlog!("{}", USAGE);
            std::process::exit(2);
        }
    };
    let cfg = Config { marker: o.marker.clone(), ui: o.ui };
    let (close, cold, slow) = (o.close, o.cold, o.slow);
    if o.trace {
        tmcd::engine::TRACE.store(true, std::sync::atomic::Ordering::Relaxed);
    }
    match o.mode {
        Mode::BoardId => {
            // native.sh picks the bitstream with it
            match tmcd::coldinit::board_id() {
                Some(id) => tmcd::tout!("{}", id),
                None => std::process::exit(1),
            }
            return;
        }
        Mode::LoadFpga => load_fpga(),
        Mode::Run => {}
    }
    if close {
        close_inherited_fds();
    }
    let mut wd = WatchdogDev::open("/dev/watchdog");
    tmcd::hal::Wd::pet(&mut wd); // first thing: during a daemon swap the old watchdog fd just closed
    if !wd.ok() {
        tmcd::tlog!("TMCD3_WARN no /dev/watchdog");
    }
    let bus = match SpiBus::open_pet("/dev/spidev1.0", &mut || tmcd::hal::Wd::pet(&mut wd)) {
        Ok(b) => b,
        Err(e) => {
            tmcd::tlog!("TMCD3_FATAL {}", e);
            std::process::exit(2);
        }
    };
    let mut bus = bus;
    if cold {
        // no phoenix this boot: MCU rails + FPGA register init ourselves (native.sh did the rest)
        match tmcd::coldinit::mcu(&mut || tmcd::hal::Wd::pet(&mut wd)) {
            Ok(v) => tmcd::tlog!("TMCD3_COLD mcu ok reg17={:02X}", v),
            Err(e) => tmcd::tlog!("TMCD3_COLD mcu {}", e),
        }
        let t = std::time::Instant::now();
        match tmcd::coldinit::fpga(&mut bus, &mut || tmcd::hal::Wd::pet(&mut wd), slow) {
            Ok((id, st)) => tmcd::tlog!("TMCD3_COLD fpga ok id={:04X} status={:04X} {} ms", id, st, t.elapsed().as_millis()),
            Err(e) => {
                tmcd::tlog!("TMCD3_FATAL cold init: {}", e);
                std::process::exit(3);
            }
        }
        // the 20 MHz replay reads can trip the direct path off: re-run its self-test at 40 MHz
        let want = std::fs::metadata("/tmp/tmcd3_spidev").is_err();
        tmcd::tlog!("TMCD3_COLD spi {}", tmcd::hal::Bus::spi_select(&mut bus, want));
    }
    let usb = match TmcDev::open_pet("/dev/usb_tmc", &mut || tmcd::hal::Wd::pet(&mut wd)) {
        Ok(u) => u,
        Err(e) => {
            tmcd::tlog!("TMCD3_FATAL {}", e);
            std::process::exit(2);
        }
    };
    run(Box::new(bus), Box::new(usb), Box::new(wd), cfg, &|_| {});
    std::process::exit(0);
}

/// native.sh: rails -> board id -> bitstream -> driver, in place of cfg_fpga. Exits.
fn load_fpga() -> ! {
    // native.sh: rails -> board id -> bitstream -> driver, in place of cfg_fpga.
    // The id ADC needs the MCU rails up (rails off it reads ~48, not ~2250): phoenix too
    // writes them before it reads the id. --cold writes them again, as phoenix does.
    match tmcd::coldinit::mcu(&mut || {}) {
        Ok(r) => tmcd::tlog!("mcu ok reg17={:02X}", r),
        Err(e) => tmcd::tlog!("mcu: {}", e),
    }
    let id = match tmcd::coldinit::board_id() {
        Some(id) if id > 2000 => id,
        Some(id) => {
            // the reading settles after insmod tp-adc: give it up to 4 s to pass 2000.
            // This board is two-channel, so a low id means unsettled, not the other
            // board: leave it to the stock boot rather than load the test bitstream.
            let mut id = id;
            for _ in 0..40 {
                std::thread::sleep(std::time::Duration::from_millis(100));
                id = tmcd::coldinit::board_id().unwrap_or(id);
                if id > 2000 {
                    break;
                }
            }
            if id <= 2000 {
                tmcd::tlog!("board id {} did not settle above 2000", id);
                std::process::exit(1);
            }
            id
        }
        None => {
            tmcd::tlog!("board id unreadable");
            std::process::exit(1);
        }
    };
    let bin = tmcd::coldinit::bitstream(id);
    tmcd::tout!("{} {}", id, bin);
    if let Err(e) = tmcd::coldinit::load_bitstream(bin) {
        tmcd::tlog!("{}", e);
        std::process::exit(2);
    }
    std::process::exit(0);
}

#[cfg(test)]
mod tests {
    use super::*;
    fn p(a: &[&str]) -> Result<Opts, String> {
        parse_args(a.iter().map(|s| s.to_string()))
    }

    #[test]
    fn flags() {
        let o = p(&[]).unwrap();
        assert!(o.ui && !o.cold && o.mode == Mode::Run && o.marker.is_none());
        let o = p(&["--cold-slow", "--no-ui", "--trace", "--close-fds", "--marker", "/tmp/m"]).unwrap();
        assert!(o.cold && o.slow && !o.ui && o.trace && o.close);
        assert_eq!(o.marker.as_deref(), Some("/tmp/m"));
        assert!(!p(&["--cold"]).unwrap().slow);
        assert_eq!(p(&["--board-id"]).unwrap().mode, Mode::BoardId);
        assert_eq!(p(&["--load-fpga"]).unwrap().mode, Mode::LoadFpga);
    }

    #[test]
    fn unknown_flag_is_error() {
        assert_eq!(p(&["--load-fpgaa"]).unwrap_err(), "--load-fpgaa");
        assert_eq!(p(&["--no-ui", "-x"]).unwrap_err(), "-x");
        assert!(p(&["--marker"]).unwrap().marker.is_none());
    }
}
