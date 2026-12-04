#!/usr/bin/env python3
"""scoped.py - host-side server for the Hantek TO1112 custom firmware.

    [scope] daemon/tmcd3.lua --USB-TMC--> scoped.py --WebSocket :8090/ws--> web/index.html

Implements docs/API.md: section 1 (host side of the USB-TMC protocol) and
section 2 (server side of the WebSocket protocol), plus static files from
../web, GET /export.csv (last frame in volts), /state.json, /status.json.

Threads: one USB reader thread (pyusb is blocking) or one mock generator
thread; everything else runs in the asyncio loop. Frames cross the thread
boundary through a single "latest" slot (never queued).

Usage:  scoped.py [--port 8090] [--mock] [--record FILE] [--calib FILE] [-v]
Deps:   websockets (>= 13, tested 17.3), pyusb (hardware mode only).
"""
import base64
import argparse
import asyncio
import collections
import importlib
import json
import logging
import math
import mimetypes
import os
import queue
import random
import signal
import socket
import struct
import sys
import threading
import time
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import hwmap  # noqa: E402
try:                      # trigger module: state -> register batch (optional)
    import trigger as trig_mod  # noqa: E402
except Exception as _e:   # pragma: no cover
    trig_mod = None

from websockets.asyncio.server import serve, broadcast  # noqa: E402
from websockets.exceptions import ConnectionClosed  # noqa: E402

log = logging.getLogger("scoped")

HDR = struct.Struct("<4sIHBBI")      # TO12 | seq | npts | flags | nch | reserved
FLAG_TRIG, FLAG_AUTO = 1, 2
NCH = 2
ACK_MAX_INFLIGHT = 2                 # only for clients that opted into {"cmd":"ack"}
SOCK_SNDBUF = 64 * 1024              # keep kernel send queue small (latency first)
STREAM_TDIV = 5e-3                   # tdiv >= this (or acq.mode "stream") -> continuous G streaming
STREAM_NOMINAL_X = 1.0               # 29.10: the "2x" was the G step bug (06412ea), real rate = timebase formula
STREAM_RATE_FACTOR = None            # None = use the measured sample rate; else sr = nominal * factor
STREAM_MAGIC = b"TO1S"
STREAM_HDR = struct.Struct("<4sQIIBBBBdd")   # magic|index|seg|n|flags|nch|sr_src|rsv|sr|t_end = 40 bytes
G_HDR = struct.Struct("<4sIHBBHH")           # daemon G reply: TO1G|ptr|n|flags|nch|reg0D|reg0E = 16 bytes
G_MAX = 5000                                 # daemon ring: max samples per G reply
SF_GAP, SF_REARM, SF_RESUME = 1, 2, 4        # stream chunk flags (bit0 = samples lost before this chunk)
STREAM_QLIMIT = 2 * 1024 * 1024              # per-client pending stream bytes before dropping oldest
STREAM_MERGE = 65536                         # max samples merged into one ws message
MOCK_RATE_FACTOR = 1.0                       # mock: true ring rate = nominal * this


# =============================================================== calibration
class Calib:
    """Per-channel/per-range zero code and codes-per-div, persisted as JSON."""

    def __init__(self, path, defaults=((174, 25), (82, 25)), persist=True):
        self.path, self.persist = path, persist
        self.data = {"ch": [{"default": {"zero": z, "cpd": c}} for z, c in defaults]}
        if persist and path:
            try:
                with open(path) as f:
                    d = json.load(f)
                if isinstance(d.get("ch"), list) and len(d["ch"]) >= NCH:
                    self.data = d
                log.info("calibration loaded from %s", path)
            except FileNotFoundError:
                log.warning("no %s, using defaults", path)
            except (ValueError, OSError) as e:
                log.error("bad calibration file %s: %s (using defaults)", path, e)

    def get(self, ch, rname):
        d = self.data["ch"][ch]
        e = d.get(rname) or d.get("default") or {"zero": 128, "cpd": 25}
        return float(e["zero"]), float(e["cpd"])

    def set(self, ch, rname, zero=None, cpd=None):
        z0, c0 = self.get(ch, rname)
        self.data["ch"][ch][rname] = {"zero": round(float(z0 if zero is None else zero), 2),
                                      "cpd": round(float(c0 if cpd is None else cpd), 3)}
        self.save()

    def save(self):
        if not (self.persist and self.path):
            return
        tmp = self.path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(self.data, f, indent=2)
            f.write("\n")
        os.replace(tmp, self.path)
        log.info("calibration saved to %s", self.path)


# =============================================================== state
def default_state():
    ch = lambda: {"vdiv": 1.0, "coupling": "DC", "bwlimit": False, "on": True,
                  "offset": 0.0, "probe": 1}
    return {"tdiv": 2e-4, "ch": [ch(), ch()],
            "trig": {"mode": "auto", "source": 0, "slope": "rise", "level": 1.0, "pos": 0.5},
            "acq": {"mode": "normal"}, "run": True}


def _num(v):
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
        raise ValueError("number expected")
    return float(v)


def _bool(v):
    if not isinstance(v, bool):
        raise ValueError("bool expected")
    return v


def _choice(v, opts):
    if v not in opts:
        raise ValueError("expected one of %s" % (list(opts),))
    return v


def _g(x):
    return float("%.6g" % x)


def apply_set(st, path, value):
    """Validate + apply one state path (API.md). Raises ValueError."""
    p = path.split(".") if isinstance(path, str) else []
    if path == "tdiv":
        v = _num(value)
        if v <= 0:
            raise ValueError("tdiv must be > 0")
        st["tdiv"] = hwmap.snap(v, hwmap.TDIVS)
    elif len(p) == 3 and p[0] == "ch":
        if p[1] not in ("0", "1"):
            raise ValueError("channel must be 0 or 1")
        c, k = st["ch"][int(p[1])], p[2]
        if k == "vdiv":
            v = _num(value)
            if v <= 0:
                raise ValueError("vdiv must be > 0")
            c["vdiv"] = _g(hwmap.snap(v / c["probe"], hwmap.VDIVS) * c["probe"])
        elif k == "probe":
            v = _num(value)
            if v not in (1, 10):
                raise ValueError("probe must be 1 or 10")
            c["vdiv"] = _g(c["vdiv"] / c["probe"] * v)
            c["offset"] = _g(c["offset"] / c["probe"] * v)
            c["probe"] = int(v)
        elif k == "coupling":
            c["coupling"] = _choice(value, ("DC", "AC", "GND"))
        elif k in ("bwlimit", "on"):
            c[k] = _bool(value)
        elif k == "offset":
            lim = hwmap.YDIV * c["vdiv"]
            c["offset"] = _g(min(max(_num(value), -lim), lim))
        else:
            raise ValueError("unknown path")
    elif len(p) == 2 and p[0] == "trig":
        t, k = st["trig"], p[1]
        if k == "mode":
            t["mode"] = _choice(value, ("auto", "normal", "single"))
        elif k == "source":
            if value not in (0, 1) or isinstance(value, bool):
                raise ValueError("source must be 0 or 1")
            t["source"] = int(value)
        elif k == "slope":
            t["slope"] = _choice(value, ("rise", "fall"))
        elif k == "level":
            vd = st["ch"][t["source"]]["vdiv"]
            t["level"] = _g(min(max(_num(value), -10 * vd), 10 * vd))
        elif k == "pos":
            t["pos"] = min(max(_num(value), 0.0), 1.0)
        else:
            raise ValueError("unknown path")
    elif path == "acq.mode":
        st["acq"]["mode"] = _choice(value, ("normal", "peak", "avg", "stream", "roll"))
    elif path == "run":
        st["run"] = _bool(value)
    else:
        raise ValueError("unknown path %r" % (path,))


# =============================================================== hw config
class Cfg:
    """Immutable snapshot: register groups to apply + frame metadata."""
    __slots__ = ("id", "groups", "meta", "run")

    def __init__(self, cid, groups, meta, run):
        self.id, self.groups, self.meta, self.run = cid, groups, meta, run


def _set_offset(n, codes, rid, coupling):
    try:
        return hwmap.set_offset(n, codes, range_id=rid, coupling=coupling)
    except TypeError:                       # older hwmap: set_offset(ch, codes)
        return hwmap.set_offset(n, codes)


