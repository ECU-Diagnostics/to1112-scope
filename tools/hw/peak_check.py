#!/usr/bin/env python3
"""Hardware check: semantics of the FPGA min/max registers 0x15..0x18 (docs/reports/peak.md).

READ-ONLY. Sends only `R <reg>` raw commands (replies are 4 hex digits, far below 512 B) and, with
--gp, `GP` / `GP 1` / `GP 0` (daemon stream-trailer switch; GP 0 is always sent at the end).
No register is written, nothing is restarted. Needs scoped running on ws://127.0.0.1:8090/ws
with the scope in RUN (any timebase; the more signal the better: GEN -> CH1, square or sine).
Binary frames / stream chunks that arrive on the socket are only used to compare with the registers.

  python3 tools/hw/peak_check.py                   # A: 40 reads, stats, resolution of the reads
  python3 tools/hw/peak_check.py --watch 12        # B: 12 s timeline; change the signal DURING it
  python3 tools/hw/peak_check.py --gp              # C: new daemon only: GP 1 -> TO1S flag bit3 -> GP 0

Registers (ideas-hw.md 1): 0x15..0x18 = ADC cores 0..3, hi byte = max, lo byte = min (raw code; Phoenix
subtracts 0x80). CH1 = core 0 (0x15); in 2ch CH2 = core 3 (0x18).
CAUTION: trigger.md lists 0x15/0x16 (CH1) and 0x17/0x18.. as TRIGGER LEVEL words (A/B). Reads of a
write-only word may return something else: that is exactly what test A shows (values follow the signal
-> min/max; values constant and equal to the trigger level words -> not min/max).
"""
import argparse, json, struct, sys, time

ap = argparse.ArgumentParser()
ap.add_argument("--url", default="ws://127.0.0.1:8090/ws")
ap.add_argument("--reads", type=int, default=40, help="A: number of read rounds")
ap.add_argument("--watch", type=float, default=0.0, help="B: seconds of timeline (change the signal meanwhile)")
ap.add_argument("--gp", action="store_true", help="C: test the daemon GP trailer (needs the new tmcd)")
ap.add_argument("--json", action="store_true")
args = ap.parse_args()

from websockets.sync.client import connect

ws = connect(args.url, max_size=2 ** 24, open_timeout=10, ping_interval=None)
last = {"t": 0.0, "n": 0, "flags": 0, "ch": None, "pk": None}


def stats(d):
    return (min(d), max(d)) if len(d) else None


def note_bin(b):
    """remember sample min/max of the newest TO1S chunk / TO12 frame (per channel)"""
    if len(b) >= 40 and b[:4] == b"TO1S":
        n = struct.unpack_from("<I", b, 16)[0]
        fl = b[20]
        c1, c2 = b[40:40 + n], b[40 + n:40 + 2 * n]
        pk = tuple(b[40 + 2 * n:40 + 2 * n + 4]) if fl & 8 and len(b) >= 40 + 2 * n + 4 else None
        last.update(t=time.time(), n=n, flags=fl, ch=(stats(c1), stats(c2)), pk=pk)
    elif len(b) >= 16 and b[:4] == b"TO12":
        n = struct.unpack_from("<H", b, 8)[0]
        lanes = b[11] & 15
        if lanes == 2 and len(b) >= 16 + 2 * n:
            last.update(t=time.time(), n=n, flags=b[10], ch=(stats(b[16:16 + n]), stats(b[16 + n:16 + 2 * n])), pk=None)
        elif lanes == 1:
            last.update(t=time.time(), n=n, flags=b[10], ch=(stats(b[16:16 + n]), None), pk=None)


def raw(c, timeout=3.0):
    ws.send(json.dumps({"cmd": "raw", "c": c}))
    end = time.time() + timeout
    while time.time() < end:
        try:
            m = ws.recv(timeout=max(0.05, end - time.time()))
        except TimeoutError:
            break
        if isinstance(m, bytes):
            note_bin(m)
            continue
        try:
            j = json.loads(m)
        except ValueError:
            continue
        if j.get("type") == "raw" and j.get("c") == c:
            return str(j.get("r", ""))
    raise SystemExit("no reply to %r" % c)


def reg(r):
    v = raw("R %02x" % r).strip()
    return int(v[:4], 16)


def decode(v):
    return v & 0xFF, v >> 8          # (lo = min, hi = max)


REGS = (0x15, 0x16, 0x17, 0x18)
out = {}


def verdict(ok, text):
    print(("  OK   " if ok else "  ??   ") + text)


# ------------------------------------------------------------------ A
print("A. %d rounds of R 15..18 (+ R 0D for context), signal should be present" % args.reads)
rows = []
for i in range(args.reads):
    t = time.time()
    vals = [reg(r) for r in REGS]
    rows.append((t, vals, last["ch"], last["pk"]))
    time.sleep(0.03)
