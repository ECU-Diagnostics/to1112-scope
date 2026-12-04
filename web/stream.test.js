// node web/stream.test.js  — no dependencies
'use strict';
const OS = require('./stream.js');

let fails = 0, passes = 0;
function check(name, cond, info) {
  if (cond) { passes++; console.log('  ok   ' + name + (info ? '  (' + info + ')' : '')); }
  else { fails++; console.log('  FAIL ' + name + (info ? '  (' + info + ')' : '')); }
}
let seed = 7;
function rnd() { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }

function mkChunk(seg, index, n, f, flags) {
  const a = new Uint8Array(n), b = new Uint8Array(n);
  for (let i = 0; i < n; i++) { a[i] = f(index + i); b[i] = 255 - a[i]; }
  return { seg, index, n, nch: 2, flags: flags || 0, srSrc: 1, sr: 1000, tEnd: 0, d: [a, b] };
}
function encode(c) {
  const ab = new ArrayBuffer(40 + 2 * c.n), dv = new DataView(ab);
  dv.setUint32(0, 0x53314f54, true);
  dv.setUint32(4, c.index % 4294967296, true); dv.setUint32(8, Math.floor(c.index / 4294967296), true);
  dv.setUint32(12, c.seg, true); dv.setUint32(16, c.n, true);
  dv.setUint8(20, c.flags); dv.setUint8(21, 2); dv.setUint8(22, 1);
  dv.setFloat64(24, c.sr, true); dv.setFloat64(32, 5, true);
  new Uint8Array(ab, 40, c.n).set(c.d[0]); new Uint8Array(ab, 40 + c.n, c.n).set(c.d[1]);
  return ab;
}
const meta = (seg, from) => ({ type: 'stream', seg, from_index: from, nch: 2, tdiv: 0.05, sr_nominal: 8000, trig_pos: 0.5, ch: [{ zero: 128, cpd: 25, vdiv: 1 }, { zero: 100, cpd: 25, vdiv: 2 }] });
const wave = (i) => (i * 2654435761 >>> 0) % 251;     // pseudo random codes

// ---- decode round trip
{
  const c = mkChunk(3, 5000000000, 100, (i) => i & 255, 5);
  const r = OS.decodeChunk(encode(c));
  check('decode index>2^32', r.index === 5000000000 && r.seg === 3 && r.n === 100 && r.flags === 5);
  check('decode data', r.d[0][7] === ((5000000007) & 255) && r.d[1][7] === 255 - r.d[0][7]);
  check('decode rejects junk', OS.decodeChunk(new ArrayBuffer(10)) === null && OS.decodeChunk(new ArrayBuffer(100)) === null);
}

// ---- pyramid vs brute force, incl. wrap
{
  const cap = 1 << 16, st = new OS.Store(cap);
  st.setMeta(meta(1, 1000));
  let idx = 1000;
  for (let n = 0; n < 40; n++) { const len = 1 + Math.floor(rnd() * 9000); st.push(mkChunk(1, idx, len, wave)); idx += len; }
  check('wrapped (tail moved)', st.tail === st.head - cap && st.head === idx, 'head=' + st.head);
  let bad = 0;
  for (let t = 0; t < 3000; t++) {
    const len = 1 + Math.floor(rnd() * (t < 1500 ? 300 : 40000));
    const a = st.tail + Math.floor(rnd() * (cap - len));
    for (let k = 0; k < 2; k++) {
      let mn = 255, mx = 0;
      for (let i = a; i < a + len; i++) { const v = wave(i); const w = k ? 255 - v : v; if (w < mn) mn = w; if (w > mx) mx = w; }
      let sum = 0;
      for (let i = a; i < a + len; i++) { const v = wave(i); sum += k ? 255 - v : v; }
      st.range(k, a, a + len);
      if (st.rmn !== mn || st.rmx !== mx || Math.abs(st.rmean - sum / len) > 1e-9) bad++;
    }
  }
  check('range min/max/mean == brute force', bad === 0, 'bad=' + bad);
  check('range clamps to stored data', st.range(0, st.head + 5, st.head + 9) === false && st.range(0, st.tail - 100, st.tail + 10) === true);
}

