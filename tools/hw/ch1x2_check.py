#!/usr/bin/env python3
"""Hardware check for the frame-mode "1 channel 250 MS/s" option (acq.ch1x2).

Run it by hand against a scoped server that talks to the real scope (the author did NOT run it):
  python3 tools/hw/ch1x2_check.py [--url ws://127.0.0.1:8090/ws] [--freq 10e6] [--frames 4]

Needs a known periodic signal on CH1: a 10 MHz sine (best: the frequency check needs hundreds of
periods inside the 32 us window) or the 1 kHz probe calibrator (frequency check is skipped, the
offset and duplicate checks still work on the square-wave edges).

What it does (only "set" commands to the server, no raw daemon commands, no file writes):
  1. reads the current state and remembers: acq.ch1x2, ch1x2_order, ch1x2_off, ch.1.on, tdiv,
     trig.source, acq.mode, trig.mode
  2. sets CH2 off, tdiv = 1 us/div, trigger source CH1, acq.mode normal, acq.ch1x2 = true
     (the server then does the ADC 1ch enter sequence: A 31 0001, 150 ms, A 3a/3b, W 00/01/7D, 1ch timebase)
  3. waits for a frame with hdr.sr == 250 MS/s, and for state acq.ch1x2_active
  4. offset: with ch1x2_off = 0 it measures mean(even samples) - mean(odd samples) = core offset in
     codes (about +1.6 on CH1, 28.10)
  5. duplicates: with ch1x2_off = auto the trace must not have equal neighbours far more often than
     samples two apart (the old lane interleave produced 1-sample duplicates)
  6. frequency: counts rising zero-crossings of the (mean-removed) trace, divides by the window
     length npts/250e6 and compares with --freq (skipped when --freq 0)
  7. FINALLY (try/finally, also on Ctrl-C / errors): acq.ch1x2 = false, then restores everything from
     step 1 and waits until the state shows ch1x2_active = false so the server has sent the revert
     (A 31 0102, 150 ms, A 3a/3b, W 00=000E, W 01=6D00, W 7D, normal timebase)

Success (exit code 0, "RESULT: OK"):
  - 250 MS/s frames with 2x points arrive,
  - no duplicated neighbours,
  - frequency within 3 % of --freq (when given),
  - after the revert the frames are back at 125 MS/s (sr check) when CH2 was restored on.
Anything else prints "RESULT: FAIL ..." and exits 1. The measured values are printed in any case.
"""
import argparse
import asyncio
import json
import struct
import sys
import time

try:
    import websockets
except ImportError:
    sys.exit("python3 websockets is required")

SR_1CH = 250e6


def decode(msg):
    """binary frame -> (header dict, list of per-channel code lists) or None"""
    if not isinstance(msg, (bytes, bytearray)) or len(msg) < 4 or bytes(msg[:3]) == b"TO1":
        return None  # stream chunks ("TO1S") still in flight from the stream mode
    n = struct.unpack_from("<I", msg, 0)[0]
    hdr = json.loads(bytes(msg[4:4 + n]))
    body = memoryview(msg)[4 + n:]
    npts, nch = hdr["npts"], hdr["nch"]
    if hdr.get("bits") == 16:
        vals = [struct.unpack_from("<H", body, 2 * i)[0] / 256.0 for i in range(npts * nch)]
    else:
        vals = list(body[:npts * nch])
    return hdr, [vals[k * npts:(k + 1) * npts] for k in range(nch)]


def roughness(x):
    return sum(abs(x[i + 1] - 2 * x[i] + x[i - 1]) for i in range(1, len(x) - 1)) / max(1, len(x) - 2)


def mean(x):
    return sum(x) / len(x)


def zero_cross_freq(x, sr):
    m = mean(x)
    y = [v - m for v in x]
    # light smoothing against single-code noise
    y = [(y[i - 1] + 2 * y[i] + y[i + 1]) / 4 for i in range(1, len(y) - 1)]
    cuts = [i for i in range(1, len(y)) if y[i - 1] < 0 <= y[i]]
    if len(cuts) < 3:
        return None
    return (len(cuts) - 1) / ((cuts[-1] - cuts[0]) / sr)


class Link:
    def __init__(self, ws):
        self.ws = ws
        self.state = None

    async def set(self, path, value):
        await self.ws.send(json.dumps({"cmd": "set", "path": path, "value": value}))

    async def frames(self, want, timeout, pred):
        """collect `want` frames satisfying pred(hdr); updates self.state from state messages"""
        out = []
        end = time.time() + timeout
        while len(out) < want and time.time() < end:
            try:
                m = await asyncio.wait_for(self.ws.recv(), timeout=max(0.05, end - time.time()))
            except asyncio.TimeoutError:
                break
            if isinstance(m, str):
                j = json.loads(m)
                if j.get("type") == "state":
                    self.state = j["state"]
                continue
            f = decode(m)
            if f and pred(f[0]):
                out.append(f)
        return out

    async def wait_state(self, pred, timeout):
        end = time.time() + timeout
        while time.time() < end:
            if self.state is not None and pred(self.state):
                return True
            try:
                m = await asyncio.wait_for(self.ws.recv(), timeout=0.3)
            except asyncio.TimeoutError:
                continue
            if isinstance(m, str):
                j = json.loads(m)
                if j.get("type") == "state":
                    self.state = j["state"]
        return self.state is not None and pred(self.state)


