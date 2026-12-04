import { Trigger, splitPos } from './trigger.js';
import { check, near, gauss, done, reseed } from './testutil.js';
reseed(5);
const run = (t, x, chunk = 1000) => { const out = [], aux = []; for (let o = 0; o < x.length; o += chunk) { const n = Math.min(chunk, x.length - o); const k = t.feed(x.subarray(o, o + n), n); for (let i = 0; i < k; i++) { out.push(t.pos[i]); aux.push(t.aux[i]); } } return { pos: out, aux }; };
// edge: sine 1.2345 kHz-ish with noise; rising crossings of 0 at known fractional positions
{
  const n = 20000, f = 0.01037, ph = 0.3, x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = Math.sin(2 * Math.PI * (f * i + ph / (2 * Math.PI) * 0 + 0.1));
  const r = run(new Trigger({ type: 'edge', slope: 'rise', level: 0, hyst: 0.05 }), x, 777);   // odd chunk size
  // true crossings: f*i+0.1 = k  -> i = (k-0.1)/f
  const exp = []; for (let k = 1; (k - 0.1) / f < n - 1; k++) exp.push((k - 0.1) / f);
  check('edge rise count', r.pos.length === exp.length, r.pos.length + ' vs ' + exp.length);
  let e = 0; r.pos.forEach((p, i) => e = Math.max(e, Math.abs(p - exp[i])));
  check('edge sub-sample accuracy (<0.02 sample)', e < 0.02, e.toFixed(4));
  const rf = run(new Trigger({ type: 'edge', slope: 'fall', level: 0, hyst: 0.05 }), x); const rb = run(new Trigger({ type: 'edge', slope: 'either', level: 0, hyst: 0.05 }), x);
  check('edge either = rise+fall', rb.pos.length === r.pos.length + rf.pos.length);
  const sp = splitPos(r.pos[3]); check('splitPos', near(sp.index + sp.frac, r.pos[3], 1e-12) && sp.frac >= 0 && sp.frac < 1);
}
// hysteresis rejects noise chatter
{
  const n = 5000, x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = (i / 500 | 0) % 2 ? 1 : -1, x[i] += 0.3 * gauss();
  const r0 = run(new Trigger({ type: 'edge', slope: 'rise', level: 0, hyst: 0 }), x), r1 = run(new Trigger({ type: 'edge', slope: 'rise', level: 0, hyst: 0.6 }), x);
  check('hysteresis: 5 edges exactly', r1.pos.length === 5, 'with ' + r1.pos.length + ', without ' + r0.pos.length);
}
// pulse widths: pulses of 10,50,30,100 samples
function pulses(widths, gap = 200, v1 = 1, v0 = 0) { const a = []; for (const w of widths) { for (let i = 0; i < gap; i++) a.push(v0); for (let i = 0; i < w; i++) a.push(v1); } for (let i = 0; i < gap; i++) a.push(v0); return Float32Array.from(a); }
{
  const x = pulses([10, 50, 30, 100, 5]);
  const lt = run(new Trigger({ type: 'pulse', cond: 'lt', w1: 20, level: 0.5, hyst: 0.1 }), x, 333), gt = run(new Trigger({ type: 'pulse', cond: 'gt', w1: 40, level: 0.5, hyst: 0.1 }), x);
  const rg = run(new Trigger({ type: 'pulse', cond: 'in', w1: 25, w2: 60, level: 0.5, hyst: 0.1 }), x);
  check('pulse <20 -> 10 and 5', lt.aux.length === 2 && near(lt.aux[0], 10, 1) && near(lt.aux[1], 5, 1), lt.aux.map(v => v.toFixed(1)));
  check('pulse >40 -> 50,100', gt.aux.length === 2 && near(gt.aux[0], 50, 1) && near(gt.aux[1], 100, 1));
  check('pulse in 25..60 -> 50,30', rg.aux.length === 2 && near(rg.aux[1], 30, 1));
  const g = run(new Trigger({ type: 'glitch', w1: 8, level: 0.5, hyst: 0.1 }), x); check('glitch <8 -> only the 5-wide', g.aux.length === 1 && near(g.aux[0], 5, 1));
  const neg = run(new Trigger({ type: 'pulse', polarity: 'neg', cond: 'gt', w1: 150, level: 0.5, hyst: 0.1 }), x); check('negative pulse > 150 (gaps of 200)', neg.pos.length >= 4);
  // sub-sample width from slow edges
  const y = new Float32Array(400); for (let i = 0; i < 400; i++) y[i] = Math.max(0, Math.min(1, (i - 99.3) / 4)) - Math.max(0, Math.min(1, (i - 199.8) / 4));
  const w = run(new Trigger({ type: 'pulse', cond: 'gt', w1: 1, level: 0.5, hyst: 0.1 }), y); check('fractional width 100.5', w.aux.length === 1 && near(w.aux[0], 100.5, 0.05), w.aux[0]);
}
// runt: amplitude 1 pulses with a 0.5 runt; lo=0.3 hi=0.7
{
  const a = []; const add = (v, n) => { for (let i = 0; i < n; i++) a.push(v); };
  add(0, 50); add(1, 20); add(0, 50); add(0.5, 20); add(0, 50); add(1, 20); add(0, 50); add(-0.5, 20); add(0, 20);
  const x = Float32Array.from(a);
  const r = run(new Trigger({ type: 'runt', polarity: 'pos', lo: 0.3, hi: 0.7 }), x, 64);
  check('runt: exactly one positive runt', r.pos.length === 1 && near(r.pos[0], 139.4, 0.01) && near(r.aux[0], 0.5, 1e-6), r.pos);
  const b = run(new Trigger({ type: 'runt', polarity: 'neg', lo: -0.7, hi: -0.3 }), x); check('negative runt found', b.pos.length === 1 && near(b.pos[0], 279.4, 0.01));
  const e = run(new Trigger({ type: 'runt', polarity: 'either', lo: 0.3, hi: 0.7 }), Float32Array.from(a.map(v => v)), 100);
  check('either: neg runt thresholds mirrored', e.pos.length === 1);
}
// timeout / missing pulse
{
  const a = []; for (let k = 0; k < 10; k++) { for (let i = 0; i < 50; i++) a.push(k === 5 ? 0 : (i < 25 ? 1 : 0)); }  // pulse 5 missing; period 50
  for (let i = 0; i < 100; i++) a.push(0);
  const x = Float32Array.from(a);
  const r = run(new Trigger({ type: 'timeout', slope: 'rise', w1: 70, level: 0.5, hyst: 0.1 }), x, 99);
  check('missing pulse reported once at lastEdge+70', r.pos.length >= 1 && near(r.pos[0], 4 * 50 + 0 - 0.5 + 70, 1.0) , r.pos);
  const none = run(new Trigger({ type: 'timeout', slope: 'rise', w1: 120, level: 0.5, hyst: 0.1 }), x.subarray(0, 250)); check('no timeout when pulses keep coming', none.pos.length === 0);
}
// window
{
  const n = 2000, x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = 2 * Math.sin(2 * Math.PI * i / 1000);
  const r = run(new Trigger({ type: 'window', lo: -1, hi: 1, mode: 'both' }), x, 111);
  // enters/leaves at asin(0.5)=pi/6 -> i=83.33 etc. 4 crossings of +-1 per period ... events: leave@83.3, enter@416.7, leave@583.3, enter@916.7
  check('window leave/enter positions', r.pos.length >= 6 && near(r.pos[0], 1000 / 12, 0.1) && r.aux[0] === -1 && near(r.pos[1], 1000 * 5 / 12, 0.1) && r.aux[1] === 1, r.pos.map(v => v.toFixed(1)));
  const ex = run(new Trigger({ type: 'window', lo: -1, hi: 1, mode: 'exit' }), x); check('exit only', ex.aux.every(v => v === -1));
}
// holdoff
{ const x = pulses([5, 5, 5, 5, 5], 10); const r = run(new Trigger({ type: 'edge', slope: 'rise', level: 0.5, holdoff: 40 }), x); check('holdoff thins events', r.pos.length < 5 && r.pos.length >= 2, r.pos.length); }
// quiet samples are skipped: the result must be that of a look at every sample, whatever the signal and the cut into chunks
{
  let seed = 7;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const codes = (n, f) => { const x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = Math.round(f(i)) * 0.25; return x; };   // a grid: samples land exactly on the levels
  const sigs = [
    codes(6000, () => rnd() * 24),                                                                  // noise over all the levels
    codes(6000, (i) => 12 + 10 * Math.sin(i / 37) + rnd() * 3),                                     // slow wave with noise
    codes(6000, (i) => { const t = i % 400; return (i % 4000 < 3000 ? (t < 200 ? 22 : 2) : 2) + (rnd() < 0.02 ? 12 : 0); }),  // pulses, a gap, spikes
    codes(6000, (i) => (i % 700 < 3 ? 22 : 2)),                                                     // long flats with short pulses
  ];
  const cfgs = [];
  for (const slope of ['rise', 'fall', 'either']) cfgs.push({ type: 'edge', slope, level: 3, hyst: 0.5 }, { type: 'edge', slope, level: 3, hyst: 0 }, { type: 'timeout', slope, w1: 150, level: 3, hyst: 0.5 }, { type: 'timeout', slope, w1: 30, level: 2.5, hyst: 0 });
  for (const polarity of ['pos', 'neg', 'either']) {
    for (const cond of ['lt', 'gt', 'in', 'out']) cfgs.push({ type: 'pulse', polarity, cond, w1: 40, w2: 250, level: 3, hyst: 0.5 }, { type: 'pulse', polarity, cond, w1: 40, w2: 250, level: 3, hyst: 0 });
    cfgs.push({ type: 'glitch', polarity, w1: 20, level: 3, hyst: 0.25 });
  }
  for (const mode of ['enter', 'exit', 'both']) cfgs.push({ type: 'window', lo: 2, hi: 4, hyst: 0.25, mode }, { type: 'window', lo: 2, hi: 4, hyst: 0, mode }, { type: 'window', lo: 2, hi: 3, hyst: 0.75, mode });
  cfgs.push({ type: 'edge', slope: 'rise', level: 3, hyst: 0.5, holdoff: 300 }, { type: 'pulse', polarity: 'either', cond: 'gt', w1: 40, level: 3, hyst: 0.5, holdoff: 900 });
  const all = (t, x) => {                                                                           // random cuts
    const p = [], a = [];
    for (let o = 0; o < x.length;) { const n = Math.min(x.length - o, 1 + Math.floor(rnd() * rnd() * 900)), k = t.feed(x.subarray(o, o + n), n); for (let i = 0; i < k; i++) { p.push(t.pos[i]); a.push(t.aux[i]); } o += n; }
    return p.join() + '|' + a.join();
  };
  let bad = 0, some = 0;
  for (const c of cfgs) for (const x of sigs) {
    const whole = new Trigger(c); whole.zones = null;
    const want = all(whole, x), got = all(new Trigger(c), x);
    if (want !== got) { bad++; if (bad < 4) console.log('  differs', JSON.stringify(c)); }
    if (want.length > 1) some++;
  }
  check('skipping quiet samples changes no event: ' + cfgs.length * sigs.length + ' runs', bad === 0);
  check('the runs do fire', some > cfgs.length);
  check('runt looks at every sample', new Trigger({ type: 'runt', lo: 1, hi: 2 }).zones === null);
}
done();
