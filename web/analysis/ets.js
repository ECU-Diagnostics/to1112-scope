// ets.js - equivalent-time sampling (ETS / random interleaved sampling) for REPETITIVE signals in frame mode.
// Every triggered frame is sampled at the real rate (125 MS/s), but the trigger instant falls at a random phase
// inside a sample interval.  The true instant is recovered from the samples themselves (cubic-interpolated crossing
// of the trigger level), then every sample is binned on a grid F times finer, relative to that instant, and
// accumulated.  After a few hundred frames the bins are filled: effective rate F*fs.  The front-end bandwidth is
// unchanged (only valid for signals within it); non-repetitive signals just look noisy.
// Units of x / level are arbitrary but equal (codes or volts).  No DOM, no allocation per frame.

/** Lanczos-4 (windowed sinc, 8 taps) value at j+t (t in [0,1]), edges replicated: exact for band-limited input,
 *  which a cubic is not at ~4 samples per period. */
function lanczos(g, j, t) {
  let s = 0;
  for (let k = -3; k <= 4; k++) {
    const u = t - k;
    if (u === 0) { s += g(j + k); continue; }
    const pu = Math.PI * u;
    s += g(j + k) * (Math.sin(pu) / pu) * (Math.sin(pu / 4) / (pu / 4));
  }
  return s;
}

/** Sub-sample position of the level crossing inside [j, j+1] (x[j] on one side, x[j+1] on the other),
 *  from sinc interpolation of the neighbourhood: linear interpolation would warp the phase of a sine sampled at ~4
 *  points per period (error up to 0.04 sample = 5 degrees at 30 MHz / 125 MS/s). */
export function refineCrossing(x, j, level, off = 0, n = x.length - off) {
  const g = (i) => x[off + (i < 0 ? 0 : i >= n ? n - 1 : i)];
  let lo = 0, hi = 1;
  const sgn = g(j + 1) >= g(j) ? 1 : -1;          // direction of the crossing
  for (let it = 0; it < 20; it++) {
    const m = (lo + hi) / 2;
    if ((lanczos(g, j, m) - level) * sgn < 0) lo = m; else hi = m;
  }
  return j + (lo + hi) / 2;
}

/** Crossing of `level` with the given slope nearest to `near` (fractional index), searched within +-search samples.
 *  Returns the fractional index or -1. */
export function findCrossing(x, off, n, level, rising, near, search = 3) {
  const a = Math.max(0, Math.floor(near) - search), b = Math.min(n - 2, Math.ceil(near) + search);
  let best = -1, bd = Infinity;
  for (let j = a; j <= b; j++) {
    const u = x[off + j], v = x[off + j + 1];
    if (rising ? (u < level && v >= level) : (u > level && v <= level)) {
      const c = refineCrossing(x, j, level, off, n), d = Math.abs(c - near);
      if (d < bd) { bd = d; best = c; }
    }
  }
  return best;
}

const PH_BINS = 16;

export class EtsAccumulator {
  /** F: refinement factor (grid points per real sample), cap: per-bin averaging depth (exponential beyond it) */
  constructor(F = 10, cap = 64) { this.F = F; this.cap = cap; this.key = ''; this.n = 0; this.mean = null; this.cnt = null; this.frames = 0; this.rejected = 0; this.ph = new Uint32Array(PH_BINS); }
  /** drop everything when `key` (any string describing the settings/frame geometry) changes */
  reset(key) {
    this.key = key; this.frames = 0; this.rejected = 0; this.ph.fill(0);
    if (this.mean) { this.mean.fill(0); this.cnt.fill(0); }
  }
  /** (re)allocate the grid for frames of n samples; a new size also clears it */
  ensure(n) {
    if (this.n === n && this.mean) return;
    this.n = n; this.mean = new Float32Array(n * this.F); this.cnt = new Uint16Array(n * this.F);
  }
  /** Trigger instant of one frame channel x[off .. off+n): crossing of level (rising/falling) nearest to trigIdx
   *  (nominal trigger index, e.g. trig_pos*npts).  Returns the fractional index, or -1 and counts a rejected frame. */
  phase(x, off, n, level, rising, trigIdx) {
    this.ensure(n);
    const c = findCrossing(x, off, n, level, rising, trigIdx);
    if (c < 0) this.rejected++;
    return c;
  }
  /** bin x[off .. off+n) (divided by q: fixed-point scale) with the phase c from phase(); call once per channel */
  add(x, off, n, c, trigIdx, q = 1) {
    this.ensure(n);
    const F = this.F, G = n * F, G0 = Math.round(trigIdx * F), mean = this.mean, cnt = this.cnt, cap = this.cap;
    for (let i = 0; i < n; i++) {
      const g = G0 + Math.round((i - c) * F);
      if (g < 0 || g >= G) continue;
      const k = cnt[g] < cap ? ++cnt[g] : cap;
      mean[g] += (x[off + i] / q - mean[g]) / k;
    }
  }
  /** count an accepted frame with trigger phase c (fractional part goes to the phase histogram) */
  accept(c) { this.frames++; this.ph[Math.min(PH_BINS - 1, Math.floor((c - Math.floor(c)) * PH_BINS))]++; }
  /** Fraction of the 16 sub-sample phase slots that were hit.  The trigger is (we assume) clocked by the sampling
   *  clock, so for an asynchronous signal the phase is uniform (-> ~1).  A signal locked to the sample clock (or a
   *  trigger that does not jitter) gives a few slots only: bins never fill, ETS cannot help.  null until 40 frames. */
  phaseSpread() {
    if (this.frames < 40) return null;
    let k = 0; for (let i = 0; i < PH_BINS; i++) if (this.ph[i]) k++;
    return k / PH_BINS;
  }
  /** fraction of grid bins that hold data */
  fill() {
    if (!this.cnt) return 0;
    let f = 0; const c = this.cnt;
    for (let i = 0; i < c.length; i++) if (c[i]) f++;
    return f / c.length;
  }
  /** write the reconstructed waveform into out[0 .. n*F) (empty bins linearly interpolated, edges held).
   *  Returns false while nothing has been accumulated. */
  output(out) {
    const G = this.n * this.F, m = this.mean, c = this.cnt;
    let prev = -1;
    for (let i = 0; i < G; i++) {
      if (!c[i]) continue;
      if (prev < 0) for (let j = 0; j < i; j++) out[j] = m[i];
      else for (let j = prev + 1; j < i; j++) out[j] = m[prev] + (m[i] - m[prev]) * (j - prev) / (i - prev);
      out[i] = m[i]; prev = i;
    }
    if (prev < 0) return false;
    for (let j = prev + 1; j < G; j++) out[j] = m[prev];
    return true;
  }
}
