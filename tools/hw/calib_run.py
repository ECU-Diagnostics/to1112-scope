#!/usr/bin/env python3
"""Interactive calibration of the TO1112 scope (runs with minimal gear).

  python3 tools/hw/calib_run.py [--url ws://127.0.0.1:8090/ws] [--vref 1.52 ...] [--yes]

Step A "вход на землю" (fully automatic): both inputs are shorted (probe tip to its ground clip, or
  BNC to GND; with caps.gnd the server's own GND coupling is used instead).  For every vdiv range the
  mean raw code is measured and stored as the zero of that channel/range (calib.json "zero"; with the
  offset DAC driven, as "zero_res" = residual to ZERO_RAW).  The per-phase (mod K) means of the same
  data are stored as ch[k]["cores"] (per ADC core offsets for the future 1 ch 250 MS/s mode; stored
  only, the server does not apply them yet).
Step B gain: a known DC voltage (fresh 1.5 V battery, USB 5 V, ... measured with a multimeter; you type
  the reading, signed) on both inputs.  On the ranges where it fills 0.8..~3.5 div the measured
  codes/div is stored; the other ranges get the mean ratio of their attenuator group (low: <=200 mV/div,
  high: >=500 mV/div) or of all measured ranges, marked src="interp".  Several references can be
  entered one after another (more ranges become measurable).
The server writes everything into its --calib FILE (backward compatible: extra keys zero_res, src,
cores, meta.date) and shows "калибровано <дата>" in the status bar.

Safety: only WS commands (set / calib / calib_meta / get_calib), no raw, no register writes.  The
scope state (tdiv, vdiv, coupling, offset, probe, channel on, run, acq mode) is restored at the end
(also on Ctrl-C).  The old calibration is saved to calib_backup_<time>.json first; to undo, stop the
server and copy it over the server's calib file.
"""
import argparse
import asyncio
import datetime
import json
import math
import struct
import sys
import time

import websockets

NOM_CPD = 25.0                 # phoenix fixed value (hwmap CPD)
ZERO_RAW = 128.0
NAMES = ["500uV", "1mV", "2mV", "5mV", "10mV", "20mV", "50mV", "100mV", "200mV", "500mV", "1V", "2V", "5V", "10V"]
VDIV = [500e-6, 1e-3, 2e-3, 5e-3, 10e-3, 20e-3, 50e-3, 0.1, 0.2, 0.5, 1.0, 2.0, 5.0, 10.0]
HIGH = 9                        # first range index with the x10 attenuator group (500 mV/div and up)
STREAM_TDIV = 0.01              # >= 5 ms/div -> stream (continuous samples)
CH = (0, 1)


class Acc:
    """per-channel sums over the chunks received since reset()"""

    def __init__(self, k):
        self.k = k
        self.reset()

    def reset(self):
        self.n = [0, 0]
        self.s = [0.0, 0.0]
        self.ss = [0.0, 0.0]
        self.ph = [[0.0] * self.k, [0.0] * self.k]
        self.pn = [[0] * self.k, [0] * self.k]
        self.clip = [0, 0]

    def add(self, index, n, c1, c2):
        for ch, c in ((0, c1), (1, c2)):
            self.n[ch] += n
            self.s[ch] += sum(c)
            self.ss[ch] += sum(x * x for x in c)
            self.clip[ch] += c.count(0) + c.count(255)
            for p in range(self.k):                 # phase = absolute sample index mod K
                sub = c[(p - index) % self.k::self.k]
                self.ph[ch][p] += sum(sub)
                self.pn[ch][p] += len(sub)

    def mean(self, ch):
        return self.s[ch] / self.n[ch]

    def std(self, ch):
        m = self.mean(ch)
        return math.sqrt(max(0.0, self.ss[ch] / self.n[ch] - m * m))

    def phases(self, ch):
        return [a / b if b else float("nan") for a, b in zip(self.ph[ch], self.pn[ch])]


