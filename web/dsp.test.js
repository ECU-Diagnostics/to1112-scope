// node web/dsp.test.js  — no dependencies
'use strict';
const DSP = require('./dsp.js');

let fails = 0, passes = 0;
function check(name, cond, info) {
  if (cond) { passes++; console.log('  ok   ' + name + (info ? '  (' + info + ')' : '')); }
  else { fails++; console.log('  FAIL ' + name + (info ? '  (' + info + ')' : '')); }
}
const near = (a, b, tol) => Math.abs(a - b) <= tol;
const rel = (a, b) => Math.abs(a - b) / Math.abs(b);

// seeded PRNG + gaussian
let seed = 12345;
function rnd() { seed = (seed * 1664525 + 1013904223) >>> 0; return (seed + 0.5) / 4294967296; }
function gauss() { return Math.sqrt(-2 * Math.log(rnd())) * Math.cos(2 * Math.PI * rnd()); }

const SR = 1.25e6;

function square(n, f, vpp, offs, phase, noise, riseT) {
  const v = new Float32Array(n), tau = riseT / (2 * Math.atanh(0.8)); // tanh 10-90% span
  for (let i = 0; i < n; i++) {
    const t = i / SR + phase;
    const ph = ((t * f) % 1 + 1) % 1;               // 0..1
    // distance to nearest edges (rise at 0, fall at 0.5)
    const T = 1 / f;
    const dR = (ph < 0.75 ? ph : ph - 1) * T;
    const dF = (ph - 0.5) * T;
    const sR = Math.tanh(dR / tau), sF = Math.tanh(dF / tau);
    const x = ph < 0.25 || ph >= 0.75 ? sR : -sF;
    v[i] = offs + vpp / 2 * x + noise * gauss();
  }
  return v;
}

console.log('square 1 kHz 2 Vpp @1.25 MSa/s, noise 20 mV rms, rise 5 us');
for (const n of [4000, 12500]) {
  const v = square(n, 1000, 2, 0, 0.000137, 0.02, 5e-6);
  const m = DSP.measure(v, SR);
  console.log('  n=' + n, JSON.stringify(m, (k, x) => typeof x === 'number' ? +x.toPrecision(5) : x));
  check('freq within 0.1%', rel(m.freq, 1000) < 1e-3, m.freq.toFixed(3));
  check('period', rel(m.period, 1e-3) < 1e-3);
  check('duty 50% +-1', near(m.duty, 50, 1), m.duty.toFixed(3));
  check('vtop ~ 1.0', near(m.vtop, 1, 0.02), m.vtop.toFixed(4));
  check('vbase ~ -1.0', near(m.vbase, -1, 0.02), m.vbase.toFixed(4));
  check('vamp ~ 2.0', near(m.vamp, 2, 0.03), m.vamp.toFixed(4));
  check('vpp ~ 2 + noise peaks', m.vpp > 2.0 && m.vpp < 2.25, m.vpp.toFixed(4));
  check('vavg ~ 0', near(m.vavg, 0, 0.01), m.vavg.toFixed(4));
  check('rise ~ 5 us', rel(m.rise, 5e-6) < 0.15, (m.rise * 1e6).toFixed(3) + ' us');
  check('fall ~ 5 us', rel(m.fall, 5e-6) < 0.15, (m.fall * 1e6).toFixed(3) + ' us');
  check('pwidth ~ 0.5 ms', rel(m.pwidth, 5e-4) < 0.01);
  check('cycles >= 2', m.cycles >= 2, m.cycles);
}

console.log('square 25% duty, offset 1.5 V');
{
  const n = 12500, f = 2000, v = new Float32Array(n);
  for (let i = 0; i < n; i++) { const ph = ((i / SR) * f + 0.1) % 1; v[i] = (ph < 0.25 ? 3 : 0) + 0.01 * gauss(); }
  const m = DSP.measure(v, SR);
  check('freq 2 kHz', rel(m.freq, 2000) < 1e-3, m.freq.toFixed(3));
  check('duty 25%', near(m.duty, 25, 1), m.duty.toFixed(3));
  check('top 3 / base 0', near(m.vtop, 3, 0.02) && near(m.vbase, 0, 0.02), m.vtop.toFixed(3) + '/' + m.vbase.toFixed(3));
}

console.log('sine');
for (const [n, f, A] of [[4000, 1000, 1], [4000, 12345, 0.5], [10000, 777, 2.5]]) {
  const v = new Float32Array(n);
  for (let i = 0; i < n; i++) v[i] = 0.3 + A * Math.sin(2 * Math.PI * f * i / SR + 0.7) + 0.002 * gauss();
  const m = DSP.measure(v, SR);
  check(`f=${f} A=${A}: vac_rms = A/sqrt2 within 0.5%`, rel(m.vac_rms, A / Math.SQRT2) < 5e-3, m.vac_rms.toFixed(5));
  const vr = Math.sqrt(0.09 + A * A / 2);
  check(`f=${f}: vrms (with 0.3 V DC) within 0.5%`, rel(m.vrms, vr) < 5e-3, m.vrms.toFixed(5) + ' vs ' + vr.toFixed(5));
  check(`f=${f}: freq within 0.1%`, rel(m.freq, f) < 1e-3, m.freq.toFixed(3));
  check(`f=${f}: vavg ~ 0.3`, near(m.vavg, 0.3, 0.01 * A), m.vavg.toFixed(4));
}
{ // zero-offset sine: vrms itself
  const n = 4000, A = 1, v = new Float32Array(n);
  for (let i = 0; i < n; i++) v[i] = A * Math.sin(2 * Math.PI * 1000 * i / SR);
  const m = DSP.measure(v, SR);
  check('sine vrms = A/sqrt2 within 0.5%', rel(m.vrms, A / Math.SQRT2) < 5e-3, m.vrms.toFixed(5));
}

