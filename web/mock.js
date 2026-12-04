/*
 * mock.js — in-page fake of server/scoped.py (enabled with ?mock=1).
 * Speaks exactly the API.md section 2 protocol: emits binary frames (ArrayBuffer)
 * and {"type":"state"} text messages through `deliver(data)`, accepts the same
 * client JSON commands via handle(jsonString).
 * CH1: 1 kHz sine 3 Vpp + 3rd harmonic + noise.  CH2: 2 kHz square 0..2 V (RC edges).
 */
(function (root, factory) {
  const core = (typeof module === 'object' && module.exports) ? require('./core.js') : root.OscCore;
  const m = factory(core);
  if (typeof module === 'object' && module.exports) module.exports = m;
  else root.OscMock = m;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (C) {
  'use strict';

  const NPTS = 4000, SRMAX = 125e6, ZERO = 128, CPD = 32;

  const SIG = [
    { per: 1e-3, f(t) { const w = 2 * Math.PI * t / this.per; return 1.5 * Math.sin(w) + 0.12 * Math.sin(3 * w); }, mean: 0 },
    { per: 0.5e-3, f(t) {
        const p = this.per, ph = ((t % p) + p) % p, tau = 2e-6, h = p / 2;
        return ph < h ? 2 * (1 - Math.exp(-ph / tau)) : 2 * Math.exp(-(ph - h) / tau);
      }, mean: 1 },
  ];

  function gauss(rng) { return (rng() + rng() + rng() - 1.5) * 1.15; }

  class OscMock {
    constructor(deliver, opts) {
      this.deliver = deliver;
      this.opts = opts || {};
      this.state = C.clone(C.DEFAULT_STATE);
      this.state.tdiv = 2e-4;
      this.state.ch[1].offset = -2;
      this.state.trig.level = 0.2;
      this.seq = 0;
      this.timer = null;
      this.fps = this.opts.fps || 50;
      let s = 12345;
      this.rng = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
    }
    start() {
      this.sendState();
      if (!this.timer) this.timer = setInterval(() => this.tick(), 1000 / this.fps);
    }
    stop() { clearInterval(this.timer); this.timer = null; }
    sendState() { this.deliver(JSON.stringify({ type: 'state', state: C.clone(this.state) })); }

    handle(text) {
      let m;
      try { m = JSON.parse(text); } catch (e) { return this.err('bad json'); }
      const st = this.state;
      switch (m.cmd) {
        case 'set': {
          let v = m.value;
          if (m.path === 'tdiv') v = C.clamp(v, 5e-9, 50);
          else if (/^ch\.\d\.vdiv$/.test(m.path)) v = C.clamp(v, 500e-6, 10 * (C.getPath(st, m.path.replace('vdiv', 'probe')) || 1));
          else if (m.path === 'trig.pos') v = C.clamp(v, 0, 1);
          else if (m.path === 'trig.mode') { if (v === 'single') st.run = true; }
          if (C.getPath(st, m.path) === undefined) return this.err('unknown path ' + m.path);
          C.setPath(st, m.path, v);
          break;
        }
        case 'run': st.run = true; if (st.trig.mode === 'single') st.trig.mode = 'auto'; break;
        case 'stop': st.run = false; break;
        case 'single': st.trig.mode = 'single'; st.run = true; break;
        case 'autoset': this.autoset(); break;
        case 'raw': this.deliver(JSON.stringify({ type: 'error', msg: 'mock: raw не поддерживается' })); return;
        default: return this.err('unknown cmd ' + m.cmd);
      }
      this.sendState();
    }
    err(msg) { this.deliver(JSON.stringify({ type: 'error', msg })); }

    autoset() {
      const st = this.state;
      st.ch[0].vdiv = C.VDIV_BASE[C.nearestIdx(C.VDIV_BASE, 3.4 / 6)];
      st.ch[1].vdiv = 0.5;
      st.ch[0].offset = 0; st.ch[1].offset = -1.5;
      st.ch[0].on = st.ch[1].on = true;
      st.tdiv = 2e-4; st.trig.source = 0; st.trig.level = 0; st.trig.pos = 0.5;
      st.trig.mode = 'auto'; st.run = true;
    }

    // value of channel k at time t (volts at probe tip, after coupling)
    sample(k, t, noise) {
      const ch = this.state.ch[k];
      if (ch.coupling === 'GND') return 0;
      let v = SIG[k].f(t);
      if (ch.coupling === 'AC') v -= SIG[k].mean;
      return v + noise;
    }

    tick() {
      const st = this.state;
      if (!st.run) return;
      const tdiv = st.tdiv, span = 10 * tdiv;
      const sr = Math.min(SRMAX, NPTS / span);
      const tp = st.trig.pos;
      const src = st.trig.source | 0, lvl = st.trig.level, rise = st.trig.slope !== 'fall';
      // find trigger time in a random window of one period of the source signal
      const per = SIG[src].per;
      const base = this.rng() * per * 50;
      let tt = NaN;
      const N = 512;
      let pv = this.sample(src, base, 0);
      for (let j = 1; j <= N; j++) {
        const t = base + per * j / N, v = this.sample(src, t, 0);
        if (rise ? (pv < lvl && v >= lvl) : (pv > lvl && v <= lvl)) {
          tt = t - per / N * (v - lvl) / (v - pv || 1);
          break;
        }
        pv = v;
      }
      const triggered = isFinite(tt);
      if (!triggered) {
        if (st.trig.mode !== 'auto') return;       // normal/single: wait
        tt = base;
      }
      const buf = new Uint8Array(2 * NPTS);
      const hdrCh = [];
      const rng = this.rng;
      for (let k = 0; k < 2; k++) {
        const ch = st.ch[k], vd = ch.vdiv;
        const zero = ZERO + ch.offset / vd * CPD;
        const nAmp = (ch.bwlimit ? 0.004 : 0.012) + 0.25 * vd / CPD;
        const o = k * NPTS;
        for (let i = 0; i < NPTS; i++) {
          const t = tt + (i - tp * NPTS) / sr;
          const v = this.sample(k, t, nAmp * gauss(rng));
          let c = Math.round(zero + v / vd * CPD);
          buf[o + i] = c < 0 ? 0 : c > 255 ? 255 : c;
        }
        hdrCh.push({ zero, cpd: CPD, vdiv: vd, on: !!ch.on });
      }
      const now = Date.now();
      const hdr = {
        seq: ++this.seq, npts: NPTS, nch: 2, sr, triggered, t: now / 1000,
        age_ms: 8 + this.rng() * 8, ch: hdrCh, tdiv, trig_pos: tp,
      };
      const ab = C.encodeFrame(hdr, buf);
      if (st.trig.mode === 'single' && triggered) { st.run = false; }
      const d = this.opts.netDelay == null ? 3 : this.opts.netDelay;
      const go = () => { this.deliver(ab); if (!st.run) this.sendState(); };
      if (d > 0) setTimeout(go, d); else go();
    }
  }
  return OscMock;
});
