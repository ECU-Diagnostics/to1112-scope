#!/usr/bin/env python3
"""Measure the signal on a channel through the running scoped server (ws :8090) — the generator is wired to CH1.

  meas.py [--set path=value ...] [--raw "R 02" ...] [--n frames] [--ch 0] [--json]

--raw goes through the server policy: W only to the registers scoped writes itself, anything else (and X/Q) needs scoped --allow-shell (docs/API.md).

Prints per frame: freq (zero crossings at mid level), Vpp, Vmin/Vmax, duty, and frame meta (sr, npts, triggered).
Volts = (code - zero) / cpd * vdiv (docs/API.md). Clipped codes (0/255) are reported.
"""
import argparse, json, struct, sys, time, os, statistics
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from swap_daemon import Scope


def parse(m):
    L = struct.unpack_from("<I", m)[0]
    h = json.loads(m[4:4 + L])
    return h, m[4 + L:]


def analyse(h, d, ch):
    n = h["npts"]; k = ch if h.get("nch", 2) > 1 else 0
    s = d[k * n:(k + 1) * n]
    c = h["ch"][ch]
    v = [(x - c["zero"]) / c["cpd"] * c["vdiv"] for x in s]
    lo, hi = min(v), max(v); mid = (lo + hi) / 2; hyst = (hi - lo) * 0.1
    st = v[0] > mid; ups = []; above = 0
    for i, x in enumerate(v):
        if st and x < mid - hyst: st = False
        elif not st and x > mid + hyst: st = True; ups.append(i)
        above += x > mid
    f = (len(ups) - 1) / ((ups[-1] - ups[0]) / h["sr"]) if len(ups) >= 3 else float("nan")
    clip = sum(1 for x in s if x in (0, 255))
    return dict(f=f, vpp=hi - lo, vmin=lo, vmax=hi, duty=above / n, ncyc=len(ups) - 1, clip=clip, sr=h["sr"], npts=n,
                trig=h.get("triggered"), mean=sum(v) / n, std=statistics.pstdev(v))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--set", action="append", default=[], help="state path=value (JSON value)")
    ap.add_argument("--raw", action="append", default=[], help="daemon command through the server, e.g. 'R 02' (W needs a register scoped writes itself, see docs/API.md)")
    ap.add_argument("--n", type=int, default=3)
    ap.add_argument("--ch", type=int, default=0)
    ap.add_argument("--settle", type=float, default=1.0)
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    sc = Scope("ws://localhost:8090/ws")
    for r in a.raw:
        print("raw", r, "->", sc.raw(r, 10), file=sys.stderr)
    for s in a.set:
        p, v = s.split("=", 1)
        sc.ws.send(json.dumps({"cmd": "set", "path": p, "value": json.loads(v)}))
    sc.ws.send(json.dumps({"cmd": "run"}))
    t_end = time.time() + a.settle
    out = []
    while len(out) < a.n:
        m = sc.ws.recv(timeout=15)
        if isinstance(m, str) or time.time() < t_end:
            continue
        h, d = parse(m)
        r = analyse(h, d, a.ch); out.append(r)
        if not a.json:
            print("f=%.6g Hz  Vpp=%.3f  min=%.3f max=%.3f mean=%.3f duty=%.3f cyc=%d clip=%d sr=%.4g n=%d trig=%s" % (
                r["f"], r["vpp"], r["vmin"], r["vmax"], r["mean"], r["duty"], r["ncyc"], r["clip"], r["sr"], r["npts"], r["trig"]))
    if a.json:
        print(json.dumps(out))


if __name__ == "__main__":
    main()