// ---- hires on a long timebase: column means as a thin line instead of the min/max noise band
{
  const cap = 1 << 18, st = new OS.Store(cap);
  st.setMeta(meta(1, 0));
  const slow = (i) => 100 + Math.round(40 * Math.sin(i / 40000)), noisy = (i) => slow(i) + (i & 1 ? 30 : -30);
  for (let i = 0; i < cap; i += 8192) st.push(mkChunk(1, i, 8192, noisy));
  const W = 200, H = 400, out = new Float32Array(4 * (W + 8)), span = cap - 1, spp = span / W;
  const env = st.trace(0, 0, span, W, { vdiv: 1, offset: 0, H, hires: 1 }, out);
  let band = 0;
  for (let j = 0; j < env.count; j += 2) band = Math.max(band, Math.abs(out[2 * j + 1] - out[2 * j + 3]));
  const r = st.trace(0, 0, span, W, { vdiv: 1, offset: 0, H, hires: 16 }, out);
  const yl = st.yLut(st.calAt(0), 0, 1, 0, H);
  let worst = 0;
  for (let j = 0; j < r.count; j++) {
    const x = out[2 * j], a = Math.floor((x - 0.5) * spp), b = Math.floor((x + 0.5) * spp);
    let s = 0; for (let i = a; i < b; i++) s += noisy(i);
    worst = Math.max(worst, Math.abs(out[2 * j + 1] - (yl[0] + s / (b - a) * (yl[1] - yl[0]))));
  }
  check('hires long timebase: one mean vertex per column (strip)', env.prim === 'lines' && band > 20 && r.prim === 'strip' && r.count === W, 'band=' + band + ' n=' + r.count);
  check('hires long timebase: vertex = column mean', worst < 1e-3, 'worst=' + worst);
}

// ---- gaps are hold-last filled and recorded; big gap resets
{
  const st = new OS.Store(1 << 16);
  st.setMeta(meta(1, 0));
  st.push(mkChunk(1, 0, 100, () => 50));
  st.push(mkChunk(1, 300, 100, () => 200, 1));
  check('gap filled', st.head === 400 && st.at(0, 150) === 50 && st.at(0, 350) === 200);
  check('gap recorded', st.gaps.length === 1 && st.gaps[0].a === 100 && st.gaps[0].b === 300);
  st.range(0, 100, 300);
  check('gap range const', st.rmn === 50 && st.rmx === 50);
  st.push(mkChunk(1, 350, 100, () => 7));                    // overlap trims
  check('overlap trimmed', st.head === 450 && st.at(0, 399) === 200 && st.at(0, 400) === 7);
  const r0 = st.resets;
  st.push(mkChunk(1, 100000, 10, () => 1));
  check('huge gap resets', st.resets === r0 + 1 && st.head === 100010 && st.tail === 100000);
  st.push(mkChunk(2, 0, 10, () => 9));
  check('new seg resets', st.seg === 2 && st.head === 10 && st.gaps.length === 0);
}

// ---- calibration list
{
  const st = new OS.Store(1 << 16);
  st.setMeta(meta(1, 0));
  st.push(mkChunk(1, 0, 1000, () => 128));
  const m2 = meta(1, 1000); m2.ch[0].vdiv = 5;
  st.setMeta(m2);
  st.push(mkChunk(1, 1000, 1000, () => 128));
  check('cal lookup', st.calAt(10).ch[0].vdiv === 1 && st.calAt(1500).ch[0].vdiv === 5 && st.cals.length === 2);
  const v = st.voltLut(st.calAt(1500), 0);
  check('volt lut', Math.abs(v[153] - 25 / 25 * 5) < 1e-5);
}

// ---- trace builder
{
  const st = new OS.Store(1 << 20);
  st.setMeta(meta(1, 0));
  // 1 kHz-ish square wave: period 100 samples
  st.push(mkChunk(1, 0, 400000, (i) => (i % 100) < 50 ? 200 : 60));
  const W = 1000, out = new Float32Array(4 * (W + 8)), ui = { vdiv: 1, offset: 0, H: 800 };
  let r = st.trace(0, 399000 - 100000, 100000, W, ui, out);      // spp=100
  check('decimated -> lines, <=W cols', r.prim === 'lines' && r.count <= 2 * W && r.count >= 2 * (W - 2), 'count=' + r.count);
  const yHi = 400 - (200 - 128) / 25 * 100, yLo = 400 - (60 - 128) / 25 * 100;
  let okc = true;
  for (let c = 0; c < r.count; c += 2) if (Math.abs(out[2 * c + 1] - yHi) > 1e-3 || Math.abs(out[2 * c + 3] - yLo) > 1e-3) okc = false;
  check('each column spans the full swing (envelope kept)', okc);
  r = st.trace(0, 399000, 500, W, ui, out);                      // spp=0.5 -> strip
  check('zoomed -> strip over samples', r.prim === 'strip' && r.count >= 500 && r.count <= 505, 'count=' + r.count);
  check('strip x spacing 2px', Math.abs(out[2] - out[0] - 2) < 1e-4);
  const np = st.points(0, 399000, 500, W, ui, out);
  check('points', np >= 500 && np <= 501);
  // timing: 1000 columns over 16M window must be O(pixels)
  const big = new OS.Store(1 << 24);
  big.setMeta(meta(1, 0));
  for (let i = 0; i < 16; i++) big.push(mkChunk(1, i * 1048576, 1048576, wave));
  const o2 = new Float32Array(4 * (1920 + 8));
  const t0 = process.hrtime.bigint();
  for (let f = 0; f < 50; f++) { big.trace(0, f * 1000, 15000000, 1920, ui, o2); big.trace(1, f * 1000, 15000000, 1920, ui, o2); }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6 / 50;
  check('full-history frame (2ch,1920px) fast', ms < 8, ms.toFixed(2) + ' ms/frame');
}

