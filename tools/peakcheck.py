#!/usr/bin/env python3
"""Compare acq.mode normal vs peak over a set of timebases through the scoped WebSocket (no register writes, no raw commands).

Signal: generator 1 kHz square, 0..1.9 V into CH1 (half period 500 us).
  peakcheck.py ws://HOST:8090/ws [--tdivs 1e-6,1e-5,1e-4,1e-3,2e-3,0.01,0.02,0.05] [--vdiv 0.5] [--level 0.95]
               [--frames 3] [--stream-s 3] [--timeout 20] [--settle 2]

Timebases < 5 ms/div are frame mode (binary message: u32 L | JSON | samples); >= 5 ms/div are stream mode (TO1S chunks +
text meta {"type":"stream"}); no TO1 frames come there by design (the trigger is software, the hardware one is parked).
Per run: vmin/vmax over the data, high-level pulse width (median of runs above the mid level), shortest run, and in
stream mode the HW min/max trailer (TO1S flag bit3) if the server sends one. Every wait has a timeout; a timeout is
printed in the table, never hangs. Needs `pip install websockets` (sync client)."""
import argparse, json, struct, sys, time
from statistics import median
from websockets.sync.client import connect

ap = argparse.ArgumentParser()
ap.add_argument("url")
ap.add_argument("--tdivs", default="1e-6,1e-5,1e-4,1e-3,2e-3,0.01,0.02,0.05")
ap.add_argument("--vdiv", type=float, default=0.5)
ap.add_argument("--level", type=float, default=0.95, help="trigger level / mid threshold, V")
ap.add_argument("--frames", type=int, default=3)
ap.add_argument("--stream-s", type=float, default=3.0, help="seconds of stream data per run")
ap.add_argument("--timeout", type=float, default=20.0, help="per wait, s")
ap.add_argument("--settle", type=float, default=2.0, help="discard data this long after changing a setting, s")
A = ap.parse_args()
HALF_US = 500.0
SAW_STREAM = [False]


def send(ws, **m):
    ws.send(json.dumps(m))


def sets(ws, kv):
    for p, v in kv.items():
        send(ws, cmd="set", path=p, value=v)


def volts(codes, ch):
    return [(c - ch["zero"]) / ch["cpd"] * ch["vdiv"] for c in codes]


def runs(v, mid, dt_us):
    """lengths (us) of runs above mid that start and end inside the window"""
    out, n = [], 0
    for i, x in enumerate(v):
        if x > mid:
            n += 1
        elif n:
            if i - n > 0:
                out.append(n * dt_us)
            n = 0
    return out


def stats(v, sr, mid, pair):
    """pair=True: samples are min/max pairs (peak frame); envelope on the high side, time per pair = 2/sr"""
    dt = 1e6 / sr
    if pair and len(v) >= 4:
        v = [max(v[i], v[i + 1]) for i in range(0, len(v) - 1, 2)]
        dt *= 2
    r = runs(v, mid, dt)
    return dict(vmin=min(v), vmax=max(v), n=len(v), w=median(r) if r else None, wmin=min(r) if r else None, runs=len(r))


def collect_frames(ws, tdiv, deadline_s, want, settle):
    end = time.time() + deadline_s
    t_ok = time.time() + settle
    got = []
    while len(got) < want:
        left = end - time.time()
        if left <= 0:
            return got, "TIMEOUT: %d/%d frames in %.0fs (TO1S stream data seen: %s)" % (len(got), want, deadline_s, SAW_STREAM[0])
        try:
            m = ws.recv(timeout=min(left, 5))
        except TimeoutError:
            continue
        if isinstance(m, str):
            continue
        if m[:4] == b"TO1S":
            SAW_STREAM[0] = True
            continue
        L = struct.unpack_from("<I", m, 0)[0]
        h = json.loads(m[4:4 + L])
        if time.time() < t_ok or abs(h.get("tdiv", 0) / tdiv - 1) > 1e-6:
            continue
        got.append((h, list(m[4 + L:4 + L + h["npts"]])))
    return got, None


