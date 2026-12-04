# daemon/ - on-scope USB-TMC daemon

**Current production daemon: the Rust one (`rust/tmcd`, `dist/tmcd-armv5`).** The Lua files below (`tmcd3.lua`,
`tmcd2.lua`) are the fallback / reference implementation; the sections after the Rust one describe tmcd3.lua.

## Rust daemon (rust/tmcd)
- Build ON THE PC (toolchain in `~/.rustup-arm`): `rust/tmcd/build.sh` -> `rust/tmcd/dist/tmcd-armv5` (static ARMv5
  soft-float). The committed `dist/` binary must be rebuilt and committed together with any change of
  `autostart/native.sh` (an old binary without `--load-fpga`/`--cold` makes every native boot fall back to stock).
- Tests: `cd rust/tmcd && cargo test --features mock` (the integration tests need the `mock` feature; plain `cargo test` skips them).
- Flags: `--cold` (power the MCU rails and replay phoenix's FPGA register init: boot without phoenix),
  `--cold-slow` (same, slower/safer timing), `--board-id` (print the board id, exit), `--load-fpga` (pick and load the
  bitstream through the driver, exit; used by native.sh), `--no-ui`, `--close-fds` (close inherited fds, used when started from a
  shell/supervisor), `--trace` (verbose command trace), `--marker PATH` (write PATH on the first `V` reply, the supervisors use it as
  "host reached us"). An unknown flag exits with code 2.
- Commands (ASCII over USB-TMC, one reply each, full list in `docs/API.md`): `F? G GS GX W S A R B N C T V I D X Z Y K P M E Q`.
  `N` max is **5000** (NMAX); larger values are rejected with `ERR`.
- Autostart (`daemon/autostart/`, run ON the scope; `install.sh [srcdir]` needs `tmcd-armv5 ours-boot.sh native.sh uninstall.sh
  d3.lua ui.lua uiphys.lua` in srcdir, default `/tmp`):
  - `/dso/etc/boot.sh` runs `native.sh || /dso/app/app` (native boot, no phoenix, ~9.75 s to a working scope) and starts
    `ours-boot.sh &` (old path: after phoenix, kills phoenix/dsod at ~41 s, Rust first, Lua second).
  - A failed native boot is a plain stock boot for that boot (the hook sees `/tmp/ours.native` and stays out). After 2 failed
    native boots (`nfails`) native is skipped and `ours-boot.sh` takes over (own counter `fails`); after 2 failures there too the boot is fully stock.
  - Flag files in `/dso/etc/ours/`: `disable` (everything off), `no-native` (native.sh only; ours-boot.sh still runs),
    `no-rust` (ours-boot.sh starts Lua), `nfails` / `fails` (failure counters, `rm` to re-arm), `boot.log` (both scripts log here, rotated at 64 KB).
    Also the kernel argument `ours=off`. `/data/ours.disable` and `/cache/ours.disable` work ONLY for ours-boot.sh (those file systems are not mounted when native.sh runs).
  - The off switches take effect on the NEXT boot. If no daemon is alive, creating the file needs the console (ESP bridge, J7) or U-Boot `ours=off`.
  - `uninstall.sh` restores `boot.sh.stock` but leaves `/dso/etc/ours/*` (counters, logs, binaries); remove with `rm -r /dso/etc/ours`.
- Safe update of the running daemon: NEVER `cp` straight onto `/dso/etc/ours/tmcd-armv5` (ETXTBSY while it runs, and a power cut mid-copy leaves a
  corrupt binary). Upload with `tools/push_bin.py` to `/tmp`, then either run `autostart/install.sh` (it does `.new` + `mv -f` + sync) or by hand:
  `cp /tmp/tmcd-armv5 /dso/etc/ours/tmcd-armv5.new && chmod +x ... && mv -f /dso/etc/ours/tmcd-armv5.new /dso/etc/ours/tmcd-armv5 && sync`, then reboot.
- Live swap without reboot (`tools/swap_daemon.py`) works only from the Lua daemon; on a native boot there is no Lua daemon (Rust -> Rust swap is not supported).
  `--restore` finds the Rust daemon by its file name, so the autostart path `/dso/etc/ours/tmcd-armv5` is found too.

| file | what |
|---|---|
| `tmcd3.lua` | production daemon (contract: `docs/API.md` section 1). Pure ASCII. |
| `tmcd2.lua` | previous version, proven on hardware (70-84 fps). |
| `upload.sh` | generates `pl_tmcd3.txt` (console payload: heredoc to `/tmp/d3.lua` + start). Does NOT send it. Strips comments/indent (`STRIP=0` for verbatim). |
| `mock_test.lua` | host-side logic test under LuaJIT (`luajit mock_test.lua [file]`): real ffi/bit, fake libc (spidev FPGA model, usb_tmc, watchdog, virtual clock). Also tests the `fpga_init` hook. |

## Design notes (tmcd3)
- One acquisition is always armed. `F?`: poll reg 0x0D; if done -> read 0x0E + 2 bulk reads,
  re-arm (0x7E=0x07F8) **before** the USB write, reply. 5 SPI transfers per ready 4000-pt frame.
- Not done -> wait up to `T` ms (default 100) from the request, petting the watchdog every 0.2 s.
  On timeout: reply flags=6 (bit1 timeout + bit2 "incomplete", extension) with a snapshot of the
  ring at reg 0x0E (`TIMEOUT_MODE="snapshot"`) or the previous frame (`"replay"`), and do NOT
  re-arm (so slow timebases still complete). `T 0` = never wait.
- Auto trigger: phoenix uses the FPGA's hardware auto mode (reg 0x2C bit0=1 via
  `dso_acq_set_trig_mode(0)`; normal/single clear it) and only polls 0x0D. The daemon never forces;
  the server picks the mode with `W 2c ...` (read-modify-write it via `R 2c`).
  Done-without-trigger -> flags=2.
