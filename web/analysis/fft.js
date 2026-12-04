// fft.js - real FFT (radix-2, N = 2^k, 4..2^21), windows, spectrum calibration,
// averaging, peak picking, sine metrics (THD/SNR/SINAD/ENOB), waterfall rows.
// No dependencies, no allocation in transform()/analyze().
// Input samples are VOLTS (Float32Array/Float64Array). Convert raw codes first:
// volts = (code - zero) * vdiv / cpd  (same as core.js voltLut).

export class RealFFT {
  constructor(n) {
    if (n < 4 || (n & (n - 1)) !== 0) throw new Error('FFT size must be power of 2 >= 4');
    this.n = n; const m = n >> 1; this.m = m;
    this.c = new Float64Array(m + 1); this.s = new Float64Array(m + 1);
    for (let k = 0; k <= m; k++) { const a = 2 * Math.PI * k / n; this.c[k] = Math.cos(a); this.s[k] = Math.sin(a); }
    this.rev = new Uint32Array(m);
    let bits = 0; while ((1 << bits) < m) bits++;
    for (let i = 0; i < m; i++) { let r = 0, v = i; for (let b = 0; b < bits; b++) { r = (r << 1) | (v & 1); v >>= 1; } this.rev[i] = r; }
    this.zr = new Float64Array(m); this.zi = new Float64Array(m);
  }
  /** x: n real samples -> re,im: arrays of n/2+1 (bins 0..n/2), unnormalised. */
  transform(x, re, im) {
    const m = this.m, n = this.n, zr = this.zr, zi = this.zi, rev = this.rev, C = this.c, S = this.s;
    for (let k = 0; k < m; k++) { const r = rev[k]; zr[r] = x[2 * k]; zi[r] = x[2 * k + 1]; }
    for (let size = 2; size <= m; size <<= 1) {
      const half = size >> 1, step = n / size;    // twiddle W_n^(step*j)
      for (let i = 0; i < m; i += size) {
        for (let j = 0, t = 0; j < half; j++, t += step) {
          const wr = C[t], wi = -S[t];
          const a = i + j, b = a + half;
          const tr = zr[b] * wr - zi[b] * wi, ti = zr[b] * wi + zi[b] * wr;
          zr[b] = zr[a] - tr; zi[b] = zi[a] - ti; zr[a] += tr; zi[a] += ti;
        }
      }
    }
    for (let k = 0; k <= m; k++) {
      const k1 = k === m ? 0 : k, k2 = k === 0 ? 0 : m - k;
      const ar = zr[k1], ai = zi[k1], br = zr[k2], bi = -zi[k2];
      const er = (ar + br) * 0.5, ei = (ai + bi) * 0.5;
      const dr = (ar - br) * 0.5, di = (ai - bi) * 0.5;
      const or_ = di, oi = -dr;                   // (a-b)/(2i)
      const c = C[k], s = S[k];
      re[k] = er + c * or_ + s * oi;
      im[k] = ei + c * oi - s * or_;
    }
  }
}

export const WINDOWS = ['rect', 'hann', 'flattop', 'blackmanharris'];
const COEF = {
  hann: [0.5, 0.5],
  flattop: [0.21557895, 0.41663158, 0.277263158, 0.083578947, 0.006947368],
  blackmanharris: [0.35875, 0.48829, 0.14128, 0.01168],
  rect: [1],
};
/** Fills out[0..n) (periodic window). Returns {cg: coherent gain, enbw: noise bandwidth in bins, lobe: half main-lobe width in bins}. */
export function makeWindow(type, n, out) {
  const a = COEF[type]; if (!a) throw new Error('unknown window ' + type);
  let s1 = 0, s2 = 0;
  for (let i = 0; i < n; i++) {
    let w = 0, sg = 1; const ph = 2 * Math.PI * i / n;
    for (let k = 0; k < a.length; k++) { w += sg * a[k] * Math.cos(k * ph); sg = -sg; }
    out[i] = w; s1 += w; s2 += w * w;
  }
  const lobe = { rect: 1, hann: 2, flattop: 5, blackmanharris: 4 }[type];
  return { cg: s1 / n, enbw: n * s2 / (s1 * s1), lobe };
}

