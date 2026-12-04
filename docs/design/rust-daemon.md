# The Rust on-scope daemon (rust/tmcd)

Status: daemon done and tested on a mock FPGA; NOT yet run on the scope. The on-device touchscreen UI is NOT ported (see "Not done").

## Design
- One static binary `dist/tmcd-armv5` (ARMv5TE soft-float, musl, 467 KB stripped), crate `rust/tmcd`, only dependency `libc`.
- Protocol: every command of the protocol (V R W S A B F? N T G GS GX Z K P I M E D X Q), same reply bytes and error strings (parsers in `src/proto.rs` follow the Lua patterns). SPI sequences in `src/fpga.rs` (window, 4080-sample pieces, ring-wrap split, pieces read last-to-first, stream flags written after the re-arm decision = audit F-1).
- Threads (`src/engine.rs`):
  - SPI reader: polls status, reads the ring, re-arms, puts the frame in a one-frame slot (generation counter invalidates stale frames).
  - USB/command thread: reads requests, sends frames. While frame k goes out over USB, frame k+1 is read over SPI.
  - Watchdog thread: pets /dev/watchdog every 100 ms while both worker heartbeats are fresh (< 2 s). X (shell, polled with heartbeats, 25 s hard cap, 8000-byte reply) and long F? waits therefore keep petting (audit F-2); a true hang (e.g. blocked write) still stops the pets and the scope resets. `Q` stops petting like the Lua daemon.
- CS (PE7/GPIO135): /dev/mem mmap with the same self-test, sysfs fallback, `/tmp/tmcd3_sysfs` forces sysfs, `K` switches.
- SPI batching with `SPI_IOC_MESSAGE(n)` was NOT used: the GPIO chip select must toggle between transfers and cannot be part of one ioctl. The gain comes from SPI/USB overlap only.
- P 0 gives the old serial behaviour (inline poll/read/send), P 1 (default) the overlapped one. State-changing commands invalidate the prefetch as in Lua.
- `fpga_init` hook (/tmp/fpga_init.lua) cannot run in Rust: the daemon logs `TMCD3_INIT_SKIP`. Run the init before the swap (the Lua daemon already did) - for a cold start use the Lua daemon.
- Extra flags: `--no-ui` (accepted, UI absent anyway), `--close-fds`, `--marker PATH` (file written on the first V reply).
- UI hooks for the future port: `Shared::host_active()` and `Shared::ui_try_fpga()` (UI may touch FPGA only when idle > 1 s, not busy, not streaming) implement the F-4/F-6 rules.

## Measured (mock, PC, `cargo test --release --features mock -- --test-threads=1`)
- 4 integration tests (protocol port of mock_test.lua incl. errors/batch/timeout/SPI failure/prefetch/stream/X/D, prefetch rules, stream, benchmark) + 5 parser unit tests pass.
- Benchmark with emulated 3.6 ms SPI + ~1.7 ms USB per 4000-pt frame: serial (P 0) 179 fps, overlapped (P 1) 265 fps (one run in four dipped to 207 on a busy PC). Target 275.
- Real SPI speed is unchanged (40 MHz, 3.6 ms/8 KB); not measurable without hardware.

## Hardware steps (scoped must be running)
1. `python3 tools/push_bin.py rust/tmcd/dist/tmcd-armv5` (xz+base64 over ws raw -> /tmp/tmcd-armv5, md5 verified, chmod +x). `--dry-run` encodes only.
2. `python3 tools/swap_daemon.py` (optional `--no-ui`). Kills Lua, starts Rust, sends V until it answers; falls back to the saved Lua command if Rust gives no V in 10 s or dies. Log: /tmp/swap.log, /tmp/tmcd-rs.out.
3. Check: scoped shows frames; `I` -> `TMCD3 2 ...`; `tools/bench_hw.py`/fps in the web UI (expect ~250+ fps at 4000 pts); read-only checks `R 0c`, `D`, `X echo hi`.
4. Back to Lua: `python3 tools/swap_daemon.py --restore`, or `Q` / power cycle (flash daemon starts again).

## Risks
- Untested on hardware and no qemu was available: the ARM binary was only built, not executed. First run could expose device-path/ioctl mistakes (spidev1.0, ioctl 0x40206b00, usb_tmc open flags).
- Daemon swap: between kill of Lua and the Rust open of /dev/watchdog there is a gap of ~50-200 ms without pets; fallback if the watchdog timeout is shorter: a reboot returns to the Lua daemon.
- The on-device touch UI is gone while Rust runs (Lua ui.lua not ported). Remote use via scoped is unaffected.
- F-10 (CH2 read at address RING on wrap) and F-11 kept as in Lua, unverified.
- 64-bit atomics do not exist on ARMv5; timestamps use a mutex cell (cheap, but touched on every heartbeat).
- Gadget write-size hang (16000 bytes) is avoided as in Lua: NMAX 5000, one write <= 16384.

## Not done
- `ui.rs` / `uiphys.rs` (framebuffer + touch, tabs CH/TRG/MEA/DMM/GEN, audit F-4/F-6/F-15 fixes in the new code): ~1600 Lua lines, not started. Ship with `--no-ui`; keep the Lua daemon where the touchscreen is needed.
