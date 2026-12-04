#!/bin/sh
# Install the TO1112 server on a Raspberry Pi (Zero 2W, Raspberry Pi OS Bookworm 64-bit).
# Copy this folder plus ../web to the Pi, then (as root):
#   sudo ./install.sh [HOME_SSID [HOME_PASS]]        # or HOME_PASS=... sudo -E ./install.sh HOME_SSID
# Environment: WIFI_COUNTRY (default KG), WEB (default ../web), FORCE_ARCH=1 (skip the aarch64 check).
# The Pi joins the home network when it is in range, otherwise it opens its own access point
# "TO1112"; the AP password is random per device (printed once, kept in /etc/to1112/ap-psk, root-only).
# The scope UI is then at http://10.42.0.1:8090/
# Nothing here deletes or restarts the active Wi-Fi connection: profiles are written as NetworkManager
# keyfiles (so passwords never appear on a command line) and the switch is done later by the timer.
set -e
cd "$(dirname "$0")"
WEB=${WEB:-../web}
WIFI_COUNTRY=${WIFI_COUNTRY:-KG}
HOME_SSID=${1:-}
HOME_PASS=${2:-${HOME_PASS:-}}

[ "$(id -u)" = 0 ] || { echo "run as root: sudo $0 ..."; exit 1; }
[ "${FORCE_ARCH:-}" = 1 ] || [ "$(uname -m)" = aarch64 ] || {
    echo "this kit is for aarch64 (64-bit Pi OS), found $(uname -m); FORCE_ARCH=1 to override"; exit 1; }
[ -f root_cali.dat ] || { echo "root_cali.dat missing (dump it from your own scope, see README)"; exit 1; }
[ -d "$WEB" ] || { echo "web dir '$WEB' missing (set WEB=...)"; exit 1; }
[ -n "$HOME_SSID" ] && [ -z "$HOME_PASS" ] && echo "note: no Wi-Fi password given, '$HOME_SSID' is configured as an OPEN network"

id scoped >/dev/null 2>&1 || useradd -r -s /usr/sbin/nologin -G plugdev scoped
install -d /opt/to1112
install -m 755 scoped-aarch64 /opt/to1112/scoped.new && mv -f /opt/to1112/scoped.new /opt/to1112/scoped
install -m 644 root_cali.dat /opt/to1112/
# web: build the new tree aside (no tests / npm files), then swap, so the running server never sees a half tree
rm -rf /opt/to1112/web.new && cp -r "$WEB" /opt/to1112/web.new
find /opt/to1112/web.new \( -name '*.test.js' -o -name package.json -o -name package-lock.json -o -name node_modules \) \
    -prune -exec rm -rf {} +
rm -rf /opt/to1112/web.old
[ -d /opt/to1112/web ] && mv /opt/to1112/web /opt/to1112/web.old
mv /opt/to1112/web.new /opt/to1112/web && rm -rf /opt/to1112/web.old
install -m 644 99-to1112.rules /etc/udev/rules.d/
udevadm control --reload && udevadm trigger
install -m 644 scoped.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable scoped
systemctl restart scoped      # enable --now would leave an old running binary in place

if command -v nmcli >/dev/null; then
    # regulatory domain + rfkill: without them wlan0 can stay blocked and the AP never comes up
    command -v rfkill >/dev/null && rfkill unblock wifi || true
    if command -v raspi-config >/dev/null; then raspi-config nonint do_wifi_country "$WIFI_COUNTRY" || true
    else command -v iw >/dev/null && iw reg set "$WIFI_COUNTRY" || true; fi
    nmcli radio wifi on || true

    NMDIR=/etc/NetworkManager/system-connections
    # write a keyfile profile; reuse the uuid of an existing file so an active profile is modified, never deleted
    write_profile() {   # name, then keyfile body on stdin
        f=$NMDIR/$1.nmconnection
        uuid=$(sed -n 's/^uuid=//p' "$f" 2>/dev/null | head -1)
        [ -n "$uuid" ] || uuid=$(cat /proc/sys/kernel/random/uuid)
        ( umask 077; { printf '[connection]\nid=%s\nuuid=%s\ntype=wifi\ninterface-name=wlan0\n' "$1" "$uuid"; cat; } > "$f.tmp" )
        chmod 600 "$f.tmp" && mv -f "$f.tmp" "$f"
    }

    if [ -n "$HOME_SSID" ]; then
        {
            echo "autoconnect-priority=10"
            printf '\n[wifi]\nmode=infrastructure\nssid=%s\n' "$HOME_SSID"
            [ -n "$HOME_PASS" ] && printf '\n[wifi-security]\nkey-mgmt=wpa-psk\npsk=%s\n' "$HOME_PASS"
            printf '\n[ipv4]\nmethod=auto\n\n[ipv6]\nmethod=auto\n'
        } | write_profile home
    fi

    install -d -m 700 /etc/to1112
    if [ ! -s /etc/to1112/ap-psk ]; then
        ( umask 077; tr -dc 'abcdefghjkmnpqrstuvwxyz23456789' </dev/urandom | head -c 12 > /etc/to1112/ap-psk )
        NEWPSK=1
    fi
    AP_PSK=$(cat /etc/to1112/ap-psk)
    {
        echo "autoconnect-priority=-10"
        printf '\n[wifi]\nmode=ap\nssid=TO1112\nband=bg\n'
        printf '\n[wifi-security]\nkey-mgmt=wpa-psk\npsk=%s\n' "$AP_PSK"
        printf '\n[ipv4]\nmethod=shared\n\n[ipv6]\nmethod=ignore\n'
    } | write_profile to1112-ap
    nmcli con reload

    install -m 755 wifi-fallback.sh /opt/to1112/
    install -m 644 wifi-fallback.service wifi-fallback.timer /etc/systemd/system/
    systemctl daemon-reload && systemctl enable --now wifi-fallback.timer
    # first Wi-Fi decision runs detached 10 s from now, so a running SSH session is not what does the switch
    systemd-run --quiet --on-active=10 --unit=to1112-wifi-first /opt/to1112/wifi-fallback.sh || true

    if [ -n "${NEWPSK:-}" ]; then
        echo
        echo "=== Access point: SSID TO1112   password: $AP_PSK ==="
        echo "=== (shown once; it is kept in /etc/to1112/ap-psk, readable by root only) ==="
    else
        echo "access point password: unchanged, see /etc/to1112/ap-psk"
    fi
fi
echo "done: http://$(hostname -I | cut -d' ' -f1):8090/"
