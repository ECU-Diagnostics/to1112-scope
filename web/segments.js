/* segments.js — segmented memory ("fast frames"): many short triggered windows kept as a browsable history.
 * Two sources: stream mode (windows cut out of the OscStream.Store around trigger events) and frame
 * mode (every frame the server sends while collecting is a segment).  Pure part (SegStore, edgeEvents,
 * harvestStream, segFromFrame, statsOf, toCsv, drawOverlay) has no DOM: `node web/segments.test.js`.
 * Seg.Panel is the "Сегменты" group of index.html; app.js only feeds it (init / tick / onFrame).  Global: Seg. */
(function (root) {
  'use strict';
  const C = typeof module === 'object' && module.exports ? null : root.OscCore;
  const fmtT = (x) => (C ? C.fmtT(x) : x.toExponential(3) + ' с');
  const fmtV = (x) => (C ? C.fmtV(x) : x.toFixed(3) + ' В');

  /** seg: {t (s: trigger time), sr, pre (samples before the trigger), ch: [Float32Array volts, ...], src} */
  class SegStore {
    /** at most maxN segments and maxSamples floats in total (oldest dropped first) */
    constructor(maxN, maxSamples) { this.maxN = maxN || 1000; this.maxSamples = maxSamples || (16 << 20); this.segs = []; this.samples = 0; this.total = 0; }
    static size(s) { let n = 0; for (const c of s.ch) n += c.length; return n; }
    /** returns how many oldest segments fell out (selection indices shift by that) */
    add(s) {
      this.segs.push(s); this.samples += SegStore.size(s); this.total++;
      let drop = 0;
      while (this.segs.length - drop > 1 && (this.segs.length - drop > this.maxN || this.samples > this.maxSamples)) this.samples -= SegStore.size(this.segs[drop++]);
      if (drop) this.segs.splice(0, drop);
      return drop;
    }
    clear() { this.segs.length = 0; this.samples = 0; this.total = 0; }
    setMax(n) {
      this.maxN = Math.max(1, n | 0);
      const d = this.segs.length - this.maxN;
      if (d > 0) { for (let i = 0; i < d; i++) this.samples -= SegStore.size(this.segs[i]); this.segs.splice(0, d); }
    }
    get length() { return this.segs.length; }
    /** time since the previous segment (s); NaN for the first one */
    dt(i) { return i > 0 && i < this.segs.length ? this.segs[i].t - this.segs[i - 1].t : NaN; }
  }

  /** Edge crossings of codes in [from, to), ascending, with at least `gap` samples between them, at most `max`
   *  newest ones (store.findTrigger scans backwards: collect, then reverse).  Returns sub-sample positions. */
  function edgeEvents(store, k, from, to, T, rise, gap, max) {
    const raw = [];
    max = max || 4096;
    let hi = to;
    while (raw.length < max) {
      const t = store.findTrigger(k, from, hi, T, rise, 2);
      if (t < 0) break;
      raw.push(t); hi = t;
    }
    raw.reverse();
    const out = []; let last = -Infinity;
    for (const t of raw) {
      if (t - last < Math.max(1, gap || 0)) continue;
      last = t; out.push(store.crossFrac(k, t, T));
    }
    return out;
  }

  /** Cut windows around the events getEvents(from, to) (absolute fractional sample positions, ascending) out of
   *  the Store.  pre/post in samples; events whose window is not complete yet wait for the next call (st.next).
   *  st = {next, resets}.  Returns the new segments. */
  function harvestStream(store, st, getEvents, pre, post, nch) {
    const out = [];
    if (!store) return out;
    if (st.resets !== store.resets) { st.resets = store.resets; st.next = store.head; return out; }
    if (store.head <= store.tail) return out;
    const sr = store.sr || store.nominal;
    if (!(sr > 0)) return out;
    const from = Math.max(st.next, store.tail), to = store.head - post, len = pre + post;
    if (to <= from || len > (1 << 22)) return out;
    st.next = to;
    for (const pos of getEvents(from, to)) {
      if (!(pos >= from && pos < to)) continue;
      const a = Math.round(pos) - pre;
      if (a < store.tail) continue;
      const ch = [];
      for (let k = 0; k < nch; k++) {
        const v = new Float32Array(len);
        if (store.window(k, a, a + len, v) !== len) { ch.length = 0; break; }
        ch.push(v);
      }
      if (ch.length) out.push({ t: pos / sr, sr, pre, ch, src: 'stream' });
    }
    return out;
  }

  /** core.decodeFrame result -> segment in volts; null for roll frames */
  function segFromFrame(f, nch) {
    if (!f || f.hdr.roll) return null;
    const n = f.npts, ch = [];
    for (let k = 0; k < Math.min(nch || 2, f.nch); k++) {
      const hc = f.hdr.ch[k], v = new Float32Array(n), q = hc.vdiv / (hc.cpd || 1), s = f.fp ? 256 : 1, o = k * n;
      for (let i = 0; i < n; i++) v[i] = (f.data[o + i] / s - hc.zero) * q;
      ch.push(v);
    }
    // hdr.t = server clock at send, minus the age = acquisition time; browser arrival time as a last resort
    const t = typeof f.hdr.t === 'number' ? f.hdr.t - (f.hdr.age_ms || 0) / 1000 : (f.t || 0) / 1000;
    return { t, sr: f.hdr.sr, pre: Math.round((f.hdr.trig_pos == null ? 0.5 : f.hdr.trig_pos) * n), ch, src: 'frame' };
  }

  /** per-channel numbers of one segment (volts) */
  function statsOf(s, k) {
    const v = s.ch[k];
    if (!v || !v.length) return null;
    let mn = Infinity, mx = -Infinity, sum = 0, sq = 0;
    for (let i = 0; i < v.length; i++) { const x = v[i]; if (x < mn) mn = x; if (x > mx) mx = x; sum += x; sq += x * x; }
    const mean = sum / v.length;
    return { min: mn, max: mx, vpp: mx - mn, mean, rms: Math.sqrt(sq / v.length), n: v.length };
  }

  /** CSV of the segments idx (indices into store.segs): one block per segment, time relative to its trigger */
  function toCsv(store, idx) {
    const rows = ['# segments: ' + idx.length];
    for (const i of idx) {
      const s = store.segs[i];
      if (!s) continue;
      rows.push('# segment ' + i + ' t=' + s.t.toFixed(9) + ' dt=' + (i > 0 ? (s.t - store.segs[i - 1].t).toPrecision(9) : '') + ' sr=' + s.sr + ' src=' + s.src);
      rows.push('segment,t_rel_s,' + s.ch.map((_, k) => 'ch' + (k + 1) + '_V').join(','));
      const n = s.ch[0].length;
      for (let j = 0; j < n; j++) {
        let r = i + ',' + ((j - s.pre) / s.sr).toExponential(6);
        for (const c of s.ch) r += ',' + c[j].toPrecision(6);
        rows.push(r);
      }
    }
    return rows.join('\n') + '\n';
  }

  /** Draw on a 2D context: opts {w, h, k (channel), sel, all}.  all = persistence overlay of every segment (alpha by
   *  count, the selected one on top); otherwise just the selected one.  Returns the Y/X ranges or null if empty. */
  function drawOverlay(c, store, opts) {
    const { w, h, k, sel } = opts, segs = store.segs;
    c.globalAlpha = 1; c.fillStyle = '#0a0c0f'; c.fillRect(0, 0, w, h);
    const list = opts.all ? segs : sel >= 0 && segs[sel] ? [segs[sel]] : [];
    let lo = Infinity, hi = -Infinity, pre = 0, post = 0;
    for (const s of list) {
      const st = statsOf(s, k);
      if (!st) continue;
      lo = Math.min(lo, st.min); hi = Math.max(hi, st.max);
      pre = Math.max(pre, s.pre / s.sr); post = Math.max(post, (s.ch[0].length - s.pre) / s.sr);
    }
    if (!(hi >= lo)) return null;
    if (hi - lo < 1e-9) { hi += 0.5; lo -= 0.5; }
    const m = (hi - lo) * 0.08; lo -= m; hi += m;
    const span = pre + post || 1;
    c.strokeStyle = '#262d36'; c.lineWidth = 1; c.beginPath();
    for (let i = 1; i < 8; i++) { const x = Math.round(i * w / 8) + 0.5; c.moveTo(x, 0); c.lineTo(x, h); }
    for (let i = 1; i < 4; i++) { const y = Math.round(i * h / 4) + 0.5; c.moveTo(0, y); c.lineTo(w, y); }
    c.stroke();
    const xt = Math.round(pre / span * w) + 0.5;
    c.strokeStyle = '#4a5360'; c.beginPath(); c.moveTo(xt, 0); c.lineTo(xt, h); c.stroke();
    const trace = (s, alpha, lw) => {
      const v = s.ch[k];
      if (!v) return;
      c.globalAlpha = alpha; c.lineWidth = lw; c.strokeStyle = opts.color || '#ffeb1a'; c.beginPath();
      const x0 = (pre - s.pre / s.sr) / span * w, dx = 1 / s.sr / span * w;
      // min/max buckets of ~2 points per pixel keep 1000 overlaid segments cheap
      const step = Math.max(1, Math.floor(v.length / (2 * w)));
      for (let i = 0, first = true; i < v.length; i += step) {
        let mn = v[i], mx = v[i];
        for (let j = i + 1, e = Math.min(i + step, v.length); j < e; j++) { const x = v[j]; if (x < mn) mn = x; if (x > mx) mx = x; }
        const x = x0 + i * dx;
        if (first) { c.moveTo(x, h - (mn - lo) / (hi - lo) * h); first = false; } else c.lineTo(x, h - (mn - lo) / (hi - lo) * h);
        if (step > 1) c.lineTo(x, h - (mx - lo) / (hi - lo) * h);
      }
      c.stroke();
    };
    const n = list.length;
    for (const s of list) trace(s, opts.all ? Math.max(0.04, Math.min(0.6, 3 / Math.sqrt(n))) : 1, 1);
    if (opts.all && sel >= 0 && segs[sel]) trace(segs[sel], 1, 1.6);
    c.globalAlpha = 1;
    return { lo, hi, span, pre };
  }

  // ------------------------------------------------------------------ panel (browser only)
  const Panel = {};
  if (typeof document !== 'undefined') {
    const $ = (s) => document.querySelector(s);
    const store = new SegStore(1000);
    const P = { on: false, all: false, sel: -1, len: 2e-3, ch: 0, follow: true, env: null, st: { next: 0, resets: -1 }, soft: null, dirty: true, listKey: '', mode: '' };
    try { const o = JSON.parse(localStorage.getItem('to1112.seg') || '{}'); if (o.len > 0) P.len = o.len; P.all = !!o.all; P.ch = o.ch | 0; if (o.maxN > 0) store.setMax(o.maxN); } catch (e) { /* private mode */ }
    const save = () => { try { localStorage.setItem('to1112.seg', JSON.stringify({ all: P.all, len: P.len, ch: P.ch, maxN: store.maxN })); } catch (e) { /* ignore */ } };

    Panel.store = store;
    Panel.state = P;
    Panel.init = function (env) {
      P.env = env;
      const q = (id) => $('#' + id);
      q('segLen').value = fmtT(P.len);
      q('segMax').value = String(store.maxN);
      q('segCh').value = String(P.ch);
      document.addEventListener('click', (e) => {
        const t = e.target.closest('[data-seg]');
        if (!t) return;
        const a = t.dataset.seg;
        if (a === 'tog') Panel.toggle();
        else if (a === 'prev') Panel.step(-1);
        else if (a === 'next') Panel.step(1);
        else if (a === 'first') Panel.select(0);
        else if (a === 'last') Panel.select(store.length - 1);
        else if (a === 'all') { P.all = !P.all; save(); P.dirty = true; Panel.paint(); }
        else if (a === 'clear') Panel.clear();
        else if (a === 'csv1') Panel.exportCsv(P.sel >= 0 ? [P.sel] : []);
        else if (a === 'csvall') Panel.exportCsv(store.segs.map((_, i) => i));
      });
      q('segMax').addEventListener('change', (e) => { store.setMax(+e.target.value); P.sel = Math.min(P.sel, store.length - 1); save(); P.dirty = true; Panel.paint(); });
      q('segCh').addEventListener('change', (e) => { P.ch = +e.target.value; save(); P.dirty = true; Panel.paint(); });
      q('segLen').addEventListener('change', (e) => {
        const v = root.SoftTrig ? root.SoftTrig.parseTime(e.target.value) : NaN;
        if (v > 0) P.len = v; else env.toast('длина окна: например 2m, 500u');
        e.target.value = fmtT(P.len); save();
      });
      q('segList').addEventListener('click', (e) => { const r = e.target.closest('[data-row]'); if (r) Panel.select(+r.dataset.row); });
      Panel.paint();
    };
    Panel.toggle = function () {
      P.on = !P.on;
      P.st.resets = -1; P.mode = '';
      if (P.soft) P.soft.clear(0);
      Panel.paint();
    };
    Panel.clear = function () { store.clear(); P.sel = -1; P.follow = true; P.dirty = true; Panel.paint(); };
    Panel.select = function (i) { P.sel = Math.max(-1, Math.min(store.length - 1, i)); P.follow = P.sel === store.length - 1; P.dirty = true; Panel.paint(); };
    Panel.step = function (d) { Panel.select((P.sel < 0 ? (d > 0 ? -1 : store.length) : P.sel) + d); };
    Panel.exportCsv = function (idx) {
      if (!idx.length) return P.env.toast('нет сегментов');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([toCsv(store, idx)], { type: 'text/csv' }));
      a.download = 'to1112-seg-' + (idx.length === 1 ? idx[0] : idx.length) + '.csv';
      a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    };
    function push(list) {
      for (const s of list) {
        P.sel -= store.add(s);
        if (P.follow || P.sel < 0) P.sel = store.length - 1;
      }
      if (list.length) P.dirty = true;
    }
    /** frame mode: every frame the server delivers (the app itself keeps only the newest per animation frame) */
    Panel.onFrame = function (f) {
      if (!P.on || P.env.stream()) return;
      const s = segFromFrame(f, 2);
      if (s) { P.mode = 'frame'; push([s]); }
    };
    /** stream mode, once per animation frame; env.stream() -> {store, k, T (code), rise, gap (samples), cfg|null, tp} | null */
    Panel.tick = function () {
      if (!P.on) return;
      const e = P.env.stream();
      if (!e) { if (P.dirty) Panel.paint(); return; }
      if (P.mode !== 'stream') { P.mode = 'stream'; P.st.resets = -1; }
      const sr = e.store.sr || e.store.nominal;
      if (!(sr > 0)) return;
      const len = Math.max(16, Math.round(P.len * sr)), pre = Math.round(len * e.tp), post = len - pre;
      let ev;
      if (e.cfg && P.env.softCls()) {
        if (!P.soft) P.soft = new root.SoftTrig(P.env.softCls());
        ev = (from, to) => {
          P.soft.scan(e.store, e.k, e.cfg, 0, 1 << 21);
          const r = P.soft.range(from, to);
          return P.soft.pos.slice(r[0], r[1]);
        };
      } else ev = (from, to) => edgeEvents(e.store, e.k, from, to, e.T, e.rise, e.gap);
      try { push(harvestStream(e.store, P.st, ev, pre, post, Math.min(2, e.store.nch))); } catch (err) { P.env.toast('сегменты: ' + err.message); P.on = false; }
      Panel.paint();
    };
    Panel.paint = function () {
      const q = (id) => $('#' + id);
      if (!q('segCv')) return;
      const b = q('segTog'), n = store.length, i = P.sel, s = store.segs[i];
      b.classList.toggle('active', P.on); b.textContent = P.on ? 'Стоп' : 'Старт';
      q('segAll').classList.toggle('active', P.all);
      q('segCnt').textContent = n ? (i + 1) + ' / ' + n + (store.total > n ? ' (всего ' + store.total + ')' : '') : '—';
      const key = n + '|' + i + '|' + store.total;
      if (!P.dirty && key === P.listKey) return;
      P.dirty = false; P.listKey = key;
      const k = Math.min(P.ch, Math.max(0, (store.segs[0] ? store.segs[0].ch.length : 1) - 1));
      let info = '';
      if (s) {
        const st = statsOf(s, k), dt = store.dt(i);
        info = 'Δt ' + (isNaN(dt) ? '—' : fmtT(dt)) + (dt > 0 && C ? ' (' + C.fmtF(1 / dt) + ')' : '') +
          (st ? ' · Vpp ' + fmtV(st.vpp) + ' · мин ' + fmtV(st.min) + ' · макс ' + fmtV(st.max) + ' · ср ' + fmtV(st.mean) + ' · RMS ' + fmtV(st.rms) : '');
      }
      q('segInfo').textContent = info;
      const cv = q('segCv'), w = cv.clientWidth || 300, h = cv.clientHeight || 130, dpr = window.devicePixelRatio || 1;
      if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
      const c = cv.getContext('2d');
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawOverlay(c, store, { w, h, k, sel: i, all: P.all, color: k ? '#1ae6ff' : '#ffeb1a' });
      const lo = Math.max(0, Math.min(i - 20, n - 40)), hi = Math.min(n, lo + 40);   // a window of rows around the selection
      let html = '';
      for (let j = hi - 1; j >= lo; j--) {
        const g = store.segs[j], dt = store.dt(j), st = statsOf(g, Math.min(k, g.ch.length - 1));
        html += '<div class="decrow segrow' + (j === i ? ' sel' : '') + '" data-row="' + j + '"><span class="t">#' + j + '</span> ' +
          (isNaN(dt) ? '—' : '+' + fmtT(dt)) + ' · ' + (st ? fmtV(st.vpp) : '') + '</div>';
      }
      q('segList').innerHTML = html;
    };
  }

  const Seg = { SegStore, edgeEvents, harvestStream, segFromFrame, statsOf, toCsv, drawOverlay, Panel };
  root.Seg = Seg;
  if (typeof module === 'object' && module.exports) module.exports = Seg;
})(typeof window !== 'undefined' ? window : globalThis);
