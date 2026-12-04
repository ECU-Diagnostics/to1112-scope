#!/usr/bin/env python3
"""Проверка СОДЕРЖИМОГО непрерывного потока (TO1S) по меандру генератора на CH1.

Что проверяется на отрезке потока:
  - непрерывность index внутри seg (дырка = index скачком, без смены seg);
  - флаги gap (bit0) в чанках;
  - частота меандра CH1 (и CH2 при --ch2) = sr / (2 * медиана полупериода) в пределах +-1 %
    от --freq; CH1 и CH2 должны совпадать между собой;
  - «кривые» полупериоды (отличие от медианы > 1 % + 2 отсчёта), первый и последний
    полупериоды каждого непрерывного отрезка не учитываются (они обрезаны буфером).

Прибор и сервер трогаются только на время теста: исходные tdiv, ch.0.on (CH1), ch.1.on (CH2)
и run запоминаются из state-сообщения и ВСЕГДА возвращаются в finally.

Пример:
  python3 tools/streamcheck.py --secs 5 --tdiv 0.01 --freq 1000 [--ch2]
Exit code: 0 - поток чистый, 1 - найдены проблемы (или ошибка связи).
"""
import argparse
import json
import re
import statistics
import struct
import time
from dataclasses import dataclass

from websockets.sync.client import connect

MAGIC = b"TO1S"
HDR_LEN = 40
STREAM_TDIV = 5e-3        # с этого tdiv сервер сам переходит в стрим
FLAG_GAP = 0x01
FLAG_PEAK = 0x08          # 4 доп. байта после CH2 (min/max), см. docs/API.md
TOL_FREQ = 0.01           # допуск частоты: +-1 %
CURVE_REL = 0.01          # полупериод «кривой», если |h - med| > 1 % * med + 2 отсчёта
CURVE_ABS = 2
MIN_SWING = 16            # размах кодов меньше этого = нет сигнала
MIN_HALVES = 4

_RUN_RE = re.compile(rb"0+|1+")


@dataclass
class Chunk:
    index: int
    seg: int
    n: int
    flags: int
    nch: int
    sr: float
    t_end: float
    ch: tuple  # bytes per channel (1 или 2 элемента)


def parse_chunk(buf):
    """Разбор одного бинарного TO1S-сообщения. Бросает ValueError, если формат не сходится."""
    buf = bytes(buf)
    if len(buf) < HDR_LEN:
        raise ValueError("короткий чанк")
    if buf[:4] != MAGIC:
        raise ValueError("нет магии TO1S")
    index, seg, n = struct.unpack_from("<QII", buf, 4)
    flags, nch = buf[20], buf[21]
    sr, t_end = struct.unpack_from("<dd", buf, 24)
    if nch not in (1, 2):
        raise ValueError(f"nch={nch}")
    extra = 4 if flags & FLAG_PEAK else 0
    if len(buf) != HDR_LEN + n * nch + extra:
        raise ValueError(f"длина {len(buf)} != {HDR_LEN + n * nch + extra} (n={n}, nch={nch})")
    ch = tuple(buf[HDR_LEN + k * n: HDR_LEN + (k + 1) * n] for k in range(nch))
    return Chunk(index, seg, n, flags, nch, sr, t_end, ch)


def split_segments(chunks):
    """Делит чанки на непрерывные отрезки. Возвращает (отрезки, число дырок, число gap-флагов).

    Дырка = index не продолжает предыдущий чанк в том же seg. Смена seg - не дырка, а новый отрезок.
    """
    segs, cur, holes, gaps = [], [], 0, 0
    for c in chunks:
        if c.n == 0:
            continue
        if c.flags & FLAG_GAP:
            gaps += 1
        if cur:
            p = cur[-1]
            if c.seg != p.seg:
                segs.append(cur)
                cur = []
            elif c.index != p.index + p.n:
                holes += 1
                segs.append(cur)
                cur = []
        cur.append(c)
    if cur:
        segs.append(cur)
    return segs, holes, gaps


def interior_runs(data, mid):
    """Длины полупериодов (серий одного уровня относительно mid), без первой и последней серии."""
    table = bytes(0x31 if i > mid else 0x30 for i in range(256))
    s = bytes(data).translate(table)
    runs = [m.end() - m.start() for m in _RUN_RE.finditer(s)]
    return runs[1:-1]


