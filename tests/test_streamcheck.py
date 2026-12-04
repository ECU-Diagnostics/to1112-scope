"""Юнит-тесты tools/streamcheck.py на синтетическом меандре. Сервер и прибор не нужны."""
import copy
import json
import os
import struct
import sys
import unittest
from collections import deque

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "tools"))
import streamcheck as sc  # noqa: E402

SR = 2.5e6
LO, HI = 40, 200


def make_chunk(index, seg, ch1, ch2=None, sr=SR, flags=0):
    n = len(ch1)
    nch = 2 if ch2 is not None else 1
    hdr = sc.MAGIC + struct.pack("<QII", index, seg, n) + bytes([flags, nch, 0, 0]) + struct.pack("<dd", sr, 0.0)
    return hdr + bytes(ch1) + (bytes(ch2) if ch2 is not None else b"")


def runs_to_bytes(lengths, lo=LO, hi=HI, start_high=True):
    out = bytearray()
    for i, n in enumerate(lengths):
        level = hi if ((i % 2 == 0) == start_high) else lo
        out += bytes([level]) * n
    return bytes(out)


def square(freq, n, sr=SR, lo=LO, hi=HI):
    half = round(sr / (2 * freq))
    return runs_to_bytes([half] * (n // half + 2), lo, hi)[:n]


def parsed(index, seg, ch1, ch2=None, sr=SR, flags=0):
    return sc.parse_chunk(make_chunk(index, seg, ch1, ch2, sr, flags))


def one_seg(data, sr=SR, seg=1):
    return [parsed(0, seg, data, sr=sr)]


class ParseTest(unittest.TestCase):
    def test_roundtrip(self):
        c = sc.parse_chunk(make_chunk(1000, 3, bytes(range(10)), bytes(range(10, 20)), SR, flags=1))
        self.assertEqual((c.index, c.seg, c.n, c.flags, c.nch), (1000, 3, 10, 1, 2))
        self.assertEqual(c.sr, SR)
        self.assertEqual(c.ch[0], bytes(range(10)))
        self.assertEqual(c.ch[1], bytes(range(10, 20)))

    def test_bad_magic(self):
        buf = bytearray(make_chunk(0, 1, b"\x01\x02"))
        buf[:4] = b"XXXX"
        with self.assertRaises(ValueError):
            sc.parse_chunk(bytes(buf))

    def test_bad_length(self):
        with self.assertRaises(ValueError):
            sc.parse_chunk(make_chunk(0, 1, b"\x01\x02") + b"x")

    def test_peak_extra_bytes(self):
        buf = make_chunk(0, 1, b"\x10\x20", b"\x30\x40", flags=sc.FLAG_PEAK) + b"\x01\x02\x03\x04"
        c = sc.parse_chunk(buf)
        self.assertEqual(c.ch[1], b"\x30\x40")


class SplitTest(unittest.TestCase):
    def test_contiguous_no_holes(self):
        a = parsed(0, 1, b"\x01" * 10)
        b = parsed(10, 1, b"\x02" * 5)
        segs, holes, gaps = sc.split_segments([a, b])
        self.assertEqual((len(segs), holes, gaps), (1, 0, 0))

    def test_hole_counted(self):
        a = parsed(0, 1, b"\x01" * 10)
        b = parsed(15, 1, b"\x02" * 5)
        segs, holes, _ = sc.split_segments([a, b])
        self.assertEqual(holes, 1)
        self.assertEqual(len(segs), 2)

    def test_seg_change_is_not_hole(self):
        a = parsed(0, 1, b"\x01" * 10)
        b = parsed(0, 2, b"\x02" * 5)
        _, holes, _ = sc.split_segments([a, b])
        self.assertEqual(holes, 0)

    def test_gap_flag_counted(self):
        a = parsed(0, 1, b"\x01" * 10, flags=sc.FLAG_GAP)
        b = parsed(10, 1, b"\x02" * 5)
        _, _, gaps = sc.split_segments([a, b])
        self.assertEqual(gaps, 1)


class HalfPeriodTest(unittest.TestCase):
    def test_square_halves_exact(self):
        halves = sc.interior_runs(square(1000, 25000), (LO + HI) // 2)
        self.assertEqual(len(halves), 18)
        self.assertEqual(set(halves), {1250})

    def test_analyze_freq_exact(self):
        info = sc.analyze_halves([1250] * 20, SR, 1000)
        self.assertAlmostEqual(info["freq"], 1000.0)
        self.assertTrue(info["ok_freq"])
        self.assertEqual(info["curved"], 0)

    def test_analyze_too_few(self):
        info = sc.analyze_halves([1250, 1250], SR, 1000)
        self.assertFalse(info["ok_freq"])
        self.assertIsNone(info["freq"])


class EvaluateTest(unittest.TestCase):
    def test_clean_single_chunk_ok(self):
        res = sc.evaluate(one_seg(square(1000, 100000)), 1000)
        self.assertTrue(res["ok"], res["fails"])
        self.assertAlmostEqual(res["channels"]["CH1"]["freq"], 1000.0)
        self.assertEqual(res["channels"]["CH1"]["curved"], 0)

    def test_clean_split_into_chunks_ok(self):
        data = square(1000, 100000)
        sizes = [13000, 17000, 9000, 21000, 15000, 11000, 14000]
        assert sum(sizes) == len(data)
        chunks, pos, idx = [], 0, 0
        for s in sizes:
            chunks.append(parsed(idx, 1, data[pos:pos + s]))
            pos += s
            idx += s
        res = sc.evaluate(chunks, 1000)
        self.assertTrue(res["ok"], res["fails"])
        self.assertEqual(res["holes"], 0)
        self.assertEqual(res["channels"]["CH1"]["curved"], 0)

    def test_curved_half_detected(self):
        lengths = [1250] * 10 + [2500] + [1250] * 10
        res = sc.evaluate(one_seg(runs_to_bytes(lengths)), 1000)
        self.assertFalse(res["ok"])
        self.assertGreaterEqual(res["channels"]["CH1"]["curved"], 1)
        self.assertTrue(any("кривых" in f for f in res["fails"]))

    def test_wrong_frequency_fails(self):
        res = sc.evaluate(one_seg(square(2000, 100000)), 1000)
        self.assertFalse(res["ok"])
        self.assertTrue(any("частота" in f for f in res["fails"]))

    def test_frequency_tolerance_one_percent(self):
        res = sc.evaluate(one_seg(square(1000, 100000)), 1005)  # 0.5 % от 1005 -> в допуске
        self.assertTrue(res["ok"], res["fails"])
        res = sc.evaluate(one_seg(square(1000, 100000)), 1030)  # ~3 % -> провал
        self.assertFalse(res["ok"])

    def test_hole_fails(self):
        a = parsed(0, 1, square(1000, 50000))
        b = parsed(50100, 1, square(1000, 50000))
        res = sc.evaluate([a, b], 1000)
        self.assertFalse(res["ok"])
        self.assertEqual(res["holes"], 1)
        self.assertTrue(any("дырки" in f for f in res["fails"]))

    def test_gap_flag_fails(self):
        a = parsed(0, 1, square(1000, 50000), flags=sc.FLAG_GAP)
        res = sc.evaluate([a], 1000)
        self.assertFalse(res["ok"])
        self.assertEqual(res["gap_flags"], 1)

    def test_no_signal_fails(self):
        res = sc.evaluate(one_seg(b"\x80" * 50000), 1000)
        self.assertFalse(res["ok"])
        self.assertTrue(any("нет сигнала" in f for f in res["fails"]))

    def test_ch2_same_frequency_ok(self):
        sq = square(1000, 100000)
        res = sc.evaluate([parsed(0, 1, sq, sq)], 1000, ch2=True)
        self.assertTrue(res["ok"], res["fails"])
        self.assertIn("CH2", res["channels"])

    def test_ch2_frequency_mismatch_fails(self):
        res = sc.evaluate([parsed(0, 1, square(1000, 100000), square(2000, 100000))], 1000, ch2=True)
        self.assertFalse(res["ok"])
        self.assertTrue(any("различаются" in f for f in res["fails"]))

    def test_ch2_missing_fails(self):
        res = sc.evaluate(one_seg(square(1000, 100000)), 1000, ch2=True)
        self.assertFalse(res["ok"])
        self.assertTrue(any("nch=1" in f for f in res["fails"]))

    def test_no_chunks_fails(self):
        res = sc.evaluate([], 1000)
        self.assertFalse(res["ok"])

    def test_too_few_halves_fails(self):
        res = sc.evaluate(one_seg(runs_to_bytes([700] * 4)), 1000)  # 2 внутренних полупериода < MIN_HALVES
        self.assertFalse(res["ok"])
        self.assertTrue(any("мало полупериодов" in f for f in res["fails"]))


class FakeWS:
    """Имитация websockets-клиента: отвечает state-сообщениями на set/run/stop и отдаёт заготовленные чанки."""

    def __init__(self, state, chunks=(), fail_after=None):
        self.state = state
        self.sent = []
        self.queue = deque()
        self.chunks = list(chunks)
        self.calls = 0
        self.fail_after = fail_after

    def send(self, s):
        obj = json.loads(s)
        self.sent.append(obj)
        cmd = obj["cmd"]
        if cmd == "set":
            path = obj["path"]
            if path == "tdiv":
                self.state["tdiv"] = obj["value"]
            else:
                _, n, key = path.split(".")
                self.state["ch"][int(n)][key] = obj["value"]
        elif cmd == "run":
            self.state["run"] = True
        elif cmd == "stop":
            self.state["run"] = False
        self.queue.append(json.dumps({"type": "state", "state": copy.deepcopy(self.state)}))

    def recv(self, timeout=None):
        self.calls += 1
        if self.fail_after is not None and self.calls > self.fail_after:
            self.fail_after = None
            raise RuntimeError("связь оборвалась")
        if self.queue:
            return self.queue.popleft()
        if self.chunks:
            return self.chunks.pop(0)
        raise TimeoutError


def make_state(tdiv=0.002, ch1_on=True, ch2_on=False, run=True):
    return {"tdiv": tdiv, "ch": [{"on": ch1_on}, {"on": ch2_on}], "run": run}


def make_args(*extra):
    return sc.parse_args(["--secs", "0.05", *extra])


class RunCheckTest(unittest.TestCase):
    def test_happy_path_ok_and_restored(self):
        data = square(1000, 100000)
        chunks = [make_chunk(i * 2500, 1, data[i * 2500:(i + 1) * 2500]) for i in range(40)]
        ws = FakeWS(make_state(tdiv=0.002), chunks)
        res = sc.run_check(ws, make_args(), settle=0)
        self.assertTrue(res["ok"], res["fails"])
        self.assertEqual(res["restore_errors"], [])
        self.assertIn({"cmd": "set", "path": "tdiv", "value": 0.002}, ws.sent)
        self.assertEqual(ws.state["tdiv"], 0.002)

    def test_restores_after_error(self):
        ws = FakeWS(make_state(tdiv=0.002, ch2_on=False), fail_after=3)
        with self.assertRaises(RuntimeError):
            sc.run_check(ws, make_args("--ch2"), settle=0)
        self.assertIn({"cmd": "set", "path": "tdiv", "value": 0.002}, ws.sent)
        self.assertIn({"cmd": "set", "path": "ch.1.on", "value": False}, ws.sent)
        self.assertEqual(ws.state["tdiv"], 0.002)
        self.assertFalse(ws.state["ch"][1]["on"])

    def test_refuses_when_ch1_off(self):
        ws = FakeWS(make_state(ch1_on=False))
        with self.assertRaises(RuntimeError):
            sc.run_check(ws, make_args(), settle=0)
        self.assertEqual([m for m in ws.sent if m["cmd"] != "get_state"], [])


if __name__ == "__main__":
    unittest.main()
