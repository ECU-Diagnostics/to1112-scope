/*
 * dsp.js — dependency-free measurement / FFT / rendering helpers for the
 * TO1112 web UI.  Browser: global `DSP`.  Node: module.exports.
 *
 * API
 *   DSP.measure(v, sr)               -> {vpp,vmax,vmin,vavg,vrms,vac_rms,vamp,vtop,vbase,
 *                                        freq,period,duty,pwidth,nwidth,rise,fall,overshoot,cycles}
 *        times in seconds, freq in Hz, duty and overshoot in %, NaN if undefined.
 *        vavg/vrms/vac_rms are computed over an integer number of cycles when
 *        at least one full cycle is present (cycle RMS), else over the record.
 *   DSP.fft(v, sr, window[, out])    -> {freqs, dbv}  (N/2+1 bins, dBV RMS, window-corrected)
 *        `freqs` is a cached array shared between calls with equal size+sr (do not mutate).
 *        `dbv` is freshly allocated unless `out` (Float32Array(N/2+1)) is given.
 *   DSP.sinc(v, factor[, out])       -> Float32Array length (n-1)*factor+1
 *   DSP.decimateMinMax(u8, start, end, cols[, out]) -> {min:Uint8Array, max:Uint8Array}
 *   DSP.boxcar(src, scale, off, n, k[, out]) -> Uint16Array(n): hi-res, mean of k adjacent samples
 *        (window centred, shrinking at the ends), u16 fixed point code*256; scale = 1 for u8 src, 256 for u16.
 *   DSP.peakHold(frames, out) -> {lo, hi}: per-sample min / max over equally long arrays
 *   DSP.edgeTrigger(v, level, slope, hyst[, start]) -> fractional index or -1
 *   DSP.formatSI(value, unit)        -> "1.25 кГц"
 */
