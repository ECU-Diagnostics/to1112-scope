// measure.js - automatic measurements over a window of float volts.
// Convert codes first with codesToVolts() (same formula as core.js voltLut: (code-zero)*vdiv/cpd).
// Hot paths reuse the Measurer's preallocated buffers; create one Measurer per channel/size and reuse it.

export function codesToVolts(codes, off, n, zero, cpd, vdiv, out) {
  const k = vdiv / (cpd || 1);
  for (let i = 0; i < n; i++) out[i] = (codes[off + i] - zero) * k;
  return out;
}

export function histogram(x, n, bins, lo, hi, out) {
  out.fill(0, 0, bins);
  const k = bins / (hi - lo || 1);
  for (let i = 0; i < n; i++) { let b = ((x[i] - lo) * k) | 0; if (b < 0) b = 0; else if (b >= bins) b = bins - 1; out[b]++; }
  return out;
}

/** Hysteresis edge finder. Fills rise/fall (Float64Array, fractional sample positions of the `level` crossing).
 *  Returns {nr, nf}. rise/fall capacity limits the count. */
export function findEdges(x, n, level, hyst, rise, fall) {
  const hi = level + hyst, lo = level - hyst; let nr = 0, nf = 0;
  let state = x[0] > level ? 1 : 0;                     // 1=high
  if (state === 1 && x[0] <= hi) state = 1; // keep: initial state by level
  for (let i = 1; i < n; i++) {
    const v = x[i];
    if (state === 0 && v >= hi) {                       // rising confirmed: locate crossing of `level` going back
      let j = i; while (j > 0 && x[j - 1] > level) j--;
      if (j > 0 && x[j] > level) { const a = x[j - 1], b = x[j]; if (nr < rise.length) rise[nr++] = (j - 1) + (level - a) / (b - a); }
      state = 1;
    } else if (state === 1 && v <= lo) {
      let j = i; while (j > 0 && x[j - 1] < level) j--;
      if (j > 0 && x[j] < level) { const a = x[j - 1], b = x[j]; if (nf < fall.length) fall[nf++] = (j - 1) + (level - a) / (b - a); }
      state = 0;
    }
  }
  return { nr, nf };
}

/** Fractional position of the first crossing of `lvl` between samples j,j+1, scanning j from j0 in direction dir
 *  but not past sample `stop`; -1 if none.  The stop keeps the 10-90 search inside one edge: without it a noisy
 *  slow signal (thousands of mid crossings, none reaching 10/90) scanned the whole window per edge, O(edges*n). */
function crossAt(x, n, j0, dir, lvl, rising, stop) {
  const lo = dir < 0 ? Math.max(0, stop) : 0, hi = dir > 0 ? Math.min(n - 2, stop) : n - 2;
  for (let j = j0; j >= lo && j <= hi; j += dir) {
    const a = x[j], b = x[j + 1];
    if (rising ? (a < lvl && b >= lvl) : (a > lvl && b <= lvl)) return j + (lvl - a) / (b - a);
  }
  return -1;
}