// ---- trigger search
// trigger on real sensor-like edges: slow, noisy, level near the bottom of the swing
{
  const noise = () => Math.round((rnd() - 0.5) * 6);
  const saw = (i) => 100 + Math.floor(40 * ((i % 1100) / 1100)) + noise();
  const st = new OS.Store(1 << 20);
  st.setMeta(meta(1, 0));
  st.push(mkChunk(1, 0, 200000, (i) => { const q = 2 * Math.PI * i / 20000; return Math.round(128 + 40 * Math.sin(q)); }));
  let t = st.findTrigger(0, 0, 200000, 128, true, 4);
  check('slow sine (0.01 code/sample) triggers', Math.abs(t % 20000 - 20000) <= 50, 't=' + t);
  t = st.findTrigger(0, 185000, 200000, 128, false, 4);
  check('slow sine: the arm is before the search window', t > 185000 && Math.abs(t % 20000 - 10000) <= 50, 't=' + t);
  const s2 = new OS.Store(1 << 20);
  s2.setMeta(meta(1, 0));
  s2.push(mkChunk(1, 0, 200000, (i) => { const q = i % 1100; return q < 550 ? 90 + Math.floor(q / 14) + noise() : 170 - Math.floor((q - 550) / 14) + noise(); }));
  const hy = s2.trigHyst(0, 0, 200000, 112, true), got = [];
  let to = 200000;
  for (let n = 0; n < 40; n++) { const q = s2.findTrigger(0, 0, to, 112, true, hy); if (q < 0) break; got.push(q); to = q - 1; }
  const step = got.slice(1).map((v, i) => got[i] - v);
  check('noisy ramp: every period once, no doubles', step.length === 39 && step.every((v) => Math.abs(v - 1100) < 60), 'hyst ' + hy + ', ' + Math.min(...step) + '..' + Math.max(...step));
  const s3 = new OS.Store(1 << 20);
  s3.setMeta(meta(1, 0));
  s3.push(mkChunk(1, 0, 20000, (i) => (i % 1100) < 900 ? 127 : 137));
  const h3 = s3.trigHyst(0, 0, 20000, 128, true);
  check('level one code above the bottom still arms', s3.findTrigger(0, 0, 20000, 128, true, h3) >= 0 && h3 < 1.01, 'hyst ' + h3);
  const s4 = new OS.Store(1 << 20);
  s4.setMeta(meta(1, 0));
  s4.push(mkChunk(1, 0, 20000, (i) => 128));
  check('flat signal: no trigger', s4.findTrigger(0, 0, 20000, 100, true, 2) === -1);
}
{
  const st = new OS.Store(1 << 20);
  st.setMeta(meta(1, 0));
  st.push(mkChunk(1, 0, 200000, (i) => (i % 5000) < 2500 ? 100 : 160));    // rises at k*5000+2500? no: 100 first then 160
  // rising edges (100 -> 160) at i = 2500 + 5000k ; falling at 5000k
  let t = st.findTrigger(0, 0, 200000, 130, true);
  check('newest rising edge', t === 197500, 't=' + t);
  t = st.findTrigger(0, 0, 200000, 130, false);
  check('newest falling edge', t === 195000, 't=' + t);
  t = st.findTrigger(0, 197500, 200000, 130, true);
  check('nothing newer than from', t === -1);
  t = st.findTrigger(0, 0, 200000, 250, true);
  check('level never reached', t === -1);
  t = st.findTrigger(0, 0, 197500, 130, true);
  check('"to" is exclusive', t === 192500, 't=' + t);
  // noisy edge must not retrigger inside the edge
  const st2 = new OS.Store(1 << 16); st2.setMeta(meta(1, 0));
  const arr = [100, 100, 100, 100, 100, 100, 100, 100, 100, 131, 129, 131, 129, 131, 160, 160];
  st2.push(mkChunk(1, 0, arr.length, (i) => arr[i]));
  t = st2.findTrigger(0, 0, arr.length, 130, true);
  check('hysteresis keeps first crossing of noisy edge as newest ok', t === 11 || t === 13 || t === 9, 't=' + t);
}

// ---- measurement window + clip
{
  const st = new OS.Store(1 << 16); st.setMeta(meta(1, 0));
  st.push(mkChunk(1, 0, 10000, () => 153));
  const v = new Float32Array(4096), n = st.window(0, 0, 10000, v);
  check('window newest 4096 volts', n === 4096 && Math.abs(v[0] - 1) < 1e-5);
  check('no clip', st.clip(0, 0, 10000) === 0);
  st.push(mkChunk(1, 10000, 5000, () => 255));
  check('clip high', st.clip(0, 10000, 15000) === 1 && st.clip(1, 10000, 15000) === -1);
}

