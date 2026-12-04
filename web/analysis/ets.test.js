import { refineCrossing, findCrossing, EtsAccumulator } from './ets.js';
import { check, rnd, gauss, reseed, done } from './testutil.js';
reseed(11);
const FS = 125e6;

// N random-phase frames of a repetitive sine; returns {acc, rms (relative to amplitude), fill}
function run(freq, F, N, { quant = false, noise = 0, amp = 100, rising = true } = {}) {
  const n = 64, T = 20, w = 2 * Math.PI * freq / FS, acc = new EtsAccumulator(F, 1000), x = new Float64Array(n);
  const sgn = rising ? 1 : -1;
  for (let f = 0; f < N; f++) {
    const c0 = T - rnd();                        // real crossing lies in (T-1, T]: the hardware fired on sample T
    for (let i = 0; i < n; i++) {
      const v = 128 + sgn * amp * Math.sin(w * (i - c0)) + noise * gauss();
      x[i] = quant ? Math.max(0, Math.min(255, Math.round(v))) : v;
    }
    const c = acc.phase(x, 0, n, 128, rising, T);
    if (c >= 0) acc.add(x, 0, n, c, T);
  }
  const out = new Float32Array(n * F);
  acc.output(out);
  let e = 0, cntE = 0;
  for (let g = 0; g < n * F; g++) {
    const t = (g - Math.round(T * F)) / F;       // samples relative to the trigger instant
    if (t < -8 || t > 25 || !acc.cnt[g]) continue;
    const d = out[g] - (128 + sgn * amp * Math.sin(w * t)); e += d * d; cntE++;
  }
  return { acc, rms: Math.sqrt(e / cntE) / amp, fill: acc.fill() };
}

// crossing refinement: sub-sample accuracy on a sine at 4.2 samples per period (linear interpolation would not do)
{
  const w = 2 * Math.PI * 30e6 / FS; let emax = 0, elin = 0;
  for (let k = 0; k < 200; k++) {
    const c0 = 10 + rnd(), x = new Float64Array(30); for (let i = 0; i < 30; i++) x[i] = Math.sin(w * (i - c0));
    const j = Math.floor(c0);
    emax = Math.max(emax, Math.abs(refineCrossing(x, j, 0) - c0));
    elin = Math.max(elin, Math.abs(j + (0 - x[j]) / (x[j + 1] - x[j]) - c0));
  }
  check('sinc crossing beats linear on 30 MHz sine', emax < 0.01 && emax < elin / 2, 'sinc ' + emax.toFixed(4) + ' lin ' + elin.toFixed(4) + ' samples');
}
check('findCrossing respects slope', findCrossing(Float64Array.of(0, 2, 4, 2, 0), 0, 5, 1, false, 3) > 2.4 && findCrossing(Float64Array.of(0, 2, 4, 2, 0), 0, 5, 1, true, 3) < 1);
check('findCrossing none -> -1', findCrossing(new Float64Array(20).fill(5), 0, 20, 100, true, 10) === -1);

// ideal 30 MHz sine, x10 -> small shape error once filled
{
  const r = run(30e6, 10, 600);
  check('30 MHz sine x10 float: bins filled', r.fill > 0.95, 'fill ' + r.fill.toFixed(3));
  check('30 MHz sine x10 float: shape error < 1.5% of amplitude', r.rms < 0.015, 'rms ' + (100 * r.rms).toFixed(2) + ' %');
}
// 8-bit quantised + noise 0.7 LSB, x20, falling edge
{
  const r = run(30e6, 20, 1500, { quant: true, noise: 0.7, rising: false });
  check('30 MHz sine x20 8-bit noisy falling: error < 3%', r.rms < 0.03, 'rms ' + (100 * r.rms).toFixed(2) + ' %, fill ' + r.fill.toFixed(3));
}
// x4 fills fast
{
  const r = run(30e6, 4, 60);
  check('x4 fills after a few dozen frames', r.fill > 0.95, 'fill ' + r.fill.toFixed(3));
}
// reject + reset
{
  const acc = new EtsAccumulator(4), flat = new Float64Array(64).fill(10);
  check('flat frame rejected', acc.phase(flat, 0, 64, 128, true, 20) === -1 && acc.rejected === 1);
  acc.mean[5] = 1; acc.cnt[5] = 3; acc.reset('k2');
  check('reset clears', acc.fill() === 0 && acc.key === 'k2' && acc.rejected === 0);
  check('output before data -> false', acc.output(new Float32Array(256)) === false);
}

