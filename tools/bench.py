#!/usr/bin/env python3
"""Hardware integration bench for daemon/tmcd3.lua (contract: docs/API.md section 1).

Run only, with the daemon running on the scope and the scope
attached over USB (server/scoped.py must NOT be running: it holds the TMC interface).

    python3 tools/bench.py              # real hardware via server/tmc.py (pyusb)
    python3 tools/bench.py --dry-run    # no hardware: built-in fake daemon, tests the bench itself
    options: --seconds 5   --min-fps 50   --quit   --timeout-test   --json out.json

Exit code 0 = no FAIL (SKIP/INFO allowed), 1 = at least one FAIL.
The bench only writes registers back with the value it just read (reg 0x2c) and sets
N / T; it never sends S or A with new values.  It restores N=4000 T=100 at the end.
"""
import argparse, json, os, struct, sys, time, statistics

HERE = os.path.dirname(os.path.abspath(__file__))
HDR = struct.Struct("<4sIHBBI")

# ---------------------------------------------------------------- transports
class RealTransport:
    def __init__(self):
        sys.path.insert(0, os.path.join(HERE, "..", "server"))
        import tmc                       # claims the USB interface on import
        self.tmc = tmc
    def ask(self, cmd, maxlen=2048, timeout=3000):
        self.tmc.tmc_write(cmd)
        return self.tmc.tmc_read(maxlen=maxlen, timeout=timeout)

class FakeDaemon:
    """Python model of the tmcd3 contract (for --dry-run)."""
    def __init__(self):
        self.regs = {0x2c: 0x0001, 0x0d: 0x0003, 0x0e: 0x0400}
        self.N = 4000; self.T = 100; self.seq = 0; self.alive = True
    def ask(self, cmd, maxlen=2048, timeout=3000):
        c = cmd.strip(); op = c.split()[:1]
        op = op[0].upper() if op else ""
        w = c.split()
        try:
            if op == "F?":
                time.sleep(0.004); self.seq += 1
                n = self.N
                ch = bytes((i * 7) % 251 for i in range(n))
                return HDR.pack(b"TO12", self.seq, n, 1, 2, 0) + ch + ch
            if op == "R" and len(w) == 2 and int(w[1], 16) <= 0x3F:
                return b"%04X" % self.regs.get(int(w[1], 16), 0)
            if op == "W" and len(w) == 3 and int(w[1], 16) <= 255 and int(w[2], 16) <= 0xFFFF:
                self.regs[int(w[1], 16)] = int(w[2], 16); return b"OK"
            if op == "B":
                items = [i.split() for i in c[1:].split(";") if i.strip()]
                for it in items:
                    k = it[0].upper()
                    if k not in ("W", "S", "A") or len(it) != (2 if k == "S" else 3): raise ValueError
                    [int(x, 16) for x in it[1:]]
                if not items: raise ValueError
                for it in items:
                    if it[0].upper() == "W": self.regs[int(it[1], 16)] = int(it[2], 16)
                return b"OK"
            if op == "N" and 1 <= int(w[1]) <= 16000: self.N = int(w[1]); return b"OK"
            if op == "T" and 0 <= int(w[1]) <= 60000: self.T = int(w[1]); return b"OK"
            if op == "V": return b"TMCD3 1"
            if op == "Q": return b"BYE"
        except (ValueError, IndexError):
            pass
        return b"ERR bad command"

