"""Hantek TO1112 hardware mapping: physical settings -> daemon register ops.

Every public function here returns a list of daemon op strings that the
server packs into one batch (`B op;op;...`, see docs/API.md section 1):

    "W rr vvvv"     FPGA 16-bit register write (hex)
    "S vvvvvvvv"    74HC595 relay/attenuator word
    "A rr vvvv"     ADC register write (through the FPGA serial port)

Nothing in this module talks to USB; it is pure and unit-testable.
Status of each mapping (see docs/FACTS.md):

    set_timebase      VERIFIED on hardware
    set_vdiv / 595    CH1 byte VERIFIED, CH2 byte position UNKNOWN (CH2_595_SHIFT)
    adc gain          TODO hook (ADC_GAIN_ENABLED = False)
    coupling/bwlimit  bits from phoenix decompile (bit5 DC, bit3 BW limit), GND = TODO
    trigger           TODO hook (registers being reverse-engineered)
    offset            DAC regs 0x72/0x73 + gain regs, calibration-driven (UNTESTED on hw)
"""

FCLK = 125_000_000            # FPGA sample clock (Hz)
SR_MAX = 125e6                # max per-channel sample rate in 2-ch mode
SR_MIN = 1e3                  # ~1 kSa/s: lower clamp (reg0x0D u48 still tiny)
NPTS = 4000                   # samples per channel per frame
XDIV = 10                     # horizontal divisions on screen
YDIV = 8                      # vertical divisions on screen
SAMPLES_PER_DIV = NPTS // XDIV  # 400 -> sr = 400 / tdiv
PRE_WIN = 2032                # pre-trigger window (samples) as used by phoenix
POST_WIN = 2016               # post-trigger window (samples)

ROLL_TDIV = 0.1               # tdiv >= this -> server-side roll mode
ROLL_SR = 250e3               # hw sample rate used while rolling (4000 pts = 16 ms)

# --- capabilities of the real hardware path (mock mode overrides all to True) ---
CH2_595_SHIFT = None          # UNKNOWN: bit position of CH2 byte in the 595 word.
                              # Byte1 (shift 8) had no effect on CH2. Fill in once found.
ADC_GAIN_ENABLED = False      # TODO: enable once ADC 0x2B coarse-gain writes are verified
CAPS = {
    "ch2_vdiv": CH2_595_SHIFT is not None,
    "gnd": False,             # no GND relay known -> server fakes GND in software
    "offset": False,          # becomes True via load_calibration(cali.dat)
    "trigger": False,         # TODO set_trigger (level/slope/source)
    "trig_pos": False,        # daemon reads at trigpos-2000 -> fixed 0.5
    "peak": False,            # TODO hardware peak detect
}

# 1-2-5 sequences
def _seq125(lo, hi):
    out, dec = [], 1e-12
    while dec <= hi * 10:
        for m in (1, 2, 5):
            v = float("%.3g" % (m * dec))
            if lo * 0.999 <= v <= hi * 1.001:
                out.append(v)
        dec *= 10
    return out

TDIVS = _seq125(5e-9, 50.0)

# 14 vertical ranges (V/div at the BNC, probe x1), table at 0x261294 in phoenix:
# (vdiv, name, adc_gain, att2, extra)
VRANGES = [
    (500e-6, "500uV", 13, 4, 1),
    (1e-3,   "1mV",   13, 4, 1),
    (2e-3,   "2mV",   13, 4, 1),
    (5e-3,   "5mV",   10, 4, 1),
    (10e-3,  "10mV",   7, 4, 1),
    (20e-3,  "20mV",   5, 6, 1),
    (50e-3,  "50mV",   2, 2, 1),
    (0.1,    "100mV",  0, 1, 1),
    (0.2,    "200mV",  5, 0, 1),
    (0.5,    "500mV",  2, 4, 2),
    (1.0,    "1V",     0, 6, 2),
    (2.0,    "2V",     5, 7, 2),
    (5.0,    "5V",     2, 1, 2),
    (10.0,   "10V",    0, 0, 2),
]
VDIVS = [r[0] for r in VRANGES]
DEFAULT_RANGE = 10            # 1 V/div

# 595 channel byte bits
B595_ATT2_MASK = 0x07
B595_BWLIMIT = 0x08
B595_ACEN = 0x10              # always set by phoenix at DC too (0xB6 @ 1V/div DC)
B595_DC = 0x20                # 1 = DC coupling
B595_EXTRA_SHIFT = 6
CH2_595_DEFAULT_BYTE = 0xB6   # what phoenix leaves in byte1 (1V/div DC)