// Edge (repetitive step with finite rise, 1 kHz square seen through ~20 ns/div): ETS vs a single frame.
// Truth is the analytic edge; error = rms over the edge region of (reconstruction - truth) in amplitude units.
// Single frame = the same frame linearly interpolated to the fine grid (what the screen shows without ETS).
{
  const n = 64, T = 24, F = 10, amp = 100, riseSamp = 1.0, noise = 0.6;       // 1 sample = 8 ns (125 MS/s) or 4 ns (250 MS/s)
  const edge = (t) => 128 + amp * 0.5 * (1 + Math.tanh(t / (riseSamp / 2.2)));  // 10-90% ~ riseSamp samples
  const acc = new EtsAccumulator(F, 1000), x = new Float64Array(n), first = new Float64Array(n);
  for (let f = 0; f < 800; f++) {
    const c0 = T - rnd();
    for (let i = 0; i < n; i++) x[i] = Math.max(0, Math.min(255, Math.round(edge(i - c0) + noise * gauss())));
    if (f === 0) first.set(x);
    const c = acc.phase(x, 0, n, 128 + amp / 2, true, T);
    if (c >= 0) acc.add(x, 0, n, c, T);
    if (f === 0) var cc0 = c;
  }
  const out = new Float32Array(n * F); acc.output(out);
  // single frame 0 on the same fine grid: linear interpolation, aligned by its own (refined) crossing
  let eE = 0, eS = 0, m = 0;
  for (let g = 0; g < n * F; g++) {
    const t = (g - T * F) / F;                                    // samples relative to the trigger instant
    if (t < -4 || t > 4 || !acc.cnt[g]) continue;
    const truth = edge(t);
    const i = t + cc0, i0 = Math.floor(i), fr = i - i0;
    const lin = first[i0] * (1 - fr) + first[i0 + 1] * fr;
    eE += (out[g] - truth) ** 2; eS += (lin - truth) ** 2; m++;
  }
  eE = Math.sqrt(eE / m) / amp; eS = Math.sqrt(eS / m) / amp;
  check('edge: ETS closer to truth than a single frame', eE < eS * 0.7, 'ETS ' + (100 * eE).toFixed(2) + ' %, single ' + (100 * eS).toFixed(2) + ' %');
}
// rise time of the reconstructed edge (10-90 %) vs a single frame: the single frame, linearly interpolated, is
// smeared by the phase error; here compare the ETS rise time with the true one
{
  const n = 64, T = 24, F = 20, amp = 100, rs = 1.5, edge = (t) => 128 + amp * 0.5 * (1 + Math.tanh(t / (rs / 2.2)));
  const acc = new EtsAccumulator(F, 1000), x = new Float64Array(n);
  for (let f = 0; f < 1000; f++) {
    const c0 = T - rnd();
    for (let i = 0; i < n; i++) x[i] = Math.max(0, Math.min(255, Math.round(edge(i - c0) + 0.5 * gauss())));
    const c = acc.phase(x, 0, n, 178, true, T); if (c >= 0) acc.add(x, 0, n, c, T);
  }
  const out = new Float32Array(n * F); acc.output(out);
  const at = (lv) => { for (let g = 1; g < n * F; g++) if (out[g - 1] < lv && out[g] >= lv) return g / F; return NaN; };
  const tr = at(128 + 0.9 * amp) - at(128 + 0.1 * amp), true_ = rs;
  check('edge rise time recovered within 10 %', Math.abs(tr - true_) / true_ < 0.1, 'got ' + tr.toFixed(3) + ' true ' + true_ + ' samples');
}
// phase spread: asynchronous signal -> wide; phase-locked (same phase every frame) -> narrow
{
  const a = new EtsAccumulator(4), b = new EtsAccumulator(4);
  for (let i = 0; i < 100; i++) { a.accept(10 + rnd()); b.accept(10.3 + 0.005 * rnd()); }
  check('phaseSpread wide for random phases', a.phaseSpread() > 0.9, '' + a.phaseSpread());
  check('phaseSpread narrow for locked phase', b.phaseSpread() < 0.2, '' + b.phaseSpread());
  check('phaseSpread null before 40 frames', new EtsAccumulator(4).phaseSpread() === null);
  b.reset('z'); check('reset clears phase histogram', b.phaseSpread() === null);
}
done();