# ---------------------------------------------------------------- bench
class Bench:
    def __init__(self, tr, a):
        self.tr, self.a, self.rows = tr, a, []
    def row(self, name, status, detail=""):
        self.rows.append((name, status, detail))
        print("%-4s %-34s %s" % (status, name, detail), flush=True)
    def ask(self, cmd, maxlen=2048, timeout=3000):
        return self.tr.ask(cmd, maxlen=maxlen, timeout=timeout)
    def ask_s(self, cmd):
        return self.ask(cmd).decode("ascii", "replace").strip()
    def frame(self, n=None, timeout=5000):
        n = n or self.n
        t = time.perf_counter()
        d = self.ask("F?", maxlen=16 + 2 * n + 64, timeout=timeout)
        return d, time.perf_counter() - t
    def parse(self, d):
        if len(d) < 16: return None
        m, seq, npts, flags, nch, res = HDR.unpack(d[:16])
        return dict(magic=m, seq=seq, npts=npts, flags=flags, nch=nch, res=res, body=d[16:])

    def expect_err(self, cmd):
        try:
            r = self.ask_s(cmd)
        except Exception as e:
            self.row("err: " + repr(cmd), "FAIL", "exception " + repr(e)); return
        self.row("err: " + repr(cmd), "PASS" if r.startswith("ERR") else "FAIL", r[:60])

    def run(self):
        a = self.a
        self.n = 4000
        # -- identity / liveness
        try:
            v = self.ask_s("V")
        except Exception as e:
            self.row("V (identity)", "FAIL", "no reply: %r" % e); return
        self.row("V (identity)", "PASS" if v.startswith("TMCD3") else "FAIL", v[:60])
        if not v.startswith("TMCD3"):
            self.row("abort", "FAIL", "not tmcd3 (tmcd2 running?) - stop here"); return
        # -- register reads
        saved = {}
        for reg in ("0d", "0e", "2c", "02"):
            r = self.ask_s("R " + reg)
            ok = len(r) == 4 and all(c in "0123456789ABCDEF" for c in r)
            self.row("R " + reg, "PASS" if ok else "FAIL", r)
            if ok: saved[reg] = r
        if "2c" not in saved:
            self.row("abort", "FAIL", "cannot read 2c"); return
        # -- write / readback / batch (same value only)
        v2c = saved["2c"]
        r = self.ask_s("W 2c " + v2c); self.row("W 2c <same>", "PASS" if r == "OK" else "FAIL", r)
        r = self.ask_s("R 2c"); self.row("W/R 2c roundtrip", "PASS" if r == v2c else "FAIL", "%s vs %s" % (r, v2c))
        r = self.ask_s("B W 2c %s;W 2c %s" % (v2c, v2c)); self.row("B W;W (same value)", "PASS" if r == "OK" else "FAIL", r)
        r = self.ask_s("R 2c"); self.row("batch left 2c intact", "PASS" if r == v2c else "FAIL", r)
        r = self.ask_s("B W 2c %s;S zz" % v2c)
        self.row("B with bad item -> ERR", "PASS" if r.startswith("ERR") else "FAIL", r[:60])
        self.row("S / A / real writes", "SKIP", "not sent by bench (would change relays/ADC)")
        # -- error replies: daemon must answer and stay alive
        for bad in ("X", "W", "W zz 1", "W 1", "R", "R zz", "R 40", "N 0", "N 16001", "N x", "T -1", "T 60001", "FOO", "B", "B W 2c "+v2c+";S"):
            self.expect_err(bad)
        r = self.ask_s("R 0d"); self.row("alive after errors", "PASS" if len(r) == 4 else "FAIL", r)
        # -- single frame
        r = self.ask_s("N 4000"); self.row("N 4000", "PASS" if r == "OK" else "FAIL", r)
        self.ask_s("T 2000")
        d, dt = self.frame(4000)
        p = self.parse(d)
        ok = p and p["magic"] == b"TO12" and p["npts"] == 4000 and p["nch"] == 2 and len(d) == 16 + 8000 and p["res"] == 0
        self.row("F? header/length", "PASS" if ok else "FAIL",
                 "len=%d %s" % (len(d), "" if not p else "seq=%d flags=%d npts=%d nch=%d" % (p["seq"], p["flags"], p["npts"], p["nch"])))
        if not ok: self.row("abort", "FAIL", "bad frame, skipping rest"); return
        fl = p["flags"]
        self.row("F? flags valid", "PASS" if fl in (1, 2, 6) else "FAIL", "flags=%d (1=trig 2=auto 6=timeout)" % fl)
        c1, c2 = p["body"][:4000], p["body"][4000:]
        self.row("samples vary (signal?)", "PASS" if (max(c1) != min(c1) or max(c2) != min(c2)) else "INFO",
                 "CH1 %d..%d  CH2 %d..%d (flat = nothing connected / probe off)" % (min(c1), max(c1), min(c2), max(c2)))
        # -- sequence numbers
        d2, _ = self.frame(4000); p2 = self.parse(d2)
        self.row("seq +1 per F?", "PASS" if p2 and p2["seq"] == p["seq"] + 1 else "FAIL", "%d -> %s" % (p["seq"], p2 and p2["seq"]))
        # -- N values and chunking
        for n in (1, 1000, 4080, 4081, 8000, 10000, 16000):
            r = self.ask_s("N %d" % n)
            if r != "OK": self.row("N %d" % n, "FAIL", r); continue
            self.n = n
            try:
                d, dt = self.frame(n, timeout=8000)
            except Exception as e:
                self.row("F? N=%d" % n, "FAIL", repr(e)); self.n = 4000; self.ask_s("N 4000"); continue
            p = self.parse(d)
            ok = p and len(d) == 16 + 2 * n and p["npts"] == n and p["magic"] == b"TO12"
            det = "len=%d %.1f ms" % (len(d), dt * 1e3)
            if ok and n > 4080:
                ch = p["body"][:n]
                diffs = sorted(abs(ch[i + 1] - ch[i]) for i in range(n - 1))
                lim = max(40, int(1.5 * diffs[int(len(diffs) * 0.99)]))
                bnd = [k for k in range(4080, n, 4080)]
                worst = max([abs(ch[k] - ch[k - 1]) for k in bnd] or [0])
                if worst > lim:
                    ok = False
                det += " chunk-boundary jump %d (limit %d)" % (worst, lim)
            self.row("F? N=%d" % n, "PASS" if ok else "FAIL", det)
        self.n = 4000; self.ask_s("N 4000")
        # -- timeouts
        t0 = time.perf_counter(); self.ask_s("T 0"); d, dt = self.frame()
        self.row("T 0: F? returns at once", "PASS" if dt < 0.15 else "FAIL", "%.1f ms" % (dt * 1e3))
        self.ask_s("T 100")
        if a.timeout_test:
            self.timeout_test(v2c)
        else:
            self.row("timeout flags=6", "SKIP", "use --timeout-test (disables auto trigger via 2c bit0)")
        # -- throughput: tight loop
        self.ask_s("T 2000")
        lat, gaps, last, fl_cnt = [], 0, None, {}
        t_end = time.perf_counter() + a.seconds; t_start = time.perf_counter(); nfr = 0
        while time.perf_counter() < t_end:
            d, dt = self.frame()
            p = self.parse(d)
            if not p or p["magic"] != b"TO12" or len(d) != 8016:
                self.row("throughput loop", "FAIL", "bad frame after %d" % nfr); break
            if last is not None and p["seq"] != last + 1: gaps += 1
            last = p["seq"]; lat.append(dt); nfr += 1; fl_cnt[p["flags"]] = fl_cnt.get(p["flags"], 0) + 1
        el = time.perf_counter() - t_start
        if nfr:
            fps = nfr / el
            lat.sort()
            self.row("throughput (tight loop)", "PASS" if fps >= a.min_fps else "FAIL",
                     "%.1f fps (min %.0f) over %d frames" % (fps, a.min_fps, nfr))
            self.row("latency F?->frame", "INFO", "median %.1f ms  p95 %.1f ms  max %.1f ms" % (
                statistics.median(lat) * 1e3, lat[int(len(lat) * .95) - 1] * 1e3, lat[-1] * 1e3))
            self.row("seq gaps in loop", "PASS" if gaps == 0 else "FAIL", "%d gaps; flags %s" % (gaps, fl_cnt))
        # -- pipelined (host busy 20 ms between requests)
        lat = []
        for _ in range(30):
            time.sleep(0.02); d, dt = self.frame(); lat.append(dt)
        lat.sort()
        self.row("pipelined (20 ms host gap)", "INFO", "median reply %.1f ms (should be USB time only)" % (statistics.median(lat) * 1e3))
        # -- batch applies and re-arms, frame still fine
        r = self.ask_s("B W 2c %s" % v2c); d, dt = self.frame()
        self.row("frame after batch", "PASS" if r == "OK" and len(d) == 8016 else "FAIL", "%s len=%d" % (r, len(d)))
        # -- restore
        self.ask_s("N 4000"); self.ask_s("T 100"); self.ask_s("W 2c " + v2c)
        if a.quit:
            r = self.ask_s("Q"); self.row("Q -> BYE", "PASS" if r == "BYE" else "FAIL", r + "  (watchdog now unpetted: reboot soon)")
        else:
            self.row("Q", "SKIP", "use --quit (stops pet of watchdog)")

    def timeout_test(self, v2c):
        v = int(v2c, 16)
        self.ask_s("W 2c %04X" % (v & ~1)); self.ask_s("T 300")
        d, dt = self.frame(); p = self.parse(d)
        if p and p["flags"] & 1:
            self.row("timeout flags=6 (T 300)", "SKIP", "signal triggers in normal mode; set an impossible level first")
        else:
            ok = p and p["flags"] == 6 and 0.25 <= dt <= 0.6
            self.row("timeout flags=6 (T 300)", "PASS" if ok else "FAIL", "flags=%s %.0f ms" % (p and p["flags"], dt * 1e3))
        self.ask_s("W 2c " + v2c); self.ask_s("T 100")

