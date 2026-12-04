#!/usr/bin/env python3
"""Hardware latency/throughput benchmark for the TO1112 daemon (tmcd3.lua).

!! STOP server/scoped.py FIRST !!  It holds the USB interface; two hosts at
once corrupt each other's TMC tags.  This tool talks to the scope directly
through server/tmc.py (pyusb), not through scoped.py.

Usage:  python3 tools/bench_hw.py [--quick] [--n 100,1000,4000,5000]
                                  [--g-sr 1000000] [--zsweep] [--push] [--json]
Order of tests: R round trip, E (USB only), M (SPI only, on device),
F? fps for P 0/1 and K 0/1, G throughput, Z sweep (opt), push mode (opt, LAST:
the closed f_tmc gadget may hang on unexpected IN sequences).
Old daemons (no I/M/E/P/K) are tolerated: those rows print n/a.
"""
import sys, os, time, struct, json, argparse, statistics

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "server"))

ap = argparse.ArgumentParser()
ap.add_argument("--quick", action="store_true")
ap.add_argument("--n", default="100,1000,4000,5000")
ap.add_argument("--g-sr", type=float, default=1e6, help="stream sample rate for G test (0 = skip)")
ap.add_argument("--zsweep", action="store_true", help="try SPI 20/40/50/60 MHz (60 is expected to glitch)")
ap.add_argument("--push", action="store_true", help="test GS/GX push mode (risky, run last)")
ap.add_argument("--json", action="store_true")
args = ap.parse_args()

import tmc  # claims the USB device here
W, RD = tmc.tmc_write, tmc.tmc_read
SCALE = 0.3 if args.quick else 1.0
rows = []


def ask(c, maxlen=16384):
    W(c); return RD(maxlen=maxlen)


def txt(b):
    return b.decode("ascii", "replace").strip()


def row(name, val, unit="", note=""):
    rows.append((name, val, unit, note))
    v = ("%.2f" % val) if isinstance(val, float) else str(val)
    print("%-34s %12s %-6s %s" % (name, v, unit, note), flush=True)


def pct(xs, p):
    xs = sorted(xs); return xs[min(len(xs) - 1, int(len(xs) * p))]


def timed(fn, n):
    ts = []
    for _ in range(n):
        t = time.perf_counter(); fn(); ts.append((time.perf_counter() - t) * 1e3)
    return ts


def lat(name, ts):
    row(name + " median", statistics.median(ts), "ms", "p95 %.2f min %.2f max %.2f" % (pct(ts, .95), min(ts), max(ts)))


def has(cmd_ok):
    return not cmd_ok.startswith(b"ERR")


# ---- identity ----------------------------------------------------------
info = txt(ask("I"))
if info.startswith("ERR") or not info:
    info = txt(ask("V")) + " (old daemon: no I/M/E/P/K/GS)"
    new = False
else:
    new = True
print("daemon:", info)
rows.append(("daemon", info, "", ""))

# ---- 1. R round trip: command OUT + request OUT + IN, minimal payload ---
lat("R 0d round trip", timed(lambda: ask("R 0d", 64), int(300 * SCALE)))

# ---- 2. E: USB-only echo throughput (no SPI) ----------------------------
if new:
    for n in (16, 1024, 4096, 8000, 10000):
        if not has(ask("E %d" % n, n + 64)):
            row("E %d" % n, "n/a"); continue
        k = int(150 * SCALE)
        t = time.perf_counter()
        for _ in range(k):
            r = ask("E %d" % n, n + 64)
        dt = time.perf_counter() - t
        row("E %5d B USB-only" % n, dt / k * 1e3, "ms", "%.2f MB/s, %.0f req/s" % (len(r) / dt * k / 1e6, k / dt))

# ---- 3. M: on-device SPI cost per frame ---------------------------------
if new:
    for k in (0, 1):
        ask("K %d" % k)
        for n in (100, 4000, 5000):
            ask("N %d" % n)
            r = txt(ask("M 200"))
            row("M N=%d K%d" % (n, k), r.split()[1] if r.startswith("M ") else r, "us", r)
    ask("K 1")

# ---- 4. F? fps ------------------------------------------------------------
def frames(n, secs):
    """Run F? for secs; returns (fps, MB/s, bad, ts list)."""
    ask("N %d" % n)
    want = 16 + 2 * n
    ts, bad, tot, last = [], 0, 0, None
    end = time.perf_counter() + secs
    while time.perf_counter() < end:
        t = time.perf_counter()
        W("F?"); r = RD(maxlen=want + 64)
        ts.append((time.perf_counter() - t) * 1e3)
        if len(r) != want or r[:4] != b"TO12":
            bad += 1; continue
        seq = struct.unpack_from("<I", r, 4)[0]
        if last is not None and seq != (last + 1) & 0xFFFFFFFF:
            bad += 0  # skipped seq is normal (frames dropped in daemon), not an error
        last = seq; tot += len(r)
    return len(ts) / sum(ts) * 1e3, tot / (sum(ts) / 1e3) / 1e6, bad, ts


