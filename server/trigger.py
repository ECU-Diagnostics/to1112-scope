"""Hantek TO1112 edge trigger: state -> FPGA register writes (pure, no I/O).

Derived from the phoenix decompilation (docs/reports/trigger.md, re/trigger.md,
re/trigger_decomp.c).  Function addresses cited below are phoenix addresses.

Public API
    trigger_regs(state, chcal, sr=None, reg2c=0) -> [("W", reg, val), ...]
    force_cmd()                                   -> [("W", 0x2F, 0x0080)]
    unforce_cmd()                                 -> [("W", 0x2F, 0x0000)]
    position_regs(pos, sr)                        -> [("W", reg, val), ...]
    holdoff_regs(seconds)                         -> [("W", 0x0A, lo), ("W", 0x0B, hi)]
    level_code(V, zero, cpd, vdiv)                -> raw ADC code (float)
    sens_for_range(range_id)                      -> hysteresis half-width (codes)
    ops_to_strings(ops)                           -> ["W rr vvvv", ...] for the daemon batch
    trig_addr(reg0e, tdc)                         -> sample address of the trigger

state: scoped.py state dict; used keys
    state["trig"]: mode "auto"|"normal"|"single", source 0|1, slope "rise"|"fall"|"both",
                   level (V, display scale incl. probe), pos 0..1 (only with sr),
                   optional: holdoff (s, default 20 ns), sens (codes, overrides table),
                   mirror (bool, default True: write level to both channels' comparator regs)
    state["ch"][n]: vdiv (display V/div incl. probe), probe (1|10)
chcal[n]: dict with zero (raw code of 0 V, incl. offset), cpd (codes/div), vdiv (display
          V/div incl. probe; falls back to state), optional range_id (0..13 hw range index,
          overrides the range derived from vdiv/probe, e.g. CH2 stuck at 1 V/div).
"""
import math

FCLK = 125_000_000

REG_HOLDOFF = 0x0A          # u32: 0x0A lo16, 0x0B hi16   dso_trig_set_holdoff @0017e59c
REG_LEVEL_CH1 = (0x13, 0x14, 0x15, 0x16)   # A, B, A, B  (2-ch mode, ch idx 0)
REG_LEVEL_CH2 = (0x17, 0x18, 0x19, 0x1A)   # A, B, A, B  (ch idx 1)  dso_trig_edge_set_level @0017e76c
REG_CTRL = 0x1F             # source / slope / adc-mode    dso_trig_edge_set_src @0017e61c
REG_ACQ = 0x2C              # bit0 = auto                  dso_acq_set_trig_mode @00188bec
REG_TYPE = 0x2F             # trigger type, 0x80 = force   dso_trig_set_type @0017e418

CTRL_MODE_2CH = 0x0002      # bits0-1 = 2: dual-channel comparators (adc_chn_mode 5)
SRC_CODE = {0: 0x00, 1: 0x04}   # bits2-4: CH1=0, CH2=4 (EXT would be 0x10)
SRC_EXT = 0x10
SLOPE_CODE = {"rise": 0x00, "fall": 0x20, "both": 0x40}  # bits5-6  @0017ed04
TYPE_EDGE = 0x0000
TYPE_FORCE = 0x0080

# triger_helper_get_trig_lvl_sensi @00115b5c: table at 0x25da74 indexed by V/div id, >=10 -> 6
SENS_TABLE = (24, 22, 20, 18, 16, 12, 11, 6, 6, 11)
SENS_DEFAULT = 6

HOLDOFF_DEFAULT_S = 20e-9   # phoenix default 20 ns -> reg 1
HOLDOFF_MIN_PS = 8000
HOLDOFF_MAX_S = 10.0

TOTAL_DOTS = 4032           # 4000 + 32 extra; pre+post of dso_acq_control (re/acqctl.c)
PRE_EXTRA = 16              # reg0D = (pre_dots + 16) * ticks_per_dot
SR_MIN, SR_MAX = 1e3, 125e6


def _clamp(v, lo, hi):
    return lo if v < lo else hi if v > hi else v


def sens_for_range(range_id):
    """Hysteresis half-width in ADC codes for hw V/div id (0 = 500 uV .. 13 = 10 V)."""
    if 0 <= range_id < len(SENS_TABLE):
        return SENS_TABLE[range_id]
    return SENS_DEFAULT


def level_code(v, zero, cpd, vdiv):
    """Raw ADC code of trigger level v volts: zero + v/vdiv*cpd (float, unclamped).
    phoenix: code = 128 + level, level = bias + 25*V/(Vdiv*probe); here zero == 128+bias
    and cpd is the measured codes/div (25 per phoenix design, ~32 measured)."""
    return zero + v / vdiv * cpd


def level_regs(code, sens, ch):
    """dso_trig_edge_set_level @0017e76c, adc_chn_mode 5 (2-ch).
    mid = code; hi = clamp(mid+sens), lo = clamp(mid-sens); A = lo | mid<<8; B = mid | hi<<8.
    ch 0 -> 0x13=A 0x14=B 0x15=A 0x16=B; ch 1 -> 0x17..0x1A the same way.
    (phoenix clamps only lo/hi; mid is left unclamped, which would corrupt the word,
    so we clamp it to 0..255 too.)"""
    mid = _clamp(int(round(code)), 0, 255)
    sens = _clamp(int(sens), 0, 127)
    hi = _clamp(mid + sens, 0, 255)
    lo = _clamp(mid - sens, 0, 255)
    a = lo | (mid << 8)
    b = mid | (hi << 8)
    r = REG_LEVEL_CH2 if ch else REG_LEVEL_CH1
    return [("W", r[0], a), ("W", r[1], b), ("W", r[2], a), ("W", r[3], b)]


