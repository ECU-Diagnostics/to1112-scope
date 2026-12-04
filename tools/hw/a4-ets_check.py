#!/usr/bin/env python3
"""ETS precondition check (READ-ONLY: no register writes, no commands sent, only receives frames).
Feed a repetitive signal (ideally 5-30 MHz sine/square, trigger source = CH1, rising edge, tdiv <= 200 ns/div so
frames are short, mode normal/auto) and run:  python3 tools/hw/a4-ets_check.py [ws://127.0.0.1:8090/ws] [N=200]
It collects N frames and, for each, finds the linear crossing of the mid level (mid of min/max of the frame)
nearest to trig_pos*npts.  Prints the offset (samples) distribution and the fractional-phase histogram.
SUCCESS: >=90% of frames have a crossing within +-3 samples of trig_pos*npts (constant bias is fine), AND the
fractional part of the crossing position is roughly uniform over 0..1 (all 10 bins populated).
If fractions pile up in one bin the signal is locked to the sample clock (no phase jitter): ETS cannot fill the
fine grid - use a signal that is not synchronous with the 125 MHz clock."""
import asyncio, json, struct, sys, websockets

URL = sys.argv[1] if len(sys.argv) > 1 else 'ws://127.0.0.1:8090/ws'
N = int(sys.argv[2]) if len(sys.argv) > 2 else 200


def decode(b):
    L = struct.unpack_from('<I', b, 0)[0]
    h = json.loads(b[4:4 + L]); off = 4 + L
    nch = h.get('nch') or len(h['ch']); n = h['npts']
    if h.get('bits') == 16:
        d = [x / 256 for x in struct.unpack_from('<%dH' % (nch * n), b, off)]
    else:
        d = list(b[off:off + nch * n])
    return h, nch, n, d


async def main():
    offs, fr = [], []
    async with websockets.connect(URL, ping_interval=None, max_size=1 << 20) as ws:
        while len(offs) < N:
            m = await asyncio.wait_for(ws.recv(), 10)
            if isinstance(m, str):
                continue
            h, nch, n, d = decode(m)
            if h.get('roll'):
                print('roll frame: use tdiv < 100 ms/div'); return
            x = d[0:n]                                   # CH1; change here if the signal is on CH2
            lvl = (max(x) + min(x)) / 2
            t = (h.get('trig_pos') if h.get('trig_pos') is not None else 0.5) * n
            best = None
            for j in range(max(0, int(t) - 8), min(n - 1, int(t) + 8)):
                if x[j] < lvl <= x[j + 1]:               # rising only
                    c = j + (lvl - x[j]) / (x[j + 1] - x[j])
                    if best is None or abs(c - t) < abs(best - t):
                        best = c
            if best is None:
                offs.append(None); continue
            offs.append(best - t); fr.append(best % 1.0)
    ok = [o for o in offs if o is not None]
    near = [o for o in ok if abs(o) <= 3]
    print('frames %d, with crossing %d, within +-3 samples of trig_pos: %d (%.0f%%)' % (len(offs), len(ok), len(near), 100.0 * len(near) / len(offs)))
    if near:
        print('offset mean %.2f min %.2f max %.2f samples' % (sum(near) / len(near), min(near), max(near)))
    hist = [0] * 10
    for f in fr:
        hist[min(9, int(f * 10))] += 1
    print('fraction histogram (10 bins):', hist)
    print('PASS' if len(near) >= 0.9 * len(offs) and min(hist) > 0 else 'CHECK (see docstring)')


asyncio.run(main())
