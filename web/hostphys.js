/*
 * hostphys.js - JS port of the host-side physics of server/hwmap.py + the pure
 * parts of server/scoped.py (state validation, build_cfg, frame parse, roll).
 * Pure, no DOM, no USB.  Browser: global `HostPhys`.  Node: module.exports.
 * Keep in sync with hwmap.py (daemon ops are textual: "W rr vvvv", "S vvvvvvvv", "A rr vvvv").
 */
(function (root, factory) {
  const m = factory();
  if (typeof module === 'object' && module.exports) module.exports = m;
  else root.HostPhys = m;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const FCLK = 125e6, SR_MAX = 125e6, SR_MIN = 1e3;
  const NPTS = 4000, XDIV = 10, YDIV = 8, SAMPLES_PER_DIV = NPTS / XDIV;
  const PRE_WIN = 2032, POST_WIN = 2016;
  const ROLL_TDIV = 0.1, ROLL_SR = 250e3, ROLL_NB = 2000;
  const NCH = 2;
  const FLAG_TRIG = 1, FLAG_AUTO = 2;
  const CH2_595_SHIFT = 8;              // as in hwmap.rs
  const ADC_GAIN_ENABLED = false;
  const CAPS = { ch2_vdiv: CH2_595_SHIFT !== null, gnd: false, offset: false,
                 trigger: false, trig_pos: false, peak: false };

  // python round(): half to even
  function pyRound(x) {
    const f = Math.floor(x), d = x - f;
    if (d < 0.5) return f;
    if (d > 0.5) return f + 1;
    return f % 2 === 0 ? f : f + 1;
  }
  const g6 = (x) => Number(x.toPrecision(6));          // python _g

  function seq125(lo, hi) {
    const out = [];
    for (let e = -12; e <= 3; e++) {
      for (const m of [1, 2, 5]) {
        const v = Number((m * Math.pow(10, e)).toPrecision(3));
        if (v >= lo * 0.999 && v <= hi * 1.001) out.push(v);
      }
    }
    return out;
  }
  const TDIVS = seq125(5e-9, 50);

  // (vdiv, name, adc_gain, att2, extra)
  const VRANGES = [
    [500e-6, '500uV', 13, 4, 1], [1e-3, '1mV', 13, 4, 1], [2e-3, '2mV', 13, 4, 1],
    [5e-3, '5mV', 10, 4, 1], [10e-3, '10mV', 7, 4, 1], [20e-3, '20mV', 5, 6, 1],
    [50e-3, '50mV', 2, 2, 1], [0.1, '100mV', 0, 1, 1], [0.2, '200mV', 5, 0, 1],
    [0.5, '500mV', 2, 4, 2], [1.0, '1V', 0, 6, 2], [2.0, '2V', 5, 7, 2],
    [5.0, '5V', 2, 1, 2], [10.0, '10V', 0, 0, 2],
  ];
  const VDIVS = VRANGES.map((r) => r[0]);
  const DEFAULT_RANGE = 10;
  const CH2_595_DEFAULT_BYTE = 0xB6;

  function hex(v, n) {
    let s = v.toString(16);
    while (s.length < n) s = '0' + s;
    return s;
  }
  // 16-bit slice k of a non-negative integer up to 2^48 (no 32-bit overflow)
  function w16(val, k) { return Math.floor(val / Math.pow(2, 16 * k)) % 65536; }
  function opW(reg, v16) { return 'W ' + hex(reg, 2) + ' ' + hex(v16, 4); }

  function snap(value, steps) {
    const v = Math.max(Number(value), 1e-15);
    let best = steps[0], bd = Infinity;
    for (const s of steps) {
      const d = Math.abs(Math.log(s / v));
      if (d < bd) { bd = d; best = s; }
    }
    return best;
  }
  function vrangeIndex(vdivBnc) { return VDIVS.indexOf(snap(vdivBnc, VDIVS)); }

  // ------------------------------------------------------------ timebase
  function timebaseForSr(sr, pre, post) {
    if (pre == null) pre = PRE_WIN;
    if (post == null) post = POST_WIN;
    sr = Math.min(Math.max(Number(sr), SR_MIN), SR_MAX);
    const d = Math.max(2, pyRound(250e6 / sr));
    const srAct = 250e6 / d;
    const a = pyRound(FCLK * pre / srAct), b = pyRound(FCLK * post / srAct);
    return {
      sr: srAct,
      ops: [opW(0x02, w16(d, 0)), opW(0x03, w16(d, 1)),
            opW(0x0D, w16(a, 0)), opW(0x0E, w16(a, 1)), opW(0x0F, w16(a, 2)),
            opW(0x10, w16(b, 0)), opW(0x11, w16(b, 1)), opW(0x12, w16(b, 2))],
    };
  }
  function setTimebase(tdiv) { return timebaseForSr(SAMPLES_PER_DIV / Number(tdiv)); }

  // ------------------------------------------------------------ vertical
  function chanByte(rid, coupling, bwlimit) {
    const r = VRANGES[rid];
    let b = (r[3] & 0x07) | 0x10 | (r[4] << 6);
    if (coupling === 'DC') b |= 0x20;
    if (bwlimit) b |= 0x08;
    return b & 0xFF;
  }
  function adcGainOps(gains) {
    if (!ADC_GAIN_ENABLED) return [];
    const g1 = gains[0] || 0, g2 = gains[1] || 0;
    return ['A 33 0001', 'A 2b ' + hex(((g1 & 0xF) | ((g2 & 0xF) << 4)), 4)];
  }
  /** chans = [[rid, coupling, bwlimit], ...] -> ops */
  function setVdiv(chans) {
    let word = chanByte(chans[0][0], chans[0][1], chans[0][2]);
    if (CH2_595_SHIFT === null) word |= CH2_595_DEFAULT_BYTE << 8;
    else word |= chanByte(chans[1][0], chans[1][1], chans[1][2]) << CH2_595_SHIFT;
    return ['S ' + hex(word >>> 0, 8)].concat(adcGainOps(chans.map((c) => VRANGES[c[0]][2])));
  }
  // TODO hooks (identical to hwmap.py: nothing known yet)
  function setOffset() { return []; }
  function setTrigger() { return []; }
  function setAcqMode() { return []; }

  /** raw code -> volts using the frame-header channel entry */
  function sampleToVolts(code, ch) { return (code - ch.zero) / ch.cpd * ch.vdiv; }
  /** trigger level (V) -> raw ADC code of the source channel */
  function levelCode(levelV, ch) { return ch.zero + levelV / ch.vdiv * ch.cpd; }

  // --------------------------------------------------------------- state
  function defaultState() {
    const ch = () => ({ vdiv: 1.0, coupling: 'DC', bwlimit: false, on: true, offset: 0.0, probe: 1 });
    return { tdiv: 2e-4, ch: [ch(), ch()],
             trig: { mode: 'auto', source: 0, slope: 'rise', level: 1.0, pos: 0.5 },
             acq: { mode: 'normal' }, run: true };
  }
  function num(v) {
    if (typeof v !== 'number' || !isFinite(v)) throw new Error('number expected');
    return v;
  }
  function bool(v) { if (typeof v !== 'boolean') throw new Error('bool expected'); return v; }
  function choice(v, opts) {
    if (opts.indexOf(v) < 0) throw new Error('expected one of ' + JSON.stringify(opts));
    return v;
  }
  /** Validate + apply one state path (API.md).  Throws Error on bad input. */
  function applySet(st, path, value) {
    const p = typeof path === 'string' ? path.split('.') : [];
    if (path === 'tdiv') {
      const v = num(value);
      if (v <= 0) throw new Error('tdiv must be > 0');
      st.tdiv = snap(v, TDIVS);
    } else if (p.length === 3 && p[0] === 'ch') {
      if (p[1] !== '0' && p[1] !== '1') throw new Error('channel must be 0 or 1');
      const c = st.ch[Number(p[1])], k = p[2];
      if (k === 'vdiv') {
        const v = num(value);
        if (v <= 0) throw new Error('vdiv must be > 0');
        c.vdiv = g6(snap(v / c.probe, VDIVS) * c.probe);
      } else if (k === 'probe') {
        const v = num(value);
        if (v !== 1 && v !== 10) throw new Error('probe must be 1 or 10');
        c.vdiv = g6(c.vdiv / c.probe * v);
        c.offset = g6(c.offset / c.probe * v);
        c.probe = v;
      } else if (k === 'coupling') c.coupling = choice(value, ['DC', 'AC', 'GND']);
      else if (k === 'bwlimit' || k === 'on') c[k] = bool(value);
      else if (k === 'offset') {
        const lim = YDIV * c.vdiv;
        c.offset = g6(Math.min(Math.max(num(value), -lim), lim));
      } else throw new Error('unknown path');
    } else if (p.length === 2 && p[0] === 'trig') {
      const t = st.trig, k = p[1];
      if (k === 'mode') t.mode = choice(value, ['auto', 'normal', 'single']);
      else if (k === 'source') {
        if (value !== 0 && value !== 1) throw new Error('source must be 0 or 1');
        t.source = value;
      } else if (k === 'slope') t.slope = choice(value, ['rise', 'fall']);
      else if (k === 'level') {
        const vd = st.ch[t.source].vdiv;
        t.level = g6(Math.min(Math.max(num(value), -10 * vd), 10 * vd));
      } else if (k === 'pos') t.pos = Math.min(Math.max(num(value), 0), 1);
      else throw new Error('unknown path');
    } else if (path === 'acq.mode') st.acq.mode = choice(value, ['normal', 'peak', 'avg', 'roll']);
    else if (path === 'run') st.run = bool(value);
    else throw new Error('unknown path ' + JSON.stringify(path));
  }

  // ---------------------------------------------------------- calibration
  class Calib {
    constructor(defaults, storage, key) {
      this.storage = storage || null; this.key = key || 'to1112.calib';
      const d = defaults || [[174, 32], [82, 32]];
      this.data = { ch: d.map(([z, c]) => ({ default: { zero: z, cpd: c } })) };
      if (this.storage) {
        try {
          const j = JSON.parse(this.storage.getItem(this.key));
          if (j && Array.isArray(j.ch) && j.ch.length >= NCH) this.data = j;
        } catch (e) { /* ignore */ }
      }
    }
    get(ch, rname) {
      const d = this.data.ch[ch], e = d[rname] || d.default || { zero: 128, cpd: 32 };
      return [Number(e.zero), Number(e.cpd)];
    }
    set(ch, rname, zero, cpd) {
      const [z0, c0] = this.get(ch, rname);
      this.data.ch[ch][rname] = { zero: Math.round((zero == null ? z0 : zero) * 100) / 100,
                                  cpd: Math.round((cpd == null ? c0 : cpd) * 1000) / 1000 };
      if (this.storage) { try { this.storage.setItem(this.key, JSON.stringify(this.data)); } catch (e) { /* ignore */ } }
    }
  }

  // ----------------------------------------------------------- build cfg
  /** -> {id, groups:{name:[ops]}, meta, run}.  Mirrors scoped.build_cfg. */
  function buildCfg(cid, st, calib, caps) {
    const roll = st.acq.mode === 'roll' || st.tdiv >= ROLL_TDIV;
    const tb = roll ? timebaseForSr(ROLL_SR) : setTimebase(st.tdiv);
    const groups = { timebase: tb.ops };
    const chans = [], hdrCh = [], fe = [];
    st.ch.forEach((c, n) => {
      let rid = vrangeIndex(c.vdiv / c.probe);
      if (n === 1 && !caps.ch2_vdiv) rid = DEFAULT_RANGE;
      const rname = VRANGES[rid][1];
      const [zero, cpd] = calib.get(n, rname);
      const vdiv = g6(VRANGES[rid][0] * c.probe);
      const offCodes = c.offset / vdiv * cpd;
      let zeroEff = zero;
      if (caps.offset) { groups['offset' + n] = setOffset(n, offCodes); zeroEff = zero + offCodes; }
      const swGnd = c.coupling === 'GND' && !caps.gnd;
      fe.push([rid, c.coupling, c.bwlimit]);
      chans.push({ zero: zeroEff, cpd, vdiv, coupling: c.coupling, bwlimit: c.bwlimit, sw_gnd: swGnd, range: rname });
      hdrCh.push({ zero: Math.round(zeroEff * 100) / 100, cpd, vdiv, on: c.on });
    });
    groups.frontend = setVdiv(fe);
    const t = st.trig, sc = chans[t.source];
    const lc = levelCode(t.level, sc);
    groups.trigger = setTrigger(t.source, t.slope, lc, t.mode, t.pos);
    groups.acq = setAcqMode(roll ? 'roll' : st.acq.mode);
    const trigPos = caps.trig_pos ? t.pos : 0.5;
    const meta = { sr: tb.sr, tdiv: st.tdiv, roll, trig_pos: trigPos, ch: chans, hdr_ch: hdrCh,
                   acq: st.acq.mode, source: t.source, slope: t.slope, level: t.level, level_code: lc };
    return { id: cid, groups, meta, run: st.run };
  }
  /** names of groups whose ops differ from `applied` (object name->ops) */
  function diffGroups(groups, applied) {
    const ops = [];
    for (const k of Object.keys(groups)) {
      if (JSON.stringify(applied[k]) !== JSON.stringify(groups[k])) for (const o of groups[k]) ops.push(o);
    }
    return ops;
  }

  // -------------------------------------------------------------- frames
  /**
   * Parse daemon F? reply (Uint8Array): TO12 header (LE: u32 seq,u16 npts,u8 flags,u8 nch,u32 rsv)
   * or legacy 8000 raw bytes.  Returns {seq,npts,nch,flags,data,legacy} or null.
   */
  function parseFrame(r) {
    if (r.length >= 16 && r[0] === 0x54 && r[1] === 0x4F && r[2] === 0x31 && r[3] === 0x32) {
      const dv = new DataView(r.buffer, r.byteOffset, r.byteLength);
      const seq = dv.getUint32(4, true), npts = dv.getUint16(8, true), flags = dv.getUint8(10), nch = dv.getUint8(11);
      if (nch < 1 || r.length < 16 + nch * npts) return null;
      let data = r.slice(16, 16 + nch * npts);
      if (nch < NCH) { const d2 = new Uint8Array(NCH * npts); d2.set(data); data = d2; }
      return { seq, npts, nch: NCH, flags, data, legacy: false };
    }
    if (r.length === 2 * NPTS) return { seq: 0, npts: NPTS, nch: 2, flags: FLAG_TRIG, data: r.slice(), legacy: true };
    return null;
  }

  // ---------------------------------------------------------------- roll
  class Roll {
    constructor() { this.key = null; this.b = new Map(); this.keys = []; this.bdt = 1; }
    /** fr: {npts, sr, t_acq (s)}, meta: cfg.meta, chans: [Uint8Array, Uint8Array] */
    add(fr, meta, chans) {
      const key = JSON.stringify([meta.tdiv, meta.hdr_ch]);
      if (key !== this.key) { this.key = key; this.b = new Map(); this.keys = []; this.bdt = XDIV * meta.tdiv / ROLL_NB; }
      const n = fr.npts, sr = fr.sr, dur = n / sr;
      const nsub = Math.min(Math.max(pyRound(dur / this.bdt), 1), 64, n);
      const step = Math.floor(n / nsub), t0 = fr.t_acq - dur;
      const mm = (a, lo, hi) => { let mn = 255, mx = 0; for (let i = lo; i < hi; i++) { const v = a[i]; if (v < mn) mn = v; if (v > mx) mx = v; } return [mn, mx]; };
      for (let i = 0; i < nsub; i++) {
        const a = i * step, e = i === nsub - 1 ? n : a + step;
        const k = Math.floor((t0 + (a + e) * 0.5 / sr) / this.bdt);
        const m1 = mm(chans[0], a, e), m2 = mm(chans[1], a, e);
        const v = this.b.get(k);
        if (!v) {
          this.b.set(k, [m1[0], m1[1], m2[0], m2[1]]);
          if (!this.keys.length || k > this.keys[this.keys.length - 1]) this.keys.push(k);
        } else {
          v[0] = Math.min(v[0], m1[0]); v[1] = Math.max(v[1], m1[1]);
          v[2] = Math.min(v[2], m2[0]); v[3] = Math.max(v[3], m2[1]);
        }
      }
      const last = this.keys[this.keys.length - 1];
      while (this.keys.length && this.keys[0] <= last - ROLL_NB) this.b.delete(this.keys.shift());
    }
    /** -> {npts, body:Uint8Array (min,max pairs CH1 then CH2), t_end} */
    body() {
      if (!this.keys.length) return { npts: 0, body: new Uint8Array(0), t_end: 0 };
      const last = this.keys[this.keys.length - 1], k0 = Math.max(this.keys[0], last - ROLL_NB + 1);
      const cnt = last - k0 + 1, out = new Uint8Array(cnt * 4);
      let prev = null;
      for (let k = k0, i = 0; k <= last; k++, i++) {
        const v = this.b.get(k) || prev; prev = v;
        out[2 * i] = v[0]; out[2 * i + 1] = v[1];
        out[2 * cnt + 2 * i] = v[2]; out[2 * cnt + 2 * i + 1] = v[3];
      }
      return { npts: 2 * cnt, body: out, t_end: (last + 1) * this.bdt };
    }
  }

  return {
    FCLK, SR_MAX, SR_MIN, NPTS, XDIV, YDIV, NCH, FLAG_TRIG, FLAG_AUTO, ROLL_TDIV, ROLL_SR, ROLL_NB,
    CAPS, TDIVS, VRANGES, VDIVS, DEFAULT_RANGE, pyRound, g6, snap, vrangeIndex,
    timebaseForSr, setTimebase, chanByte, setVdiv, adcGainOps, setOffset, setTrigger, setAcqMode,
    sampleToVolts, levelCode, defaultState, applySet, Calib, buildCfg, diffGroups, parseFrame, Roll,
  };
});