def _trigger_ops(st, chans, t, level_code, sr):
    """Trigger registers: trigger.py (pure function) if present, else hwmap hook."""
    if trig_mod is not None:
        try:
            chcal = [{"zero": c["zero"], "cpd": c["cpd"], "vdiv": c["vdiv"], "range_id": c["rid"]}
                     for c in chans]
            ops = trig_mod.trigger_regs(st, chcal)   # no sr: timebase group owns 0x0D/0x10
            return trig_mod.ops_to_strings(ops)
        except Exception as e:
            log.error("trigger.py failed (%s): falling back to hwmap.set_trigger", e)
    return hwmap.set_trigger(t["source"], t["slope"], level_code, t["mode"], t["pos"])


def build_cfg(cid, st, calib, caps):
    stream = st["acq"]["mode"] in ("stream", "roll") or st["tdiv"] >= STREAM_TDIV
    sr, tb_ops = hwmap.set_timebase(st["tdiv"])
    chans, hdr_ch, fe = [], [], []
    groups = collections.OrderedDict()
    groups["timebase"] = tuple(tb_ops)
    for n, c in enumerate(st["ch"]):
        rid = hwmap.vrange_index(c["vdiv"] / c["probe"])
        if n == 1 and not caps["ch2_vdiv"]:
            rid = hwmap.DEFAULT_RANGE           # CH2 595 byte unknown: stays at 1 V/div
        rname = hwmap.VRANGES[rid][1]
        zero, cpd = calib.get(n, rname)
        vdiv = _g(hwmap.VRANGES[rid][0] * c["probe"])
        off_codes = c["offset"] / vdiv * cpd
        if hasattr(hwmap, "bias_limit"):
            lim = hwmap.bias_limit(rid)
            off_codes = min(max(off_codes, -lim), lim)
        if caps["offset"]:
            off_codes = round(off_codes)          # hardware bias is whole codes
            groups["offset%d" % n] = tuple(_set_offset(n, off_codes, rid, c["coupling"]))
            zero_eff = getattr(hwmap, "ZERO_RAW", 128) + off_codes
        else:
            zero_eff = zero
        sw_gnd = c["coupling"] == "GND" and not caps["gnd"]
        fe.append((rid, c["coupling"], c["bwlimit"]))
        chans.append({"zero": zero_eff, "cpd": cpd, "vdiv": vdiv, "coupling": c["coupling"], "rid": rid,
                      "bwlimit": c["bwlimit"], "sw_gnd": sw_gnd, "range": rname})
        hdr_ch.append({"zero": round(zero_eff, 2), "cpd": cpd, "vdiv": vdiv, "on": c["on"]})
    groups["frontend"] = tuple(hwmap.set_vdiv(fe))
    t = st["trig"]
    sc = chans[t["source"]]
    level_code = sc["zero"] + t["level"] / sc["vdiv"] * sc["cpd"]
    if stream:        # hardware keeps writing the ring; the user's trigger is applied in the browser
        # and the hw comparator is parked at the top code: a hardware trigger makes the FPGA
        # hide the write pointer for the whole post-trigger fill (~1 s stall at 0.2 s/div)
        park = (255 - sc["zero"]) / sc["cpd"] * sc["vdiv"]
        st = dict(st, trig=dict(t, mode="normal", level=park, slope="rise"))
        t = st["trig"]
    groups["trigger"] = tuple(_trigger_ops(st, chans, t, level_code, sr))
    groups["acq"] = tuple(hwmap.set_acq_mode("normal" if stream else st["acq"]["mode"]))
    trig_pos = t["pos"] if caps["trig_pos"] else 0.5
    meta = {"sr": sr, "tdiv": st["tdiv"], "stream": stream, "trig_pos": trig_pos,
            "ch": chans, "hdr_ch": hdr_ch, "acq": st["acq"]["mode"],
            "source": t["source"], "slope": t["slope"], "level": t["level"],
            "level_code": level_code}
    meta["sig"] = json.dumps([sr, trig_pos, chans, t["source"], t["slope"], level_code],
                             sort_keys=True)
    return Cfg(cid, groups, meta, st["run"])


# =============================================================== frames
class Frame:
    __slots__ = ("seq", "npts", "nch", "flags", "data", "t_acq", "cfg", "sr")

    def __init__(self, seq, npts, nch, flags, data, t_acq, cfg, sr=None):
        self.seq, self.npts, self.nch, self.flags = seq, npts, nch, flags
        self.data, self.t_acq, self.cfg = data, t_acq, cfg
        self.sr = cfg.meta["sr"] if sr is None else sr

    @property
    def triggered(self):
        return bool(self.flags & FLAG_TRIG)

    def chan(self, k):
        return self.data[k * self.npts:(k + 1) * self.npts]


def unpack_lanes(payload, n, b11, fill=(0, 0)):
    """Header byte 11 = lane count | channel mask << 4 (mask set by `C m`; 0 = old daemon: CH1[,CH2]).
    Returns [ch1, ch2] with absent channels filled, or None."""
    nl, m = b11 & 15, b11 >> 4
    m = (m & 3) if m else (3 if nl >= 2 else 1)
    if not 1 <= nl <= NCH or len(payload) < nl * n:
        return None
    out, lane = [], 0
    for k in range(NCH):
        if m >> k & 1 and lane < nl:
            out.append(bytes(payload[lane * n:(lane + 1) * n])); lane += 1
        else:
            out.append(bytes([fill[k]]) * n)
    return out


def parse_frame(r, cfg, legacy_seq):
    """Parse a daemon F? reply. Returns (Frame|None, is_legacy)."""
    t = time.time()
    if len(r) >= HDR.size and r[:4] == b"TO12":
        _, seq, npts, flags, b11, _ = HDR.unpack_from(r)
        ch = unpack_lanes(memoryview(r)[HDR.size:], npts, b11)
        if ch is None:
            return None, False
        return Frame(seq, npts, NCH, flags, ch[0] + ch[1], t, cfg), False
    if len(r) == 2 * hwmap.NPTS:   # tmcd2.lua: raw 4000+4000, no header
        return Frame(legacy_seq, hwmap.NPTS, 2, FLAG_TRIG, bytes(r), t, cfg), True
    return None, False


class Packet:
    """One outgoing frame: JSON header (minus per-send fields) + samples."""
    __slots__ = ("n", "hdr", "body", "t_acq")

    def __init__(self, n, hdr, body, t_acq):
        self.n, self.hdr, self.body, self.t_acq = n, hdr, body, t_acq

    def encode(self, now):
        h = dict(self.hdr)
        h["t"] = round(now, 4)
        h["age_ms"] = round((now - self.t_acq) * 1000.0, 1)
        j = json.dumps(h, separators=(",", ":")).encode()
        return struct.pack("<I", len(j)) + j + self.body


# =============================================================== stream
class StreamChunk:
    """Contiguous run of raw samples of both channels (docs/API.md "stream chunk")."""
    __slots__ = ("seg", "index", "n", "flags", "sr", "sr_src", "t_end", "c1", "c2")

    def __init__(self, seg, index, n, flags, sr, sr_src, t_end, c1, c2):
        self.seg, self.index, self.n, self.flags = seg, index, n, flags
        self.sr, self.sr_src, self.t_end, self.c1, self.c2 = sr, sr_src, t_end, c1, c2

    def encode(self):
        return STREAM_HDR.pack(STREAM_MAGIC, self.index, self.seg, self.n, self.flags, NCH,
                               self.sr_src, 0, self.sr, self.t_end) + self.c1 + self.c2

    def follows(self, prev):
        return prev.seg == self.seg and prev.index + prev.n == self.index

    def merged(self, nxt):
        """This chunk followed by the contiguous chunk nxt (new object)."""
        return StreamChunk(self.seg, self.index, self.n + nxt.n, self.flags | nxt.flags, nxt.sr,
                           nxt.sr_src, nxt.t_end, self.c1 + nxt.c1, self.c2 + nxt.c2)


def parse_g(r):
    """Daemon G reply -> (ptr, flags, reg0D, reg0E, ch1, ch2) or None."""
    if len(r) < G_HDR.size or r[:4] != b"TO1G":
        return None
    _, ptr, n, flags, b11, r0d, r0e = G_HDR.unpack_from(r)
    ch = unpack_lanes(memoryview(r)[G_HDR.size:], n, b11) if n <= G_MAX else None
    if ch is None:
        return None
    return ptr, flags, r0d, r0e, ch[0], ch[1]


