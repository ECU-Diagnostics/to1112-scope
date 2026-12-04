import { analyzeIgnition, ignitionRows, noiseStats } from './ignition.js';
import { check, near, done, reseed, gauss } from './testutil.js';
reseed(5);
const fs = 1e6;
/** synthetic secondary-ignition pickup: spike Vp decaying into a plateau Vb (drooping 20%) for tb s, then ringing */
function synth(o) {
  const n = Math.round(o.dur * fs), x = new Float32Array(n), pol = o.pol || 1;
  for (let i = 0; i < n; i++) x[i] = (o.base || 0) + (o.noise || 0.01) * gauss();
  for (const t0 of o.at) {
    const i0 = Math.round(t0 * fs);
    for (let i = i0; i < n; i++) {
      const t = (i - i0) / fs; let v = 0;
      if (t < o.tb) v = o.vb * (1 - 0.2 * t / o.tb) + (o.vp - o.vb) * Math.exp(-t / 6e-6);
      else { const u = t - o.tb; v = -o.amp * Math.exp(-u / o.tau) * Math.sin(2 * Math.PI * o.f * u); if (u > 8e-3) break; }
      x[i] += pol * v;
    }
  }
  return x;
}
const P = { dur: 0.3, at: [0.02, 0.1, 0.18, 0.26], vp: 4, vb: 0.5, tb: 1.5e-3, amp: 0.9, tau: 0.5e-3, f: 3000 };
const N = Math.round(P.dur * fs);
// 4 sparks every 80 ms = 12.5 sparks/s -> 1500 rpm (one spark per 2 revs)
let r = analyzeIgnition(synth(P), N, fs);
check('4 events found', r.events.length === 4, String(r.events.length));
const e = r.events[1];
check('firing voltage ~ 4 V', near(e.peak, 4, 0.25), e.peak.toFixed(2));
check('burn time ~ 1.5 ms', near(e.burnTime, 1.5e-3, 0.1e-3), (e.burnTime * 1e3).toFixed(3));
check('burn voltage ~ plateau (0.5 drooping 20%)', near(e.burnV, 0.45, 0.06), e.burnV.toFixed(3));
check('ring frequency ~ 3 kHz', near(e.ringHz, 3000, 250), e.ringHz.toFixed(0));
check('ring lobes >= 6 (3+ cycles)', e.lobes >= 6 && e.rings >= 3, e.lobes + ' lobes');
check('event time', near(e.t, 0.1, 5e-5));
check('period 80 ms', near(r.events[2].period, 0.08, 1e-4));
check('rpm 1500 (sparksPerRev 0.5)', near(r.rpm, 1500, 5), r.rpm.toFixed(1));
r = analyzeIgnition(synth(P), N, fs, { sparksPerRev: 1 });
check('wasted spark mode: rpm 750', near(r.rpm, 750, 3), r.rpm.toFixed(1));
// negative polarity + dc offset
r = analyzeIgnition(synth(Object.assign({}, P, { pol: -1, base: 0.3 })), N, fs);
check('negative pickup polarity detected', r.pol === -1 && r.events.length === 4 && near(r.events[0].peak, 4, 0.3), r.events.length + ' ' + r.pol);
check('baseline estimated', near(r.base, 0.3, 0.03));
check('forced wrong polarity finds no big events', analyzeIgnition(synth(Object.assign({}, P, { pol: -1 })), N, fs, { polarity: 'pos' }).events.every((q) => q.peak < 2.5));
// 400 kS/s (two channels)
{
  const f4 = 4e5, n4 = Math.round(P.dur * f4), x = new Float32Array(n4);
  const xs = synth(P); for (let i = 0; i < n4; i++) x[i] = xs[Math.round(i * fs / f4)];
  const q = analyzeIgnition(x, n4, f4);
  check('400 kS/s: events, rpm, burn time', q.events.length === 4 && near(q.rpm, 1500, 8) && near(q.events[1].burnTime, 1.5e-3, 0.15e-3), q.rpm.toFixed(0) + ' ' + (q.events[1].burnTime * 1e3).toFixed(2));
}
// shorter burn + faster rpm
{
  const Q = Object.assign({}, P, { tb: 0.8e-3, at: [0.01, 0.03, 0.05, 0.07, 0.09], dur: 0.12 });   // every 20 ms -> 6000 rpm
  const q = analyzeIgnition(synth(Q), Math.round(Q.dur * fs), fs);
  check('6000 rpm, 0.8 ms burn', q.events.length >= 4 && near(q.rpm, 6000, 30) && near(q.events[1].burnTime, 0.8e-3, 0.08e-3), q.rpm.toFixed(0) + ' ' + (q.events[1].burnTime * 1e3).toFixed(2));
}
// weak event below the 40% threshold is not counted, an explicit threshold lowers it
{
  const w = synth(P); const i0 = Math.round(0.22 * fs); for (let i = 0; i < 400; i++) w[i0 + i] += 1.2 * Math.exp(-i / 100);
  check('weak event ignored by auto threshold', analyzeIgnition(w, w.length, fs).events.length === 4);
  check('explicit threshold 0.8 V catches it', analyzeIgnition(w, w.length, fs, { threshold: 0.8 }).events.length === 5);
}
// partial event at the end of the buffer is flagged and not in the table
{
  const x = synth(P), cut = Math.round(0.261 * fs);
  const q = analyzeIgnition(x, cut, fs);
  check('truncated last event is partial', q.events.length === 4 && q.events[3].partial === true && ignitionRows(q).length === 3);
}
check('noise only -> no events + message', (() => { const x = new Float32Array(50000); for (let i = 0; i < x.length; i++) x[i] = 0.02 * gauss(); const q = analyzeIgnition(x, x.length, fs); return q.events.length === 0 && q.error !== ''; })());
check('tiny input safe', analyzeIgnition(new Float32Array(4), 4, fs).events.length === 0);
check('noiseStats', (() => { const x = synth(P), s = noiseStats(x, x.length); return near(s.base, 0, 0.01) && near(s.sigma, 0.01, 0.004); })());
{
  const x = synth(Object.assign({}, P, { dur: 0.5, at: [0.05, 0.2, 0.35] })), t = Date.now();
  analyzeIgnition(x, 500000, fs);
  check('500k samples < 200 ms', Date.now() - t < 200, (Date.now() - t) + ' ms');
}
// F-10: one 60 V glitch among 10 V sparks must not hide the real sparks (threshold from the median of peaks)
{
  const Q = Object.assign({}, P, { vp: 10, vb: 1.2, amp: 2, dur: 0.45, at: [0.02, 0.1, 0.18, 0.26, 0.34, 0.42] });
  const x = synth(Q), g0 = Math.round(0.14 * fs);
  for (let i = 0; i < 60; i++) x[g0 + i] += 60 * Math.exp(-i / 20);
  const q = analyzeIgnition(x, x.length, fs);
  check('60 V glitch: 6 real sparks kept, glitch rejected', q.events.length === 6 && q.rejected === 1 && near(q.rpm, 1500, 10), q.events.length + ' rej ' + q.rejected + ' rpm ' + q.rpm.toFixed(0));
}
// F-10: a weak cylinder (30% of the signal) is counted as weak and as a skipped spark, the others are still found
{
  const Q = Object.assign({}, P, { dur: 0.45, at: [0.02, 0.1, 0.18, 0.26, 0.34, 0.42] });
  const x = synth(Q), w0 = Math.round(0.18 * fs);
  for (let i = w0 - 20; i < w0 + 4000; i++) x[i] *= 0.3;
  const q = analyzeIgnition(x, x.length, fs);
  check('weak spark: reported in weak/missed, rpm still right', q.weak >= 1 && q.missed >= 1 && q.events.length === 5 && near(q.rpm, 1500, 10), 'weak ' + q.weak + ' missed ' + q.missed + ' n ' + q.events.length + ' rpm ' + q.rpm.toFixed(0));
}
done();