class Scope:
    def __init__(self, ws, k):
        self.ws = ws
        self.state = None
        self.caps = {}
        self.vdivs = VDIV
        self.meta = None          # last {"type":"stream"} message
        self.calib = None
        self.calibrated = None
        self.acc = Acc(k)
        self.counting = False
        self.err = []
        self.task = asyncio.ensure_future(self._rx())

    async def _rx(self):
        try:
            await self._loop()
        except websockets.ConnectionClosed:
            pass

    async def _loop(self):
        async for m in self.ws:
            if isinstance(m, str):
                j = json.loads(m)
                t = j.get("type")
                if t == "state":
                    self.state, self.caps = j["state"], j.get("caps", {})
                    self.vdivs = j.get("vdivs", VDIV)
                    self.calibrated = j.get("calibrated")
                elif t == "stream":
                    self.meta = j
                elif t == "calib":
                    self.calib = j["calib"]
                elif t == "error":
                    self.err.append(j.get("msg"))
                    print("  сервер: ошибка:", j.get("msg"))
            elif m[:4] == b"TO1S" and self.counting and self.meta:
                index, seg, n = struct.unpack_from("<QII", m, 4)
                if seg == self.meta.get("seg"):
                    self.acc.add(index, n, m[40:40 + n], m[40 + n:40 + 2 * n])

    async def send(self, **kw):
        await self.ws.send(json.dumps(kw))

    async def set(self, path, value):
        await self.send(cmd="set", path=path, value=value)

    async def wait(self, pred, what, timeout=6.0):
        end = time.time() + timeout
        while time.time() < end:
            if pred():
                return
            await asyncio.sleep(0.05)
        raise RuntimeError("нет ответа сервера: " + what)

    def meta_ok(self, vd):
        m = self.meta
        return bool(m) and all(abs(m["ch"][k]["vdiv"] / vd[k] - 1) < 1e-6 and m["ch"][k]["on"] for k in CH)

    async def measure(self, vd, secs, settle=0.35):
        """set both channels to vdiv vd[k] (probe 1), wait for the matching stream meta, settle, then
        average `secs` of samples.  Returns (acc, meta)."""
        self.counting = False
        self.meta = None
        for k in CH:
            await self.set("ch.%d.vdiv" % k, vd[k])
        await self.wait(lambda: self.meta_ok(vd), "stream meta for vdiv %s" % vd)
        await asyncio.sleep(settle)
        seg = self.meta["seg"]
        self.acc.reset()
        self.counting = True
        await self.wait(lambda: self.acc.n[0] >= 4000, "stream chunks")
        end = time.time() + secs
        while time.time() < end:
            await asyncio.sleep(0.05)
        self.counting = False
        if self.meta["seg"] != seg or not self.meta_ok(vd):
            raise RuntimeError("конфигурация изменилась во время замера (сменился seg)")
        return self.acc, self.meta


def ask(prompt, yes=False):
    if yes:
        print(prompt, "[авто]")
        return ""
    return input(prompt)


async def aask(prompt, yes=False):
    return await asyncio.get_running_loop().run_in_executor(None, ask, prompt, yes)


def group(i):
    return 1 if i >= HIGH else 0


async def step_a(sc, args, use_gnd):
    print("\n=== Шаг А: нули на всех пределах ===")
    offset_mode = bool(sc.caps.get("offset"))
    for k in CH:
        await sc.set("ch.%d.coupling" % k, "GND" if use_gnd else "DC")
        await sc.set("ch.%d.probe" % k, 1)
        await sc.set("ch.%d.offset" % k, 0)
        await sc.set("ch.%d.bwlimit" % k, False)
    zeros = [{}, {}]
    cores = [None, None]
    for i, name in enumerate(NAMES):
        vd = [sc.vdivs[i]] * 2
        acc, meta = await sc.measure(vd, args.seconds)
        line = []
        for k in CH:
            m, sd = acc.mean(k), acc.std(k)
            if sd > args.max_std and not args.no_sanity:
                line.append("CH%d %.2f (шум %.1f - пропуск, вход не на земле?)" % (k + 1, m, sd))
                continue
            z = m
            zeros[k][name] = z
            if offset_mode:
                await sc.send(cmd="calib", ch=k, range=name, zero_res=round(z - ZERO_RAW, 2))
            else:
                await sc.send(cmd="calib", ch=k, range=name, zero=round(z, 2))
            line.append("CH%d нуль %.2f (шум %.2f)" % (k + 1, z, sd))
            if name == args.core_range:                       # phases of the same data -> core offsets
                ph = acc.phases(k)
                mean = sum(ph) / len(ph)
                cores[k] = {"k": args.cores, "range": name, "sr": meta.get("sr_nominal"),
                            "off": [round(p - mean, 3) for p in ph],
                            "note": "mean(sample idx mod K)-mean at the stream rate, not applied by the server"}
        print("  %-6s " % name + "   ".join(line))
    return zeros, cores


