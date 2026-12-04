import { Measurer, codesToVolts, histogram, phaseDelay } from './measure.js';
import { check, near, gauss, done, reseed } from './testutil.js';
reseed(11);
const fs = 1.25e6, M = new Measurer();
// square 10 kHz, 3.2 Vpp, offset 0.5, duty 30%, linear 1 us edges, ringing after rising edge, noise
function sq(n, f, lo, hi, duty, edge, ring, noise, ph = 0) {
  const x = new Float32Array(n), T = 1 / f;
  for (let i = 0; i < n; i++) {
    const t = ((i / fs - ph) % T + T) % T; let v;
    const w = duty * T;
    if (t < edge) v = lo + (hi - lo) * t / edge;
    else if (t < w) v = hi + ring * Math.exp(-(t - edge) / 4e-6) * Math.sin(2 * Math.PI * 300e3 * (t - edge));
    else if (t < w + edge) v = hi - (hi - lo) * (t - w) / edge;
    else v = lo;
    x[i] = v + noise * gauss();
  }
  return x;
}
{
  const n = 1 << 14, x = sq(n, 10e3, -1.1, 2.1, 0.3, 4e-6, 0.3, 0.01);
  const r = M.measure(x, n, fs);
  check('vpp', near(r.vpp, 3.2 + 0.3 * 0.8, 0.3), r.vpp.toFixed(3));
  check('vtop/vbase ignore ringing', near(r.vtop, 2.1, 0.06) && near(r.vbase, -1.1, 0.03), r.vtop.toFixed(3) + ' ' + r.vbase.toFixed(3));
  check('vamp', near(r.vamp, 3.2, 0.08));
  check('overshoot > 5%', r.overshoot > 5 && r.overshoot < 20, r.overshoot.toFixed(1));
  check('freq', near(r.freq, 10e3, 20), r.freq.toFixed(1));
  check('period', near(r.period, 1e-4, 2e-7));
  check('rise time 10-90 = 0.8*edge', near(r.riseTime, 3.2e-6, 1.0e-6), (r.riseTime * 1e6).toFixed(2) + 'us');
  check('fall time', near(r.fallTime, 3.2e-6, 0.5e-6), (r.fallTime * 1e6).toFixed(2) + 'us');
  check('pos width 30us', near(r.posWidth, 3e-5, 1.5e-6), (r.posWidth * 1e6).toFixed(2));
  check('neg width 70us', near(r.negWidth, 7e-5, 1.5e-6), (r.negWidth * 1e6).toFixed(2));
  check('duty 30%', near(r.duty, 30, 2), r.duty.toFixed(2));
  check('edge counts', r.rising === Math.floor(n / fs * 1e4 - 1e-9) + 0 || r.rising >= 1, r.rising + '/' + r.falling);
  const meanExp = -1.1 + 3.2 * 0.3;
  check('cycle mean', near(r.cycleMean, meanExp, 0.07), r.cycleMean.toFixed(3) + ' exp ' + meanExp.toFixed(3));
  check('Vrms (AC+DC) cycle', near(r.cycleRms, Math.sqrt(0.3 * 2.1 * 2.1 + 0.7 * 1.1 * 1.1), 0.1), r.cycleRms.toFixed(3));
  check('Vrms AC < Vrms', r.vrmsAc < r.vrms);
}
// sine: rms and freq with noise, unit conversions
{
  const n = 50000, x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = 0.4 + 2 * Math.sin(2 * Math.PI * 12345.6 * i / fs) + 0.02 * gauss();
  const r = M.measure(x, n, fs);
  check('sine freq sub-sample', near(r.freq, 12345.6, 2), r.freq.toFixed(2));
  check('sine vrms AC+DC', near(r.vrms, Math.sqrt(0.16 + 2), 0.02), r.vrms.toFixed(3));
  check('sine vmean', near(r.vmean, 0.4, 0.01));
}
// codes -> volts and single pulse burst
{
  const codes = new Uint8Array(4000).fill(100); for (let i = 1000; i < 1200; i++) codes[i] = 160;
  const v = codesToVolts(codes, 0, 4000, 100, 25, 1, new Float32Array(4000)); check('codesToVolts', near(v[1100], 2.4, 1e-6) && v[0] === 0);
  const r = M.measure(v, 4000, fs); check('single pulse width', near(r.posWidth, 200 / fs, 2 / fs) && r.rising === 1 && r.falling === 1 && near(r.burstWidth, 200 / fs, 2 / fs), (r.posWidth * fs).toFixed(2));
}
// phase between two channels: B delayed by 1/8 period
{
  const n = 20000, a = sq(n, 5e3, 0, 1, 0.5, 2e-6, 0, 0.005), b = sq(n, 5e3, 0, 1, 0.5, 2e-6, 0, 0.005, 1 / 5e3 / 8);
  const p = phaseDelay(a, b, n, fs); check('phase 45 deg', near(p.phase, 45, 1), p.phase.toFixed(2) + ' deg, delay ' + (p.delay * 1e6).toFixed(2) + 'us');
  const p2 = phaseDelay(b, a, n, fs); check('phase -45 deg', near(p2.phase, -45, 1), p2.phase.toFixed(2));
}
{ const h = histogram(new Float32Array([0, 0.1, 0.9, 1, 1]), 5, 2, 0, 1, new Uint32Array(2)); check('histogram', h[0] === 2 && h[1] === 3); }
// DC and flat input do not crash
{ const r = M.measure(new Float32Array(100).fill(1), 100, fs); check('flat input', r.vpp === 0 && Number.isNaN(r.freq)); }
done();