// ---- hi-res mean in the strip branch
{
  const st = new OS.Store(1 << 16);
  st.setMeta(meta(1, 0));
  st.push(mkChunk(1, 0, 64, (i) => (i & 1 ? 101 : 100)));
  check('mean keeps fraction', Math.abs(st.mean(0, 10, 2) - 100.5) < 1e-9 && st.mean(0, 10, 1) === 100);
  const out = new Float32Array(4 * 200), ui = { vdiv: 1, offset: 0, H: 400 };
  st.trace(0, 0, 64, 640, ui, out);                        // 10 px/sample: strip
  const y0 = out[21], y1 = out[23];
  st.trace(0, 0, 64, 640, Object.assign({ hires: 2 }, ui), out);
  check('hi-res strip y is the in-between value', Math.abs(out[21] - (y0 + y1) / 2) < 1e-3 && y0 !== y1, out[21].toFixed(3));
}

// ---- smooth roll head
{
  const rh = new OS.RollHead();
  let head = 0, t = 0, prev = null, maxJump = 0, bad = 0;
  const sr = 16000;
  for (let f = 0; f < 600; f++) {               // 60 fps display, chunks every 30 ms with jitter
    t += 1000 / 60;
    while (head < ((t - 17) / 1000) * sr && f % 1 === 0) { head += 480; rh.noteChunk(t); if (head > t / 1000 * sr) break; }
    const p = rh.step(t, head, sr);
    if (prev !== null && f > 60) { const dj = p - prev; maxJump = Math.max(maxJump, Math.abs(dj - sr / 60)); if (dj < 0) bad++; }
    if (p > head + 1e-6) bad++;
    prev = p;
  }
  check('roll head monotonic and <= newest', bad === 0);
  check('roll head step within 60% of nominal per frame', maxJump < 0.6 * sr / 60, 'maxDev=' + maxJump.toFixed(1) + ' of ' + (sr / 60).toFixed(1));
}

{
  // a chunk 80 ms late, then a slower arrival estimate: target drops behind pos, the pan must hold, not step back
  const rh = new OS.RollHead(), sr = 1000;
  let t = 0, head = 0, back = 0, prev = null;
  for (let f = 0; f < 240; f++) {
    t += 1000 / 60;
    if (f === 120) rh.dt = 0.1;                 // 220 ms: below the 0.5 s snap, which may jump on purpose
    if (f < 120 || f > 125) head = t / 1000 * sr;
    const p = rh.step(t, head, sr);
    if (prev !== null && p < prev) back++;
    prev = p;
  }
  check('roll head never steps back when the delay estimate jumps', back === 0, 'back=' + back);
}

// ---- decimated window: box means over the whole range, exact peaks via rangeVolts
{
  const cap = 1 << 16, st = new OS.Store(cap);
  st.setMeta(meta(1, 1000));
  let idx = 0;
  for (let n = 0; n < 10; n++) { const len = 5000; st.push(mkChunk(1, idx, len, wave)); idx += len; }
  const out = new Float32Array(1000), lut = st.voltLut(st.calAt(idx - 1), 0);
  const w = st.windowDecim(0, 1234, idx, out);
  let bad = 0;
  for (let i = 0; i < w.n; i++) {
    let s = 0; for (let j = 0; j < w.step; j++) s += lut[st.at(0, w.a + i * w.step + j)];
    if (Math.abs(s / w.step - out[i]) > 1e-4) bad++;
  }
  check('decim covers range, newest kept', w.step === 49 && w.n === 995 && w.a + w.n * w.step === idx && w.a >= 1234, JSON.stringify(w));
  check('decim = box means', bad === 0, 'bad=' + bad);
  const w1 = st.windowDecim(0, idx - 500, idx, out);
  check('decim step 1 = raw', w1.step === 1 && w1.n === 500 && Math.abs(out[499] - lut[st.at(0, idx - 1)]) < 1e-4, JSON.stringify(w1) + ' ' + out[499] + ' ' + lut[st.at(0, idx - 1)]);
  let mn = 255, mx = 0; for (let i = 1234; i < idx; i++) { const v = st.at(0, i); if (v < mn) mn = v; if (v > mx) mx = v; }
  const r = st.rangeVolts(0, 1234, idx);
  check('rangeVolts exact', r && r.mn === lut[mn] && r.mx === lut[mx]);
}

