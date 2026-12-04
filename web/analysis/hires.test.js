import { boxcarDecimate, envelopeDecimate, FrameAverager, makeSincKernel, sincUpsample, hiresGainBits } from './hires.js';
import { check, near, gauss, rnd, done, reseed } from './testutil.js';
reseed(3);
// Hi-Res: noisy slow ramp quantised to 8 bits -> decimation by 16 resolves finer than 1 LSB
{
  const N = 1 << 16, K = 16, src = new Uint8Array(N), ideal = new Float64Array(N);
  for (let i = 0; i < N; i++) { const v = 128 + 60 * Math.sin(2 * Math.PI * i / N * 2); ideal[i] = v; src[i] = Math.max(0, Math.min(255, Math.round(v + 0.8 * gauss()))); }
  const out = new Float32Array(N / K); boxcarDecimate(src, 0, N, K, out);
  let e8 = 0, eh = 0; for (let i = 0; i < N / K; i++) { const c = 128 + 60 * Math.sin(2 * Math.PI * (i * K + (K - 1) / 2) / N * 2); e8 += (Math.round(c) - c) ** 2; eh += (out[i] - c) ** 2; }
  e8 = Math.sqrt(e8 / (N / K)); eh = Math.sqrt(eh / (N / K));
  check('hi-res error below LSB quantisation error', eh < e8, 'rmsErr ' + eh.toFixed(3) + ' LSB vs ' + e8.toFixed(3));
  check('hiresGainBits(16)=2', hiresGainBits(16) === 2);
  // lut variant identical to scaled
  const lut = new Float32Array(256); for (let i = 0; i < 256; i++) lut[i] = (i - 128) * 0.01; const o2 = new Float32Array(N / K); boxcarDecimate(src, 0, N, K, o2, lut);
  check('lut decimate', near(o2[100], (out[100] - 128) * 0.01, 1e-4));
}
// envelope keeps a 1-sample glitch
{
  const s = new Uint8Array(1000).fill(100); s[503] = 200; s[777] = 10; const mn = new Float32Array(100), mx = new Float32Array(100);
  envelopeDecimate(s, 0, 1000, 10, mn, mx); check('envelope keeps glitches', mx[50] === 200 && mn[77] === 10 && mx[0] === 100 && mn[50] === 100);
}
// frame averaging improves SNR by ~sqrt(N)
{
  const L = 2000, fa = new FrameAverager(L, 64), fr = new Float32Array(L);
  let first = 0, last = 0;
  for (let k = 0; k < 64; k++) { for (let i = 0; i < L; i++) fr[i] = Math.sin(i / 50) + 0.5 * gauss(); const a = fa.add(fr);
    if (k === 0 || k === 63) { let e = 0; for (let i = 0; i < L; i++) e += (a[i] - Math.sin(i / 50)) ** 2; e = Math.sqrt(e / L); if (k === 0) first = e; else last = e; } }
  check('frame averaging ~sqrt(64)=8x', first / last > 6 && first / last < 10, (first / last).toFixed(2));
}
// sinc reconstruction: sample a band-limited sine at ~4 samples/period and upsample x8; error vs true
{
  const n = 256, f = 0.23, src = new Float32Array(n); for (let i = 0; i < n; i++) src[i] = Math.sin(2 * Math.PI * f * i + 0.4);
  for (const F of [4, 8, 32]) {
    const kern = makeSincKernel(F, 8), out = new Float32Array((n - 1) * F + 1); const len = sincUpsample(src, 0, n, kern, out);
    let e = 0; for (let j = 40 * F; j < (n - 40) * F; j++) e = Math.max(e, Math.abs(out[j] - Math.sin(2 * Math.PI * f * j / F + 0.4)));
    check('sinc x' + F + ' reconstruction', e < 0.02, 'maxErr=' + e.toFixed(4)); if (F === 4) check('sinc passes through samples', near(out[8 * F], src[8], 1e-6) && len === (n - 1) * F + 1);
  }
  // window of a bigger buffer uses real neighbours (total param)
  const kern = makeSincKernel(8, 8), o1 = new Float32Array(31 * 8 + 1); sincUpsample(src, 100, 32, kern, o1, undefined, n);
  check('window uses neighbours', near(o1[16 * 8 + 4], Math.sin(2 * Math.PI * f * (116.5) + 0.4), 0.02));
}
done();
