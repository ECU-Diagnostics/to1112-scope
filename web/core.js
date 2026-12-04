/*
 * core.js — pure (DOM-free) logic of the TO1112 web UI.
 * Browser: global `OscCore`.  Node: module.exports (see tests/test_core.js).
 *
 * Contents: 1-2-5 ladders, Russian unit formatting, binary frame decode/encode
 * (API.md section 2), code->pixel LUTs, horizontal mapping, min/max-per-column
 * decimation, state path helpers.
 */
(function (root, factory) {
  const m = factory();
  if (typeof module === 'object' && module.exports) module.exports = m;
  else root.OscCore = m;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const HDIV = 10, VDIV = 8;

  // ------------------------------------------------------------- ladders
  function ladder125(lo, hi) {
    const out = [];
    for (let e = -12; e <= 4; e++) {
      for (const m of [1, 2, 5]) {
        const v = +(m * Math.pow(10, e)).toPrecision(3);
        if (v >= lo * 0.999 && v <= hi * 1.001) out.push(v);
      }
    }
    return out;
  }
  const TDIV = ladder125(5e-9, 50);          // 5 ns .. 50 s /div
  const VDIV_BASE = ladder125(500e-6, 10);   // 14 hardware ranges
  const VDIV_ALL = ladder125(500e-6, 100);   // incl. x10 probe values (server clamps)

  function nearestIdx(lad, v) {
    if (!(v > 0)) return 0;
    const lv = Math.log(v);
    let bi = 0, bd = Infinity;
    for (let i = 0; i < lad.length; i++) {
      const d = Math.abs(Math.log(lad[i]) - lv);
      if (d < bd) { bd = d; bi = i; }
    }
    return bi;
  }
  function stepLadder(lad, v, d) {
    const i = Math.max(0, Math.min(lad.length - 1, nearestIdx(lad, v) + d));
    return lad[i];
  }

  // ---------------------------------------------------------- formatting
  const DEC = ',';
  const MINUS = '−';
  const NBSP = ' ';
  const PFX = [[1e9, 'Г'], [1e6, 'М'], [1e3, 'к'], [1, ''], [1e-3, 'м'], [1e-6, 'мк'], [1e-9, 'н'], [1e-12, 'п']];

  function fmtNum(x, sig, trim) {
    if (x == null || !isFinite(x)) return '—';
    if (sig == null) sig = 3;
    let s = x.toPrecision(sig);
    if (s.indexOf('e') >= 0) s = String(+s);
    if (trim !== false && s.indexOf('.') >= 0) s = s.replace(/0+$/, '').replace(/\.$/, '');
    if (s === '-0') s = '0';
    return s.replace('.', DEC).replace('-', MINUS);
  }
  // SI prefix formatting: fmtSI(0.0015,'с') -> "1,5 мс"
  function fmtSI(x, unit, sig, trim) {
    if (x == null || !isFinite(x)) return '—';
    if (sig == null) sig = 3;
    const a = Math.abs(x);
    const thr = 1 - 0.5 * Math.pow(10, -sig);
    let p = PFX[3];
    if (a > 0) {
      p = PFX[PFX.length - 1];
      for (const q of PFX) { if (a >= q[0] * thr) { p = q; break; } }
    }
    return fmtNum(x / p[0], sig, trim) + NBSP + p[1] + unit;
  }
  const fmtV = (x, sig, trim) => fmtSI(x, 'В', sig, trim);
  const fmtT = (x, sig, trim) => fmtSI(x, 'с', sig, trim);
  const fmtF = (x, sig, trim) => fmtSI(x, 'Гц', sig, trim);
  const fmtSR = (x) => fmtSI(x, 'Выб/с', 3);
  const fmtVdiv = (x) => fmtSI(x, 'В/дел', 3);
  const fmtTdiv = (x) => fmtSI(x, 'с/дел', 3);
  const fmtPct = (x, sig) => fmtNum(x, sig || 3, false) + NBSP + '%';
  const fmtDb = (x, sig) => fmtNum(x, sig || 3, false) + NBSP + 'дБВ';
  // signed value with explicit "+"
  function signed(s, x) { return (x > 0 ? '+' : '') + s; }

  // --------------------------------------------------------- frame codec
  const td = typeof TextDecoder !== 'undefined' ? new TextDecoder() : null;
  const te = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

  /**
   * Decode one binary WS message: u32 LE L | L bytes JSON | nch*npts uint8 (channel-major).
   * Returns {hdr, data:Uint8Array view (no copy), nch, npts} or throws.
   * hdr.bits === 16: samples are u16 LE fixed point (code*256), data is a Uint16Array and fp is true.
   */
  function decodeFrame(ab) {
    const len = ab.byteLength;
    if (len < 4) throw new Error('frame too short');
    const dv = new DataView(ab);
    const L = dv.getUint32(0, true);
    if (L === 0 || 4 + L > len) throw new Error('bad header length ' + L);
    const hdr = JSON.parse(td.decode(new Uint8Array(ab, 4, L)));
    const off = 4 + L;
    const nch = (hdr.nch | 0) || (hdr.ch ? hdr.ch.length : 1);
    let npts = hdr.npts | 0;
    const avail = len - off;
    if (hdr.bits === 16) {
      if (nch * npts * 2 > avail) npts = Math.floor(avail / 2 / nch);
      const u = new Uint8Array(ab, off, nch * npts * 2).slice();      // copy: off may be odd
      return { hdr, data: new Uint16Array(u.buffer), nch, npts, fp: true };
    }
    if (nch * npts > avail) npts = Math.floor(avail / nch);   // truncated: use what we have
    return { hdr, data: new Uint8Array(ab, off, nch * npts), nch, npts };
  }
  /** Inverse of decodeFrame (used by the in-page mock and tests). */
  function encodeFrame(hdr, samples) {
    const j = te.encode(JSON.stringify(hdr));
    const ab = new ArrayBuffer(4 + j.length + samples.length);
    new DataView(ab).setUint32(0, j.length, true);
    const u = new Uint8Array(ab);
    u.set(j, 4);
    u.set(samples, 4 + j.length);
    return ab;
  }

  // ---------------------------------------------------------------- LUTs
  /** code -> volts (header calibration).  A LUT of 256*q entries is indexed by fixed-point codes (code*q). */
  function voltLut(lut, zero, cpd, vdiv) {
    const k = vdiv / (cpd || 1), n = lut.length, q = n >> 8;
    for (let s = 0; s < n; s++) lut[s] = (s / q - zero) * k;
    return lut;
  }
  /**
   * code -> screen y in device px.  Displayed position (div from centre)
   * = volts/dispVdiv + offset/dispVdiv; so a stopped waveform rescales when V/div changes.
   */
  function yLut(lut, zero, cpd, hdrVdiv, dispVdiv, offsetV, H) {
    const pxPerDiv = H / VDIV;
    const k = (hdrVdiv / (cpd || 1)) / dispVdiv * pxPerDiv;
    const c = H / 2 - (offsetV / dispVdiv) * pxPerDiv;
    for (let s = 0, n = lut.length, q = n >> 8; s < n; s++) lut[s] = c - (s / q - zero) * k;
    return lut;
  }
  /** Same idea for the horizontal axis in XY mode. */
  function xLut(lut, zero, cpd, hdrVdiv, dispVdiv, offsetV, W) {
    const pxPerDiv = W / HDIV;
    const k = (hdrVdiv / (cpd || 1)) / dispVdiv * pxPerDiv;
    const c = W / 2 + (offsetV / dispVdiv) * pxPerDiv;
    for (let s = 0, n = lut.length, q = n >> 8; s < n; s++) lut[s] = c + (s / q - zero) * k;
    return lut;
  }

  /**
   * Horizontal mapping of sample i -> x px:  x = x0 + i*dx.
   * Sample at index hdrTrigPos*npts is the trigger point (t = 0); it is drawn at
   * dispTrigPos*W.  Screen spans 10*dispTdiv seconds.
   */
  function xMap(npts, sr, hdrTrigPos, dispTdiv, dispTrigPos, W) {
    const span = HDIV * dispTdiv;
    if (!(sr > 0)) sr = npts / span;
    const dx = W / (span * sr);
    const tp = hdrTrigPos == null ? 0.5 : hdrTrigPos;
    const x0 = W * dispTrigPos - tp * npts * dx;
    return { x0, dx };
  }
  /** index range [i0,i1) of samples visible on screen */
  function visibleRange(n, x0, dx, W) {
    let i0 = Math.ceil((0 - x0) / dx), i1 = Math.floor((W - x0) / dx) + 1;
    if (i0 < 0) i0 = 0;
    if (i1 > n) i1 = n;
    if (i1 < i0) i1 = i0;
    return [i0, i1];
  }

  // ---------------------------------------------------------- decimation
  /**
   * Build trace vertices (device px) from codes via LUT.
   * dx < 1 sample/px >1: one vertical segment per pixel column covering min..max of the
   *   column (plus the midpoint to the neighbouring sample, so the trace is continuous);
   *   emitted as GL_LINES pairs.  Otherwise a polyline through the visible samples (strip).
   * out: Float32Array, capacity >= max(4*(W+2), 2*(n+2)).
   * Returns {count (vertices), prim: 'lines'|'strip'}.
   */
  function traceCodes(codes, off, n, lut, x0, dx, W, out) {
    if (n <= 0) return { count: 0, prim: 'strip' };
    if (dx >= 1) {
      let [i0, i1] = visibleRange(n, x0, dx, W);
      if (i0 > 0) i0--;
      if (i1 < n) i1++;
      let k = 0;
      for (let i = i0; i < i1; i++) {
        out[k++] = x0 + i * dx;
        out[k++] = lut[codes[off + i]];
      }
      return { count: k >> 1, prim: 'strip' };
    }
    let k = 0, col = -2147483648, mn = 0, mx = 0, prev = 0;
    for (let i = 0; i < n; i++) {
      const y = lut[codes[off + i]];
      const c = Math.floor(x0 + i * dx);
      if (c !== col) {
        let mid = y;
        if (i > 0) {
          mid = (prev + y) * 0.5;
          if (mid < mn) mn = mid;
          if (mid > mx) mx = mid;
          if (col >= 0 && col < W) k = emitCol(out, k, col, mn, mx);
        }
        col = c;
        mn = mx = y;
        if (mid < mn) mn = mid;
        if (mid > mx) mx = mid;
      } else {
        if (y < mn) mn = y;
        if (y > mx) mx = y;
      }
      prev = y;
    }
    if (col >= 0 && col < W) k = emitCol(out, k, col, mn, mx);
    return { count: k >> 1, prim: 'lines' };
  }
  function emitCol(out, k, col, mn, mx) {
    if (mx - mn < 1) { const c = (mn + mx) * 0.5; mn = c - 0.5; mx = c + 0.5; }
    const x = col + 0.5;
    out[k] = x; out[k + 1] = mn; out[k + 2] = x; out[k + 3] = mx;
    return k + 4;
  }
  /**
   * Peak envelope: like the decimated branch of traceCodes, but a column spans the lowest `lo` to
   * the highest `hi` code of its samples (both arrays share the LUT).  Only for dx < 1 (more
   * samples than pixels); returns {count:0} otherwise so the caller draws the plain trace.
   */
  function traceEnv(lo, hi, off, n, lut, x0, dx, W, out) {
    if (n <= 0 || dx >= 1) return { count: 0, prim: 'lines' };
    let k = 0, col = -2147483648, mn = 0, mx = 0;
    for (let i = 0; i < n; i++) {
      const y0 = lut[lo[off + i]], y1 = lut[hi[off + i]];
      const a = y0 < y1 ? y0 : y1, b = y0 < y1 ? y1 : y0;
      const c = Math.floor(x0 + i * dx);
      if (c !== col) {
        if (col >= 0 && col < W) k = emitCol(out, k, col, mn, mx);
        col = c; mn = a; mx = b;
      } else {
        if (a < mn) mn = a;
        if (b > mx) mx = b;
      }
    }
    if (col >= 0 && col < W) k = emitCol(out, k, col, mn, mx);
    return { count: k >> 1, prim: 'lines' };
  }
  /** Dot mode: every visible sample as a point. */
  function pointsCodes(codes, off, n, lut, x0, dx, W, out) {
    const [i0, i1] = visibleRange(n, x0, dx, W);
    let k = 0;
    for (let i = i0; i < i1; i++) {
      out[k++] = Math.floor(x0 + i * dx) + 0.5;
      out[k++] = lut[codes[off + i]];
    }
    return { count: k >> 1, prim: 'points' };
  }
  /** XY: CH1 -> x, CH2 -> y (strip or points). */
  function xyCodes(cx, offx, cy, offy, n, lx, ly, out, prim) {
    let k = 0;
    for (let i = 0; i < n; i++) {
      out[k++] = lx[cx[offx + i]];
      out[k++] = ly[cy[offy + i]];
    }
    return { count: n, prim: prim || 'strip' };
  }
  /**
   * Spectrum: values (dBV) at uniformly spaced bins -> peak-per-column polyline.
   * fmax = frequency at right edge; ref = dBV at top; dbdiv = dB per division.
   */
  function traceSpectrum(dbv, nb, binHz, fmax, ref, dbdiv, W, H, out) {
    const pxPerDb = H / VDIV / dbdiv;
    const dxb = binHz / fmax * W;
    let k = 0;
    if (dxb >= 1) {
      for (let b = 0; b < nb; b++) {
        const x = b * dxb;
        if (x > W + dxb) break;
        out[k++] = x; out[k++] = (ref - dbv[b]) * pxPerDb;
      }
      return { count: k >> 1, prim: 'strip' };
    }
    let col = -1, best = -Infinity;
    for (let b = 0; b < nb; b++) {
      const c = Math.floor(b * dxb);
      if (c !== col) {
        if (col >= 0) { out[k++] = col + 0.5; out[k++] = (ref - best) * pxPerDb; }
        if (c >= W) { col = -1; break; }
        col = c; best = dbv[b];
      } else if (dbv[b] > best) best = dbv[b];
    }
    if (col >= 0) { out[k++] = col + 0.5; out[k++] = (ref - best) * pxPerDb; }
    return { count: k >> 1, prim: 'strip' };
  }

  // ------------------------------------------------------- state helpers
  const DEFAULT_STATE = {
    tdiv: 1e-3,
    ch: [
      { on: true, vdiv: 1, coupling: 'DC', bwlimit: false, offset: 0, probe: 1 },
      { on: true, vdiv: 1, coupling: 'DC', bwlimit: false, offset: 0, probe: 1 },
    ],
    trig: { mode: 'auto', source: 0, slope: 'rise', level: 0, pos: 0.5 },
    acq: { mode: 'normal', ch1x2: false, ch1x2_order: '01', ch1x2_off: null, ch1x2_active: false },
    run: true,
  };
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function deepMerge(base, add) {
    if (add == null) return base;
    if (Array.isArray(add)) {
      const out = Array.isArray(base) ? base.slice() : [];
      for (let i = 0; i < add.length; i++) out[i] = deepMerge(out[i], add[i]);
      return out;
    }
    if (typeof add === 'object') {
      const out = base && typeof base === 'object' && !Array.isArray(base) ? Object.assign({}, base) : {};
      for (const k of Object.keys(add)) out[k] = deepMerge(out[k], add[k]);
      return out;
    }
    return add;
  }
  function getPath(o, path) {
    const p = path.split('.');
    for (const k of p) { if (o == null) return undefined; o = o[k]; }
    return o;
  }
  function setPath(o, path, v) {
    const p = path.split('.');
    for (let i = 0; i < p.length - 1; i++) {
      if (o[p[i]] == null) o[p[i]] = /^\d+$/.test(p[i + 1]) ? [] : {};
      o = o[p[i]];
    }
    o[p[p.length - 1]] = v;
  }
  /** parse data-val attribute: numbers, booleans, else string */
  function parseVal(s) {
    if (s === 'true') return true;
    if (s === 'false') return false;
    if (s !== '' && !isNaN(+s)) return +s;
    return s;
  }
  function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }
  /** round to a "nice" step of 1-2-5 relative to scale */
  function roundTo(x, step) { return Math.round(x / step) * step; }

  // RUN/STOP button state from the server's state.run and the link state ('ok'|'stale'|'off').
  // Unknown link => '? ' prefix, grey dashed (stored run may be stale); otherwise green RUN / red STOP.
  function runBtnState(run, link) {
    const r = run !== false, unk = link !== 'ok';
    return { cls: unk ? 'isunk' : r ? 'isrun' : 'isstop', text: (unk ? '? ' : '') + (r ? 'RUN' : 'STOP'),
      title: unk ? 'Состояние неизвестно: ' + (link === 'off' ? 'нет связи с сервером' : 'прибор не отвечает') : 'Пуск/Стоп (Пробел)' };
  }

  // Stopped: the scope's own screen shows what is drawn here. Drawn traces (px vertices, prim strip/lines/points,
  // ch 0/1) -> per channel P columns of (low, high) in divisions above the screen centre, empty columns filled from
  // the nearest drawn one; null = channel not drawn.
  function mirrorCols(traces, W, H, P) {
    const out = [null, null], ppd = H / VDIV, cw = W / P;
    for (const t of traces) {
      const k = t.ch;
      if ((k !== 0 && k !== 1) || !t.count) continue;
      const a = out[k] || (out[k] = new Float32Array(2 * P).fill(NaN)), v = t.v;
      const put = (c, y) => {
        const d = (H / 2 - y) / ppd;
        if (!(a[2 * c] <= d)) a[2 * c] = d;
        if (!(a[2 * c + 1] >= d)) a[2 * c + 1] = d;
      };
      const seg = (x0, y0, x1, y1) => {
        if (x1 < x0) { let q = x0; x0 = x1; x1 = q; q = y0; y0 = y1; y1 = q; }
        const c0 = Math.max(0, Math.floor(x0 / cw)), c1 = Math.min(P - 1, Math.floor(x1 / cw));
        for (let c = c0; c <= c1; c++) {
          if (x1 <= x0) { put(c, y0); put(c, y1); continue; }   // vertical: a min/max pair
          const xa = Math.max(x0, c * cw), xb = Math.min(x1, (c + 1) * cw);
          put(c, y0 + (y1 - y0) * (xa - x0) / (x1 - x0));
          put(c, y0 + (y1 - y0) * (xb - x0) / (x1 - x0));
        }
      };
      if (t.prim === 'strip') for (let i = 0; i + 1 < t.count; i++) seg(v[2 * i], v[2 * i + 1], v[2 * i + 2], v[2 * i + 3]);
      else if (t.prim === 'lines') for (let i = 0; i + 1 < t.count; i += 2) seg(v[2 * i], v[2 * i + 1], v[2 * i + 2], v[2 * i + 3]);
      else for (let i = 0; i < t.count; i++) seg(v[2 * i], v[2 * i + 1], v[2 * i], v[2 * i + 1]);
    }
    for (let k = 0; k < 2; k++) {
      const a = out[k];
      if (!a) continue;
      let last = -1;
      for (let c = 0; c < P; c++) {
        if (a[2 * c] === a[2 * c]) {
          for (let e = last + 1; e < c; e++) { const s = last < 0 || e - last > c - e ? c : last; a[2 * e] = a[2 * s]; a[2 * e + 1] = a[2 * s + 1]; }
          last = c;
        }
      }
      if (last < 0) { out[k] = null; continue; }
      for (let e = last + 1; e < P; e++) { a[2 * e] = a[2 * last]; a[2 * e + 1] = a[2 * last + 1]; }
    }
    return out;
  }

  /** el keeps the tallest height it has reached until the returned function is called: warnings and numbers that
   *  come and go do not move the buttons around it. No layout pass of its own: ResizeObserver reports sizes after one. */
  function holdHeight(el) {
    if (!el || typeof ResizeObserver === 'undefined') return () => {};
    let max = 0;
    new ResizeObserver((es) => {
      const h = es[es.length - 1].borderBoxSize[0].blockSize;
      if (h > max) { max = h; el.style.minHeight = h + 'px'; }
    }).observe(el);
    return () => { max = 0; el.style.minHeight = ''; };
  }

  return {
    runBtnState, mirrorCols, holdHeight,
    HDIV, VDIV, TDIV, VDIV_BASE, VDIV_ALL, ladder125, nearestIdx, stepLadder,
    fmtNum, fmtSI, fmtV, fmtT, fmtF, fmtSR, fmtVdiv, fmtTdiv, fmtPct, fmtDb, signed,
    decodeFrame, encodeFrame, voltLut, yLut, xLut, xMap, visibleRange,
    traceCodes, traceEnv, pointsCodes, xyCodes, traceSpectrum,
    DEFAULT_STATE, clone, deepMerge, getPath, setPath, parseVal, clamp, roundTo,
  };
});
