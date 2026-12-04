#!/usr/bin/env python3
"""Upload a binary into the scope's /tmp through the RUNNING daemon (no flash writes).

NEEDS scoped started with --allow-shell (ws `raw` X is refused by default, docs/API.md).
Path: ws://localhost:8090/ws {"cmd":"raw","c":"X <shell>"} -> daemon X command.
Steps: compress (xz -9, or gzip -9 if the scope has no xz), base64 with a `begin-base64`
header, append to /tmp/<name>.b64 in chunks (< 3500 bytes per command), uudecode,
decompress into <dest>.part, md5sum compare, sync, md5 again, and only then mv over <dest>
(a /dso/ dest first keeps the old file as <dest>.prev via .prev.new + md5) (an existing binary
survives a failed transfer), chmod +x. The input must be an ARM 32-bit ELF (--no-elf-check to skip).

  push_bin.py rust/tmcd/dist/tmcd-armv5 [--dest /tmp/tmcd-armv5] [--url ws://localhost:8090/ws]
  push_bin.py FILE --dry-run      # encode only, nothing is sent (self-check of the encoder)
"""
import argparse, base64, gzip, hashlib, json, lzma, os, re, sys

COLS = 76
LINES_PER_CHUNK = 38          # 38*77 = 2926 chars (+ ~60 of shell) < 3500


def elf_arm_ok(data):
    """ELF32 little-endian, e_machine 40 (ARM)."""
    return len(data) > 20 and data[:4] == b"\x7fELF" and data[4] == 1 and data[5] == 1 and \
        int.from_bytes(data[18:20], "little") == 40


def encode(data, name, codec):
    if codec == "xz":     # busybox xz-embedded: keep the dictionary small (1 MB)
        comp = lzma.compress(data, format=lzma.FORMAT_XZ, check=lzma.CHECK_CRC32,
                             filters=[{"id": lzma.FILTER_LZMA2, "preset": 9, "dict_size": 1 << 20}])
    else:
        comp = gzip.compress(data, 9)
    b = base64.b64encode(comp).decode()
    lines = ["begin-base64 644 %s.%s" % (name, codec)]
    lines += [b[i:i + COLS] for i in range(0, len(b), COLS)]
    lines.append("====")
    return comp, lines


def chunks(lines):
    for i in range(0, len(lines), LINES_PER_CHUNK):
        yield "\n".join(lines[i:i + LINES_PER_CHUNK]) + "\n"


