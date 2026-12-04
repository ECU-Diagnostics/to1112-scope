#!/usr/bin/env python3
"""WebSocket protocol tests for scoped.py --mock (docs/API.md). No hardware.

Run:  python3 server/test_scoped.py      (or: pytest server/test_scoped.py)
Starts its own server on port 8191 (never 8090 = the live page).
"""
import asyncio
import json
import os
import socket
import struct
import types
import urllib.request
import subprocess
import sys
import time

import websockets

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
PORT = 8191
URL = "ws://127.0.0.1:%d/ws" % PORT


# SCOPED_BIN=path runs the Rust binary instead of scoped.py
SERVER_CMD = [os.environ["SCOPED_BIN"]] if os.environ.get("SCOPED_BIN") else [sys.executable, os.path.join(HERE, "scoped.py")]

# stream rates: Rust server = stream::DUAL_SR 800e3 at every tdiv (mock ring runs 2x nominal);
# the old scoped.py derives them from tdiv (0.05 s/div -> 8 kS/s nominal = measured since the G step fix 06412ea)
RUST = bool(os.environ.get("SCOPED_BIN"))
SR50_NOM, SR50_MEAS, SR100_NOM = (400000.0, 800000.0, 400000.0) if RUST else (8000.0, 8000.0, 4000.0)


