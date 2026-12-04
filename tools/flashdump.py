#!/usr/bin/env python3
"""Full flash backup over USB-TMC (daemon/tmcd3.lua "D" command).
Stop server/scoped.py first (it holds the TMC interface).
    python3 tools/flashdump.py ~/to1112/backup
Writes mtdN.bin per partition, mtd.txt, errors.txt, SHA256SUMS. Resumable."""
import os, re, sys, hashlib
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "server"))
import tmc

CH = 8192
out = os.path.expanduser(sys.argv[1] if len(sys.argv) > 1 else "~/to1112/backup")
os.makedirs(out, exist_ok=True)

def ask(cmd, maxlen=CH + 64, timeout=5000):
    tmc.tmc_write(cmd)
    return tmc.tmc_read(maxlen=maxlen, timeout=timeout)

assert ask("V").startswith(b"TMCD3"), "daemon not answering"
mtd = ask("X cat /proc/mtd")[1:].decode()
open(os.path.join(out, "mtd.txt"), "w").write(mtd)
for cmd, fn in (("X cat /proc/cmdline; uname -a; df; cat /proc/partitions", "sysinfo.txt"),
                ("X ls -laR /dso /etc", "ls.txt")):
    open(os.path.join(out, fn), "wb").write(ask(cmd)[1:])
parts = [(int(m[0]), int(m[1], 16), m[2]) for m in re.findall(r"mtd(\d+): ([0-9a-f]+) \S+ \"([^\"]+)\"", mtd)]
errs = open(os.path.join(out, "errors.txt"), "a")
nerr = 0
for n, size, name in parts:
    fn = os.path.join(out, "mtd%d_%s.bin" % (n, name))
    have = os.path.getsize(fn) if os.path.exists(fn) else 0
    have -= have % CH
    with open(fn, "r+b" if have else "wb") as f:
        f.truncate(have); f.seek(have)
        off = have
        while off < size:
            ln = min(CH, size - off)
            for attempt in range(3):
                r = ask("D /dev/mtd%d %x %x" % (n, off, ln))
                if r[:1] == b"D" and len(r) == ln + 1: break
            else:
                errs.write("mtd%d off 0x%x: %r\n" % (n, off, r[:40])); errs.flush()
                nerr += 1
                r = b"D" + b"\xff" * ln
            f.write(r[1:]); off += ln
            if off % (1 << 20) == 0:
                print("mtd%d %s %d/%d MB" % (n, name, off >> 20, size >> 20), flush=True)
    print("done mtd%d %s" % (n, name), flush=True)
with open(os.path.join(out, "SHA256SUMS"), "w") as s:
    for n, size, name in parts:
        fn = "mtd%d_%s.bin" % (n, name)
        s.write("%s  %s\n" % (hashlib.sha256(open(os.path.join(out, fn), "rb").read()).hexdigest(), fn))
if nerr:
    # unreadable chunks were written as 0xFF: the image is not a faithful copy
    print("BACKUP_INCOMPLETE", nerr, "unreadable chunks, see", os.path.join(out, "errors.txt"))
    sys.exit(1)
print("BACKUP_OK", out)