def analyze_halves(halves, sr, freq, tol=TOL_FREQ):
    """Частота по медиане полупериода и число кривых полупериодов."""
    if len(halves) < MIN_HALVES:
        return {"halves": len(halves), "median": None, "freq": None, "freq_err": None,
                "ok_freq": False, "curved": 0}
    med = statistics.median(halves)
    f = sr / (2 * med)
    curved = sum(1 for h in halves if abs(h - med) > CURVE_REL * med + CURVE_ABS)
    return {"halves": len(halves), "median": med, "freq": f, "freq_err": (f - freq) / freq,
            "ok_freq": abs(f - freq) <= tol * freq, "curved": curved}


def evaluate(chunks, freq, ch2=False, bad=0, tol=TOL_FREQ):
    """Чистая функция анализа: список Chunk -> итог с перечнем причин провала."""
    fails = []
    if bad:
        fails.append(f"битых чанков: {bad}")
    if not chunks:
        return {"ok": False, "fails": fails + ["нет чанков TO1S"], "chunks": 0, "bad": bad,
                "samples": 0, "holes": 0, "gap_flags": 0, "sr": None, "sr_range": None, "channels": {}}
    segs, holes, gaps = split_segments(chunks)
    if holes:
        fails.append(f"дырки в index: {holes}")
    if gaps:
        fails.append(f"чанков с флагом gap: {gaps}")
    nch = min(c.nch for c in chunks)
    if ch2 and nch < 2:
        fails.append("CH2 не пришёл в потоке (nch=1), хотя запрошен --ch2")
    sr = chunks[-1].sr
    srs = [c.sr for c in chunks]
    channels = {}
    for k in ([0, 1] if ch2 else [0]):
        if k >= nch:
            continue
        name = f"CH{k + 1}"
        datas = [b"".join(c.ch[k] for c in seg) for seg in segs]
        lo = min(min(d) for d in datas)
        hi = max(max(d) for d in datas)
        if hi - lo < MIN_SWING:
            fails.append(f"{name}: нет сигнала (размах {hi - lo} кодов)")
            channels[name] = {"swing": hi - lo, "halves": 0, "freq": None, "ok_freq": False, "curved": 0}
            continue
        mid = (lo + hi) // 2
        halves = [h for d in datas for h in interior_runs(d, mid)]
        info = analyze_halves(halves, sr, freq, tol)
        info["swing"] = hi - lo
        channels[name] = info
        if info["freq"] is None:
            fails.append(f"{name}: мало полупериодов ({info['halves']})")
            continue
        if not info["ok_freq"]:
            fails.append(f"{name}: частота {info['freq']:.3f} Гц, ожидалась {freq:g} Гц (±{tol:.0%})")
        if info["curved"]:
            fails.append(f"{name}: кривых полупериодов {info['curved']}")
    if "CH1" in channels and "CH2" in channels:
        f1, f2 = channels["CH1"].get("freq"), channels["CH2"].get("freq")
        if f1 and f2 and abs(f1 - f2) > tol * f1:
            fails.append(f"CH1 и CH2 различаются по частоте: {f1:.3f} и {f2:.3f} Гц")
    return {"ok": not fails, "fails": fails, "chunks": len(chunks), "bad": bad,
            "samples": sum(c.n for c in chunks), "holes": holes, "gap_flags": gaps,
            "sr": sr, "sr_range": (min(srs), max(srs)), "channels": channels}


# ---------- работа с сервером (не запускать против живого прибора без разрешения) ----------

def _send(ws, obj):
    ws.send(json.dumps(obj))


def _set(ws, path, value):
    _send(ws, {"cmd": "set", "path": path, "value": value})


def _recv_state(ws, pred=None, timeout=5.0):
    end = time.monotonic() + timeout
    while True:
        left = end - time.monotonic()
        if left <= 0:
            raise TimeoutError("нет подходящего state-сообщения от сервера")
        try:
            m = ws.recv(timeout=min(left, 0.5))
        except TimeoutError:
            continue
        if not isinstance(m, str):
            continue
        try:
            msg = json.loads(m)
        except ValueError:
            continue
        if msg.get("type") == "state":
            st = msg.get("state", {})
            if pred is None or pred(st):
                return st


def collect(ws, secs, settle=0.5):
    """Собирает TO1S-чанки за secs секунд после settle. Возвращает (чанки, число битых)."""
    chunks, bad = [], 0
    t0 = time.monotonic() + settle
    end = t0 + secs
    while time.monotonic() < end:
        try:
            m = ws.recv(timeout=0.5)
        except TimeoutError:
            continue
        if isinstance(m, str) or time.monotonic() < t0:
            continue
        if bytes(m[:4]) != MAGIC:
            continue
        try:
            chunks.append(parse_chunk(m))
        except ValueError:
            bad += 1
    return chunks, bad