export class Measurer {
  constructor(maxN = 1 << 20, maxEdges = 65536) {
    this.rise = new Float64Array(maxEdges); this.fall = new Float64Array(maxEdges);
    this.hist = new Uint32Array(256);
  }
  /** x: float volts, n samples, fs: Hz. opts: hyst (V, default 10% amp), level (V, default mid), topBase:'hist'|'minmax'.
   *  Returns plain result object (times in seconds, volts in V, percentages in %). NaN = not measurable. */
  measure(x, n, fs, opts = {}) {
    const R = { n, fs };
    let mn = Infinity, mx = -Infinity, sum = 0, sq = 0;
    for (let i = 0; i < n; i++) { const v = x[i]; if (v < mn) mn = v; if (v > mx) mx = v; sum += v; sq += v * v; }
    const mean = sum / n;
    R.vmax = mx; R.vmin = mn; R.vpp = mx - mn; R.vmean = mean;
    R.vrms = Math.sqrt(sq / n);                              // AC+DC (true RMS)
    R.vrmsAc = Math.sqrt(Math.max(0, sq / n - mean * mean)); // AC only
    // top / base: histogram modes in upper / lower halves
    let top = mx, base = mn;
    if (R.vpp > 0 && opts.topBase !== 'minmax') {
      const H = this.hist, B = 256; histogram(x, n, B, mn, mx, H);
      let bi = 0, ti = B - 1;
      for (let b = 0; b < B / 2; b++) if (H[b] > H[bi]) bi = b;
      for (let b = B / 2; b < B; b++) if (H[b] >= H[ti] || ti < B / 2) ti = b;
      for (let b = B / 2; b < B; b++) if (H[b] > H[ti]) ti = b;
      // mean of the mode bin +-1 weighted by position gives a smoother level
      const lvl = (c) => { let s = 0, w = 0; for (let b = Math.max(0, c - 1); b <= Math.min(B - 1, c + 1); b++) { s += H[b] * (b + 0.5); w += H[b]; } return mn + (s / w) * R.vpp / B; };
      base = lvl(bi); top = lvl(ti);
    }
    R.vtop = top; R.vbase = base; R.vamp = top - base;
    R.overshoot = R.vamp > 0 ? 100 * (mx - top) / R.vamp : NaN;
    R.preshoot = R.vamp > 0 ? 100 * (base - mn) / R.vamp : NaN;
    const dt = 1 / fs;
    R.rising = 0; R.falling = 0; R.freq = NaN; R.period = NaN; R.riseTime = NaN; R.fallTime = NaN;
    R.posWidth = NaN; R.negWidth = NaN; R.duty = NaN; R.burstWidth = NaN;
    if (!(R.vamp > 0)) return R;
    const mid = opts.level !== undefined ? opts.level : (top + base) / 2, hy = opts.hyst !== undefined ? opts.hyst : 0.1 * R.vamp;
    const e = findEdges(x, n, mid, hy, this.rise, this.fall), rise = this.rise, fall = this.fall;
    R.rising = e.nr; R.falling = e.nf;
    if (e.nr >= 2) R.period = (rise[e.nr - 1] - rise[0]) / (e.nr - 1) * dt;
    else if (e.nf >= 2) R.period = (fall[e.nf - 1] - fall[0]) / (e.nf - 1) * dt;
    if (R.period > 0) R.freq = 1 / R.period;
    // rise / fall time 10-90
    const l10 = base + 0.1 * R.vamp, l90 = base + 0.9 * R.vamp;
    let s = 0, c = 0;
    let jf = 0;                                         // the 10..90 of an edge lies between the opposite edges around it
    for (let k = 0; k < e.nr; k++) {
      const i = Math.floor(rise[k]) + 1;
      while (jf < e.nf && fall[jf] < rise[k]) jf++;
      const back = jf > 0 ? Math.floor(fall[jf - 1]) : 0, fwd = jf < e.nf ? Math.ceil(fall[jf]) : n;
      const t1 = crossAt(x, n, Math.min(i - 1, n - 2), -1, l10, true, back), t2 = crossAt(x, n, Math.max(i - 1, 0), +1, l90, true, fwd);
      if (t1 >= 0 && t2 >= t1) { s += t2 - t1; c++; }
    }
    if (c) R.riseTime = s / c * dt;
    s = 0; c = 0;
    let jr = 0;
    for (let k = 0; k < e.nf; k++) {
      const i = Math.floor(fall[k]) + 1;
      while (jr < e.nr && rise[jr] < fall[k]) jr++;
      const back = jr > 0 ? Math.floor(rise[jr - 1]) : 0, fwd = jr < e.nr ? Math.ceil(rise[jr]) : n;
      const t1 = crossAt(x, n, Math.min(i - 1, n - 2), -1, l90, false, back), t2 = crossAt(x, n, Math.max(i - 1, 0), +1, l10, false, fwd);
      if (t1 >= 0 && t2 >= t1) { s += t2 - t1; c++; }
    }
    if (c) R.fallTime = s / c * dt;
    // widths: rise->next fall = +width ; fall->next rise = -width
    s = 0; c = 0; let j = 0;
    for (let k = 0; k < e.nr; k++) { while (j < e.nf && fall[j] <= rise[k]) j++; if (j < e.nf) { s += fall[j] - rise[k]; c++; } }
    if (c) R.posWidth = s / c * dt;
    s = 0; c = 0; j = 0;
    for (let k = 0; k < e.nf; k++) { while (j < e.nr && rise[j] <= fall[k]) j++; if (j < e.nr) { s += rise[j] - fall[k]; c++; } }
    if (c) R.negWidth = s / c * dt;
    if (R.posWidth > 0 && R.period > 0) R.duty = 100 * R.posWidth / R.period;
    const all0 = Math.min(e.nr ? rise[0] : Infinity, e.nf ? fall[0] : Infinity);
    const all1 = Math.max(e.nr ? rise[e.nr - 1] : -Infinity, e.nf ? fall[e.nf - 1] : -Infinity);
    if (all1 > all0) R.burstWidth = (all1 - all0) * dt;
    // cycle-exact mean/rms (whole periods) when 2+ rising edges
    if (e.nr >= 2) {
      const a = Math.ceil(rise[0]), b = Math.floor(rise[e.nr - 1]);
      let ss = 0, qq = 0; for (let i = a; i < b; i++) { ss += x[i]; qq += x[i] * x[i]; }
      const m = b - a; if (m > 0) { R.cycleMean = ss / m; R.cycleRms = Math.sqrt(qq / m); }
    }
    return R;
  }
}

/** Phase/delay of B relative to A. Uses rising edges at `levelA`/`levelB` (default: mid of each).
 *  Returns {delay (s, + = B later), phase (deg, 0..360 wrapped to +-180), period, n}. */
export function phaseDelay(a, b, n, fs, opts = {}) {
  const mm = (x) => { let lo = Infinity, hi = -Infinity; for (let i = 0; i < n; i++) { if (x[i] < lo) lo = x[i]; if (x[i] > hi) hi = x[i]; } return [lo, hi]; };
  const [al, ah] = mm(a), [bl, bh] = mm(b);
  const cap = 4096, ra = new Float64Array(cap), fa = new Float64Array(cap), rb = new Float64Array(cap), fb = new Float64Array(cap);
  const ea = findEdges(a, n, opts.levelA !== undefined ? opts.levelA : (al + ah) / 2, 0.1 * (ah - al), ra, fa);
  const eb = findEdges(b, n, opts.levelB !== undefined ? opts.levelB : (bl + bh) / 2, 0.1 * (bh - bl), rb, fb);
  if (ea.nr < 2 || eb.nr < 1) return { delay: NaN, phase: NaN, period: NaN, n: 0 };
  const T = (ra[ea.nr - 1] - ra[0]) / (ea.nr - 1);
  let s = 0, c = 0;
  for (let i = 0; i < ea.nr; i++) {
    let best = Infinity; for (let j = 0; j < eb.nr; j++) { const d = rb[j] - ra[i]; if (Math.abs(d) < Math.abs(best)) best = d; }
    if (Math.abs(best) <= T / 2) { s += best; c++; }
  }
  if (!c) return { delay: NaN, phase: NaN, period: T / fs, n: 0 };
  const d = s / c; return { delay: d / fs, phase: d / T * 360, period: T / fs, n: c };
}
