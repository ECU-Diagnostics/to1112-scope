#!/bin/sh
# install.sh [--prefix DIR] [--no-start] [--udev]
# User install, no root: ~/.local/share/to1112 + systemd --user unit. --udev installs the USB rule via sudo
# (otherwise the exact command is printed). Re-running updates; the old scoped is kept as bin/scoped.prev.
set -e
SRC=$(cd "$(dirname "$0")" && pwd)
P=$HOME/.local/share/to1112; START=1; UDEV=0
while [ $# -gt 0 ]; do
  case $1 in --prefix) P=$2; shift;; --no-start) START=0;; --udev) UDEV=1;; *) echo "unknown option $1"; exit 2;; esac; shift
done
case $P in /*) ;; *) P=$(pwd)/$P;; esac   # absolute (the unit file needs it)
[ "$(uname -m)" = x86_64 ] || { echo "this kit is x86_64, found $(uname -m)"; exit 1; }
[ "$(id -u)" != 0 ] || { echo "run as a normal user, not root"; exit 1; }
echo "checking MANIFEST..."
(cd "$SRC" && md5sum -c --quiet MANIFEST) || { echo "MANIFEST check failed (damaged archive?)"; exit 1; }
mkdir -p "$P/bin" "$P/data" "$HOME/.config/systemd/user"
# binary: write aside, keep the previous one, then rename (a running server keeps its old inode)
cp "$SRC/bin/scoped" "$P/bin/scoped.new" && chmod +x "$P/bin/scoped.new" || { echo "cannot write scoped.new"; exit 1; }
sync
[ "$(md5sum < "$SRC/bin/scoped")" = "$(md5sum < "$P/bin/scoped.new")" ] || { rm -f "$P/bin/scoped.new"; echo "md5 mismatch of scoped.new"; exit 1; }
[ -f "$P/bin/scoped" ] && cp -f "$P/bin/scoped" "$P/bin/scoped.prev"
mv -f "$P/bin/scoped.new" "$P/bin/scoped"
rm -rf "$P/web.new"; cp -r "$SRC/web" "$P/web.new"; rm -rf "$P/web.old"
[ -d "$P/web" ] && mv "$P/web" "$P/web.old"
mv "$P/web.new" "$P/web"; rm -rf "$P/web.old"
# calib.json is rewritten by scoped after every calibration run: never overwrite an existing one
if [ -f "$P/data/calib.json" ]; then
  cmp -s "$SRC/data/calib.json" "$P/data/calib.json" || echo "kept existing data/calib.json (kit default saved as data/calib.json.dist)"
  cp "$SRC/data/calib.json" "$P/data/calib.json.dist"
else cp "$SRC/data/calib.json" "$P/data/calib.json"; fi
# the factory calibration of the unit: keep an existing (possibly re-read) one
[ -f "$P/data/root_cali.dat" ] || cp "$SRC/data/root_cali.dat" "$P/data/root_cali.dat"
for d in daemon esp32 tools docs; do
  [ -d "$SRC/$d" ] && { rm -rf "$P/$d.new"; cp -r "$SRC/$d" "$P/$d.new"; rm -rf "$P/$d"; mv "$P/$d.new" "$P/$d"; }
done
cp "$SRC/VERSION" "$SRC/MANIFEST" "$SRC/uninstall.sh" "$P/"
# unit: paths are quoted (spaces ok); escape sed specials and % (systemd specifier)
PE=$(printf %s "$P" | sed 's/[\\&#]/\\&/g; s/%/%%/g')
sed "s#%h/.local/share/to1112#$PE#g" "$SRC/systemd/to1112-scoped.service" > "$HOME/.config/systemd/user/to1112-scoped.service"
echo "$P" > "$P/.to1112-prefix"   # marker: uninstall.sh only deletes a directory that has it
rm -rf "$P/udev"; cp -r "$SRC/udev" "$P/udev"
# USB access (101f:101e scope, 1a86 CH343 console of the ESP)
R=/etc/udev/rules.d/99-to1112.rules
if cmp -s "$SRC/udev/99-to1112.rules" $R 2>/dev/null; then echo "udev rule already installed"
elif [ $UDEV = 1 ]; then
  sudo install -m 644 "$SRC/udev/99-to1112.rules" $R && sudo udevadm control --reload && sudo udevadm trigger
else
  echo "USB rule NOT installed (needs root). Run:"
  echo "  sudo install -m 644 '$P/udev/99-to1112.rules' $R && sudo udevadm control --reload && sudo udevadm trigger"
fi
systemctl --user daemon-reload
if [ $START = 1 ]; then
  systemctl --user enable to1112-scoped.service >/dev/null 2>&1 || true
  systemctl --user restart to1112-scoped.service
  sleep 2; systemctl --user --no-pager -n 3 status to1112-scoped.service | head -6 || true
fi
echo "installed to $P  ($(head -1 "$SRC/VERSION"))"
echo "UI: http://localhost:8090/   (autostart without login: loginctl enable-linger $USER)"