def _hex16(reg, val):
    return "W %02x %04x" % (reg, val & 0xFFFF)


def snap(value, steps):
    """Nearest value from a sorted step list (log distance)."""
    import math
    v = max(float(value), 1e-15)
    return min(steps, key=lambda s: abs(math.log(s / v)))


def vrange_index(vdiv_bnc):
    """Index into VRANGES for a V/div value at the BNC (probe already divided out)."""
    return VDIVS.index(snap(vdiv_bnc, VDIVS))


# ---------------------------------------------------------------- timebase
def timebase_for_sr(sr, pre=PRE_WIN, post=POST_WIN):
    """VERIFIED. Registers for a per-channel sample rate.

    reg2 (u32)   = 250e6 / sr          (actual sr = 250e6 / reg2)
    reg0x0D(u48) = 125e6 * pre / sr    pre-trigger window in fclk ticks
    reg0x10(u48) = 125e6 * post / sr   post-trigger window
    Returns (actual_sr, ops).
    """
    sr = min(max(float(sr), SR_MIN), SR_MAX)
    d = max(2, round(250e6 / sr))
    sr_act = 250e6 / d
    a = round(FCLK * pre / sr_act)
    b = round(FCLK * post / sr_act)
    ops = [_hex16(0x02, d), _hex16(0x03, d >> 16),
           _hex16(0x0D, a), _hex16(0x0E, a >> 16), _hex16(0x0F, a >> 32),
           _hex16(0x10, b), _hex16(0x11, b >> 16), _hex16(0x12, b >> 32)]
    return sr_act, ops


def set_timebase(tdiv):
    """VERIFIED. sr = 400/tdiv clamped to [SR_MIN, SR_MAX]. Returns (actual_sr, ops).

    Below 3.2 us/div the rate saturates at 125 MSa/s and the 4000-point frame
    spans more than the screen (client zooms using header sr/tdiv).
    """
    return timebase_for_sr(SAMPLES_PER_DIV / float(tdiv))


# ---------------------------------------------------------------- vertical
def chan_byte(range_id, coupling="DC", bwlimit=False):
    """595 byte for one channel: att2 | 0x10 | 0x20(DC) | bwlimit<<3 | extra<<6.

    1 V/div DC -> 0xB6 (matches phoenix 0x0000B6B6). GND has no known relay:
    it is encoded as AC here and the server substitutes a flat trace.
    """
    _, _, _, att2, extra = VRANGES[range_id]
    b = (att2 & B595_ATT2_MASK) | B595_ACEN | (extra << B595_EXTRA_SHIFT)
    if coupling == "DC":
        b |= B595_DC
    if bwlimit:
        b |= B595_BWLIMIT
    return b & 0xFF


def set_vdiv(chans):
    """595 relay word for both channels. chans = [(range_id, coupling, bwlimit), ...].

    CH1 = byte0 (VERIFIED). CH2 position is CH2_595_SHIFT (UNKNOWN -> None):
    while unknown, byte1 keeps the phoenix default 0xB6 and CH2 stays at 1 V/div.
    Returns ops (595 word + ADC gain hook).
    """
    word = chan_byte(*chans[0])
    if CH2_595_SHIFT is None:
        word |= CH2_595_DEFAULT_BYTE << 8
    else:
        word |= chan_byte(*chans[1]) << CH2_595_SHIFT
    ops = ["S %08x" % word]
    ops += adc_gain_ops([VRANGES[c[0]][2] for c in chans])
    return ops


def adc_gain_ops(gains):
    """TODO hook: ADC coarse gain (HMCAD15xx-like).

    Believed: ADC reg 0x2B, 2-ch mode nibbles bits0-3 = CH1, bits4-7 = CH2
    (1-ch mode bits8-11); reg 0x33 bit0 enables x-gain config; 0x55 fine gain.
    Disabled until verified (ADC_GAIN_ENABLED). gains = [g_ch1, g_ch2] from VRANGES.
    """
    if not ADC_GAIN_ENABLED:
        return []
    g1, g2 = (gains + [0, 0])[:2]
    return ["A 33 0001", "A 2b %04x" % ((g1 & 0xF) | (g2 & 0xF) << 4)]