def build_g(ptr, flags, c1, c2, r0d=0, r0e=0):
    return G_HDR.pack(b"TO1G", ptr & 0xFFFFFFFF, len(c1), flags, 2, r0d, r0e) + bytes(c1) + bytes(c2)


class RateEstimator:
    """Effective samples/s = delta(received samples) / delta(wall time), over 2..8 s."""
    MIN_SPAN, MAX_SPAN = 2.0, 8.0

    def __init__(self):
        self.reset()

    def reset(self):
        self.pts = collections.deque()   # (t, cumulative samples)
        self.cum = 0
        self.held = None                 # last good measurement (kept across gaps)

    def gap(self):
        """Samples were lost: the window is no longer contiguous."""
        self.pts.clear()

    def add(self, t, n):
        if not self.pts:
            self.pts.append((t, self.cum))    # reference point: start of this window
        self.cum += n
        self.pts.append((t, self.cum))
        while len(self.pts) > 2 and t - self.pts[1][0] >= self.MAX_SPAN:
            self.pts.popleft()
        t0, c0 = self.pts[0]
        if t - t0 >= self.MIN_SPAN:
            self.held = (self.cum - c0) / (t - t0)

    def rate(self):
        return self.held


class StreamSession:
    """Continuous G streaming (shared by the USB reader and the mock). One per reader thread.

    Owns the absolute sample index, segment counter and the effective-rate estimate.
    ask(cmd) -> bytes performs one daemon round trip."""

    def __init__(self, hub):
        self.hub = hub
        self.seg = 0
        self.index = 0
        self.active = False
        self.tkey = self.mkey = None
        self.paused_at = None
        self.pend = 0
        self.est = RateEstimator()
        self.last_t = 0.0
        self.sr_nom = 1.0
        self.next_log = 0.0
        self.bad = 0
        self.gnd = [None, None]          # software GND: constant code instead of the samples

    # ---- helpers
    @staticmethod
    def timebase_key(cfg):
        return (cfg.meta["sr"], cfg.meta["tdiv"])

    @staticmethod
    def meta_key(cfg):
        return json.dumps([cfg.meta["hdr_ch"], cfg.meta["trig_pos"]])

    def deactivate(self):
        self.active = False
        self.paused_at = None

    def rate(self):
        """(sr, src) src: 0 nominal, 1 measured, 2 pinned by STREAM_RATE_FACTOR."""
        if STREAM_RATE_FACTOR:
            return self.sr_nom * STREAM_RATE_FACTOR, 2
        r = self.est.rate()
        return (r, 1) if r else (self.sr_nom * STREAM_NOMINAL_X, 0)

    def pause(self):
        if self.active and self.paused_at is None:
            self.paused_at = time.monotonic()

    def _post_meta(self, cfg):
        m = cfg.meta
        self.mkey = self.meta_key(cfg)
        self.gnd = [(int(c["zero"] + 0.5) & 0xFF) if c["sw_gnd"] else None for c in m["ch"]]
        self.hub.post_stream(("meta", {
            "type": "stream", "seg": self.seg, "from_index": self.index, "nch": NCH,
            "ch": m["hdr_ch"], "tdiv": m["tdiv"], "sr_nominal": m["sr"],
            "trig_pos": m["trig_pos"], "acq": m["acq"], "stream_tdiv": STREAM_TDIV}))

    def _begin(self, cfg, ask):
        r = ask("G R")
        if parse_g(r) is None:
            raise StreamUnsupported(bytes(r[:16]))
        self.seg += 1
        self.index = 0
        self.est.reset()
        self.pend = 0
        self.sr_nom = cfg.meta["sr"]
        self.tkey = self.timebase_key(cfg)
        self.paused_at = None
        self.last_t = time.monotonic()
        self.active = True
        log.info("stream seg %d: tdiv=%g nominal sr=%g S/s", self.seg, cfg.meta["tdiv"], self.sr_nom)
        self._post_meta(cfg)

    def _resume(self, cfg, ask):
        r = ask("G R")
        if parse_g(r) is None:
            raise StreamUnsupported(bytes(r[:16]))
        now = time.monotonic()
        sr, _ = self.rate()
        self.index += int(sr * max(0.0, now - self.paused_at))     # the ring ran while stopped
        self.paused_at = None
        self.pend |= SF_RESUME
        self.est.gap()
        self.last_t = now
        self._post_meta(cfg)

    def poll(self, ask):
        """One G round trip; posts a chunk. Returns number of samples."""
        g = parse_g(ask("G"))
        t = time.monotonic()
        if g is None:
            self.bad += 1
            if self.bad >= 3:
                raise StreamUnsupported(b"bad G reply")
            return 0
        self.bad = 0
        ptr, dflags, _, _, c1, c2 = g
        n = len(c1)
        sr, src = self.rate()
        if self.gnd[0] is not None:
            c1 = bytes((self.gnd[0],)) * n
        if self.gnd[1] is not None:
            c2 = bytes((self.gnd[1],)) * n
        f = self.pend
        self.pend = 0
        if dflags & 1:                        # overrun: estimate how many samples were lost
            lost = max(0, int(sr * (t - self.last_t)) - n)
            self.index += lost
            f |= SF_GAP
            self.est.gap()
            log.debug("stream overrun: ~%d samples lost", lost)
        if dflags & 2:
            f |= SF_REARM
            self.est.gap()
        self.last_t = t
        if n == 0:
            self.pend = f
            return 0
        self.est.add(t, n)
        sr, src = self.rate()
        ch = StreamChunk(self.seg, self.index, n, f, float(sr), src, time.time(), c1, c2)
        self.index += n
        self.hub.post_stream(("chunk", ch))
        if t >= self.next_log:
            self.next_log = t + 5.0
            m = self.est.rate()
            log.info("stream rate: nominal %.4g S/s, measured %s%s", self.sr_nom,
                     "%.4g S/s (x%.3f)" % (m, m / self.sr_nom) if m else "n/a (<2 s)",
                     ", pinned x%g" % STREAM_RATE_FACTOR if STREAM_RATE_FACTOR else "")
        return n

    def step(self, cfg, ask):
        """Start/resume/retag as needed, poll once. Returns seconds to wait before the next poll."""
        if not self.active or self.tkey != self.timebase_key(cfg):
            self._begin(cfg, ask)
        elif self.paused_at is not None:
            self._resume(cfg, ask)
        elif self.mkey != self.meta_key(cfg):
            self._post_meta(cfg)
        self.poll(ask)
        sr, _ = self.rate()
        period = min(0.05, max(0.010, 40.0 / sr))      # >= ~10 ms of data per poll
        period = min(period, 3500.0 / sr)              # never let the ring overflow between polls
        return max(0.0, period - (time.monotonic() - self.last_t))


class StreamUnsupported(Exception):
    pass


# =============================================================== recorder
class Recorder:
    """--record FILE: *.csv -> volts (long format), else raw WS packet stream."""

    def __init__(self, path):
        self.path, self.csv = path, path.lower().endswith(".csv")
        self.f = open(path, "a" if self.csv else "ab")
        if self.csv and self.f.tell() == 0:
            self.f.write("seq,t_unix,time_s,ch1_V,ch2_V\n")
        self._lut_key, self._lut = None, None
        log.info("recording to %s (%s)", path, "csv" if self.csv else "binary packets")

    def write(self, pkt):
        if not self.csv:
            self.f.write(pkt.encode(time.time()))
            return
        h = pkt.hdr
        key = (h["npts"], h["sr"], h["trig_pos"], json.dumps(h["ch"]))
        if key != self._lut_key:   # lookup tables: code -> volts string, index -> time string
            luts = [["%.5g" % ((s - c["zero"]) / c["cpd"] * c["vdiv"]) for s in range(256)]
                    for c in h["ch"]]
            n, sr = h["npts"], h["sr"]
            off = h["trig_pos"] * n
            ts = ["%.9g" % ((i - off) / sr) for i in range(n)]
            self._lut_key, self._lut = key, (luts, ts)
        (l1, l2), ts = self._lut
        n, b = h["npts"], pkt.body
        pre = "%d,%.4f," % (h["seq"], pkt.t_acq)
        self.f.write("".join("%s%s,%s,%s\n" % (pre, ts[i], l1[b[i]], l2[b[n + i]])
                             for i in range(n)))

    def write_chunk(self, ch):
        """Stream chunks: binary mode stores them verbatim; csv mode has no calibration -> skipped."""
        if self.csv:
            if not getattr(self, "_warned", False):
                self._warned = True
                log.warning("record: stream chunks are not written to a .csv (use a binary file)")
            return
        self.f.write(ch.encode())

    def close(self):
        try:
            self.f.close()
        except OSError:
            pass


