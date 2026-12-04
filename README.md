# to1112-scope

Open-source host software for the **Hantek TO1112** handheld oscilloscope (2-channel scope + DMM + generator,
Allwinner F1C100s, Linux). A Rust daemon (`scoped`) talks to the scope over USB-TMC, pulls samples out of the
FPGA, and streams them to a browser UI over WebSocket. It also contains an alternative on-scope daemon
(`tmcd`, Rust) that exposes a simple ASCII command protocol over USB.

> **Unofficial. Not affiliated with Hantek.** All protocol knowledge here comes from observing the device.
> No vendor firmware, FPGA images, flash dumps or decompiled vendor code are included.

![Browser app](docs/screens/web-ui-main.png)

| Cursors and measurement statistics | FFT with THD/SNR |
|---|---|
| ![](docs/screens/web-ui-cursors.png) | ![](docs/screens/web-ui-fft.png) |

Screenshots: the app running against `scoped --mock` (simulated signals, uncalibrated). The UI text is in Russian.

## WARNING: you can brick the device

Running `scoped` against a stock scope only talks over USB, but the on-scope parts (`daemon/`, `rust/tmcd`,
`daemon/autostart/`) replace or hook the vendor boot path and write FPGA/ADC/MCU registers. Wrong register
writes can hang the scope until a power cycle; a broken boot hook can leave it without a working UI and with only a
serial console (header J7). **Back up your flash first (`tools/flashdump.py`), keep a serial console available, and
use at your own risk.** There is no warranty (see `LICENSE`).

## Layout

| Path | What |
|---|---|
| `rust/scoped/` | Host daemon: USB-TMC link, acquisition, streaming, recording, HTTP + WebSocket server (axum, rusb) |
| `rust/tmcd/` | On-scope daemon (ARMv5, static): FPGA/SPI engine, command protocol, touchscreen UI |
| `web/` | Browser UI (plain ES modules, no build step): scope view, measurements, FFT/math, decoders (UART/SPI/I2C/CAN/LIN), recording viewer, WebUSB transport, automotive-diagnostics panel (Russian text) |
| `daemon/` | Boot hooks that start the Rust daemon on the scope (`autostart/`) |
| `server/` | Original Python host server and tools (reference implementation, tests) |
| `tools/` | Bench/diagnostic scripts, flash dump, release packaging (`tools/release/win7`: Windows 7/10 package) |
| `esp32/` | ESP32-S3 sketch: serial-console bridge, slcan CAN adapter, SUMP logic analyzer |
| `pi/` | Raspberry Pi install: udev rule, systemd unit, Wi-Fi AP fallback |
| `docs/API.md`, `docs/design/` | Protocol and design notes (some notes are rough working notes) |
| `docs/screens/` | Screenshots of the browser app running against `scoped --mock` (simulated signals) |

## Status

What has been verified on real hardware (by the author, on one unit):

- USB-TMC link and SPI polling of the FPGA; waveform display in the browser at 1 ch up to ~2.5 MS/s
  and 2 ch at ~1.25 MS/s each, gapless in 5-10 minute runs (limit ~2.5 MB/s, set by the scope's internal data path).
- **Software gain correction.** The factory per-range FPGA gain registers (calibration amp x1.09-1.17) produced
  missing ADC codes. `scoped` now keeps the FPGA gain at x1 and applies the gain in software (`SOFT_GAIN`
  in `rust/scoped/src/hwmap.rs`), which removed the gaps.
- 250 MS/s single-channel mode and hardware peak-detect register (`W 01 6D55`); trigger position checked on a square wave.
- On-scope daemon: SPI DMA path, touchscreen UI, native boot without the vendor app (reboot-tested on one unit).

Known limits / not verified:

- Single hardware unit; firmware and board revisions other than the author's are untested.
- 2-channel streaming above ~1.25 MS/s per channel is CPU/bandwidth limited; 1 MS/s-class rates on 2 ch were not characterized beyond the defaults.
- ETS, calibration procedures, and the "Auto" (automotive) panel on live signals are only partly verified; much of it was tested with synthetic data.
- CAN decoding with the ESP32 adapter was validated on simulated/loopback data, not on a real vehicle bus.
- The on-scope boot hooks have limited failure-recovery testing; the scope-UI and mirror features add CPU load and can cause stream gaps.
- The cold-start register table (`rust/tmcd/src/coldseq.rs`) is **empty** in this repository (see below).
- Host side on Windows: tested on a real scope under **Windows 7 SP1 and Windows 10** with the packaged build
  (`tools/release/win7`, started from `START.bat`). macOS is untested. Unit tests run on Linux x86_64.

## Build and run (host side)

```
cd rust/scoped
cargo build --release          # needs a C toolchain (rusb "vendored" builds libusb)
cargo test                     # 99 unit tests pass (no hardware needed)
./target/release/scoped --mock --web ../../web --calib ../../server/calib.json   # simulated scope
# real device (USB 101f:101e; install tools/release or pi/99-to1112.rules for udev access):
./target/release/scoped --port 8090 --web ../../web --calib ../../server/calib.json
```
Open `http://localhost:8090/`. Browser-side tests: `node web/<name>.test.js`. On-scope daemon tests:
`cd rust/tmcd && cargo test --features mock`. Cross-building `tmcd` for the scope: `rust/tmcd/build.sh` (ARMv5 musl toolchain).

The server binds locally by default; see `docs/API.md` for the WebSocket origin check and the `--allow-shell` option
(raw shell access to the scope; leave it off unless you know why you need it).

### Windows 7 and Windows 10

Tested on a real TO1112 under Windows 7 SP1 and Windows 10. `scoped` is cross-compiled for Windows
(`i686-pc-windows-gnu` / `x86_64-pc-windows-gnu`) and shipped as a folder the user starts with `START.bat`:
it picks the 32- or 64-bit binary, installs the WinUSB driver on first run (Zadig), starts the server on
`127.0.0.1:8090`, opens a bundled portable Firefox ESR, and stops the server cleanly when the browser is closed.
Details and packaging: [`tools/release/win7/README.md`](tools/release/win7/README.md).

### Things you must supply yourself

- `root_cali.dat` / `cali.dat`: the factory calibration file, dumped from **your own** scope (`--cali FILE`). Not included.
- The cold-start sequence for `tmcd --cold`: capture it from your own unmodified device with `tools/ioshim`
  and generate `coldseq.rs` with `tools/coldinit/gen.py`. Without it `tmcd` still builds, but cold start does nothing.
- A scope-side console (e.g. the ESP32 bridge in `esp32/`) is strongly recommended before touching boot scripts.

## Third-party

Runs on Rust crates (tokio, axum, rusb, ...) under their own licenses. Protocol decoders were written from public
specs; sigrok decoders and open DBC files were only used as references and are not copied.

## License

MIT, see `LICENSE`.
