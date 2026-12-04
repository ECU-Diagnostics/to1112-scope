#!/bin/sh
# TO1112 autostart hook. /dso/etc/boot.sh runs it in the background right after the stock
# /dso/app/app has launched phoenix + dsod. Phoenix still loads the FPGA; once it has, we kill
# phoenix/dsod and run our daemon: Rust first, Lua (d3.lua) if Rust does not come up, and if
# neither does the hardware watchdog reboots the scope and the failure counter takes over.
#
# Off switches (any one -> the scope stays stock):
#   /dso/etc/ours/disable  kernel arg ours=off  (/data/ours.disable and /cache/ours.disable work
#   here only because stock mounted them ~40 s earlier; native.sh cannot see them)
#   2 boots in a row that never reached a stable daemon (re-arm: rm /dso/etc/ours/fails)
PATH=/bin:/sbin:/usr/bin:/usr/sbin:$PATH
D=/dso/etc/ours
LOG=$D/boot.log
WAIT_UP=40      # s of uptime before phoenix may be killed (USB gadget is up at ~17 s)
WAIT_PH=20      # s phoenix must have been running
STABLE=60       # s our daemon must survive before the failure counter is cleared
log() { read lu _ < /proc/uptime; echo "$lu $*" >> $LOG; }
# atomic + synced: a power cut leaves the old or the new value, never an empty file
setf() { echo "$2" > $D/$1.tmp && mv -f $D/$1.tmp $D/$1 && sync || { log "cannot persist $1=$2"; return 1; }; }
[ -f $LOG ] && [ "$(wc -c < $LOG)" -gt 65536 ] && mv -f $LOG $LOG.1
# rcK runs S31local.sh (and so boot.sh) again on shutdown: act only early in boot, or when forced
read UP0 _ < /proc/uptime; UP0=${UP0%%.*}
[ -z "$OURS_FORCE" ] && { [ "$UP0" -gt 60 ] || [ -e /tmp/ours.hook1 ]; } && exit 0
: > /tmp/ours.hook1
[ -e /tmp/ours.native ] && exit 0     # native.sh owns this boot (no phoenix to wait for)
log "hook start"
for f in /data/ours.disable /cache/ours.disable $D/disable; do
  [ -e $f ] && { log "disabled by $f"; exit 0; }
done
grep -q 'ours=off' /proc/cmdline && { log "disabled by cmdline"; exit 0; }
if [ -e $D/fails ]; then
  N=; read N < $D/fails
  case $N in ''|*[!0-9]*|?????*) log "fails garbage: '$N'"; N=2;; esac   # fail closed
else N=0; fi
[ "$N" -ge 2 ] && { log "skip: $N failed boots in a row (rm $D/fails to re-arm)"; exit 0; }
setf fails $((N + 1)) || exit 0     # cannot count -> stay stock, else a hang loop is unbounded

i=0; ph=0
while :; do
  read up _ < /proc/uptime; up=${up%%.*}
  if [ -n "$(pidof phoenix)" ]; then ph=$((ph + 1)); else ph=0; fi
  [ "$up" -ge $WAIT_UP ] && [ $ph -ge $WAIT_PH ] && break
  [ $i -ge 180 ] && { log "phoenix not running steadily, staying stock"; exit 0; }
  sleep 1; i=$((i + 1))
done
[ -e /tmp/ours.disable ] && { log "disabled by /tmp/ours.disable"; setf fails $N; exit 0; }

cp $D/lua/*.lua /tmp/ 2>/dev/null
printf '/tmp\nlua /tmp/d3.lua \n' > /tmp/swap.lua.cmd    # tools/swap_daemon.py --restore uses it
cd /tmp
kill -9 $(pidof dsod) $(pidof phoenix)
log "phoenix/dsod killed"

ready() {  # $1 = pid, $2 = output file; up to 12 s (watchdog bites at 16 s)
  j=0
  while [ $j -lt 60 ]; do
    grep -q '^TMCD3_READY' $2 2>/dev/null && return 0
    kill -0 $1 2>/dev/null || return 1
    sleep 0.2; j=$((j + 1))
  done
  return 1
}
start_lua() {
  lua /tmp/d3.lua > /tmp/d3.out 2>&1 &
  LP=$!
  if ready $LP /tmp/d3.out; then log "lua daemon up (pid $LP)"; return 0; fi
  log "lua daemon failed: $(tail -n 3 /tmp/d3.out | tr '\n' '|')"
  kill -9 $LP 2>/dev/null
  return 1
}
stable() { ( sleep $STABLE; kill -0 $1 2>/dev/null && { setf fails 0 && log "stable, fails reset"; } ) & }

RP=
if [ -x $D/tmcd-armv5 ] && [ ! -e $D/no-rust ]; then
  rm -f /tmp/tmcd-rs.vok
  $D/tmcd-armv5 --close-fds --marker /tmp/tmcd-rs.vok > /tmp/tmcd-rs.out 2>&1 &
  RP=$!
  if ready $RP /tmp/tmcd-rs.out; then
    log "rust daemon up (pid $RP)"
  else
    log "rust daemon failed: $(tail -n 3 /tmp/tmcd-rs.out | tr '\n' '|')"
    kill -9 $RP 2>/dev/null; RP=
  fi
fi
if [ -n "$RP" ]; then
  stable $RP
  wait $RP
  RC=$?
  log "rust daemon exited rc=$RC"
  [ $RC -eq 0 ] && exit 0      # clean Q: the scope reboots by design
  start_lua && stable $LP
  exit 0
fi
start_lua && stable $LP || log "no daemon; watchdog will reboot"
exit 0
