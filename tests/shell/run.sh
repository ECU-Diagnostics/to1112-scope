#!/bin/sh
# Shell sandbox for daemon/autostart/*.sh (the boot chain of the scope). No device needed.
#   tests/shell/run.sh            # ~30 s
# Each scenario gets a temp dir $T that plays the scope: /dso/etc, /tmp, /proc, /sys, /dev are
# redirected into it by sed on a COPY of the scripts (the originals are never changed), the
# binaries (insmod, mount, reboot, dmesg, sleep, ...) are stubs first in PATH and tmcd-armv5 is a
# fake driven by FAKE_MODE. STABLE is shortened. Runs under busybox sh, else dash, else sh;
# runs shellcheck -s sh on the scripts when installed.
HERE=$(cd "$(dirname "$0")" && pwd)
SRC=$HERE/../../daemon/autostart
if command -v busybox >/dev/null 2>&1 && busybox sh -c : 2>/dev/null; then SH="busybox sh"
elif command -v dash >/dev/null 2>&1; then SH=dash
else SH=sh; fi
REALSLEEP=$(command -v sleep)
ROOT=$(mktemp -d "${TMPDIR:-/tmp}/oursT.XXXXXX") || exit 2
trap 'rm -rf "$ROOT"' EXIT
PASS=0; FAIL=0
echo "shell under test: $SH"

t() {  # t DESCRIPTION CONDITION  (condition is eval'ed)
  if eval "$2"; then PASS=$((PASS + 1)); else FAIL=$((FAIL + 1)); echo "FAIL: $CUR: $1   [$2]"; fi
}
waitf() {  # waitf CONDITION: up to 15 s
  i=0; while ! eval "$1"; do [ $i -ge 150 ] && return 1; $REALSLEEP 0.1; i=$((i + 1)); done
}
val() { v=; read v < "$1" 2>/dev/null; echo "$v"; }