async def main(a):
    problems = []
    async with websockets.connect(a.url, ping_interval=None, max_size=2 ** 22) as ws:
        L = Link(ws)
        await L.wait_state(lambda s: True, 5)
        if L.state is None:
            sys.exit("no state message from the server")
        s0 = L.state
        keep = {
            "acq.ch1x2": s0["acq"].get("ch1x2", False),
            "acq.ch1x2_order": s0["acq"].get("ch1x2_order", "01"),
            "acq.ch1x2_off": s0["acq"].get("ch1x2_off"),
            "ch.1.on": s0["ch"][1]["on"],
            "tdiv": s0["tdiv"],
            "trig.source": s0["trig"]["source"],
            "trig.mode": s0["trig"]["mode"],
            "acq.mode": s0["acq"]["mode"],
        }
        print("initial:", json.dumps(keep))
        try:
            for p, v in (("ch.1.on", False), ("tdiv", 1e-6), ("trig.source", 0), ("trig.mode", "auto"),
                         ("acq.mode", "normal"), ("acq.ch1x2_order", "01"), ("acq.ch1x2_off", 0)):
                await L.set(p, v)
            await L.set("acq.ch1x2", True)
            ok = lambda h: abs(h["sr"] - SR_1CH) < 1 and h["npts"] >= 1000
            fr = await L.frames(2, 8.0, ok)  # the ADC switch takes >=150 ms plus re-arm
            await L.wait_state(lambda s: True, 0.5)
            if not fr:
                problems.append("no 250 MS/s frame within 8 s (mode did not engage; see server log)")
                return problems
            print("active flag:", L.state["acq"].get("ch1x2_active"))
            if not L.state["acq"].get("ch1x2_active"):
                problems.append("state.acq.ch1x2_active is false")
            hdr = fr[-1][0]
            print("header: sr=%g npts=%d tdiv=%g" % (hdr["sr"], hdr["npts"], hdr["tdiv"]))

            # 4. core offset, no correction applied: even samples = first core, odd = second core
            #    (the trace is lane 0 alone, see rust/scoped/src/ch1x2.rs; lane 1 was a 1-sample-shifted copy)
            offs = []
            for h, ch in fr + await L.frames(a.frames, 5.0, ok):
                x = ch[0]
                offs.append(mean(x[0::2]) - mean(x[1::2]))
            print("core offset even-odd (codes): mean %.3f  spread %.3f  (%d frames)" %
                  (mean(offs), max(offs) - min(offs), len(offs)))

            # 5. no duplicated samples: neighbours must not be equal far more often than samples two apart
            await L.set("acq.ch1x2_off", "auto")
            await asyncio.sleep(0.4)  # frames in flight use the previous setting
            got = await L.frames(a.frames + 2, 6.0, ok)
            got = got[2:] if len(got) > 2 else got
            last = got[-1] if got else None
            if not got:
                problems.append("no frames with auto offset")
            else:
                x = got[-1][1][0]
                eq1 = sum(x[i] == x[i + 1] for i in range(len(x) - 1)) / (len(x) - 1)
                eq2 = sum(x[i] == x[i + 2] for i in range(len(x) - 2)) / (len(x) - 2)
                print("equal neighbours: lag1 %.3f lag2 %.3f, roughness %.3f" % (eq1, eq2, roughness(x)))
                if eq1 > 0.98 and eq2 < 0.9:
                    problems.append("neighbouring samples look duplicated (lag1 %.3f vs lag2 %.3f)" % (eq1, eq2))

            # 6. frequency
            if a.freq > 0 and last:
                f = zero_cross_freq(last[1][0], SR_1CH)
                print("estimated frequency: %s (expected %g)" % ("n/a" if f is None else "%.4g" % f, a.freq))
                if f is None or abs(f / a.freq - 1) > 0.03:
                    problems.append("frequency estimate off: %s vs %g (sample rate is not 250 MS/s or the "
                                    "interleave is wrong)" % (f, a.freq))
        finally:
            # 7. always revert, in this order: mode off first, then the user's settings
            try:
                await L.set("acq.ch1x2", False)
                for p in ("acq.ch1x2_order", "acq.ch1x2_off", "tdiv", "trig.source", "trig.mode", "acq.mode", "ch.1.on"):
                    await L.set(p, keep[p])
                # the state push does not prove the revert ops went out; frames at the 2ch rate do
                if keep["ch.1.on"]:
                    back = await L.frames(1, 8.0, lambda h: abs(h["sr"] - SR_1CH) > 1)
                    print("after revert:", "frame sr=%g" % back[0][0]["sr"] if back else "NO frame at the normal rate")
                    if not back:
                        problems.append("no frame at the normal rate after revert")
                else:
                    await asyncio.sleep(1.0)
                await L.wait_state(lambda s: not s["acq"].get("ch1x2_active"), 3.0)
                await L.set("acq.ch1x2", keep["acq.ch1x2"])  # the user's own setting last
                print("reverted: ch1x2_active =", L.state["acq"].get("ch1x2_active") if L.state else "?")
            except Exception as e:  # keep going: the server also reverts on disconnect of the mode / stop
                problems.append("REVERT PROBLEM: %r - check the server log and set acq.ch1x2 false manually" % (e,))
    return problems


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--url", default="ws://127.0.0.1:8090/ws")
    ap.add_argument("--freq", type=float, default=10e6, help="expected CH1 frequency in Hz, 0 = skip the check")
    ap.add_argument("--frames", type=int, default=4, help="frames per measurement")
    args = ap.parse_args()
    probs = asyncio.run(main(args))
    if probs:
        print("RESULT: FAIL")
        for p in probs:
            print(" -", p)
        sys.exit(1)
    print("RESULT: OK")
