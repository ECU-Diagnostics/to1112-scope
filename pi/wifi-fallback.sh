#!/bin/sh
# Run by wifi-fallback.timer every minute (output goes to the journal).
#  - any wifi connection active or activating (home, Imager "preconfigured", ...) -> leave it alone;
#  - no wifi at all -> try the home profile, else start the access point (to1112-ap);
#  - on the access point: go back to the home network only when its SSID was seen in N consecutive
#    scans and nobody uses the AP (no :8090/ssh connection, no live neighbour on wlan0); after a failed
#    attempt wait with growing backoff, so AP clients are not kicked every minute.
ST=/run/to1112-wifi
NEED=3        # consecutive scan hits before leaving the AP
MAXBACK=1800  # max backoff after a failed return to home, seconds
W="-w 15"
mkdir -p "$ST"
log() { echo "wifi-fallback: $*"; }
now=$(date +%s)

wifi_state=$(nmcli -t -f TYPE,STATE dev | grep '^wifi:' | head -1 | cut -d: -f2-)
ap_active=$(nmcli -t -f NAME,TYPE con show --active | grep -c '^to1112-ap:')
has_home=0; nmcli -g NAME con show home >/dev/null 2>&1 && has_home=1

if [ "$ap_active" = 0 ]; then
    case "$wifi_state" in
        connected*|connecting*)
            rm -f "$ST/hits" "$ST/fails" "$ST/next"; exit 0 ;;
    esac
    log "no wifi connection (state '$wifi_state')"
    if [ "$has_home" = 1 ] && nmcli $W con up home >/dev/null 2>&1; then log "home network up"; exit 0; fi
    if nmcli $W con up to1112-ap >/dev/null 2>&1; then log "access point started"
    else log "cannot start access point (rfkill / country / driver?)"; rfkill list wifi 2>&1; fi
    exit 0
fi

# on the access point
[ "$has_home" = 1 ] || exit 0
next=$(cat "$ST/next" 2>/dev/null || echo 0)
[ "$now" -ge "$next" ] || exit 0
ssid=$(nmcli -g 802-11-wireless.ssid con show home)
if nmcli -t -f SSID dev wifi list --rescan yes 2>/dev/null | grep -qxF "$ssid"; then
    hits=$(( $(cat "$ST/hits" 2>/dev/null || echo 0) + 1 ))
else
    hits=0
fi
echo "$hits" > "$ST/hits"
[ "$hits" -ge "$NEED" ] || exit 0
busy=""
[ -n "$(ss -Htn state established '( sport = :8090 or sport = :22 )' 2>/dev/null)" ] && busy="tcp session"
[ -n "$(ip neigh show dev wlan0 nud reachable nud delay nud probe 2>/dev/null)" ] && busy="$busy neighbour"
if [ -n "$busy" ]; then log "home '$ssid' in range but AP busy ($busy)"; exit 0; fi
log "leaving AP for home '$ssid'"
rm -f "$ST/hits"
if nmcli $W con up home >/dev/null 2>&1; then
    rm -f "$ST/fails" "$ST/next"; log "home network up"
else
    f=$(( $(cat "$ST/fails" 2>/dev/null || echo 0) + 1 )); echo "$f" > "$ST/fails"
    back=$(( 120 << (f > 4 ? 4 : f - 1) )); [ "$back" -le "$MAXBACK" ] || back=$MAXBACK
    echo $(( now + back )) > "$ST/next"
    log "home failed ($f), retry in ${back}s; restoring AP"
    nmcli $W con up to1112-ap >/dev/null 2>&1 || log "cannot restore AP"
fi