// ---- long block history beyond the raw ring
{
  const cap = 1 << 16, lcap = 1 << 8, st = new OS.Store(cap, 2, lcap);
  st.setMeta(meta(1, 777));
  const f = (i) => (i === 700000 ? 250 : i === 800001 ? 3 : 100 + (i >> 12) % 20);   // one spike, one dip, block-wise level
  let idx = 777;
  while (idx < 1500000) { const len = 1 + Math.floor(rnd() * 7000); st.push(mkChunk(1, idx, len, f)); idx += len; }
  check('ltail before tail, block aligned', st.ltail < st.tail && st.ltail % 4096 === 0 && st.head - st.ltail <= st.lspan + 4096, st.ltail + ' ' + st.tail);
  st.range(0, st.ltail, st.tail);
  let mn = 255, mx = 0; for (let i = st.ltail; i < st.tail; i++) { const v = f(i); if (v < mn) mn = v; if (v > mx) mx = v; }
  check('old range from blocks', st.rmn === mn && st.rmx === mx, st.rmn + '/' + st.rmx + ' vs ' + mn + '/' + mx);
  check('spike in old history', st.range(0, 699000, 701000) && st.rmx === 250 && st.range(0, 799000, 802000) && st.rmn === 3);
  st.range(0, st.ltail, st.head);
  let mn2 = 255, mx2 = 0; for (let i = st.ltail; i < st.head; i++) { const v = f(i); if (v < mn2) mn2 = v; if (v > mx2) mx2 = v; }
  check('range across old + raw', st.rmn === mn2 && st.rmx === mx2);
  const out = new Float32Array(64), w = st.windowDecim(0, st.ltail, st.head, out), lut = st.voltLut(st.calAt(st.head - 1), 0);
  let bad = 0;
  for (let i = 0; i < w.n; i++) { let s = 0; for (let j = 0; j < w.step; j++) s += f(w.a + i * w.step + j); if (Math.abs(lut[0] + s / w.step * (lut[1] - lut[0]) - out[i]) > 1e-3) bad++; }
  check('decim from block sums', w.n > 32 && w.step % 4096 === 0 && w.a >= st.ltail && bad === 0, JSON.stringify(w) + ' bad=' + bad);
  const w1 = st.windowDecim(0, st.tail, st.head, out);
  let bad1 = 0;
  for (let i = 0; i < w1.n; i++) { let s = 0; for (let j = 0; j < w1.step; j++) s += f(w1.a + i * w1.step + j); if (Math.abs(lut[0] + s / w1.step * (lut[1] - lut[0]) - out[i]) > 1e-3) bad1++; }
  check('decim from 64-sums (raw window)', w1.n > 32 && w1.step % 64 === 0 && w1.step < 4096 && w1.a >= st.tail && bad1 === 0, JSON.stringify(w1) + ' bad=' + bad1);
  const tr = new Float32Array(4 * 108), r = st.trace(0, st.ltail, st.head - st.ltail, 100, { vdiv: 1, offset: 0, H: 400 }, tr);
  check('trace draws old history', r.prim === 'lines' && r.count >= 190, 'count=' + r.count);
}

// ---- crossFrac + traceSinc
{
  const st = new OS.Store(1 << 16, 2, 1 << 12);
  st.setMeta(meta(1, 0));
  st.push(mkChunk(1, 0, 400, (i) => (i < 200 ? 100 : i < 202 ? 130 : 200)));
  const t = st.findTrigger(0, 0, 400, 150, true);
  check('findTrigger integer', t === 202, 't=' + t);
  check('crossFrac sub-sample', Math.abs(st.crossFrac(0, t, 150) - (201 + 20 / 70)) < 1e-9, 'x=' + st.crossFrac(0, t, 150));
  const ui = { vdiv: 1, offset: 0, H: 400 };
  const lin = (v, f) => { const o = new Float32Array((v.length - 1) * f + 1); for (let i = 0; i < o.length; i++) { const a = Math.floor(i / f), b = Math.min(a + 1, v.length - 1), w = (i % f) / f; o[i] = v[a] * (1 - w) + v[b] * w; } return o; };
  const out = new Float32Array(4 * 120);
  // 20 samples over 200 px = 10 px/sample
  const r = st.traceSinc(0, 150, 20, 200, ui, out, lin, 4);
  check('traceSinc vertices', r.prim === 'strip' && r.count === (171 - 149) * 4 + 1, 'count=' + r.count);
  // vertex at sample 170 (volts (code-128)/25 = (100-128)/25) is x = 20 px/ 1 = 200 * (170-150)/20
  let found = false;
  for (let j = 0; j < r.count; j++) if (Math.abs(out[2 * j] - 200) < 1e-3) { found = Math.abs(out[2 * j + 1] - (200 - ((100 - 128) / 25) * 50)) < 0.05; break; }
  check('traceSinc vertex on a sample lands at its y', found);
  const small = new Float32Array(100);
  const r2 = st.traceSinc(0, 150, 20, 200, ui, small, lin, 4);
  check('traceSinc falls back to the plain polyline when the buffer is too small', r2.prim === 'strip' && r2.count >= 20 && r2.count <= 23, 'count=' + r2.count);
  const r3 = st.traceSinc(0, 0, 400, 200, ui, out, lin, 4);
  check('traceSinc falls back when zoomed out (>0.5 spp)', r3.prim === 'lines');
}