class Scope:
    def __init__(self, url):
        from websockets.sync.client import connect
        self.ws = connect(url, max_size=2 ** 24, open_timeout=10)

    def x(self, shell, timeout=40):
        cmd = "X " + shell
        assert len(cmd) < 3900, len(cmd)
        self.ws.send(json.dumps({"cmd": "raw", "c": cmd}))
        while True:
            m = self.ws.recv(timeout=timeout)
            if not isinstance(m, str):      # binary scope frames share the socket
                continue
            m = json.loads(m)
            if m.get("type") == "raw" and m.get("c") == cmd:
                r = m["r"]
                if r.startswith("B64 "):
                    r = base64.b64decode(r[4:]).decode("latin1")
                if r.startswith("X"):
                    r = r[1:]
                return r.strip()


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("--dest", default=None, help="target path on the scope (default /tmp/<basename>)")
    ap.add_argument("--url", default="ws://localhost:8090/ws")
    ap.add_argument("--codec", choices=["auto", "xz", "gzip"], default="auto")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--no-elf-check", action="store_true", help="allow a file that is not an ARM ELF")
    a = ap.parse_args()
    data = open(a.file, "rb").read()
    if not a.no_elf_check and not elf_arm_ok(data):
        sys.exit("%s is not a 32-bit ARM ELF (wrong target? use --no-elf-check to push it anyway)" % a.file)
    md5 = hashlib.md5(data).hexdigest()
    dest = a.dest or "/tmp/" + os.path.basename(a.file)
    if os.path.dirname(dest) != "/tmp":
        sys.exit("refusing: destination must be under /tmp (never write scope flash)")
    name = os.path.basename(dest)
    if not re.fullmatch(r"[A-Za-z0-9._-]+", name):
        sys.exit("refusing: destination name must match [A-Za-z0-9._-]+")
    part = dest + ".part"
    b64f = "/tmp/%s.b64" % name

    if a.dry_run:
        for codec in ("xz", "gzip"):
            comp, lines = encode(data, name, codec)
            body = "".join(lines[1:-1])
            back = base64.b64decode(body)
            raw = lzma.decompress(back) if codec == "xz" else gzip.decompress(back)
            assert hashlib.md5(raw).hexdigest() == md5
            n = len(list(chunks(lines)))
            mx = max(len("X echo '%s' >> %s; wc -c < %s" % (c, b64f, b64f)) for c in chunks(lines))
            print("%s: %d -> %d bytes, %d chunks, longest command %d" % (codec, len(data), len(comp), n, mx))
        return

    sc = Scope(a.url)
    print(sc.x("echo ping; df /tmp | tail -1"))
    have = sc.x("for c in xz gzip uudecode md5sum base64; do which $c >/dev/null 2>&1 && echo $c; done").split()
    print("scope tools:", have)
    for t in ("uudecode", "md5sum"):
        if t not in have:
            sys.exit("scope lacks " + t)
    codec = a.codec if a.codec != "auto" else ("xz" if "xz" in have else "gzip")
    if codec not in have:
        sys.exit("scope lacks " + codec)
    comp, lines = encode(data, name, codec)
    cl = list(chunks(lines))
    print("%s: %d -> %d bytes, %d chunks" % (codec, len(data), len(comp), len(cl)))
    sc.x("rm -f %s /tmp/%s.%s %s; echo cleaned" % (b64f, name, codec, part))   # dest stays until verified
    total = 0
    for i, c in enumerate(cl):
        total += len(c)
        r = sc.x("echo '%s' >> %s; wc -c < %s" % (c.rstrip("\n"), b64f, b64f))
        if r.split()[-1:] != [str(total)]:
            sys.exit("chunk %d: size mismatch (scope says %r, expected %d); rerun from scratch" % (i, r, total))
        if i % 10 == 0:
            print("chunk %d/%d" % (i + 1, len(cl)), flush=True)
    dec = {"xz": "xz -d -c", "gzip": "gzip -d -c"}[codec]
    r = sc.x("cd /tmp && uudecode -o /tmp/%s.%s %s && %s /tmp/%s.%s > %s && rm -f %s /tmp/%s.%s && md5sum %s" %
             (name, codec, b64f, dec, name, codec, part, b64f, name, codec, part))
    print(r)
    if md5 not in r:
        sc.x("rm -f %s" % part)
        sys.exit("MD5 MISMATCH: expected %s (existing %s left untouched)" % (md5, dest))
    # .part -> sync -> md5 of what is on the FS -> (flash dest: old one to .prev the same way) -> mv
    keep = ""
    if dest.startswith("/dso/") and not dest.endswith(".prev"):
        keep = ("{ [ ! -s %s ] || { cp -p %s %s.prev.new && sync && [ \"$(md5sum < %s)\" = \"$(md5sum < %s.prev.new)\" ] "
                "&& mv -f %s.prev.new %s.prev; }; } && " % ((dest,) * 7))
    r = sc.x("chmod +x %s && sync && [ \"$(md5sum < %s | cut -d' ' -f1)\" = %s ] && %smv -f %s %s && sync && ls -l %s && echo MOVED" %
             (part, part, md5, keep, part, dest, dest))
    print(r)
    if "MOVED" not in r:
        sc.x("rm -f %s %s.prev.new" % (part, dest))
        sys.exit("verify before mv failed (existing %s left untouched)" % dest)
    print("OK md5 %s" % md5)


if __name__ == "__main__":
    main()
