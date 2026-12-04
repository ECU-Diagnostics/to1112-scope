// auto.js - automotive signal analysis (crank / cam / injector / starter-current compression / alternator / lambda).
// Pure functions on Float32Array volts (x, n samples, fs Hz), no DOM. Never throw: on a problem the result has a
// Russian `error` string and zero numeric fields (no NaN anywhere); success = error ''.
//
//   analyzeCrank(x, n, fs, {teeth:60, missing:2, level:0, hyst:0.1})
//     -> {kind:'inductive'|'hall', rpm, revs:[{idx, rpm, teeth}], gaps:[idx], teethPerRev, teethOk, jitterPct, vpp, error}
//   crankCamPhase(crank, cam, n, fs, {teeth:60, missing:2, hyst:0.1})
//     -> {edges:[{idx, deg}], deg, spread, camPerCycle, error}
//   analyzeInjector(x, n, fs, {battery:0})
//     -> {events:[{idx, width, peak, vOn, hold}], width, peak, period, duty, rpm, battery, error}
//   relCompression(x, n, fs, {cyl:4, mode:'current'|'voltage'})
//     -> {humps:[{idx, val, pct, cyl}], perCyl:[pct], crankRpm, weakCyl, error}
//   alternatorRipple(x, n, fs) -> {vdc, ripplePP, rippleHz, pattern:'ok'|'diode', cv, missing, error}
//   analyzeLambda(x, n, fs, {kind:'zirconia'})
//     -> {min, max, mean, switchHz, richPct, leanToRichMs, richToLeanMs, verdict:'ok'|'lean'|'rich'|'slow'|'dead', error}
//   tpsPair(ch1, ch2, n, fs)
//     -> {min1, max1, min2, max2, swing1, swing2, moved, dead:0|1|2, digital, kind:'mirror'|'offset'|'ratio', slope, sum, diff, dev, error}
//
// Conventions / notes
//  * analyzeCrank: tooth = falling mid-crossing after the positive lobe (inductive) or rising mid-crossing (Hall), with
//    hysteresis band hyst*vpp, sub-sample interpolated. Gap = tooth period > (1+0.62*missing) x the local median period.
//    gaps[] / revs[].idx are sample indices of the first tooth after each gap. A rev = gap tooth to next gap tooth,
//    revs[].teeth = teeth counted in it (= teeth-missing on a healthy wheel). jitterPct = std/mean of tooth periods
//    (gap periods excluded) after a per-rev linear (rpm trend) fit is removed.
//  * crankCamPhase: deg of a cam edge = (teeth since the gap tooth + fraction) * 360/teeth, 0 = gap tooth. Gaps alternate
//    by parity (rev of the first usable cam edge = 0), so deg lives in 0..720 and is *relative to the rev of the first
//    cam edge* (absolute 720-phase is not observable from two channels). With one edge per 2 revs all edges agree.
//    deg/spread are for the cluster of edges within +-90 deg (mod 720) of the first one. Edges before the first gap are skipped.
//  * relCompression: hump height = smoothed peak minus the mean of the two neighbouring troughs (not the signal median: with a DC
//    pedestal and big humps the plain median biases small humps; local troughs also follow a drifting pedestal). pct is relative to the biggest hump. Cylinder index
//    = hump number mod cyl, counted from the first full hump (cylinder identity is relative). Humps closer than 0.2 period
//    to the buffer ends are treated as partial and dropped.
//  * alternatorRipple: pattern 'diode' = hump-height CV > 0.3 or a missing hump (spacing > 1.5 periods), and ripple pp > 0.3 V.
//  * tpsPair: no per-make table: the tracks are related by a robust straight line fitted to the data (opposed, offset and ratio
//    tracks are all one line), so a channel's zero error goes into the intercept. Signals are 2 ms block means, then a 3-median:
//    one ignition spike does not count, a dip of 4 ms or more does. A track at a rail (> 4.7 V, < 0.3 V) is excused only where
//    the line itself runs past that rail: Toyota's second track clips at 5 V at full travel, an open circuit pulled to 5 V
//    at mid travel stays an error. A live pair bends near the ends the same way on every press (0.2 V on a real throttle, not
//    a fault), so what is left after the line is taken off by a median curve over TPS_KNOTS parts of the travel, limited to
//    TPS_BEND: the bend goes, a dip narrower than a part stays even if it repeats at the same spot.
//    dev = worst distance from that curve, in volts of the track with the larger swing.

const US = 1e-6;
const isNum = (v) => typeof v === 'number';

function median(a) {
  const b = Float64Array.from(a); b.sort(); const m = b.length >> 1;
  return b.length ? (b.length & 1 ? b[m] : (b[m - 1] + b[m]) / 2) : 0;
}
function sanitize(o) {
  if (Array.isArray(o)) { for (let i = 0; i < o.length; i++) o[i] = sanitize(o[i]); return o; }
  if (o && typeof o === 'object') { for (const k of Object.keys(o)) o[k] = sanitize(o[k]); return o; }
  return isNum(o) && !Number.isFinite(o) ? 0 : o;
}
function safe(fn, mk) {
  return (...a) => {
    try { return sanitize(fn(...a)); } catch (e) { const r = mk(); r.error = 'ошибка анализа'; return r; }
  };
}
function strided(x, n, maxPts) {
  const st = Math.max(1, Math.floor(n / maxPts)), v = new Float64Array(Math.ceil(n / st));
  let k = 0; for (let i = 0; i < n; i += st) v[k++] = x[i];
  return v.subarray(0, k);
}

