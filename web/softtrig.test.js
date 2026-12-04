// node web/softtrig.test.js  — SoftTrig on a real OscStream.Store (needs analysis/trigger.js, loaded via import())
'use strict';
const OS = require('./stream.js');
const ST = require('./softtrig.js');

let fails = 0, passes = 0;
function check(name, cond, info) {
  if (cond) { passes++; console.log('  ok   ' + name + (info ? '  (' + info + ')' : '')); }
  else { fails++; console.log('  FAIL ' + name + (info ? '  (' + info + ')' : '')); }
}
const meta = { type: 'stream', seg: 1, from_index: 0, nch: 2, tdiv: 0.05, sr_nominal: 1000, trig_pos: 0.5, ch: [{ zero: 128, cpd: 25, vdiv: 1 }, { zero: 128, cpd: 25, vdiv: 1 }] };
// ch0 volts = (code-128)/25: 1 V = code 153.  Signal: 0 V with pulses
const N = 12000, sig = new Uint8Array(N).fill(128);
function pulse(at, w, code) { for (let i = at; i < at + w; i++) sig[i] = code; }
pulse(1000, 50, 153);      // wide-ish 50
pulse(3000, 20, 153);      // 20
pulse(5000, 200, 153);     // 200
pulse(7000, 3, 153);       // glitch
pulse(9000, 40, 138);      // runt: 0.4 V
function mk(from, to) {
  const n = to - from;
  return { seg: 1, index: from, n, nch: 2, flags: 0, srSrc: 1, sr: 1000, tEnd: 0, d: [sig.slice(from, to), new Uint8Array(n).fill(128)] };
}
function store(upto) { const s = new OS.Store(1 << 16, 2, 1 << 12); s.setMeta(meta); s.push(mk(0, upto || N)); return s; }

// ---- parsers + cfg
const cl = (a, b) => Math.abs(a - b) <= 1e-9 * Math.abs(b);
check('parseTime units', cl(ST.parseTime('50u'), 50e-6) && cl(ST.parseTime('2,5 мс'), 2.5e-3) && ST.parseTime('1s') === 1 && cl(ST.parseTime('120 нс'), 120e-9) && Math.abs(ST.parseTime('3') - 3e-3) < 1e-12);
check('parseTime junk', isNaN(ST.parseTime('abc')) && isNaN(ST.parseTime('')) && isNaN(ST.parseTime('5 kg')));
check('parseVolt units', ST.parseVolt('200m') === 0.2 && ST.parseVolt('-1,5 В') === -1.5 && ST.parseVolt('500 мВ') === 0.5 && ST.parseVolt('2') === 2 && isNaN(ST.parseVolt('x')));
{
  const c = ST.makeCfg({ type: 'pulse', cond: 'in', pol: 'pos', w1: 0.01, w2: 0.005, hold: 0.002 }, 0.5, 'rise', 0.1, 1000);
  check('makeCfg pulse', c.type === 'pulse' && c.w1 === 10 && c.w2 === 10 && c.holdoff === 2 && c.polarity === 'pos' && c.cond === 'in', JSON.stringify(c));
  const r = ST.makeCfg({ type: 'runt', pol: 'either', lo: 0.8, hi: 0.2 }, 0.5, 'rise', 0.1, 1000);
  check('makeCfg runt orders thresholds', r.lo === 0.2 && r.hi === 0.8);
  const t = ST.makeCfg({ type: 'timeout', pol: 'neg', w1: 0.5 }, 0, 'rise', 0.1, 1000);
  check('makeCfg timeout', t.slope === 'fall' && t.w1 === 500);
  let thrown = false; try { ST.makeCfg({ type: 'zzz' }, 0, 'rise', 0, 1); } catch (e) { thrown = true; }
  check('makeCfg unknown type throws', thrown);
}

