#!/bin/sh
# uninstall.sh -- run ON THE SCOPE: restore the stock boot.sh (atomically). Files in /dso/etc/ours
# stay (logs, counters, disable files); rm -r /dso/etc/ours to remove them too.
B=/dso/etc/boot.sh
if [ -f $B.stock ]; then
  grep -q 'TO1112 ours' $B.stock && { echo "uninstall: $B.stock is not the original (has our hook): fix by hand"; exit 1; }
  cp $B.stock $B.new || { rm -f $B.new; exit 1; }
else
  sed -e 's|^/dso/etc/ours/native.sh .*|/dso/app/app|' -e '/TO1112 ours/d' $B > $B.new || { rm -f $B.new; exit 1; }
fi
grep -q 'TO1112 ours' $B.new && { rm -f $B.new; echo "hook still present"; exit 1; }
sh -n $B.new || { rm -f $B.new; echo "uninstall: restored boot.sh does not validate"; exit 1; }
sync
mv -f $B.new $B || exit 1
sync
echo UNINSTALL_OK
