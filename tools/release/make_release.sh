#!/bin/sh
# make_release.sh [--out DIR] [--name NAME] [--no-tar] [--dry-run]
# Builds a self-contained install kit (dir + .tar.gz) from this repo checkout. Does NOT build anything:
# it packs what is already there (rust/scoped/dist/scoped, rust/tmcd/dist/tmcd-armv5, esp32/combo/build/*).
# Missing optional parts (daemon, ESP image) are skipped with a warning; a missing scoped/web is fatal.
set -e
REPO=$(cd "$(dirname "$0")/../.." && pwd)
OUT=$REPO/release-out; NAME=; TAR=1; DRY=0
while [ $# -gt 0 ]; do
  case $1 in
    --out) OUT=$2; shift;;
    --name) NAME=$2; shift;;
    --no-tar) TAR=0;;
    --dry-run) DRY=1;;
    -h|--help) sed -n 2,5p "$0"; exit 0;;
    *) echo "unknown option $1" >&2; exit 2;;
  esac; shift
done
cd "$REPO"
REV=$(git rev-parse --short HEAD 2>/dev/null || echo nogit)
[ -n "$NAME" ] || NAME=to1112-$(date +%Y%m%d)-$REV
D=$OUT/$NAME
warn() { echo "WARN: $*" >&2; }
need() { [ -e "$1" ] || { echo "FATAL: $1 missing" >&2; exit 1; }; }

SCOPED=rust/scoped/dist/scoped
TMCD=rust/tmcd/dist/tmcd-armv5
ESP=esp32/combo/build
need $SCOPED; need web/index.html; need server/calib.json; need pi/root_cali.dat
need pi/99-to1112.rules; need tools/release/install.sh; need tools/release/uninstall.sh
need tools/release/to1112-scoped.service; need docs/INSTALL.md
file -b $SCOPED 2>/dev/null | grep -q 'x86-64' || warn "$SCOPED is not an x86-64 ELF"
HAVE_TMCD=1; if [ -s $TMCD ]; then
  grep -q -- --load-fpga $TMCD || warn "$TMCD has no --load-fpga (old build: native boot would fall to stock)"
else HAVE_TMCD=0; warn "no $TMCD: daemon not packed (build: ssh PC; cd rust/tmcd; ./build.sh)"; fi
HAVE_ESP=1; for f in combo.ino.bin combo.ino.bootloader.bin combo.ino.partitions.bin boot_app0.bin; do
  [ -s $ESP/$f ] || HAVE_ESP=0; done
[ $HAVE_ESP = 1 ] || warn "ESP image incomplete in $ESP: firmware not packed"

echo "release $NAME  (rev $REV, tmcd=$HAVE_TMCD, esp=$HAVE_ESP)"
if [ $DRY = 1 ]; then echo "dry-run: would write $D and $D.tar.gz"; exit 0; fi

rm -rf "$D"; mkdir -p $D/bin $D/data $D/systemd $D/udev $D/tools $D/docs
cp $SCOPED $D/bin/scoped
# web without tests
mkdir -p $D/web && (cd web && tar cf - --exclude='*.test.js' --exclude=node_modules .) | (cd $D/web && tar xf -)
cp server/calib.json $D/data/calib.json
cp pi/root_cali.dat $D/data/root_cali.dat
cp tools/release/to1112-scoped.service $D/systemd/
cp pi/99-to1112.rules $D/udev/
cp tools/release/install.sh tools/release/uninstall.sh $D/
cp tools/push_bin.py tools/swap_rs.py tools/swap_daemon.py $D/tools/
cp docs/INSTALL.md docs/FACTS.md docs/API.md $D/docs/
if [ $HAVE_TMCD = 1 ]; then
  mkdir -p $D/daemon/autostart
  cp $TMCD $D/daemon/tmcd-armv5
  cp daemon/autostart/*.sh $D/daemon/autostart/
  cp daemon/tmcd3.lua $D/daemon/autostart/d3.lua   # install.sh on the scope wants these names
  cp daemon/ui.lua daemon/uiphys.lua $D/daemon/autostart/
fi
if [ $HAVE_ESP = 1 ]; then
  mkdir -p $D/esp32
  cp $ESP/combo.ino.bin $ESP/combo.ino.bootloader.bin $ESP/combo.ino.partitions.bin $ESP/boot_app0.bin $D/esp32/
  [ -s $ESP/combo.ino.merged.bin ] && cp $ESP/combo.ino.merged.bin $D/esp32/
fi
echo "$NAME" > $D/VERSION; echo "git $REV" >> $D/VERSION
chmod +x $D/install.sh $D/uninstall.sh $D/bin/scoped
(cd $D && find . -type f ! -name MANIFEST | sort | xargs md5sum > MANIFEST)
echo "files: $(wc -l < $D/MANIFEST)"
if [ $TAR = 1 ]; then
  tar -C $OUT -czf $D.tar.gz $NAME
  echo "$D.tar.gz  $(du -h $D.tar.gz | cut -f1)"
fi
echo "OK $D"
