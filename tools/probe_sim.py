#!/usr/bin/env python3
"""A stand-in for the ESP32 probe, for the bench.  Speaks the UDP protocol of rust/scoped/src/probe.rs with a clock of its own (offset,
drift), a Wi-Fi of its own (delay, loss) and takes the pulses from the live stream, every N-th missing-tooth gap of CH1.  Each event has a
PC time known here, and after the run a line through the whole stream says which sample that time really was: a better truth than any
line of the moment, the server's or our own.  A pause cuts the stream into pieces with a line each.

It proves the path from a foreign clock to a sample index.  It cannot prove the constant part of the delay between the ADC and t_end:
it measures sample time from the same t_end the server uses.  Only a real ESP with one signal on it and on a channel shows that."""
import argparse, asyncio, collections, json, math, random, socket, struct, time
from websockets.asyncio.client import connect

ap = argparse.ArgumentParser()
ap.add_argument('--host', default='127.0.0.1')
ap.add_argument('--port', type=int, default=8090, help='scoped HTTP port; the probe is one above')
ap.add_argument('--dur', type=float, default=30)
ap.add_argument('--ppm', type=float, default=30, help='ESP clock drift')
ap.add_argument('--jitter', type=float, default=5, help='mean Wi-Fi delay each way, ms')
ap.add_argument('--loss', type=float, default=0.1, help='share of lost packets')
ap.add_argument('--every', type=int, default=2, help='an event on every N-th gap: 2 = once a cycle')
ap.add_argument('--skew-ms', type=float, default=0, help='constant error of the ESP times, for the Align button')
ap.add_argument('--repeat', type=int, default=4, help='recent events resent in each packet')
ap.add_argument('--track', action='store_true', help='also send a slow track on input 0')
ap.add_argument('--dump', help='file for one line per event: time since the piece of stream began, the piece, error in ms')
A = ap.parse_args()

T0 = time.time()
STEP = 0.005                               # s: a step of the line, as in probe.rs
OFFSET = random.uniform(1, 3)              # just booted: the server sees the timer go back and forgets the last run


def esp_us(t):
    """the ESP timer at PC time t"""
    return int((t - T0 + OFFSET) * (1 + A.ppm * 1e-6) * 1e6)


class Wifi(asyncio.DatagramProtocol):
    def __init__(self, loop):
        self.loop, self.tx = loop, None

    def connection_made(self, tx):
        self.tx = tx

    def delay(self):
        return (0.05 if random.random() < 0.01 else random.expovariate(1 / (A.jitter * 1e-3)))

    def send(self, b):
        if random.random() >= A.loss:
            self.loop.call_later(self.delay(), self.tx.sendto, b)

    def datagram_received(self, b, addr):
        if len(b) >= 16 and b[:3] == b'TP\x02' and random.random() >= A.loss:
            self.loop.call_later(self.delay(), self.pong, b)

    def pong(self, b):
        seq, t1 = struct.unpack_from('<Id', b, 4)
        t2 = esp_us(time.time())
        self.send(b'TP\x03\0' + struct.pack('<IdQQ', seq, t1, t2, t2 + 40))

    def error_received(self, exc):
        pass