def collect_stream(ws, tdiv, seconds, deadline_s, settle, mode):
    end = time.time() + deadline_s
    t_ok = time.time() + settle
    meta = None
    codes, pk = [], []
    while True:
        left = end - time.time()
        if left <= 0:
            return None, "TIMEOUT after %.0fs (stream meta %s, samples %d)" % (deadline_s, "yes" if meta else "no", len(codes))
        try:
            m = ws.recv(timeout=min(left, 5))
        except TimeoutError:
            continue
        if isinstance(m, str):
            j = json.loads(m)
            if j.get("type") == "stream":
                meta = j
                codes, pk = [], []                 # calibration / segment change: start over
            continue
        if m[:4] != b"TO1S":
            continue                               # a late frame of the previous mode
        if meta is None or time.time() < t_ok or abs(meta.get("tdiv", 0) / tdiv - 1) > 1e-6 or meta.get("acq") != mode:
            continue
        n = struct.unpack_from("<I", m, 16)[0]
        fl, nch = m[20], m[21]
        sr = struct.unpack_from("<d", m, 24)[0]
        if fl & 1:
            codes = []                             # gap: keep only contiguous data
        codes += list(m[40:40 + n])
        if fl & 8:
            pk.append(tuple(m[40 + nch * n:40 + nch * n + 4]))
        if len(codes) >= sr * seconds and len(codes) >= 2000:
            return dict(meta=meta, codes=codes, sr=sr, pk=pk), None


def main():
    tdivs = [float(x) for x in A.tdivs.split(",")]
    rows = []
    with connect(A.url, max_size=None, open_timeout=A.timeout) as ws:
        sets(ws, {"ch.0.vdiv": A.vdiv, "ch.0.coupling": "DC", "ch.0.on": True, "ch.0.offset": -A.level,
                  "trig.mode": "auto", "trig.source": 0, "trig.slope": "rise", "trig.level": A.level})
        send(ws, cmd="run")
        for tdiv in tdivs:
            stream = tdiv >= 5e-3
            for mode in ("normal", "peak"):
                sets(ws, {"tdiv": tdiv, "acq.mode": mode})
                send(ws, cmd="run")
                row = dict(tdiv=tdiv, kind="поток" if stream else "кадр", mode=mode, err=None)
                try:
                    if stream:
                        r, err = collect_stream(ws, tdiv, A.stream_s, A.timeout + A.stream_s, A.settle, mode)
                        if err:
                            row["err"] = err
                        else:
                            ch = r["meta"]["ch"][0]
                            row.update(stats(volts(r["codes"], ch), r["sr"], A.level, False))
                            row["sr"] = r["sr"]
                            if r["pk"]:
                                lo = min(p[0] for p in r["pk"])
                                hi = max(p[1] for p in r["pk"])
                                a, b = volts([lo, hi], ch)
                                row["hw"] = "%.3f..%.3f" % (a, b)
                            else:
                                row["hw"] = "-"
                    else:
                        fr, err = collect_frames(ws, tdiv, A.timeout, A.frames, A.settle)
                        if err:
                            row["err"] = err
                        else:
                            ss = [stats(volts(d, h["ch"][0]), h["sr"], A.level, mode == "peak") for h, d in fr]
                            wl = [s["w"] for s in ss if s["w"] is not None]
                            wm = [s["wmin"] for s in ss if s["wmin"] is not None]
                            row.update(vmin=min(s["vmin"] for s in ss), vmax=max(s["vmax"] for s in ss), n=ss[0]["n"],
                                       runs=sum(s["runs"] for s in ss), w=median(wl) if wl else None,
                                       wmin=min(wm) if wm else None, sr=fr[0][0]["sr"], hw="-")
                except Exception as e:
                    row["err"] = "ERROR %s: %s" % (type(e).__name__, e)
                rows.append(row)
        sets(ws, {"acq.mode": "normal"})
    hdr = "%-8s %-6s %-6s %9s %8s %8s %8s %9s %10s %6s  %s" % (
        "tdiv", "вид", "режим", "sr, S/s", "vmin", "vmax", "n", "ширина", "мин.шир.", "полоч", "HW мин..макс / ошибка")
    print(hdr + "\n" + "-" * len(hdr))
    for r in rows:
        if r["err"]:
            print("%-8g %-6s %-6s %s" % (r["tdiv"], r["kind"], r["mode"], r["err"]))
            continue
        fw = lambda x: "%.1f" % x if x is not None else "-"
        print("%-8g %-6s %-6s %9.4g %8.3f %8.3f %8d %9s %10s %6d  %s" % (
            r["tdiv"], r["kind"], r["mode"], r["sr"], r["vmin"], r["vmax"], r["n"], fw(r["w"]), fw(r["wmin"]), r["runs"], r["hw"]))
    print("\nширина, мин.шир. — мкс высокого уровня. Ожидание: vmin ~ 0, vmax ~ 1.9 В, ширина ~ %.0f мкс (1 кГц, 50%%); "
          "в режиме пик vmax не меньше, а vmin не больше, чем в обычном; мин.шир. << ширины = иглы/дребезг. "
          "В кадрах режима пик ширина считается по огибающей max пар (время пары = 2/sr): если она далека от %.0f — "
          "масштаб времени пар иной. В потоке колонка HW — min/max из трейлера ПЛИС (только при режиме пик)." % (HALF_US, HALF_US))
    return 1 if any(r["err"] for r in rows) else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