// ---------- FFT autocorrelation ----------
function fft(re, im, inv) {
  const N = re.length;
  for (let i = 1, j = 0; i < N; i++) {
    let bit = N >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  const h = N >> 1, c = new Float64Array(h), s = new Float64Array(h), sg = inv ? 1 : -1;
  for (let i = 0; i < h; i++) { const a = 2 * Math.PI * i / N; c[i] = Math.cos(a); s[i] = sg * Math.sin(a); }
  for (let len = 2; len <= N; len <<= 1) {
    const half = len >> 1, step = N / len;
    for (let i = 0; i < N; i += len) {
      for (let j = 0, k = 0; j < half; j++, k += step) {
        const a = i + j, b = a + half, tr = re[b] * c[k] - im[b] * s[k], ti = re[b] * s[k] + im[b] * c[k];
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
      }
    }
  }
}
/** normalised (biased) autocorrelation r[0..m/2] of a[0..m) after mean and linear-trend removal */
function acorr(a, m) {
  let sx = 0, sxx = 0, sy = 0, sxy = 0;
  for (let i = 0; i < m; i++) { sx += i; sxx += i * i; sy += a[i]; sxy += i * a[i]; }
  const den = m * sxx - sx * sx, sl = den ? (m * sxy - sx * sy) / den : 0, ic = (sy - sl * sx) / m;
  let N = 1; while (N < 2 * m) N <<= 1;
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let i = 0; i < m; i++) re[i] = a[i] - ic - sl * i;
  fft(re, im, false);
  for (let i = 0; i < N; i++) { re[i] = re[i] * re[i] + im[i] * im[i]; im[i] = 0; }
  fft(re, im, true);
  const L = (m >> 1) + 1, r = new Float64Array(L), r0 = re[0] || 1;
  for (let i = 0; i < L; i++) r[i] = re[i] / r0;
  return r;
}
/** first strong autocorrelation peak after the first zero crossing: refined lag (samples) or 0 */
function firstPeriod(r, frac = 0.55, minPeak = 0.2) {
  const L = r.length; let l0 = 1;
  while (l0 < L && r[l0] >= 0) l0++;
  if (l0 >= L - 1) return 0;
  let rmax = -Infinity; for (let l = l0; l < L; l++) if (r[l] > rmax) rmax = r[l];
  if (!(rmax >= minPeak)) return 0;
  let l = l0; while (l < L - 1 && r[l] < frac * rmax) l++;
  while (l < L - 1 && r[l + 1] > r[l]) l++;
  if (l >= L - 1 || l < 2) return 0;
  const d = r[l - 1] - 2 * r[l] + r[l + 1];
  return l + (d < 0 ? 0.5 * (r[l - 1] - r[l + 1]) / d : 0);
}

/** repetition rate for the time base: {f} Hz by the median rising edge, so a missing tooth does not count; f = 0 under 3 edges or on irregular ones */
export const edgeFreq = safe(function (x, n, fs) {
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < n; i++) { if (x[i] < mn) mn = x[i]; if (x[i] > mx) mx = x[i]; }
  const e = schmittEdges(x, n, (mn + mx) / 2, (mx - mn) * 0.2, false);
  if (e.length < 3) return { f: 0 };
  const d = Float64Array.from(e.slice(1), (v, i) => v - e[i]).sort(), q1 = d[d.length >> 2], q3 = d[(d.length * 3) >> 2];
  return { f: q3 > 1.5 * q1 ? 0 : fs / d[d.length >> 1] };     // noise has no rate: its edges come at random
}, () => ({ f: 0 }));

// ---------- crank ----------
/** Schmitt trigger crossings of `mid`; falling=true: armed above mid+hb, fires below mid-hb. Returns fractional sample positions. */
function schmittEdges(x, n, mid, hb, falling) {
  const sgn = falling ? 1 : -1, out = [];
  let state = 0, k = 0;
  for (let i = 0; i < n; i++) {
    const y = sgn * (x[i] - mid);
    if (y > hb) { state = 1; k = i; }
    else if (state === 1) {
      if (y >= 0) k = i;
      else if (y < -hb) {
        const yk = sgn * (x[k] - mid), y1 = sgn * (x[k + 1] - mid);
        out.push(k + (yk - y1 > 0 ? yk / (yk - y1) : 0)); state = -1;
      }
    }
  }
  return out;
}

// centered running mean, a symmetric edge does not move
function boxMean(x, n, L) {
  const y = new Float32Array(n), h = L >> 1;
  let sum = 0, a = 0, b = 0;
  for (let i = 0; i < n; i++) {
    for (; b < n && b <= i + h; b++) sum += x[b];
    for (; a < i - h; a++) sum -= x[a];
    y[i] = sum / (b - a);
  }
  return y;
}

