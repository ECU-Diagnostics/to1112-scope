// hires.js - Hi-Res / envelope decimation, frame averaging, sin(x)/x display reconstruction.
// Inputs may be raw uint8 codes (pass a 256-entry `lut` of volts, see core.js voltLut) or float volts.
// All functions write into caller-provided output arrays (no allocation in loops).

/** Effective bits gained by boxcar-averaging K samples of white noise (quantisation-limited): 0.5*log2(K). */
export function hiresGainBits(K) { return 0.5 * Math.log2(K); }

/** Boxcar decimation by K: out[i] = mean(src[off+i*K .. +K)). With lut, src is mapped code->volts.
 *  Returns number of output points = min(floor(n/K), out.length). Output is float: sub-LSB resolution. */
export function boxcarDecimate(src, off, n, K, out, lut) {
  const cnt = Math.min(Math.floor(n / K), out.length), inv = 1 / K;
  if (lut) for (let i = 0, p = off; i < cnt; i++) { let s = 0; for (let j = 0; j < K; j++) s += lut[src[p++]]; out[i] = s * inv; }
  else for (let i = 0, p = off; i < cnt; i++) { let s = 0; for (let j = 0; j < K; j++) s += src[p++]; out[i] = s * inv; }
  return cnt;
}

/** Peak-detect (envelope) decimation by K: outMin/outMax per group. Never misses a glitch. */
export function envelopeDecimate(src, off, n, K, outMin, outMax, lut) {
  const cnt = Math.min(Math.floor(n / K), outMin.length, outMax.length);
  for (let i = 0, p = off; i < cnt; i++) {
    let lo = Infinity, hi = -Infinity;
    for (let j = 0; j < K; j++) { const v = lut ? lut[src[p++]] : src[p++]; if (v < lo) lo = v; if (v > hi) hi = v; }
    outMin[i] = lo; outMax[i] = hi;
  }
  return cnt;
}

/** Average of aligned frames. mode 'cumulative' (mean of the last N, then exponential with 1/N) . Use trigger-aligned frames. */
export class FrameAverager {
  constructor(len, N = 16) { this.len = len; this.N = N; this.acc = new Float32Array(len); this.count = 0; }
  reset() { this.count = 0; }
  setN(N) { this.N = N; }
  /** frame: array of >= len samples (uint8 with lut, or float). Returns the accumulator (float volts). */
  add(frame, lut) {
    const a = this.acc, len = this.len, w = 1 / Math.min(this.count + 1, this.N);
    if (lut) for (let i = 0; i < len; i++) a[i] += (lut[frame[i]] - a[i]) * w;
    else for (let i = 0; i < len; i++) a[i] += (frame[i] - a[i]) * w;
    this.count++; return a;
  }
}

/** Precomputed Lanczos (windowed sinc) polyphase kernel for upsampling by `factor` with `a` lobes (taps = 2a). */
export function makeSincKernel(factor, a = 8) {
  const taps = 2 * a, k = new Float32Array(factor * taps);
  for (let p = 0; p < factor; p++) {
    const fr = p / factor; let sum = 0;
    for (let t = 0; t < taps; t++) {
      const x = (t - a + 1) - fr;                 // distance from output point to tap (tap index offset -a+1..a)
      const v = x === 0 ? 1 : (Math.sin(Math.PI * x) / (Math.PI * x)) * (Math.sin(Math.PI * x / a) / (Math.PI * x / a));
      k[p * taps + t] = v; sum += v;
    }
    for (let t = 0; t < taps; t++) k[p * taps + t] /= sum;   // unity DC gain per phase
  }
  return { factor, a, taps, k };
}

/** Upsample src[start .. start+n) by kernel.factor. Output length (n-1)*factor+1 (must fit in out).
 *  Edges are handled by replicating the first/last sample. lut optional (code->volts). Returns output length. */
export function sincUpsample(src, start, n, kern, out, lut, total) {
  const F = kern.factor, a = kern.a, taps = kern.taps, K = kern.k, outN = (n - 1) * F + 1;
  if (out.length < outN) throw new Error('out too small');
  const lim = total === undefined ? start + n : total;           // samples beyond window may be used if they exist
  const lo = 0;
  for (let i = 0; i < n - 1; i++) {
    for (let p = 0; p < F; p++) {
      let s = 0; const kb = p * taps;
      for (let t = 0; t < taps; t++) {
        let idx = start + i + t - a + 1; if (idx < lo) idx = lo; else if (idx >= lim) idx = lim - 1;
        s += K[kb + t] * (lut ? lut[src[idx]] : src[idx]);
      }
      out[i * F + p] = s;
    }
  }
  out[outN - 1] = lut ? lut[src[start + n - 1]] : src[start + n - 1];
  return outN;
}

/** Choose a sensible upsample factor (1,4,8,16,32) so that a waveform shown with `pxPerSample` pixels per sample looks smooth. */
export function autoUpsampleFactor(pxPerSample) {
  if (pxPerSample < 0.5) return 1; if (pxPerSample < 2) return 4; if (pxPerSample < 6) return 8; if (pxPerSample < 14) return 16; return 32;
}
