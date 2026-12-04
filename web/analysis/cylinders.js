// cylinders.js - cylinder numbers for events of one channel, from a once-per-cycle mark on the other.  Pure functions, no DOM.
//
//   parseOrder('1-3-4-2', 4) -> [1,3,4,2] | null
//   refMarks(ref, n, fs, kind) -> {at: [sample index], error}: kind 'spark' = clamp on the wire of one cylinder, 'edge' = cam sensor
//   numberEvents(at, marks, {cyl, order, markCyl, phaseMin}) -> {slot: [0..cyl-1 or -1], labels, perMark, pair, phase, error}
//   numberCompression(res, marks, opts) -> relCompression's result with perCyl/labels in firing order
//   paradeRows(ign, marks, opts) -> {rows: [{label, n, peak, burnV, burnTime, rings, missed}], error}
//   paradeVerdict(rows) -> {level: 'ok'|'warn'|'bad', text, flag: [slot]}
//   paradeTraces(x, ev, slot, cyl, fs, opts) -> {traces: [Float32Array], ms}: mean spark of every slot, aligned at the breakdown
//   crankBalance(T, gt, marks, opts) -> {rows: [{label, dev, n}], rpm, cycles, skipped, noise, pair, error}: speed each cylinder adds, from the crank teeth
//   balanceVerdict(rows, noise) -> {level, text, flag}
//
// slot: place in the firing order, slot 0 = the cylinder the mark belongs to.  labels[slot] is what to print.
// perMark: events between two marks.  It equals cyl for a mark once per cycle (720 deg).  cyl/2 means the mark comes every
// revolution (wasted spark: the wire fires on exhaust too), the cycle phase is then unknown and a label names both cylinders of
// the pair, '1/4'.  Anything else means the mark is not a cycle mark, and no number is given: a wrong number sends the mechanic
// to the wrong cylinder, no number does not.
import { analyzeIgnition } from './ignition.js';

function median(a) { a = Array.from(a).sort((p, q) => p - q); const m = a.length >> 1; return a.length ? (a.length & 1 ? a[m] : (a[m - 1] + a[m]) / 2) : 0; }

/** '1-3-4-2' (any separators) -> [1,3,4,2]; null unless it holds every cylinder exactly once */
export function parseOrder(s, cyl) {
  const a = String(s).split(/[^0-9]+/).filter(Boolean).map(Number);
  if (a.length !== cyl || new Set(a).size !== cyl || a.some((v) => v < 1 || v > cyl)) return null;
  return a;
}

/** rising edges with a hysteresis of a quarter of the swing, ignoring returns inside 2% of the median mark period */
function edgeMarks(x, n) {
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < n; i++) { if (x[i] < mn) mn = x[i]; if (x[i] > mx) mx = x[i]; }
  const sw = mx - mn;
  if (!(sw > 0)) return [];
  const hi = mn + 0.625 * sw, lo = mn + 0.375 * sw, at = [];
  let up = x[0] > hi;
  for (let i = 1; i < n; i++) {
    if (up) { if (x[i] < lo) up = false; } else if (x[i] > hi) { up = true; at.push(i); }
  }
  return at;
}

export function refMarks(ref, n, fs, kind) {
  const out = { at: [], error: '' };
  if (!(n > 16) || !(fs > 0)) { out.error = 'мало данных на метке'; return out; }
  if (kind === 'edge') {
    let at = edgeMarks(ref, n);
    if (at.length >= 3) {
      const T = median(at.slice(1).map((v, i) => v - at[i]));
      at = at.filter((v, i) => i === 0 || v - at[i - 1] > 0.02 * T);
    }
    out.at = at;
  } else {
    const r = analyzeIgnition(ref, n, fs, { sparksPerRev: 0.5 });
    if (r.error) { out.error = r.error; return out; }
    out.at = r.events.map((e) => e.idx);
  }
  if (out.at.length < 2) out.error = 'меток нет: на канале метки нужен сигнал раз в цикл';
  return out;
}