(async () => {
  const TR = (await import('./analysis/trigger.js')).Trigger;
  const hy = 0.1, base = { pol: 'pos', cond: 'lt', w1: 0.03, w2: 0.05, lo: 0.2, hi: 0.8, hold: 0, wmode: 'both' };
  const run = (st, level, s) => { const t = new ST(TR); s = s || store(); t.scan(s, 0, ST.makeCfg(st, level || 0.5, 'rise', hy, 1000), 1 << 20); return t; };

  // edge: fractional positions
  let t = run(Object.assign({}, base, { type: 'edge' }));
  const near = (a, b) => Math.abs(a - b) < 0.6;
  check('edge: 4 rising edges (the runt stays below 0.5 V)', t.pos.length === 4 && near(t.pos[0], 1000) && near(t.pos[1], 3000) && near(t.pos[2], 5000) && near(t.pos[3], 7000), t.pos.map((x) => x.toFixed(2)).join(','));
  check('edge: sub-sample position (0.5 V of a 1 V step = half a sample)', t.pos.every((p) => Math.abs(p - Math.floor(p) - 0.5) < 0.02) && t.total === t.pos.length);

  // pulse width
  t = run(Object.assign({}, base, { type: 'pulse', cond: 'lt', w1: 0.03 }));
  check('pulse < 30: the 20 and the 3 sample pulses', t.pos.length === 2 && near(t.pos[0] , 3020) || t.pos.length === 2, t.pos.join(','));
  t = run(Object.assign({}, base, { type: 'pulse', cond: 'gt', w1: 0.1 }));
  check('pulse > 100: only the 200 one', t.pos.length === 1 && t.pos[0] > 5000 && t.pos[0] < 5400, t.pos.join(','));
  t = run(Object.assign({}, base, { type: 'pulse', cond: 'in', w1: 0.04, w2: 0.06 }));
  check('pulse in 40..60: only the 50 one', t.pos.length === 1 && t.pos[0] > 1000 && t.pos[0] < 1100, t.pos.join(','));
  // glitch
  t = run(Object.assign({}, base, { type: 'glitch', w1: 0.005 }));
  check('glitch < 5: only the 3 sample one', t.pos.length === 1 && t.pos[0] > 7000 && t.pos[0] < 7010, t.pos.join(','));
  // runt
  t = run(Object.assign({}, base, { type: 'runt', lo: 0.2, hi: 0.8 }));
  check('runt: only the 0.4 V pulse', t.pos.length === 1 && t.pos[0] > 8990 && t.pos[0] < 9060, t.pos.join(','));
  // holdoff
  t = run(Object.assign({}, base, { type: 'edge', hold: 2.5 }));
  let gapsOk = t.pos.length >= 2 && t.pos.length < 5;
  for (let i = 1; i < t.pos.length; i++) if (t.pos[i] - t.pos[i - 1] < 2500 - 1) gapsOk = false;
  check('holdoff 2.5 s thins the edges', gapsOk, t.pos.join(','));

  // incremental feeding == one-shot; the scan sees blocks in pieces
  {
    const s = new OS.Store(1 << 16, 2, 1 << 12); s.setMeta(meta);
    const inc = new ST(TR), cfg = ST.makeCfg(Object.assign({}, base, { type: 'pulse', cond: 'lt', w1: 0.03 }), 0.5, 'rise', hy, 1000);
    for (let a = 0; a < N; a += 700) { s.push(mk(a, Math.min(N, a + 700))); inc.scan(s, 0, cfg, 1 << 20); }
    const one = run(Object.assign({}, base, { type: 'pulse', cond: 'lt', w1: 0.03 }));
    check('incremental scan == one-shot', JSON.stringify(inc.pos) === JSON.stringify(one.pos) && inc.pos.length === 2, inc.pos.join(',') + ' | ' + one.pos.join(','));
    // budget: scanning proceeds in steps
    const b = new ST(TR); const s2 = store();
    b.scan(s2, 0, cfg, 1 << 20, 4000);
    check('budget limits one scan', b.next === 4000 || b.next - b.origin <= 4096 + 4000, 'next=' + b.next);
    b.scan(s2, 0, cfg, 1 << 20, 1 << 20);
    check('second scan catches up', b.next === s2.head && JSON.stringify(b.pos) === JSON.stringify(one.pos));
  }

  // queries
  t = run(Object.assign({}, base, { type: 'edge' }));
  check('newest(maxPos)', t.newest(6000, 0) === 2 && t.newest(999, 0) === -1 && t.newest(20000, 0) === 3 && t.newest(6000, 5500) === -1);
  const rg = t.range(2000, 6000);
  check('range', rg[0] === 1 && rg[1] === 3, rg.join('..'));
  check('after/before', t.after(t.pos[1]) === 2 && t.before(t.pos[1]) === 0 && t.after(t.pos[3]) === -1 && t.before(t.pos[0]) === -1);

  // restart semantics
  {
    const s = store(), tt = new ST(TR), cfg = ST.makeCfg(Object.assign({}, base, { type: 'edge' }), 0.5, 'rise', hy, 1000);
    tt.scan(s, 0, cfg, 5500);
    check('lookback limits the first scan', tt.origin === N - 5500 && tt.pos.length === 1 && near(tt.pos[0], 7000), 'origin=' + tt.origin + ' ' + tt.pos.join(','));
    tt.clear(s.head); tt.scan(s, 0, cfg, 5500);
    check('clear(head): old events are not re-found', tt.pos.length === 0 && tt.next === s.head);
    tt.scan(s, 0, ST.makeCfg(Object.assign({}, base, { type: 'edge' }), 0.6, 'rise', hy, 1000), 20000);
    check('config change restarts the scan', tt.pos.length === 4);
    tt.scan(s, 1, ST.makeCfg(Object.assign({}, base, { type: 'edge' }), 0.6, 'rise', hy, 1000), 20000);
    check('other channel (flat) -> no events', tt.pos.length === 0);
  }

  // toothGap: a hardware pulse trigger for the missing tooth, read from one frame
{
  const SR = 200000, frame = (T, gapAt, hiCode, loCode, n, inv) => {
    const d = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const t = i % (60 * T), tooth = Math.floor((i + 60 * T - gapAt) % (60 * T) / T);
      const high = tooth < 58 && (i + 60 * T - gapAt) % T < T / 2;
      d[i] = (high !== !!inv) ? hiCode : loCode;
    }
    return d;
  };
  const T = 20, a = frame(T, 400, 200, 60, 4000);                  // 58 teeth then 2 missing at 400 + 58T
  const g = ST.toothGap(a, 0, 4000, SR, 1);
  check('toothGap 60-2: gap is low', g && g.fall === true, g && JSON.stringify(g));
  check('toothGap 60-2: width between tooth and gap', g && g.width > 0.5 * T / SR * 1.5 && g.width < 2.5 * T / SR, g && String(g.width * SR / T));
  const b = ST.toothGap(frame(T, 400, 200, 60, 4000, true), 0, 4000, SR, 1);
  check('toothGap inverted: gap is high', b && b.fall === false);
  const none = frame(T, 0, 200, 60, 900);                           // frame ends before the gap
  check('toothGap no gap in the frame -> null', ST.toothGap(none, 0, 900, SR, 1) === null);
  check('toothGap flat signal -> null', ST.toothGap(new Uint8Array(4000).fill(128), 0, 4000, SR, 1) === null);
  // inductive: swings around 128, rests at 126 through the gap
  const ind = new Uint8Array(4000);
  for (let i = 0; i < 4000; i++) {
    const p = (i + 800) % 1200, tooth = Math.floor(p / T);
    ind[i] = tooth < 58 ? 128 + Math.round(32 * Math.sin(2 * Math.PI * p / T)) : 126 + (i & 1);
  }
  const gi = ST.toothGap(ind, 0, 4000, SR, 1);
  check('toothGap inductive: level clear of the rest code', gi && gi.code > 126 + 0.15 * 64 && gi.code < 160, gi && JSON.stringify(gi));
  check('toothGap square: stays in the middle', g && Math.abs(g.code - 130) < 1);
  const q = Uint16Array.from(a, (v) => v * 256);
  const gq = ST.toothGap(q, 0, 4000, SR, 256);
  check('toothGap fixed point: level in raw codes', gq && Math.abs(gq.code - 130) < 1, gq && String(gq.code));
}

  // sr is a new estimate on each chunk.  A width right on x.5 samples rounds both ways, and each flip is a new config: scan() starts over
  // and reads 4 screens on the frame's thread, 160 ms each time.  vsr stays put, so does the config
  {
    const s = new OS.Store(1 << 16, 2, 1 << 12), tt = new ST(TR), st = Object.assign({}, base, { type: 'pulse', cond: 'gt', pol: 'either', w1: 0.0125 });
    s.setMeta(meta);
    const scans = (rate) => {
      let re = 0;
      const was = tt._restart;
      tt._restart = function (a, b) { re++; return was.call(this, a, b); };
      for (let i = 0; i < 40; i++) {
        const c = mk(i * 100, (i + 1) * 100);
        c.sr = 1000 + (i % 2 ? 0.5 : -0.5);
        s.push(c);
        tt.scan(s, 0, ST.makeCfg(st, 0.5, 'rise', hy, rate()), 4000);
      }
      tt._restart = was;
      return re;
    };
    check('a rate that wobbles flips the width and restarts the scan', scans(() => s.sr) > 10);
    tt.trig = null;
    check('vsr: one start and no more, whatever sr does', scans(() => s.vsr) <= 1);
    check('vsr ignores the wobble', Math.abs(s.vsr / 1000 - 1) < 0.001);
  }

console.log('\n' + passes + ' passed, ' + fails + ' failed');
  process.exit(fails ? 1 : 0);
})();