console.log('DC / noise');
{
  const v = new Float32Array(4000).fill(1.234);
  const m = DSP.measure(v, SR);
  check('DC: freq NaN', Number.isNaN(m.freq));
  check('DC: vavg', near(m.vavg, 1.234, 1e-6));
  check('DC: duty NaN, rise NaN', Number.isNaN(m.duty) && Number.isNaN(m.rise));
  const w = new Float32Array(4000);
  for (let i = 0; i < w.length; i++) w[i] = 0.5 + 0.01 * gauss();
  const mw = DSP.measure(w, SR);
  check('white noise: freq NaN', Number.isNaN(mw.freq), mw.freq);
  check('empty record ok', Number.isNaN(DSP.measure(new Float32Array(0), SR).vpp));
}

console.log('FFT');
{
  const n = 4000;
  const r = DSP.fft(new Float32Array(n), SR, 'hann');
  check('4000 -> 4096 (2049 bins)', r.freqs.length === 2049 && r.dbv.length === 2049);
  check('bin spacing', near(r.freqs[1], SR / 4096, 1e-3));
  const cases = [
    ['hann', 100 * SR / 4096], ['flattop', 100 * SR / 4096], ['flattop', 1000, 40000], ['hann', 1000, 40000],
    ['flattop', 54321.7], ['rect', 77 * SR / 4096], ['blackman', 300 * SR / 4096], ['hann', 20000],
  ];
  for (const [win, f, len] of cases) {
    const n = len || 4000;
    const A = 0.8, v = new Float32Array(n);
    for (let i = 0; i < n; i++) v[i] = 0.1 + A * Math.sin(2 * Math.PI * f * i / SR + 0.3) + 1e-4 * gauss();
    const { freqs, dbv } = DSP.fft(v, SR, win);
    let pk = 2;
    for (let k = 2; k < dbv.length; k++) if (dbv[k] > dbv[pk]) pk = k;
    const expect = 20 * Math.log10(A / Math.SQRT2);
    const df = SR / (dbv.length - 1) / 2;
    check(`${win} f=${f.toFixed(1)}: peak bin freq`, Math.abs(freqs[pk] - f) <= df * 0.51 + 1e-6, freqs[pk].toFixed(1));
    const tol = (win === 'hann' && (f === 20000 || f === 1000)) ? 1.5 : 0.5;    // off-bin hann: scalloping <=1.42 dB
    check(`${win} f=${f.toFixed(1)}: amplitude within ${tol} dB`, Math.abs(dbv[pk] - expect) < tol,
      dbv[pk].toFixed(3) + ' vs ' + expect.toFixed(3));
    if (win === 'flattop') check(`${win}: DC bin ~ 0.1 V (-20 dBV)`, Math.abs(dbv[0] + 20) < 0.5, dbv[0].toFixed(2));
  }
  // exact pow2 length and reuse of out buffer
  const v = new Float32Array(1024);
  for (let i = 0; i < 1024; i++) v[i] = Math.cos(2 * Math.PI * 64 * i / 1024);
  const out = new Float32Array(513);
  const r2 = DSP.fft(v, 1024, 'rect', out);
  check('pow2 input, out reused', r2.dbv === out && Math.abs(out[64] - 20 * Math.log10(Math.SQRT1_2)) < 0.01, out[64].toFixed(4));
  check('rect leakage floor', out[100] < -150, out[100].toFixed(1));
}

console.log('sinc');
{
  const n = 64, f = 0.07, v = new Float32Array(n);
  for (let i = 0; i < n; i++) v[i] = Math.sin(2 * Math.PI * f * i);
  const y = DSP.sinc(v, 8);
  check('length (n-1)*f+1', y.length === (n - 1) * 8 + 1);
  let err = 0;
  for (let o = 16 * 8; o < 48 * 8; o++) err = Math.max(err, Math.abs(y[o] - Math.sin(2 * Math.PI * f * o / 8)));
  check('interior error < 1e-2', err < 1e-2, err.toExponential(2));
  check('passes through samples', y[80] === v[10]);
}

