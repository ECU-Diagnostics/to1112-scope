// node web/analysis/bench.js  - timing on 1M samples (prints a markdown-ish table)
import { Spectrum, SpectrumAverager } from './fft.js';
import { boxcarDecimate, envelopeDecimate, makeSincKernel, sincUpsample } from './hires.js';
import { Measurer, findEdges } from './measure.js';
import { Trigger } from './trigger.js';
import { decodeUart } from './decode/uart.js';
import { decodeCan } from './decode/can.js';
import { decodeI2c } from './decode/i2c.js';
import { timeit, gauss } from './testutil.js';
const N = 1 << 20, fs = 1.25e6, x = new Float32Array(N), codes = new Uint8Array(N), lut = new Float32Array(256);
for (let i = 0; i < 256; i++) lut[i] = (i - 128) / 25;
for (let i = 0; i < N; i++) { x[i] = 2 * Math.sin(2 * Math.PI * 12345 * i / fs) + 0.05 * gauss(); codes[i] = Math.max(0, Math.min(255, Math.round(128 + 25 * x[i]))); }
const rows = [];
const bench = (name, f, reps = 3) => { f(); let best = Infinity; for (let r = 0; r < reps; r++) best = Math.min(best, timeit(f)); rows.push([name, best]); };
const sp = new Spectrum(N, 'hann'); bench('Spectrum.analyze 1M (hann, FFT 2^20)', () => sp.analyze(x));
const sp16 = new Spectrum(1 << 16, 'blackmanharris'); bench('Spectrum.analyze 64K', () => sp16.analyze(x));
const out = new Float32Array(N); bench('boxcarDecimate K=16 (uint8 + LUT) 1M', () => boxcarDecimate(codes, 0, N, 16, out, lut));
const mn = new Float32Array(N / 16), mx = new Float32Array(N / 16); bench('envelopeDecimate K=16 1M', () => envelopeDecimate(codes, 0, N, 16, mn, mx, lut));
const kern = makeSincKernel(8, 8), up = new Float32Array(4095 * 8 + 1); bench('sincUpsample x8, 4096-sample window', () => sincUpsample(codes, 1000, 4096, kern, up, lut));
const M = new Measurer(); bench('Measurer.measure 1M', () => M.measure(x, N, fs));
const tr = new Trigger({ type: 'edge', slope: 'rise', level: 0, hyst: 0.1, maxEvents: 100000 }); bench('Trigger edge 1M', () => { tr.reset(); tr.feed(x, N); });
const tp = new Trigger({ type: 'pulse', cond: 'gt', w1: 5, level: 0, hyst: 0.1, maxEvents: 100000 }); bench('Trigger pulse 1M', () => { tp.reset(); tp.feed(x, N); });
// serial: 8 s of 115200 baud text isn't 1M samples; build 1M samples of repeating UART bytes
const T = fs / 115200, ux = new Float32Array(N); { let p = 0; const bytes = []; let i = 0;
  while (p < N - 11 * T) { const v = 0x41 + (i++ & 15); const bits = [0]; for (let k = 0; k < 8; k++) bits.push((v >> k) & 1); bits.push(1); for (const b of bits) { for (let s = 0; s < T; s++) { const idx = Math.floor(p + s); if (idx < N) ux[idx] = b ? 3.3 : 0; } p += T; } } for (; p < N; p++) ux[Math.floor(p)] = 3.3; }
bench('decodeUart 1M (auto baud)', () => decodeUart(ux, N, { fs }), 2);
console.log('| operation | ms |\n|---|---|'); for (const [n, t] of rows) console.log('| ' + n + ' | ' + t.toFixed(1) + ' |');
