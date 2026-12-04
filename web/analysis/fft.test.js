import { RealFFT, Spectrum, SpectrumAverager, findPeaks, sineMetrics, toDbv, toDbm, waterfallRow, makeWindow } from './fft.js';
import { check, near, gauss, done, reseed } from './testutil.js';
reseed(7);
// 1. FFT vs naive DFT
{
  const n = 64, x = new Float64Array(n); for (let i = 0; i < n; i++) x[i] = Math.sin(i * 0.37) + 0.3 * Math.cos(i * 1.9) + i * 0.01;
  const f = new RealFFT(n), re = new Float64Array(n / 2 + 1), im = new Float64Array(n / 2 + 1); f.transform(x, re, im);
  let err = 0; for (let k = 0; k <= n / 2; k++) { let r = 0, q = 0; for (let i = 0; i < n; i++) { r += x[i] * Math.cos(2 * Math.PI * k * i / n); q -= x[i] * Math.sin(2 * Math.PI * k * i / n); } err = Math.max(err, Math.abs(r - re[k]), Math.abs(q - im[k])); }
  check('rfft equals naive DFT', err < 1e-9, 'err=' + err.toExponential(1));
}
// 2. amplitude calibration for each window (coherent tone, 0.5 V peak)
const N = 4096, fs = 1.25e6;
for (const w of ['rect', 'hann', 'flattop', 'blackmanharris']) {
  const sp = new Spectrum(N, w), x = new Float32Array(N), bin = 200.5;   // between bins
  const f = bin * fs / N;
  for (let i = 0; i < N; i++) x[i] = 0.5 * Math.sin(2 * Math.PI * f * i / fs + 0.3);
  const m = sp.analyze(x); const pk = findPeaks(m, fs / N, { max: 1, ampRaw: w === 'flattop' || w === 'rect' })[0];
  const tol = { rect: 0.4, hann: 0.12, flattop: 0.01, blackmanharris: 0.05 }[w];
  check('window ' + w + ' peak amp', Math.abs(pk.amp / 0.5 - 1) < tol * 1 + 0.002, 'amp=' + pk.amp.toFixed(4));
  if (w === 'hann' || w === 'blackmanharris') check('window ' + w + ' freq interp', near(pk.freq / (fs / N), bin, 0.05), (pk.freq / (fs / N)).toFixed(3));
}
{ // on-bin amplitude exact, dBV/dBm
  const sp = new Spectrum(N, 'hann'), x = new Float32Array(N); for (let i = 0; i < N; i++) x[i] = 1.0 * Math.sin(2 * Math.PI * 128 * i / N);
  const m = sp.analyze(x); check('on-bin amp exact', near(m[128], 1, 1e-4), m[128]);
  const db = toDbv(m, new Float64Array(m.length)); check('dBV of 1Vpk = -3.01', near(db[128], -3.0103, 0.01));
  const dm = toDbm(m, new Float64Array(m.length), 50); check('dBm of 1Vpk/50R = 10', near(dm[128], 10, 0.01), dm[128]);
}
// 3. THD/SNR/ENOB: 1 V sine with 2nd (-60 dBc) and 3rd (-70 dBc) harmonics, noise
{
  const n = 65536, sp = new Spectrum(n, 'blackmanharris'), x = new Float32Array(n), kb = 1001;
  const sg = 0.5e-3;
  for (let i = 0; i < n; i++) { const p = 2 * Math.PI * kb * i / n; x[i] = Math.sin(p) + 1e-3 * Math.sin(2 * p + 1) + 3.162e-4 * Math.sin(3 * p) + 0.2 + sg * gauss(); }
  sp.analyze(x); const r = sineMetrics(sp, 1e6, {});
  const thdExp = 10 * Math.log10(1e-6 + 1e-7);
  check('THD', near(r.thdDb, thdExp, 0.3), r.thdDb.toFixed(2) + ' exp ' + thdExp.toFixed(2));
  // noise power sg^2 over full band vs signal 0.5
  const snrExp = 10 * Math.log10(0.5 / (sg * sg));
  check('SNR', near(r.snrDb, snrExp, 0.7), r.snrDb.toFixed(2) + ' exp ' + snrExp.toFixed(2));
  const sinadExp = 10 * Math.log10(0.5 / (sg * sg + 1.1e-6 * 0.5));
  check('SINAD', near(r.sinadDb, sinadExp, 0.7), r.sinadDb.toFixed(2) + ' exp ' + sinadExp.toFixed(2));
  check('ENOB', near(r.enob, (sinadExp - 1.76) / 6.02, 0.15), r.enob.toFixed(2));
  check('harmonics found', r.harmonics.length >= 2 && near(r.harmonics[0].dbc, -60, 0.5), JSON.stringify(r.harmonics[0]));
  check('f0', near(r.f0, kb * 1e6 / n, 1e6 / n * 0.05), r.f0);
}
// 4. averaging reduces noise floor variance
{
  const sp = new Spectrum(1024, 'hann'), x = new Float32Array(1024), av = new SpectrumAverager(513, 'rms'), out = new Float64Array(513);
  const dev = (m) => { let s = 0, s2 = 0; for (let k = 20; k < 500; k++) { const d = 20 * Math.log10(m[k]); s += d; s2 += d * d; } const n = 480; return Math.sqrt(s2 / n - (s / n) ** 2); };
  let single;
  for (let a = 0; a < 64; a++) { for (let i = 0; i < 1024; i++) x[i] = gauss(); const m = sp.analyze(x); if (a === 0) single = dev(m); av.add(m); }
  av.result(out); const avgd = dev(out);
  check('averaging flattens noise floor', avgd < single / 3, single.toFixed(2) + ' -> ' + avgd.toFixed(2) + ' dB');
  const pk = new SpectrumAverager(4, 'peak'); pk.add([1, 2, 3, 4]); pk.add([4, 1, 1, 1]); const o = new Float64Array(4); pk.result(o);
  check('peak hold', o[0] === 4 && o[1] === 2 && o[3] === 4);
}
// 5. waterfall
{ const db = new Float64Array(1000).fill(-100); db[500] = 0; const o = new Uint8Array(100); waterfallRow(db, 1000, o, 100, -100, 0);
  check('waterfall row', o[50] === 255 && o[0] === 0 && o[49] === 0); }
// 6. big size works
{ const n = 1 << 20, sp = new Spectrum(n, 'hann'), x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = Math.sin(2 * Math.PI * 12345 * i / n);
  const m = sp.analyze(x); check('1M FFT peak bin', m[12345] > 0.99 && m[12345] < 1.01, m[12345]); }
done();