class Server:
    def __enter__(self):
        try:
            socket.create_connection(("127.0.0.1", PORT), 0.2).close()
            raise RuntimeError("port %d already in use (stale server?)" % PORT)
        except OSError:
            pass
        self.p = subprocess.Popen(SERVER_CMD + ["--mock",
                                   "--host", "127.0.0.1", "--port", str(PORT)],
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(100):
            try:
                socket.create_connection(("127.0.0.1", PORT), 0.2).close()
                return self
            except OSError:
                time.sleep(0.1)
        raise RuntimeError("server did not start")

    def __exit__(self, *a):
        self.p.terminate()
        try:
            self.p.wait(5)
        except subprocess.TimeoutExpired:
            self.p.kill()


SHDR = struct.Struct("<4sQIIBBBBdd")


def parse_chunk(b):
    magic, index, seg, n, flags, nch, src, _, sr, t_end = SHDR.unpack_from(b)
    assert magic == b"TO1S" and nch == 2, magic
    body = b[SHDR.size:]
    assert len(body) == 2 * n, (len(body), n)
    return {"index": index, "seg": seg, "n": n, "flags": flags, "src": src, "sr": sr,
            "t_end": t_end, "c1": body[:n], "c2": body[n:]}


def parse(b):
    (n,) = struct.unpack_from("<I", b)
    h = json.loads(b[4:4 + n])
    body = b[4 + n:]
    if h.get("bits") == 16:      # Rust server avg/peak: u16 LE fixed point (code*256)
        assert len(body) == 2 * h["nch"] * h["npts"], (len(body), h["nch"], h["npts"])
        body = [v / 256.0 for v in struct.unpack("<%dH" % (len(body) // 2), body)]
    assert len(body) == h["nch"] * h["npts"], (len(body), h["nch"], h["npts"])
    return h, body


class Cli:
    async def __aenter__(self):
        self.ws = await websockets.connect(URL, max_size=None)
        self.state = None
        self.frames = []
        self.chunks = []
        self.texts = []
        # first text messages: state (+status)
        while self.state is None:
            m = await asyncio.wait_for(self.ws.recv(), 5)
            self._take(m)
        return self

    async def __aexit__(self, *a):
        await self.ws.close()

    def _take(self, m):
        if isinstance(m, bytes) and m[:4] == b"TO1S":
            self.chunks.append(parse_chunk(m))
            return "chunk"
        if isinstance(m, bytes):
            self.frames.append(parse(m))
            return "frame"
        j = json.loads(m)
        self.texts.append(j)
        if j.get("type") == "state":
            self.state = j["state"]
        return j.get("type")

    async def send(self, **kw):
        await self.ws.send(json.dumps(kw))

    async def set(self, path, value):
        await self.send(cmd="set", path=path, value=value)

    async def until(self, pred, timeout=6.0):
        """Consume messages until pred(kind, self) is true."""
        end = time.time() + timeout
        while time.time() < end:
            m = await asyncio.wait_for(self.ws.recv(), max(0.05, end - time.time()))
            k = self._take(m)
            if pred(k):
                return
        raise AssertionError("timeout")

    async def state_after(self, path, value):
        await self.set(path, value)
        n = len([t for t in self.texts if t.get("type") == "state"])
        await self.until(lambda k: k == "state" and
                         len([t for t in self.texts if t.get("type") == "state"]) > n)
        return self.state

    async def fresh_frame(self, pred=lambda h: True, timeout=6.0):
        """Next frame whose header satisfies pred."""
        res = []

        def p(k):
            if k == "frame" and pred(self.frames[-1][0]):
                res.append(self.frames[-1])
                return True
        await self.until(p, timeout)
        return res[0]

    async def error_after(self, **cmd):
        await self.send(**cmd)
        await self.until(lambda k: k == "error")
        return self.texts[-1]["msg"]


async def drain(c, quiet=0.4):
    """Consume messages until nothing arrives for `quiet` s (flushes in-flight frames)."""
    while True:
        try:
            c._take(await asyncio.wait_for(c.ws.recv(), quiet))
        except asyncio.TimeoutError:
            c.frames.clear()
            return


def run(coro):
    return asyncio.run(coro)


def volts(h, body, ch):
    n = h["npts"]
    c = h["ch"][ch]
    return [(s - c["zero"]) / c["cpd"] * c["vdiv"] for s in body[ch * n:(ch + 1) * n]]


# ------------------------------------------------------------------ tests
def test_connect_state_and_frame():
    async def t(c):
        s = c.state
        for k in ("tdiv", "ch", "trig", "acq", "run"):
            assert k in s
        assert len(s["ch"]) == 2
        h, body = await c.fresh_frame()
        assert h["nch"] == 2 and h["npts"] == 4000 and len(body) == 8000
        for k in ("seq", "sr", "triggered", "t", "age_ms", "ch", "tdiv", "trig_pos"):
            assert k in h
        assert len(h["ch"]) == 2 and all(k in h["ch"][0] for k in ("zero", "cpd", "vdiv", "on"))
    with Server():
        async def go():
            async with Cli() as c:
                await t(c)
        run(go())


def test_all_state_paths():
    cases = [("tdiv", 1e-3, lambda s: s["tdiv"] == 1e-3),
             ("tdiv", 7e-6, lambda s: s["tdiv"] in (5e-6, 1e-5)),   # snapped to 1-2-5
             ("ch.0.vdiv", 0.5, lambda s: s["ch"][0]["vdiv"] == 0.5),
             ("ch.1.vdiv", 0.002, lambda s: s["ch"][1]["vdiv"] == 0.002),
             ("ch.0.coupling", "AC", lambda s: s["ch"][0]["coupling"] == "AC"),
             ("ch.1.coupling", "GND", lambda s: s["ch"][1]["coupling"] == "GND"),
             ("ch.0.bwlimit", True, lambda s: s["ch"][0]["bwlimit"] is True),
             ("ch.1.on", False, lambda s: s["ch"][1]["on"] is False),
             ("ch.0.offset", 0.5, lambda s: s["ch"][0]["offset"] == 0.5),
             ("ch.1.probe", 10, lambda s: s["ch"][1]["probe"] == 10),
             ("ch.1.probe", 1, lambda s: s["ch"][1]["probe"] == 1),
             ("ch.1.vdiv", 1.0, lambda s: s["ch"][1]["vdiv"] == 1.0),
             ("trig.mode", "normal", lambda s: s["trig"]["mode"] == "normal"),
             ("trig.source", 1, lambda s: s["trig"]["source"] == 1),
             ("trig.slope", "fall", lambda s: s["trig"]["slope"] == "fall"),
             ("trig.level", 0.25, lambda s: s["trig"]["level"] == 0.25),
             ("trig.pos", 0.25, lambda s: s["trig"]["pos"] == 0.25),
             ("acq.mode", "peak", lambda s: s["acq"]["mode"] == "peak"),
             ("acq.mode", "avg", lambda s: s["acq"]["mode"] == "avg"),
             ("acq.mode", "normal", lambda s: s["acq"]["mode"] == "normal"),
             ("run", False, lambda s: s["run"] is False),
             ("run", True, lambda s: s["run"] is True)]

    async def go():
        async with Cli() as c:
            for path, val, ok in cases:
                s = await c.state_after(path, val)
                assert ok(s), (path, val, s)
    with Server():
        run(go())


def test_bad_values_rejected():
    async def go():
        async with Cli() as c:
            for path, val in [("tdiv", -1), ("tdiv", "x"), ("ch.2.vdiv", 1), ("ch.0.coupling", "XX"),
                              ("ch.0.probe", 3), ("trig.mode", "bogus"), ("trig.source", 5),
                              ("acq.mode", "zzz"), ("run", 1), ("nope", 1), ("ch.0.on", "yes")]:
                m = await c.error_after(cmd="set", path=path, value=val)
                assert m, (path, val)
            await c.ws.send("not json")
            await c.until(lambda k: k == "error")
            m = await c.error_after(cmd="frobnicate")
            assert "unknown" in m
        # still alive afterwards
            await c.fresh_frame()
    with Server():
        run(go())


def test_vdiv_scales_header_and_signal():
    async def go():
        async with Cli() as c:
            await c.set("trig.mode", "auto")
            await c.set("ch.0.vdiv", 1.0)
            h, b = await c.fresh_frame(lambda h: h["ch"][0]["vdiv"] == 1.0)
            v = volts(h, b, 0)
            assert 1.7 < max(v) < 2.4 and -0.4 < min(v) < 0.3, (min(v), max(v))   # 0..2 V square
            await c.set("ch.0.vdiv", 0.2)
            h, b = await c.fresh_frame(lambda h: h["ch"][0]["vdiv"] == 0.2)
            v = volts(h, b, 0)
            assert max(v) > 1.5 or max(b[:4000]) == 255        # either right volts or clipped
            # coupling AC removes the DC component
            await c.set("ch.0.vdiv", 1.0)
            await c.set("ch.0.coupling", "AC")
            h, b = await c.fresh_frame(lambda h: True)
            h, b = await c.fresh_frame(lambda h: True)
            v = volts(h, b, 0)
            assert abs(sum(v) / len(v)) < 0.6, sum(v) / len(v)
            # GND: flat near 0
            await c.set("ch.0.coupling", "GND")
            for _ in range(3):
                h, b = await c.fresh_frame()
            v = volts(h, b, 0)
            assert max(v) - min(v) < 0.2
    with Server():
        run(go())


def test_channel_off_flag_and_probe():
    async def go():
        async with Cli() as c:
            await c.set("ch.1.on", False)
            h, _ = await c.fresh_frame(lambda h: not h["ch"][1]["on"])
            assert h["ch"][0]["on"] is True
            await c.set("ch.0.probe", 10)
            s = c.state
            h, _ = await c.fresh_frame(lambda h: h["ch"][0]["vdiv"] >= 10)
            assert abs(h["ch"][0]["vdiv"] - 10.0) < 1e-9 or h["ch"][0]["vdiv"] > 1
    with Server():
        run(go())


def test_timebase_sr():
    async def go():
        async with Cli() as c:
            for tdiv in (1e-6, 1e-4, 2e-3):
                await c.set("tdiv", tdiv)
                h, _ = await c.fresh_frame(lambda h: h["tdiv"] == tdiv)
                exp = min(400 / tdiv, 125e6)
                assert abs(h["sr"] - exp) / exp < 0.02, (tdiv, h["sr"], exp)
    with Server():
        run(go())


def test_trigger_slope_level_and_modes():
    async def go():
        async with Cli() as c:
            await c.set("tdiv", 2e-4)
            await c.set("trig.source", 1)          # 3.3 kHz sine, +-0.75 V
            await c.set("trig.level", 0.0)
            await c.set("trig.slope", "rise")
            await c.set("trig.mode", "normal")
            await c.set("ch.1.vdiv", 0.2)
            h, b = await c.fresh_frame(lambda h: h["triggered"] and h["ch"][1]["vdiv"] == 0.2)
            v = volts(h, b, 1)
            i = int(h["trig_pos"] * h["npts"])
            assert v[i - 20] < v[i + 20], "rising slope expected at trigger point"
            await c.set("trig.slope", "fall")
            h, b = await c.fresh_frame(lambda h: h["triggered"])
            h, b = await c.fresh_frame(lambda h: h["triggered"])
            v = volts(h, b, 1)
            i = int(h["trig_pos"] * h["npts"])
            assert v[i - 20] > v[i + 20], "falling slope expected"
            # level above signal amplitude: normal mode sends no frames
            await c.set("trig.level", 1.9)
            await drain(c)
            try:
                await c.until(lambda k: k == "frame", 1.0)
                raise AssertionError("normal mode must not emit untriggered frames")
            except (AssertionError, asyncio.TimeoutError) as e:
                if isinstance(e, AssertionError) and "normal mode" in str(e):
                    raise
            # auto mode: free-running frames flagged not triggered
            await c.set("trig.mode", "auto")
            h, _ = await c.fresh_frame(lambda h: not h["triggered"])
    with Server():
        run(go())


def test_trig_pos():
    async def go():
        async with Cli() as c:
            await c.set("trig.pos", 0.25)
            h, _ = await c.fresh_frame(lambda h: abs(h["trig_pos"] - 0.25) < 1e-6)
    with Server():
        run(go())


def test_run_stop_single():
    async def go():
        async with Cli() as c:
            await c.fresh_frame()
            await c.send(cmd="stop")
            await c.until(lambda k: k == "state" and c.state["run"] is False)
            await drain(c)
            try:
                await c.until(lambda k: k == "frame", 0.8)
                raise AssertionError("frames while stopped")
            except asyncio.TimeoutError:
                pass
            await c.send(cmd="run")
            await c.until(lambda k: k == "state" and c.state["run"] is True)
            await c.fresh_frame()
            # single: exactly one triggered frame, then stopped
            await c.send(cmd="single")
            await c.until(lambda k: k == "state" and c.state["trig"]["mode"] == "single")
            c.frames.clear()
            await c.until(lambda k: k == "state" and c.state["run"] is False, 8)
            await asyncio.sleep(0.6)
            while True:
                try:
                    await c.until(lambda k: False, 0.5)
                except (AssertionError, asyncio.TimeoutError):
                    break
            assert len(c.frames) == 1, len(c.frames)
            assert c.frames[0][0]["triggered"]
    with Server():
        run(go())


def test_set_run_path_and_single_mode_path():
    async def go():
        async with Cli() as c:
            await c.state_after("run", False)
            await c.state_after("run", True)
            await c.set("trig.mode", "single")
            await c.until(lambda k: k == "state" and c.state["run"] is False, 8)
            assert len(c.frames) >= 1
    with Server():
        run(go())


def test_autoset():
    async def go():
        async with Cli() as c:
            await c.set("tdiv", 5e-3)
            await c.set("ch.0.vdiv", 10.0)
            await c.set("ch.1.vdiv", 10.0)
            await c.send(cmd="autoset")
            await c.until(lambda k: k == "state", 15)
            while True:                    # until the state stops changing
                try:
                    await c.until(lambda k: k == "state", 2.0)
                except (AssertionError, asyncio.TimeoutError):
                    break
            s = c.state
            assert s["ch"][0]["vdiv"] <= 1.0, s
            assert s["tdiv"] <= 2e-3, s["tdiv"]
            assert s["trig"]["mode"] == "auto" and s["run"] is True
    with Server():
        run(go())


def test_raw():
    async def go():
        async with Cli() as c:
            await c.send(cmd="raw", c="R 0d")
            await c.until(lambda k: k == "raw")
            r = c.texts[-1]
            assert r["c"] == "R 0d" and "r" in r
            m = await c.error_after(cmd="raw", c=5)
            assert "raw" in m
    with Server():
        run(go())


def test_state_broadcast_to_other_clients():
    async def go():
        async with Cli() as a, Cli() as b:
            await a.set("tdiv", 5e-4)
            await b.until(lambda k: k == "state" and b.state["tdiv"] == 5e-4)
            # late joiner sees the current state
            async with Cli() as c:
                assert c.state["tdiv"] == 5e-4
    with Server():
        run(go())


def test_backpressure_newest_frame_and_slow_client():
    """A client that stops reading must not stall others, and sees only fresh frames."""
    async def go():
        async with Cli() as fast:
            slow = await websockets.connect(URL, max_size=None)
            await slow.recv()          # state, then never read again
            t0 = time.time()
            n = 0
            seqs = []
            while time.time() - t0 < 2.5:
                m = await asyncio.wait_for(fast.ws.recv(), 3)
                if isinstance(m, bytes):
                    n += 1
                    seqs.append(parse(m)[0]["seq"])
            assert n > 20, "fast client starved by a stalled client: %d frames" % n
            # now the slow client reads: it must get the newest frames (small age, no queue)
            ages = []
            last = None
            for _ in range(40):
                try:
                    m = await asyncio.wait_for(slow.recv(), 0.3)
                except asyncio.TimeoutError:
                    break
                if isinstance(m, bytes):
                    ages.append(parse(m)[0]["age_ms"])
                    last = parse(m)[0]["seq"]
            # at most a few buffered frames (kernel send buffer), never the whole backlog
            assert len(ages) < 0.5 * len(seqs) + 5, (len(ages), len(seqs))
            await slow.close()
    with Server():
        run(go())


def test_slow_reader_gets_latest():
    """Client opted into acks (max 2 in flight) and acks slowly: frames are dropped, none are stale."""
    async def go():
        async with Cli() as c:
            await c.send(cmd="ack", seq=-1)
            seqs, ages = [], []
            for _ in range(8):
                h, _ = await c.fresh_frame()
                seqs.append(h["seq"])
                ages.append(h["age_ms"])
                await asyncio.sleep(0.25)
                await c.send(cmd="ack", seq=h["seq"])
            assert seqs[-1] - seqs[0] > 8, seqs      # dropped in between
            assert max(ages[1:]) < 300, ages         # but not stale
    with Server():
        run(go())


def test_calib_meta_and_date():
    if not os.environ.get("SCOPED_BIN"):
        return                      # get_calib / calib_meta exist only in the Rust server
    async def go():
        async with Cli() as c:
            assert c.state is not None
            await c.send(cmd="get_calib")
            await c.until(lambda k: k == "calib")
            await c.send(cmd="calib", ch=0, range="1V", zero=127.5, cpd=24.5, src="interp")
            await c.send(cmd="calib_meta", meta={"date": "2026-10-28T12:00:00"}, cores=[{"k": 4, "off": [0, 0, 0, 0]}, None])
            await c.until(lambda k: k == "calib" and "meta" in c.texts[-1]["calib"])
            cal = [t for t in c.texts if t.get("type") == "calib"][-1]["calib"]
            assert cal["ch"][0]["1V"]["cpd"] == 24.5 and cal["ch"][0]["1V"]["src"] == "interp"
            assert cal["meta"]["date"].startswith("2026-10-28") and cal["ch"][0]["cores"]["k"] == 4
    with Server():
        run(go())


def test_modes_peak_avg():
    async def go():
        async with Cli() as c:
            for m in ("peak", "avg"):
                await c.set("acq.mode", m)
                h, b = await c.fresh_frame(lambda h: h.get("acq") == m)
                assert h["npts"] == 4000 and len(b) == 8000
            await c.set("acq.mode", "normal")
            await c.fresh_frame(lambda h: h.get("acq") == "normal")
    with Server():
        run(go())


# --------------------------------------------------------------- stream mode
def _stream_texts(c):
    return [t for t in c.texts if t.get("type") == "stream"]


async def _collect(c, secs):
    end = time.time() + secs
    while time.time() < end:
        try:
            c._take(await asyncio.wait_for(c.ws.recv(), max(0.05, end - time.time())))
        except asyncio.TimeoutError:
            break


def test_stream_chunks_and_rate():
    async def go():
        async with Cli() as c:
            await c.set("tdiv", 0.05)             # >= STREAM_TDIV -> stream
            await c.until(lambda k: k == "chunk")
            c.chunks.clear(); c.frames.clear()
            await _collect(c, 3.0)
            assert not c.frames, "frames must not be sent in stream mode"
            meta = _stream_texts(c)[-1]
            assert meta["tdiv"] == 0.05 and meta["nch"] == 2 and len(meta["ch"]) == 2
            assert abs(meta["sr_nominal"] - SR50_NOM) < 1
            ch = c.chunks
            assert len(ch) > 20, len(ch)
            for a, b in zip(ch, ch[1:]):                # contiguous, one segment, no gaps
                assert a["seg"] == b["seg"] and b["index"] == a["index"] + a["n"] and not b["flags"] & 1, (a, b)
            last = ch[-1]
            assert last["src"] == 1, "rate should be measured after >2 s"
            assert abs(last["sr"] / SR50_MEAS - 1) < 0.05, last["sr"]     # mock ring rate (Python: nominal)
            # CH1 is the 1 kHz 0..2 V square wave: both levels present
            cal = meta["ch"][0]
            v = [(x - cal["zero"]) / cal["cpd"] * cal["vdiv"] for x in b"".join(x["c1"] for x in ch)]
            assert max(v) - min(v) > 1.6, (min(v), max(v))
            # raw passthrough keeps working while streaming, and the stream goes on
            n0 = len(c.chunks)
            await c.send(cmd="raw", c="IDN?")
            await c.until(lambda k: k == "raw")
            await _collect(c, 0.5)
            assert len(c.chunks) > n0
    with Server():
        run(go())


def test_stream_config_changes():
    async def go():
        async with Cli() as c:
            await c.set("tdiv", 0.05)
            await c.until(lambda k: k == "chunk")
            await _collect(c, 0.6)
            seg0 = _stream_texts(c)[-1]["seg"]
            # vertical change: new calibration meta, same segment, index keeps running
            c.chunks.clear()
            await c.set("ch.0.vdiv", 0.5)
            await c.until(lambda k: k == "stream")
            m = _stream_texts(c)[-1]
            assert m["seg"] == seg0 and m["ch"][0]["vdiv"] == 0.5 and m["from_index"] > 0
            c.chunks.clear()
            await _collect(c, 0.5)
            assert c.chunks[0]["index"] == m["from_index"]
            for a, b in zip(c.chunks, c.chunks[1:]):
                assert b["index"] == a["index"] + a["n"]
            # timebase change: new segment, index restarts at 0
            await c.set("tdiv", 0.1)
            await c.until(lambda k: k == "stream" and _stream_texts(c)[-1]["tdiv"] == 0.1)
            m = _stream_texts(c)[-1]
            assert m["seg"] > seg0 and m["from_index"] == 0 and abs(m["sr_nominal"] - SR100_NOM) < 1
            c.chunks.clear()
            await _collect(c, 0.5)
            assert c.chunks and c.chunks[0]["seg"] == m["seg"] and c.chunks[0]["index"] == 0
            # back to a fast timebase: classic frames again, no more chunks
            await c.set("tdiv", 1e-3)
            await c.fresh_frame(lambda h: h["tdiv"] == 1e-3)
            c.chunks.clear()
            await _collect(c, 0.5)
            assert not c.chunks
    with Server():
        run(go())


def test_stream_stop_resume_and_late_client():
    async def go():
        async with Cli() as c:
            await c.set("tdiv", 0.05)
            await c.until(lambda k: k == "chunk")
            await _collect(c, 0.4)
            await c.send(cmd="stop")
            await _collect(c, 0.3)
            c.chunks.clear()
            await _collect(c, 0.6)
            assert not c.chunks, "no chunks while stopped"
            await c.send(cmd="run")
            await c.until(lambda k: k == "chunk")
            await _collect(c, 0.3)
            assert c.chunks[0]["flags"] & 4, "first chunk after resume carries the resume/gap flag"
            # a second client joins mid-stream: gets meta first, then chunks
            async with Cli() as d:
                await d.until(lambda k: k == "chunk")
                assert _stream_texts(d) and _stream_texts(d)[0]["tdiv"] == 0.05
    with Server():
        run(go())


def test_stream_export_csv():
    async def go():
        async with Cli() as c:
            await c.set("tdiv", 0.05)
            await _collect(c, 2.6)
            body = await asyncio.get_running_loop().run_in_executor(None, lambda: urllib.request.urlopen(
                "http://127.0.0.1:%d/export.csv" % PORT, timeout=5).read().decode())
            rows = [l for l in body.splitlines() if not l.startswith("#") and l != "time_s,ch1_V,ch2_V"]
            exp = 10 * 0.05 * SR50_MEAS
            assert abs(len(rows) / exp - 1) < 0.05, (len(rows), exp)
            assert body.startswith("# TO1112 stream")
    with Server():
        run(go())


# --- unit tests of the stream plumbing (no sockets)
class _FakeHub:
    def __init__(self):
        self.items = []

    def post_stream(self, it):
        self.items.append(it)


def _cfg(sr=8000.0, tdiv=0.05):
    ch = [{"zero": 128.0, "cpd": 25, "vdiv": 1.0, "on": True}] * 2
    chans = [{"zero": 128.0, "sw_gnd": False}] * 2
    return types.SimpleNamespace(meta={"sr": sr, "tdiv": tdiv, "hdr_ch": ch, "ch": chans,
                                       "trig_pos": 0.5, "acq": "normal", "stream": True})


def test_stream_session_overrun_resume_and_pins():
    import scoped
    clock = [100.0]
    real = scoped.time.monotonic
    scoped.time.monotonic = lambda: clock[0]
    try:
        hub = _FakeHub()
        s = scoped.StreamSession(hub)
        replies = []

        def ask(cmd):
            if cmd == "G R":
                return scoped.build_g(0, 0, b"", b"")
            return replies.pop(0)
        cfg = _cfg()

        def g(n, flags=0):
            return scoped.build_g(0, flags, bytes([100]) * n, bytes([150]) * n)
        replies += [g(160)]
        s.step(cfg, ask)
        assert [k for k, _ in hub.items] == ["meta", "chunk"]
        assert hub.items[0][1]["seg"] == 1 and hub.items[1][1].index == 0 and hub.items[1][1].sr_src == 0
        # 3 s of regular polls at 16000 S/s -> measured rate
        for _ in range(300):
            clock[0] += 0.01
            replies.append(g(160))
            s.step(cfg, ask)
        last = hub.items[-1][1]
        assert last.sr_src == 1 and abs(last.sr / 16000 - 1) < 0.01, last.sr
        assert last.index + last.n == 160 * 301
        # overrun: 0.5 s passed, only 5000 delivered -> index jumps over the ~3000 lost samples
        clock[0] += 0.5
        replies.append(g(5000, 1))
        s.step(cfg, ask)
        o = hub.items[-1][1]
        assert o.flags & 1 and abs((o.index - 160 * 301) - (8000 - 5000)) < 200, o.index
        # stop / resume: index jumps by rate * elapsed, flagged
        end = o.index + o.n
        s.pause()
        clock[0] += 2.0
        replies.append(g(160))
        s.step(cfg, ask)
        r = hub.items[-1][1]
        assert r.flags & 4 and abs((r.index - end) - 32000) < 400, (r.index - end)
        # vertical change -> meta with same seg at the current index
        cfg2 = _cfg()
        cfg2.meta["hdr_ch"] = [dict(cfg.meta["hdr_ch"][0], vdiv=2.0), cfg.meta["hdr_ch"][1]]
        clock[0] += 0.01
        replies.append(g(160))
        s.step(cfg2, ask)
        metas = [v for k, v in hub.items if k == "meta"]
        assert metas[-1]["seg"] == metas[0]["seg"] and metas[-1]["ch"][0]["vdiv"] == 2.0
        # pinned factor
        scoped.STREAM_RATE_FACTOR = 2.5
        try:
            clock[0] += 0.01
            replies.append(g(160))
            s.step(cfg, ask)
            p = hub.items[-1][1]
            assert p.sr_src == 2 and p.sr == 20000.0
        finally:
            scoped.STREAM_RATE_FACTOR = None
    finally:
        scoped.time.monotonic = real


def test_stream_client_queue_merge_and_drop():
    import scoped

    async def go():
        c = scoped.Client(None)
        mk = lambda i, n: scoped.StreamChunk(1, i, n, 0, 1e3, 1, 0.0, bytes(n), bytes(n))
        c.push_stream("meta")
        for i in range(10):
            c.push_stream(mk(i * 100, 100))
        assert len(c.sq) == 2 and c.sq[1].n == 1000 and c.sq[1].index == 0   # merged
        c.push_stream(mk(5000, 100))                                          # gap -> separate item
        assert len(c.sq) == 3
        big = scoped.STREAM_QLIMIT // 2
        c.push_stream(mk(6000, big)); c.push_stream(mk(6000 + big, big))      # exceeds the limit
        assert c.sq_bytes <= scoped.STREAM_QLIMIT and c.ndrop >= 1 and c.sq[0] == "meta"
    run(go())


def test_avg_reduces_noise():
    async def go():
        async with Cli() as c:
            await c.set("trig.mode", "auto")
            await c.set("ch.1.coupling", "GND")
            await c.set("ch.1.vdiv", 0.01)
            def rms(h, b):
                s = b[4000:]
                m = sum(s) / len(s)
                return (sum((x - m) ** 2 for x in s) / len(s)) ** 0.5
            for _ in range(3):
                h, b = await c.fresh_frame(lambda h: h["ch"][1]["vdiv"] == 0.01)
            r0 = rms(h, b)
            await c.set("acq.mode", "avg")
            for _ in range(12):
                h, b = await c.fresh_frame(lambda h: h.get("acq") == "avg")
            assert rms(h, b) < r0, (rms(h, b), r0)
    with Server():
        run(go())


FAKE_TMC = '''
import os, struct
class USBError(Exception): pass
CTL = os.environ["FAKE_TMC_CTL"]
def _mode():
    try: return open(CTL).read().strip()
    except OSError: return "up"
if _mode() == "gone":
    raise SystemExit("device 101f:101e not found")
_seq = [0]; _rep = [b""]
def _log(s):
    open(CTL + ".log", "a").write(s + "\\n")
def tmc_write(cmd):
    if _mode() != "up": raise USBError("unplugged")
    _log(cmd)
    if cmd == "F?":
        _seq[0] += 1
        d = bytes((i * 7) & 255 for i in range(4000)) * 2
        _rep[0] = struct.pack("<4sIHBBI", b"TO12", _seq[0], 4000, 1, 2, 0) + d
    elif cmd.startswith("R "): _rep[0] = b"0003"
    else: _rep[0] = b"OK"
def tmc_read(maxlen=2048, timeout=2000):
    import time
    if _mode() != "up": raise USBError("unplugged")
    if _rep[0][:4] == b"TO12": time.sleep(0.01)
    return _rep[0]
'''


def test_usb_unplug_replug():
    """Non-mock path with a fake tmc module: unplug (errors), 'not found' on import, replug."""
    import tempfile
    d = tempfile.mkdtemp()
    with open(os.path.join(d, "faketmc.py"), "w") as f:
        f.write(FAKE_TMC)
    ctl = os.path.join(d, "ctl")
    open(ctl, "w").write("up")
    env = dict(os.environ, PYTHONPATH=d, FAKE_TMC_CTL=ctl)
    p = subprocess.Popen(SERVER_CMD + ["--tmc-module", "faketmc",
                          "--host", "127.0.0.1", "--port", str(PORT), "--calib", os.path.join(d, "c.json")],
                         env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(100):
            try:
                socket.create_connection(("127.0.0.1", PORT), 0.2).close()
                break
            except OSError:
                time.sleep(0.1)

        async def usb_state(c):
            return c.statuses[-1]["usb"] if c.statuses else None

        async def go():
            async with Cli() as c:
                h, b = await c.fresh_frame()
                assert h["seq"] >= 1 and h["npts"] == 4000
                # settings reach the daemon as a B batch (and again after reconnect)
                await c.set("tdiv", 1e-3)
                await asyncio.sleep(0.5)
                for mode, expect in (("down", "disconnected"), ("gone", "disconnected")):
                    open(ctl, "w").write(mode)
                    await c.until(lambda k: k == "status" and c.texts[-1]["usb"] == expect, 8)
                    await c.send(cmd="raw", c="R 0d")           # must not hang while unplugged
                    await c.until(lambda k: k == "raw", 5)
                    assert c.texts[-1]["r"].startswith("ERROR"), c.texts[-1]
                    await c.set("ch.0.vdiv", 0.5 if mode == "down" else 2.0)    # settings while unplugged
                    await asyncio.sleep(1.3)
                    open(ctl, "w").write("up")
                    await c.until(lambda k: k == "status" and c.texts[-1]["usb"] == "connected", 10)
                    want = 0.5 if mode == "down" else 2.0
                    h, b = await c.fresh_frame(lambda h: h["ch"][0]["vdiv"] == want, 8)
            log = open(ctl + ".log").read().splitlines()
            batches = [l for l in log if l.startswith("B ")]
            assert len(batches) >= 3, batches        # initial + one full re-apply per reconnect
            assert p.poll() is None, "server died"
        run(go())
    finally:
        p.terminate()
        p.wait(5)


def test_http_endpoints():
    import urllib.request
    with Server():
        for p in ("/state.json", "/status.json"):
            d = json.load(urllib.request.urlopen("http://127.0.0.1:%d%s" % (PORT, p)))
            assert d
        time.sleep(0.5)
        csv = urllib.request.urlopen("http://127.0.0.1:%d/export.csv" % PORT).read().decode()
        assert csv.splitlines()[2] == "time_s,ch1_V,ch2_V"


def test_server_survives_abrupt_client_close():
    async def go():
        async with Cli() as c:
            for _ in range(5):
                w = await websockets.connect(URL)
                await w.recv()
                w.transport.abort()
            await c.fresh_frame()
            await c.fresh_frame()
    with Server():
        run(go())


if __name__ == "__main__":
    fails = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            t0 = time.time()
            try:
                fn()
                print("PASS %-45s %.1fs" % (name, time.time() - t0))
            except BaseException as e:
                fails += 1
                import traceback
                traceback.print_exc()
                print("FAIL %-45s %r" % (name, e))
    print("%d failed" % fails)
    sys.exit(1 if fails else 0)