def _same_as_orig(st, orig):
    return (abs(float(st["tdiv"]) - orig["tdiv"]) < 1e-9
            and bool(st["ch"][1]["on"]) == orig["ch1_on"])


def _restore(ws, orig, run_changed):
    errs = []
    try:
        _set(ws, "tdiv", orig["tdiv"])
        _set(ws, "ch.1.on", orig["ch1_on"])
        if run_changed:
            _send(ws, {"cmd": "stop"})
    except Exception as e:  # соединение могло упасть: фиксируем, не теряем исходную ошибку
        return [f"возврат не отправлен: {e}"]
    try:
        _recv_state(ws, pred=lambda st: _same_as_orig(st, orig), timeout=3.0)
    except Exception as e:
        errs.append(f"сервер не подтвердил возврат tdiv/CH2: {e}")
    return errs


def run_check(ws, args, settle=0.5):
    _send(ws, {"cmd": "get_state"})
    st = _recv_state(ws)
    ch = st.get("ch") or []
    if len(ch) < 2:
        raise RuntimeError("в state нет двух каналов")
    orig = {"tdiv": float(st["tdiv"]), "ch0_on": bool(ch[0]["on"]), "ch1_on": bool(ch[1]["on"])}
    if not orig["ch0_on"]:
        raise RuntimeError("CH1 выключен: генератор должен быть на CH1, ничего не меняю")
    run_known = "run" in st
    run_changed = False
    try:
        _set(ws, "tdiv", args.tdiv)
        if args.ch2:
            _set(ws, "ch.1.on", True)
        if run_known and not st["run"]:
            run_changed = True
            _send(ws, {"cmd": "run"})
        chunks, bad = collect(ws, args.secs, settle)
        res = evaluate(chunks, args.freq, ch2=args.ch2, bad=bad)
    finally:
        errs = _restore(ws, orig, run_changed)
    res["restore_errors"] = errs
    if errs:
        res["ok"] = False
        res["fails"] = res.get("fails", []) + errs
    return res


def format_report(res, args):
    lines = [f"streamcheck {args.url}: tdiv={args.tdiv:g} secs={args.secs:g} freq={args.freq:g} ch2={args.ch2}"]
    if res["sr"] is not None:
        lo, hi = res["sr_range"]
        lines.append(f"чанков {res['chunks']} (битых {res['bad']}), отсчётов {res['samples']}, "
                     f"дырок {res['holes']}, gap-флагов {res['gap_flags']}, "
                     f"sr {res['sr']:.6g} (диапазон {lo:.6g}..{hi:.6g})")
    for name, info in res["channels"].items():
        if info.get("freq") is None:
            lines.append(f"{name}: размах {info.get('swing')}, полупериодов {info.get('halves')}")
        else:
            lines.append(f"{name}: размах {info['swing']}, полупериодов {info['halves']}, "
                         f"медиана {info['median']:g} отсч., частота {info['freq']:.3f} Гц "
                         f"({info['freq_err']:+.3%}), кривых {info['curved']}")
    if res["ok"]:
        lines.append("ИТОГ: OK")
    else:
        lines.append("ИТОГ: FAIL")
        lines += [f"  - {f}" for f in res["fails"]]
    return "\n".join(lines)


def parse_args(argv=None):
    p = argparse.ArgumentParser(description="Проверка содержимого потока TO1S по меандру на CH1")
    p.add_argument("--url", default="ws://127.0.0.1:8090/ws")
    p.add_argument("--secs", type=float, default=5.0, help="сколько секунд потока анализировать")
    p.add_argument("--tdiv", type=float, default=0.01, help="s/div на время теста (>= 5e-3, иначе не стрим)")
    p.add_argument("--ch2", action="store_true", help="включить CH2 на время теста и сравнить частоты")
    p.add_argument("--freq", type=float, default=1000.0, help="ожидаемая частота меандра, Гц")
    a = p.parse_args(argv)
    if a.secs <= 0:
        p.error("--secs должен быть > 0")
    if a.tdiv < STREAM_TDIV:
        p.error("--tdiv должен быть >= 5e-3 (стрим включается с 5 ms/div)")
    if a.freq <= 0:
        p.error("--freq должен быть > 0")
    return a


def main(argv=None):
    args = parse_args(argv)
    try:
        with connect(args.url, max_size=None, open_timeout=5) as ws:
            res = run_check(ws, args)
    except Exception as e:
        print(f"streamcheck: ОШИБКА: {e}")
        return 1
    print(format_report(res, args))
    return 0 if res["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