# ---------------------------------------------------------------- offset
CPD = 25                      # ADC codes per vertical division (phoenix, VERIFIED by RE; was 32)
ZERO_RAW = 128                # raw code of the screen centre when bias == 0
BIAS_MAX = 120                # hard clamp on |bias| (codes) so the trace stays inside 0..255
DAC_REG = (0x72, 0x73)        # offset DAC per channel (FPGA SPI regs)
GAIN_REGS = ((0x40, 0x41, 0x44, 0x46), (0x42, 0x43, 0x48, 0x4A))   # G, G, off32, off32
WRITE_GAIN_CORR = True        # also program the FPGA digital gain/offset correction
_cali = None                  # cali_dat.Cali once loaded; None -> phoenix defaults


def load_calibration(path_or_cali):
    """Install factory calibration (path to cali.dat, or a cali_dat.Cali).

    Enables CAPS["offset"] (offset DAC needs per-range codes to be meaningful).
    Returns the Cali.
    """
    global _cali
    import cali_dat
    _cali = cali_dat.load(path_or_cali) if isinstance(path_or_cali, str) else path_or_cali
    CAPS["offset"] = True
    return _cali


def bias_limit(range_id):
    """phoenix dso_ability_bias_extreme_value: max |bias| in ADC codes for a range."""
    vb = VRANGES[range_id][0] * 1e6          # uV/div
    if vb <= 128000:
        lim = 23e6 / vb
    elif vb <= 1.28e6:
        lim = 230e6 / vb
    else:
        lim = 1.15e9 / vb
    return int(min(lim, BIAS_MAX))


def offset_to_bias(range_id, offset_v):
    """Vertical position in volts (+ = trace up) -> bias codes, clamped to the range limit."""
    bias = int(round(offset_v / VRANGES[range_id][0] * CPD))
    lim = bias_limit(range_id)
    return max(-lim, min(lim, bias))


def offset_ops(ch, range_id, bias, coupling="DC"):
    """Ops for bias (codes relative to 128) on channel ch at a range (re/offset_calib.md sec 6).

    DAC code from cali.dat tables, then FPGA gain correction G / off = (bias+128)*(1024-G).
    """
    import cali_dat
    cal = _cali or cali_dat.Cali()
    lim = bias_limit(range_id)
    bias = max(-lim, min(lim, int(bias)))
    ops = [_hex16(DAC_REG[ch], cal.dac_code(ch, range_id, bias))]
    if WRITE_GAIN_CORR:
        zr = bias + ZERO_RAW
        if coupling == "GND":
            g, off = 0, zr * 1024
        else:
            g = cal.amp(ch, range_id)
            off = zr * (1024 - g)
        off &= 0x1FFFFFF
        rg1, rg2, ra, rb = GAIN_REGS[ch]
        ops += [_hex16(rg1, g), _hex16(rg2, g),
                _hex16(ra, off), _hex16(ra + 1, off >> 16),
                _hex16(rb, off), _hex16(rb + 1, off >> 16)]
    return ops


def set_offset(ch, offset_codes, range_id=None, coupling="DC"):
    """Vertical position. offset_codes = shift of the 0 V level in ADC codes (+ = up)
    relative to raw 128 (rounded to whole codes). range_id/coupling default to
    1 V/div DC; scoped.py should pass them (the DAC code is per range).
    Zero level afterwards = ZERO_RAW + bias. Re-send on every range/coupling change.
    """
    rid = DEFAULT_RANGE if range_id is None else range_id
    return offset_ops(ch, rid, int(round(offset_codes)), coupling)


# ---------------------------------------------------------------- trigger
def set_trigger(source, slope, level_code, mode, pos=0.5):
    """TODO hook: hardware edge trigger.

    source: 0|1, slope: "rise"|"fall", level_code: trigger level in raw ADC
    codes of the source channel (float, 0..255), mode: "auto"|"normal"|"single"
    (the server implements normal/single by dropping untriggered frames; the
    daemon already flags auto-timeout frames with flags bit1), pos: 0..1
    horizontal trigger position (needs PRE/POST windows + daemon read start).
    Known so far: reg 0x2C bit0 = trigger mode, reg 0x0D bit0 = triggered.
    Return ops for the batch; [] until registers are known.
    """
    return []


def set_acq_mode(mode):
    """TODO hook: "normal"|"peak"|"avg"|"roll". Hardware peak detect / extract
    (reg 0x7D extract factor, 0x2C bits1-2 mode) not mapped yet."""
    return []