- Bulk reads go straight into the reply buffer (junk 16 bytes overlap the previous area, pieces
  are read last-to-first). N > 4080 is read in chunks of <= 4080 samples at advancing addresses,
  also split at the ring wrap 0x14000. CH2 = piece address + 1 (as tmcd2). N max 5000 (16000 hung the USB gadget and rebooted the scope; the Rust daemon caps at NMAX 5000 too).
- `B`: all items parsed first (all-or-nothing), applied, then re-arm. Items: W/S/A.
- Every command runs in `pcall`; any Lua error -> `ERR lua: ...` (only if no reply was sent yet).

## Host-side test plan
1. Offline (done): `luajit -bl tmcd3.lua >/dev/null`; `LC_ALL=C grep -P '[^\x00-\x7F]' tmcd3.lua` empty;
   `luajit -bl tmcd3.lua | grep GSET` empty (no globals written); `luajit mock_test.lua` -> ALL PASS
   (also run on the payload content to check the stripped upload).
2. On hardware, after `./upload.sh` and sending `pl_tmcd3.txt`, console shows `TMCD3_READY`.
3. `R 0d`, `R 2c` -> 4 hex digits. `X`, `W`, `W zz 1`, `N 0` -> `ERR ...`, daemon still answers.
4. `F?` x 1000 in a tight loop (tmcbench.py-like): check header magic/npts/nch, seq +1 per reply,
   flags bit0 set with GEN 1 kHz on probe; compare fps vs tmcd2 (expect >= 70-84 fps).
5. Pipelining: host sleeps 20 ms between `F?` -> reply time should drop to ~USB time only.
6. Timeout: trigger level outside signal + normal mode (0x2C bit0=0): `F?` returns in ~100 ms
   with flags=6; `T 500` -> ~500 ms; `T 0` -> immediate. Auto mode (bit0=1): flags=2 frames.
7. Slow timebase (e.g. 1 s acquisition): `T 3000` `F?` completes; during the wait the board must not
   reboot (watchdog). Also with `T 100`: snapshots then one completed frame.
8. `N 4000` / `N 5000` (NEVER above 5000): frame length 16+2N, waveform continuous across chunk and wrap boundaries.
9. `B W .. ;S ..;A ..` applies and next frame reflects it; `B W 1 2;S zz` -> ERR, nothing applied.
10. `Q` -> `BYE`, console shows `TMCD3_EXIT` (then nobody pets the watchdog: restart or reboot soon).
    (Console use while the daemon runs is discouraged, see docs/FACTS.md; prefer the `X` command over USB-TMC.)

## Additions 
- `V` -> `TMCD3 1`; `F?` is matched exactly (`FOO` -> ERR); `R` reg must be <= 0x3F (read opcode is reg<<2 in one byte);
  requests of >= 4096 bytes -> `ERR too long`; `B` needs a space after `B`, rejects empty / >256 items.
- SPI ioctl failure raises -> exactly one `ERR lua: spi ioctl failed` reply.
- Hook: `/tmp/fpga_init.lua` (package.path has /tmp) returning `function(api)` or `{init=function(api)}`; api = rreg, wreg, w595, wadc, raw8, pet, now, usleep.
  Runs once before the first arm, prints `TMCD3_INIT_OK` / `TMCD3_INIT_ERR ...`, never aborts the daemon. Upload it BEFORE d3.lua if needed.
- Hardware bench: `python3 tools/bench.py` (see tools/bench.py, `--dry-run` for no hardware).