class Clock:
    """sample index to PC time: the lower envelope of t_end against the index, a line over the last 20 s"""

    class Whole:
        """the same over a whole segment, asked after the run"""

        def __init__(self, sr, t):
            self.sr, self.t0, self.last, self.sec = sr, t, t, {}

        def add(self, x, t):
            s, y = int(x), t - x
            self.last = t
            if s not in self.sec or y < self.sec[s][1]:
                self.sec[s] = (x, y)

        def parts(self):
            """a re-arm loses time and keeps the index: no one line goes through it"""
            out = [[]]
            for v in sorted(self.sec.values()):
                if out[-1] and abs(v[1] - out[-1][-1][1]) > STEP:
                    out.append([])
                out[-1].append(v)
            return out

        def index_at(self, t):
            all_ = self.parts()
            p = all_[0]
            for q in all_[1:]:
                if t >= q[0][0] + q[0][1]:
                    p = q
                elif t > p[-1][0] + p[-1][1]:
                    return None                  # between the last point before a step and the first after it: no truth here
            n = len(p)
            mx = sum(v[0] for v in p) / n
            my = sum(v[1] for v in p) / n
            sxx = sum((v[0] - mx) ** 2 for v in p)
            b = sum((v[0] - mx) * (v[1] - my) for v in p) / sxx if sxx else 0.0
            return mx + (t - mx - my) / (1 + b)

    def __init__(self):
        self.pts, self.sec, self.low = collections.deque(maxlen=20), None, math.inf
        self.x0 = self.a = self.b = None

    def add(self, x, t):
        y = t - x
        if self.x0 is None:
            self.x0, self.a, self.b = x, y, 0.0
        s = int(x)
        if s != self.sec:
            if self.sec is not None:
                self.pts.append((self.lowx, self.low))
                self.fit()
            self.sec, self.low = s, math.inf
        if y < self.low:
            self.low, self.lowx = y, x

    def fit(self):
        if len(self.pts) < 2:
            self.x0, self.a, self.b = self.pts[-1][0], self.pts[-1][1], 0.0
            return
        n = len(self.pts)
        mx = sum(p[0] for p in self.pts) / n
        my = sum(p[1] for p in self.pts) / n
        sxx = sum((p[0] - mx) ** 2 for p in self.pts)
        sxy = sum((p[0] - mx) * (p[1] - my) for p in self.pts)
        self.x0, self.a, self.b = mx, my, sxy / sxx if sxx else 0.0

    def at(self, x):
        return x + self.a + self.b * (x - self.x0)