export function numberEvents(at, marks, opts = {}) {
  const o = Object.assign({ cyl: 4, order: null, markCyl: 1, phaseMin: -0.5 }, opts);
  const cyl = o.cyl, order = o.order || Array.from({ length: cyl }, (_, i) => i + 1);
  const out = { slot: at.map(() => -1), labels: [], perMark: 0, pair: false, phase: 0, error: '' };
  if (marks.length < 2) { out.error = 'меньше двух меток в окне'; return out; }
  if (at.length < 2) { out.error = 'мало событий'; return out; }
  const start = order.indexOf(o.markCyl);
  if (start < 0) { out.error = 'цилиндра метки нет в порядке работы'; return out; }
  const T = median(marks.slice(1).map((v, i) => v - marks[i])), P = median(at.slice(1).map((v, i) => v - at[i]));
  if (!(T > 0) || !(P > 0)) { out.error = 'мало событий'; return out; }
  out.perMark = Math.round(T / P);
  if (out.perMark === cyl) out.pair = false;
  else if (cyl % 2 === 0 && out.perMark === cyl / 2) out.pair = true;
  else { out.error = 'на метку приходится ' + out.perMark + ' событий вместо ' + cyl + ': сигнал CH2 не раз в цикл'; return out; }
  const pm = out.perMark;
  /** position of sample t in units of the slot, counted from the newest mark at or before it; the speed between two marks is theirs */
  const place = (t) => {
    let k = 0;
    while (k + 1 < marks.length && marks[k + 1] <= t) k++;
    const span = k + 1 < marks.length ? marks[k + 1] - marks[k] : marks[k] - marks[k - 1];
    return (t - marks[k]) / span * pm;
  };
  // the mark sits at a constant phase to the events, whatever it is (a cam edge has no reason to fall on a spark): take it out
  // before rounding, or events near half a slot would flip between two numbers
  const pl = at.map(place);
  let cx = 0, sy = 0;
  for (const p of pl) { cx += Math.cos(2 * Math.PI * p); sy += Math.sin(2 * Math.PI * p); }
  let ph = Math.atan2(sy, cx) / (2 * Math.PI);
  while (ph < o.phaseMin) ph += 1;
  while (ph >= o.phaseMin + 1) ph -= 1;
  out.phase = ph;
  out.slot = pl.map((p) => (Math.round(p - ph) % pm + pm) % pm);
  for (let s = 0; s < pm; s++) {
    const a = order[(start + s) % cyl];
    out.labels.push(out.pair ? a + '/' + order[(start + s + cyl / 2) % cyl] : String(a));
  }
  return out;
}

/** relCompression's result by cylinder; a hump comes before its top dead centre, so with a spark for the mark it belongs to the
 *  spark after it.  A failed numbering leaves the relative result and says why in refErr */
export function numberCompression(res, marks, opts = {}) {
  if (res.error || !res.humps.length) return res;
  const nm = numberEvents(res.humps.map((h) => h.idx), marks, Object.assign({ phaseMin: opts.kind === 'edge' ? -0.5 : -0.8 }, opts));
  if (nm.error) return Object.assign({}, res, { refErr: nm.error });
  const m = nm.labels.length, sum = new Float64Array(m), cn = new Int32Array(m);
  res.humps.forEach((h, j) => { const s = nm.slot[j]; h.cyl = s; sum[s] += h.pct; cn[s]++; });
  const perCyl = Array.from(sum, (v, s) => (cn[s] ? v / cn[s] : 0));
  let lo = 0, hi = 0;
  for (let s = 1; s < m; s++) { if (perCyl[s] < perCyl[lo]) lo = s; if (perCyl[s] > perCyl[hi]) hi = s; }
  return Object.assign({}, res, { perCyl, labels: nm.labels, pair: nm.pair, weakCyl: perCyl[lo] < 0.8 * perCyl[hi] ? lo : -1 });
}

/** one row per slot of the firing order: medians over the complete sparks of analyzeIgnition's result, missed sparks counted */
export function paradeRows(ign, marks, opts = {}) {
  const ev = ign.events.filter((e) => !e.partial), nm = numberEvents(ev.map((e) => e.idx), marks, opts);
  const out = { rows: [], error: nm.error, labels: nm.labels, pair: nm.pair, slot: nm.slot, ev };
  if (nm.error) return out;
  const m = nm.labels.length, fs = opts.fs, missed = new Int32Array(m);
  if (ign.missedAt.length && fs > 0) {
    // the sparks around a gap keep their places, the missing one falls between them
    const gaps = ign.missedAt.map((t) => Math.round(t * fs)), all = ev.map((e) => e.idx).concat(gaps).sort((a, b) => a - b);
    const miss = numberEvents(all, marks, opts);
    if (!miss.error) for (const t of gaps) missed[miss.slot[all.indexOf(t)]]++;
  }
  for (let s = 0; s < m; s++) {
    const g = ev.filter((e, j) => nm.slot[j] === s);
    out.rows.push({ label: nm.labels[s], n: g.length, missed: missed[s],
      peak: median(g.map((e) => e.peak)), burnV: median(g.map((e) => e.burnV)), burnTime: median(g.map((e) => e.burnTime)), rings: median(g.map((e) => e.rings)) });
  }
  return out;
}