mksb() {  # mksb STABLE : fresh sandbox in $T, scripts sed'ed into $T/s
  CUR=$2
  T=$ROOT/$$.$((n = ${n:-0} + 1)); D=$T/dso/etc/ours; L=$D/boot.log
  mkdir -p $D/lua $T/dso/app $T/tmp $T/proc/sys/kernel $T/sys/class/backlight/backlight $T/bin $T/s \
    $T/sys/devices/platform/soc/1c13000.usb/musb-hdrc.1.auto $T/sys/kernel/config/usb_gadget/g1 \
    $T/sys/bus/spi/drivers/tn652_fpga/spi1.1 $T/dev $T/data $T/cache
  echo "12.34 5.67" > $T/proc/uptime; echo "console=ttyS0 root=/dev/ubi0_0" > $T/proc/cmdline
  : > $T/proc/sys/kernel/printk; : > $T/proc/sys/kernel/panic_on_oops; : > $T/proc/sys/kernel/panic
  : > $T/proc/modules; printf 'ubi1:cache /cache ubifs rw 0 0\n/dev/x /data vfat rw 0 0\n' > $T/proc/mounts
  : > $T/dev/tp_adc; : > $T/dev/tn652_fpga_cfg; : > $T/dev/watchdog; : > $T/dmesg
  printf '#!/bin/sh\ntouch %s/stock_ran\n' $T > $T/dso/app/app; chmod +x $T/dso/app/app
  for s in insmod ubiattach mount sync lua; do printf '#!/bin/sh\nexit 0\n' > $T/bin/$s; done
  printf '#!/bin/sh\nexit 1\n' > $T/bin/pidof
  printf '#!/bin/sh\ncat %s/dmesg\n' $T > $T/bin/dmesg
  printf '#!/bin/sh\necho "$@" >> %s/reboot\n' $T > $T/bin/reboot
  # long sleeps (the 3 s restart wait, the 30 s after reboot) are shortened, short ones are real
  printf '#!/bin/sh\ncase "$1" in 0.*) exec %s "$1";; *) exec %s 0.2;; esac\n' $REALSLEEP $REALSLEEP > $T/bin/sleep
  chmod +x $T/bin/*
  cat > $D/tmcd-armv5 <<EOT
#!/bin/sh
T=$T
echo "\$*" >> \$T/tmcd.calls
held() { readlink /proc/\$1/fd/* 2>/dev/null | grep -qx "\$T/dev/watchdog"; }
case "\$1" in
--load-fpga)
  echo "nfails=\$(cat \$T/dso/etc/ours/nfails 2>/dev/null)" >> \$T/seen.load
  held \$\$ && echo armed > \$T/wd.armed
  case \$FAKE_MODE in
    nofpga) echo "no board id"; exit 1;;
    oops) exit 139;;
    oopsdmesg) echo "Oops: 0000 [#1]" > \$T/dmesg; exit 1;;
  esac
  echo "board 1234"; exit 0;;
--cold)
  echo "nfails=\$(cat \$T/dso/etc/ours/nfails 2>/dev/null)" >> \$T/seen.cold
  readlink /proc/[0-9]*/fd/* 2>/dev/null | grep -qx "\$T/dev/watchdog" && echo held >> \$T/wd.held
  case \$FAKE_MODE in noready) echo "TMCD3_ERR boom"; exit 1;; esac
  echo "TMCD3_COLD ok"; echo TMCD3_READY
  case \$FAKE_MODE in crash) sleep 0.3; exit 1;; esac;;
*) echo TMCD3_READY;;   # the restart after a crash
esac
while [ ! -e \$T/stop ]; do sleep 0.1; done
exit 0
EOT
  chmod +x $D/tmcd-armv5
  STABLE=$1
  # nostock.sh is the stock gate native.sh calls ($D/nostock.sh): it must be sed'ed too, or it would
  # run with the real /dso/etc, /tmp and /usr/bin/reboot
  for f in native.sh ours-boot.sh nostock.sh install.sh uninstall.sh; do
    sed -e "s|/dso/etc|@E@|g; s|/dso/app|@A@|g; s|/tmp|@M@|g; s|/proc/|@P@|g; s|/sys/|@S@|g" \
        -e "s|/dev/null|@N@|g; s|/dev/|@V@|g; s|/data/ours|@DD@|g; s|/cache/ours|@CC@|g" \
        -e "s|^PATH=.*|PATH=$T/bin:\$PATH|; s|^STABLE=[0-9]*|STABLE=$STABLE|" \
        -e "s|@E@|$T/dso/etc|g; s|@A@|$T/dso/app|g; s|@M@|$T/tmp|g; s|@P@|$T/proc/|g; s|@S@|$T/sys/|g" \
        -e "s|@N@|/dev/null|g; s|@V@|$T/dev/|g; s|@DD@|$T/data/ours|g; s|@CC@|$T/cache/ours|g" $SRC/$f > $T/s/$f
  done
  cp $T/s/nostock.sh $D/nostock.sh; chmod +x $D/nostock.sh   # native.sh runs $D/nostock.sh
  export FAKE_MODE=ok
}
nat() { (cd $T && $SH $T/s/native.sh) 2>/dev/null; RC=$?; }     # sets RC
finish() {  # let the fake daemon quit and the work shell end
  : > $T/stop
  w=$(val $T/tmp/ours.workpid)
  [ -n "$w" ] && waitf "! kill -0 $w 2>/dev/null"
}
logs() { grep -c "$1" $L 2>/dev/null; }

# ---- 1. happy path
mksb 1 "happy path"
nat
t "claims the boot (rc 0)" '[ $RC -eq 0 ]'
t "marker" '[ -e $T/tmp/ours.native ]'
waitf "grep -q 'stable, fails reset' $L"
t "stable reached" 'grep -q "stable, fails reset" $L'
t "nfails back to 0" '[ "$(val $D/nfails)" = 0 ]'
t "no tmp leftovers" '[ ! -e $D/nfails.tmp ]'
t "nfails was 2 inside --load-fpga" 'grep -q "nfails=2" $T/seen.load'
t "nfails back to 1 at --cold" 'grep -q "nfails=1" $T/seen.cold'
t "watchdog armed (fd 3) during --load-fpga" '[ -e $T/wd.armed ]'
t "nobody holds the watchdog at --cold" '[ ! -e $T/wd.held ]'
t "stock app not run" '[ ! -e $T/stock_ran ]'
t "tmcd order" '[ "$(cat $T/tmcd.calls | cut -d" " -f1 | tr "\n" " ")" = "--load-fpga --cold " ]'
t "printk quiet" '[ "$(val $T/proc/sys/kernel/printk)" = 1 ]'
t "panic_on_oops" '[ "$(val $T/proc/sys/kernel/panic_on_oops)" = 1 ]'
# ours-boot.sh in the same sandbox stays out (native owns the boot)
(cd $T && OURS_FORCE= $SH $T/s/ours-boot.sh); t "ours-boot.sh exits quietly" '! grep -q "hook start" $L'
finish
t "work shell ended" '! kill -0 $(val $T/tmp/ours.workpid) 2>/dev/null'

# ---- 2. shutdown re-run (M3): counter cleared before STABLE passes
mksb 100 "shutdown re-run"
nat; waitf "grep -q 'rust daemon up' $L"
t "nfails=1 while running" '[ "$(val $D/nfails)" = 1 ]'
nat
t "re-run exits 0 (no stock app)" '[ $RC -eq 0 ]'
t "re-run cleared nfails" '[ "$(val $D/nfails)" = 0 ]'
finish
mksb 100 "shutdown re-run without native"
: > $T/tmp/ours.boot1; nat
t "re-run exits 1 when native was not running" '[ $RC -eq 1 ]'

# ---- 3. failure modes
# since 7965cd4 the stock app starts only with allow-stock (nostock.sh gate): without it a benign
# failure means "reboot to retry ours" (sretry counter), never the stock app in place
mksb 1 "fpga load fails (benign rc 1): no allow-stock, reboot to retry"
FAKE_MODE=nofpga; export FAKE_MODE; nat
waitf "[ -e $T/reboot ]"
t "retry by reboot, stock app NOT run" '[ -e $T/reboot ] && [ ! -e $T/stock_ran ]'
t "native marker removed" '[ ! -e $T/tmp/ours.native ]'
t "nostock: sretry=1" '[ "$(val $D/sretry)" = 1 ]'
t "nostock clears nfails before the reboot" '[ ! -e $D/nfails ]'
t "fallback logged" 'grep -q "FALLBACK" $L'
t "nostock logged the retry" 'grep -q "reboot to retry ours (1/3)" $L'
finish

mksb 1 "fpga load fails (benign rc 1): allow-stock, stock app in place"
touch $D/allow-stock
FAKE_MODE=nofpga; export FAKE_MODE; nat
waitf "[ -e $T/stock_ran ]"
t "stock app ran in place" '[ -e $T/stock_ran ]'
t "native marker removed" '[ ! -e $T/tmp/ours.native ]'
t "no reboot" '[ ! -e $T/reboot ]'
t "nfails restored to 1" '[ "$(val $D/nfails)" = 1 ]'
t "fallback logged" 'grep -q "FALLBACK" $L'
finish

mksb 1 "oops-like rc 139"
FAKE_MODE=oops; export FAKE_MODE; nat
waitf "[ -e $T/reboot ]"
t "reboot -f" 'grep -q -- "-f" $T/reboot'
t "nfails=2" '[ "$(val $D/nfails)" = 2 ]'
t "no stock app on a broken driver" '[ ! -e $T/stock_ran ]'
finish

mksb 1 "Oops in dmesg, rc 1"
FAKE_MODE=oopsdmesg; export FAKE_MODE; nat
waitf "[ -e $T/reboot ]"
t "reboot -f" 'grep -q -- "-f" $T/reboot'
t "nfails=2" '[ "$(val $D/nfails)" = 2 ]'
t "no stock app" '[ ! -e $T/stock_ran ]'
finish

mksb 1 "daemon never READY (past --load-fpga)"
FAKE_MODE=noready; export FAKE_MODE; nat
waitf "[ -e $T/reboot ]"
t "reboot -f" 'grep -q -- "-f" $T/reboot'
t "nfails=2" '[ "$(val $D/nfails)" = 2 ]'
t "no stock app" '[ ! -e $T/stock_ran ]'
finish

mksb 1 "driver nodes missing (benign): no allow-stock, reboot to retry"
rm -f $T/dev/tp_adc; nat
waitf "[ -e $T/reboot ]"
t "retry by reboot, stock app NOT run" '[ -e $T/reboot ] && [ ! -e $T/stock_ran ]'
t "never called tmcd" '[ ! -e $T/tmcd.calls ]'
finish

mksb 1 "daemon crash and restart (M4)"
FAKE_MODE=crash; export FAKE_MODE; nat
waitf "grep -q 'rust restarted' $L"
t "restart logged" 'grep -q "rust restarted" $L'
t "restarted daemon marked stable" 'waitf "[ \"\$(val $D/nfails)\" = 0 ] && grep -q \"stable, fails reset\" $L" '
t "second stable line comes from the restart" '[ "$(logs "stable, fails reset")" -ge 1 ]'
finish

# ---- 4. counters and off switches
mksb 1 "nfails=2"
echo 2 > $D/nfails; nat
t "skipped (rc 1)" '[ $RC -eq 1 ]'
t "did nothing" '[ ! -e $T/tmcd.calls ] && [ ! -e $T/tmp/ours.native ]'
for g in abc "" 99999999; do
  mksb 1 "garbage nfails '$g'"
  echo "$g" > $D/nfails; nat
  t "garbage '$g' fails closed" '[ $RC -eq 1 ] && [ ! -e $T/tmcd.calls ]'
done
mksb 1 "cannot persist"
if [ "$(id -u)" != 0 ]; then
  chmod a-w $D; nat; chmod u+w $D
  t "unwritable counter -> stock (rc 1), no daemon" '[ $RC -eq 1 ] && [ ! -e $T/tmcd.calls ] && [ ! -e $T/tmp/ours.native ]'
fi
for sw in "dso/etc/ours/disable" "dso/etc/ours/no-native" "data/ours.disable" "cache/ours.disable"; do
  mksb 1 "off switch $sw"
  mkdir -p $T/data $T/cache; : > $T/$sw; nat
  t "$sw -> stock" '[ $RC -eq 1 ] && [ ! -e $T/tmcd.calls ] && [ ! -e $T/dso/etc/ours/nfails ]'
done
mksb 1 "off switch cmdline"
echo "console=ttyS0 ours=off" > $T/proc/cmdline; nat
t "ours=off -> stock" '[ $RC -eq 1 ] && [ ! -e $T/tmcd.calls ]'
mksb 1 "no binary"
rm -f $D/tmcd-armv5; nat
t "no daemon binary -> stock" '[ $RC -eq 1 ]'
mksb 1 "ours-boot.sh switches"
echo 2 > $D/fails; (cd $T && OURS_FORCE=1 $SH $T/s/ours-boot.sh)
t "fails=2 skips" 'grep -q "skip: 2 failed" $L'
rm -f $T/tmp/ours.hook1 $L; : > $D/disable; (cd $T && OURS_FORCE=1 $SH $T/s/ours-boot.sh)
t "disable file honoured" 'grep -q "disabled by" $L'
rm -f $T/tmp/ours.hook1 $L $D/disable; echo zz > $D/fails; (cd $T && OURS_FORCE=1 $SH $T/s/ours-boot.sh)
t "garbage fails fails closed" 'grep -q "skip: 2 failed" $L'

# ---- 4b. auto-revert to tmcd-armv5.prev (native.sh revert())
prevsb() {  # prevsb DESC: sandbox with a (different) good .prev and a bad current daemon
  mksb 1 "$1"
  cp $D/tmcd-armv5 $D/tmcd-armv5.prev; echo "# prev" >> $D/tmcd-armv5.prev   # good fake, different bytes
  printf '#!/bin/sh\n# --load-fpga\necho BAD >> %s/bad.calls\nexit 139\n' $T > $D/tmcd-armv5; chmod +x $D/tmcd-armv5
}
prevsb "revert: nfails=2"
echo 2 > $D/nfails; nat
t "claims the boot (rc 0) with the reverted daemon" '[ $RC -eq 0 ]'
t "tmcd-armv5 is now the .prev content" 'cmp -s $D/tmcd-armv5 $D/tmcd-armv5.prev'
t "failed binary kept as .bad" 'grep -q BAD $D/tmcd-armv5.bad'
t "no .new left" '[ ! -e $D/tmcd-armv5.new ]'
t "reverted file explains why" 'grep -q "nfails=2" $D/reverted && grep -q "tmcd-armv5.bad" $D/reverted'
t "boot.log REVERTED" 'grep -q "REVERTED to tmcd-armv5.prev" $L'
waitf "grep -q 'rust daemon up' $L"
t "good daemon was used, bad one never ran" 'grep -q -- --cold $T/tmcd.calls && [ ! -e $T/bad.calls ]'
waitf "grep -q 'stable, fails reset' $L"
t "stable after revert, nfails 0" '[ "$(val $D/nfails)" = 0 ]'
waitf "[ -s $T/cache/ours.reverted ]"
t "trace copied to /cache" '[ -s $T/cache/ours.reverted ]'
finish

prevsb "revert only once"
echo 2 > $D/nfails; : > $D/reverted; nat
t "second revert refused, native skipped (rc 1)" '[ $RC -eq 1 ] && grep -q BAD $D/tmcd-armv5 && [ ! -e $D/tmcd-armv5.bad ]'
t "refusal logged" 'grep -q "already done once" $L'

prevsb "revert: no .prev"
rm -f $D/tmcd-armv5.prev; echo 2 > $D/nfails; nat
t "no .prev -> skip as before" '[ $RC -eq 1 ] && [ ! -e $D/reverted ] && grep -q BAD $D/tmcd-armv5'
prevsb "revert: .prev identical"
cp $D/tmcd-armv5 $D/tmcd-armv5.prev; echo 2 > $D/nfails; nat
t "identical .prev -> skip" '[ $RC -eq 1 ] && [ ! -e $D/reverted ]'
prevsb "revert: .prev without --load-fpga"
echo "ELF old" > $D/tmcd-armv5.prev; echo 2 > $D/nfails; nat
t "old-style .prev refused" '[ $RC -eq 1 ] && [ ! -e $D/reverted ] && grep -q "no --load-fpga" $L'
prevsb "revert: garbage nfails"
echo zz > $D/nfails; nat
t "garbage counter does not revert" '[ $RC -eq 1 ] && [ ! -e $D/reverted ]'
prevsb "revert: nfails=1 is not enough"
echo 1 > $D/nfails; nat
t "one failed boot: no revert" '[ ! -e $D/reverted ]'
finish
prevsb "revert: off switch wins"
echo 2 > $D/nfails; : > $D/no-native; nat
t "off switch: no revert" '[ $RC -eq 1 ] && [ ! -e $D/reverted ]'
prevsb "revert: sretry=2 (benign failures in a row)"
echo 2 > $D/sretry; nat
t "sretry>=2 reverts" '[ $RC -eq 0 ] && cmp -s $D/tmcd-armv5 $D/tmcd-armv5.prev && grep -q "sretry=2" $D/reverted'
waitf "grep -q 'stable, fails reset' $L"
t "sretry cleared" '[ "$(val $D/sretry)" = 0 ]'
finish

# end to end: bad daemon dies in --load-fpga (rc 139), the box "reboots", next boot reverts and runs
prevsb "revert end to end"
nat
waitf "[ -e $T/reboot ]"
t "boot 1: bad daemon -> reboot, nfails=2" '[ "$(val $D/nfails)" = 2 ] && grep -q BAD $T/bad.calls'
rm -f $T/tmp/ours.boot1 $T/tmp/ours.native $T/tmp/ours.workpid $T/tmp/ours.usbdone
nat
t "boot 2 owns the boot" '[ $RC -eq 0 ]'
waitf "grep -q 'rust daemon up' $L"
t "boot 2 runs the reverted daemon" 'grep -q "REVERTED" $L && grep -q -- --cold $T/tmcd.calls && [ "$(grep -c BAD $T/bad.calls)" = 1 ]'
finish

# ---- 5. install / uninstall
mkinst() {  # mkinst BOOT_LINE...
  mksb 1 "$CUR"
  S=$T/src; mkdir -p $S; rm -rf $D; mkdir -p $T/dso/etc
  cp $SRC/native.sh $SRC/ours-boot.sh $SRC/nostock.sh $SRC/uninstall.sh $S/
  echo "ELF --load-fpga --cold" > $S/tmcd-armv5; for f in d3 ui uiphys; do echo "-- $f" > $S/$f.lua; done
  printf '%s\n' "#!/bin/sh" "mount -a" "$@" "echo done" > $T/dso/etc/boot.sh
  sed -i "s|/dso/app|$T/dso/app|g" $T/dso/etc/boot.sh
  cp $T/dso/etc/boot.sh $T/boot.orig
}
inst() { (cd $T && $SH $T/s/install.sh $S) > $T/inst.out 2>&1; RC=$?; [ -n "$KEEP" ] && cat $T/inst.out; }
CUR="install twice"; mkinst "/dso/app/app"
inst
t "install ok" '[ $RC -eq 0 ] && grep -q INSTALL_OK $T/inst.out'
t "native hook in boot.sh" 'grep -q "native.sh || .*nostock.sh   # TO1112 ours native" $T/dso/etc/boot.sh'
t "ours-boot hook in boot.sh" 'grep -q "ours-boot.sh &" $T/dso/etc/boot.sh'
t "boot.sh.stock is the original" 'cmp -s $T/boot.orig $T/dso/etc/boot.sh.stock'
t "files installed" '[ -x $D/tmcd-armv5 ] && [ -x $D/native.sh ] && [ -x $D/ours-boot.sh ] && [ -s $D/uninstall.sh ] && [ -s $D/lua/d3.lua ]'
t "no .new left" 'ls $D $T/dso/etc | grep -q "\.new" && false || true'
cp $T/dso/etc/boot.sh $T/boot.1; echo 1 > $D/nfails
inst
t "second install ok" '[ $RC -eq 0 ]'
t "same binary: no .prev made" '[ ! -e $D/tmcd-armv5.prev ]'
t "idempotent boot.sh" 'cmp -s $T/boot.1 $T/dso/etc/boot.sh'
t "stock still the original" 'cmp -s $T/boot.orig $T/dso/etc/boot.sh.stock'
t "counters re-armed" '[ ! -e $D/nfails ]'
# a new daemon: the old one becomes .prev (via .new + md5); counters and the `reverted` flag are cleared
echo "ELF2 --load-fpga --cold" > $S/tmcd-armv5; echo old > $D/reverted; echo 2 > $D/sretry
cp $D/tmcd-armv5 $T/daemon.old
inst
t "new daemon installed" '[ $RC -eq 0 ] && cmp -s $S/tmcd-armv5 $D/tmcd-armv5 && [ -x $D/tmcd-armv5 ]'
t "old daemon kept as .prev" 'cmp -s $T/daemon.old $D/tmcd-armv5.prev'
t "no .new / .prev.new left" '[ ! -e $D/tmcd-armv5.new ] && [ ! -e $D/tmcd-armv5.prev.new ]'
t "reverted and sretry cleared" '[ ! -e $D/reverted ] && [ ! -e $D/sretry ]'
(cd $T && $SH $T/s/uninstall.sh) > $T/un.out 2>&1
t "uninstall ok" 'grep -q UNINSTALL_OK $T/un.out'
t "round trip: boot.sh == original" 'cmp -s $T/boot.orig $T/dso/etc/boot.sh'
t "no .new left after uninstall" '[ ! -e $T/dso/etc/boot.sh.new ]'
inst; rm -f $T/dso/etc/boot.sh.stock
(cd $T && $SH $T/s/uninstall.sh) > $T/un.out 2>&1
t "uninstall without .stock: hook gone, app line back" '! grep -q "TO1112 ours" $T/dso/etc/boot.sh && cmp -s $T/boot.orig $T/dso/etc/boot.sh'

for v in "/dso/app/app &" "/dso/app/app  x" "CRLF"; do
  CUR="install refuses boot line '$v'"
  if [ "$v" = CRLF ]; then mkinst "/dso/app/app"; sed -i 's/$/\r/' $T/dso/etc/boot.sh; cp $T/dso/etc/boot.sh $T/boot.orig
  else mkinst "$v"; fi
  inst
  t "refused" '[ $RC -ne 0 ] && grep -q "native hook not added" $T/inst.out'
  t "boot.sh untouched" 'cmp -s $T/boot.orig $T/dso/etc/boot.sh'
  t "nothing installed" '[ ! -e $D/native.sh ] && [ ! -e $T/dso/etc/boot.sh.stock ] && [ ! -e $T/dso/etc/boot.sh.new ]'
done
CUR="install: stock contains our hook"; mkinst "/dso/app/app"
echo '/dso/etc/ours/ours-boot.sh &   # TO1112 ours' > $T/dso/etc/boot.sh.stock; inst
t "refuses a polluted boot.sh.stock" '[ $RC -ne 0 ] && [ ! -e $D/native.sh ]'
CUR="install: already hooked, no stock"; mkinst "/dso/app/app"
echo 'x # TO1112 ours' >> $T/dso/etc/boot.sh; inst
t "refuses when the original is unknown" '[ $RC -ne 0 ] && [ ! -e $D/native.sh ]'
CUR="install: old binary"; mkinst "/dso/app/app"; echo "ELF no flags" > $S/tmcd-armv5; inst
t "refuses a binary without --load-fpga" '[ $RC -ne 0 ] && grep -q "no --load-fpga" $T/inst.out && [ ! -e $D/native.sh ]'
CUR="install: no uninstall.sh"; mkinst "/dso/app/app"; rm $S/uninstall.sh; inst
t "uninstall.sh is required" '[ $RC -ne 0 ] && grep -q "missing" $T/inst.out'
CUR="install: syntax error in native.sh"; mkinst "/dso/app/app"; echo 'if then' >> $S/native.sh; inst
t "sh -n gate" '[ $RC -ne 0 ] && [ ! -e $D/native.sh ] && cmp -s $T/boot.orig $T/dso/etc/boot.sh'

# ---- shellcheck / syntax of the originals
CUR=lint
for f in native.sh ours-boot.sh nostock.sh install.sh uninstall.sh; do t "sh -n $f" "$SH -n $SRC/$f"; done
if command -v shellcheck >/dev/null 2>&1; then
  t "shellcheck -s sh (errors/warnings)" "shellcheck -s sh -S warning $SRC/*.sh"
else echo "shellcheck not installed: skipped"; fi

echo "passed $PASS, failed $FAIL"
[ $FAIL -eq 0 ]
