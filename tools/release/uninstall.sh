#!/bin/sh
# uninstall.sh [--purge]  -- removes the user service and the program files of this install (--purge also data/, the .prev files
# and the install dir itself). Refuses to run outside an installed prefix (e.g. from the unpacked kit): it needs the .to1112-prefix
# marker written by install.sh. The udev rule in /etc/udev/rules.d is left alone (harmless); remove it with sudo by hand if wanted.
P=$(cd "$(dirname "$0")" && pwd)
[ -f "$P/.to1112-prefix" ] || { echo "$P is not an installed prefix (no .to1112-prefix); run ~/.local/share/to1112/uninstall.sh"; exit 1; }
systemctl --user disable --now to1112-scoped.service 2>/dev/null
rm -f "$HOME/.config/systemd/user/to1112-scoped.service"; systemctl --user daemon-reload 2>/dev/null
# only what install.sh created (the prefix may be a shared directory)
rm -rf "$P/bin" "$P/web" "$P/web.new" "$P/web.old" "$P/daemon" "$P/esp32" "$P/tools" "$P/docs" "$P/udev"
if [ "$1" = --purge ]; then
  rm -rf "$P/data"; rm -f "$P/VERSION" "$P/MANIFEST" "$P/uninstall.sh" "$P/.to1112-prefix"
  rmdir "$P" 2>/dev/null; echo "removed $P"
else
  echo "removed program files; kept $P/data (calibration). --purge removes everything."
fi