/** the row that stands out, against the median of the others; firing voltage and burn time move in opposite directions and
 *  name the cause together: a higher gap resistance costs burn time, a lower one gives it back */
export function paradeVerdict(rows) {
  const out = { level: 'ok', text: 'искры по цилиндрам ровные', flag: [] };
  const lost = rows.filter((r) => r.missed > 0 || r.n === 0), live = rows.filter((r) => r.n > 0);
  if (lost.length) {
    out.level = 'bad'; out.flag = rows.map((r, s) => (r.missed > 0 || r.n === 0 ? s : -1)).filter((s) => s >= 0);
    out.text = 'пропуск искры: цилиндр ' + lost.map((r) => r.label).join(', ') + ' — катушка, провод, свеча или управление';
    return out;
  }
  if (live.length < 2) return out;
  const pk = median(live.map((r) => r.peak)), bt = median(live.map((r) => r.burnTime));
  if (!(pk > 0) || !(bt > 0)) return out;
  let worst = -1, dev = 0;
  rows.forEach((r, s) => { const d = Math.abs(r.peak / pk - 1); if (d > dev) { dev = d; worst = s; } });
  if (dev < 0.2) return out;
  const r = rows[worst], up = r.peak > pk, pct = Math.round(100 * dev);
  out.level = dev >= 0.3 ? 'bad' : 'warn'; out.flag = [worst];
  const burn = r.burnTime / bt - 1;
  out.text = 'цилиндр ' + r.label + ': пробой ' + (up ? 'выше' : 'ниже') + ' остальных на ' + pct + '%' + (up
    ? (burn < -0.15 ? ', горение короче: большой зазор, обрыв в проводе или бедная смесь' : ', проверьте зазор и провод')
    : (burn > 0.15 ? ', горение длиннее: малый зазор, закоксованная свеча или низкая компрессия' : ', проверьте свечу и компрессию'));
  return out;
}

/** every cylinder's share of the crank speed.  A slot of the firing order starts at a mark and its multiples of 720/cyl degrees; the
 *  speed at a boundary is taken over a third of a slot around it.  What a cylinder adds is the speed at the end of its slot minus
 *  the speed at the start, in rpm, less the mean of its cycle: that mean is the engine speeding up or slowing down, and it also
 *  makes the scale relative, 0 = an average cylinder.  Absolute work is out of reach, the load is unknown.  A spark mark puts the
 *  power stroke of the marked cylinder in slot 0; a cam mark does so only if its edge lies near that top dead centre.
 *  Cycles a tooth or a mark went missing in are skipped.  T = tooth times in samples, gt = the teeth after a gap */