/** Calibrated amplitude spectrum analyser: mag[k] = peak volts of a sine at bin k. */
export class Spectrum {
  constructor(n, window = 'hann') {
    this.n = n; this.bins = (n >> 1) + 1; this.fft = new RealFFT(n);
    this.win = new Float64Array(n); this.setWindow(window);
    this.xw = new Float64Array(n); this.re = new Float64Array(this.bins); this.im = new Float64Array(this.bins);
    this.mag = new Float64Array(this.bins);
  }
  setWindow(type) { this.windowType = type; const i = makeWindow(type, this.n, this.win); this.cg = i.cg; this.enbw = i.enbw; this.lobe = i.lobe; }
  /** x: >= n samples starting at off. removeDc subtracts the mean first. Result in this.mag (and returned). */
  analyze(x, off = 0, removeDc = false) {
    const n = this.n, w = this.win, xw = this.xw;
    let mean = 0;
    if (removeDc) { for (let i = 0; i < n; i++) mean += x[off + i]; mean /= n; }
    for (let i = 0; i < n; i++) xw[i] = (x[off + i] - mean) * w[i];
    this.fft.transform(xw, this.re, this.im);
    const k2 = 2 / (n * this.cg), k1 = 1 / (n * this.cg), mag = this.mag, re = this.re, im = this.im, last = this.bins - 1;
    for (let k = 0; k <= last; k++) mag[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]) * (k === 0 || k === last ? k1 : k2);
    return mag;
  }
  binHz(fs) { return fs / this.n; }
}

const DB_FLOOR = 1e-15;
/** peak-volt amplitude -> dBV (re 1 Vrms). */
export function toDbv(mag, out, n = mag.length) { for (let i = 0; i < n; i++) out[i] = 20 * Math.log10(Math.max(mag[i], DB_FLOOR) * Math.SQRT1_2); return out; }
/** peak-volt amplitude -> dBm into r ohms (default 50). */
export function toDbm(mag, out, r = 50, n = mag.length) { for (let i = 0; i < n; i++) { const v = Math.max(mag[i], DB_FLOOR); out[i] = 10 * Math.log10(v * v / 2 / r / 1e-3); } return out; }

/** Spectrum averaging. mode: 'rms' (linear power average of N), 'exp' (exponential, alpha=1/N), 'peak' (max hold), 'min'. */
export class SpectrumAverager {
  constructor(bins, mode = 'rms', n = 8) { this.p = new Float64Array(bins); this.bins = bins; this.mode = mode; this.n = n; this.count = 0; }
  reset() { this.count = 0; }
  add(mag) {
    const p = this.p, b = this.bins, c = this.count;
    if (c === 0) { for (let k = 0; k < b; k++) p[k] = mag[k] * mag[k]; }
    else if (this.mode === 'rms') { const w = 1 / (c + 1); for (let k = 0; k < b; k++) p[k] += (mag[k] * mag[k] - p[k]) * w; }
    else if (this.mode === 'exp') { const a = 1 / Math.min(c + 1, this.n); for (let k = 0; k < b; k++) p[k] += (mag[k] * mag[k] - p[k]) * a; }
    else if (this.mode === 'peak') { for (let k = 0; k < b; k++) { const v = mag[k] * mag[k]; if (v > p[k]) p[k] = v; } }
    else { for (let k = 0; k < b; k++) { const v = mag[k] * mag[k]; if (v < p[k]) p[k] = v; } }
    this.count++;
  }
  result(out) { for (let k = 0; k < this.bins; k++) out[k] = Math.sqrt(this.p[k]); return out; }
}

/** Local maxima of linear magnitude with parabolic (log-domain) interpolation.
 *  opts: minAmp (V peak, default 0), minDist (bins, default 3), max (count, default 16), from (first bin, default 1),
 *  ampRaw (true: amplitude = peak bin value, use for flat-top/rect windows where log-parabola amplitude is biased).
 *  Returns [{bin, freq, amp, ampDb}] sorted by amplitude (desc). Not for the hot path (allocates the small result). */
export function findPeaks(mag, df, opts = {}) {
  const minAmp = opts.minAmp || 0, minDist = opts.minDist || 3, max = opts.max || 16, from = Math.max(1, opts.from || 1);
  const cand = [];
  for (let k = from; k < mag.length - 1; k++) if (mag[k] >= mag[k - 1] && mag[k] > mag[k + 1] && mag[k] >= minAmp) cand.push(k);
  cand.sort((a, b) => mag[b] - mag[a]);
  const out = [];
  for (const k of cand) {
    if (out.length >= max) break;
    if (out.some(p => Math.abs(p.bin - k) < minDist)) continue;
    const a = Math.log(Math.max(mag[k - 1], DB_FLOOR)), b = Math.log(Math.max(mag[k], DB_FLOOR)), c = Math.log(Math.max(mag[k + 1], DB_FLOOR));
    const den = a - 2 * b + c; let d = den < 0 ? 0.5 * (a - c) / den : 0;
    if (d > 0.5) d = 0.5; if (d < -0.5) d = -0.5;
    const amp = opts.ampRaw ? mag[k] : Math.exp(b - 0.25 * (a - c) * d);
    out.push({ bin: k, freq: (k + d) * df, amp, ampDb: 20 * Math.log10(amp * Math.SQRT1_2) });
  }
  return out;
}