# =============================================================== readers
class UsbReader(threading.Thread):
    """Blocking USB-TMC loop: apply pending register diffs, F?, publish."""

    def __init__(self, hub):
        super().__init__(name="usb", daemon=True)
        self.hub = hub
        self.tmc = None
        self.applied = {}
        self.batch_ok = True
        self.legacy = None
        self.legacy_seq = 0
        self.sess = StreamSession(hub)

    def _ask_g(self, cmd):
        return self._ask(cmd, maxlen=16384, timeout=5000)

    def _load(self):
        name = self.hub.args.tmc_module
        sys.modules.pop(name, None)         # fresh import = fresh find/claim
        saved = sys.argv
        sys.argv = [saved[0]]
        try:
            return importlib.import_module(name)
        finally:
            sys.argv = saved

    def _dispose(self):
        name = self.hub.args.tmc_module
        mod = self.tmc or sys.modules.get(name)
        self.tmc = None
        sys.modules.pop(name, None)
        if mod is None or not hasattr(mod, "dev"):
            return
        try:
            import usb.util
            try:
                usb.util.release_interface(mod.dev, mod.ifnum)
            except Exception:
                pass
            usb.util.dispose_resources(mod.dev)
        except Exception as e:  # pragma: no cover
            log.debug("dispose: %s", e)

    def _ask(self, cmd, maxlen=64, timeout=3000):
        self.tmc.tmc_write(cmd)
        return self.tmc.tmc_read(maxlen=maxlen, timeout=timeout)

    def _apply(self, cfg):
        ops = [op for name, g in cfg.groups.items() if self.applied.get(name) != g for op in g]
        if ops:
            log.debug("apply cfg %d: %s", cfg.id, ops)
            done = False
            if self.batch_ok:
                r = self._ask("B " + ";".join(ops))
                if r.startswith(b"OK"):
                    done = True
                else:
                    log.warning("daemon rejected batch (%r): falling back to single ops", r[:16])
                    self.batch_ok = False
            if not done:
                for op in ops:
                    r = self._ask(op)
                    if not r.startswith(b"OK"):
                        log.warning("op %s -> %r", op, r[:32])
        self.applied = dict(cfg.groups)

    def _fail_raw(self, text):
        while True:
            try:
                c, cb = self.hub.rawq.get_nowait()
            except queue.Empty:
                return
            cb(text)

    def _drain_raw(self):
        while True:
            try:
                c, cb = self.hub.rawq.get_nowait()
            except queue.Empty:
                return
            try:
                r = self._ask(c, maxlen=16384, timeout=20000)
            except Exception as e:
                cb("ERROR %s" % e)
                raise
            if r and all(32 <= x < 127 or x in (9, 10, 13) for x in r[:256]) and len(r) < 512:
                cb(r.decode().strip())
            elif r[:1] in (b"D", b"X") or r[:4] == b"TO1G":     # daemon file dump / shell output: full payload as base64
                cb("B64 " + base64.b64encode(r).decode())
            else:
                cb("<%d bytes binary: %s...>" % (len(r), r[:16].hex()))

    def run(self):
        hub, stop = self.hub, self.hub.stopping
        while not stop.is_set():
            if self.tmc is None:
                hub.post_status(usb="connecting", msg="")
                try:
                    self.tmc = self._load()
                except BaseException as e:      # tmc.py calls sys.exit() if not found
                    if isinstance(e, KeyboardInterrupt):
                        raise
                    self._dispose()
                    hub.post_status(usb="disconnected", msg=str(e) or type(e).__name__)
                    self._fail_raw("ERROR usb disconnected")
                    stop.wait(1.0)
                    continue
                self.applied, self.batch_ok, self.legacy = {}, True, None
                self.chm_reset = True
                self.sess.deactivate()
                log.info("USB-TMC connected")
                hub.post_status(usb="connected", msg="")
            try:
                hub.wake.clear()
                if getattr(self, "chm_reset", False):   # the Rust server may have left `C 1`; Lua answers ERR
                    self.chm_reset = False
                    self._ask("C 3")
                self._drain_raw()
                cfg = hub.cfg
                if cfg.groups != self.applied:
                    if (cfg.run and cfg.meta["stream"] and self.sess.active and self.sess.paused_at is None
                            and self.sess.tkey == self.sess.timebase_key(cfg)):
                        self.sess.poll(self._ask_g)      # flush samples that belong to the old settings
                    self._apply(cfg)
                if not cfg.run:
                    self.sess.pause()
                    hub.wake.wait(0.25)
                    continue
                if cfg.meta["stream"]:
                    try:
                        delay = self.sess.step(cfg, self._ask_g)
                    except StreamUnsupported as e:
                        log.warning("daemon has no working G command (%s): streaming unavailable", e)
                        hub.post_status(daemon="no G command: update tmcd3.lua for stream mode")
                        self.sess.deactivate()
                        hub.wake.wait(2.0)
                        continue
                    if delay > 0:
                        hub.wake.wait(delay)
                    continue
                self.sess.deactivate()
                m = cfg.meta
                tmo = int(15000 + 2000 * hwmap.NPTS / m["sr"])
                self.tmc.tmc_write("F?")
                r = self.tmc.tmc_read(maxlen=16384, timeout=tmo)
                fr, legacy = parse_frame(r, cfg, self.legacy_seq)
                if fr is None:
                    log.warning("bad frame reply (%d bytes: %r)", len(r), bytes(r[:16]))
                    continue
                if self.legacy is None or self.legacy != legacy:
                    self.legacy = legacy
                    hub.post_status(daemon="tmcd2 (legacy, no header)" if legacy else "tmcd3")
                if legacy:
                    self.legacy_seq += 1
                hub.post_frame(fr)
            except Exception as e:
                log.warning("USB error: %s -> reconnecting", e)
                hub.post_status(usb="disconnected", msg=str(e))
                self._dispose()
                self._fail_raw("ERROR usb disconnected")
                stop.wait(1.0)
        self._dispose()


# --- synthetic signals for --mock --------------------------------------------
_rng = random.Random(1112)
NOISE = [_rng.gauss(0.0, 1.0) for _ in range(8191)]
SQ_F, SQ_HI, SQ_LO = 1000.0, 2.0, 0.0          # CH1: 1 kHz square 0..2 V (like GEN out)
SN_F, SN_A = 3300.0, 0.75                      # CH2: 3.3 kHz sine 1.5 Vpp
PERIOD = (1.0 / SQ_F, 1.0 / SN_F)


def synth(ch, t0, n, sr, c):
    """n raw codes of channel ch starting at time t0 (s), meta channel dict c."""
    scale, z = c["cpd"] / c["vdiv"], c["zero"] + 0.5
    bw = c["bwlimit"]
    sig = (0.02 if ch == 0 else 0.012) * (0.5 if bw else 1.0)
    j0 = random.randrange(8191)
    nz, L = NOISE, 8191
    dt = 1.0 / sr
    out = [0] * n
    if c["coupling"] == "GND":
        for i in range(n):
            out[i] = int(z + nz[(j0 + i) % L] * sig * scale)
    elif ch == 0:
        T, half = PERIOD[0], PERIOD[0] / 2
        dc = -(SQ_HI + SQ_LO) / 2 if c["coupling"] == "AC" else 0.0
        tr = 60e-9 if bw else 12e-9
        ar, tau, wr = (0.08 if bw else 0.35), (250e-9 if bw else 120e-9), 2 * math.pi * 11e6
        ring_end = 8 * tau
        exp, sin = math.exp, math.sin
        for i in range(n):
            t = t0 + i * dt
            ph = t % T
            if ph < half:
                d, v, pv, sg = ph, SQ_HI, SQ_LO, 1.0
            else:
                d, v, pv, sg = ph - half, SQ_LO, SQ_HI, -1.0
            if d < tr:
                v = pv + (v - pv) * d / tr
            if d < ring_end:
                v += sg * ar * exp(-d / tau) * sin(wr * d)
            out[i] = int(z + (v + dc + nz[(j0 + i) % L] * sig) * scale)
    else:
        w, sin = 2 * math.pi * SN_F, math.sin
        for i in range(n):
            out[i] = int(z + (SN_A * sin(w * (t0 + i * dt)) + nz[(j0 + i) % L] * sig) * scale)
    for i in range(n):
        x = out[i]
        if x < 0:
            out[i] = 0
        elif x > 255:
            out[i] = 255
    return out