ns = [int(x) for x in args.n.split(",")]
modes = [("", None)]
if new:
    modes = [("P1 K1", ("P 1", "K 1")), ("P0 K1", ("P 0", "K 1")), ("P1 K0", ("P 1", "K 0")), ("P0 K0", ("P 0", "K 0"))]
    if args.quick: modes = modes[:2]
for label, cfg in modes:
    if cfg:
        for c in cfg: ask(c)
    for n in ns:
        fps, mbs, bad, ts = frames(n, 2.0 * SCALE + 0.5)
        row("F? N=%d %s" % (n, label), fps, "fps", "%.2f MB/s, p95 %.2f ms, bad %d" % (mbs, pct(ts, .95), bad))
if new:
    ask("P 1"); ask("K 1")
ask("N 4000")

# ---- 5. G (stream chunks) --------------------------------------------------
if args.g_sr > 0:
    sr = args.g_sr
    # reg2 = 250e6/sr (only this one is written here; 0D/10 timers: see docs/maxrate.md)
    r2 = int(250e6 / sr)
    print("G test at %.0f S/s: set via B batch (only reg 2 written; adjust by hand if the 0D/10 timers matter)" % sr)
    ask("B W 02 %04x" % (r2 & 0xFFFF))
    ask("G R")
    n_calls = 0; n_s = 0; over = 0; bad = 0
    t0 = time.perf_counter(); end = t0 + 3 * SCALE + 1
    while time.perf_counter() < end:
        W("G"); r = RD(maxlen=16384)
        if len(r) < 16 or r[:4] != b"TO1G": bad += 1; continue
        _, ptr, n, fl, nch, _, _ = struct.unpack_from("<4sIHBBHH", r)
        n_calls += 1; n_s += n; over += fl & 1
    dt = time.perf_counter() - t0
    row("G calls", n_calls / dt, "/s", "avg chunk %d S, bad %d, overruns %d" % (n_s // max(1, n_calls), bad, over))
    row("G throughput", n_s / dt / 1e3, "kS/ch/s", "%.2f MB/s payload (2 ch)" % (n_s * 2 / dt / 1e6))

# ---- 6. Z sweep ---------------------------------------------------------------
if args.zsweep:
    ask("N 4000")
    for hz in (20000000, 40000000, 50000000, 60000000):
        ask("Z %d" % hz); ask("W 30 0000")
        fps, mbs, bad, ts = frames(4000, 1.5)
        # glitch heuristic: CH1 and CH2 of one frame should be correlated noise-free; count bad frames and
        # the share of 0x00/0xFF samples in a fresh frame
        W("F?"); r = RD(maxlen=8200); d = r[16:]
        sat = sum(1 for b in d if b in (0, 255)) / max(1, len(d))
        row("Z %d MHz" % (hz // 1000000), fps, "fps", "bad %d, 0/255 share %.3f (compare with 20 MHz)" % (bad, sat))
    ask("Z 40000000")

# ---- 7. push mode ---------------------------------------------------------------
if args.push and new:
    print("push mode: GS then request-only reads (strategy A)")
    ask("G R")
    W("GS 1000 20")
    n_ch = 0; bytes_ = 0; ok = True
    t0 = time.perf_counter(); end = t0 + 2.0
    try:
        while time.perf_counter() < end:
            r = RD(maxlen=16384, timeout=1000)
            if r[:4] == b"TO1G": n_ch += 1; bytes_ += len(r)
    except Exception as e:
        ok = False; print("push read error:", e)
    dt = time.perf_counter() - t0
    row("push A chunks", n_ch / dt, "/s", "%.2f MB/s, ok=%s" % (bytes_ / dt / 1e6, ok))
    # end push: GX, drain stale TO1G chunks until reply "GX"
    W("GX"); drained = 0
    for _ in range(200):
        try: r = RD(maxlen=16384, timeout=500)
        except Exception: break
        if r[:2] == b"GX": break
        drained += 1
    row("push GX drained", drained, "chunks", "")
    print("R after push:", txt(ask("R 0d", 64)))
elif args.push:
    print("push: daemon lacks GS")

if args.json:
    print(json.dumps(rows, default=str))