for k, r in enumerate(REGS):
    seq = [row[1][k] for row in rows]
    mins = [v & 0xFF for v in seq]
    maxs = [v >> 8 for v in seq]
    ok = [v >> 8 >= v & 0xFF for v in seq]
    print("  reg %02X: distinct=%d  lo(min) %d..%d  hi(max) %d..%d  hi>=lo in %d/%d  e.g. %s" % (
        r, len(set(seq)), min(mins), max(mins), min(maxs), max(maxs), sum(ok), len(seq),
        " ".join("%04X" % v for v in seq[:6])))
cmp_rows = [row for row in rows if row[2] and row[2][0]]
if cmp_rows:
    s_mn = min(row[2][0][0] for row in cmp_rows); s_mx = max(row[2][0][1] for row in cmp_rows)
    h_mn = min(row[1][0] & 0xFF for row in rows); h_mx = max(row[1][0] >> 8 for row in rows)
    print("  CH1 stream/frame samples min..max = %d..%d ; reg15 lo..hi over the run = %d..%d" % (s_mn, s_mx, h_mn, h_mx))
    verdict(h_mn <= s_mn + 1 and h_mx >= s_mx - 1, "HW range contains (>=) the sampled range: expected for min/max")
else:
    print("  (no stream/frame data on the socket: sample comparison skipped; is the scope in RUN?)")
tw = any(len({row[1][k] for row in rows}) > 1 for k in range(4))
verdict(tw, "registers change between reads (a constant value with a live signal means NOT a live min/max)")
rd = [(row[1][0] >> 8) - (row[1][0] & 0xFF) for row in rows]
print("  reg15 hi-lo (peak-to-peak codes) per read: %s" % rd[:20])
print("  reset-on-read hint: if consecutive reads alternate wide/narrow ranges the reg is cleared by every read;"
      "\n  if the range only ever grows then shrinks at once (or never) it is since-arm / since-trigger.")
out["A"] = [{"t": r[0], "regs": ["%04X" % v for v in r[1]]} for r in rows[:10]]

# ------------------------------------------------------------------ B
if args.watch > 0:
    print("B. timeline for %.0f s, reading reg15 and reg18 as fast as the link allows." % args.watch)
    print("   DO NOW: apply the signal, remove it (or switch its amplitude) 2-3 times during the run.")
    t0 = time.time(); tl = []
    while time.time() - t0 < args.watch:
        a, d = reg(0x15), reg(0x18)
        tl.append((time.time() - t0, a, d))
    prev = None
    for t, a, d in tl:
        if (a, d) != prev:
            print("   t=%6.2f  reg15 min=%3d max=%3d   reg18 min=%3d max=%3d" % (t, a & 255, a >> 8, d & 255, d >> 8))
            prev = (a, d)
    print("   %d reads, %d distinct (a,d) pairs.  Meaning:" % (len(tl), len({(a, d) for _, a, d in tl})))
    print("   - range follows the signal up AND down within ~1 read after the signal is removed: windowed or"
          " reset-on-read (usable per G chunk).")
    print("   - range only widens and never narrows: sticky since arm/power (re-arm W 7E 07F8 would reset; "
          "NOT tested here, no writes).")
    out["B"] = [(round(t, 3), a, d) for t, a, d in tl[:400]]

# ------------------------------------------------------------------ C
if args.gp:
    print("C. daemon GP trailer (new tmcd only)")
    r = raw("GP")
    print("  GP ->", r)
    if not r.startswith("GP"):
        print("  daemon has no GP command (old tmcd): stop here")
    else:
        try:
            print("  GP 1 ->", raw("GP 1"))
            print("  now enable the option in scoped too: {\"cmd\":\"stream_opts\",\"peak\":true} (web ?peak=1);"
                  " 3 s of chunks:")
            t0 = time.time(); seen = 0; flagged = 0
            while time.time() - t0 < 3:
                try:
                    m = ws.recv(timeout=0.5)
                except TimeoutError:
                    continue
                if isinstance(m, bytes) and m[:4] == b"TO1S":
                    seen += 1
                    note_bin(m)
                    if m[20] & 8:
                        flagged += 1
            print("  TO1S chunks %d, with flag bit3 (min/max trailer) %d, last trailer %s, last sample min/max %s" % (
                seen, flagged, last["pk"], last["ch"]))
            verdict(flagged > 0, "trailer arrives (needs scoped stream_opts peak=true and stream mode)")
        finally:
            print("  GP 0 ->", raw("GP 0"))

if args.json:
    print(json.dumps(out))
ws.close()