def edge_find(s, a, b, lvl, rise, hyst=2.0):
    """Software edge trigger with hysteresis: first crossing at index >= a (< b)."""
    if rise:
        lo, armed = lvl - hyst, False
        for i in range(min(b, len(s))):
            x = s[i]
            if x <= lo:
                armed = True
            elif x >= lvl and armed:
                if i >= a:
                    return i
                armed = False
    else:
        hi, armed = lvl + hyst, False
        for i in range(min(b, len(s))):
            x = s[i]
            if x >= hi:
                armed = True
            elif x <= lvl and armed:
                if i >= a:
                    return i
                armed = False
    return None


class MockReader(threading.Thread):
    """Synthesizes frames like the daemon would (~60 fps), honouring the config."""
    NVAR = 12

    def __init__(self, hub):
        super().__init__(name="mock", daemon=True)
        self.hub = hub
        self.seq = 0

    def _cross_time(self, m):
        """Analytic time (within one period) where the source crosses the level."""
        src, lvl = m["source"], m["level"]
        rise = m["slope"] == "rise"
        if src == 0:
            return 0.0 if rise else PERIOD[0] / 2
        a = math.asin(min(max(lvl / SN_A, -1.0), 1.0))
        ph = a if rise else math.pi - a
        return (ph % (2 * math.pi)) / (2 * math.pi * SN_F)

    def _variant(self, m):
        """One triggered acquisition: arm shortly before an edge, real edge search."""
        sr, n, src = m["sr"], hwmap.NPTS, m["source"]
        T = PERIOD[src]
        pre = int(round(m["trig_pos"] * n))
        search = min(int(T * sr) + 64, 8000)
        base = math.floor(random.uniform(10, 1000) / T) * T + self._cross_time(m)
        t_arm = base - random.random() * min(0.4 * T, 0.5 * search / sr)
        t_s = t_arm - pre / sr
        s = synth(src, t_s, n + search, sr, m["ch"][src])
        idx = edge_find(s, pre, pre + search, m["level_code"], m["slope"] == "rise")
        trig = idx is not None
        start = (idx - pre) if trig else random.randrange(search)
        a = bytes(s[start:start + n])
        b = bytes(synth(1 - src, t_s + start / sr, n, sr, m["ch"][1 - src]))
        return ((a + b) if src == 0 else (b + a)), trig

    def run(self):
        hub, stop = self.hub, self.hub.stopping
        hub.post_status(usb="mock", msg="synthetic signals", daemon="mock")
        key, variants, nxt = None, [], time.monotonic()
        sess, ring = StreamSession(hub), MockRing()
        while not stop.is_set():
            hub.wake.clear()
            while True:
                try:
                    c, cb = hub.rawq.get_nowait()
                except queue.Empty:
                    break
                cb("MOCK (no hardware): %s" % c)
            cfg = hub.cfg
            if not cfg.run:
                sess.pause()
                hub.wake.wait(0.25)
                nxt = time.monotonic()
                continue
            m = cfg.meta
            if m["stream"]:
                ring.cfg = cfg
                if cfg.groups != getattr(self, "_g", None):
                    if sess.active and sess.paused_at is None and sess.tkey == sess.timebase_key(cfg):
                        sess.poll(ring.ask)
                    self._g = cfg.groups
                delay = sess.step(cfg, ring.ask)
                if delay > 0:
                    hub.wake.wait(delay)
                continue
            sess.deactivate()
            self._g = None
            if m["sig"] != key:
                key, variants = m["sig"], []
            if len(variants) < self.NVAR:
                variants.append(self._variant(m))
            elif random.random() < 0.12:            # slowly refresh noise/phases
                variants[random.randrange(self.NVAR)] = self._variant(m)
            data, trig = random.choice(variants)
            flags = FLAG_TRIG if trig else FLAG_AUTO
            npts = hwmap.NPTS
            fsr = m["sr"]
            period = max(1 / 60, npts / fsr)
            nxt += period
            now = time.monotonic()
            if nxt < now - 0.25:
                nxt = now
            if stop.wait(max(0.0, nxt - now)):
                break
            if hub.cfg is not cfg and hub.cfg.meta["sig"] != m["sig"]:
                continue                              # settings changed while "acquiring"
            self.seq = (self.seq + 1) & 0xFFFFFFFF
            hub.post_frame(Frame(self.seq, npts, NCH, flags, data, time.time(), cfg, fsr))


class MockRing:
    """Emulates the daemon's G command: a ring written continuously at nominal * MOCK_RATE_FACTOR."""

    def __init__(self):
        self.cfg = None
        self.rate = None
        self.t_ref = 0.0
        self.last = 0

    def ask(self, cmd):
        now = time.monotonic()
        m = self.cfg.meta
        rate = m["sr"] * MOCK_RATE_FACTOR
        if cmd == "G R":
            if rate != self.rate:
                self.rate, self.t_ref = rate, now
            self.last = int((now - self.t_ref) * rate)
            return build_g(self.last, 0, b"", b"")
        if cmd != "G" or self.rate is None:
            return b"ERR"
        p = int((now - self.t_ref) * self.rate)
        n, flags = p - self.last, 0
        if n > G_MAX:
            flags, n = 1, G_MAX
        t0 = (p - n) / self.rate
        c1 = bytes(synth(0, t0, n, self.rate, m["ch"][0]))
        c2 = bytes(synth(1, t0, n, self.rate, m["ch"][1]))
        self.last = p
        return build_g(p, flags, c1, c2)


# =============================================================== hub
class Client:
    def __init__(self, ws):
        self.ws = ws
        self.ev = asyncio.Event()
        self.ack_ev = asyncio.Event()
        self.ack_mode = False
        self.sent_n = -1          # hub packet counter of last sent frame
        self.sent_seq = []        # seqs sent but not acked (ack mode)
        self.nsent = 0
        self.ndrop = 0
        self.sq = collections.deque()   # stream items in order: str (meta) | StreamChunk
        self.sq_bytes = 0

    def push_stream(self, item):
        """Queue a stream item; merge contiguous chunks, drop the oldest when the client lags."""
        if isinstance(item, StreamChunk):
            if self.sq and isinstance(self.sq[-1], StreamChunk):
                tail = self.sq[-1]
                if item.follows(tail) and tail.n + item.n <= STREAM_MERGE:
                    self.sq[-1] = tail.merged(item)
                    self.sq_bytes += 2 * item.n
                    self._limit()
                    return
            self.sq_bytes += 2 * item.n
        self.sq.append(item)
        self._limit()

    def _limit(self):
        while self.sq_bytes > STREAM_QLIMIT:
            for i, it in enumerate(self.sq):
                if isinstance(it, StreamChunk):
                    del self.sq[i]
                    self.sq_bytes -= 2 * it.n
                    self.ndrop += 1
                    break
            else:
                break

    async def sender(self, hub):
        while True:
            await self.ev.wait()
            self.ev.clear()
            while self.sq:
                it = self.sq.popleft()
                if isinstance(it, StreamChunk):
                    self.sq_bytes -= 2 * it.n
                    await self.ws.send(it.encode())
                else:
                    await self.ws.send(it)
                self.nsent += 1
            if hub.cfg.meta["stream"]:
                continue
            if self.ack_mode:
                while len(self.sent_seq) >= ACK_MAX_INFLIGHT:
                    self.ack_ev.clear()
                    await self.ack_ev.wait()
            pkt = hub.latest            # newest frame at the moment we can send
            if pkt is None or pkt.n == self.sent_n:
                continue
            if self.sent_n >= 0 and pkt.n > self.sent_n + 1:
                self.ndrop += pkt.n - self.sent_n - 1
            self.sent_n = pkt.n
            if self.ack_mode:
                self.sent_seq.append(pkt.hdr["seq"])
            await self.ws.send(pkt.encode(time.time()))   # waits while buffer is full
            self.nsent += 1

    def ack(self, seq):
        self.ack_mode = True
        if seq in self.sent_seq:
            del self.sent_seq[:self.sent_seq.index(seq) + 1]
        self.ack_ev.set()
        self.ev.set()