class Gaps:
    """rising edges of CH1 across chunks; a period well over the usual one is the gap of the wheel"""

    def __init__(self):
        self.reset()

    def reset(self):
        self.last, self.per = None, collections.deque(maxlen=32)
        self.edges = self.gaps = 0

    def feed(self, idx, x):
        lo, hi = min(x), max(x)
        if hi - lo < 16:
            return []
        low = bytes(0 if v < (lo + hi) // 2 else 1 for v in range(256))
        s, out, p = x.translate(low), [], 0
        while True:
            p = s.find(b'\0\1', p)
            if p < 0:
                return out
            i, p = idx + p + 1, p + 1
            if self.last is None:
                self.last = i
                continue
            d = i - self.last
            m = sorted(self.per)[len(self.per) // 2] if len(self.per) >= 8 else 0
            if m and d < m / 4:
                continue
            self.last = i
            self.edges += 1
            if m and d > 1.7 * m:
                self.gaps += 1
                out.append(i)
            else:
                self.per.append(d)


async def main():
    loop = asyncio.get_running_loop()
    tx, wifi = await loop.create_datagram_endpoint(lambda: Wifi(loop), remote_addr=(A.host, A.port + 1), family=socket.AF_INET)
    clock, gaps, recent, truth = Clock(), Gaps(), collections.deque(maxlen=max(1, A.repeat)), {}
    seq, seg, errs, dup, sr, chunks = 0, None, [], 0, 0.0, 0     # sr: fixed at the first chunk, it is a scale for the line, the header's one is an estimate of each chunk
    seen, info, warm, segs, got, piece, nxt = set(), {}, 300, {}, [], 0, None

    async def hello():
        t = 0
        while True:
            wifi.send(b'TP\x01\0' + struct.pack('<IHh', int(time.time() - T0 + OFFSET), 3910, -58))
            await asyncio.sleep(1)
            t += 1

    async def track():
        i = 0
        while True:
            t0 = esp_us(time.time())
            v = [int(1500 + 800 * math.sin(2 * math.pi * 3 * (i + k) * 0.005)) for k in range(10)]
            wifi.send(struct.pack('<2sBBHIQ', b'TP', 5, 0, 10, 5000, t0) + struct.pack('<10H', *v))
            i += 10
            await asyncio.sleep(0.05)

    tasks = [asyncio.create_task(hello())] + ([asyncio.create_task(track())] if A.track else [])
    await asyncio.sleep(0.1)
    async with connect(f'ws://{A.host}:{A.port}/ws', max_size=None, additional_headers={'Origin': f'http://{A.host}:{A.port}'}) as ws:
        end = time.time() + A.dur
        while time.time() < end:
            try:
                m = await asyncio.wait_for(ws.recv(), 3)
            except asyncio.TimeoutError:
                print('нет данных: поток не идёт (нужны run и развёртка от 5 мс/дел)')
                break
            if isinstance(m, str):
                j = json.loads(m)
                if j.get('type') != 'probe':
                    continue
                if 'info' in j:
                    info = j['info']
                    continue
                for idx, ch, val in j.get('ev', []):
                    if val in seen:
                        dup += 1
                        continue
                    seen.add(val)
                    if val in truth:
                        got.append((*truth[val], idx))
                continue
            if len(m) < 40 or m[:4] != b'TO1S':
                continue
            idx, sg, n = struct.unpack_from('<QII', m, 4)
            rate, t_end = struct.unpack_from('<dd', m, 24)
            if sg != seg:
                seg, sr, warm = sg, rate, chunks + 300
                gaps.reset()
                clock = Clock()
                nxt = None
            if idx != nxt:                       # a pause inside a segment is a step in the line as well
                piece += 1
                segs[piece] = Clock.Whole(sr, t_end)
            nxt = idx + n
            chunks += 1
            clock.add((idx + n) / sr, t_end)
            segs[piece].add((idx + n) / sr, t_end)
            if chunks < warm:                    # 3 s for our own line, the truth is worthless before that
                gaps.feed(idx, m[40:40 + n])
                continue
            for i in gaps.feed(idx, m[40:40 + n]):
                if gaps.gaps % A.every:
                    continue
                t = clock.at(i / sr)
                t_us = esp_us(t) - int(A.skew_ms * 1e3)
                truth[seq % 65536] = (piece, t)
                recent.append(struct.pack('<QBBH', t_us, 0, 0, seq % 65536))
                first = seq - len(recent) + 1
                seq += 1
                wifi.send(b'TP\x04' + bytes([len(recent)]) + struct.pack('<I', first) + b''.join(recent))
    for t in tasks:
        t.cancel()
    tx.close()
    early = []
    dump = open(A.dump, 'w') if A.dump else None
    skipped = 0
    for s, t, idx in got:
        w = segs[s]
        at = w.index_at(t)
        if at is None:
            skipped += 1
            continue
        err = (idx / w.sr - at) * 1e3
        (early if t - w.t0 < 8 else errs).append(err)
        if dump:
            print(f'{t - w.t0:.3f} {s} {err:.3f}', file=dump)
    errs.sort()
    early.sort()
    print(f'зубьев {gaps.edges}, пропусков {gaps.gaps}, меток послано {seq}, дошло {len(errs)}, повторов отброшено {dup}')
    print('сервер:', json.dumps(info, ensure_ascii=False))
    print('куски потока:', ' '.join(f'{(w.last - w.t0):.1f}' for w in segs.values()), 'с; ступеней', sum(len(w.parts()) - 1 for w in segs.values()), '; меток на ступени без истины', skipped)
    for name, e in (('установившаяся', errs), ('первые 8 с после пуска', early)):
        if e:
            c = e[len(e) // 2]
            dev = sorted(abs(v - c) for v in e)
            p = lambda f: dev[min(len(dev) - 1, int(f * len(dev)))]
            print(f'{name}: меток {len(e)}, постоянная {c:+.3f} мс; разброс вокруг неё медиана {p(.5):.3f}, p90 {p(.9):.3f}, p99 {p(.99):.3f}, макс {dev[-1]:.3f} мс')


asyncio.run(main())