def pick_ranges(V, zero_of, sc):
    """ranges where the reference fills >= 0.8 div and stays inside the ADC window; best (most codes) first"""
    out = []
    for i, name in enumerate(NAMES):
        div = abs(V) / sc.vdivs[i]
        z = zero_of(i)
        head = ((250.0 - z) if V > 0 else (z - 5.0)) / NOM_CPD
        if div >= 0.8 and div <= head - 0.15:
            out.append((div, i))
    out.sort(reverse=True)
    return [i for _, i in out[:4]]


async def step_b(sc, args, zeros):
    print("\n=== Шаг Б: усиление по известному постоянному напряжению ===")
    for k in CH:
        await sc.set("ch.%d.coupling" % k, "DC")
        await sc.set("ch.%d.probe" % k, 1)
    meas = [{}, {}]          # ch -> range index -> [cpd,...]
    refs = list(args.vref)
    used = []
    while True:
        if refs:
            V = refs.pop(0)
        else:
            s = (await aask("\nНапряжение эталона по мультиметру, В (со знаком; Enter = достаточно): ", args.yes)).strip()
            if not s:
                break
            try:
                V = float(s.replace(",", "."))
            except ValueError:
                print("  не число")
                continue
        if V == 0:
            continue
        await aask("Подайте %+g В на CH1 и CH2 одновременно (плюс на центр, минус на землю), Enter: " % V, args.yes)
        rs = pick_ranges(V, lambda i: max(zero_est(zeros, 0, i), zero_est(zeros, 1, i)) if V > 0
                         else min(zero_est(zeros, 0, i), zero_est(zeros, 1, i)), sc)
        if not rs:
            print("  с %+g В ни один предел не подходит (нужно 0.8..3.5 дел)" % V)
            continue
        used.append(V)
        for i in rs:
            vd = [sc.vdivs[i]] * 2
            acc, meta = await sc.measure(vd, args.seconds)
            line = []
            for k in CH:
                m, sd = acc.mean(k), acc.std(k)
                z, cpd0, vdiv = float(meta["ch"][k]["zero"]), float(meta["ch"][k]["cpd"]), vd[k]
                if acc.clip[k] or not (4 < m < 251) or (sd > args.max_std and not args.no_sanity):
                    line.append("CH%d: пропуск (клип/шум %.1f, среднее %.1f)" % (k + 1, sd, m))
                    continue
                cpd = (m - z) * vdiv / V
                if not (0.75 < cpd / NOM_CPD < 1.25) and not args.no_sanity:
                    line.append("CH%d: cpd %.2f вне ±25%% - отброшено (эталон/подключение?)" % (k + 1, cpd))
                    continue
                meas[k].setdefault(i, []).append(cpd)
                line.append("CH%d: %.2f кодов/дел (%+.2f%% от 25)" % (k + 1, cpd, (cpd / NOM_CPD - 1) * 100))
            print("  %+g В на %-6s (%.1f дел)  " % (V, NAMES[i], abs(V) / vd[0]) + "   ".join(line))
    gains = [{}, {}]
    for k in CH:
        if not meas[k]:
            print("  CH%d: нет замеров усиления, cpd не меняется" % (k + 1))
            continue
        avg = {i: sum(v) / len(v) for i, v in meas[k].items()}
        ratios = {i: c / NOM_CPD for i, c in avg.items()}
        allr = sum(ratios.values()) / len(ratios)
        for i, name in enumerate(NAMES):
            if i in avg:
                gains[k][name] = (avg[i], "meas")
            else:
                g = [r for j, r in ratios.items() if group(j) == group(i)]
                gains[k][name] = (NOM_CPD * (sum(g) / len(g) if g else allr), "interp")
    return gains, used


