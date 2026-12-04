"""Max-rate / deep-memory mode planner for the Hantek TO1112 (pure, no hardware).

Derived from decompiled phoenix dso_acq_control (@ see docs/reports/maxrate.md).
Everything here is a plan: ops are daemon strings ("W rr vvvv", "A rr vvvv").
Items marked HYPOTHESIS in the report must be confirmed on hardware.
"""

FCLK = 125e6
SEG_LIMIT_NOPSRAM = 20000        # 0x4e20: above this phoenix switches to psram path

# max effective rate M by (class, nch) -- VERIFIED (literal pools in dso_acq_control)
_M = {("low", 1): 250e6, ("low", 2): 125e6, ("low", 3): 62.5e6, ("low", 4): 62.5e6,
      ("high", 1): 1e9, ("high", 2): 500e6, ("high", 3): 250e6, ("high", 4): 250e6}

# ADC reg 0x31 per channel count (clk div code<<8 | chn code) -- derived, see report
ADC_REG31 = {1: 0x0001, 2: 0x0102, 4: 0x0204}

CH_BITS = {1: 0x04, 2: 0x08, 3: 0x10, 4: 0x20}   # reg0 channel enables


def max_rate(nch, depth=4000, cls="low"):
    n = min(max(nch, 1), 4)
    if depth > SEG_LIMIT_NOPSRAM:      # phoenix caps the high class too
        return {1: 250e6, 2: 125e6}.get(n, 62.5e6)
    return _M[(cls, n)]


def reg0_code(nch, e, cls="low"):
    """reg0 bits[1:0] interleave/decimation code. VERIFIED."""
    if nch == 1:
        return 0 if e >= 1e9 else 1 if e >= 500e6 else 2 if e >= 250e6 else 3
    if nch == 2:
        return 0 if e >= 500e6 else 1 if e >= 250e6 else 2
    return 0 if e >= 250e6 else 1


def extract_factor(depth):
    """reg 0x7D: smallest divisor f>=2 of depth+32 with (depth+32)/f <= 4000. VERIFIED."""
    if depth <= 4000:
        return 1
    t = depth + 32
    for f in range(2, t):
        if t % f == 0 and t // f <= 4000:
            return f
    return 1


def _w(r, v):
    return "W %02x %04x" % (r, v & 0xFFFF)


def _u32(r, v):
    return [_w(r, v), _w(r + 1, v >> 16)]


def _u48(r, v):
    v = min(int(v), 0xFFFFFFFFFFFF)
    return [_w(r, v), _w(r + 1, v >> 16), _w(r + 2, v >> 32)]


def set_mode(nch, sr, depth=4000, cls="low", enabled=None, reg0_cur=0, peak=False):
    """Plan ops for nch in {1,2,4}, per-channel rate sr, memory depth.

    enabled: list of channel numbers (1-based); default first nch channels.
    reg0_cur: current reg0 value (read it with 'R 00'); non-channel bits kept.
    Returns (actual_sr, ops, info). ops are in phoenix write order:
    ADC mode, reg0 channel mask + code, reg2, reg7D, windows, reg1 low byte.
    """
    if nch not in (1, 2, 4):
        raise ValueError("nch must be 1, 2 or 4")
    if depth < 32 or depth > SEG_LIMIT_NOPSRAM:
        raise ValueError("depth must be 32..20000 (psram path not planned)")
    en = list(enabled) if enabled else list(range(1, nch + 1))
    if len(en) != nch:
        raise ValueError("enabled must have nch entries")
    m = max_rate(nch, depth, cls)
    e = min(max(float(sr), 1.0), m)
    reg2 = round(250e6 / e) if e <= 125e6 else 0
    if reg2:
        e = 250e6 / reg2
    half = (depth + 32) // 2
    a = round(FCLK * (half + 16) / e)
    b = round(FCLK * half / e)
    chmask = 0
    for c in en:
        chmask |= CH_BITS[c]
    r0 = (reg0_cur & ~(0x3C | 0x3)) | chmask | reg0_code(nch, e, cls)
    ops = ["A %02x %04x" % (0x31, ADC_REG31[nch]),
           _w(0x00, r0)]
    ops += _u32(0x02, reg2)
    ops.append(_w(0x7D, extract_factor(depth)))
    ops += _u48(0x0D, a) + _u48(0x10, b)
    ops.append(_w(0x01, 0x55 if peak else 0x00))  # HYPOTHESIS: caller should merge reg1 high bits
    info = {"max_rate": m, "extract": extract_factor(depth), "reg2": reg2,
            "wait_ms": 100, "read_lanes": nch}
    return e, ops, info