(function (root) {
  'use strict';

  // ------------------------------------------------------------------ caches
  const scratch = new Map();          // key -> typed array (internal only)
  function buf(key, Ctor, n) {
    let b = scratch.get(key);
    if (!b || b.length < n) { b = new Ctor(n); scratch.set(key, b); }
    return b;
  }

  // ----------------------------------------------------------------- measure
  const HBINS = 256;
  const hist = new Uint32Array(HBINS);

  function nanResult(o) {
    o.freq = o.period = o.duty = o.pwidth = o.nwidth = o.rise = o.fall = NaN;
    o.cycles = 0;
    return o;
  }

  function measure(v, sr) {
    const n = v.length | 0;
    const o = {
      vpp: NaN, vmax: NaN, vmin: NaN, vavg: NaN, vrms: NaN, vac_rms: NaN,
      vamp: NaN, vtop: NaN, vbase: NaN, freq: NaN, period: NaN, duty: NaN,
      pwidth: NaN, nwidth: NaN, rise: NaN, fall: NaN, overshoot: NaN, cycles: 0,
    };
    if (n === 0) return o;
    const dt = 1 / sr;

    // pass 1: min / max / sum / sum of squares
    let mn = v[0], mx = v[0], s = 0, s2 = 0;
    for (let i = 0; i < n; i++) {
      const x = v[i];
      if (x < mn) mn = x; else if (x > mx) mx = x;
      s += x; s2 += x * x;
    }
    o.vmax = mx; o.vmin = mn; o.vpp = mx - mn;
    o.vavg = s / n; o.vrms = Math.sqrt(s2 / n);
    o.vac_rms = Math.sqrt(Math.max(0, s2 / n - o.vavg * o.vavg));
    const range = mx - mn;
    if (!(range > 1e-15 * Math.max(1, Math.abs(mx)))) {   // DC
      o.vtop = mx; o.vbase = mn; o.vamp = 0; o.overshoot = 0;
      return nanResult(o);
    }

    // pass 2: histogram, top/base = modes of upper/lower 40 % of range,
    // falling back to max/min when no significant mode exists (triangle etc.)
    hist.fill(0);
    const hs = (HBINS - 1e-9) / range;
    for (let i = 0; i < n; i++) hist[((v[i] - mn) * hs) | 0]++;
    const zone = Math.round(HBINS * 0.4);
    const meanCnt = n / HBINS;
    let pt = HBINS - 1, pb = 0;
    for (let b = HBINS - 1; b >= HBINS - zone; b--) if (hist[b] > hist[pt]) pt = b;
    for (let b = 0; b < zone; b++) if (hist[b] > hist[pb]) pb = b;
    const binW = range / HBINS;
    const refine = (p) => {                     // weighted centroid of peak ±2 bins
      let c = 0, w = 0;
      for (let b = Math.max(0, p - 2); b <= Math.min(HBINS - 1, p + 2); b++) {
        c += hist[b] * (b + 0.5); w += hist[b];
      }
      return mn + (c / w) * binW;
    };
    let top = hist[pt] > 2 * meanCnt ? refine(pt) : mx;
    let base = hist[pb] > 2 * meanCnt ? refine(pb) : mn;
    if (top > mx) top = mx;
    if (base < mn) base = mn;
    if (!(top > base)) { top = mx; base = mn; }
    const amp = top - base;
    o.vtop = top; o.vbase = base; o.vamp = amp;
    o.overshoot = (mx - top) / amp * 100;

    // pass 3: mid-level crossings with hysteresis (40 % / 60 %)
    const mid = 0.5 * (top + base);
    const hy = 0.1 * amp;
    const hi = mid + hy, lo = mid - hy;
    const R = buf('mR', Float64Array, (n >> 1) + 2);
    const F = buf('mF', Float64Array, (n >> 1) + 2);
    let nR = 0, nF = 0;
    let state = v[0] >= mid ? 1 : 0;
    let armed = false;                          // first edge needs a real excursion
    let lastSide = 0;                           // last index on the "old" side of mid
    if (v[0] > hi) { state = 1; armed = true; } else if (v[0] < lo) { state = 0; armed = true; }
    for (let i = 1; i < n; i++) {
      const x = v[i];
      if (state === 0) {
        if (x <= mid) lastSide = i;
        if (x < lo) armed = true;
        if (x > hi) {
          if (armed) {
            const a = v[lastSide], b = v[lastSide + 1];
            R[nR++] = lastSide + (mid - a) / (b - a);
          }
          state = 1; armed = true; lastSide = i;
        }
      } else {
        if (x >= mid) lastSide = i;
        if (x > hi) armed = true;
        if (x < lo) {
          if (armed) {
            const a = v[lastSide], b = v[lastSide + 1];
            F[nF++] = lastSide + (a - mid) / (a - b);
          }
          state = 0; armed = true; lastSide = i;
        }
      }
    }

    const useR = nR >= nF;
    const E = useR ? R : F, nE = useR ? nR : nF;
    if (nE < 2) return nanResult(o);
    const perS = (E[nE - 1] - E[0]) / (nE - 1);           // samples
    // periodicity sanity check: noise produces erratic intervals
    if (nE >= 4) {
      let q = 0;
      for (let i = 1; i < nE; i++) { const d = E[i] - E[i - 1] - perS; q += d * d; }
      if (Math.sqrt(q / (nE - 1)) > 0.25 * perS) return nanResult(o);
    }
    if (perS < 2) return nanResult(o);
    o.cycles = nE - 1;
    o.period = perS * dt;
    o.freq = 1 / o.period;

    // positive / negative widths
    let pw = 0, npw = 0, nw = 0, nnw = 0;
    for (let i = 0, j = 0; i < nR; i++) {               // rise -> next fall
      while (j < nF && F[j] <= R[i]) j++;
      if (j < nF) { pw += F[j] - R[i]; npw++; }
    }
    for (let i = 0, j = 0; i < nF; i++) {               // fall -> next rise
      while (j < nR && R[j] <= F[i]) j++;
      if (j < nR) { nw += R[j] - F[i]; nnw++; }
    }
    if (npw) o.pwidth = pw / npw * dt;
    if (nnw) o.nwidth = nw / nnw * dt;
    if (npw && nnw) {
      const p = pw / npw, q = nw / nnw;
      o.duty = p / (p + q) * 100;
    } else if (npw) o.duty = (pw / npw) / perS * 100;
    else if (nnw) o.duty = 100 - (nw / nnw) / perS * 100;

    // rise / fall 10-90 % with sub-sample interpolation
    const l10 = base + 0.1 * amp, l90 = base + 0.9 * amp;
    const win = Math.max(2, Math.floor(perS * 0.5));
    let rs = 0, nrs = 0;
    for (let e = 0; e < nR; e++) {
      const t = R[e], c = Math.floor(t);
      let j = c, jmin = Math.max(0, c - win);
      while (j > jmin && v[j] > l10) j--;
      if (v[j] > l10 || j + 1 >= n) continue;
      const t10 = j + (l10 - v[j]) / (v[j + 1] - v[j]);
      let k = c + 1, kmax = Math.min(n - 1, c + win);
      while (k < kmax && v[k] < l90) k++;
      if (v[k] < l90 || k < 1) continue;
      const t90 = k - 1 + (l90 - v[k - 1]) / (v[k] - v[k - 1]);
      rs += t90 - t10; nrs++;
    }
    let fs = 0, nfs = 0;
    for (let e = 0; e < nF; e++) {
      const t = F[e], c = Math.floor(t);
      let j = c, jmin = Math.max(0, c - win);
      while (j > jmin && v[j] < l90) j--;
      if (v[j] < l90 || j + 1 >= n) continue;
      const t90 = j + (v[j] - l90) / (v[j] - v[j + 1]);
      let k = c + 1, kmax = Math.min(n - 1, c + win);
      while (k < kmax && v[k] > l10) k++;
      if (v[k] > l10 || k < 1) continue;
      const t10 = k - 1 + (v[k - 1] - l10) / (v[k - 1] - v[k]);
      fs += t10 - t90; nfs++;
    }
    if (nrs) o.rise = rs / nrs * dt;
    if (nfs) o.fall = fs / nfs * dt;

    // cycle mean / RMS over an integer number of periods
    const a0 = Math.ceil(E[0]), a1 = Math.ceil(E[nE - 1]);
    if (a1 - a0 > 1) {
      let cs = 0, cs2 = 0;
      for (let i = a0; i < a1; i++) { const x = v[i]; cs += x; cs2 += x * x; }
      const m = a1 - a0;
      o.vavg = cs / m;
      o.vrms = Math.sqrt(cs2 / m);
      o.vac_rms = Math.sqrt(Math.max(0, cs2 / m - o.vavg * o.vavg));
    }
    return o;
  }

  // --------------------------------------------------------------------- FFT
  const plans = new Map();          // M -> {rev, cos, sin}  (complex FFT of size M)
  function cplan(M) {
    let p = plans.get(M);
    if (p) return p;
    const rev = new Uint32Array(M);
    let bits = 0; while ((1 << bits) < M) bits++;
    for (let i = 0; i < M; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b);
      rev[i] = r;
    }
    const h = Math.max(1, M >> 1);
    const c = new Float64Array(h), s = new Float64Array(h);
    for (let k = 0; k < h; k++) { c[k] = Math.cos(2 * Math.PI * k / M); s[k] = Math.sin(2 * Math.PI * k / M); }
    // twiddles for the real-FFT split step (size N = 2M)
    const rc = new Float64Array(M + 1), rsn = new Float64Array(M + 1);
    for (let k = 0; k <= M; k++) { rc[k] = Math.cos(Math.PI * k / M); rsn[k] = Math.sin(Math.PI * k / M); }
    p = { rev, cos: c, sin: s, rc, rs: rsn, re: new Float64Array(M), im: new Float64Array(M) };
    plans.set(M, p);
    return p;
  }

  function cfft(re, im, M, p) {
    const rev = p.rev, C = p.cos, S = p.sin;
    for (let i = 0; i < M; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let size = 2; size <= M; size <<= 1) {
      const half = size >> 1, step = M / size;
      for (let j = 0, k = 0; j < half; j++, k += step) {
        const wr = C[k], wi = -S[k];
        for (let a = j; a < M; a += size) {
          const b = a + half;
          const xr = re[b], xi = im[b];
          const tr = xr * wr - xi * wi, ti = xr * wi + xi * wr;
          re[b] = re[a] - tr; im[b] = im[a] - ti;
          re[a] += tr; im[a] += ti;
        }
      }
    }
  }

  const windows = new Map();        // type:L -> {w, sum}
  function getWindow(type, L) {
    const key = type + ':' + L;
    let w = windows.get(key);
    if (w) return w;
    const a = new Float64Array(L);
    let sum = 0;
    for (let i = 0; i < L; i++) {
      const x = 2 * Math.PI * i / L;            // periodic (DFT-even) windows
      let y;
      switch (type) {
        case 'hann': y = 0.5 - 0.5 * Math.cos(x); break;
        case 'blackman': y = 0.42 - 0.5 * Math.cos(x) + 0.08 * Math.cos(2 * x); break;
        case 'flattop':
          y = 0.21557895 - 0.41663158 * Math.cos(x) + 0.277263158 * Math.cos(2 * x)
            - 0.083578947 * Math.cos(3 * x) + 0.006947368 * Math.cos(4 * x);
          break;
        default: y = 1;
      }
      a[i] = y; sum += y;
    }
    w = { w: a, sum };
    windows.set(key, w);
    return w;
  }

  const freqCache = new Map();
  function fft(v, sr, window, out) {
    const L = v.length | 0;
    let N = 4; while (N < L) N <<= 1;
    const M = N >> 1;
    const p = cplan(M);
    const win = getWindow(window === 'hann' || window === 'flattop' || window === 'blackman' ? window : 'rect', L);
    const w = win.w, re = p.re, im = p.im;
    for (let n = 0, i = 0; n < M; n++, i += 2) {
      re[n] = i < L ? v[i] * w[i] : 0;
      im[n] = i + 1 < L ? v[i + 1] * w[i + 1] : 0;
    }
    cfft(re, im, M, p);

    const nb = M + 1;
    const dbv = out && out.length >= nb ? out : new Float32Array(nb);
    const inv = 1 / (win.sum || 1), invS2 = Math.SQRT2 * inv;
    const rc = p.rc, rs = p.rs;
    const FLOOR = 1e-10;
    // k = 0 and k = M
    dbv[0] = 20 * Math.log10(Math.max(FLOOR, Math.abs(re[0] + im[0]) * inv));
    dbv[M] = 20 * Math.log10(Math.max(FLOOR, Math.abs(re[0] - im[0]) * inv));
    for (let k = 1; k < M; k++) {
      const zr = re[k], zi = im[k], yr = re[M - k], yi = im[M - k];
      const er = zr + yr, ei = zi - yi;              // 2*E
      const or = zi + yi, oi = yr - zr;              // 2*O
      const c = rc[k], s = rs[k];
      const xr = er + c * or + s * oi;
      const xi = ei + c * oi - s * or;               // 2*X
      const mag = 0.5 * Math.sqrt(xr * xr + xi * xi) * invS2;
      dbv[k] = 20 * Math.log10(mag > FLOOR ? mag : FLOOR);
    }

    const fk = N + ':' + sr;
    let freqs = freqCache.get(fk);
    if (!freqs) {
      freqs = new Float32Array(nb);
      for (let k = 0; k < nb; k++) freqs[k] = k * sr / N;
      if (freqCache.size > 32) freqCache.clear();
      freqCache.set(fk, freqs);
    }
    return { freqs, dbv: dbv.length === nb ? dbv : dbv.subarray(0, nb) };
  }

  // ------------------------------------------------------------- sinc interp
  const SINC_K = 8;                                // taps per side
  const kernels = new Map();
  function sincKernel(f) {
    let k = kernels.get(f);
    if (k) return k;
    const T = 2 * SINC_K;
    k = new Float32Array(f * T);
    for (let p = 0; p < f; p++) {
      const frac = p / f;
      let sum = 0;
      for (let t = 0; t < T; t++) {
        const x = frac - (t - SINC_K + 1);          // distance to tap j = i - K + 1 + t
        let y;
        if (Math.abs(x) < 1e-12) y = 1;
        else {
          const px = Math.PI * x;
          y = Math.sin(px) / px;
          const lx = px / SINC_K;                   // Lanczos window
          y *= Math.abs(x) < SINC_K ? Math.sin(lx) / lx : 0;
        }
        k[p * T + t] = y; sum += y;
      }
      for (let t = 0; t < T; t++) k[p * T + t] /= sum;
    }
    kernels.set(f, k);
    return k;
  }

  function sinc(v, factor, out) {
    const n = v.length | 0;
    const f = Math.max(1, Math.round(factor) | 0);
    if (n === 0) return out || new Float32Array(0);
    const m = (n - 1) * f + 1;
    const y = out && out.length >= m ? out : new Float32Array(m);
    if (f === 1) { for (let i = 0; i < n; i++) y[i] = v[i]; return y; }
    const ker = sincKernel(f), T = 2 * SINC_K;
    for (let i = 0; i < n - 1; i++) {
      const o = i * f;
      y[o] = v[i];
      const j0 = i - SINC_K + 1;
      const interior = j0 >= 0 && j0 + T <= n;
      for (let p = 1; p < f; p++) {
        let acc = 0;
        const kb = p * T;
        if (interior) {
          for (let t = 0; t < T; t++) acc += v[j0 + t] * ker[kb + t];
        } else {
          for (let t = 0; t < T; t++) {
            let j = j0 + t; j = j < 0 ? 0 : j >= n ? n - 1 : j;
            acc += v[j] * ker[kb + t];
          }
        }
        y[o + p] = acc;
      }
    }
    y[m - 1] = v[n - 1];
    return y;
  }

  // -------------------------------------------------------- min/max decimate
  function decimateMinMax(u8, start, end, cols, out) {
    cols = Math.max(0, cols | 0);
    start = Math.max(0, start | 0);
    end = Math.min(u8.length, end | 0);
    const mn = out && out.min && out.min.length >= cols ? out.min : new Uint8Array(cols);
    const mx = out && out.max && out.max.length >= cols ? out.max : new Uint8Array(cols);
    const span = end - start;
    if (span <= 0) { mn.fill(0, 0, cols); mx.fill(0, 0, cols); return { min: mn, max: mx }; }
    const step = span / cols;
    if (step <= 1) {
      for (let c = 0; c < cols; c++) {
        const x = u8[start + Math.min(span - 1, Math.floor(c * step))];
        mn[c] = x; mx[c] = x;
      }
    } else {
      let s0 = start;
      for (let c = 0; c < cols; c++) {
        let s1 = start + Math.round((c + 1) * step);
        if (s1 <= s0) s1 = s0 + 1;
        if (s1 > end) s1 = end;
        let a = 255, b = 0;
        for (let i = s0; i < s1; i++) { const x = u8[i]; if (x < a) a = x; if (x > b) b = x; }
        mn[c] = a; mx[c] = b;
        s0 = s1;
      }
    }
    return { min: mn, max: mx };
  }

  // ------------------------------------------------------------ edge trigger
  function edgeTrigger(v, level, slope, hyst, start) {
    const n = v.length | 0;
    const h = Math.abs(+hyst || 0);
    let i = Math.max(0, start | 0);
    if (slope === 'fall') {
      const arm = level + h;
      let armed = false;
      for (; i < n; i++) {
        const x = v[i];
        if (!armed) { if (x > arm || (h === 0 && x > level)) armed = true; }
        else if (x <= level) {
          const a = v[i - 1];
          return a === x ? i : i - 1 + (a - level) / (a - x);
        }
      }
    } else {
      const arm = level - h;
      let armed = false;
      for (; i < n; i++) {
        const x = v[i];
        if (!armed) { if (x < arm || (h === 0 && x < level)) armed = true; }
        else if (x >= level) {
          const a = v[i - 1];
          return a === x ? i : i - 1 + (level - a) / (x - a);
        }
      }
    }
    return -1;
  }

  // ---------------------------------------------------------------- hi-res / peak
  function boxcar(src, scale, off, n, k, out) {
    out = out && out.length >= n ? out : new Uint16Array(n);
    k = Math.max(1, k | 0);
    const f = 256 / scale, a = Math.floor((k - 1) / 2), b = k - 1 - a;      // window [i-a, i+b]
    let sum = 0, lo = 0, hi = Math.min(n, b + 1);                           // [lo,hi) currently summed
    for (let j = 0; j < hi; j++) sum += src[off + j];
    for (let i = 0; i < n; i++) {
      const nlo = Math.max(0, i - a), nhi = Math.min(n, i + b + 1);
      while (hi < nhi) sum += src[off + hi++];
      while (lo < nlo) sum -= src[off + lo++];
      const v = Math.round(sum / (hi - lo) * f);
      out[i] = v > 65535 ? 65535 : v;
    }
    return out;
  }
  function peakHold(frames, out) {
    const n = frames[0].length;
    const lo = out && out.lo.length >= n ? out.lo : new Uint16Array(n);
    const hi = out && out.hi.length >= n ? out.hi : new Uint16Array(n);
    lo.set(frames[0]); hi.set(frames[0]);
    for (let f = 1; f < frames.length; f++) {
      const d = frames[f];
      for (let i = 0; i < n; i++) { const v = d[i]; if (v < lo[i]) lo[i] = v; if (v > hi[i]) hi[i] = v; }
    }
    return { lo, hi };
  }

  // ---------------------------------------------------------------- formatSI
  const PREFIX = ['н', 'мк', 'м', '', 'к', 'М'];   // 1e-9 .. 1e6
  function formatSI(value, unit) {
    const u = unit == null ? '' : String(unit);
    if (value == null || !isFinite(value)) return '---' + (u ? ' ' + u : '');
    if (value === 0) return '0.00' + (u ? ' ' + u : '');
    const neg = value < 0;
    const a = Math.abs(value);
    let e3 = Math.floor(Math.log10(a) / 3);
    if (e3 < -3) e3 = -3; else if (e3 > 2) e3 = 2;
    let m = a / Math.pow(10, 3 * e3);
    // 3 significant digits, handle rounding overflow (999.7 -> 1.00 k)
    let d = m >= 100 ? 0 : m >= 10 ? 1 : 2;
    let s = m >= 1 ? m.toFixed(d) : m.toPrecision(3);   // < 1 only when clamped at н
    if (parseFloat(s) >= 1000 && e3 < 2) {
      e3++; m = a / Math.pow(10, 3 * e3); s = m.toFixed(2);
    } else if (m >= 1 && d > 0 && parseFloat(s) >= (d === 2 ? 10 : 100)) {
      s = m.toFixed(d - 1);
    }
    const suf = PREFIX[e3 + 3] + u;
    return (neg ? '-' : '') + s + (suf ? ' ' + suf : '');
  }

  const DSP = { measure, fft, sinc, decimateMinMax, boxcar, peakHold, edgeTrigger, formatSI };
  if (typeof module !== 'undefined' && module.exports) module.exports = DSP;
  if (root) root.DSP = DSP;
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this);