function crankCore(x, n, fs, o) {
  const res = { kind: 'hall', vpp: 0, T: [], gt: [], p: [], error: '' };
  if (!(n > 32) || !(fs > 0)) { res.error = 'мало данных'; return res; }
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < n; i++) { const v = x[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
  const vpp = mx - mn; res.vpp = vpp;
  if (!(vpp > 0.02)) { res.error = 'нет зубьев'; return res; }
  const mid = o.level !== 0 ? o.level : (mx + mn) / 2, mg = 0.15 * vpp;
  let ext = 0; for (let i = 0; i < n; i++) { const v = x[i]; if (v < mn + mg || v > mx - mg) ext++; }
  res.kind = ext > 0.75 * n ? 'hall' : 'inductive';
  const ind = res.kind === 'inductive', fall = o.fall ?? ind, hb = 0.5 * o.hyst * vpp;
  let T = schmittEdges(x, n, mid, hb, fall);
  // in the gap an inductive signal rests near the comparator and 8-bit noise flips it there, the gap falls apart:
  // the median still gives the tooth, average over 1/16 of it and take the edges again
  if (ind && T.length >= 8) {
    const dt = new Float64Array(T.length - 1);
    for (let i = 0; i < dt.length; i++) dt[i] = T[i + 1] - T[i];
    const L = Math.floor(median(Array.from(dt)) / 16);
    if (L >= 3) T = schmittEdges(boxMean(x, n, L), n, mid, hb, fall);
  }
  res.T = T;
  if (T.length < 3) { res.error = 'нет зубьев'; return res; }
  const p = new Float64Array(T.length - 1);
  for (let i = 0; i < p.length; i++) p[i] = T[i + 1] - T[i];
  res.p = p;
  if (o.missing >= 1) {
    const thr = 1 + 0.62 * o.missing, w = [];
    for (let i = 0; i < p.length; i++) {
      w.length = 0;
      for (let j = Math.max(0, i - 4); j <= Math.min(p.length - 1, i + 4); j++) if (j !== i) w.push(p[j]);
      if (w.length >= 2 && p[i] > thr * median(w)) res.gt.push(i + 1);
    }
  }
  return res;
}

/** tooth times in samples T and the indices gt of the teeth after a gap: what cylinders.js needs from the crank signal */
export function crankTeeth(x, n, fs, opts = {}) { return crankCore(x, n, fs, Object.assign({ teeth: 60, missing: 2, level: 0, hyst: 0.1 }, opts)); }

export const analyzeCrank = safe(function (x, n, fs, opts = {}) {
  const o = Object.assign({ teeth: 60, missing: 2, level: 0, hyst: 0.1 }, opts);
  const out = { kind: 'hall', rpm: 0, revs: [], gaps: [], teethPerRev: 0, teethOk: false, jitterPct: 0, vpp: 0, error: '' };
  const c = crankCore(x, n, fs, o);
  out.kind = c.kind; out.vpp = c.vpp;
  if (c.error) { out.error = c.error; return out; }
  const { T, gt, p } = c;
  out.gaps = gt.map((g) => Math.round(T[g]));
  const segs = [];   // [firstPeriod, lastPeriodExclusive)
  for (let k = 0; k + 1 < gt.length; k++) {
    const a = gt[k], b = gt[k + 1];
    out.revs.push({ idx: Math.round(T[a]), rpm: 60 * fs / (T[b] - T[a]), teeth: b - a });
    if (b - a - 1 >= 4) segs.push([a, b - 1]);
  }
  if (out.revs.length) {
    out.rpm = median(out.revs.map((r) => r.rpm));
    out.teethPerRev = Math.round(median(out.revs.map((r) => r.teeth)));
    out.teethOk = out.teethPerRev === o.teeth - o.missing;
  } else {
    const pt = [];
    const gset = new Set(gt.map((g) => g - 1));
    for (let i = 0; i < p.length; i++) if (!gset.has(i)) pt.push(p[i]);
    const mp = median(pt);
    if (mp > 0) out.rpm = 60 * fs / (mp * o.teeth);
    out.error = gt.length ? 'мало оборотов (нужно 2 пропуска)' : 'пропуск зуба не найден';
    segs.push([0, p.length]);
    if (gt.length) { segs.length = 0; const g = gt[0] - 1; if (g >= 4) segs.push([0, g]); if (p.length - gt[0] >= 4) segs.push([gt[0], p.length]); }
  }
  // jitter: per segment linear fit of periods, pooled residual std / mean
  let sse = 0, cnt = 0, sm = 0;
  for (const [a, b] of segs) {
    const m = b - a; if (m < 4) continue;
    let sx = 0, sxx = 0, sy = 0, sxy = 0;
    for (let i = 0; i < m; i++) { const y = p[a + i]; sx += i; sxx += i * i; sy += y; sxy += i * y; }
    const den = m * sxx - sx * sx, sl = (m * sxy - sx * sy) / den, ic = (sy - sl * sx) / m;
    for (let i = 0; i < m; i++) { const e = p[a + i] - ic - sl * i; sse += e * e; }
    cnt += m; sm += sy;
  }
  if (cnt > 0 && sm > 0) out.jitterPct = 100 * Math.sqrt(sse / cnt) / (sm / cnt);
  return out;
}, () => ({ kind: 'hall', rpm: 0, revs: [], gaps: [], teethPerRev: 0, teethOk: false, jitterPct: 0, vpp: 0, error: '' }));

const WHEEL_MIN = 8, MARK_MIN = 3;   // teeth a rev that no cam has; deg, edges this close are one mark chattering

/** the second lane has as many teeth a rev as the crank: a wheel, no cam.  Where its gap is against the crank's, in crank deg, on edges of one
 *  polarity (the rising and the falling edge of a tooth are half a tooth apart) -> {sameWheel, teeth, shift, shiftSpread} or null */
function wheelShift(c, cam, n, fs, o) {
  const { T, gt } = c, per = median(gt.slice(1).map((g, i) => g - gt[i])), last = gt.length - 1;
  if (per < WHEEL_MIN) return null;
  const w = crankCore(cam, n, fs, Object.assign({}, o, { level: 0, fall: c.kind === 'inductive' }));
  if (w.error) return null;
  let ne = 0;
  for (const e of w.T) if (e >= T[gt[0]] && e < T[gt[last]]) ne++;
  if (Math.abs(ne / last - per) > o.missing + 1) return null;   // a wheel without a gap has the missing teeth more
  const sh = [];
  for (let k = 0; k < last; k++) {
    const a = T[gt[k]], rev = T[gt[k + 1]] - a;
    let d = Infinity;
    for (const g of w.gt) if (Math.abs(w.T[g] - a) < Math.abs(d)) d = w.T[g] - a;
    if (Math.abs(d) <= rev / 2) sh.push(d / rev * 360);
  }
  const r = { sameWheel: true, teeth: Math.round(ne / last) };     // no gap on it: no shift either, the fields stay out
  if (sh.length) { r.shift = median(sh); r.shiftSpread = Math.max(...sh) - Math.min(...sh); }
  return r;
}

export const crankCamPhase = safe(function (crank, cam, n, fs, opts = {}) {
  const o = Object.assign({ teeth: 60, missing: 2, level: 0, hyst: 0.1 }, opts);
  const out = { edges: [], deg: 0, spread: 0, camPerCycle: 0, sameWheel: false, error: '' };
  const c = crankCore(crank, n, fs, o);
  if (c.error) { out.error = c.error; return out; }
  if (!c.gt.length) { out.error = 'пропуск зуба не найден'; return out; }
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < n; i++) { const v = cam[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
  if (!(mx - mn > 0.02)) { out.error = 'нет сигнала распредвала'; return out; }
  const ce = schmittEdges(cam, n, (mx + mn) / 2, 0.5 * o.hyst * (mx - mn), false);
  const { T, gt } = c, isGap = new Uint8Array(T.length);
  for (const g of gt) isGap[g] = 1;
  const raw = []; // {idx, d (deg in rev), gi}
  let g = -1, j = 0;
  for (const e of ce) {
    while (g + 1 < gt.length && T[gt[g + 1]] <= e) g++;
    if (g < 0) continue;
    if (j < gt[g]) j = gt[g];
    while (j + 1 < T.length && T[j + 1] <= e) j++;
    let pitch;
    if (j + 1 < T.length && !isGap[j + 1]) pitch = T[j + 1] - T[j];
    else if (j - 1 >= gt[g]) pitch = T[j] - T[j - 1];
    else continue;
    const frac = (e - T[j]) / pitch;
    if (j + 1 >= T.length && frac > o.missing + 1.5) continue;
    raw.push({ idx: Math.round(e), d: (j - gt[g] + frac) * 360 / o.teeth, gi: g });
  }
  if (!raw.length) { out.error = 'фронтов распредвала нет'; return out; }
  const g0 = raw[0].gi;
  out.edges = raw.map((r) => ({ idx: r.idx, deg: r.d + 360 * ((r.gi - g0) & 1) }));
  const revSpan = gt.length - 1;
  if (revSpan >= 2) {
    let ne = 0; const t0 = T[gt[0]], t1 = T[gt[gt.length - 1]];
    for (const e of ce) if (e >= t0 && e < t1) ne++;
    out.camPerCycle = Math.round(ne * 2 / revSpan);
    const w = wheelShift(c, cam, n, fs, o);
    if (w) return Object.assign(out, w);
  }
  // the marks are the edges of the first cycle, a later edge belongs to the nearest one on the 720 circle and the spread is how far one mark
  // walks: a wheel of many marks has its neighbours closer than any fixed window
  const off = (d) => { d %= 720; return d >= 360 ? d - 720 : d < -360 ? d + 720 : d; };
  const marks = [];
  for (let i = 0; i < raw.length && raw[i].gi - g0 < 2; i++) {
    const d = out.edges[i].deg;
    if (marks.every((m) => Math.abs(off(d - m)) > MARK_MIN)) marks.push(d);
  }
  let win = 90;
  for (let i = 1; i < marks.length; i++) for (let k = 0; k < i; k++) win = Math.min(win, Math.abs(off(marks[i] - marks[k])) / 2);
  const grp = marks.map(() => []);
  for (const e of out.edges) {
    let best = 0, bd = Infinity;
    for (let i = 0; i < marks.length; i++) { const d = off(e.deg - marks[i]); if (Math.abs(d) < Math.abs(bd)) { bd = d; best = i; } }
    if (Math.abs(bd) <= win) grp[best].push(bd);
  }
  out.deg = (((marks[0] + median(grp[0])) % 720) + 720) % 720;
  out.spread = Math.max(...grp.map((g) => Math.max(...g) - Math.min(...g)));
  return out;
}, () => ({ edges: [], deg: 0, spread: 0, camPerCycle: 0, sameWheel: false, error: '' }));

// ---------- injector ----------
function estimateBattery(x, n) {
  const v = strided(x, n, 16384), BW = 0.25, NB = 128, cnt = new Int32Array(NB);
  for (let i = 0; i < v.length; i++) { const b = Math.floor(v[i] / BW); if (b >= 0 && b < NB) cnt[b]++; }
  let mc = 0; for (let b = 0; b < NB; b++) if (cnt[b] > mc) mc = cnt[b];
  let hb = -1; for (let b = NB - 1; b >= 0; b--) if (cnt[b] >= 0.12 * mc && cnt[b] > 0) { hb = b; break; }
  if (hb < 0) return 0;
  const c = (hb + 0.5) * BW; let s = 0, k = 0;
  for (let i = 0; i < v.length; i++) if (Math.abs(v[i] - c) < 0.6) { s += v[i]; k++; }
  return k ? s / k : c;
}

export const analyzeInjector = safe(function (x, n, fs, opts = {}) {
  const o = Object.assign({ battery: 0, merge: 300, perCycle: 1 }, opts);
  const out = { events: [], width: 0, peak: 0, period: 0, duty: 0, rpm: 0, battery: 0, error: '' };
  if (!(n > 32) || !(fs > 0)) { out.error = 'мало данных'; return out; }
  const bat = o.battery > 0 ? o.battery : estimateBattery(x, n);
  if (!(bat >= 4)) { out.error = 'напряжение питания не найдено'; return out; }
  out.battery = bat;
  const lowT = 0.5 * bat, highT = 0.8 * bat, bandLo = 0.85 * bat, bandHi = 1.15 * bat;
  const settleN = Math.max(2, Math.round(5 * US * fs)), maxScan = Math.round(5e-3 * fs), minW = 100 * US, mergeN = Math.round(o.merge * US * fs);
  let armed = false, i = 0;
  while (i < n) {
    const v = x[i];
    if (!armed) { if (v >= highT) armed = true; i++; continue; }
    if (v >= lowT) { i++; continue; }
    // drop at i
    const d = i > 0 ? i - 1 + (x[i - 1] - lowT) / (x[i - 1] - v) : i;
    let e = i, mnv = v;
    while (e < n && x[e] < highT) { if (x[e] < mnv) mnv = x[e]; e++; }
    // peak & hold: the driver chops the current and the pin jumps to the battery between the chops, the injector stays open: the pulse ends at the last rise
    for (let q = e, lim = Math.min(n, e + mergeN); e < n && q < lim; q++) {
      if (x[q] >= lowT) continue;
      for (e = q; e < n && x[e] < highT; e++) if (x[e] < mnv) mnv = x[e];
      q = e; lim = Math.min(n, e + mergeN);
    }
    if (e >= n) break;   // pulse cut off by the buffer end
    const s = e - 1 + (highT - x[e - 1]) / (x[e] - x[e - 1]);   // spike start (rise through 0.8 battery)
    // spike peak until the signal settles back to battery; an off phase of the chop can leave the pin at the battery first, so wait the whole merge gap
    let pk = x[e], run = 0, seenHigh = -1, j = e;
    for (; j < n && j < e + maxScan; j++) {
      const w = x[j]; if (w > pk) pk = w;
      if (w > bandHi) { if (seenHigh < 0) seenHigh = j; run = 0; }
      else if (w >= bandLo) { if (++run >= settleN && (seenHigh >= 0 || j >= e + mergeN)) { j++; break; } }
      else if (w < lowT) break;
      else run = 0;
    }
    i = j;
    const late = seenHigh > e + settleN ? seenHigh : 0;   // pulse ended at the spike, not at the last rise
    const width = ((late || s) - d) / fs;
    if (width < minW || mnv > 0.3 * bat) continue;
    // open-phase statistics
    const a = Math.ceil(d), L = e - a;
    const seg = x.subarray(a, e), vOn = median(seg);
    let hold = false;
    if (L >= 12) {
      const f0 = Math.max(a + 1, a), nf = Math.max(3, Math.round(0.15 * L));
      const vFirst = median(x.subarray(f0, f0 + nf)), lim = vFirst + Math.max(1, 0.1 * bat);
      let c = 0, tot = 0;
      for (let q = a + Math.round(0.4 * L); q < e; q++) { tot++; if (x[q] > lim) c++; }
      hold = tot > 0 && c > 0.3 * tot;
    }
    out.events.push({ idx: Math.round(d), width, peak: pk, vOn, hold });
  }
  const ev = out.events;
  if (!ev.length) { out.error = 'импульсов не найдено'; return out; }
  out.width = median(ev.map((q) => q.width)); out.peak = median(ev.map((q) => q.peak));
  if (ev.length < 2) { out.error = 'один импульс: период не определить'; return out; }
  const df = []; for (let k = 1; k < ev.length; k++) df.push((ev[k].idx - ev[k - 1].idx) / fs);
  out.period = median(df);
  if (out.period > 0) { out.duty = Math.min(1, out.width / out.period); out.rpm = 120 / (out.period * o.perCycle); }
  return out;
}, () => ({ events: [], width: 0, peak: 0, period: 0, duty: 0, rpm: 0, battery: 0, error: '' }));

// ---------- relative compression ----------
/** a linear pressure sensor: p = zero + perV * volts, bar.  Humps are counted between the 10 and 90 % of the range, so a vacuum trace
 *  with no clear stroke just gives its limits; a sensor in a spark plug hole has one hump per cycle */
export const analyzePressure = safe(function (x, n, fs, opts = {}) {
  const o = Object.assign({ perV: 0, zero: 0, minRange: 0.05 }, opts);
  const p = new Float32Array(n);
  for (let i = 0; i < n; i++) p[i] = o.zero + o.perV * x[i];
  const sorted = Float32Array.from(p).sort(), lo = sorted[Math.floor(0.02 * (n - 1))], hi = sorted[Math.floor(0.98 * (n - 1))];
  const pmin = sorted[0], pmax = sorted[n - 1], pmean = p.reduce((a, b) => a + b, 0) / n, peaks = [], at = [];
  const up = lo + 0.5 * (hi - lo), down = lo + 0.25 * (hi - lo), high = hi - lo >= o.minRange;
  let inHump = false, top = -Infinity, ti = 0;
  for (let i = 0; high && i < n; i++) {
    if (!inHump) { if (p[i] > up) { inHump = true; top = p[i]; ti = i; } continue; }
    if (p[i] > top) { top = p[i]; ti = i; }
    if (p[i] < down) { inHump = false; peaks.push(top); at.push(ti); }
  }
  const T = at.length > 1 ? (at[at.length - 1] - at[0]) / (at.length - 1) / fs : 0;
  const pk = peaks.length ? Math.max.apply(null, peaks) : 0, spreadPct = peaks.length > 2 && pk > 0 ? 100 * (pk - Math.min.apply(null, peaks)) / pk : 0;
  return { pmin, pmax, pmean, peaks: peaks.length, peakMean: peaks.length ? peaks.reduce((a, b) => a + b, 0) / peaks.length : 0, spreadPct, rpm: T > 0 ? 120 / T : 0 };
}, () => ({ pmin: 0, pmax: 0, pmean: 0, peaks: 0, peakMean: 0, spreadPct: 0, rpm: 0, error: '' }));

export const relCompression = safe(function (x, n, fs, opts = {}) {
  const o = Object.assign({ cyl: 4, mode: 'current' }, opts);
  const out = { humps: [], perCyl: [], crankRpm: 0, weakCyl: -1, error: '' };
  const cyl = Math.max(1, Math.round(o.cyl)), sgn = o.mode === 'voltage' ? -1 : 1;
  if (!(n >= 64) || !(fs > 0)) { out.error = 'мало данных'; return out; }
  const dec = Math.max(1, Math.floor(n / 4096)), m = Math.floor(n / dec);
  if (m < 32) { out.error = 'мало данных'; return out; }
  const d = new Float64Array(m);
  for (let k = 0, i = 0; k < m; k++) { let s = 0; for (let q = 0; q < dec; q++) s += x[i++]; d[k] = sgn * s / dec; }
  const r = acorr(d, m);
  let P = firstPeriod(r, 0.6, 0.2);
  if (!(P >= 4)) { out.error = 'пульсаций компрессии не видно'; return out; }
  // a dead cylinder leaves one hump per cycle standing out: the period found is then the whole cycle, the humps come at its cyl-th part
  for (let q = cyl; q >= 2; q--) {
    const l = P / q, a = Math.max(2, Math.floor(0.85 * l)), b = Math.min(r.length - 2, Math.ceil(1.15 * l));
    if (!(l >= 4)) continue;
    let bl = -1;
    for (let i = a; i <= b; i++) if (r[i] >= r[i - 1] && r[i] >= r[i + 1] && (bl < 0 || r[i] > r[bl])) bl = i;
    if (bl >= 0 && r[bl] > 0.15) { P = bl; break; }
  }
  // smooth, find local maxima
  const w = Math.max(1, Math.round(P / 12)), s = new Float64Array(m), pre = new Float64Array(m + 1);
  for (let i = 0; i < m; i++) pre[i + 1] = pre[i] + d[i];
  let smin = Infinity, smax = -Infinity;
  for (let i = 0; i < m; i++) {
    const a = Math.max(0, i - (w >> 1)), b = Math.min(m, i + (w >> 1) + 1);
    s[i] = (pre[b] - pre[a]) / (b - a); if (s[i] < smin) smin = s[i]; if (s[i] > smax) smax = s[i];
  }
  // walk the schedule from the tallest hump: every slot counts, a weak cylinder is a low hump and a dead one zero, so j % cyl stays on its cylinder
  const span0 = smax - smin, inner = (k) => k >= 0.2 * P && k <= m - 1 - 0.2 * P;
  let top = -1;
  for (let k = 0; k < m; k++) if (inner(k) && (top < 0 || s[k] > s[top])) top = k;
  const slot = (c) => {                                        // the hump near c: {k: its top, live: a real hump there}
    const a = Math.max(1, Math.round(c - 0.3 * P)), b = Math.min(m - 2, Math.round(c + 0.3 * P));
    let k = -1;
    for (let q = a; q <= b; q++) if (s[q] >= s[q - 1] && s[q] > s[q + 1] && (k < 0 || s[q] > s[k])) k = q;
    if (k < 0) return { k: Math.round(c), live: false };
    let lo = s[k];
    for (let q = a; q <= b; q++) if (s[q] < lo) lo = s[q];
    return { k, live: s[k] - lo > 0.02 * span0 };
  };
  const pks = [top], dead = new Set();
  for (const dir of [1, -1]) {
    let c = top;
    for (;;) {
      const p = slot(c + dir * P), at = p.live ? p.k : Math.round(c + dir * P);
      if (!inner(at)) break;
      if (dir > 0) pks.push(at); else pks.unshift(at);
      if (!p.live) dead.add(at);
      c = p.live ? p.k : c + dir * P;
    }
  }
  if (pks.length < Math.max(3, cyl)) { out.error = 'мало пиков компрессии'; return out; }
  // per-hump floor = mean of the troughs on both sides (follows a drifting pedestal); one side only near the buffer ends
  const tw = Math.floor(0.55 * P);
  const vals = pks.map((k) => {
    if (dead.has(k)) return 0;
    let acc = 0, c = 0;
    if (k - tw >= 0) { let t = Infinity; for (let q = k - tw; q <= k; q++) if (s[q] < t) t = s[q]; acc += t; c++; }
    if (k + tw <= m - 1) { let t = Infinity; for (let q = k; q <= k + tw; q++) if (s[q] < t) t = s[q]; acc += t; c++; }
    return Math.max(0, s[k] - (c ? acc / c : smin));
  });
  const vmax = Math.max(...vals);
  if (!(vmax > 0)) { out.error = 'пульсаций компрессии не видно'; return out; }
  const sum = new Float64Array(cyl), cn = new Int32Array(cyl);
  pks.forEach((k, j) => {
    const pct = 100 * vals[j] / vmax, c = j % cyl;
    out.humps.push({ idx: Math.min(n - 1, k * dec + (dec >> 1)), val: vals[j], pct, cyl: c });
    sum[c] += pct; cn[c]++;
  });
  for (let c = 0; c < cyl; c++) out.perCyl.push(cn[c] ? sum[c] / cn[c] : 0);
  const span = (pks[pks.length - 1] - pks[0]) * dec / fs;
  if (span > 0) out.crankRpm = (pks.length - 1) / span * 120 / cyl;
  if (cyl > 1) {
    let lo = 0, hi = 0;
    for (let c = 1; c < cyl; c++) { if (out.perCyl[c] < out.perCyl[lo]) lo = c; if (out.perCyl[c] > out.perCyl[hi]) hi = c; }
    if (out.perCyl[lo] < 0.8 * out.perCyl[hi]) out.weakCyl = lo;
  }
  return out;
}, () => ({ humps: [], perCyl: [], crankRpm: 0, weakCyl: -1, error: '' }));

// ---------- alternator ripple ----------
export const alternatorRipple = safe(function (x, n, fs) {
  const out = { vdc: 0, ripplePP: 0, rippleHz: 0, pattern: 'ok', cv: 0, missing: 0, error: '' };
  if (!(n >= 64) || !(fs > 0)) { out.error = 'мало данных'; return out; }
  let sum = 0; for (let i = 0; i < n; i++) sum += x[i];
  out.vdc = sum / n;
  const sv = strided(x, n, 20000); sv.sort();
  const q = Math.max(0, Math.floor(0.001 * sv.length));
  out.ripplePP = sv[sv.length - 1 - q] - sv[q];
  const L = Math.min(n, 65536), seg = new Float64Array(L);
  for (let i = 0; i < L; i++) seg[i] = x[i];
  const P = firstPeriod(acorr(seg, L), 0.5, 0.2);
  if (!(P >= 3)) { out.error = 'период пульсаций не найден'; return out; }
  // a failed diode makes the electrical period (6 humps) the strongest repeat: fold the signal on P and, if the folded
  // profile shows 4..6 separate humps, the hump period is P/6
  let Ph = P;
  if (P >= 24) {
    const B = 96, sm = new Float64Array(B), cn = new Int32Array(B), prof = new Float64Array(B);
    for (let i = 0; i < L; i++) { const b = Math.floor(((i % P) / P) * B) % B; prof[b] += seg[i]; cn[b]++; }
    let pmin = Infinity, pmax = -Infinity;
    for (let b = 0; b < B; b++) prof[b] = cn[b] ? prof[b] / cn[b] : 0;
    for (let b = 0; b < B; b++) { sm[b] = (prof[(b + B - 1) % B] + prof[b] + prof[(b + 1) % B]) / 3; if (sm[b] < pmin) pmin = sm[b]; if (sm[b] > pmax) pmax = sm[b]; }
    const at = (b) => sm[((b % B) + B) % B], w = B >> 4, v = B >> 3, cnt = [];
    for (let b = 0; b < B; b++) {
      let ok = true;
      for (let t = -w; t < 0 && ok; t++) if (at(b + t) >= sm[b]) ok = false;
      for (let t = 1; t <= w && ok; t++) if (at(b + t) > sm[b]) ok = false;
      if (!ok) continue;
      let l = Infinity, r = Infinity;
      for (let t = 0; t <= v; t++) { l = Math.min(l, at(b - t)); r = Math.min(r, at(b + t)); }
      if (sm[b] - Math.max(l, r) >= 0.05 * (pmax - pmin)) cnt.push(b);
    }
    if (cnt.length >= 4 && cnt.length <= 6) Ph = P / 6;
  }
  out.rippleHz = fs / Ph;
  // hump statistics on a block-averaged copy (~16 points per period)
  const dec = Math.max(1, Math.floor(Ph / 16)), m = Math.floor(n / dec), Pd = Ph / dec;
  const s = new Float64Array(m); let smin = Infinity;
  for (let k = 0, i = 0; k < m; k++) { let a = 0; for (let t = 0; t < dec; t++) a += x[i++]; s[k] = a / dec; if (s[k] < smin) smin = s[k]; }
  const h = Math.max(1, Math.floor(0.4 * Pd)), pks = [];
  for (let k = h; k < m - h; k++) {
    let ok = true;
    for (let t = k - h; t < k && ok; t++) if (s[t] >= s[k]) ok = false;
    for (let t = k + 1; t <= k + h && ok; t++) if (s[t] > s[k]) ok = false;
    if (ok) pks.push(k);
  }
  if (pks.length < 6) { out.error = 'мало периодов пульсаций'; return out; }
  const hts = pks.map((k) => s[k] - smin);
  let mean = 0; for (const v of hts) mean += v; mean /= hts.length;
  let vr = 0; for (const v of hts) vr += (v - mean) * (v - mean);
  out.cv = mean > 0 ? Math.sqrt(vr / hts.length) / mean : 0;
  let miss = 0;
  for (let k = 1; k < pks.length; k++) { const sp = (pks[k] - pks[k - 1]) / Pd; if (sp > 1.5) miss += Math.round(sp) - 1; }
  out.missing = miss;
  if ((out.cv > 0.3 || miss > 0) && out.ripplePP >= 0.3) out.pattern = 'diode';
  return out;
}, () => ({ vdc: 0, ripplePP: 0, rippleHz: 0, pattern: 'ok', cv: 0, missing: 0, error: '' }));

// ---------- lambda (narrowband zirconia) ----------
export const analyzeLambda = safe(function (x, n, fs, opts = {}) {
  const o = Object.assign({ kind: 'zirconia' }, opts);
  const out = { min: 0, max: 0, mean: 0, switchHz: 0, richPct: 0, leanToRichMs: 0, richToLeanMs: 0, verdict: 'dead', error: '' };
  if (!(n >= 16) || !(fs > 0)) { out.error = 'мало данных'; return out; }
  if (o.kind !== 'zirconia') { out.error = 'тип датчика не поддержан'; return out; }
  let mn = Infinity, mx = -Infinity, sum = 0, rich = 0;
  const hi = 0.6, lo = 0.3;   // wide hysteresis: robust to noise spikes on the slow edges
  let st = 0; const rises = [], rise = [], fall = [];
  // 0.3 -> 0.6 V transition time: slope of a least-squares line through the samples between the 0.22 and 0.68 V
  // levels (unbiased by noise, unlike last-below/first-above timing); falls back to the raw span for < 3 samples
  let lowSeen = false, highSeen = false, rs = 0, fs0 = 0;
  const R = [0, 0, 0, 0, 0], F = [0, 0, 0, 0, 0];   // n, sum t, sum v, sum tt, sum tv
  const add = (A, t, v) => { A[0]++; A[1] += t; A[2] += v; A[3] += t * t; A[4] += t * v; };
  const slope = (A) => { const d = A[0] * A[3] - A[1] * A[1]; return A[0] >= 3 && d > 0 ? Math.abs((A[0] * A[4] - A[1] * A[2]) / d) : 0; };
  for (let i = 0; i < n; i++) {
    const v = x[i];
    if (v < mn) mn = v; if (v > mx) mx = v; sum += v; if (v > 0.45) rich++;
    if (v > hi) { if (st !== 1) { if (st === -1) rises.push(i); st = 1; } } else if (v < lo) st = -1;
    if (v < 0.22) {
      if (highSeen) { const sl = slope(F); fall.push(sl > 0 ? 0.3 / sl : (i - fs0) / fs); highSeen = false; }
      lowSeen = true; rs = i; R.fill(0);
    } else if (v > 0.68) {
      if (lowSeen) { const sl = slope(R); rise.push(sl > 0 ? 0.3 / sl : (i - rs) / fs); lowSeen = false; }
      highSeen = true; fs0 = i; F.fill(0);
    } else {
      if (lowSeen) add(R, (i - rs) / fs, v);
      if (highSeen) add(F, (i - fs0) / fs, v);
    }
  }
  out.min = mn; out.max = mx; out.mean = sum / n; out.richPct = 100 * rich / n;
  const k = rises.length;
  if (k >= 2) out.switchHz = (k - 1) * fs / (rises[k - 1] - rises[0]);
  if (rise.length) out.leanToRichMs = median(rise) * 1000;
  if (fall.length) out.richToLeanMs = median(fall) * 1000;
  if (mx - mn < 0.2) { out.verdict = 'dead'; return out; }
  if (k >= 3 && (out.switchHz < 0.5 || (rise.length && out.leanToRichMs > 300) || (fall.length && out.richToLeanMs > 300))) { out.verdict = 'slow'; return out; }
  out.verdict = out.richPct < 30 ? 'lean' : out.richPct > 70 ? 'rich' : 'ok';
  if (k < 3) out.error = 'мало переключений';
  return out;
}, () => ({ min: 0, max: 0, mean: 0, switchHz: 0, richPct: 0, leanToRichMs: 0, richToLeanMs: 0, verdict: 'dead', error: '' }));

// ---------- two-track throttle / pedal sensor ----------
const TPS_BLOCK_MS = 2, TPS_RAIL_HI = 4.7, TPS_RAIL_LO = 0.3, TPS_MIN_MOVE = 1, TPS_DEAD = 0.15, TPS_PULSES = 1.5, TPS_KNOTS = 10, TPS_BEND = 0.2;
const tpsBlank = () => ({ min1: 0, max1: 0, min2: 0, max2: 0, swing1: 0, swing2: 0, moved: false, dead: 0, digital: false, kind: '', slope: 0, sum: 0, diff: 0, dev: 0, error: '' });
const med3 = (p, q, s) => Math.max(Math.min(p, q), Math.min(Math.max(p, q), s));
function med3Line(v) {
  const o = v.slice();
  for (let i = 1; i + 1 < v.length; i++) o[i] = med3(v[i - 1], v[i], v[i + 1]);
  return o;
}
function lineFit(x, y, use) {
  let c = 0, sx = 0, sy = 0, xx = 0, xy = 0;
  for (let i = 0; i < x.length; i++) if (use[i]) { c++; sx += x[i]; sy += y[i]; xx += x[i] * x[i]; xy += x[i] * y[i]; }
  const d = c * xx - sx * sx, a = d > 0 ? (c * xy - sx * sy) / d : 0;
  return { a, b: c ? (sy - a * sx) / c : 0, c };
}
const atRail = (v) => v >= TPS_RAIL_HI || v <= TPS_RAIL_LO;
/** piecewise-linear median of r over x: one knot per part of the x range that has at least 3 points */
function bendCurve(x, r, want) {
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < x.length; i++) if (want[i]) { if (x[i] < lo) lo = x[i]; if (x[i] > hi) hi = x[i]; }
  const parts = Array.from({ length: TPS_KNOTS }, () => [[], []]), w = (hi - lo) / TPS_KNOTS;
  if (!(w > 0)) return () => 0;
  for (let i = 0; i < x.length; i++) if (want[i]) { const p = parts[Math.min(TPS_KNOTS - 1, Math.floor((x[i] - lo) / w))]; p[0].push(x[i]); p[1].push(r[i]); }
  const kx = [], ky = [];
  for (const [px, pr] of parts) if (px.length >= 3) { kx.push(median(px)); ky.push(Math.max(-TPS_BEND, Math.min(TPS_BEND, median(pr)))); }
  return (v) => {
    if (!kx.length) return 0;
    if (v <= kx[0]) return ky[0];
    for (let j = 1; j < kx.length; j++) if (v <= kx[j]) return ky[j - 1] + (ky[j] - ky[j - 1]) * (v - kx[j - 1]) / (kx[j] - kx[j - 1]);
    return ky[ky.length - 1];
  };
}

export const tpsPair = safe(function (ch1, ch2, n, fs) {
  const r = tpsBlank();
  n = Math.min(n, ch1 ? ch1.length : 0, ch2 ? ch2.length : 0);
  const m = Math.max(2, Math.round(fs * TPS_BLOCK_MS / 1000)), N = Math.floor(n / m);
  if (!(fs > 0) || N < 16) { r.error = 'мало данных'; return r; }

  const raw1 = new Float64Array(N), raw2 = new Float64Array(N), pp1 = new Float64Array(N), pp2 = new Float64Array(N);
  for (let k = 0, i = 0; k < N; k++) {
    let s1 = 0, s2 = 0, lo1 = Infinity, hi1 = -Infinity, lo2 = Infinity, hi2 = -Infinity;
    for (let j = 0; j < m; j++, i++) {
      const p = ch1[i], q = ch2[i];
      s1 += p; s2 += q;
      if (p < lo1) lo1 = p; if (p > hi1) hi1 = p;
      if (q < lo2) lo2 = q; if (q > hi2) hi2 = q;
    }
    raw1[k] = s1 / m; raw2[k] = s2 / m; pp1[k] = hi1 - lo1; pp2[k] = hi2 - lo2;
  }
  const A = med3Line(raw1), B = med3Line(raw2);
  r.min1 = Infinity; r.max1 = -Infinity; r.min2 = Infinity; r.max2 = -Infinity;
  for (let k = 0; k < N; k++) {
    if (A[k] < r.min1) r.min1 = A[k]; if (A[k] > r.max1) r.max1 = A[k];
    if (B[k] < r.min2) r.min2 = B[k]; if (B[k] > r.max2) r.max2 = B[k];
  }
  r.swing1 = r.max1 - r.min1; r.swing2 = r.max2 - r.min2;
  r.digital = Math.max(median(pp1), median(pp2)) > TPS_PULSES;
  if (r.digital) return r;
  const big = Math.max(r.swing1, r.swing2);
  r.moved = big >= TPS_MIN_MOVE;
  if (!r.moved) return r;
  if (Math.min(r.swing1, r.swing2) < TPS_DEAD * big) { r.dead = r.swing1 < r.swing2 ? 1 : 2; return r; }

  const swap = r.swing2 > r.swing1, x = swap ? raw2 : raw1, y = swap ? raw1 : raw2, use = new Uint8Array(N);
  let free = 0;
  for (let k = 0; k < N; k++) if (!atRail(x[k]) && !atRail(y[k])) { use[k] = 1; free++; }
  if (free < 16) use.fill(1);
  let fit = lineFit(x, y, use);
  const res = new Float64Array(N);
  for (let pass = 0; pass < 3; pass++) {
    for (let k = 0; k < N; k++) res[k] = y[k] - (fit.a * x[k] + fit.b);
    const lim = Math.max(0.05, 7.4 * median(res.map(Math.abs)));
    for (let k = 0; k < N; k++) if (!(atRail(x[k]) || atRail(y[k])) || free < 16) use[k] = Math.abs(res[k]) <= lim ? 1 : 0;
    const next = lineFit(x, y, use);
    if (next.c < 16) break;
    fit = next;
  }
  const off = new Float64Array(N), free2 = new Uint8Array(N);
  for (let k = 0; k < N; k++) {
    const yHat = fit.a * x[k] + fit.b, xHat = fit.a ? (y[k] - fit.b) / fit.a : x[k];
    const past = (v, hat) => (v >= TPS_RAIL_HI && hat >= TPS_RAIL_HI) || (v <= TPS_RAIL_LO && hat <= TPS_RAIL_LO);
    if (past(y[k], yHat) || past(x[k], xHat)) continue;
    off[k] = y[k] - yHat; free2[k] = 1;
  }
  const bend = bendCurve(x, off, free2);
  for (let k = 0; k < N; k++) if (free2[k]) off[k] -= bend(x[k]);
  const line = med3Line(off);
  let worst = 0, c = 0, sum = 0, diff = 0;
  for (let k = 0; k < N; k++) {
    if (Math.abs(line[k]) > worst) worst = Math.abs(line[k]);
    if (use[k]) { c++; sum += A[k] + B[k]; diff += B[k] - A[k]; }
  }
  r.dev = worst / Math.min(1, Math.max(Math.abs(fit.a), 0.1));
  r.slope = swap ? (fit.a ? 1 / fit.a : 0) : fit.a;
  r.sum = c ? sum / c : 0; r.diff = c ? diff / c : 0;
  const q = Math.abs(r.slope);
  r.kind = q < 0.8 || q > 1.25 ? 'ratio' : r.slope < 0 ? 'mirror' : 'offset';
  return r;
}, tpsBlank);