export function crankBalance(T, gt, marks, opts = {}) {
  const o = Object.assign({ cyl: 4, order: null, markCyl: 1, teeth: 60, missing: 2, fs: 0 }, opts);
  const out = { rows: [], labels: [], pair: false, rpm: 0, cycles: 0, skipped: 0, noise: 0, error: '' };
  const cyl = o.cyl, order = o.order || Array.from({ length: cyl }, (_, i) => i + 1), start = order.indexOf(o.markCyl);
  if (start < 0) { out.error = 'цилиндра метки нет в порядке работы'; return out; }
  if (gt.length < 2) { out.error = 'пропуск зуба не найден: баланс считается по диску с пропуском'; return out; }
  if (marks.length < 3) { out.error = 'меньше трёх меток в окне'; return out; }
  const isGap = new Uint8Array(T.length), ang = new Float64Array(T.length);          // ang: crank angle in tooth pitches
  for (const g of gt) isGap[g] = 1;
  for (let i = 1; i < T.length; i++) ang[i] = ang[i - 1] + (isGap[i] ? o.missing + 1 : 1);
  /** v given in the sorted array a -> linear interpolation in b */
  const lookup = (a, b, v) => {
    let lo = 0, hi = a.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (a[m] <= v) lo = m; else hi = m; }
    return b[lo] + (b[hi] - b[lo]) * (v - a[lo]) / (a[hi] - a[lo]);
  };
  const inT = marks.filter((m) => m >= T[0] && m <= T[T.length - 1]), th = inT.map((m) => lookup(T, ang, m));
  if (th.length < 3) { out.error = 'меньше трёх меток в окне'; return out; }
  const revs = Math.round(median(th.slice(1).map((v, i) => v - th[i])) / o.teeth);
  const pm = revs === 2 ? cyl : revs === 1 && cyl % 2 === 0 ? cyl / 2 : 0;
  if (!pm) { out.error = 'метка не раз в цикл и не раз в оборот'; return out; }
  out.pair = pm !== cyl;
  for (let s = 0; s < pm; s++) {
    const a = order[(start + s) % cyl];
    out.labels.push(out.pair ? a + '/' + order[(start + s + cyl / 2) % cyl] : String(a));
  }
  const bad = [];                                                                    // angles between two gaps that are not one turn apart
  for (let k = 0; k + 1 < gt.length; k++) if (ang[gt[k + 1]] - ang[gt[k]] !== o.teeth) bad.push([ang[gt[k]], ang[gt[k + 1]]]);
  const A = 2 * o.teeth / cyl, h = Math.max(1, A / 6), last = ang[T.length - 1];
  const speed = (a) => 60 * o.fs * (2 * h / o.teeth) / (lookup(ang, T, a + h) - lookup(ang, T, a - h));
  const by = Array.from({ length: pm }, () => []), rpm = [];
  for (let k = 0; k + 1 < th.length; k++) {
    const a = th[k], e = a + pm * A;
    if (Math.abs(th[k + 1] - e) > 0.03 * pm * A || a - h < 0 || e + h > last || bad.some((r) => a - h < r[1] && e + h > r[0])) { out.skipped++; continue; }
    const w = [];
    for (let s = 0; s <= pm; s++) w.push(speed(a + s * A));
    const m = (w[pm] - w[0]) / pm;
    for (let s = 0; s < pm; s++) by[s].push(w[s + 1] - w[s] - m);
    rpm.push(w[0]); out.cycles++;
  }
  if (out.cycles < 3) { out.error = 'мало целых циклов: ' + out.cycles; return out; }
  out.rpm = median(rpm);
  const med = by.map(median);
  out.rows = by.map((g, s) => ({ label: out.labels[s], dev: med[s], n: g.length }));
  // error of a median over the cycles, from the spread of the cycles
  out.noise = 1.25 * 1.4826 * median(by.map((g, s) => median(g.map((v) => Math.abs(v - med[s]))))) / Math.sqrt(out.cycles);
  return out;
}

/** the cylinder that lags the others; it must stand out from the scatter of the cycles and from the spread of the others.
 *  The 3 rpm floor and the multipliers are a first guess: no real engine has been through this yet */
export function balanceVerdict(rows, noise) {
  const out = { level: 'ok', text: 'цилиндры вносят поровну', flag: [] };
  if (rows.length < 2) return out;
  let w = 0;
  rows.forEach((r, s) => { if (r.dev < rows[w].dev) w = s; });
  const rest = rows.filter((r, s) => s !== w).map((r) => r.dev), lag = median(rest) - rows[w].dev;
  const spread = Math.max.apply(null, rest) - Math.min.apply(null, rest), bar = Math.max(3, 3 * noise, 1.5 * spread);
  if (lag < bar) return out;
  out.level = lag >= 2 * bar ? 'bad' : 'warn'; out.flag = [w];
  out.text = 'цилиндр ' + rows[w].label + ' отстаёт на ' + Math.round(lag) + ' об/мин: проверьте зажигание, форсунку и компрессию';
  return out;
}

/** mean waveform of every slot from breakdown - pre on, w points over ms milliseconds; baseline taken out, polarity folded up */
export function paradeTraces(x, ev, slot, m, fs, opts = {}) {
  const o = Object.assign({ w: 240, ms: 6, pre: 0.08, base: 0, pol: 1 }, opts);
  const traces = [], L = Math.round(o.ms * 1e-3 * fs), pre = Math.round(o.pre * L);
  for (let s = 0; s < m; s++) {
    const t = new Float32Array(o.w);
    let c = 0;
    ev.forEach((e, j) => {
      if (slot[j] !== s || e.idx - pre < 0 || e.idx - pre + L > x.length) return;
      c++;
      for (let i = 0; i < o.w; i++) {
        const a = e.idx - pre + Math.floor(i * L / o.w), b = Math.max(a + 1, e.idx - pre + Math.floor((i + 1) * L / o.w));
        let v = 0;                                            // the extreme of the bin: a mean would flatten the 20 us breakdown spike
        for (let q = a; q < b; q++) { const d = o.pol * (x[q] - o.base); if (Math.abs(d) > Math.abs(v)) v = d; }
        t[i] += v;
      }
    });
    if (c) for (let i = 0; i < o.w; i++) t[i] /= c;
    traces.push(t);
  }
  return { traces, ms: o.ms, pre: o.pre };
}
