// ignition.js - secondary-ignition measurements from an inductive (clamp / capacitive) pickup, per spark event.
// Waveform model: baseline -> breakdown spike (firing voltage) -> burn plateau (spark, ~1-2.5 ms) -> abrupt end ->
// damped coil oscillation around the baseline -> quiet.  All pure functions on volts, no DOM.
//
//   analyzeIgnition(x, n, fs, opts) -> {events:[{idx, t, peak, burnV, burnTime, lobes, rings, ringHz, period, rpm, partial}],
//                                       rpm, base, sigma, pol, thr, weak, rejected, missed, missedAt, error}
// thr: adaptive (0.4 x median of candidate peaks) unless opts.threshold; weak: candidates below thr; rejected: glitches > 3x median;
// missed: sparks skipped by the period (gap >= 1.6 x median period), missedAt: their expected times, s
//
// idx: sample index of the breakdown (relative to x[0]), t = idx/fs.  peak: firing voltage (|spike|, V at the pickup);
// burnV: burn (spark) voltage = median of the plateau; burnTime: breakdown -> end of the plateau (s);
// lobes: alternating excursions beyond +-h after the burn (h = max(5 sigma, 10% of burnV)); rings = floor(lobes/2) full
// cycles; ringHz: oscillation frequency (0 if < 3 lobes).  period: s since the previous spark; rpm per event.
// Top-level rpm = from the median spark period and opts.sparksPerRev (0.5 = one spark per 2 revolutions: one coil per
// cylinder / single-cylinder 4-stroke; 1 = wasted spark).  Volts at the pickup are not kV: scale with the pickup's ratio.
// Events cut off by the end of the buffer are flagged partial and left out of rpm.

const US = 1e-6;

function median(a) { a = Array.from(a).sort((p, q) => p - q); const m = a.length >> 1; return a.length ? (a.length & 1 ? a[m] : (a[m - 1] + a[m]) / 2) : 0; }

/** baseline (median) and noise sigma (MAD * 1.4826) from <= 4096 strided samples */
export function noiseStats(x, n) {
  const st = Math.max(1, Math.floor(n / 4096)), v = [];
  for (let i = 0; i < n; i += st) v.push(x[i]);
  const base = median(v), mad = median(v.map((q) => Math.abs(q - base)));
  return { base, sigma: mad * 1.4826 };
}