class Hub:
    def __init__(self, args, loop):
        self.args, self.loop = args, loop
        self.mock = args.mock
        self.caps = {k: True for k in hwmap.CAPS} if self.mock else dict(hwmap.CAPS)
        self.calib = (Calib(None, ((128, 25), (128, 25)), persist=False) if self.mock
                      else Calib(args.calib))
        self.state = default_state()
        self.cfg_id = 0
        self.cfg = None
        self.single_from = 0
        self.stopping = threading.Event()
        self.wake = threading.Event()
        self.rawq = queue.Queue()
        self.clients = set()
        self.latest = None
        self.last_raw = None
        self.pkt_n = 0
        self.n_acq = 0
        self.frame_ev = asyncio.Event()
        self._plock = threading.Lock()
        self._pending = None
        self._acc = None
        self._squeue = collections.deque()      # reader thread -> loop: ("meta", dict) | ("chunk", chunk)
        self.stream_meta = None                 # last stream meta (json text), replayed to new clients
        self.tail = collections.deque()         # recent chunks for /export.csv
        self.tail_n = 0
        self.tail_meta = None
        self.was_stream = False
        self.status = {"usb": "starting", "msg": "", "daemon": None, "fps": 0.0,
                       "acq_fps": 0.0, "clients": 0, "drops": 0}
        self.recorder = Recorder(args.record) if args.record else None
        self.autoset_task = None
        self.rebuild()

    # ---------------- config / state
    def rebuild(self):
        self.cfg_id += 1
        self.cfg = build_cfg(self.cfg_id, self.state, self.calib, self.caps)
        if self.cfg.meta["stream"] != self.was_stream:
            self.was_stream = self.cfg.meta["stream"]
            self.latest = None                  # stale frames must not be shown in the other mode
            self.stream_meta = None
            self.tail.clear(); self.tail_n = 0
            for c in self.clients:
                c.sq.clear(); c.sq_bytes = 0
        self.wake.set()

    def state_msg(self):
        return json.dumps({"type": "state", "state": self.state, "caps": self.caps,
                           "tdivs": hwmap.TDIVS, "vdivs": hwmap.VDIVS, "stream_tdiv": STREAM_TDIV})

    def status_msg(self):
        return json.dumps(dict(self.status, type="status"))

    def push_state(self):
        broadcast([c.ws for c in self.clients], self.state_msg())

    # ---------------- thread -> loop
    def post_frame(self, fr):
        with self._plock:
            first = self._pending is None
            self._pending = fr
        if first:
            self.loop.call_soon_threadsafe(self._take)

    def post_stream(self, item):
        with self._plock:
            first = not self._squeue
            self._squeue.append(item)
        if first:
            self.loop.call_soon_threadsafe(self._take_stream)

    def _take_stream(self):
        while True:
            with self._plock:
                if not self._squeue:
                    return
                kind, obj = self._squeue.popleft()
            if not self.cfg.meta["stream"]:
                continue                        # leftovers from before a mode switch
            if kind == "meta":
                self.stream_meta = json.dumps(obj, separators=(",", ":"))
                self.tail_meta = obj
                for c in self.clients:
                    c.push_stream(self.stream_meta)
                    c.ev.set()
            else:
                self.on_chunk(obj)

    def on_chunk(self, ch):
        self.n_acq += 1
        self.status["sr_eff"] = round(ch.sr, 3)
        self.tail.append(ch)
        self.tail_n += ch.n
        need = hwmap.XDIV * self.cfg.meta["tdiv"] * ch.sr * 1.05 + 16
        while len(self.tail) > 1 and self.tail_n - self.tail[0].n >= need:
            self.tail_n -= self.tail.popleft().n
        if self.state["run"]:
            for c in self.clients:
                c.push_stream(ch)
                c.ev.set()
        if self.recorder:
            try:
                self.recorder.write_chunk(ch)
            except OSError as e:
                log.error("record: %s (recording stopped)", e)
                self.recorder.close()
                self.recorder = None

    def post_status(self, **kw):
        self.loop.call_soon_threadsafe(self.set_status, kw)

    def set_status(self, kw):
        changed = any(self.status.get(k) != v for k, v in kw.items())
        self.status.update(kw)
        if changed:
            if "usb" in kw:
                log.info("status: usb=%s %s", self.status["usb"], self.status["msg"])
            broadcast([c.ws for c in self.clients], self.status_msg())

    def _take(self):
        with self._plock:
            fr, self._pending = self._pending, None
        if fr is not None:
            self.on_frame(fr)

    # ---------------- frame processing
    def on_frame(self, fr):
        m = fr.cfg.meta
        if m["stream"]:
            return
        self.n_acq += 1
        chans = [fr.chan(k) for k in range(NCH)]
        for k, c in enumerate(m["ch"]):
            if c["sw_gnd"]:
                chans[k] = bytes((int(c["zero"] + 0.5) & 0xFF,)) * fr.npts
        self.last_raw = (fr, chans)
        self.frame_ev.set()
        st = self.state
        if not st["run"]:
            return
        base = {"seq": fr.seq, "nch": NCH, "tdiv": m["tdiv"], "ch": m["hdr_ch"],
                "acq": m["acq"], "flags": fr.flags}
        mode = st["trig"]["mode"]
        if mode != "auto":
            if not fr.triggered:
                return
            if mode == "single" and fr.cfg.id < self.single_from:
                return
        base.update(npts=fr.npts, sr=m["sr"], triggered=fr.triggered,
                    trig_pos=m["trig_pos"], roll=False)
        body = self.accumulate(m, fr, chans)
        self.publish(Packet(self.pkt_n + 1, base, body, fr.t_acq))
        if mode == "single":
            st["run"] = False
            self.rebuild()
            self.push_state()

    def accumulate(self, m, fr, chans):
        """Software avg / peak over successive triggered frames (same settings only).

        avg: exponential average (alpha 1/4, ~8 frames). peak: per sample the value
        farthest from the 0 V code among the last 4 frames (envelope emulation until
        the hardware peak-detect registers are known)."""
        mode = m["acq"]
        raw = chans[0] + chans[1]
        if mode not in ("avg", "peak"):
            self._acc = None
            return raw
        key = (mode, m["sig"], fr.npts)
        if self._acc is None or self._acc[0] != key:
            self._acc = [key, None, collections.deque(maxlen=4)]
        acc = self._acc
        if mode == "avg":
            if acc[1] is None:
                acc[1] = [float(x) for x in raw]
            else:
                a = acc[1]
                acc[1] = [p + (x - p) * 0.25 for p, x in zip(a, raw)]
            return bytes(int(v + 0.5) for v in acc[1])
        acc[2].append(raw)
        n = fr.npts
        zs = [int(c["zero"] + 0.5) for c in m["ch"]]
        out = bytearray(raw)
        for k in range(NCH):
            z = zs[k]
            for i in range(k * n, (k + 1) * n):
                best = out[i]
                bd = abs(best - z)
                for f in acc[2]:
                    x = f[i]
                    d = abs(x - z)
                    if d > bd:
                        best, bd = x, d
                out[i] = best
        return bytes(out)

    def publish(self, pkt):
        self.pkt_n = pkt.n
        self.latest = pkt
        for c in self.clients:
            c.ev.set()
        if self.recorder:
            try:
                self.recorder.write(pkt)
            except OSError as e:
                log.error("record: %s (recording stopped)", e)
                self.recorder.close()
                self.recorder = None

    async def wait_raw(self, min_cfg, n=2, timeout=4.0):
        """Wait for n raw frames acquired with cfg id >= min_cfg."""
        end = self.loop.time() + timeout
        got = 0
        while True:
            self.frame_ev.clear()
            rem = end - self.loop.time()
            if rem <= 0:
                return None
            try:
                await asyncio.wait_for(self.frame_ev.wait(), rem)
            except asyncio.TimeoutError:
                return None
            if self.last_raw and self.last_raw[0].cfg.id >= min_cfg:
                got += 1
                if got >= n:
                    return self.last_raw

    # ---------------- commands
    async def handle(self, client, text):
        try:
            msg = json.loads(text)
            if not isinstance(msg, dict):
                raise ValueError("JSON object expected")
            cmd = msg.get("cmd")
            if cmd == "set":
                path, value = msg.get("path"), msg.get("value")
                old_mode = self.state["trig"]["mode"]
                apply_set(self.state, path, value)
                if path == "trig.mode" and value == "single" and old_mode != "single":
                    self.state["run"] = True
                    self._arm_single()
                if path == "run" and value and self.state["trig"]["mode"] == "single":
                    self._arm_single()
                self.rebuild()
                self.push_state()
            elif cmd == "run":
                self.state["run"] = True
                if self.state["trig"]["mode"] == "single":
                    self._arm_single()
                self.rebuild(); self.push_state()
            elif cmd == "stop":
                self.state["run"] = False
                self.rebuild(); self.push_state()
            elif cmd == "single":
                self.state["trig"]["mode"] = "single"
                self.state["run"] = True
                self._arm_single()
                self.rebuild(); self.push_state()
            elif cmd == "autoset":
                if self.autoset_task and not self.autoset_task.done():
                    raise ValueError("autoset already running")
                self.autoset_task = asyncio.create_task(self.autoset(client))
            elif cmd == "raw":
                c = msg.get("c")
                if not isinstance(c, str) or not c or len(c) > 4000:
                    raise ValueError("raw: 'c' must be a command string")
                ra = getattr(client.ws, "remote_address", None) or ("",)
                if ra[0] not in ("127.0.0.1", "::1") and not os.environ.get("SCOPED_RAW_LAN"):
                    raise ValueError("raw: allowed only from localhost (set SCOPED_RAW_LAN=1)")
                r = await self.raw(c)
                await client.ws.send(json.dumps({"type": "raw", "c": c, "r": r}))
            elif cmd == "ack":
                client.ack(msg.get("seq"))
            elif cmd == "calib":
                ch = msg.get("ch")
                if ch not in (0, 1):
                    raise ValueError("calib: ch must be 0 or 1")
                rname = msg.get("range") or self.cfg.meta["ch"][ch]["range"]
                if rname not in [r[1] for r in hwmap.VRANGES] + ["default"]:
                    raise ValueError("calib: unknown range %r" % rname)
                z, c = msg.get("zero"), msg.get("cpd")
                self.calib.set(ch, rname, None if z is None else _num(z),
                               None if c is None else _num(c))
                self.rebuild(); self.push_state()
                await client.ws.send(json.dumps({"type": "calib", "calib": self.calib.data}))
            elif cmd == "calib_zero":
                ch = msg.get("ch")
                if ch not in (0, 1):
                    raise ValueError("calib_zero: ch must be 0 or 1")
                if self.cfg.meta["stream"]:
                    if not self.tail:
                        raise ValueError("calib_zero: no samples yet")
                    s, cm = (b"".join(c.c1 if ch == 0 else c.c2 for c in self.tail),
                             self.cfg.meta["ch"][ch])
                else:
                    if not self.last_raw:
                        raise ValueError("calib_zero: no frame yet")
                    fr, chans = self.last_raw
                    s, cm = fr.chan(ch), fr.cfg.meta["ch"][ch]
                zero = sum(s) / len(s) - (self.state["ch"][ch]["offset"] / cm["vdiv"] * cm["cpd"]
                                          if self.caps["offset"] else 0.0)
                self.calib.set(ch, cm["range"], zero=zero)
                self.rebuild(); self.push_state()
                await client.ws.send(json.dumps({"type": "calib", "calib": self.calib.data}))
            elif cmd == "get_state":
                await client.ws.send(self.state_msg())
            else:
                raise ValueError("unknown cmd %r" % (cmd,))
        except (ValueError, TypeError, KeyError) as e:
            await client.ws.send(json.dumps({"type": "error", "msg": str(e)}))

    def _arm_single(self):
        self.single_from = self.cfg_id + 1     # first cfg built after arming

    async def raw(self, c):
        fut = self.loop.create_future()

        def cb(r):
            self.loop.call_soon_threadsafe(lambda: fut.done() or fut.set_result(r))
        self.rawq.put((c, cb))
        self.wake.set()
        try:
            return await asyncio.wait_for(fut, 30)
        except asyncio.TimeoutError:
            return "TIMEOUT"

    async def autoset(self, client):
        """Pick V/div per channel, tdiv for ~3 periods, trigger at mid level."""
        st = self.state
        st.update(run=True)
        st["trig"]["mode"] = "auto"
        st["acq"]["mode"] = "normal"
        for c in st["ch"]:
            c["offset"] = 0.0
            if c["coupling"] == "GND":
                c["coupling"] = "DC"
        if st["tdiv"] >= STREAM_TDIV:
            st["tdiv"] = 1e-3
        self.rebuild(); self.push_state()
        try:
            for _ in range(6):                    # vertical
                got = await self.wait_raw(self.cfg_id)
                if got is None:
                    raise ValueError("autoset: no frames")
                fr, chans = got
                changed = False
                for n, c in enumerate(st["ch"]):
                    if not c["on"] or (n == 1 and not self.caps["ch2_vdiv"]):
                        continue
                    m = fr.cfg.meta["ch"][n]
                    s = chans[n]
                    mn, mx = min(s), max(s)
                    steps = [v * c["probe"] for v in hwmap.VDIVS]
                    i = min(range(len(steps)), key=lambda k: abs(steps[k] - m["vdiv"]))
                    if mn <= 0 or mx >= 255:
                        new = steps[min(i + 2, len(steps) - 1)]
                    else:
                        vmax = (mx - m["zero"]) / m["cpd"] * m["vdiv"]
                        vmin = (mn - m["zero"]) / m["cpd"] * m["vdiv"]
                        need = max((vmax - vmin) / 6.0, max(abs(vmax), abs(vmin)) / 3.8)
                        new = next((v for v in steps if v >= need), steps[-1])
                    new = _g(new)
                    if new != c["vdiv"]:
                        c["vdiv"] = new
                        changed = True
                if not changed:
                    break
                self.rebuild(); self.push_state()
            # horizontal on the channel with the biggest swing
            got = await self.wait_raw(self.cfg_id)
            if got is None:
                raise ValueError("autoset: no frames")
            fr, chans = got
            pp = [(max(chans[n]) - min(chans[n])) if st["ch"][n]["on"] else -1 for n in range(NCH)]
            src = 0 if pp[0] >= pp[1] else 1
            for _ in range(6):
                s = chans[src]
                mn, mx = min(s), max(s)
                if mx - mn < 6:
                    break
                mid, h = (mn + mx) / 2.0, (mx - mn) / 4.0
                cross, armed = [], False
                for i, x in enumerate(s):
                    if x < mid - h:
                        armed = True
                    elif armed and x > mid + h:
                        cross.append(i)
                        armed = False
                if len(cross) >= 3:
                    per = (cross[-1] - cross[0]) / (len(cross) - 1) / fr.cfg.meta["sr"]
                    new = next((v for v in hwmap.TDIVS if v >= per * 3 / hwmap.XDIV), hwmap.TDIVS[-1])
                    new = min(new, hwmap.TDIVS[hwmap.TDIVS.index(0.05)])
                elif st["tdiv"] < 0.05:
                    new = hwmap.snap(st["tdiv"] * 10, hwmap.TDIVS)
                else:
                    break
                if new == st["tdiv"]:
                    break
                st["tdiv"] = new
                self.rebuild(); self.push_state()
                got = await self.wait_raw(self.cfg_id)
                if got is None:
                    raise ValueError("autoset: no frames")
                fr, chans = got
            m = fr.cfg.meta["ch"][src]
            s = chans[src]
            st["trig"].update(source=src, slope="rise",
                              level=_g(round(((min(s) + max(s)) / 2 - m["zero"]) / m["cpd"] * m["vdiv"], 4)))
            self.rebuild(); self.push_state()
        except ValueError as e:
            await client.ws.send(json.dumps({"type": "error", "msg": str(e)}))
        except ConnectionClosed:
            pass

    # ---------------- HTTP
    def export_csv(self):
        if self.cfg.meta["stream"]:
            return self.export_stream_csv()
        pkt = self.latest
        if pkt is None:
            return None
        h, b = pkt.hdr, pkt.body
        n, sr = h["npts"], h["sr"]
        off = h["trig_pos"] * n
        chs = h["ch"]
        luts = [["%.5g" % ((s - c["zero"]) / c["cpd"] * c["vdiv"]) for s in range(256)] for c in chs]
        out = ["# TO1112 seq=%d t_acq=%.4f sr=%g tdiv=%g triggered=%s" %
               (h["seq"], pkt.t_acq, sr, h["tdiv"], h["triggered"]),
               "# " + ", ".join("ch%d vdiv=%g zero=%g cpd=%g" % (k + 1, c["vdiv"], c["zero"], c["cpd"])
                                for k, c in enumerate(chs)),
               "time_s,ch1_V,ch2_V"]
        l1, l2 = luts
        out += ["%.9g,%s,%s" % ((i - off) / sr, l1[b[i]], l2[b[n + i]]) for i in range(n)]
        return ("\n".join(out) + "\n").encode()

    def export_stream_csv(self):
        """Stream mode: the last 10*tdiv of samples, time relative to the newest sample."""
        if not self.tail:
            return None
        chs, sr = self.tail_meta["ch"], self.tail[-1].sr
        c1, c2 = b"".join(c.c1 for c in self.tail), b"".join(c.c2 for c in self.tail)
        keep = min(len(c1), max(1, int(round(hwmap.XDIV * self.cfg.meta["tdiv"] * sr))))
        c1, c2 = c1[-keep:], c2[-keep:]
        l1, l2 = [["%.5g" % ((s - c["zero"]) / c["cpd"] * c["vdiv"]) for s in range(256)] for c in chs]
        first = self.tail[-1].index + self.tail[-1].n - keep
        out = ["# TO1112 stream first_index=%d sr=%g (%s) tdiv=%g" %
               (first, sr, "measured" if self.tail[-1].sr_src == 1 else
                "pinned" if self.tail[-1].sr_src == 2 else "nominal", self.cfg.meta["tdiv"]),
               "# " + ", ".join("ch%d vdiv=%g zero=%g cpd=%g" % (k + 1, c["vdiv"], c["zero"], c["cpd"])
                                for k, c in enumerate(chs)),
               "time_s,ch1_V,ch2_V"]
        out += ["%.9g,%s,%s" % ((i - keep + 1) / sr, l1[c1[i]], l2[c2[i]]) for i in range(keep)]
        return ("\n".join(out) + "\n").encode()

    def process_request(self, conn, req):
        path = urllib.parse.unquote(req.path.split("?", 1)[0])
        if path == "/ws":
            return None
        ctype, body, status = "text/plain; charset=utf-8", None, 200
        if path == "/export.csv":
            body = self.export_csv()
            if body is None:
                status, body = 503, b"no frame yet\n"
            ctype = "text/csv; charset=utf-8"
        elif path == "/state.json":
            body, ctype = self.state_msg().encode(), "application/json"
        elif path == "/status.json":
            body, ctype = self.status_msg().encode(), "application/json"
        else:
            body, ctype, status = self.static(path)
        resp = conn.respond(status, "")
        resp.body = body
        del resp.headers["Content-Length"]
        del resp.headers["Content-Type"]
        resp.headers["Content-Length"] = str(len(body))
        resp.headers["Content-Type"] = ctype
        resp.headers["Cache-Control"] = "no-store"
        if path == "/export.csv":
            resp.headers["Content-Disposition"] = 'attachment; filename="to1112.csv"'
        return resp

    def static(self, path):
        root = os.path.realpath(self.args.web)
        rel = path.lstrip("/") or "index.html"
        full = os.path.realpath(os.path.join(root, rel))
        if full != root and not full.startswith(root + os.sep):
            return b"forbidden\n", "text/plain", 403
        if os.path.isdir(full):
            full = os.path.join(full, "index.html")
        try:
            with open(full, "rb") as f:
                data = f.read()
        except OSError:
            if rel == "index.html":    # UI not written yet: list what's there
                try:
                    names = sorted(os.listdir(root))
                except OSError:
                    names = []
                links = "".join('<li><a href="/%s">%s</a></li>' % (urllib.parse.quote(x), x)
                                for x in names)
                return (("<!doctype html><meta charset=utf-8><title>TO1112</title>"
                         "<p>scoped.py: no index.html in web/ yet. WebSocket at /ws.</p>"
                         "<ul>%s</ul>" % links).encode(), "text/html; charset=utf-8", 200)
            return b"not found\n", "text/plain", 404
        ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
            ctype += "; charset=utf-8"
        return data, ctype, 200

    # ---------------- WebSocket
    async def ws_handler(self, ws):
        try:
            sock = ws.transport.get_extra_info("socket")
            if sock is not None:
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, SOCK_SNDBUF)
        except OSError:
            pass
        c = Client(ws)
        self.clients.add(c)
        self.status["clients"] = len(self.clients)
        log.info("client %s connected (%d total)", ws.remote_address, len(self.clients))
        task = asyncio.create_task(c.sender(self))
        try:
            await ws.send(self.state_msg())
            await ws.send(self.status_msg())
            if self.cfg.meta["stream"]:
                if self.stream_meta:
                    c.push_stream(self.stream_meta)
                    c.ev.set()
            elif self.latest is not None:
                c.ev.set()
            async for msg in ws:
                if isinstance(msg, str):
                    await self.handle(c, msg)
        except ConnectionClosed:
            pass
        finally:
            task.cancel()
            self.clients.discard(c)
            self.status["clients"] = len(self.clients)
            log.info("client %s gone (sent %d, dropped %d)", ws.remote_address, c.nsent, c.ndrop)

    async def ticker(self):
        """1 Hz status (fps, drops) to clients."""
        last_pub, last_acq, t0 = self.pkt_n, self.n_acq, self.loop.time()
        while True:
            await asyncio.sleep(1.0)
            t = self.loop.time()
            dt, t0 = t - t0, t
            self.status["fps"] = round((self.pkt_n - last_pub) / dt, 1)
            self.status["acq_fps"] = round((self.n_acq - last_acq) / dt, 1)
            self.status["drops"] = sum(c.ndrop for c in self.clients)
            last_pub, last_acq = self.pkt_n, self.n_acq
            if self.clients:
                broadcast([c.ws for c in self.clients], self.status_msg())


