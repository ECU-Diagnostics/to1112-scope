/* softtrig.js — software triggers for stream mode on top of analysis/trigger.js (pulse width, glitch, runt,
 * window, timeout, holdoff).  Scans the Store's new samples of the trigger channel as volts, keeps a list of
 * events (absolute fractional sample index + aux) that computeStreamView uses instead of Store.findTrigger.
 *   const st = new SoftTrig(TriggerClass);  st.scan(store, k, cfg, lookback)  ->  st.newest(maxPos, minPos)
 * cfg is the plain object from SoftTrig.makeCfg().  Browser: global SoftTrig; Node: module.exports. */
(function (root) {
  'use strict';
  const MAXEV = 8192;
  const TMUL = { 'мкс': 1e-6, us: 1e-6, u: 1e-6, 'µs': 1e-6, 'µ': 1e-6, 'мс': 1e-3, ms: 1e-3, m: 1e-3, 'нс': 1e-9, ns: 1e-9, n: 1e-9, 'с': 1, s: 1 };
  const VMUL = { 'мкв': 1e-6, uv: 1e-6, u: 1e-6, 'мв': 1e-3, mv: 1e-3, m: 1e-3, 'в': 1, v: 1 };

  /** "50u", "2.5 мс", "1s", "120" (defMul = seconds per unit when no suffix, default ms) -> seconds; NaN if unparsable */
  function parseTime(s, defMul) {
    const m = /^\s*([0-9]*\.?[0-9]+(?:e[-+]?\d+)?)\s*(мкс|us|u|µs|µ|мс|ms|m|нс|ns|n|с|s)?\s*$/i.exec(String(s).replace(',', '.'));
    if (!m) return NaN;
    const mul = TMUL[(m[2] || '').toLowerCase()];
    return +m[1] * (mul === undefined ? (defMul || 1e-3) : mul);
  }
  /** "1.5 V", "-200m", "0,5" -> volts; NaN if unparsable */
  function parseVolt(s) {
    const m = /^\s*([-+]?[0-9]*\.?[0-9]+(?:e[-+]?\d+)?)\s*(мкВ|uV|u|мВ|mV|m|В|V)?\s*$/i.exec(String(s).replace(',', '.'));
    if (!m) return NaN;
    const mul = VMUL[(m[2] || '').toLowerCase()];
    return +m[1] * (mul === undefined ? 1 : mul);
  }

  /** st: UI settings {type,cond,pol,w1,w2 (s),lo,hi (V),hold (s),wmode}; level/slope from the trigger panel;
   *  hyst V; sr Hz.  Returns the Trigger config (times in samples) */
  function makeCfg(st, level, slope, hyst, sr) {
    const smp = (t) => Math.max(1, Math.round(t * sr));
    const c = { type: st.type, level, hyst, holdoff: Math.round((st.hold || 0) * sr) };
    const pol = st.pol || 'pos';
    switch (st.type) {
      case 'edge': c.slope = slope; break;
      case 'pulse':
        c.polarity = pol; c.cond = st.cond; c.w1 = smp(st.w1);
        c.w2 = st.cond === 'in' || st.cond === 'out' ? Math.max(c.w1, smp(st.w2)) : c.w1;
        break;
      case 'glitch': c.polarity = pol; c.w1 = smp(st.w1); break;
      case 'runt': c.polarity = pol; c.lo = Math.min(st.lo, st.hi); c.hi = Math.max(st.lo, st.hi); break;
      case 'window': c.lo = Math.min(st.lo, st.hi); c.hi = Math.max(st.lo, st.hi); c.mode = st.wmode || 'both'; break;
      case 'timeout': c.slope = pol === 'pos' ? 'rise' : pol === 'neg' ? 'fall' : 'either'; c.w1 = smp(st.w1); break;
      default: throw new Error('unknown trigger type ' + st.type);
    }
    return c;
  }

  class SoftTrig {
    constructor(TriggerCls) {
      this.T = TriggerCls; this.trig = null; this.key = ''; this.k = -1; this.resets = -1;
      this.origin = 0; this.next = 0; this.fresh = false; this.pos = []; this.aux = []; this.total = 0; this.buf = new Float32Array(1 << 14);
    }
    clear(head) { this.pos.length = 0; this.aux.length = 0; this.total = 0; this.key = ''; this.fresh = head != null; }
    _restart(from, cfg) {
      this.trig = new this.T(Object.assign({}, cfg, { maxEvents: 4096 }));
      this.origin = this.next = from; this.pos.length = 0; this.aux.length = 0; this.total = 0;
    }
    /** feed the samples that arrived since the last call (at most `budget`); a changed config / channel / stream
     *  reset restarts the scan `lookback` samples before the head.  Returns the number of new events. */
    scan(store, k, cfg, lookback, budget) {
      const key = JSON.stringify(cfg);
      if (key !== this.key || k !== this.k || store.resets !== this.resets || !this.trig) {
        this.key = key; this.k = k; this.resets = store.resets;
        this._restart(Math.max(store.tail, store.head - (this.fresh ? 0 : lookback)), cfg); this.fresh = false;
      } else if (this.next < store.tail) this._restart(store.tail, cfg);      // fell behind the ring
      let left = budget || (1 << 20), found = 0;
      while (this.next < store.head && left > 0) {
        let b = Math.min(store.head, this.next + Math.min(left, this.buf.length));
        const cs = store.cals;                                              // one calibration per fed block
        for (let i = 0; i < cs.length; i++) if (cs[i].idx > this.next) { if (cs[i].idx < b) b = cs[i].idx; break; }
        const n = store.window(k, this.next, b, this.buf);
        if (n <= 0) break;
        const cnt = this.trig.feed(this.buf, n);
        for (let i = 0; i < cnt; i++) {
          this.pos.push(this.origin + this.trig.pos[i]); this.aux.push(this.trig.aux[i]);
          if (this.pos.length > MAXEV) { this.pos.shift(); this.aux.shift(); }
        }
        found += cnt; this.total += cnt;
        this.next += n; left -= n;
      }
      return found;
    }
    /** newest event with minPos <= pos <= maxPos -> index in pos/aux, or -1 */
    newest(maxPos, minPos) {
      const p = this.pos;
      let lo = 0, hi = p.length - 1, r = -1;
      while (lo <= hi) { const m = (lo + hi) >> 1; if (p[m] <= maxPos) { r = m; lo = m + 1; } else hi = m - 1; }
      return r >= 0 && p[r] >= minPos ? r : -1;
    }
    /** events with a <= pos < b as indices [i0, i1) */
    range(a, b) {
      const p = this.pos; let lo = 0, hi = p.length;
      while (lo < hi) { const m = (lo + hi) >> 1; if (p[m] < a) lo = m + 1; else hi = m; }
      let e = lo; hi = p.length;
      while (e < hi) { const m = (e + hi) >> 1; if (p[m] < b) e = m + 1; else hi = m; }
      return [lo, e];
    }
    /** first event strictly after / last event strictly before pos (next/prev buttons); index or -1 */
    after(pos) { const e = this.range(-Infinity, pos + 0.25)[1]; return e < this.pos.length ? e : -1; }
    before(pos) { return this.range(-Infinity, pos - 0.25)[1] - 1; }
  }
  /** missing tooth in one channel of a frame: Schmitt runs around the middle, the run far longer than usual for its level is the gap.
   *  An inductive sensor rests near the middle during the gap and noise would chop it there, so the level keeps away from the rest code.
   *  q = code scale (256 for fixed point).  -> { fall, width (s), code (level, raw code) } or null */
  function toothGap(d, off, n, sr, q) {
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < n; i++) { const v = d[off + i]; if (v < lo) lo = v; if (v > hi) hi = v; }
    if (!(hi - lo >= 8 * q)) return null;
    const mid = (lo + hi) / 2, hb = (hi - lo) * 0.15, runs = [[], []];
    let st = d[off] > mid ? 1 : 0, at = -1;
    for (let i = 0; i < n; i++) {
      const v = d[off + i], ns = v > mid + hb ? 1 : v < mid - hb ? 0 : st;
      if (ns !== st) { if (at >= 0) runs[st].push([i - at, at]); at = i; st = ns; }  // the cut runs at the frame ends are not counted
    }
    let best = null;
    for (const k of [0, 1]) {
      const r = runs[k].sort((a, b) => a[0] - b[0]);
      if (r.length < 4) continue;
      const med = r[r.length >> 1][0], max = r[r.length - 1][0];
      if (med >= 3 && max / med >= 1.6 && (!best || max / med > best.max / best.med)) best = { k, med, max, at: r[r.length - 1][1] };
    }
    if (!best) return null;
    let rest = 0;                                                            // the middle half of the gap, away from its slopes
    const a = best.at + (best.max >> 2), b = best.at + best.max - (best.max >> 2);
    for (let i = a; i < b; i++) rest += d[off + i];
    rest /= b - a;
    const away = (hi - lo) * 0.2;
    const code = best.k === 0 ? Math.max(mid, rest + away) : Math.min(mid, rest - away);
    return { fall: best.k === 0, width: (best.med + best.max) / 2 / sr, code: code / q };
  }

  SoftTrig.toothGap = toothGap;
  SoftTrig.parseTime = parseTime; SoftTrig.parseVolt = parseVolt; SoftTrig.makeCfg = makeCfg;
  root.SoftTrig = SoftTrig;
  if (typeof module !== 'undefined' && module.exports) module.exports = SoftTrig;
})(typeof window !== 'undefined' ? window : globalThis);