/** Sine-wave quality from a calibrated amplitude spectrum.
 *  spec: Spectrum instance (after analyze) or {mag, enbw, lobe}. fs: sample rate.
 *  opts: nHarm (default 9 incl. fundamental -> harmonics 2..nHarm), f0 (Hz, optional; otherwise highest peak).
 *  Returns {f0, amp, thdDb, thdPct, snrDb, sinadDb, enob, sfdrDb, harmonics:[{h,freq,amp,dbc}]}. */
export function sineMetrics(spec, fs, opts = {}) {
  const mag = spec.mag, enbw = spec.enbw, L = spec.lobe, nb = mag.length, n = (nb - 1) * 2, df = fs / n;
  const nHarm = opts.nHarm || 9, dcSkip = L + 1;
  let kf;
  if (opts.f0) kf = Math.round(opts.f0 / df);
  else { kf = dcSkip; for (let k = dcSkip; k < nb - 1; k++) if (mag[k] > mag[kf]) kf = k; }
  const pk = findPeaks(mag, df, { from: Math.max(1, kf - 1), max: 1, minDist: 1 }).filter(p => Math.abs(p.bin - kf) <= 1)[0];
  const lobePower = (k) => { let s = 0; for (let i = Math.max(0, k - L); i <= Math.min(nb - 1, k + L); i++) s += mag[i] * mag[i] * 0.5; return s / enbw; };
  const used = new Uint8Array(nb); const mark = (k) => { for (let i = Math.max(0, k - L); i <= Math.min(nb - 1, k + L); i++) used[i] = 1; };
  const f0 = pk ? pk.freq : kf * df; const pF = lobePower(kf); mark(kf);
  const harmonics = []; let pH = 0;
  for (let h = 2; h <= nHarm; h++) {
    let f = f0 * h; const nyq = fs / 2;
    f = f % fs; if (f > nyq) f = fs - f;               // alias fold
    const k = Math.round(f / df); if (k < dcSkip || k > nb - 1 - 0) continue;
    if (used[k]) continue;
    const p = lobePower(k); mark(k); pH += p;
    harmonics.push({ h, freq: f, amp: Math.sqrt(2 * p * enbw), dbc: 10 * Math.log10(p / pF) });
  }
  let pTot = 0; for (let k = dcSkip; k < nb; k++) pTot += mag[k] * mag[k] * 0.5; pTot /= enbw;
  // remove the DC skirt only (bins < dcSkip are excluded already)
  const pN = Math.max(pTot - pF - pH, 1e-30);
  const thd = pH / pF, snr = pF / pN, sinad = pF / (pN + pH);
  let spur = 0; for (let k = dcSkip; k < nb; k++) if (!(k >= kf - L && k <= kf + L) && mag[k] > spur) spur = mag[k];
  return {
    f0, amp: pk ? pk.amp : mag[kf],
    thdDb: 10 * Math.log10(Math.max(thd, 1e-30)), thdPct: 100 * Math.sqrt(thd),
    snrDb: 10 * Math.log10(snr), sinadDb: 10 * Math.log10(sinad),
    enob: (10 * Math.log10(sinad) - 1.76) / 6.02,
    sfdrDb: spur > 0 ? 20 * Math.log10((pk ? pk.amp : mag[kf]) / spur) : Infinity, harmonics,
  };
}

/** Waterfall row: dB spectrum (n bins) -> Uint8 [0..255] of width outW, max-pooled; floorDb..ceilDb maps to 0..255. */
export function waterfallRow(db, nbins, out, outW, floorDb, ceilDb) {
  const k = 255 / (ceilDb - floorDb);
  for (let x = 0; x < outW; x++) {
    const a = Math.floor(x * nbins / outW), b = Math.max(a + 1, Math.floor((x + 1) * nbins / outW));
    let m = -Infinity; for (let i = a; i < b && i < nbins; i++) if (db[i] > m) m = db[i];
    const v = (m - floorDb) * k; out[x] = v <= 0 ? 0 : v >= 254.5 ? 255 : (v + 0.5) | 0;
  }
  return out;
}
