/* Virtual probe: a battery ESP32 on Wi-Fi.  The server has already turned its timer into sample indices of the stream, here they
 * are kept, drawn over the trace and handed out as cycle marks, so the second channel stays free.  The server can only tell when a
 * chunk reached the PC, not when it left the ADC: that constant is the skew, found once by feeding one signal to a channel and to
 * the probe.  Probe.init(host): host = {stream() -> {store, fs, end} | null, toast(text), redraw()}; view = {left, span, cw, chh}.
 * Browser: global Probe; Node: module.exports. */
(function () {
  'use strict';
  const KEY = 'to1112.probe', MAX_EV = 8192, MAX_TR = 20000, SHOW_MS = 4000, MARK_CH = 0, CAL_SECS = 3, CAL_MIN = 8, CAL_PERIOD = 0.04;
  const COL_EV = ['#f0a030', '#d070e0'], COL_TR = ['#60b0f0', '#70d090'];

  /** what came from the server, by sample index of the current segment */
  class Data {
    constructor() { this.seg = -1; this.ev = [[], []]; this.tr = [[], []]; this.info = null; this.skew = 0; }
    reset(seg) { this.seg = seg; this.ev = [[], []]; this.tr = [[], []]; }
    feed(m) {
      if (m.info) { this.info = m.info; return; }
      if (m.seg !== this.seg) this.reset(m.seg);
      for (const [idx, ch, val] of m.ev || []) {
        const a = this.ev[ch];
        if (!a) continue;
        a.push({ idx, val });
        if (a.length > MAX_EV) a.splice(0, a.length - MAX_EV);
      }
      if (m.tr) {
        const [ch, i0, di, v] = m.tr, a = this.tr[ch];
        if (!a) return;
        v.forEach((y, i) => a.push({ idx: i0 + i * di, y }));
        if (a.length > MAX_TR) a.splice(0, a.length - MAX_TR);
      }
    }
    /** skew-corrected sample indices of channel ch in [a, b) */
    marks(ch, a, b, sr) {
      const d = this.skew * 1e-3 * sr, out = [];
      for (const e of this.ev[ch] || []) { const i = e.idx + d; if (i >= a && i < b) out.push(i); }
      return out;
    }
  }

  const median = (a) => { const s = Float64Array.from(a).sort(), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

  /** rising edges of x at half its swing, a quarter of the swing of hysteresis */
  function risingEdges(x, n) {
    let mn = Infinity, mx = -Infinity;
    for (let i = 0; i < n; i++) { if (x[i] < mn) mn = x[i]; if (x[i] > mx) mx = x[i]; }
    const hi = mn + 0.625 * (mx - mn), lo = mn + 0.375 * (mx - mn), out = [];
    if (!(mx > mn)) return out;
    let low = x[0] < lo;
    for (let i = 1; i < n; i++) {
      if (low && x[i] >= hi) { out.push(i); low = false; } else if (x[i] <= lo) low = true;
    }
    return out;
  }

  /** samples to add to the marks to land on the edges -> {skew, n}; a mark pairs with its nearest edge, only well inside half a period.
   *  Edges closer than minP answer for any error at all, each mark finds one nearby: {dense: true} */
  function skewOf(marks, edges, minP = 0) {
    if (marks.length < CAL_MIN || edges.length < 2) return { skew: 0, n: 0 };
    const P = median(edges.slice(1).map((v, i) => v - edges[i])), d = [];
    if (P < minP) return { skew: 0, n: 0, dense: true };
    let k = 0;
    for (const m of marks) {
      while (k + 1 < edges.length && edges[k + 1] <= m) k++;
      const a = edges[k] - m, b = k + 1 < edges.length ? edges[k + 1] - m : Infinity, v = Math.abs(a) < Math.abs(b) ? a : b;
      if (Math.abs(v) < 0.4 * P) d.push(v);
    }
    return d.length < CAL_MIN ? { skew: 0, n: 0 } : { skew: median(d), n: d.length };
  }

  const api = { Data, risingEdges, skewOf };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof document === 'undefined' || !document.getElementById) return;

  const D = new Data(), $ = (id) => document.getElementById(id);
  let host = null, show = true, last = 0, sr = 0;
  const load = () => { try { const o = JSON.parse(localStorage.getItem(KEY) || '{}'); D.skew = +o.skew || 0; show = o.show !== false; } catch (e) { /* private mode */ } };
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify({ skew: D.skew, show })); } catch (e) { /* ignore */ } };

  function status() {
    const i = D.info;
    if (!i || !i.on) return 'нет связи: щуп не найден в сети';
    if (!i.synced) return 'щуп на связи, часы сводятся; нужен поток';
    const db = i.rssi ? ', сигнал ' + i.rssi + ' дБм' : '', v = i.batt_mv ? ', батарея ' + (i.batt_mv / 1000).toFixed(2) + ' В' : '';
    return 'часы сведены ±' + i.err_ms.toFixed(1) + ' мс' + v + db + ', меток ' + i.n_ev + (i.lost ? ', потеряно ' + i.lost : '');
  }

  function calibrate() {
    const st = host.stream();
    if (!st) { host.toast('нужен поток: медленная развёртка и пуск'); return; }
    const k = +$('prCh').value || 0, S = st.store, b = Math.min(st.end, S.head), N = Math.ceil(CAL_SECS * st.fs), buf = new Float32Array(1 << 16);
    const w = S.windowDecim(k, b - N, b, buf), edges = risingEdges(buf, w.n).map((i) => w.a + i * w.step);
    const r = skewOf(D.marks(MARK_CH, w.a, b, st.fs), edges, CAL_PERIOD * st.fs);
    if (!r.n) { host.toast(r.dense ? 'на CH' + (k + 1) + ' импульсы чаще 25 в секунду: метка найдёт соседний, сдвиг будет ложным' : 'нужен один сигнал на CH' + (k + 1) + ' и на щуп: меток или фронтов мало'); return; }
    D.skew = +(D.skew + r.skew / st.fs * 1e3).toFixed(2);
    $('prSkew').value = D.skew; save();
    host.toast('щуп сведён с CH' + (k + 1) + ': сдвиг ' + D.skew + ' мс по ' + r.n + ' меткам');
  }

  /** ticks of the pulses on top, slow tracks over the lower quarter on their own scale */
  function draw(c, v) {
    if (!show || !(v.span > 0)) return;
    const a = v.left, b = v.left + v.span, X = (i) => (i - a) / v.span * v.cw, d = D.skew * 1e-3 * sr;
    D.ev.forEach((ev, ch) => {
      c.strokeStyle = COL_EV[ch]; c.beginPath();
      for (const e of ev) { const i = e.idx + d; if (i >= a && i < b) { c.moveTo(X(i), 2 + ch * 10); c.lineTo(X(i), 10 + ch * 10); } }
      c.stroke();
    });
    D.tr.forEach((tr, ch) => {
      const p = tr.filter((e) => e.idx + d >= a && e.idx + d < b);
      if (p.length < 2) return;
      let lo = Infinity, hi = -Infinity;
      for (const e of p) { if (e.y < lo) lo = e.y; if (e.y > hi) hi = e.y; }
      const y0 = v.chh * 0.97, h = v.chh * 0.22 / Math.max(hi - lo, 50), Y = (y) => y0 - (y - lo) * h;
      c.strokeStyle = COL_TR[ch]; c.fillStyle = COL_TR[ch]; c.beginPath();
      p.forEach((e, i) => { if (i) c.lineTo(X(e.idx + d), Y(e.y)); else c.moveTo(X(e.idx + d), Y(e.y)); });
      c.stroke();
      c.textAlign = 'right'; c.textBaseline = 'bottom';
      c.fillText('вход ' + (ch + 1) + ': ' + (p[p.length - 1].y / 1000).toFixed(2) + ' В', v.cw - 4, y0 - ch * 13);
    });
  }

  window.Probe = {
    init(h) {
      host = h; load();
      $('prSkew').value = D.skew; $('prShow').checked = show;
      $('prShow').addEventListener('change', (e) => { show = e.target.checked; save(); host.redraw(); });
      $('prSkew').addEventListener('change', (e) => { D.skew = +e.target.value || 0; save(); host.redraw(); });
      $('prCal').addEventListener('click', calibrate);
    },
    feed(m) { D.feed(m); if (m.info) this.tick(true); },
    tick(force) {
      const now = Date.now();
      if (!force && now - last < SHOW_MS) return;
      last = now;
      const el = $('prInfo'), st = host && host.stream();
      if (st) sr = st.fs;
      if (el) el.textContent = status();
    },
    /** cycle marks as positions in a window of n points, step samples each, from sample a */
    marks(a, step, n) { const st = host.stream(); return st ? D.marks(MARK_CH, a, a + n * step, st.fs).sort((p, q) => p - q).map((i) => (i - a) / step) : []; },
    draw,
  };
})();
