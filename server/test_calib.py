"""Unit tests for cali_dat + hwmap offset. Run: python3 -m pytest server/test_calib.py  (or python3 server/test_calib.py)"""
import os, sys, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cali_dat as cd
import hwmap


def synthetic():
    n = 56
    t = {}
    for mode in range(3):
        for name, v in (("up", 0x83B8), ("zero", 0x7FFF), ("dn", 0x7CEC), ("amp", 0x400)):
            t[(mode, name)] = [v] * n
    # boot-log values, mode 1, vb 10
    for ch, (u, z, d, g) in enumerate([(0x859E, 0x826F, 0x7F4F, 1166), (0x8540, 0x822F, 0x7F18, 1142)]):
        i = ch * 14 + 10
        t[(1, "up")][i], t[(1, "zero")][i], t[(1, "dn")][i], t[(1, "amp")][i] = u, z, d, g
    return cd.build(t)


def test_roundtrip_and_offsets():
    raw = synthetic()
    assert len(raw) == 0x141C
    assert cd.mode1_offset("zero", 0, 10) == 0xB2C
    assert cd.mode1_offset("up", 0, 10) == 0xABC and cd.mode1_offset("dn", 0, 10) == 0x9C + 0xB00
    assert cd.mode1_offset("amp", 0, 10) == 0xC90
    assert cd.mode1_offset("zero", 1, 10) == 0xB48 and cd.mode1_offset("amp", 1, 10) == 0xCC8
    c = cd.parse(raw)
    assert (c.zero(0, 10), c.up(0, 10), c.dn(0, 10), c.amp(0, 10)) == (0x826F, 0x859E, 0x7F4F, 0x48E)
    assert c.zero(1, 10) == 0x822F and c.amp(1, 10) == 0x476
    assert c.zero(0, 3) == 0x7FFF


def test_od_text():
    raw = synthetic()
    txt = "\n".join(" ".join("%02x" % b for b in raw[i:i + 16]) for i in range(0, len(raw), 16))
    assert cd.parse_od(txt).zero(0, 10) == 0x826F


def test_bad_files():
    for bad in (b"", b"\0" * 0x141C):
        try:
            cd.parse(bad)
        except cd.CaliError:
            continue
        raise AssertionError("accepted bad file")
    c = cd.parse(synthetic()); c.version = 0x100
    assert c.amp(0, 10) == 0x400            # version mismatch -> x1.0


def test_boot_log_dac_codes():
    c = cd.parse(synthetic())
    assert c.dac_code(0, 10, 46) == 0x848E      # CH1 boot log
    assert c.dac_code(1, 10, -46) == 0x8020     # CH2 boot log
    assert c.dac_code(0, 10, 0) == 0x826F
    assert c.dac_code(0, 10, 69) == 0x859E and c.dac_code(0, 10, -69) == 0x7F4F


def test_defaults_without_calibration():
    c = cd.Cali()
    assert c.dac_code(0, 5, 0) == 0x7FFF and c.amp(0, 5) == 0x400


def test_hwmap_offset_ops():
    hwmap.load_calibration(cd.parse(synthetic()))
    assert hwmap.CAPS["offset"]
    ops = hwmap.set_offset(0, 46, 10)
    assert ops[0] == "W 72 848e"
    # gain correction from boot log: G=1166 off=33529724 = 0x1FFFF7C... check
    off = 33529724
    assert ops[1:3] == ["W 40 048e", "W 41 048e"]
    assert ops[3:5] == ["W 44 %04x" % (off & 0xFFFF), "W 45 %04x" % (off >> 16)]
    ops2 = hwmap.set_offset(1, -46, 10)
    assert ops2[0] == "W 73 8020" and ops2[1] == "W 42 0476"
    assert ops2[3] == "W 48 %04x" % ((82 * -118 + (1 << 25)) & 0xFFFF)
    g = hwmap.set_offset(0, 0, 10, "GND")
    assert g[1] == "W 40 0000" and g[3] == "W 44 %04x" % ((128 * 1024) & 0xFFFF)
    hwmap._cali = None; hwmap.CAPS["offset"] = False


def test_scale_and_clamps():
    assert hwmap.CPD == 25
    assert hwmap.offset_to_bias(10, 1.0) == 25      # 1 div = 25 codes
    assert hwmap.offset_to_bias(10, -0.5) == -12 or hwmap.offset_to_bias(10, -0.5) == -13
    assert hwmap.offset_to_bias(10, 100) == hwmap.bias_limit(10) <= hwmap.BIAS_MAX
    assert hwmap.set_offset(0, 1000, 4)[0].startswith("W 72")
    cfg = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "calib.json")))
    assert all(e["cpd"] == 25 for c in cfg["ch"] for e in c.values())


if __name__ == "__main__":
    for k, f in list(globals().items()):
        if k.startswith("test_"):
            f(); print("ok", k)
