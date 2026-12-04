// decode/common.js - analog -> digital conversion shared by all protocol decoders.
// All decoders take float volts (Float32Array/Float64Array), sample rate fs, and return
//   { annotations: [{t0,t1,s0,s1,type,text,value,error}], ...extras }
// t0/t1 are seconds from the first sample, s0/s1 the same in (fractional) samples; error is null or a short string.

/** Auto-threshold needs at least this swing (V); below it the line is flat noise and Wave yields no edges. */
export const MIN_SWING = 0.1;

/** Robust threshold from the two level clusters (isodata on a 256-bin histogram), not from percentiles: a quiet bus
 *  (one frame in a long record, K-Line/LIN polled every 100 ms) has its active level on << 1 % of the samples.
 *  Start: middle of the range without the ~n*1e-4 (>= 3) most extreme samples; then repeat 4x: low level = median of the
 *  samples below the middle, high level = median of those above, middle = their mean. Noise alone gives a swing of about
 *  one sigma (medians of the two halves), far below a real swing. Hysteresis band +-hystFrac*swing. */
export function autoThreshold(x, n, hystFrac = 0.1) {
  let mn = Infinity, mx = -Infinity; for (let i = 0; i < n; i++) { const v = x[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
  const B = 256, h = new Uint32Array(B), k = B / ((mx - mn) || 1);
  for (let i = 0; i < n; i++) { let b = ((x[i] - mn) * k) | 0; if (b >= B) b = B - 1; h[b]++; }
  const cut = Math.max(3, n * 1e-4); let a = 0, lo = 0, hi = B - 1;
  for (let b = 0; b < B; b++) { a += h[b]; if (a > cut) { lo = b; break; } }
  a = 0; for (let b = B - 1; b >= 0; b--) { a += h[b]; if (a > cut) { hi = b; break; } }
  const med = (from, to) => {                                           // median bin (fractional) of h[from..to]
    let tot = 0; for (let b = from; b <= to; b++) tot += h[b];
    if (!tot) return NaN;
    let c = 0; for (let b = from; b <= to; b++) { c += h[b]; if (c * 2 >= tot) return b + 0.5; }
    return NaN;
  };
  let m = (lo + hi + 1) / 2, bl = lo + 0.5, bh = hi + 0.5;
  for (let it = 0; it < 4; it++) {
    const mb = Math.min(B - 1, Math.max(0, Math.floor(m)));
    const l2 = med(lo, mb - 1 >= lo ? mb - 1 : lo), h2 = med(mb, hi);
    if (!(l2 >= 0) || !(h2 >= 0)) break;
    bl = l2; bh = h2; m = (bl + bh) / 2;
  }
  const vl = mn + bl / k, vh = mn + bh / k, mid = (vl + vh) / 2, sw = vh - vl;
  return { mid, lo: mid - hystFrac * sw, hi: mid + hystFrac * sw, swing: sw, min: mn, max: mx };
}

/** Digital waveform as a sorted list of edges with sub-sample times.
 *  pos[i]: fractional sample time of edge i, lvl[i]: logic level AFTER the edge. init: level at sample 0. */
export class Wave {
  constructor(x, n, opts = {}) {
    const th = opts.threshold !== undefined ? { mid: opts.threshold, lo: opts.threshold - (opts.hyst || 0), hi: opts.threshold + (opts.hyst || 0) } : autoThreshold(x, n);
    const inv = !!opts.invert, mid = th.mid;
    this.n = n; this.th = th;
    const cap = (n >> 1) + 4; this.pos = new Float64Array(cap); this.lvl = new Uint8Array(cap); this.ne = 0;
    // flat noise must not be decoded: with auto threshold require a real swing
    this.flat = opts.threshold === undefined && !(th.swing >= (opts.minSwing === undefined ? MIN_SWING : opts.minSwing));
    if (this.flat) { this.init = inv ? 1 : 0; return; }
    let st = x[0] > mid ? 1 : 0; this.init = st ^ (inv ? 1 : 0);
    // track last crossing of mid for sub-sample accuracy
    let cross = 0;
    for (let i = 1; i < n; i++) {
      const p = x[i - 1], c = x[i];
      if ((p < mid) !== (c < mid) && p !== c) cross = i - 1 + (mid - p) / (c - p);
      if (st === 0 && c >= th.hi) { st = 1; this._push(cross, 1 ^ (inv ? 1 : 0), cap); }
      else if (st === 1 && c <= th.lo) { st = 0; this._push(cross, 0 ^ (inv ? 1 : 0), cap); }
    }
  }
  _push(t, l, cap) { if (this.ne < cap) { this.pos[this.ne] = t; this.lvl[this.ne++] = l; } }
  /** index of first edge with time >= t (binary search). */
  firstEdgeAtOrAfter(t) { let a = 0, b = this.ne; while (a < b) { const m = (a + b) >> 1; if (this.pos[m] < t) a = m + 1; else b = m; } return a; }
  /** logic level at time t (samples, fractional). */
  at(t) { const i = this.firstEdgeAtOrAfter(t + 1e-9) - 1; return i < 0 ? this.init : this.lvl[i]; }
}

/** Robust bit/clock period from edge times: the smallest spacing that is backed by a cluster of >= 2 spacings
 *  (or 5%), so a single glitch (one tiny spacing) can't win. Returns mean of that cluster, 0 if no spacings. */
export function robustMinGap(pos, ne) {
  const d = []; for (let i = 1; i < ne; i++) { const g = pos[i] - pos[i - 1]; if (g > 0) d.push(g); }
  if (!d.length) return 0;
  d.sort((p, q) => p - q);
  const need = d.length < 4 ? 1 : Math.max(2, Math.ceil(0.05 * d.length));
  for (let i = 0; i < d.length; i++) {
    let j = i, s = 0; while (j < d.length && d[j] < 1.4 * d[i]) s += d[j++];
    if (j - i >= need) return s / (j - i);
  }
  return d[0];
}

export function ann(fs, s0, s1, type, text, value, error) {
  return { t0: s0 / fs, t1: s1 / fs, s0, s1, type, text, value: value === undefined ? null : value, error: error || null };
}
export function hex(v, w = 2) { return '0x' + v.toString(16).toUpperCase().padStart(w, '0'); }
export function printable(v) { return v >= 32 && v < 127 ? String.fromCharCode(v) : null; }
