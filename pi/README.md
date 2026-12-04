# TO1112 + Raspberry Pi Zero 2W

The Pi sits inside the scope, acts as USB host on the scope's Type-C port and serves the web UI over Wi-Fi.
NOT yet tested on a real Pi (the kit was written and reviewed statically).

Wiring: Pi micro-USB "USB" (OTG, data) -> scope Type-C (data). Power the Pi 5 V from the scope battery through a
boost converter (1.5-3 W, >=1 A). Optional: a USB 2:1 switch so the external Type-C still reaches a PC.

Install (Raspberry Pi OS Bookworm Lite 64-bit, as root, the Pi must be aarch64):
    scp -r pi web pi@PI:~/to1112/
    ssh pi@PI 'cd to1112/pi && HOME_PASS="HomePass" sudo -E ./install.sh "HomeSSID"'
    # (or `sudo ./install.sh HomeSSID HomePass`; the environment variant keeps the password out of the process list)
Options: `WIFI_COUNTRY=KG` (Wi-Fi regulatory domain, default KG; without it wlan0 may stay rfkill-blocked), `WEB=...`, `FORCE_ARCH=1`.
Re-running is safe: the active Wi-Fi profile is never deleted (profiles are rewritten in place as NetworkManager keyfiles), `scoped` is
restarted, web files are swapped in atomically (tests / npm files are not copied). The first Wi-Fi decision runs detached ~10 s later.

Wi-Fi: home network when in range (any already-active Wi-Fi connection, e.g. the Imager "preconfigured" one, is left alone), otherwise
own access point `TO1112`, UI at http://10.42.0.1:8090/ . The AP password is random per device: it is generated at install time, printed
ONCE and kept in `/etc/to1112/ap-psk` (root-only). The switch back from the AP to the home network needs the home SSID in 3 consecutive
scans and no browser/ssh connection or live client on the AP; after a failed attempt it backs off (2 min doubling up to 30 min).
Check `journalctl -u wifi-fallback` if the Pi is unreachable. Scanning from AP mode on brcmfmac is unreliable: if the Pi never returns to
the home network by itself, reboot it near the router.

Security (port 8090): the server has NO authentication - anybody on the home LAN or the AP can reconfigure the scope and overwrite
`/var/lib/to1112/calib.json`. The AP password is the only gate on the AP side; on the home LAN keep it a trusted network. The server
rejects cross-site WebSocket connections by an Origin check (done in rust/scoped, not in this kit), and `raw` is loopback-only (leave
`SCOPED_RAW_LAN` unset). A token or per-interface bind is not implemented. Also disable SSH password auth on the Pi (use keys).

Files: scoped-aarch64 (static musl build of rust/scoped), scoped.service (hardened: NoNewPrivileges, ProtectSystem=strict, StateDirectory;
if the scope is not found after an update comment out `DevicePolicy`/`DeviceAllow`), 99-to1112.rules (USB 101f:101e),
wifi-fallback.{sh,service,timer}. Rebuild the binary on the PC (run from rust/scoped), then copy it over `pi/scoped-aarch64`:
    docker run --rm -v $PWD:/home/rust/src -w /home/rust/src -e CARGO_TARGET_DIR=/home/rust/src/target-a64 \
      ghcr.io/rust-cross/rust-musl-cross:aarch64-musl cargo build --release
    cp target-a64/aarch64-unknown-linux-musl/release/scoped ../../pi/scoped-aarch64   # then strip it
