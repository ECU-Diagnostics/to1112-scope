// trigger.js - software triggers on a (chunked) sample stream.
// Samples are float volts (convert with codesToVolts / a LUT). All times are in SAMPLES (absolute from the
// first sample ever fed after reset()), with fractional part = sub-sample position (use for ETS alignment).
//
//   const t = new Trigger({type:'edge', slope:'rise', level:0.5, hyst:0.05});
//   const k = t.feed(chunk, n);          // k events: t.pos[i] (abs, fractional), t.aux[i] (type specific)
//   floor(t.pos[i]) = integer sample, t.pos[i]-floor = fraction in [0,1)
//
// types / cfg:
//  edge    slope:'rise'|'fall'|'either', level, hyst
//  pulse   polarity:'pos'|'neg'|'either', cond:'lt'|'gt'|'in'|'out', w1, w2 (samples; 'in'/'out' use w1..w2), level, hyst
//          event at the END of the pulse (trailing edge), aux = width in samples
//  glitch  = pulse with cond 'lt' (w1), polarity 'either' by default
//  runt    polarity:'pos'|'neg'|'either', lo, hi: pulse crosses one threshold but not the other; event at the
//          return crossing, aux = peak (pos) / trough (neg) value
//  timeout slope:'rise'|'fall'|'either', w1 (samples): no edge for w1 samples; event at lastEdge+w1, aux = last edge pos
//          (also "missing pulse" detector: use slope 'rise' with w1 slightly > period). Armed after the first edge.
//  window  lo, hi, hyst, mode:'enter'|'exit'|'both'; aux = +1 entered, -1 left
// common: holdoff (min samples between events), maxEvents (capacity per feed, default 4096)

class EdgeDet {
  constructor(level, hyst) { this.level = level; this.hyst = hyst; this.state = -1; this.cr = 0; this.cf = 0; this.pos = 0; }
  reset() { this.state = -1; }
  /** prev: previous sample (ignored when init), cur, i: absolute index of cur. Returns +1 rise, -1 fall, 0 none; this.pos = crossing. */
  step(prev, cur, i, init) {
    const L = this.level;
    if (init || this.state < 0) { this.state = cur >= L ? 1 : 0; this.cr = this.cf = i; return 0; }
    if (prev < L && cur >= L) this.cr = i - 1 + (L - prev) / (cur - prev);
    else if (prev >= L && cur < L) this.cf = i - 1 + (L - prev) / (cur - prev);
    if (this.state === 0 && cur >= L + this.hyst) { this.state = 1; this.pos = this.cr; return 1; }
    if (this.state === 1 && cur <= L - this.hyst) { this.state = 0; this.pos = this.cf; return -1; }
    return 0;
  }
}

class RuntDet {
  constructor(sign, lo, hi) { this.s = sign; this.lo = sign > 0 ? lo : -hi; this.hi = sign > 0 ? hi : -lo; this.reset(); }
  reset() { this.pending = false; this.sawHi = false; this.peak = 0; this.p0 = 0; }
  step(prev, cur, i, init) {   // returns true on runt end; this.pos / this.peak
    const s = this.s, u = s * cur, up = s * prev, lo = this.lo, hi = this.hi;
    if (init) { this.reset(); return false; }
    if (!this.pending) {
      if (up < lo && u >= lo) { this.pending = true; this.sawHi = u >= hi; this.peak = u; }
      return false;
    }
    if (u > this.peak) this.peak = u;
    if (u >= hi) this.sawHi = true;
    if (u < lo) {
      this.pending = false;
      if (!this.sawHi) { this.pos = i - 1 + (lo - up) / (u - up); return true; }
    }
    return false;
  }
}

