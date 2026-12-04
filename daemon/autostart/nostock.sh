#!/bin/sh
# TO1112 stock gate: runs wherever the stock app (phoenix via /dso/app/app) used to be the fallback:
#   boot.sh   `/dso/etc/ours/native.sh || /dso/etc/ours/nostock.sh`
#   native.sh stock() after a benign failure
# The stock app starts ONLY when /dso/etc/ours/allow-stock exists. Otherwise: a failed native boot is
# retried with a reboot (up to RETRY boots in a row, counter `sretry`, cleared by native.sh once a boot is
# stable); after that, or when an off switch (disable / no-native / ours=off) is set, the scope stays idle:
# no app, dark screen, the serial console (J7, getty) still works.
# Escape hatch from the console: touch /dso/etc/ours/allow-stock (stock next boot), or
#   rm /dso/etc/ours/sretry /dso/etc/ours/nfails (retry ours).
PATH=/bin:/sbin:/usr/bin:/usr/sbin:$PATH
D=${OURS_D:-/dso/etc/ours}
T=${OURS_T:-/tmp}
RETRY=3
LOG=$D/boot.log
log() { read lu _ < /proc/uptime; echo "$lu nostock: $*" >> $LOG; }
# boot.sh runs again on shutdown (rcK): once per boot only
[ -e $T/ours.gate1 ] && exit 0
: > $T/ours.gate1
if [ -e $D/allow-stock ]; then
  log "allow-stock: starting the stock app"
  [ -n "$OURS_DRY" ] && { echo STOCK; exit 0; }
  grep -q ' /cache ' /proc/mounts || { ubiattach -p /dev/mtd1 >/dev/null 2>&1; mount -t ubifs ubi1:cache /cache/; }
  cd /dso/app && exec ./app
fi
off=
for f in $D/disable $D/no-native; do [ -e $f ] && off=$f; done
grep -q 'ours=off' /proc/cmdline && off=cmdline
if [ -n "$off" ]; then
  log "off switch $off, stock blocked: idle"
  [ -n "$OURS_DRY" ] && echo IDLE
  exit 0
fi
S=0
if [ -e $D/sretry ]; then
  read S < $D/sretry
  case $S in ''|*[!0-9]*|?????*) S=$RETRY;; esac   # garbage: fail closed (no reboot loop)
fi
if [ "$S" -ge $RETRY ]; then
  log "native failed $S boots in a row, stock blocked: idle (rm $D/sretry $D/nfails to retry)"
  [ -n "$OURS_DRY" ] && echo IDLE
  exit 0
fi
# count first (atomic, synced): a lost write must not turn into an endless loop
echo $((S + 1)) > $D/sretry.tmp && mv -f $D/sretry.tmp $D/sretry && sync || { log "cannot persist sretry: idle"; exit 0; }
rm -f $D/nfails && sync
log "native failed, stock blocked: reboot to retry ours ($((S + 1))/$RETRY)"
[ -n "$OURS_DRY" ] && { echo REBOOT; exit 0; }
reboot -f
sleep 30
exit 0
