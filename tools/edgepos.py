#!/usr/bin/env python3
"""Rising-edge position vs the trigger point, per frame (square wave on CH1). Prints a histogram of offsets (samples).
  edgepos.py [--set path=value ...] [--n frames] [--level code-mid]"""
import argparse, json, sys, os, time, collections
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from swap_daemon import Scope
from meas import parse
ap = argparse.ArgumentParser(); ap.add_argument("--set", action="append", default=[]); ap.add_argument("--n", type=int, default=60)
ap.add_argument("--settle", type=float, default=2.5); a = ap.parse_args()
sc = Scope("ws://localhost:8090/ws")
for s in a.set:
    p, v = s.split("=", 1); sc.ws.send(json.dumps({"cmd": "set", "path": p, "value": json.loads(v)}))
sc.ws.send(json.dumps({"cmd": "run"})); t0 = time.time() + a.settle
offs = []; nn = 0; hd = None
while nn < a.n:
    m = sc.ws.recv(timeout=15)
    if isinstance(m, str) or time.time() < t0: continue
    h, d = parse(m); n = h["npts"]; s = d[:n]; nn += 1; hd = h
    mid = (min(s) + max(s)) / 2; c = int(h.get("trig_pos", 0.5) * n)
    ups = [i for i in range(1, n) if s[i - 1] < mid <= s[i]]
    offs.append(min((i - c for i in ups), key=abs) if ups and max(s) - min(s) > 20 else None)
hist = collections.Counter(None if o is None else (o if abs(o) <= 60 else (o // 50) * 50) for o in offs)
bad = sum(1 for o in offs if o is None or abs(o) > 10)
print("sr=%.4g npts=%d tdiv=%s frames=%d bad(|off|>10 or no edge)=%d hist=%s" % (hd["sr"], hd["npts"], hd["tdiv"], nn, bad,
      sorted(hist.items(), key=lambda kv: (kv[0] is None, kv[0] if kv[0] is not None else 0))))