def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dry-run", action="store_true", help="use the built-in fake daemon, no hardware")
    ap.add_argument("--seconds", type=float, default=5.0)
    ap.add_argument("--min-fps", type=float, default=50.0)
    ap.add_argument("--timeout-test", action="store_true")
    ap.add_argument("--quit", action="store_true")
    ap.add_argument("--json")
    a = ap.parse_args()
    if a.dry_run:
        tr = FakeDaemon(); print("DRY RUN (fake daemon, no hardware)")
        a.seconds = min(a.seconds, 1.0)
    else:
        tr = RealTransport()
    b = Bench(tr, a)
    try:
        b.run()
    except Exception as e:
        b.row("bench exception", "FAIL", repr(e))
    print("\n=== SUMMARY ===")
    cnt = {}
    for n, s, d in b.rows: cnt[s] = cnt.get(s, 0) + 1
    for n, s, d in b.rows:
        if s == "FAIL": print("FAIL", n, d)
    print("  ".join("%s=%d" % kv for kv in sorted(cnt.items())))
    if a.json:
        json.dump(b.rows, open(a.json, "w"), indent=1)
    ok = cnt.get("FAIL", 0) == 0
    print("RESULT:", "PASS" if ok else "FAIL")
    sys.exit(0 if ok else 1)

if __name__ == "__main__":
    main()
