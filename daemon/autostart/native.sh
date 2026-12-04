#!/bin/sh
# TO1112 native boot: no phoenix, no dsod. /dso/etc/boot.sh runs it in place of /dso/app/app:
#   /dso/etc/ours/native.sh || /dso/app/app
# Exit 0 = we own this boot (the work goes on in the background), anything else = nostock.sh decides
# (since 28.10 the stock app runs only with /dso/etc/ours/allow-stock; otherwise retry ours, then idle).
# Does what phoenix's dso_dev_init_later does (same order, from strace of a stock boot), then
# `tmcd --cold` writes the MCU rails and replays phoenix's FPGA register init.
# A benign failure early on (driver node missing, board id unreadable) hands over to nostock.sh in
# place. A failure after the hardware was touched (signal/oops in --load-fpga, daemon not up) does
# NOT start phoenix on top of it: nfails=2 and `reboot -f` -> next boot skips native and nostock.sh
# clears nfails and reboots to retry (3 times, counter sretry), then idles. The counter is on disk (atomic, fail-closed) before every dangerous stage.
#
# Off switches (any one -> no native; nostock.sh then idles unless allow-stock): /dso/etc/ours/disable, /dso/etc/ours/no-native,
#   kernel arg ours=off; re-arm after failures: rm /dso/etc/ours/nfails
# Auto-revert to tmcd-armv5.prev after 2 failed boots in a row: see revert() (trace: $D/reverted, /cache/ours.reverted).
#   (/data/ours.disable and /cache/ours.disable are still checked but do NOT work here: neither
#   FS is mounted yet at this point, only ours-boot.sh may see them. Use /dso/etc/ours/.)
PATH=/bin:/sbin:/usr/bin:/usr/sbin:$PATH
D=/dso/etc/ours
LOG=$D/boot.log
STABLE=20         # s the daemon must live after READY before the boot counts as good
log() { read lu _ < /proc/uptime; echo "$lu native: $*" >> $LOG; }
# atomic + synced: a power cut leaves the old or the new value, never an empty file ($2 = lazy sync)
setv() {  # setv FILE VALUE [lazy]
  echo "$2" > $D/$1.tmp && mv -f $D/$1.tmp $D/$1 || { log "cannot persist $1=$2"; return 1; }
  if [ -n "$3" ]; then sync & else sync; fi
}
setn() { setv nfails "$@"; }
[ -f $LOG ] && [ "$(wc -c < $LOG)" -gt 65536 ] && mv -f $LOG $LOG.1
# revert REASON: tmcd-armv5.prev -> tmcd-armv5 (.new, sync, md5, mv); the failed one is kept as .bad.
# Returns 0 only when the swap happened. Leaves a trace in boot.log, $D/reverted (flash, rare) and,
# once /cache is mounted, /cache/ours.reverted.
revert() {
  [ -e $D/reverted ] && { log "revert wanted ($1) but already done once: $(head -n 1 $D/reverted)"; return 1; }
  [ -s $D/tmcd-armv5.prev ] || { log "revert wanted ($1): no usable tmcd-armv5.prev"; return 1; }
  grep -q -- --load-fpga $D/tmcd-armv5.prev || { log "revert wanted ($1): .prev has no --load-fpga"; return 1; }
  cmp -s $D/tmcd-armv5 $D/tmcd-armv5.prev && { log "revert wanted ($1): .prev is identical"; return 1; }
  rm -f $D/tmcd-armv5.new
  cp $D/tmcd-armv5.prev $D/tmcd-armv5.new && chmod +x $D/tmcd-armv5.new && sync || { rm -f $D/tmcd-armv5.new; log "revert ($1): cannot write .new"; return 1; }
  a=$(md5sum < $D/tmcd-armv5.prev); b=$(md5sum < $D/tmcd-armv5.new)
  { [ -n "$a" ] && [ "$a" = "$b" ]; } || { rm -f $D/tmcd-armv5.new; log "revert ($1): md5 mismatch of .new"; return 1; }
  cp -f $D/tmcd-armv5 $D/tmcd-armv5.bad 2>/dev/null
  mv -f $D/tmcd-armv5.new $D/tmcd-armv5 || { log "revert ($1): mv failed"; return 1; }
  sync
  read lu _ < /proc/uptime
  echo "reverted to tmcd-armv5.prev (md5 ${a%% *}) at uptime $lu, date $(date 2>/dev/null); reason: $1; failed binary kept as tmcd-armv5.bad" > $D/reverted
  log "REVERTED to tmcd-armv5.prev: $1"
  setv sretry 0; setn 0
  return 0
}
# rcK runs boot.sh again on shutdown (at any uptime): then do nothing, and do not let the stock
# app start either. /tmp is a fresh tmpfs every boot, so the marker means "already ran this boot".
# That re-run is also the "clean shutdown" signal: the boot was good, clear the counter (so two
# quick power cycles inside STABLE do not disable native).
if [ -e /tmp/ours.boot1 ]; then
  [ -e /tmp/ours.native ] || exit 1
  c=x; [ -e $D/nfails ] && read c < $D/nfails
  [ "$c" = 0 ] || { setn 0 && log "clean shutdown, nfails reset"; }
  exit 0
