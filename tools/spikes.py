#!/usr/bin/env python3
"""Count single-sample outliers (spikes) in frames from scoped: a sample that differs from both neighbours by > thr codes
while the neighbours agree with each other (|a-c| < thr/2). Edges of a square wave do not count (neighbours disagree).
  spikes.py [--set path=value ...] [--n frames] [--thr codes]"""
import argparse, json, sys, os, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from swap_daemon import Scope
from meas import parse
ap = argparse.ArgumentParser(); ap.add_argument("--set", action="append", default=[]); ap.add_argument("--n", type=int, default=20)
ap.add_argument("--thr", type=int, default=12); ap.add_argument("--settle", type=float, default=2.5); a = ap.parse_args()
sc = Scope("ws://localhost:8090/ws")
for s in a.set:
    p, v = s.split("=", 1); sc.ws.send(json.dumps({"cmd": "set", "path": p, "value": json.loads(v)}))
sc.ws.send(json.dumps({"cmd": "run"})); t0 = time.time() + a.settle
tot = n = 0; pos = {}; ex = []; meta = None
while n < a.n:
    m = sc.ws.recv(timeout=15)
    if isinstance(m, str) or time.time() < t0: continue
    h, d = parse(m); s = d[:h["npts"]]; n += 1; meta = (h["sr"], h["npts"], h.get("nch"))
    for i in range(1, len(s) - 1):
        a_, b, c = s[i - 1], s[i], s[i + 1]
        if abs(a_ - c) < a.thr // 2 and abs(b - a_) > a.thr and abs(b - c) > a.thr:
            tot += 1; pos[i % 8] = pos.get(i % 8, 0) + 1
            if len(ex) < 8: ex.append((i, a_, b, c))
print("frames %d sr=%.4g npts=%d nch=%s spikes=%d (%.2f/frame) by i%%8=%s ex=%s" % (n, meta[0], meta[1], meta[2], tot, tot / n, dict(sorted(pos.items())), ex))