# =============================================================== main
async def amain(args):
    loop = asyncio.get_running_loop()
    if args.cali:
        hwmap.load_calibration(args.cali)
    elif args.mock and hasattr(hwmap, "load_calibration"):
        hwmap.CAPS["offset"] = True
    hub = Hub(args, loop)
    reader = MockReader(hub) if args.mock else UsbReader(hub)
    reader.start()
    stop = loop.create_future()
    for s in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(s, lambda: stop.done() or stop.set_result(None))
        except NotImplementedError:  # pragma: no cover
            pass
    async with serve(hub.ws_handler, args.host, args.port, process_request=hub.process_request,
                     compression=None, max_size=2 ** 16, write_limit=32 * 1024,
                     ping_interval=20, ping_timeout=20) as server:
        log.info("serving http://%s:%d/ (ws /ws, web=%s)%s", args.host, args.port, args.web,
                 " [MOCK]" if args.mock else "")
        tick = asyncio.create_task(hub.ticker())
        await stop
        log.info("shutting down")
        tick.cancel()
        hub.stopping.set()
        hub.wake.set()
        server.close()
    reader.join(timeout=3.0)
    if hub.recorder:
        hub.recorder.close()
    log.info("bye")


def main(argv=None):
    ap = argparse.ArgumentParser(description="TO1112 host-side scope server")
    ap.add_argument("--port", type=int, default=8090)
    ap.add_argument("--host", default="0.0.0.0")
    ap.add_argument("--mock", action="store_true", help="no USB: synthetic 2-ch signals")
    ap.add_argument("--tmc-module", default="tmc", help=argparse.SUPPRESS)  # tests
    ap.add_argument("--cali", metavar="FILE", help="factory cali.dat (enables offset DAC)")
    ap.add_argument("--web", default=os.path.normpath(os.path.join(HERE, "..", "web")))
    ap.add_argument("--calib", default=os.path.join(HERE, "calib.json"))
    ap.add_argument("--record", metavar="FILE",
                    help="append every sent frame: *.csv = volts, else binary WS packets")
    ap.add_argument("-v", "--verbose", action="store_true")
    args = ap.parse_args(argv)
    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO,
                        format="%(asctime)s %(levelname)-7s %(name)s: %(message)s",
                        datefmt="%H:%M:%S")
    logging.getLogger("websockets").setLevel(logging.WARNING)
    try:
        asyncio.run(amain(args))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
