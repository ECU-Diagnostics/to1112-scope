# daemon/ - running the Rust daemon on the scope

The on-scope daemon is written in Rust (`rust/tmcd`). This directory holds the boot hooks that start it on the scope.

## Rust daemon (rust/tmcd)
- Build (ARMv5 musl toolchain): `rust/tmcd/build.sh` -> `rust/tmcd/dist/tmcd-armv5` (static ARMv5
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
- Autostart (`daemon/autostart/`, run ON the scope; `install.sh [srcdir]` needs `tmcd-armv5 ours-boot.sh native.sh nostock.sh
  uninstall.sh` in srcdir, default `/tmp`):
  - `/dso/etc/boot.sh` runs `native.sh || /dso/app/app` (native boot, no phoenix, ~9.75 s to a working scope) and starts
    `ours-boot.sh &` (old path: after phoenix, kills phoenix/dsod at ~41 s, then starts the Rust daemon).
  - A failed native boot is a plain stock boot for that boot (the hook sees `/tmp/ours.native` and stays out). After 2 failed
    native boots (`nfails`) native is skipped and `ours-boot.sh` takes over (own counter `fails`); after 2 failures there too the boot is fully stock.
  - Flag files in `/dso/etc/ours/`: `disable` (everything off), `no-native` (native.sh only; ours-boot.sh still runs),
    `nfails` / `fails` (failure counters, `rm` to re-arm), `boot.log` (both scripts log here, rotated at 64 KB).
    Also the kernel argument `ours=off`. `/data/ours.disable` and `/cache/ours.disable` work ONLY for ours-boot.sh (those file systems are not mounted when native.sh runs).
  - The off switches take effect on the NEXT boot. If no daemon is alive, creating the file needs the console (ESP bridge, J7) or U-Boot `ours=off`.
  - `uninstall.sh` restores `boot.sh.stock` but leaves `/dso/etc/ours/*` (counters, logs, binaries); remove with `rm -r /dso/etc/ours`.
- Safe update of the running daemon: NEVER `cp` straight onto `/dso/etc/ours/tmcd-armv5` (ETXTBSY while it runs, and a power cut mid-copy leaves a
  corrupt binary). Upload with `tools/push_bin.py` to `/tmp`, then either run `autostart/install.sh` (it does `.new` + `mv -f` + sync) or by hand:
  `cp /tmp/tmcd-armv5 /dso/etc/ours/tmcd-armv5.new && chmod +x ... && mv -f /dso/etc/ours/tmcd-armv5.new /dso/etc/ours/tmcd-armv5 && sync`, then reboot.
