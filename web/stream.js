/* Stream mode (continuous G samples): history ring, min/max pyramid, column
 * builder, software trigger and smooth-roll head tracker.  No DOM, no deps:
 * `node web/stream.test.js` tests it.  Global: OscStream.
 *
 * Index space: absolute sample index (Number, exact below 2^53) as sent by the
 * server.  The ring slot of index i is (i % cap); cap is a multiple of 4096 so
 * block alignment is the same in ring and absolute space.  Pyramid levels:
 * L1 = 64 samples/block, L2 = 4096 samples/block, Uint8 min and max.
 * L2 (plus a per-block code sum) has its own, much longer ring of `lcap` blocks: raw
 * samples cover `cap`, the min/max/mean history covers lcap*4096 (tail..head raw,
 * ltail..head blocks), so a slow timebase still shows every peak at the full rate.
 */
(function (root) {
  'use strict';
  const B1 = 64, B2 = 4096;
  const COLC = 16384;
  const TRIG_LOOK = 1 << 19;                                 // samples searched back for the swing that arms a trigger (0.4 s)
  const VSR_HOLD = 200;                                     // chunks (~2 s) vsr must stay off before it moves
  const VSR_TOL = 0.005;                                    // trace column cache size (> widest canvas in device px)
  const BIGGAP = 1 << 16;               // gaps above this are filled per block
  const MAGIC = 0x53314f54;            // "TO1S" little endian
  const HDR = 40;

  /** Decode a ws binary message; null if it is not a stream chunk. */
  function decodeChunk(ab) {
    if (!ab || ab.byteLength < HDR) return null;
    const dv = new DataView(ab);
    if (dv.getUint32(0, true) !== MAGIC) return null;
    const lo = dv.getUint32(4, true), hi = dv.getUint32(8, true);
    const n = dv.getUint32(16, true), nch = dv.getUint8(21);
    if (HDR + n * nch > ab.byteLength) return null;
    const c = {
      index: hi * 4294967296 + lo, seg: dv.getUint32(12, true), n, nch,
      flags: dv.getUint8(20), srSrc: dv.getUint8(22),
      sr: dv.getFloat64(24, true), tEnd: dv.getFloat64(32, true), d: [],
    };
    for (let k = 0; k < nch; k++) c.d.push(new Uint8Array(ab, HDR + k * n, n));
    // flag bit3: 4 bytes after the lanes = HW min/max codes of the interval [c1 min, c1 max, c2 min, c2 max]
    if ((c.flags & 8) && ab.byteLength >= HDR + n * nch + 4) c.pk = Array.from(new Uint8Array(ab, HDR + n * nch, 4));
    return c;
  }

  const DEF_CH = { zero: 128, cpd: 25, vdiv: 1, on: true };

  class Store {
    constructor(cap, nch, lcap) {
      cap = cap || (1 << 24);
      if (cap % B2) throw new Error('cap must be a multiple of 4096');
      this.cap = cap; this.nch = nch || 2;
      this.lcap = Math.max(lcap || 0, cap / B2 + 1);
      this.d = []; this.mn1 = []; this.mx1 = []; this.mn2 = []; this.mx2 = []; this.sm1 = []; this.sm2 = [];
      for (let k = 0; k < this.nch; k++) {
        this.d.push(new Uint8Array(cap));
        this.mn1.push(new Uint8Array(cap / B1)); this.mx1.push(new Uint8Array(cap / B1)); this.sm1.push(new Uint16Array(cap / B1));
        this.mn2.push(new Uint8Array(this.lcap)); this.mx2.push(new Uint8Array(this.lcap));
        this.sm2.push(new Uint32Array(this.lcap));
      }
      this.seg = -1; this.reset(-1, 0);
      this.sr = 0; this.vsr = 0; this.srSrc = 0; this.nominal = 0; this.tdiv = 0; this.trigPos = 0.5;
      this.resets = 0;
      this.pkSeen = false; this.pkThr = 2;     // HW min/max seen / margin (codes) that counts as a glitch
    }
    reset(seg, start) {
      this.seg = seg; this.head = this.tail = this.ltail = this.start = start; this.fresh = true; this.vsrOff = 0;
      this.gaps = []; this.spikes = []; this.cals = []; this.last = [128, 128]; this.resets = (this.resets || 0) + 1;
    }
    get count() { return this.head - this.tail; }
    /** samples the block history can hold (longest viewable window) */
    get lspan() { return (this.lcap - 1) * B2; }

    /** text message {type:'stream', ...} */
    setMeta(m) {
      if (m.seg !== this.seg) this.reset(m.seg, m.from_index || 0);
      const cal = { idx: m.from_index || 0, ch: [], tdiv: m.tdiv, ylut: [null, null], ykey: ['', ''], vlut: [null, null] };
      for (let k = 0; k < this.nch; k++) cal.ch.push(Object.assign({}, DEF_CH, (m.ch || [])[k] || {}));
      const cs = this.cals;
      while (cs.length && cs[cs.length - 1].idx >= cal.idx) cs.pop();
      const pv = cs[cs.length - 1];
      // vbase[k]: code->volts of channel k has been this one since that sample (a trigger or timebase change keeps it)
      cal.vbase = cal.ch.map((c, k) => (pv && pv.ch[k].zero === c.zero && pv.ch[k].cpd === c.cpd && pv.ch[k].vdiv === c.vdiv ? pv.vbase[k] : cal.idx));
      cs.push(cal);
      this.nominal = m.sr_nominal || this.nominal; this.tdiv = m.tdiv || this.tdiv;
      if (m.trig_pos != null) this.trigPos = m.trig_pos;
      this.stdiv = m.stream_tdiv;
    }
    calAt(idx) {
      const cs = this.cals;
      if (!cs.length) return this._def || (this._def = { idx: 0, ch: [Object.assign({}, DEF_CH), Object.assign({}, DEF_CH)], ylut: [null, null], ykey: ['', ''], vlut: [null, null], vbase: [0, 0] });
      let lo = 0, hi = cs.length - 1;
      while (lo < hi) { const m = (lo + hi + 1) >> 1; if (cs[m].idx <= idx) lo = m; else hi = m - 1; }
      return cs[lo];
    }
    /** first sample after cal's run */
    _calEnd(cal) {
      const c = this.cals[this.cals.indexOf(cal) + 1];
      return c ? c.idx : Infinity;
    }
    /** code -> volts LUT for a calibration (cached) */
    voltLut(cal, k) {
      let l = cal.vlut[k];
      if (!l) {
        l = cal.vlut[k] = new Float32Array(256);
        const c = cal.ch[k], f = c.vdiv / (c.cpd || 1);
        for (let s = 0; s < 256; s++) l[s] = (s - c.zero) * f;
      }
      return l;
    }
    /** code -> y px LUT for display scale (cached by key) */
    yLut(cal, k, uiVdiv, uiOffset, H) {
      const key = uiVdiv + '|' + uiOffset + '|' + H;
      let l = cal.ylut[k];
      if (!l) l = cal.ylut[k] = new Float32Array(256);
      if (cal.ykey[k] !== key) {
        cal.ykey[k] = key;
        const c = cal.ch[k], ppd = H / 8, f = (c.vdiv / (c.cpd || 1)) / uiVdiv * ppd, y0 = H / 2 - (uiOffset / uiVdiv) * ppd;
        for (let s = 0; s < 256; s++) l[s] = y0 - (s - c.zero) * f;
      }
      return l;
    }

    /** push a decoded chunk {seg,index,n,flags,sr,srSrc,d:[Uint8Array..]} */
    push(c) {
      if (c.seg !== this.seg) this.reset(c.seg, c.index);
      if (c.sr > 0) {
        this.sr = c.sr; this.srSrc = c.srSrc;
        // sr is re-estimated on every chunk; the view takes its width from vsr, which moves only on a real change:
        // a width that wobbles shifts the column grid, flushes the column cache and resets the trigger search each frame;
        // a short estimator swing (after a scheduling stall) must not rescale the trace either, it stays until it lasts VSR_HOLD chunks
        if (Math.abs(c.sr - this.vsr) <= VSR_TOL * this.vsr) this.vsrOff = 0;
        else if (this.fresh || !this.vsr || ++this.vsrOff >= VSR_HOLD) { this.vsr = c.sr; this.vsrOff = 0; }
      }
      let off = 0, n = c.n;
      if (this.fresh) { this.head = this.tail = this.ltail = this.start = c.index; }
      if (c.index < this.head) {                       // overlap: keep only the new part
        off = this.head - c.index;
        if (off >= n) return;
        n -= off;
      } else if (c.index > this.head) {
        const g = c.index - this.head;
        if (g > this.cap / 2) this.reset(c.seg, c.index);
        else this._fill(g);
      }
      // a channel missing from the chunk (server sends nch=1 while CH2 is off): fill with its zero code, not 0 (= -full scale)
      for (let k = 0; k < this.nch; k++) this._write(k, this.head, c.d[k] ? c.d[k].subarray(off, off + n) : null, n, c.d[k] ? undefined : Math.round(this.calAt(this.head).ch[k].zero));
      this.fresh = false;
      if (c.pk) this._peak(c, off, n);
      this.head += n;
      this._trim();
      return true;
    }
    /** compare the HW min/max of a chunk with its samples: a spike outside them happened between the points */
    _peak(c, off, n) {
      this.pkSeen = true;
      const cal = this.calAt(c.index);
      for (let k = 0; k < this.nch && k < 2; k++) {
        const d = c.d[k], lo = c.pk[2 * k], hi = c.pk[2 * k + 1];
        if (!d || !d.length || lo > hi || (cal.ch[k] && cal.ch[k].on === false)) continue;
        let mn = 255, mx = 0;
        for (let i = 0; i < d.length; i++) { const v = d[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
        const up = hi - mx, dn = mn - lo;
        if (up > this.pkThr || dn > this.pkThr) this.spikes.push({ a: this.head, b: this.head + n, k, hi, lo, up: Math.max(0, up), dn: Math.max(0, dn) });
      }
      if (this.spikes.length > 4096) this.spikes.splice(0, this.spikes.length - 4096);
    }
    _fill(g) {                                         // hold-last across a gap, remembered for drawing
      const a = this.head;
      if (!this.fresh) {
        if (g <= BIGGAP) {
          for (let k = 0; k < this.nch; k++) this._write(k, a, null, g, this.last[k]);
        } else {
          // Big gap: O(blocks), not O(samples).  Partial edge blocks are written per sample, whole L2 blocks are
          // filled constant; the raw ring is not touched in between, so raw history ends at the gap (tail moves past
          // it) while the min/max/mean blocks stay exact.
          const end = a + g, b0 = Math.ceil(a / B2), b1 = Math.floor(end / B2);
          for (let k = 0; k < this.nch; k++) {
            this._write(k, a, null, b0 * B2 - a, this.last[k]);
            this._fillBlocks(k, Math.max(b0, b1 - this.lcap), b1, this.last[k]);
            this._write(k, b1 * B2, null, end - b1 * B2, this.last[k]);
          }
          if (this.tail < b1 * B2) this.tail = b1 * B2;
        }
        this.gaps.push({ a, b: a + g });
        this.head += g;
        this._trim();
      }
    }
    /** constant-fill whole L2 blocks [j0,j1) of channel k in the block ring */
    _fillBlocks(k, j0, j1, v) {
      const lcap = this.lcap;
      let q = j0 % lcap, left = j1 - j0;
      while (left > 0) {
        const m = Math.min(left, lcap - q);
        this.mn2[k].fill(v, q, q + m); this.mx2[k].fill(v, q, q + m); this.sm2[k].fill(v * B2, q, q + m);
        q = (q + m) % lcap; left -= m;
      }
    }
    _trim() {
      if (this.head - this.tail > this.cap) this.tail = this.head - this.cap;
      const lt = (Math.floor((this.head - 1) / B2) - this.lcap + 1) * B2;   // oldest whole block still in the ring
      if (lt > this.ltail) this.ltail = lt;
      const gs = this.gaps;
      while (gs.length && gs[0].b <= this.ltail) gs.shift();
      const sp = this.spikes;
      while (sp.length && sp[0].b <= this.ltail) sp.shift();
      const cs = this.cals;
      while (cs.length > 1 && cs[1].idx <= this.ltail) cs.shift();
    }
    /** write n samples at absolute index a (src null -> constant fill) updating the pyramid */
    _write(k, a, src, n, fillv) {
      // block version: one pass per run inside a 64-sample L1 block (cap % 64 == 0, so a run never crosses the ring end);
      // block min/max/sum are folded into L1/L2 once per run. Result is byte-identical to the per-sample loop.
      const cap = this.cap, lcap = this.lcap, d = this.d[k], mn1 = this.mn1[k], mx1 = this.mx1[k];
      const mn2 = this.mn2[k], mx2 = this.mx2[k], sm1 = this.sm1[k], sm2 = this.sm2[k];
      let pos = a % cap, b2 = Math.floor(a / B2) % lcap, j = 0, first = this.fresh;
      while (j < n) {
        const run = Math.min(n - j, B1 - (pos & 63));
        const b1 = pos >> 6;
        let mn, mx, sm, v;
        if (src) {
          v = src[j]; mn = mx = sm = v; d[pos] = v;
          for (let i = 1; i < run; i++) { v = src[j + i]; d[pos + i] = v; if (v < mn) mn = v; else if (v > mx) mx = v; sm += v; }
        } else { v = fillv; mn = mx = v; sm = v * run; d.fill(v, pos, pos + run); }
        if ((pos & 63) === 0 || first) { mn1[b1] = mn; mx1[b1] = mx; sm1[b1] = sm; }
        else { if (mn < mn1[b1]) mn1[b1] = mn; if (mx > mx1[b1]) mx1[b1] = mx; sm1[b1] += sm; }
        if ((pos & 4095) === 0 || first) { mn2[b2] = mn; mx2[b2] = mx; sm2[b2] = sm; }
        else { if (mn < mn2[b2]) mn2[b2] = mn; if (mx > mx2[b2]) mx2[b2] = mx; sm2[b2] += sm; }
        first = false;
        pos += run; j += run;
        if (pos === cap) pos = 0;
        if ((pos & 4095) === 0 && ++b2 === lcap) b2 = 0;
      }
      if (n) this.last[k] = src ? src[n - 1] : fillv;
    }
    at(k, i) { return this.d[k][i % this.cap]; }
    /** hi-res: mean code of the h samples around i (window [i-a, i+b], clipped to the stored range); h <= 1 -> the sample */
    mean(k, i, h) {
      const d = this.d[k], cap = this.cap;
      if (!(h > 1)) return d[i % cap];
      const a = Math.floor((h - 1) / 2), lo = Math.max(this.tail, i - a), hi = Math.min(this.head - 1, i + h - 1 - a);
      let sum = 0;
      for (let j = lo; j <= hi; j++) sum += d[j % cap];
      return sum / (hi - lo + 1);
    }

    /** min/max codes over [a,b) (clamped to the stored range); result in this.rmn/this.rmx, mean code in this.rmean;
     *  false if empty. O(1)+O(blocks) */
    range(k, a, b) {
      if (a < this.ltail) a = this.ltail;
      if (b > this.head) b = this.head;
      if (b <= a) return false;
      const cap = this.cap, lcap = this.lcap, d = this.d[k];
      let mn = 255, mx = 0, sum = 0, cnt = 0;
      const mn1 = this.mn1[k], mx1 = this.mx1[k], mn2 = this.mn2[k], mx2 = this.mx2[k], sm1 = this.sm1[k], sm2 = this.sm2[k];
      while (a < this.tail && a < b) {                 // older than the raw ring: whole blocks only
        const j = Math.floor(a / B2); const q = j % lcap;
        if (mn2[q] < mn) mn = mn2[q]; if (mx2[q] > mx) mx = mx2[q];
        sum += sm2[q]; cnt += B2;
        a = (j + 1) * B2;
      }
      if (a > b) a = b;
      let pa = a % cap, left = b - a, j2 = Math.floor(a / B2) % lcap;
      while (left > 0) {
        if ((pa & 4095) === 0 && left >= B2) {
          if (mn2[j2] < mn) mn = mn2[j2]; if (mx2[j2] > mx) mx = mx2[j2];
          sum += sm2[j2]; cnt += B2; pa += B2; left -= B2;
        } else if ((pa & 63) === 0 && left >= B1) {
          const j = pa >> 6; if (mn1[j] < mn) mn = mn1[j]; if (mx1[j] > mx) mx = mx1[j];
          sum += sm1[j]; cnt += B1; pa += B1; left -= B1;
        } else {
          const v = d[pa]; if (v < mn) mn = v; if (v > mx) mx = v;
          sum += v; cnt++; pa++; left--;
        }
        if (pa >= cap) pa -= cap;
        if ((pa & 4095) === 0 && ++j2 === lcap) j2 = 0;
      }
      this.rmn = mn; this.rmx = mx; this.rmean = sum / cnt;
      return true;
    }

    /**
     * Build trace vertices (device px) for channel k over index window [left, left+span).
     * W px wide.  spp = span/W samples per pixel.
     *  spp > 1  : one min/max vertical segment per pixel column ('lines' pairs); with hires > 1 the column mean
     *             instead ('strip'): a slow signal under fast noise (TPS next to the ignition) draws as a thin line
     *  spp <= 1 : polyline through samples ('strip'); px/sample = 1/spp
     * ui = {vdiv, offset, H, hires}: hires = boxcar length applied when drawing samples (spp <= 1).  out: Float32Array(>= 4*(W+8)).  Returns {count, prim}.
     */
    trace(k, left, span, W, ui, out) {
      const spp = span / W, tail = this.tail, head = this.head, ltail = this.ltail;
      if (spp > 1) left = Math.round(left / spp) * spp;       // anchor columns to the sample grid: no shimmer while scrolling
      const multi = this.cals.length > 1;
      let cal = this.calAt(multi ? Math.max(left, spp > 1 ? ltail : tail) : 0), yl = this.yLut(cal, k, ui.vdiv, ui.offset, ui.H);
      if (head <= tail) return { count: 0, prim: 'strip' };
      if (spp <= 1) {
        const i0 = Math.max(tail, Math.floor(left) - 1), i1 = Math.min(head - 1, Math.ceil(left + span) + 1);
        let j = 0;
        for (let i = i0; i <= i1; i++) {
          if (multi) { const cc = this.calAt(i); if (cc !== cal) { cal = cc; yl = this.yLut(cal, k, ui.vdiv, ui.offset, ui.H); } }
          out[j++] = (i - left) / spp;
          out[j++] = this.y(yl, k, i, ui.hires);
        }
        return { count: j >> 1, prim: 'strip' };
      }
      let j = 0;
      const n0 = Math.round(left / spp), hr = ui.hires > 1, tc = this._colCache(k, spp, hr);
      if (hr) {
        for (let x = 0; x < W; x++) {
          const a = Math.floor((n0 + x) * spp), bb = Math.floor((n0 + x + 1) * spp);
          if (bb <= a || bb < ltail || a >= head || !this._col(tc, n0 + x, a, bb, k)) continue;
          if (multi) { const cc = this.calAt(a); if (cc !== cal) { cal = cc; yl = this.yLut(cal, k, ui.vdiv, ui.offset, ui.H); } }
          out[j++] = x + 0.5; out[j++] = yl[0] + this.rmean * (yl[1] - yl[0]);
        }
        return { count: j >> 1, prim: 'strip' };
      }
      for (let x = 0; x < W; x++) {
        const a = Math.floor((n0 + x) * spp), bb = Math.floor((n0 + x + 1) * spp);
        if (bb < ltail || a >= head) continue;
        if (!this._col(tc, n0 + x, a, Math.max(bb, a + 1) + 1, k)) continue;   // +1: bridge to the next column
        if (multi) { const cc = this.calAt(a); if (cc !== cal) { cal = cc; yl = this.yLut(cal, k, ui.vdiv, ui.offset, ui.H); } }
        let y0 = yl[this.rmx], y1 = yl[this.rmn];                    // y0 top (small), y1 bottom
        if (y0 > y1) { const t = y0; y0 = y1; y1 = t; }
        if (y1 - y0 < 1) { const m = (y0 + y1) / 2; y0 = m - 0.5; y1 = m + 0.5; }
        out[j++] = x + 0.5; out[j++] = y0; out[j++] = x + 0.5; out[j++] = y1;
      }
      return { count: j >> 1, prim: 'lines' };
    }
    /** per-channel cache of finished pixel columns, keyed by the absolute column number (columns sit on the
     *  sample grid, so a scrolling view only computes the new ones; an old column also keeps its exact
     *  min/max after its raw samples leave the ring, instead of widening to block bounds and jumping) */
    _colCache(k, spp, hr) {
      const key = spp + '|' + hr + '|' + this.resets + '|' + this.cap;
      const cc = this._tc || (this._tc = []);
      let t = cc[k];
      if (!t || t.key !== key) {
        t = cc[k] = t && t.tag.length ? t : { tag: new Float64Array(COLC), mn: new Uint8Array(COLC), mx: new Uint8Array(COLC), me: new Float64Array(COLC) };
        t.key = key; t.tag.fill(-1);
      }
      return t;
    }
    /** range() of column c = [a,b) through the cache: only complete columns (b <= head, a >= ltail) are kept */
    _col(t, c, a, b, k) {
      const q = ((c % COLC) + COLC) % COLC;
      if (t.tag[q] === c && a >= this.ltail) { this.rmn = t.mn[q]; this.rmx = t.mx[q]; this.rmean = t.me[q]; return true; }
      if (!this.range(k, a, b)) return false;
      if (b <= this.head && a >= this.ltail) { t.tag[q] = c; t.mn[q] = this.rmn; t.mx[q] = this.rmx; t.me[q] = this.rmean; }
      return true;
    }
    /** y px of sample i; with hires the mean code is mapped through the (linear) LUT, so the fraction is kept */
    y(yl, k, i, hires) {
      if (!(hires > 1)) return yl[this.d[k][i % this.cap]];
      return yl[0] + this.mean(k, i, hires) * (yl[1] - yl[0]);
    }
    /** points for the same window when px/sample >= 3 (dots on samples); returns count */
    points(k, left, span, W, ui, out) {
      const spp = span / W, tail = this.tail, head = this.head;
      const i0 = Math.max(tail, Math.ceil(left)), i1 = Math.min(head - 1, Math.floor(left + span));
      let j = 0;
      const multi = this.cals.length > 1;
      let cal = this.calAt(multi ? i0 : 0), yl = this.yLut(cal, k, ui.vdiv, ui.offset, ui.H);
      for (let i = i0; i <= i1; i++) {
        if (multi) { const cc = this.calAt(i); if (cc !== cal) { cal = cc; yl = this.yLut(cal, k, ui.vdiv, ui.offset, ui.H); } }
        out[j++] = (i - left) / spp; out[j++] = this.y(yl, k, i, ui.hires);
      }
      return j >> 1;
    }

    /** volts of [a,b) (newest `max` samples at most) into out (Float32Array); returns n */
    window(k, a, b, out) {
      if (a < this.tail) a = this.tail;
      if (b > this.head) b = this.head;
      if (b - a > out.length) a = b - out.length;
      const n = b - a;
      if (n <= 0) return 0;
      const d = this.d[k], cap = this.cap;
      let pos = a % cap, i = 0;
      for (let s = a; s < b;) {                 // a V/div change inside the window: every sample by its own scale
        const cal = this.calAt(s), lut = this.voltLut(cal, k), e = Math.min(b, this._calEnd(cal));
        for (; s < e; s++) { out[i++] = lut[d[pos]]; if (++pos === cap) pos = 0; }
      }
      return n;
    }
    /** volts over the whole [a,b) in at most out.length points: each point is the mean of `step`
     *  samples (box filter, so a decimated window does not alias).  Returns {n, step, a}. */
    windowDecim(k, a, b, out) {
      if (b > this.head) b = this.head;
      if (a < this.tail && b - Math.max(a, this.ltail) > out.length * B2) return this._decimBlocks(k, a, b, out, B2, this.sm2[k], this.lcap, this.ltail);
      if (a < this.tail) a = this.tail;
      const len = b - a;
      if (len <= 0) return { n: 0, step: 1, a };
      if (len > out.length * B1) return this._decimBlocks(k, a, b, out, B1, this.sm1[k], this.cap / B1, this.tail);   // long window: 64-sums, not every sample
      const step = Math.max(1, Math.ceil(len / out.length)), n = Math.floor(len / step);
      a = b - n * step;                         // keep the newest sample, drop the oldest remainder
      const d = this.d[k], cap = this.cap;
      let cal = this.calAt(a), end = this._calEnd(cal), lut = this.voltLut(cal, k), v0 = lut[0], dv = lut[1] - lut[0];
      let pos = a % cap;
      for (let i = 0; i < n; i++) {
        if (a + i * step >= end) { cal = this.calAt(a + i * step); end = this._calEnd(cal); lut = this.voltLut(cal, k); v0 = lut[0]; dv = lut[1] - lut[0]; }
        let sum = 0;
        for (let j = 0; j < step; j++) { sum += d[pos]; if (++pos === cap) pos = 0; }
        out[i] = v0 + sum / step * dv;
      }
      return { n, step, a };
    }
    /** what windowDecim would average, copied out to do it off the main thread: {u, step, n, a, v0, dv} (autoworker.js boxMeans);
     *  null when windowDecim would take the block sums, those are cheap as they are */
    windowRaw(k, a, b, maxOut) {
      if (b > this.head) b = this.head;
      if (a < this.tail && b - Math.max(a, this.ltail) > maxOut * B2) return null;
      if (a < this.tail) a = this.tail;
      const vb = this.calAt(b - 1).vbase[k];    // one {v0, dv} for the lot: only the samples of the newest scale
      if (a < vb) a = vb;
      const len = b - a;
      if (len <= 0 || len > maxOut * B1) return null;
      const step = Math.max(1, Math.ceil(len / maxOut)), n = Math.floor(len / step), m = n * step, cap = this.cap, d = this.d[k];
      a = b - m;
      const u = new Uint8Array(m), pos = a % cap, first = Math.min(m, cap - pos);
      u.set(d.subarray(pos, pos + first));
      if (first < m) u.set(d.subarray(0, m - first), first);
      const lut = this.voltLut(this.calAt(b - 1), k);
      return { u, step, n, a, v0: lut[0], dv: lut[1] - lut[0] };
    }
    /** windowDecim from the block sums sm (B samples per block, ring of len blocks, valid from lo):
     *  whole blocks only, the newest partial block is left out */
    _decimBlocks(k, a, b, out, B, sm, lcap, lo) {
      if (a < lo) a = lo;
      const jb = Math.floor(b / B), ja = Math.ceil(a / B), nb = jb - ja;
      if (nb <= 0) return { n: 0, step: 1, a };
      const per = Math.ceil(nb / out.length), n = Math.floor(nb / per), step = per * B;
      const a0 = (jb - n * per) * B;
      let cal = this.calAt(a0), end = this._calEnd(cal), lut = this.voltLut(cal, k), v0 = lut[0], dv = lut[1] - lut[0];
      let q = (jb - n * per) % lcap;
      for (let i = 0; i < n; i++) {
        if (a0 + i * step >= end) { cal = this.calAt(a0 + i * step); end = this._calEnd(cal); lut = this.voltLut(cal, k); v0 = lut[0]; dv = lut[1] - lut[0]; }
        let sum = 0;
        for (let j = 0; j < per; j++) { sum += sm[q]; if (++q === lcap) q = 0; }
        out[i] = v0 + sum / step * dv;
      }
      return { n, step, a: a0 };
    }
    /** exact min/max volts over [a,b) from the pyramid; null if empty */
    rangeVolts(k, a, b) {
      let hi = b > this.head ? this.head : b, cal = this.calAt(hi - 1), r = null;
      for (;;) {                                // the pyramid holds codes: each scale inside [a,b) on its own
        const lo = Math.max(a, cal.vbase[k]);
        if (this.range(k, lo, hi)) {
          const lut = this.voltLut(cal, k), mn = lut[this.rmn], mx = lut[this.rmx];
          r = r ? { mn: Math.min(r.mn, mn), mx: Math.max(r.mx, mx) } : { mn, mx };
        }
        const c = lo > a ? this.calAt(lo - 1) : cal;
        if (c === cal) return r;
        cal = c; hi = lo;
      }
    }
    /** clip state over [a,b): 1 high, -1 low, 0 ok (sampled at most ~16k points) */
    clip(k, a, b) {
      if (a < this.tail) a = this.tail;
      if (b > this.head) b = this.head;
      const n = b - a;
      if (n <= 0) return 0;
      const step = Math.max(1, Math.floor(n / 16384)), d = this.d[k], cap = this.cap;
      let hi = 0, lo = 0, m = 0, pos = a % cap;
      for (let i = a; i < b; i += step) { const s = d[pos]; pos += step; if (pos >= cap) pos -= cap; m++; if (s >= 254) hi++; else if (s <= 1) lo++; }
      const lim = m / 50;
      return hi > lim ? 1 : lo > lim ? -1 : 0;
    }
    spikesIn(a, b) {   // glitches between samples (HW min/max option), kept back to ltail
      const o = [];
      for (const g of this.spikes) if (g.b > a && g.a < b) o.push(g);
      return o;
    }
    gapsIn(a, b) {     // gaps are kept back to ltail
      const o = [];
      for (const g of this.gaps) if (g.b > a && g.a < b) o.push(g);
      return o;
    }

    /**
     * Newest trigger crossing in (from, to): the first sample with d[i-1] < T <= d[i] (rise) or d[i-1] > T >= d[i] (fall)
     * after the signal was `hyst` codes on the other side of T, however long ago (a slow edge moves under a code per sample,
     * and noise on it crosses T several times).  Whole 64-blocks with nothing to see are skipped.  Returns index or -1.
     */
    findTrigger(k, from, to, T, rise, hyst) {
      from = Math.max(from + 1, this.tail + 1);
      if (to > this.head) to = this.head;
      const d = this.d[k], cap = this.cap, mn1 = this.mn1[k], mx1 = this.mx1[k], arm = rise ? T - (hyst == null ? 2 : hyst) : T + (hyst == null ? 2 : hyst);
      const stop = Math.max(this.tail + 1, from - TRIG_LOOK);
      let i = to - 1, cand = -1;                // the oldest crossing since the signal was last beyond arm: noise around the level only rewrites it
      while (i >= stop) {
        if (i < from && cand < 0) return -1;
        const p = i % cap;
        if ((p & 63) === 63 && i - 63 >= stop) {
          const b = p >> 6;
          if (rise ? mn1[b] > T : mx1[b] < T) { i -= 63; continue; }                   // all on the far side: neither a crossing nor the arm
          if (rise ? mx1[b] < T && (cand < 0 || mn1[b] >= arm) : mn1[b] > T && (cand < 0 || mx1[b] <= arm)) { i -= 63; continue; }
        }
        const cur = d[p], prv = d[(i - 1 + cap) % cap];
        if (rise ? prv < T && cur >= T : prv > T && cur <= T) cand = i;
        else if (cand >= 0 && (rise ? cur < arm : cur > arm)) return cand >= from ? cand : -1;
        i--;
      }
      return cand >= from && stop === this.tail + 1 ? cand : -1;   // the store starts mid-swing: nothing older to arm on
    }
    /** trigger hysteresis in codes for level T over [a,b): a tenth of the swing, always leaving room to arm on the signal's own side */
    trigHyst(k, a, b, T, rise) {
      if (!this.range(k, a, b)) return 2;
      const room = rise ? T - this.rmn : this.rmx - T;
      return Math.max(1, Math.min(Math.max(2, (this.rmx - this.rmn) / 10), room * 0.8));
    }
    /** sub-sample position of the crossing found by findTrigger: i-1 + (T-d[i-1])/(d[i]-d[i-1]) */
    crossFrac(k, i, T) {
      const d = this.d[k], cap = this.cap;
      const a = d[(i - 1 + cap) % cap], b = d[i % cap];
      return b === a ? i : i - 1 + (T - a) / (b - a);
    }
    /**
     * Sinc-interpolated polyline for few samples per screen (px/sample >= 2): the same vertices as trace()
     * spp <= 1 but upsampled `factor` times with sincFn(volts, factor) (DSP.sinc), so the trace between samples
     * is band-limited instead of straight lines.  Falls back to trace() when the vertex budget is too small.
     */
    traceSinc(k, left, span, W, ui, out, sincFn, factor) {
      const spp = span / W, tail = this.tail, head = this.head;
      const i0 = Math.max(tail, Math.floor(left) - 1), i1 = Math.min(head - 1, Math.ceil(left + span) + 1);
      const n = i1 - i0 + 1;
      if (spp > 0.5 || n < 4 || factor < 2 || ((n - 1) * factor + 1) * 2 > out.length || this.cals.length > 1 && this.calAt(i0) !== this.calAt(i1)) return this.trace(k, left, span, W, ui, out);
      const v = new Float32Array(n);
      this.window(k, i0, i1 + 1, v);
      const u = sincFn(v, factor), H = ui.H, sc = H / 8 / ui.vdiv;
      let j = 0;
      for (let m = 0; m < u.length; m++) {
        out[j++] = (i0 + m / factor - left) / spp;
        out[j++] = H / 2 - (u[m] + ui.offset) * sc;
      }
      return { count: j >> 1, prim: 'strip' };
    }
  }

  /**
   * Smooth head for ROLL display.  Chunks arrive in bursts; the displayed right edge moves
   * continuously at the sample rate and eases toward (newest - delay).
   */
  class RollHead {
    constructor() { this.pos = 0; this.t = 0; this.arr = 0; this.dt = 0.03; this.lastArr = 0; }
    noteChunk(nowMs) {
      if (this.lastArr) { const d = (nowMs - this.lastArr) / 1000; if (d > 0 && d < 1) this.dt = this.dt * 0.9 + d * 0.1; }
      this.lastArr = nowMs;
    }
    /** returns the right-edge index for time nowMs */
    step(nowMs, head, sr) {
      const delay = Math.max(0.03, 2.2 * this.dt) * sr;
      const target = head - delay;
      if (!this.t || !(sr > 0) || Math.abs(target - this.pos) > Math.max(0.5 * sr, 64)) { this.pos = target; this.t = nowMs; return this.pos; }
      const dts = Math.min(0.25, (nowMs - this.t) / 1000);
      this.t = nowMs;
      // a late chunk moves target down: hold still rather than step back, the pan reads as a jerk
      const next = this.pos + dts * sr + (target - this.pos - dts * sr) * (1 - Math.exp(-dts / 0.12));
      if (next > this.pos) this.pos = next;
      if (this.pos > head) this.pos = head;
      return this.pos;
    }
    snap() { this.t = 0; }
  }

  root.OscStream = { Store, RollHead, decodeChunk, HDR, B1, B2 };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.OscStream;
})(typeof window !== 'undefined' ? window : globalThis);