def zero_est(zeros, k, i):
    return zeros[k].get(NAMES[i], 128.0)


async def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--url", default="ws://127.0.0.1:8090/ws")
    ap.add_argument("--vref", type=float, action="append", default=[], help="reference voltage(s) without prompting")
    ap.add_argument("--seconds", type=float, default=0.8, help="averaging time per range")
    ap.add_argument("--max-std", type=float, default=3.0, help="codes; larger noise = not a DC/short -> skipped")
    ap.add_argument("--cores", type=int, default=4, help="K for the per-ADC-core offsets (index mod K)")
    ap.add_argument("--core-range", default="100mV", help="range whose zero data is also used for the core offsets")
    ap.add_argument("--no-gain", action="store_true", help="only step A")
    ap.add_argument("--no-sanity", action="store_true", help="(mock/tests) skip the noise and ±25%% checks")
    ap.add_argument("--yes", action="store_true", help="no prompts (use with --vref; for the mock)")
    args = ap.parse_args()

    async with websockets.connect(args.url, max_size=None, ping_interval=None) as ws:
        sc = Scope(ws, args.cores)
        await sc.wait(lambda: sc.state is not None, "state")
        await sc.send(cmd="get_calib")
        await sc.wait(lambda: sc.calib is not None, "calib")
        bk = "calib_backup_%s.json" % datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
        with open(bk, "w") as f:
            json.dump(sc.calib, f, indent=1)
        print("старая калибровка сохранена в", bk)
        saved = json.loads(json.dumps(sc.state))
        try:
            use_gnd = bool(sc.caps.get("gnd"))
            if use_gnd:
                await aask("Вход на землю делает прибор (coupling GND). Enter - начать: ", args.yes)
            else:
                await aask("Замкните вход CH1 и CH2 на землю (кончик щупа на зажим массы или BNC на корпус), Enter: ", args.yes)
            for k in CH:
                await sc.set("ch.%d.on" % k, True)
            await sc.set("acq.mode", "normal")
            await sc.set("tdiv", STREAM_TDIV)
            await sc.set("run", True)
            await sc.wait(lambda: sc.meta is not None, "stream (tdiv >= 5 мс/дел)")
            zeros, cores = await step_a(sc, args, use_gnd)
            gains, used = [{}, {}], []
            if not args.no_gain:
                gains, used = await step_b(sc, args, zeros)
            for k in CH:
                for name, (cpd, src) in gains[k].items():
                    await sc.send(cmd="calib", ch=k, range=name, cpd=round(cpd, 3), src=src)
            meta = {"date": datetime.datetime.now().replace(microsecond=0).isoformat(),
                    "zero_by": "gnd" if use_gnd else "short", "gain_refs_V": used,
                    "gain_ref_note": "multimeter reading entered by the user", "tool": "tools/hw/calib_run.py"}
            await sc.send(cmd="calib_meta", meta=meta, cores=cores)
            await asyncio.sleep(0.5)
            print("\nГотово: калибровано", meta["date"])
        finally:                               # always put the scope back
            try:
                for k in CH:
                    c = saved["ch"][k]
                    for key in ("probe", "vdiv", "coupling", "offset", "bwlimit", "on"):
                        await sc.set("ch.%d.%s" % (k, key), c[key])
                await sc.set("tdiv", saved["tdiv"])
                await sc.set("acq.mode", saved.get("acq", {}).get("mode", "normal"))
                await sc.set("run", saved.get("run", True))
                await asyncio.sleep(0.5)
                print("настройки прибора восстановлены")
            except Exception as e:             # noqa: BLE001
                print("не удалось восстановить настройки:", e, file=sys.stderr)
            sc.task.cancel()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("прервано")
