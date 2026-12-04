#!/bin/sh
# install.sh [srcdir]  -- run ON THE SCOPE. srcdir (default /tmp) must hold tmcd-armv5, ours-boot.sh,
# native.sh, uninstall.sh, d3.lua, ui.lua, uiphys.lua. Copies them to /dso/etc/ours and adds the hook
# lines to /dso/etc/boot.sh (original kept as boot.sh.stock). Re-running refreshes the files and
# re-arms the failure counters (rm fails nfails sretry reverted); the old daemon is kept as tmcd-armv5.prev,
# which native.sh puts back by itself after 2 failed boots in a row. Undo: uninstall.sh.
# With native.sh present the stock app line becomes `native.sh || /dso/app/app` (boot without phoenix).
# Power-cut safe: every file is written to .new, checked (sh -n for scripts) and mv'd; boot.sh is
# patched in a temp copy first and replaced last, only when the copy validated. Nothing is touched
# if a check fails before the copy stage.
S=${1:-/tmp}; D=/dso/etc/ours; B=/dso/etc/boot.sh
HOOK='[ -x /dso/etc/ours/ours-boot.sh ] && /dso/etc/ours/ours-boot.sh &   # TO1112 ours'
die() { echo "install: $*"; rm -f $B.new $B.stock.new; exit 1; }
for f in tmcd-armv5 ours-boot.sh native.sh nostock.sh uninstall.sh d3.lua ui.lua uiphys.lua; do
  [ -s $S/$f ] || die "missing $S/$f"
done
grep -q -- --load-fpga $S/tmcd-armv5 || die "$S/tmcd-armv5 has no --load-fpga (old binary: native boot would always fall to stock)"
for f in ours-boot.sh native.sh nostock.sh uninstall.sh; do sh -n $S/$f || die "syntax error in $S/$f"; done
[ -f $B ] || die "no $B"
# boot.sh.stock must be the pristine one: ours in it would make uninstall restore our hook
if [ -f $B.stock ]; then
  grep -q 'TO1112 ours' $B.stock && die "$B.stock contains 'TO1112 ours' (not the original): fix it by hand first"
elif grep -q 'TO1112 ours' $B; then
  die "$B already has our hook but there is no $B.stock: cannot tell the original"
fi
cp $B $B.new || die "cannot write $B.new"
grep -q 'TO1112 ours' $B.new || printf '%s\n' "$HOOK" >> $B.new
grep -q 'ours native' $B.new || sed -i 's|^/dso/app/app *$|/dso/etc/ours/native.sh \|\| /dso/etc/ours/nostock.sh   # TO1112 ours native|' $B.new
# older installs: the stock app as the native fallback -> the gate (stock only with allow-stock)
sed -i 's#^/dso/etc/ours/native.sh || /dso/app/app .*#/dso/etc/ours/native.sh || /dso/etc/ours/nostock.sh   \# TO1112 ours native#' $B.new
grep -q 'ours native' $B.new || die "native hook not added: no line that is exactly /dso/app/app in $B (nothing installed)"
grep -q 'ours-boot.sh' $B.new && sh -n $B.new || die "patched boot.sh does not validate (nothing installed)"
# copy stage
mkdir -p $D/lua || die "cannot create $D"
put() {  # put SRC DST [x]: .new, size check, sh -n for scripts, sync, md5 of the copy, mv
  cp $1 $2.new && [ "$(wc -c < $1)" = "$(wc -c < $2.new)" ] || { rm -f $2.new; die "copy of $1 failed (full flash?)"; }
  case $1 in *.sh) sh -n $2.new || { rm -f $2.new; die "syntax error in copy of $1"; };; esac
  [ -n "$3" ] && chmod +x $2.new
  sync
  [ "$(md5sum < $1)" = "$(md5sum < $2.new)" ] || { rm -f $2.new; die "md5 mismatch of the copy of $1"; }
  mv -f $2.new $2 || die "mv $2 failed"
}
# the daemon: the running one becomes .prev first (auto-revert target of native.sh), same .new -> sync -> md5 -> mv
if [ -s $D/tmcd-armv5 ] && ! cmp -s $D/tmcd-armv5 $S/tmcd-armv5; then
  cp -p $D/tmcd-armv5 $D/tmcd-armv5.prev.new && sync && [ "$(md5sum < $D/tmcd-armv5)" = "$(md5sum < $D/tmcd-armv5.prev.new)" ] \
    && mv -f $D/tmcd-armv5.prev.new $D/tmcd-armv5.prev || { rm -f $D/tmcd-armv5.prev.new; die "cannot save tmcd-armv5.prev (nothing replaced)"; }
fi
put $S/tmcd-armv5 $D/tmcd-armv5 x
put $S/ours-boot.sh $D/ours-boot.sh x
put $S/native.sh $D/native.sh x
put $S/nostock.sh $D/nostock.sh x
put $S/uninstall.sh $D/uninstall.sh
for f in d3.lua ui.lua uiphys.lua; do put $S/$f $D/lua/$f; done
if [ ! -f $B.stock ]; then cp $B $B.stock.new && mv -f $B.stock.new $B.stock || die "cannot save $B.stock"; fi
sync
cmp -s $B $B.new && rm -f $B.new || mv -f $B.new $B || die "mv boot.sh failed"
rm -f $D/fails $D/nfails $D/sretry $D/reverted
sync
md5sum $D/tmcd-armv5 $D/ours-boot.sh $D/native.sh $D/nostock.sh $D/lua/*.lua
tail -n 3 $B
echo INSTALL_OK