export function analyzeIgnition(x, n, fs, opts = {}) {
  const o = Object.assign({ polarity: 'auto', threshold: 0, sparksPerRev: 0.5, minGap: 3e-3, ringWin: 3e-3, maxBurn: 5e-3, spikeWin: 150 * US }, opts);
  const out = { events: [], rpm: 0, base: 0, sigma: 0, pol: 1, thr: 0, weak: 0, rejected: 0, missed: 0, missedAt: [], error: '' };
  if (!(n > 16) || !(fs > 0)) { out.error = 'мало данных'; return out; }
  const { base, sigma } = noiseStats(x, n);
  let mxp = -Infinity, mxn = -Infinity;
  for (let i = 0; i < n; i++) { const d = x[i] - base; if (d > mxp) mxp = d; if (-d > mxn) mxn = -d; }
  const pol = o.polarity === 'pos' ? 1 : o.polarity === 'neg' ? -1 : (mxp >= mxn ? 1 : -1), mag = pol > 0 ? mxp : mxn;
  out.base = base; out.sigma = sigma; out.pol = pol;
  const floor = Math.max(8 * sigma, 1e-6);
  if (!(mag >= floor)) { out.error = 'искр не видно (сигнал в шуме)'; return out; }
  const dev = (i) => pol * (x[i] - base);
  const sw = Math.max(1, Math.round(o.spikeWin * fs)), refr = Math.max(1, Math.round(o.minGap * fs)), ringN = Math.round(o.ringWin * fs);
  const maxBurn = Math.round(o.maxBurn * fs), m3 = Math.max(1, Math.round(3 * US * fs)), skip30 = Math.max(1, Math.round(30 * US * fs));
  const win150 = Math.max(2, Math.round(150 * US * fs));
  /** one pass over the buffer with breakdown threshold `thr` -> events */
  const scan = (thr) => {
  const evs = [];
  let i = 0;
  while (i < n) {
    if (dev(i) < thr) { i++; continue; }
    const i0 = i;
    // breakdown peak
    let ip = i0, pk = dev(i0);
    for (let j = i0; j < Math.min(n, i0 + sw); j++) { const d = dev(j); if (d > pk) { pk = d; ip = j; } }
    // end of the spike: below 35% of the peak for m3 samples
    let js = ip, run = 0;
    for (let j = ip; j < n; j++) {
      if (dev(j) < 0.35 * pk) { if (++run >= m3) { js = j - run + 1; break; } } else run = 0;
      js = j;
    }
    let partial = false;
    // burn level: median of the raw plateau just after the spike
    const a = Math.min(n, js + skip30), b = Math.min(n, a + win150);
    const seg = []; for (let j = a; j < b; j++) seg.push(dev(j));
    const vb0 = seg.length ? median(seg) : 0;
    let jend = js, burnV = 0, burnTime = 0;
    if (vb0 > Math.max(3 * sigma, 0.02 * pk)) {
      // burn end: raw signal below half of the plateau for m3 samples
      let r = 0, found = false;
      for (let j = a; j < Math.min(n, js + maxBurn); j++) {
        if (dev(j) < 0.5 * vb0) { if (++r >= m3) { jend = j - r + 1; found = true; break; } } else r = 0;
      }
      if (!found) { jend = Math.min(n, js + maxBurn); if (jend >= n) partial = true; }
      const len = jend - js, vs = [];
      for (let j = js + Math.floor(0.2 * len); j < jend - Math.floor(0.1 * len); j++) vs.push(dev(j));
      burnV = vs.length ? median(vs) : vb0;
      burnTime = (jend - i0) / fs;
    } else { jend = js; burnV = Math.max(vb0, 0); burnTime = (js - i0) / fs; }
    // coil oscillation after the burn: alternating lobes beyond +-h, stop at the next spike
    const h = Math.max(5 * sigma, 0.1 * Math.max(burnV, vb0, 0)), we = Math.min(n, jend + ringN);
    if (jend + ringN > n) partial = true;
    let lobes = 0, state = 0, extI = 0, firstI = -1, lastI = -1, ext = 0;
    const closeLobe = () => { if (state !== 0) { lobes++; if (firstI < 0) firstI = extI; lastI = extI; } };
    for (let j = jend; j < we; j++) {
      const d = x[j] - base;                                 // oscillation is symmetric: raw sign
      if (dev(j) >= thr) break;                              // next breakdown
      const s = d > h ? 1 : d < -h ? -1 : 0;
      if (s !== 0 && s !== state) { closeLobe(); state = s; ext = Math.abs(d); extI = j; }
      else if (s === state && s !== 0 && Math.abs(d) > ext) { ext = Math.abs(d); extI = j; }
    }
    closeLobe();
    const ringHz = lobes >= 3 && lastI > firstI ? (lobes - 1) / (2 * (lastI - firstI) / fs) : 0;
    evs.push({ idx: i0, t: i0 / fs, peak: pk, burnV, burnTime, lobes, rings: lobes >> 1, ringHz, period: 0, rpm: 0, partial });
    i = Math.max(jend + 1, i0 + refr, jend + ringN);
  }
  return evs;
  };
  let ev;
  if (o.threshold > 0) { out.thr = o.threshold; ev = scan(out.thr); }
  else {
    // adaptive threshold: a low-threshold scan gives every candidate spark, the reference is the MEDIAN of their peaks (one
    // 60 V glitch among 10 V sparks must not set the level, as the global maximum did); real events need >= 40% of it,
    // peaks > 3x the reference are interference and are dropped; candidates below the threshold are counted as weak sparks
    const cand = scan(Math.max(0.1 * mag, floor)), ref = median(cand.map((e) => e.peak));
    out.thr = Math.max(0.4 * ref, floor);
    out.weak = cand.filter((e) => e.peak < out.thr).length;
    ev = scan(out.thr).filter((e) => { if (e.peak > 3 * ref) { out.rejected++; return false; } return true; });
  }
  out.events = ev;
  for (let k = 1; k < ev.length; k++) {
    ev[k].period = (ev[k].idx - ev[k - 1].idx) / fs;
    ev[k].rpm = ev[k].period > 0 ? 60 / ev[k].period / o.sparksPerRev : 0;
  }
  const per = ev.filter((e, k) => k > 0 && !ev[k - 1].partial && !e.partial).map((e) => e.period);
  if (per.length) {
    const mp = median(per);
    out.rpm = 60 / mp / o.sparksPerRev;
    // a gap of ~2+ periods between neighbouring complete events = skipped sparks (misfire / weak spark below the threshold)
    for (let k = 1; k < ev.length; k++) {
      if (ev[k].partial || ev[k - 1].partial) continue;
      const m = Math.round(ev[k].period / mp) - 1;
      if (m >= 1 && ev[k].period > 1.6 * mp) { out.missed += m; for (let q = 1; q <= m; q++) out.missedAt.push((ev[k - 1].idx + q * mp * fs) / fs); }
    }
  }
  return out;
}

/** newest `max` complete events (rows of the UI table) */
export function ignitionRows(res, max = 8) {
  return res.events.filter((e) => !e.partial).slice(-max);
}