console.log('decimateMinMax');
{
  const u = new Uint8Array(1000);
  for (let i = 0; i < 1000; i++) u[i] = i & 255;
  const d = DSP.decimateMinMax(u, 0, 1000, 10);
  check('10 cols', d.min.length === 10 && d.max.length === 10);
  check('col0 min/max', d.min[0] === 0 && d.max[0] === 99, d.min[0] + '/' + d.max[0]);
  check('col2 wraps (200..255,0..43)', d.min[2] === 0 && d.max[2] === 255);
  const e = DSP.decimateMinMax(u, 10, 15, 10);
  check('fewer samples than cols', e.min[0] === 10 && e.max[9] === 14, Array.from(e.min).join(','));
}

console.log('edgeTrigger');
{
  const v = new Float32Array([0, 0, 1, 2, 3, 2, 1, 0, -1, 0, 1]);
  check('rise at 1.5 -> 2.5', near(DSP.edgeTrigger(v, 1.5, 'rise', 0), 2.5, 1e-9), DSP.edgeTrigger(v, 1.5, 'rise', 0));
  check('fall at 0.5 -> 6.5', near(DSP.edgeTrigger(v, 0.5, 'fall', 0), 6.5, 1e-9));
  check('rise with hyst 1.2 needs arm < 0.3 -> 2.5', near(DSP.edgeTrigger(v, 1.5, 'rise', 1.2), 2.5, 1e-9));
  check('rise with hyst 2 arms at -1 -> 9.5', near(DSP.edgeTrigger(v, 0.5, 'rise', 1.4), 9.5, 1e-9), DSP.edgeTrigger(v, 0.5, 'rise', 1.4));
  check('no crossing -> -1', DSP.edgeTrigger(v, 10, 'rise', 0) === -1);
}

console.log('formatSI');
{
  const cases = [
    [1250, 'Гц', '1.25 кГц'], [3.2e-3, 'с', '3.20 мс'], [500e-6, 'В', '500 мкВ'],
    [12e-9, 'с', '12.0 нс'], [2, 'В', '2.00 В'], [-0.0153, 'В', '-15.3 мВ'],
    [999.7, 'Гц', '1.00 кГц'], [9.996, 'В', '10.0 В'], [99.96e3, 'Гц', '100 кГц'],
    [1.5e6, 'Гц', '1.50 МГц'], [0, 'В', '0.00 В'], [NaN, 'Гц', '--- Гц'], [50, '%', '50.0 %'],
    [123, '', '123'], [2.5e-12, 'с', '0.00250 нс'], [3.3e9, 'Гц', '3300 МГц'],
  ];
  for (const [x, u, want] of cases) {
    const got = DSP.formatSI(x, u);
    check(`formatSI(${x}, '${u}') = '${want}'`, got === want, got);
  }
}

console.log('performance');
{
  const v = square(4000, 1000, 2, 0, 0.0001, 0.02, 5e-6);
  for (let i = 0; i < 200; i++) { DSP.measure(v, SR); DSP.fft(v, SR, 'hann'); }
  const N = 500, t0 = process.hrtime.bigint();
  for (let i = 0; i < N; i++) { DSP.measure(v, SR); DSP.fft(v, SR, 'flattop'); }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6 / N;
  check('4000-pt measure+fft < 2 ms', ms < 2, ms.toFixed(3) + ' ms/iter');
}

console.log('hi-res / peak');
{
  const u8 = Uint8Array.from([10, 10, 10, 11, 11, 11, 11, 11]);
  const o = DSP.boxcar(u8, 1, 0, 8, 1);
  check('boxcar k=1 is identity in 8.8', o.every((x, i) => x === u8[i] * 256));
  const o4 = DSP.boxcar(u8, 1, 0, 8, 4);
  check('boxcar keeps fraction', near(o4[3] / 256, (10 + 11 + 11 + 11) / 4, 1 / 256), o4[3] / 256);
  check('boxcar edge window shrinks', near(o4[0] / 256, 10, 1e-9) && near(o4[7] / 256, 11, 1e-9));
  const u16 = Uint16Array.from([2560, 2816]);
  check('boxcar on u16 input', DSP.boxcar(u16, 256, 0, 2, 2)[0] === 2688);
  // noise: sigma 0.32 code, boxcar 16 on a DC trace -> ~0.08 code (sqrt(16)=4x)
  const n = 4096, d = new Uint8Array(n);
  for (let i = 0; i < n; i++) d[i] = Math.round(100.4 + 0.32 * gauss());
  const sd = (a) => { let m = 0, q = 0; for (const x of a) m += x; m /= a.length; for (const x of a) q += (x - m) * (x - m); return Math.sqrt(q / a.length); };
  const raw = sd(d), bx = sd(Array.from(DSP.boxcar(d, 1, 0, n, 16)).slice(16, n - 16).map((x) => x / 256));
  check('boxcar 16 cuts noise ~4x', bx < raw / 3 && bx > raw / 5.5, raw.toFixed(3) + ' -> ' + bx.toFixed(3));
  const ph = DSP.peakHold([Uint8Array.from([5, 9, 7]), Uint8Array.from([6, 3, 7]), Uint8Array.from([4, 4, 8])]);
  check('peakHold min/max', ph.lo.join() === '4,3,7' && ph.hi.join() === '6,9,8');
}

console.log(`\n${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