fi
: > /tmp/ours.boot1
for f in /data/ours.disable /cache/ours.disable $D/disable $D/no-native; do
  [ -e $f ] && { log "off: $f"; exit 1; }
done
grep -q 'ours=off' /proc/cmdline && { log "off: cmdline"; exit 1; }
[ -x $D/tmcd-armv5 ] || { log "no daemon binary"; exit 1; }
if [ -e $D/nfails ]; then
  N=; read N < $D/nfails
  NGARB=
  case $N in ''|*[!0-9]*|?????*) log "nfails garbage: '$N'"; N=2; NGARB=1;; esac   # fail closed (no revert on garbage)
else N=0; fi
S=0
if [ -e $D/sretry ]; then read S < $D/sretry; case $S in ''|*[!0-9]*|?????*) S=0;; esac; fi
# Auto-revert (once): two native boots in a row never became stable (nfails>=2) or nostock.sh already
# had to retry twice (sretry>=2) -> the new daemon is probably the culprit: put tmcd-armv5.prev back.
# Needs no extra counter and no extra flash write on a good boot. Only one revert per deploy: the file
# `reverted` blocks a second one (the deploy tools / install.sh remove it).
if { [ "$N" -ge 2 ] && [ "$NGARB" != 1 ]; } || [ "$S" -ge 2 ]; then
  if revert "nfails=$N sretry=$S"; then N=0; fi
fi
[ "$N" -ge 2 ] && { log "skip: $N failed native boots (rm $D/nfails to re-arm)"; exit 1; }
setn $((N + 1)) || exit 1       # cannot count -> no native (stock), else a hang loop is unbounded
: > /tmp/ours.native       # ours-boot.sh sees it and stays out
PT=; PRE=; PAST=

# HW watchdog (single-open /dev/watchdog, timeout ~16 s) from the shell until the daemon takes
# over: fd 3 + a petter that stops after ~45 s or when the work shell is gone, so a wedged stage
# ends in a reset. Release = stop the petter and close fd 3 WITHOUT 'V' (daemon path): the WDT keeps running and
# the daemon (pets first thing) must open it within ~16 s. stock() closes with 'V' (WDT off).
# The other order (open by the daemon first) is impossible: open is exclusive.
wd_arm() {
  [ -w /dev/watchdog ] || return 0
  exec 3>/dev/watchdog
  ( n=0
    while [ $n -lt 150 ]; do
      wp=; read wp 2>/dev/null < /tmp/ours.workpid
      [ -z "$wp" ] || kill -0 $wp 2>/dev/null || break
      echo k >&3; sleep 0.3 3>&-; n=$((n + 1))
    done ) &
  PT=$!
}
wd_release() {  # $1 = V: magic close, the WDT stops (nobody will pet it after us)
  [ -n "$PT" ] && { kill $PT 2>/dev/null; wait $PT 2>/dev/null; PT=; }
  [ "$1" = V ] && printf V >&3 2>/dev/null
  exec 3>&-
}
# the USB-gadget subshell: done marker (kill -0 on a finished job still succeeds until reaped)
usb_wait() {  # $1 = max polls of 50 ms; 0 = done
  i=0; while [ ! -e /tmp/ours.usbdone ]; do
    [ $i -ge $1 ] && return 1; sleep 0.05; i=$((i + 1))
  done
}

stock() {  # $1 = rc of the failing step (0 = none), rest = why. This boot goes stock after all
  rc=$1; shift
  log "FALLBACK to stock app: $*"
  bad=0
  [ "$rc" -gt 128 ] && bad=1       # killed by a signal: the driver may be wedged
  [ -n "$PAST" ] && bad=1          # FPGA loaded / MCU rails written: phoenix would redo it on top
  [ $bad -eq 0 ] && dmesg 2>/dev/null | grep -Eq 'Oops|BUG:' && bad=1
  if [ $bad -eq 1 ]; then
    log "hardware touched: reboot to a clean stock boot"
    [ -n "$PT" ] && kill $PT 2>/dev/null     # fd 3 stays open: the WDT is the backstop if reboot fails
    [ -n "$UP" ] && kill -9 $UP 2>/dev/null
    setn 2; sync; reboot -f; sleep 30; exit 1
  fi
  rm -f /tmp/ours.native
  [ -n "$PRE" ] && setn $((N + 1))           # undo the pre-write: this failure was benign
  # let the gadget subshell finish (not to race the app's own setup), but never forever
  if [ -n "$UP" ]; then usb_wait 100 || { log "usb setup stuck, killed"; kill -9 $UP 2>/dev/null; }; fi
  # phoenix never opens /dev/watchdog (no such string in it): stop the WDT, or it resets in ~16 s
  wd_release V
  $D/nostock.sh      # stock app only with $D/allow-stock; else reboot to retry ours, then idle
  exit 0
}
ins() { grep -q "^$(echo $1 | tr - _) " /proc/modules || insmod /dso/etc/$1.ko || log "insmod $1 failed"; }
# stable: the daemon $1 survived STABLE s, so this boot was good
stable() { ( sleep $STABLE; kill -0 $1 2>/dev/null && { setv fails 0; setv sretry 0; setn 0 && log "stable, fails reset"; } ) & }

