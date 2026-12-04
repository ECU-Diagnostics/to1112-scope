// node web/segments.test.js  — no dependencies
'use strict';
const OS = require('./stream.js');
const Seg = require('./segments.js');
const C = require('./core.js');

let fails = 0, passes = 0;
function check(name, cond, info) {
  if (cond) { passes++; console.log('  ok   ' + name + (info ? '  (' + info + ')' : '')); }
  else { fails++; console.log('  FAIL ' + name + (info ? '  (' + info + ')' : '')); }
}
const meta = { type: 'stream', seg: 1, from_index: 0, nch: 2, tdiv: 0.05, sr_nominal: 1000, trig_pos: 0.5, ch: [{ zero: 128, cpd: 25, vdiv: 1 }, { zero: 128, cpd: 25, vdiv: 1 }] };
// pulses (100 -> 200 for 10 samples) starting at these samples
const starts = [50, 150, 250, 350, 450, 700, 800, 900];
const isHigh = (i) => starts.some((s) => i >= s && i < s + 10);
function mkStore() {
  const st = new OS.Store(1 << 16, 2, 1 << 12);
  st.setMeta(meta);
  const n = 1200, a = new Uint8Array(n), b = new Uint8Array(n);
  for (let i = 0; i < n; i++) { a[i] = isHigh(i) ? 200 : 100; b[i] = 128 + (i % 7); }
  st.push({ seg: 1, index: 0, n, nch: 2, flags: 0, srSrc: 1, sr: 1000, tEnd: 0, d: [a, b] });
  return st;
}
const T = 150;                                    // code level between 100 and 200

console.log('SegStore');
{
  const s = new Seg.SegStore(3);
  const mk = (t) => ({ t, sr: 1000, pre: 1, ch: [new Float32Array(4)], src: 'stream' });
  let dropped = 0;
  for (let i = 0; i < 5; i++) dropped += s.add(mk(i));
  check('keeps last N', s.length === 3 && s.segs[0].t === 2 && dropped === 2 && s.total === 5);
  check('dt', Math.abs(s.dt(1) - 1) < 1e-12 && isNaN(s.dt(0)));
  s.setMax(1); check('setMax trims', s.length === 1 && s.samples === 4);
  const b = new Seg.SegStore(100, 10);
  for (let i = 0; i < 5; i++) b.add(mk(i));
  check('sample budget', b.length === 2 && b.samples === 8, 'len ' + b.length);
  b.clear(); check('clear', b.length === 0 && b.samples === 0);
}

console.log('stream harvest');
{
  const st = mkStore();
  const ev = (from, to) => Seg.edgeEvents(st, 0, from, to, T, true, 20);
  const state = { next: 0, resets: -1 };
  let out = Seg.harvestStream(st, state, () => [], 10, 30, 2);
  check('first call only arms', out.length === 0 && state.next === st.head);
  state.next = 0;
  out = Seg.harvestStream(st, state, ev, 10, 30, 2);
  check('8 segments', out.length === 8, 'n=' + out.length);
  const t = out.map((s) => s.t * 1000);
  check('timestamps from positions', Math.abs(t[0] - 50) < 1 && Math.abs(t[1] - t[0] - 100) < 0.5 && Math.abs(t[5] - t[4] - 250) < 0.5, t.map((x) => x.toFixed(1)).join(','));
  check('window layout', out[0].ch[0].length === 40 && out[0].pre === 10 && out[0].ch.length === 2);
  const v = out[0].ch[0], hi = (200 - 128) / 25, lo = (100 - 128) / 25;
  check('volts: pre low, post high', Math.abs(v[5] - lo) < 1e-5 && Math.abs(v[15] - hi) < 1e-5);
  check('trigger sample is at pre', v[9] < 0 && v[11] > 0);
  const stt = Seg.statsOf(out[0], 0);
  check('stats', Math.abs(stt.vpp - (hi - lo)) < 1e-5 && stt.max > stt.mean && stt.mean > stt.min && stt.rms > 0);
  const again = Seg.harvestStream(st, state, ev, 10, 30, 2);
  check('no duplicates on the next call', again.length === 0);
  // an event whose window is not complete yet waits for more samples
  const st2 = new OS.Store(1 << 16, 2, 1 << 12); st2.setMeta(meta);
  const a = new Uint8Array(100).fill(100), b = new Uint8Array(100).fill(128);
  for (let i = 90; i < 100; i++) a[i] = 200;
  st2.push({ seg: 1, index: 0, n: 100, nch: 2, flags: 0, srSrc: 1, sr: 1000, tEnd: 0, d: [a, b] });
  const s2 = { next: 0, resets: st2.resets };
  const ev2 = (f, to) => Seg.edgeEvents(st2, 0, f, to, T, true, 0);
  check('incomplete window postponed', Seg.harvestStream(st2, s2, ev2, 10, 30, 2).length === 0);
  st2.push({ seg: 1, index: 100, n: 100, nch: 2, flags: 0, srSrc: 1, sr: 1000, tEnd: 0, d: [new Uint8Array(100).fill(200), new Uint8Array(100).fill(128)] });
  const o2 = Seg.harvestStream(st2, s2, ev2, 10, 30, 2);
  check('...and delivered later', o2.length === 1 && Math.abs(o2[0].t * 1000 - 89.5) < 1.5, o2.length ? (o2[0].t * 1000).toFixed(2) : '');
  const st3 = mkStore(), s3 = { next: 0, resets: -1 };
  Seg.harvestStream(st3, s3, () => [], 5, 5, 2);
  st3.reset(2, 5000);
  check('stream reset re-arms', Seg.harvestStream(st3, s3, () => [1], 5, 5, 2).length === 0 && s3.resets === st3.resets);
}