export class Trigger {
  constructor(cfg) {
    this.cfg = cfg = Object.assign({ hyst: 0, holdoff: 0, maxEvents: 4096 }, cfg);
    this.type = cfg.type === 'glitch' ? 'pulse' : cfg.type;
    if (cfg.type === 'glitch') { this.cfg.cond = 'lt'; if (!cfg.polarity) this.cfg.polarity = 'either'; }
    const N = cfg.maxEvents;
    this.pos = new Float64Array(N); this.aux = new Float64Array(N); this.count = 0;
    this.base = 0; this.prev = 0; this.init = true; this.last = -Infinity;
    const L = cfg.level, H = cfg.hyst;
    this.ed = new EdgeDet(L, H);
    if (this.type === 'pulse') { this.start = 0; this.startDir = 0; }
    if (this.type === 'runt') { this.dets = []; const p = cfg.polarity || 'pos'; if (p !== 'neg') this.dets.push(new RuntDet(1, cfg.lo, cfg.hi)); if (p !== 'pos') this.dets.push(new RuntDet(-1, cfg.lo, cfg.hi)); }
    if (this.type === 'timeout') { this.lastEdge = NaN; this.fired = false; }
    if (this.type === 'window') { this.inside = -1; this.cLo = 0; this.cHi = 0; this.side = 0; }
    if (this.type === 'edge') { this.armR = false; this.armF = false; this.cross = 0; }
    this.zones = this._zones();
  }
  /** the sorted levels this type reacts to, null when each sample counts (runt follows the peak) */
  _zones() {
    const c = this.cfg, L = c.level, H = c.hyst;
    const z = this.type === 'window' ? [c.lo - H, c.lo, c.lo + H, c.hi - H, c.hi, c.hi + H] : this.type === 'runt' ? null : [L - H, L, L + H];
    return z && Float64Array.from(z).sort();
  }
  /** first index from k on that needs a look: with this sample and the one before strictly between two neighbouring levels no test can
   *  fire.  A spike or a re-arm is always a crossing, and the first sample past a level is looked at, so the state is set before the skip */
  _quiet(x, k, n, prev, base) {
    const z = this.zones;
    let lo = -Infinity, hi = Infinity;
    for (let j = 0; j < z.length; j++) { if (z[j] < prev) lo = z[j]; else { hi = z[j]; break; } }
    if (!(prev > lo && prev < hi)) return k;
    if (this.type === 'timeout' && !this.fired && this.lastEdge === this.lastEdge) n = Math.min(n, Math.ceil(this.lastEdge + this.cfg.w1 - base));
    while (k < n) { const v = x[k]; if (!(v > lo && v < hi)) break; k++; }
    return k;
  }
  reset() {
    this.base = 0; this.init = true; this.last = -Infinity; this.ed.reset();
    this.start = 0; this.startDir = 0; this.lastEdge = NaN; this.fired = false; this.inside = -1;
    if (this.dets) for (const d of this.dets) d.reset();
  }
  _emit(p, a) {
    if (this.count >= this.pos.length) return;
    if (p - this.last < this.cfg.holdoff) return;
    this.last = p; this.pos[this.count] = p; this.aux[this.count++] = a;
  }
  /** Process n samples; returns number of events found in this chunk (in this.pos/aux, time-ordered). */
  feed(x, n) {
    this.count = 0; const base = this.base, cfg = this.cfg;
    let prev = this.prev, init = this.init;
    for (let k = 0; k < n; k++) {
      if (this.zones && !init) {
        const m = this._quiet(x, k, n, prev, base);
        if (m > k) { prev = x[m - 1]; k = m; if (k >= n) break; }
      }
      const cur = x[k], i = base + k;
      switch (this.type) {
        case 'edge': this._edge(prev, cur, i, init); break;
        case 'pulse': this._pulse(prev, cur, i, init); break;
        case 'runt': { for (const d of this.dets) if (d.step(prev, cur, i, init)) this._emit(d.pos, d.s * d.peak); break; }
        case 'timeout': this._timeout(prev, cur, i, init); break;
        case 'window': this._window(prev, cur, i, init); break;
        default: throw new Error('unknown trigger type ' + cfg.type);
      }
      prev = cur; init = false;
    }
    this.prev = prev; this.init = init; this.base = base + n;
    if (this.dets && this.dets.length > 1 && this.count > 1) this._sort();
    return this.count;
  }
  _sort() { const p = this.pos, a = this.aux; for (let i = 1; i < this.count; i++) { const vp = p[i], va = a[i]; let j = i - 1; while (j >= 0 && p[j] > vp) { p[j + 1] = p[j]; a[j + 1] = a[j]; j--; } p[j + 1] = vp; a[j + 1] = va; } }
  _edge(prev, cur, i, init) {
    const c = this.cfg, L = c.level, H = c.hyst, s = c.slope || 'rise';
    if (init) { this.armR = cur < L; this.armF = cur >= L; return; }
    if (cur <= L - H) this.armR = true;
    if (cur >= L + H) this.armF = true;
    if (prev < L && cur >= L) {
      if (this.armR && s !== 'fall') { this._emit(i - 1 + (L - prev) / (cur - prev), 1); }
      this.armR = false;
    } else if (prev >= L && cur < L) {
      if (this.armF && s !== 'rise') { this._emit(i - 1 + (L - prev) / (cur - prev), -1); }
      this.armF = false;
    }
  }
  _pulse(prev, cur, i, init) {
    const c = this.cfg, e = this.ed.step(prev, cur, i, init);
    if (!e) return;
    const pol = c.polarity || 'pos';
    if (this.startDir !== 0 && e === -this.startDir) {      // pulse ended
      const w = this.ed.pos - this.start, isPos = this.startDir > 0;
      if (pol === 'either' || (pol === 'pos') === isPos) {
        const w1 = c.w1, w2 = c.w2 === undefined ? w1 : c.w2;
        const ok = c.cond === 'lt' ? w < w1 : c.cond === 'gt' ? w > w1 : c.cond === 'in' ? (w >= w1 && w <= w2) : c.cond === 'out' ? (w < w1 || w > w2) : true;
        if (ok) this._emit(this.ed.pos, w);
      }
    }
    this.start = this.ed.pos; this.startDir = e;
  }
  _timeout(prev, cur, i, init) {
    const c = this.cfg, e = this.ed.step(prev, cur, i, init), s = c.slope || 'either';
    if (e && (s === 'either' || (s === 'rise') === (e > 0))) { this.lastEdge = this.ed.pos; this.fired = false; }
    if (!this.fired && this.lastEdge === this.lastEdge && i - this.lastEdge >= c.w1) {
      this.fired = true; this._emit(this.lastEdge + c.w1, this.lastEdge);
    }
  }
  _window(prev, cur, i, init) {
    const c = this.cfg, lo = c.lo, hi = c.hi, h = c.hyst, mode = c.mode || 'both';
    if (init) { this.inside = cur >= lo && cur <= hi ? 1 : 0; this.side = 0; return; }
    if ((prev < lo) !== (cur < lo)) this.cLo = i - 1 + (lo - prev) / (cur - prev);
    if ((prev > hi) !== (cur > hi)) this.cHi = i - 1 + (hi - prev) / (cur - prev);
    if (this.inside) {
      if (cur < lo - h || cur > hi + h) {
        this.inside = 0; this.side = cur < lo ? -1 : 1;
        if (mode !== 'enter') this._emit(this.side < 0 ? this.cLo : this.cHi, -1);
      }
    } else if (cur >= lo + h && cur <= hi - h) {
      this.inside = 1;
      if (mode !== 'exit') this._emit(this.side > 0 ? this.cHi : this.cLo, 1);
    }
  }
}

/** Convenience: split absolute fractional position into integer sample and fraction. */
export function splitPos(p) { const i = Math.floor(p); return { index: i, frac: p - i }; }