work() {
  echo 1 > /proc/sys/kernel/printk     # no console spam; the dmesg ring keeps everything
  log "start (boot $((N + 1)))"
  # a kernel oops in our init (bad driver call) reboots in 3 s instead of hanging: nfails counts it
  echo 1 > /proc/sys/kernel/panic_on_oops; echo 3 > /proc/sys/kernel/panic
  wd_arm
  echo 80 > /sys/class/backlight/backlight/brightness
  M=/sys/devices/platform/soc/1c13000.usb/musb-hdrc.1.auto/mode
  # the USB gadget (~0.9 s) in parallel with the FPGA load; /cache once the daemon is up
  ( ins usbtmc
    [ -d /sys/kernel/config/usb_gadget/g1 ] || /dso/etc/insmod_usb_driver >/dev/null 2>&1
    echo host > $M
    : > /tmp/ours.usbdone ) 3>&- &
  UP=$!
  ins lradc
  ins tp-adc
  ins spi-fpga-tn652
  # the sysfs bind link appears once probe has returned (the /dev node already inside it)
  B=/sys/bus/spi/drivers/tn652_fpga/spi1.1
  i=0; while [ ! -e /dev/tp_adc ] || [ ! -e /dev/tn652_fpga_cfg ] || [ ! -e $B ]; do
    [ $i -ge 100 ] && stock 0 "driver not ready"; sleep 0.05; i=$((i + 1))
  done
  # board id -> bitstream -> driver (what phoenix does with tp_adc + cfg_fpga), ~0.8 s in the driver.
  # A hang/oops in there must go straight to stock next boot: nfails=2 is on disk before it starts.
  PRE=1; setn 2 || stock 0 "cannot persist nfails"
  R=$($D/tmcd-armv5 --load-fpga 2>&1); RC=$?
  [ $RC -eq 0 ] || stock $RC "fpga load: $R"
  PRE=; PAST=1
  setn $((N + 1)) lazy        # back to the plain count (a lost write only costs a false 'skip')
  log "fpga loaded: $R"
  usb_wait 100 || stock 0 "usb gadget setup stuck"
  wait $UP
  echo peripheral > $M
  grep -q ' /data ' /proc/mounts || /dso/etc/mount_data_mtd.sh >/dev/null 2>&1   # UI settings live there
  log "system ready"

  cp $D/lua/*.lua /tmp/ 2>/dev/null
  printf '/tmp\nlua /tmp/d3.lua \n' > /tmp/swap.lua.cmd    # tools/swap_daemon.py --restore uses it
  cd /tmp
  [ -e $D/ui ] || : > /tmp/tmcd3_noui   # no on-scope UI unless $D/ui exists
  rm -f /tmp/tmcd-rs.vok
  wd_release      # the daemon opens /dev/watchdog itself and pets first thing
  $D/tmcd-armv5 --cold --close-fds --marker /tmp/tmcd-rs.vok > /tmp/tmcd-rs.out 2>&1 &
  RP=$!
  j=0
  while ! grep -q '^TMCD3_READY' /tmp/tmcd-rs.out 2>/dev/null; do
    kill -0 $RP 2>/dev/null && [ $j -lt 300 ] || { kill -9 $RP 2>/dev/null; stock 0 "daemon: $(grep TMCD3 /tmp/tmcd-rs.out | tail -n 3 | tr '\n' '|')"; }
    sleep 0.05; j=$((j + 1))
  done
  # /cache (~1.1 s of NAND + CPU) only now, not to slow down the init above
  ( grep -q ' /cache ' /proc/mounts || { ubiattach -p /dev/mtd1 >/dev/null 2>&1; mount -t ubifs ubi1:cache /cache/ || log "cache mount failed"; }
    [ -s $D/reverted ] && cp $D/reverted /cache/ours.reverted 2>/dev/null ) &
  log "rust daemon up (pid $RP): $(grep TMCD3_COLD /tmp/tmcd-rs.out | tr '\n' '|')"
  [ -e $D/ui ] || ( gunzip -c $D/label.gz > /dev/fb0 && log "label on screen" ) &   # black without a laptop otherwise; scoped draws the same on connect
  stable $RP
  wait $RP
  RC=$?
  log "rust daemon exited rc=$RC"
  [ $RC -eq 0 ] && exit 0      # clean Q: the scope reboots by design
  # crashed after a good init: the FPGA is set up, a plain restart (or Lua) is enough
  $D/tmcd-armv5 --close-fds > /tmp/tmcd-rs.out 2>&1 &
  RP=$!; sleep 3
  kill -0 $RP 2>/dev/null && { log "rust restarted (pid $RP)"; stable $RP; exit 0; }
  lua /tmp/d3.lua > /tmp/d3.out 2>&1 &
  stable $!
  log "lua daemon started"
}
work </dev/null >/dev/null 2>&1 &
echo $! > /tmp/ours.workpid      # the petter watches it (absent for a few us = treated as alive)
exit 0