{
  // HW min/max trailer (flag bit3): glitches between samples
  const enc = (c, pk) => {
    const ab = encode(c);
    if (!pk) return ab;
    const o = new Uint8Array(ab.byteLength + 4); o.set(new Uint8Array(ab)); o.set(pk, ab.byteLength);
    new DataView(o.buffer).setUint8(20, c.flags | 8);
    return o.buffer;
  };
  const c0 = mkChunk(1, 0, 100, (i) => 100 + (i % 10));       // CH1 100..109, CH2 146..155
  const d0 = OS.decodeChunk(enc(c0, [100, 109, 146, 155]));
  check('decode pk', d0 && d0.pk && d0.pk.join() === '100,109,146,155');
  check('decode without flag has no pk', OS.decodeChunk(encode(c0)).pk === undefined);
  check('old-style decode of a chunk with trailer keeps lanes', d0.d[1][0] === 255 - 100 && d0.n === 100);
  const st = new OS.Store(1 << 16);
  st.push(OS.decodeChunk(enc(c0, [100, 109, 146, 155])));
  check('no glitch when HW range equals sample range', st.pkSeen && st.spikes.length === 0);
  const c1 = mkChunk(1, 100, 100, (i) => 100 + (i % 10));
  st.push(OS.decodeChunk(enc(c1, [100, 140, 146, 156])));    // CH1 spike +31, CH2 within margin
  check('spike above samples recorded for CH1 only', st.spikes.length === 1 && st.spikes[0].k === 0 && st.spikes[0].up === 31 && st.spikes[0].a === 100 && st.spikes[0].b === 200);
  check('spikesIn window', st.spikesIn(0, 100).length === 0 && st.spikesIn(150, 160).length === 1);
  const c2 = mkChunk(1, 200, 100, (i) => 100 + (i % 10));
  st.push(OS.decodeChunk(enc(c2, [60, 109, 146, 155])));     // negative spike
  check('spike below samples', st.spikes.length === 2 && st.spikes[1].dn === 40);
  st.push(OS.decodeChunk(encode(mkChunk(1, 300, 100, (i) => 100))));
  check('chunks without trailer add nothing', st.spikes.length === 2);
}


// ---- big gap: O(blocks), pyramid exact, no false peaks
{
  const cap = 1 << 28, G = 1 << 26;
  const st = new OS.Store(cap, 2, 1 << 20);
  st.push(mkChunk(1, 0, 10000, (i) => 40 + (i % 7)));
  const last0 = st.last[0];
  const t0 = Date.now();
  st.push(mkChunk(1, 10000 + G + 123, 5000, (i) => 200 + (i % 3)));
  const dt = Date.now() - t0;
  check('big gap fast', dt < 50, dt + ' ms');
  check('big gap head/gap', st.head === 10000 + G + 123 + 5000 && st.gaps.length === 1 && st.gaps[0].b - st.gaps[0].a === G + 123);
  check('big gap range const', st.range(0, 20000, 10000 + G) && st.rmn === last0 && st.rmx === last0);
  check('big gap no false peak', st.range(0, 10000 - 7, 10000 + G + 123) && st.rmn === 40 && st.rmx === 46);
  check('big gap new data', st.range(0, 10000 + G + 123, st.head) && st.rmn === 200 && st.rmx === 202);
  check('big gap new sample raw', st.at(0, 10000 + G + 123) === 200 + ((10000 + G + 123) % 3) && st.at(0, st.head - 1) === 200 + ((st.head - 1) % 3));
  const out = new Float32Array(512), r = st.windowDecim(0, 0, st.head, out);
  let ok = r.n > 0, lut = st.voltLut(st.calAt(st.head - 1), 0);
  const vlo = lut[40], vhi = lut[202];
  for (let i = 0; i < r.n; i++) if (!(out[i] >= vlo - 1e-4 && out[i] <= vhi + 1e-4)) ok = false;
  check('big gap windowDecim in range', ok, 'n=' + r.n);
}

// ---- nch=1 chunks (CH2 off): the missing channel is filled with its zero code
{
  const st = new OS.Store(1 << 16);
  st.setMeta(meta(1, 0));
  const c = mkChunk(1, 0, 100, () => 60); c.nch = 1; c.d = [c.d[0]];
  st.push(c);
  check('nch=1 ch0 data', st.head === 100 && st.at(0, 50) === 60);
  check('nch=1 ch1 = zero code', st.at(1, 0) === 100 && st.at(1, 99) === 100, st.at(1, 50));
}

