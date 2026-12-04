/* mathch.js — math channel M = CH1 op CH2 (volts) and its trace vertices.  No DOM: `node web/mathch.test.js`.
 * Used for differential CAN (CH1 on CAN-H, CH2 on CAN-L -> CH1-CH2) in frame and stream mode.  Global: MathCh. */
(function (root) {
  'use strict';
  const OPS = { sub: 'CH1−CH2', add: 'CH1+CH2', mul: 'CH1×CH2' };

  /** out[i] = a[i] op b[i], i < n; op: 'sub' | 'add' | 'mul'.  Returns out. */
  function combine(a, b, n, op, out) {
    if (op === 'add') for (let i = 0; i < n; i++) out[i] = a[i] + b[i];
    else if (op === 'mul') for (let i = 0; i < n; i++) out[i] = a[i] * b[i];
    else for (let i = 0; i < n; i++) out[i] = a[i] - b[i];
    return out;
  }

  /**
   * Trace vertices (device px) of volts v[0..n) at x = x0 + i*dx on a screen W x H px, vdiv V/div, offset V
   * (same y mapping as the real channels: y = H/2 - (v+offset)/vdiv*H/8).
   * dx >= 1: polyline through the visible samples ('strip'); dx < 1: one min..max segment per pixel column ('lines').
   * out: Float32Array, capacity >= max(4*W, 2*(W/dx+4)).  Returns {count (vertices), prim}.
   */
  function traceVolts(v, n, x0, dx, W, H, vdiv, offset, out) {
    if (n <= 0 || !(dx > 0) || !(vdiv > 0)) return { count: 0, prim: 'strip' };
    const sc = H / 8 / vdiv, yc = H / 2;
    let k = 0;
    if (dx >= 1) {
      const i0 = Math.max(0, Math.ceil(-x0 / dx) - 1), i1 = Math.min(n, Math.floor((W - x0) / dx) + 2);
      for (let i = i0; i < i1 && k + 2 <= out.length; i++) { out[k++] = x0 + i * dx; out[k++] = yc - (v[i] + offset) * sc; }
      return { count: k >> 1, prim: 'strip' };
    }
    const i0 = Math.max(0, Math.floor(-x0 / dx) - 1), i1 = Math.min(n, Math.ceil((W - x0) / dx) + 1);
    let col = -2147483648, mn = 0, mx = 0;
    const flush = () => {
      if (col < 0 || col >= W || k + 4 > out.length) return;
      let y0 = mn, y1 = mx;                                   // y0 top (small)
      if (y1 - y0 < 1) { const m = (y0 + y1) / 2; y0 = m - 0.5; y1 = m + 0.5; }
      out[k++] = col + 0.5; out[k++] = y0; out[k++] = col + 0.5; out[k++] = y1;
    };
    for (let i = i0; i < i1; i++) {
      const y = yc - (v[i] + offset) * sc, c = Math.floor(x0 + i * dx);
      if (c !== col) { flush(); col = c; mn = mx = y; } else { if (y < mn) mn = y; if (y > mx) mx = y; }
    }
    flush();
    return { count: k >> 1, prim: 'lines' };
  }

  root.MathCh = { OPS, combine, traceVolts };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.MathCh;
})(typeof window !== 'undefined' ? window : globalThis);
