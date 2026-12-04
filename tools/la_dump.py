#!/usr/bin/env python3
"""Standalone SUMP capture from the combo firmware (no PulseView), supports >256K samples.

  la_dump.py --port /dev/ttyACM2 --rate 10000000 --samples 4000000 --pre 100000 \
             [--trig-mask 0x01 --trig-value 0x01] -o cap.vcd|cap.bin
Output .bin = raw bytes in time order (bit n = channel n); .vcd = value-change dump.
"""
import argparse, struct, sys, serial

ap = argparse.ArgumentParser()
ap.add_argument("--port", required=True)
ap.add_argument("--rate", type=int, default=10_000_000)
ap.add_argument("--samples", type=int, default=1_000_000)
ap.add_argument("--pre", type=int, default=0, help="pre-trigger samples")
ap.add_argument("--trig-mask", type=lambda x: int(x, 0), default=0)
ap.add_argument("--trig-value", type=lambda x: int(x, 0), default=0)
ap.add_argument("-o", "--out", required=True)
a = ap.parse_args()

s = serial.Serial(a.port, 115200, timeout=2)
for _ in range(5): s.write(b"\x00")
s.write(b"\x02"); assert s.read(4) == b"1ALS", "not a SUMP device"
div = round(100_000_000 / a.rate) - 1
cmd = lambda c, v: s.write(bytes([c]) + struct.pack("<I", v))
cmd(0x80, div)
cmd(0x82, 0x3A)                  # only channel group 0 (8 channels)
cmd(0x90, a.samples); cmd(0x91, a.samples - a.pre)
cmd(0xC0, a.trig_mask); cmd(0xC1, a.trig_value); cmd(0xC2, 0x08 if a.trig_mask else 0)
s.write(b"\x01")
s.timeout = 30 + a.samples / a.rate * 3 + (600 if a.trig_mask else 0)
data = s.read(a.samples)
if len(data) != a.samples: sys.exit(f"short read {len(data)}/{a.samples}")
data = data[::-1]                # device sends newest first
if a.out.endswith(".vcd"):
    with open(a.out, "w") as f:
        f.write("$timescale %d ns $end\n$scope module la $end\n" % round(1e9 / a.rate))
        for i in range(8): f.write(f"$var wire 1 {chr(33+i)} D{i} $end\n")
        f.write("$upscope $end\n$enddefinitions $end\n")
        prev = None
        for t, b in enumerate(data):
            if b != prev:
                f.write(f"#{t}\n")
                for i in range(8):
                    if prev is None or (b ^ prev) >> i & 1: f.write(f"{(b>>i)&1}{chr(33+i)}\n")
                prev = b
else:
    open(a.out, "wb").write(data)
print("ok", len(data), "samples")