// ---- _write equivalence: reference per-sample implementation vs the block version (whole pyramid, byte for byte)
{
  const refWrite = function (k, a, src, n, fillv) {
    const B1 = 64, B2 = 4096;
    const cap = this.cap, lcap = this.lcap, d = this.d[k], mn1 = this.mn1[k], mx1 = this.mx1[k];
    const mn2 = this.mn2[k], mx2 = this.mx2[k], sm1 = this.sm1[k], sm2 = this.sm2[k];
    let pos = a % cap, fresh = this.fresh, v = 0, b2 = Math.floor(a / B2) % lcap;
    for (let j = 0; j < n; j++) {
      v = src ? src[j] : fillv;
      d[pos] = v;
      const b1 = pos >> 6;
      if ((pos & 63) === 0 || (fresh && j === 0)) { mn1[b1] = v; mx1[b1] = v; sm1[b1] = v; }
      else { if (v < mn1[b1]) mn1[b1] = v; if (v > mx1[b1]) mx1[b1] = v; sm1[b1] += v; }
      if ((pos & 4095) === 0 || (fresh && j === 0)) { mn2[b2] = v; mx2[b2] = v; sm2[b2] = v; }
      else { if (v < mn2[b2]) mn2[b2] = v; if (v > mx2[b2]) mx2[b2] = v; sm2[b2] += v; }
      if (++pos === cap) pos = 0;
      if ((pos & 4095) === 0 && ++b2 === lcap) b2 = 0;
    }
    if (n) this.last[k] = v;
  };
  let s2 = 12345;
  const r2 = (m) => { s2 = (s2 * 1664525 + 1013904223) >>> 0; return Math.floor(s2 / 4294967296 * m); };
  let allSame = true, why = '';
  for (let trial = 0; trial < 12 && allSame; trial++) {
    const cap = 1 << (13 + (trial % 3));                 // 8K..32K: many wraps
    const A = new OS.Store(cap), B = new OS.Store(cap);
    A._write = refWrite;
    for (const st of [A, B]) st.setMeta(meta(1, trial % 2 ? 777 : 0));
    let idx = trial % 2 ? 777 : 0;
    const nchunks = 60;
    for (let c = 0; c < nchunks; c++) {
      const n = 1 + r2(trial % 4 === 0 ? 70 : 9000);
      const nch = r2(5) === 0 ? 1 : 2;
      const mk2 = () => { const u = new Uint8Array(n); const flat = r2(4) === 0; for (let i = 0; i < n; i++) u[i] = flat ? 128 : r2(256); return u; };
      const d = nch === 1 ? [mk2()] : [mk2(), mk2()];
      if (r2(6) === 0) idx += 1 + r2(r2(3) === 0 ? 3 * 4096 : 300);   // gap (hold-last fill, small and block-sized)
      if (r2(10) === 0 && idx > 100) idx -= r2(50);                    // overlap
      const ch = { seg: 1, index: idx, n, nch, flags: 0, sr: 1000, srSrc: 1, d };
      A.push(ch); B.push(ch);
      idx = Math.max(idx + n, A.head);
    }
    for (const f of ['d', 'mn1', 'mx1', 'sm1', 'mn2', 'mx2', 'sm2'])
      for (let k = 0; k < 2; k++)
        if (Buffer.compare(Buffer.from(A[f][k].buffer), Buffer.from(B[f][k].buffer))) { allSame = false; why = f + '[' + k + '] trial ' + trial; }
    if (A.head !== B.head || A.last[0] !== B.last[0] || A.last[1] !== B.last[1]) { allSame = false; why = 'head/last trial ' + trial; }
  }
  check('_write block version == per-sample reference (pyramid, wrap, gaps, nch=1)', allSame, why);
  // direct calls: arbitrary start/length incl. spanning ring end, fillv, fresh flag
  let ok2 = true;
  for (let t = 0; t < 300 && ok2; t++) {
    const cap = 8192, A = new OS.Store(cap), B = new OS.Store(cap);
    A._write = refWrite;
    A.fresh = B.fresh = r2(2) === 0;
    const a = r2(3 * cap), n = r2(2 * cap), fv = r2(256), src = r2(2) ? Uint8Array.from({ length: n }, () => r2(256)) : null;
    A._write(0, a, src, n, fv); B._write(0, a, src, n, fv);
    for (const f of ['d', 'mn1', 'mx1', 'sm1', 'mn2', 'mx2', 'sm2'])
      if (Buffer.compare(Buffer.from(A[f][0].buffer), Buffer.from(B[f][0].buffer))) ok2 = false;
    if (A.last[0] !== B.last[0]) ok2 = false;
  }
  check('_write direct calls (random a/n, fillv, fresh) identical', ok2);
}

