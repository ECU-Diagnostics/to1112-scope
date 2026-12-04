"""Parser/builder for the Hantek TO1112 factory calibration file cali.dat.

Layout (RE of phoenix, see re/offset_calib.md section 2; little endian, 5148 bytes):
    0x0000 u32 magic 0x12345678
    0x0004 u32 version 0x00000101 (otherwise amp factors are ignored -> 0x400)
    0x0008 blob, 5088 bytes = 3 ADC-mode blocks of 0x6A0 bytes
    0x13E8 u32 magic 0x89ABCDEF
    0x13EC struct tm (44 bytes)
    0x1418 u32 flags: bit0 bias tables valid, bit1 amp valid, bit4 ADC LUT valid
Per mode block (mode 1 = our 2-channel mode), index i = ch*14 + vb:
    +0x400 u16[4][14] up    DAC code, zero line at raw 197 (128+69)
    +0x470 u16[4][14] zero  DAC code, zero line at raw 128
    +0x4E0 u16[4][14] dn    DAC code, zero line at raw 59  (128-69)
    +0x5C0 u32[4][14] amp   gain factor, Q10 (0x400 = 1.0)
Nothing here has been checked against a real file yet (none was available);
the offsets reproduce the boot-log values documented in offset_calib.md.
"""
import struct

MAGIC_HEAD = 0x12345678
MAGIC_TAIL = 0x89ABCDEF
VERSION = 0x101
FILE_SIZE = 0x141C
BLOB_OFF = 8
MODE_SIZE = 0x6A0
NMODES, NCH, NVB = 3, 4, 14
FLAG_BIAS, FLAG_AMP, FLAG_GND, FLAG_ZERO, FLAG_ADC = 1, 2, 4, 8, 16
BIAS_SPAN = 69                      # calibration targets: raw 128 +/- 69
F_UP, F_ZERO, F_DN, F_AMP = 0x400, 0x470, 0x4E0, 0x5C0

# values used by phoenix without calibration
DEF_ZERO, DEF_UP, DEF_DN, DEF_AMP = 0x7FFF, 0x83B8, 0x7CEC, 0x400


class CaliError(ValueError):
    pass


class Cali:
    """Per-(mode, ch, vb) DAC calibration. Falls back to phoenix defaults."""

    def __init__(self, tables=None, flags=0, version=VERSION, tm=None):
        self.tables = tables or {}   # (mode, name) -> list of NCH*NVB ints
        self.flags = flags
        self.version = version
        self.tm = tm

    @property
    def bias_valid(self):
        return bool(self.flags & FLAG_BIAS)

    @property
    def amp_valid(self):
        return bool(self.flags & FLAG_AMP) and self.version == VERSION

    def _get(self, name, default, mode, ch, vb):
        if not (0 <= ch < NCH and 0 <= vb < NVB):
            raise IndexError("ch/vb out of range")
        t = self.tables.get((mode, name))
        return t[ch * NVB + vb] if t else default

    def zero(self, ch, vb, mode=1):
        return self._get("zero", DEF_ZERO, mode, ch, vb) if self.bias_valid else DEF_ZERO

    def up(self, ch, vb, mode=1):
        return self._get("up", DEF_UP, mode, ch, vb) if self.bias_valid else DEF_UP

    def dn(self, ch, vb, mode=1):
        return self._get("dn", DEF_DN, mode, ch, vb) if self.bias_valid else DEF_DN

    def amp(self, ch, vb, mode=1):
        """Gain factor G (Q10). 0x400 when invalid/zero."""
        if not self.amp_valid:
            return DEF_AMP
        return self._get("amp", DEF_AMP, mode, ch, vb) or DEF_AMP

    def dac_code(self, ch, vb, bias, mode=1):
        """DAC code putting the zero line at raw 128+bias (phoenix formula, C truncation)."""
        z, u, d = self.zero(ch, vb, mode), self.up(ch, vb, mode), self.dn(ch, vb, mode)
        if bias > 0:
            code = z + _ctrunc(bias * (u - z), BIAS_SPAN)
        elif bias < 0:
            code = z + _ctrunc(bias * (z - d), BIAS_SPAN)
        else:
            code = z
        if code <= 0:
            return 0
        return 0xFFFF if code > 0xFFFE else code


def _ctrunc(a, b):
    """C integer division (truncate toward zero)."""
    q = abs(a) // abs(b)
    return q if (a >= 0) == (b >= 0) else -q


def parse(data):
    """bytes of cali.dat -> Cali. Raises CaliError on bad magic/size."""
    data = bytes(data)
    if len(data) < FILE_SIZE:
        raise CaliError("cali.dat too short: %d < %d" % (len(data), FILE_SIZE))
    magic, version = struct.unpack_from("<II", data, 0)
    if magic != MAGIC_HEAD:
        raise CaliError("bad head magic 0x%08x" % magic)
    if struct.unpack_from("<I", data, 0x13E8)[0] != MAGIC_TAIL:
        raise CaliError("bad tail magic")
    flags = struct.unpack_from("<I", data, 0x1418)[0]
    n = NCH * NVB
    tables = {}
    for mode in range(NMODES):
        base = BLOB_OFF + mode * MODE_SIZE
        for name, off, fmt in (("up", F_UP, "H"), ("zero", F_ZERO, "H"),
                               ("dn", F_DN, "H"), ("amp", F_AMP, "I")):
            tables[(mode, name)] = list(struct.unpack_from("<%d%s" % (n, fmt), data, base + off))
    return Cali(tables, flags, version, data[0x13EC:0x13EC + 44])


def load(path):
    with open(path, "rb") as f:
        return parse(f.read())


def parse_od(text):
    """Parse `od -A n -t x1 -v cali.dat` console output (hex bytes) -> Cali."""
    return parse(bytes(int(t, 16) for t in text.split()))


def build(tables, flags=FLAG_BIAS | FLAG_AMP | FLAG_ADC, version=VERSION):
    """Inverse of parse (used for tests / synthetic files). tables as in Cali."""
    buf = bytearray(FILE_SIZE)
    struct.pack_into("<II", buf, 0, MAGIC_HEAD, version)
    struct.pack_into("<I", buf, 0x13E8, MAGIC_TAIL)
    struct.pack_into("<I", buf, 0x1418, flags)
    n = NCH * NVB
    for (mode, name), vals in tables.items():
        off, fmt = {"up": (F_UP, "H"), "zero": (F_ZERO, "H"),
                    "dn": (F_DN, "H"), "amp": (F_AMP, "I")}[name]
        struct.pack_into("<%d%s" % (n, fmt), buf, BLOB_OFF + mode * MODE_SIZE + off, *vals)
    return bytes(buf)


def mode1_offset(name, ch, vb):
    """File offset of one mode-1 entry (documented checkpoints: zero ch0 vb10 = 0xB2C)."""
    off, size = {"up": (F_UP, 2), "zero": (F_ZERO, 2), "dn": (F_DN, 2), "amp": (F_AMP, 4)}[name]
    return BLOB_OFF + MODE_SIZE + off + size * (ch * NVB + vb)


if __name__ == "__main__":
    import sys
    c = load(sys.argv[1])
    for ch in range(2):
        for vb in range(NVB):
            print("ch%d vb%-2d zero=%04x up=%04x dn=%04x amp=%d" % (
                ch + 1, vb, c.zero(ch, vb), c.up(ch, vb), c.dn(ch, vb), c.amp(ch, vb)))