console.log('edgeEvents');
{
  const st = mkStore();
  const e = Seg.edgeEvents(st, 0, 0, st.head, T, true, 0);
  check('all rising edges ascending', e.length === 8 && e.every((x, i) => i === 0 || x > e[i - 1]), 'n=' + e.length);
  const f = Seg.edgeEvents(st, 0, 0, st.head, T, false, 0);
  check('falling edges', f.length === 8 && Math.abs(f[0] - 59.5) < 1, 'n=' + f.length);
  check('holdoff gap', Seg.edgeEvents(st, 0, 0, st.head, T, true, 150).length === 5);
  check('max newest', Seg.edgeEvents(st, 0, 0, st.head, T, true, 0, 3).length === 3);
}

console.log('frames');
{
  const n = 100, data = new Uint8Array(2 * n);
  for (let i = 0; i < n; i++) { data[i] = 128 + i; data[n + i] = 128; }
  const hdr = { seq: 5, nch: 2, npts: n, sr: 1e6, trig_pos: 0.25, roll: false, t: 1000.5, age_ms: 500, ch: [{ zero: 128, cpd: 25, vdiv: 1 }, { zero: 128, cpd: 25, vdiv: 1 }] };
  const s = Seg.segFromFrame({ hdr, data, nch: 2, npts: n }, 2);
  check('frame -> segment', s.ch.length === 2 && s.pre === 25 && s.sr === 1e6 && Math.abs(s.t - 1000) < 1e-9 && Math.abs(s.ch[0][50] - 2) < 1e-6);
  const fp = Seg.segFromFrame({ hdr: Object.assign({}, hdr), data: Uint16Array.from(data, (x) => x * 256), nch: 2, npts: n, fp: true }, 2);
  check('16-bit frame', Math.abs(fp.ch[0][50] - 2) < 1e-6);
  check('roll frame skipped', Seg.segFromFrame({ hdr: { roll: true } }, 2) === null);
  const rt = C.decodeFrame(C.encodeFrame(hdr, data));
  check('decodeFrame round trip', Math.abs(Seg.segFromFrame(rt, 2).ch[0][99] - 99 / 25) < 1e-5);
}

console.log('csv');
{
  const s = new Seg.SegStore(10);
  s.add({ t: 1, sr: 1000, pre: 1, ch: [Float32Array.from([0, 1, 2]), Float32Array.from([3, 4, 5])], src: 'frame' });
  s.add({ t: 1.5, sr: 1000, pre: 1, ch: [Float32Array.from([6, 7, 8]), Float32Array.from([9, 9, 9])], src: 'frame' });
  const lines = Seg.toCsv(s, [0, 1]).trim().split('\n');
  check('csv layout', lines.length === 1 + 2 * 5 && lines[0] === '# segments: 2' && lines[2] === 'segment,t_rel_s,ch1_V,ch2_V', lines[1]);
  check('csv rel time + dt', lines[3].startsWith('0,-1.000000e-3,0.00000,3.00000') && lines[6].includes('dt=0.500000000'));
  check('csv single', Seg.toCsv(s, [1]).split('\n').length === 1 + 5 + 1);
}

console.log('overlay (canvas calls)');
{
  const calls = { move: 0 };   // grid lines also use moveTo; compare overlay vs single
  const c = new Proxy({}, { get: (_, k) => (k === 'moveTo' ? () => calls.move++ : () => {}), set: () => true });
  const s = new Seg.SegStore(10);
  for (let j = 0; j < 4; j++) s.add({ t: j, sr: 1000, pre: 2, ch: [Float32Array.from([0, 0, 1, 1, 0])], src: 'frame' });
  const r = Seg.drawOverlay(c, s, { w: 200, h: 100, k: 0, sel: 2, all: true });
  check('overlay draws every segment + selected', r && r.hi > 1 && r.lo < 0 && calls.move >= 5);
  const dAll = calls.move;
  calls.move = 0;
  Seg.drawOverlay(c, s, { w: 200, h: 100, k: 0, sel: 2, all: false });
  check('single draws one', dAll - calls.move >= 4 && calls.move >= 1, dAll + ' vs ' + calls.move);
  check('empty -> null', Seg.drawOverlay(c, new Seg.SegStore(), { w: 10, h: 10, k: 0, sel: -1, all: true }) === null);
}

console.log(fails ? fails + ' FAILED' : 'all ' + passes + ' passed');
process.exit(fails ? 1 : 0);