// ---- trace column cache: a scrolling view is identical to an uncached build, frame after frame
{
  let ok = true, why = '';
  for (const hires of [1, 16]) {
    const st = new OS.Store(1 << 16);              // small raw ring: older columns are served from blocks only
    st.setMeta(meta(1, 0));
    let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296;
    const W = 300, o1 = new Float32Array(4 * (W + 8)), o2 = new Float32Array(4 * (W + 8));
    let idx = 0;
    for (let f = 0; f < 60 && ok; f++) {
      const n = 3000 + Math.floor(rnd() * 9000);
      st.push(mkChunk(1, idx, n, (i) => 128 + Math.round(60 * Math.sin(i / 5000)) + Math.floor(rnd() * 30) - 15)); idx += n;
      const span = 200000 + 333.3, ui = { vdiv: 1, offset: 0, H: 400, hires }, left = st.head - span * 0.9;
      const r1 = st.trace(0, left, span, W, ui, o1);
      const keep = st._tc; st._tc = null;
      const r2 = st.trace(0, left, span, W, ui, o2);
      st._tc = keep;
      // a fresh build rounds columns whose raw samples left the ring to block bounds, cached ones stay exact:
      // columns still in the raw ring must match exactly
      if (r1.count !== r2.count || r1.prim !== r2.prim) { ok = false; why = 'count ' + r1.count + '/' + r2.count; break; }
      for (let i = 0; i < 2 * r1.count; i++) {
        if (o1[i] === o2[i]) continue;
        const a = Math.floor((Math.round(left / (span / W)) + o1[i & ~1] - 0.5) * (span / W));
        if (a >= st.tail) { ok = false; why = 'f' + f + ' h' + hires + ' i' + i + ' ' + o1[i] + '!=' + o2[i]; break; }
      }
    }
  }
  check('trace column cache == uncached (raw-ring columns exact)', ok, why);
}

// the rate is re-estimated on every chunk: the view width must not follow that wobble, only a real change
{
  const s = new OS.Store(1 << 16);
  const push = (i, sr) => { const c = mkChunk(0, i * 1000, 1000, (x) => x & 255); c.sr = sr; s.push(c); };
  push(0, 1250000);
  let same = true, last = 0;
  for (let i = 1; i < 500; i++) { last = 1250000 * (1 + 3e-3 * Math.sin(i * 1.7)); push(i, last); same = same && s.vsr === 1250000; }
  check('vsr ignores estimator wobble, sr stays exact', same && s.sr === last);
  for (let i = 500; i < 550; i++) push(i, 1262000);
  push(550, 1250000);
  check('vsr ignores a short estimator swing past the tolerance', s.vsr === 1250000 && s.sr === 1250000);
  for (let i = 551; i < 750; i++) push(i, 1200000);
  check('vsr holds through the first 2 s of a change', s.vsr === 1250000);
  push(750, 1200000);
  check('vsr follows a real rate change', s.vsr === 1200000 && s.sr === 1200000);
  const c = mkChunk(1, 0, 1000, (x) => x & 255); c.sr = 625000; s.push(c);
  check('a new segment takes its rate at once', s.vsr === 625000);
}

// a V/div change inside the window: 12 V stays 12 V on both sides of it, nothing is rescaled by the newest calibration
{
  const m = (from, vdiv) => ({ type: 'stream', seg: 1, from_index: from, nch: 2, tdiv: 0.05, sr_nominal: 8000, ch: [{ zero: 128, cpd: 25, vdiv }, { zero: 128, cpd: 25, vdiv: 1 }] });
  const s = new OS.Store(1 << 16);
  s.setMeta(m(0, 5));
  s.push(mkChunk(1, 0, 8192, () => 128 + 60));      // 12 V at 5 V/div
  s.setMeta(m(8192, 10));
  s.push(mkChunk(1, 8192, 8192, () => 128 + 30));   // 12 V at 10 V/div
  const near = (v, w) => Math.abs(v - w) < 1e-3;
  const o = new Float32Array(16384);
  check('window: per-sample scale', s.window(0, 0, 16384, o) === 16384 && o.every((v) => near(v, 12)));
  const dec = new Float32Array(32), w = s.windowDecim(0, 0, 16384, dec);
  check('windowDecim: box means by their own scale', w.n === 32 && dec.every((v) => near(v, 12)));
  const dec2 = new Float32Array(32), w2 = s.windowDecim(0, 0, 16384, dec2.subarray(0, 8));
  check('windowDecim: block sums by their own scale', w2.n === 8 && dec2.subarray(0, 8).every((v) => near(v, 12)));
  const r = s.rangeVolts(0, 0, 16384);
  check('rangeVolts: per-scale', near(r.mn, 12) && near(r.mx, 12));
  const q = s.windowRaw(0, 0, 16384, 1 << 14);
  check('windowRaw: only the newest scale', q.a === 8192 && q.n * q.step === 8192 && near(q.v0 + (128 + 30) * q.dv, 12));
  // a change that keeps the scale (trigger, timebase) does not shorten the analysis window
  const t = new OS.Store(1 << 16);
  t.setMeta(m(0, 5)); t.push(mkChunk(1, 0, 8192, () => 128));
  t.setMeta(Object.assign(m(8192, 5), { tdiv: 0.1 })); t.push(mkChunk(1, 8192, 8192, () => 128));
  const u = t.windowRaw(0, 0, 16384, 1 << 14);
  check('windowRaw: same scale, whole window', u.a === 0 && u.n * u.step === 16384);
  check('the scale of CH2 does not cut CH1', s.calAt(16383).vbase[1] === 0);
}

console.log('\n' + passes + ' passed, ' + fails + ' failed');
process.exit(fails ? 1 : 0);