def ctrl_word(source, slope):
    """Reg 0x1F: 0x0002 | source | slope  (bit12 source-mask stays 0)."""
    src = SRC_EXT if source == "ext" else SRC_CODE[int(source)]
    return CTRL_MODE_2CH | src | SLOPE_CODE[slope]


def holdoff_regs(seconds):
    """dso_trig_set_holdoff @0017e59c: reg = (u32)(ps*fclk/1e12 - 1.0).
    triger_helper_set_holdoff @00117e84: <8001 ps -> 8000 ps, else floor to 4 ns, max 10 s."""
    ps = int(_clamp(float(seconds), 0.0, HOLDOFF_MAX_S) * 1e12 + 0.5)
    ps = HOLDOFF_MIN_PS if ps < HOLDOFF_MIN_PS + 1 else ps // 4000 * 4000
    v = max(0, int(ps * FCLK / 1e12 - 1.0 + 1e-6)) & 0xFFFFFFFF
    return [("W", REG_HOLDOFF, v & 0xFFFF), ("W", REG_HOLDOFF + 1, v >> 16)]


def acq_mode_reg(mode, reg2c=0):
    """Reg 0x2C bit0: auto = 1 (FPGA self-triggers), normal/single = 0.
    Other bits come from dso_acq_control; pass the current value in reg2c."""
    if mode not in ("auto", "normal", "single"):
        raise ValueError("bad trigger mode %r" % (mode,))
    v = (reg2c & 0xFFFE) | (1 if mode == "auto" else 0)
    return ("W", REG_ACQ, v)


def position_regs(pos, sr):
    """Horizontal trigger position pos (0..1 of the 4000-pt frame) at sample rate sr.
    pre_dots = round(pos*4032), post = 4032-pre; reg0D (u48) = (pre+16)*125e6/sr,
    reg0x10 (u48) = post*125e6/sr.  pos=0.5 gives the verified 2032/2016 windows.
    Frame read must then start at trigpos - pre_dots (daemon currently fixed 2000)."""
    sr = _clamp(float(sr), SR_MIN, SR_MAX)
    pre = _clamp(int(round(_clamp(float(pos), 0.0, 1.0) * TOTAL_DOTS)), 0, TOTAL_DOTS)
    post = TOTAL_DOTS - pre
    a = int(round(FCLK * (pre + PRE_EXTRA) / sr))
    b = int(round(FCLK * post / sr))
    out = []
    for base, v in ((0x0D, a), (0x10, b)):
        out += [("W", base, v & 0xFFFF), ("W", base + 1, (v >> 16) & 0xFFFF),
                ("W", base + 2, (v >> 32) & 0xFFFF)]
    return out


def force_cmd():
    """Force trigger: reg 0x2F = 0x80 (triger_helper_force_trig @00117d28)."""
    return [("W", REG_TYPE, TYPE_FORCE)]


def unforce_cmd():
    """Restore edge type after the forced frame (triger_helper_clr_force_trig @00117d48 ->
    dso_trig_set_type(edge))."""
    return [("W", REG_TYPE, TYPE_EDGE)]


def trig_addr(reg0e, tdc=0):
    """Trigger sample address: reg 0x0E is in 8-sample units. TDC sign UNVERIFIED (T6)."""
    return (int(reg0e) << 3) + int(tdc)


def _range_id(state, chcal, n):
    from hwmap import vrange_index
    c = chcal[n]
    if c.get("range_id") is not None:
        return int(c["range_id"])
    ch = state["ch"][n]
    return vrange_index(ch["vdiv"] / ch.get("probe", 1))


def trigger_regs(state, chcal, sr=None, reg2c=0):
    """All writes for the edge trigger, in phoenix order: type, levels, ctrl, holdoff, mode
    [, position if sr is given].  Returns list of ("W", reg, val)."""
    t = state["trig"]
    src = int(t["source"])
    if src not in (0, 1):
        raise ValueError("source must be 0 or 1")
    if t["slope"] not in SLOPE_CODE:
        raise ValueError("bad slope %r" % (t["slope"],))
    c = chcal[src]
    vdiv = c.get("vdiv") or state["ch"][src]["vdiv"]
    sens = t.get("sens")
    if sens is None:
        sens = sens_for_range(_range_id(state, chcal, src))
    code = level_code(float(t["level"]), c["zero"], c["cpd"], vdiv)
    ops = [("W", REG_TYPE, TYPE_EDGE)]
    ops += level_regs(code, sens, src)
    if t.get("mirror", True):
        ops += level_regs(code, sens, 1 - src)
    ops.append(("W", REG_CTRL, ctrl_word(src, t["slope"])))
    ops += holdoff_regs(t.get("holdoff", HOLDOFF_DEFAULT_S))
    ops.append(acq_mode_reg(t["mode"], reg2c))
    if sr is not None:
        ops += position_regs(t.get("pos", 0.5), sr)
    return ops


def ops_to_strings(ops):
    """("W", reg, val) -> "W rr vvvv" daemon strings (docs/API.md)."""
    return ["%s %02x %04x" % (o[0], o[1], o[2] & 0xFFFF) for o in ops]
