import { createRequire } from 'node:module';
import { parseOrder, refMarks, numberEvents, numberCompression, paradeRows, paradeTraces, paradeVerdict, crankBalance, balanceVerdict } from './cylinders.js';
import { analyzeIgnition } from './ignition.js';
import { relCompression, analyzePressure } from './auto.js';
import { run } from './autoworker.js';
import { check, near, done, reseed, gauss } from './testutil.js';
const { ORDERS, judge } = createRequire(import.meta.url)('../autopanel.js');
reseed(7);

// ---------- firing orders
for (const c of Object.keys(ORDERS)) for (const s of ORDERS[c]) check('order ' + s + ' is valid for ' + c, parseOrder(s, +c) !== null);
check('order: spaces and commas', String(parseOrder('1, 3 4-2', 4)) === '1,3,4,2');
check('order: repeated cylinder refused', parseOrder('1-3-3-2', 4) === null);
check('order: wrong count refused', parseOrder('1-3-4', 4) === null);
check('order: number out of range refused', parseOrder('1-3-5-2', 4) === null);

// ---------- numbering: 4 sparks per cycle, first spark after each mark is cylinder 1
const ev4 = [], mk4 = [];
for (let c = 0; c < 6; c++) { mk4.push(1000 + c * 4000); for (let k = 0; k < 4; k++) ev4.push(1000 + c * 4000 + k * 1000); }
let r = numberEvents(ev4, mk4, { cyl: 4, order: [1, 3, 4, 2] });
check('4 per mark', r.perMark === 4 && !r.pair && !r.error, r.error);
check('slots run through the firing order', r.slot.slice(0, 8).join('') === '01230123', r.slot.join(''));
check('labels in firing order', r.labels.join() === '1,3,4,2');
r = numberEvents(ev4, mk4, { cyl: 4, order: [1, 3, 4, 2], markCyl: 4 });
check('mark on cylinder 4: labels start from it', r.labels.join() === '4,2,1,3', r.labels.join());

// the mark falls right between two sparks (cam edge): numbers must not flip with 1-sample jitter
const j = ev4.map((v, i) => v + 500 + (i % 3) - 1);
r = numberEvents(j, mk4, { cyl: 4, order: [1, 3, 4, 2] });
check('half-slot phase: stable slots', r.slot.slice(0, 12).join('') === r.slot.slice(0, 4).join('').repeat(3), r.slot.join(''));

// speed changes through the buffer (starter): the slot comes from the neighbouring marks, not from one period
const ev = [], mk = []; let t = 0, per = 1000;
for (let c = 0; c < 8; c++) { mk.push(Math.round(t)); for (let k = 0; k < 4; k++) { ev.push(Math.round(t)); t += per; } per *= 0.85; }
r = numberEvents(ev, mk, { cyl: 4, order: [1, 2, 4, 3] });
check('speed ramp: numbers hold', r.slot.join('') === '0123'.repeat(8), r.slot.join(''));

// events before the first mark still count from it
r = numberEvents(ev4.slice(2).concat([]), mk4.slice(1), { cyl: 4 });
check('events before the first mark are numbered', r.slot[0] === 2, r.slot.join(''));

// wasted spark: mark every revolution
const evw = [], mkw = [];
for (let c = 0; c < 8; c++) { mkw.push(c * 2000); evw.push(c * 2000, c * 2000 + 1000); }
r = numberEvents(evw, mkw, { cyl: 4, order: [1, 3, 4, 2] });
check('mark per revolution: pair labels', r.pair && r.labels.join() === '1/4,3/2', r.labels.join());

// refused rather than guessed
r = numberEvents(ev4, ev4.filter((v, i) => i % 3 === 0), { cyl: 4 });
check('3 events per mark on 4 cylinders: refused, no number', r.error !== '' && r.slot.every((s) => s < 0), r.error);
r = numberEvents(ev4, ev4, { cyl: 4 });
check('mark on every event: refused', r.error !== '', r.error);
check('single mark: refused', numberEvents(ev4, [1000], { cyl: 4 }).error !== '');
r = numberEvents(ev4.filter((v, i) => i % 4 !== 2), mk4, { cyl: 4 });
check('one cylinder silent keeps the others in place', r.slot.slice(0, 6).join('') === '013013', r.perMark + ' ' + r.slot.join(''));

// ---------- marks from real shapes
const fs = 625e3;
function spark(x, i0, vp, tb) {
  const vb = 0.5, n = x.length;
  for (let i = i0; i < n; i++) {
    const t = (i - i0) / fs; let v;
    if (t < tb) v = vb * (1 - 0.2 * t / tb) + (vp - vb) * Math.exp(-t / 6e-6);
    else { const u = t - tb; v = -0.9 * Math.exp(-u / 0.5e-3) * Math.sin(2 * Math.PI * 3000 * u); if (u > 3e-3) break; }
    x[i] += v;
  }
}
/** secondary on CH1, clamp of cylinder `order[0]` on CH2 */
function engine(o) {
  const n = Math.round(o.dur * fs), x = new Float32Array(n), y = new Float32Array(n), per = o.per, cyl = o.vp.length;
  for (let i = 0; i < n; i++) { x[i] = 0.02 * gauss(); y[i] = 0.01 * gauss(); }
  let c = 0;
  for (let t = 0.012 + (o.lead || 0); t + per * cyl < o.dur; t += per * cyl, c++) {
    for (let k = 0; k < cyl; k++) {
      if (o.dead === k) continue;
      spark(x, Math.round((t + k * per) * fs), o.vp[k], o.tb ? o.tb[k] : 1.5e-3);
    }
    if (o.camAt !== undefined) { const a = Math.round((t + o.camAt) * fs); for (let i = a; i < Math.min(n, a + Math.round(per * fs)); i++) y[i] += 5; } else spark(y, Math.round(t * fs), 3, 1.5e-3);
  }
  return { x, y, n };
}
const opt = { cyl: 4, order: [1, 3, 4, 2], fs };
let e = engine({ dur: 1, per: 0.0375, vp: [4, 4.2, 2.6, 4.1], tb: [1.5e-3, 1.5e-3, 0.8e-3, 1.5e-3] });
let m = refMarks(e.y, e.n, fs, 'spark');
check('spark marks found, one per cycle', !m.error && near(m.at.length, 6, 1), m.at.length + ' ' + m.error);
let ign = analyzeIgnition(e.x, e.n, fs), p = paradeRows(ign, m.at, opt);
check('parade: 4 rows in firing order', !p.error && p.rows.map((q) => q.label).join() === '1,3,4,2', p.error + p.rows.map((q) => q.label).join());
check('parade: low firing voltage is on the third cylinder of the order (cylinder 4)', near(p.rows[2].peak, 2.6, 0.3) && near(p.rows[0].peak, 4, 0.4), p.rows.map((q) => q.peak.toFixed(2)).join());
check('parade: short burn on cylinder 4', near(p.rows[2].burnTime, 0.8e-3, 0.15e-3) && near(p.rows[1].burnTime, 1.5e-3, 0.15e-3), p.rows.map((q) => (q.burnTime * 1e3).toFixed(2)).join());
check('parade: every cylinder has sparks', p.rows.every((q) => q.n >= 4), p.rows.map((q) => q.n).join());

// a cam edge in the middle of the slot, cylinder 1 still found through markCyl
e = engine({ dur: 1, per: 0.0375, vp: [4, 4.2, 2.6, 4.1], camAt: 0.0187 });
m = refMarks(e.y, e.n, fs, 'edge');
check('cam marks', !m.error && near(m.at.length, 6, 1), m.at.length + ' ' + m.error);
ign = analyzeIgnition(e.x, e.n, fs); p = paradeRows(ign, m.at, opt);
const lowAt = p.rows.reduce((a, q, i) => (q.peak < p.rows[a].peak ? i : a), 0);
check('cam mark: weak cylinder keeps one number over the buffer', !p.error && near(p.rows[lowAt].peak, 2.6, 0.3), p.error + ' ' + p.rows.map((q) => q.peak.toFixed(2)).join());

// a dead cylinder: its sparks are missed, and the count lands on its row
e = engine({ dur: 1, per: 0.0375, vp: [4, 4.2, 4, 4.1], dead: 3 });
m = refMarks(e.y, e.n, fs, 'spark');
ign = analyzeIgnition(e.x, e.n, fs); p = paradeRows(ign, m.at, opt);
check('dead cylinder 2: its row has no sparks and all the misses', !p.error && p.rows[3].label === '2' && p.rows[3].n === 0 && p.rows[3].missed >= 3 && p.rows[0].missed === 0, p.error + ' ' + p.rows.map((q) => q.n + '/' + q.missed).join(' '));

// verdicts name the cylinder and the direction
const row = (label, peak, burnTime, o) => Object.assign({ label, peak, burnTime, burnV: 0.5, rings: 3, n: 8, missed: 0 }, o);
let v = paradeVerdict([row('1', 4, 1.5e-3), row('3', 4.1, 1.5e-3), row('4', 3.9, 1.5e-3), row('2', 4, 1.5e-3)]);
check('verdict: even sparks', v.level === 'ok' && !v.flag.length, v.text);
v = paradeVerdict([row('1', 4, 1.5e-3), row('3', 6.5, 0.9e-3), row('4', 3.9, 1.5e-3), row('2', 4, 1.5e-3)]);
check('verdict: high and short = gap', v.level === 'bad' && v.flag[0] === 1 && /цилиндр 3/.test(v.text) && /выше/.test(v.text) && /зазор/.test(v.text), v.text);
v = paradeVerdict([row('1', 4, 1.5e-3), row('3', 4, 1.5e-3), row('4', 2.4, 2e-3), row('2', 4, 1.5e-3)]);
check('verdict: low and long', v.level === 'bad' && v.flag[0] === 2 && /цилиндр 4/.test(v.text) && /компрессия/.test(v.text), v.text);
v = paradeVerdict([row('1', 4, 1.5e-3), row('3', 4, 1.5e-3), row('4', 3.1, 1.5e-3), row('2', 4, 1.5e-3)]);
check('verdict: 22% is a warning', v.level === 'warn', v.text);
v = paradeVerdict([row('1', 4, 1.5e-3), row('3', 4, 1.5e-3), row('4', 4, 1.5e-3), row('2', 0, 0, { n: 0, missed: 5 })]);
check('verdict: no spark outranks everything, medians skip the silent row', v.level === 'bad' && v.flag[0] === 3 && /пропуск/.test(v.text) && /цилиндр 2/.test(v.text), v.text);

// mean traces: the parade shows the weak cylinder low
e = engine({ dur: 1, per: 0.0375, vp: [4, 4.2, 2.6, 4.1] });
m = refMarks(e.y, e.n, fs, 'spark');
ign = analyzeIgnition(e.x, e.n, fs); p = paradeRows(ign, m.at, opt);
const tr = paradeTraces(e.x, p.ev, p.slot, 4, fs, { base: ign.base, pol: ign.pol });
const top = tr.traces.map((a) => Math.max(...a));
check('traces: 4 of them, spike of the weak one lower', tr.traces.length === 4 && top[2] < 0.8 * top[0], top.map((v) => v.toFixed(2)).join());
check('traces: burn plateau survives', near(tr.traces[0][Math.round(240 * (0.08 + 0.7 / 6))], 0.45, 0.15), tr.traces[0][Math.round(240 * (0.08 + 0.7 / 6))].toFixed(2));

// ---------- compression with a mark
function comp(cyl, drop, rpm) {
  const f = 20e3, dur = 3, n = dur * f, x = new Float32Array(n), S = 120 / rpm / cyl, marks = [];
  // humps every S seconds, slot 0 peaks at t0; cylinder `drop` (slot) is weak, spark comes 0.17 of a slot after the hump
  for (let i = 0; i < n; i++) {
    const t = i / f + 0.31 * S, k = Math.floor(t / S), ph = t / S - k, c = k % cyl;
    x[i] = (c === drop ? 0.55 : 1) * Math.exp(-Math.pow((ph - 0.5) / 0.18, 2)) + 0.01 * gauss();
  }
  // peak of slot k at i/f = (k + 0.5 - 0.31) * S; the mark is on the spark of slot 0
  for (let c = 0; ; c++) { const t = (c * cyl + 0.19 + 0.17) * S; if (t * f >= n) break; marks.push(Math.round(t * f)); }
  return { x, n, f, marks };
}
const c = comp(4, 2, 240), rc = relCompression(c.x, c.n, c.f, { cyl: 4 });
check('compression alone finds the humps', !rc.error && rc.humps.length > 8, rc.error);
let q = numberCompression(rc, c.marks, { cyl: 4, order: [1, 3, 4, 2] });
check('compression: labels are cylinders', q.labels && q.labels.join() === '1,3,4,2', String(q.labels) + q.refErr);
check('compression: weak hump is cylinder 4 (third in the order)', q.weakCyl === 2 && q.perCyl[2] < 70, q.perCyl && q.perCyl.map((v) => v.toFixed(0)).join());
// the panel hands the analyzers box means of a 3 s window: the clamp's spike is one bin wide there and must still make a mark
{
  const f = 21.8e3, n = 3 * f, y = new Float32Array(n);
  for (let i = 0; i < n; i++) y[i] = 0.01 * gauss();
  const want = [];
  for (let t = 0.05; t < 2.95; t += 0.5) { const i = Math.round(t * f); want.push(i); y[i] += 1.4; for (let k = 1; k < 30; k++) y[i + k] += 0.45; }
  const mk = refMarks(y, n, f, 'spark');
  check('clamp spark at 22 kS/s still marks', !mk.error && mk.at.length === want.length, mk.at.length + ' ' + mk.error);
}
const c6 = comp(6, 1, 200), q6 = numberCompression(relCompression(c6.x, c6.n, c6.f, { cyl: 6 }), c6.marks, { cyl: 6, order: [1, 5, 3, 6, 2, 4] });
check('compression: 6 cylinders', q6.labels && q6.labels[q6.weakCyl] === '5', String(q6.labels) + ' weak ' + q6.weakCyl + ' ' + (q6.perCyl || []).map((v) => v.toFixed(0)).join());
q = numberCompression(rc, c.marks.filter((v, i) => i % 2 === 0).concat([]).length > 1 ? [c.marks[0], c.marks[0] + 3] : [], { cyl: 4 });
check('compression: bad mark leaves the relative result with a reason', !q.labels && !!q.refErr && q.perCyl.length === 4, q.refErr);

// ---------- crank balance: a small engine integrated in crank angle, teeth read off it ----------
// d(w^2/2)/dth = K(gas torque - load); the load grows with speed, so the engine holds a speed like a real idle, and a weak cylinder just lowers it
function crankEngine(o) {
  const c = Object.assign({ cyl: 4, rpm: 800, secs: 3, fs: 25000, weak: {}, order: [1, 3, 4, 2], ramp: 0, jitter: 0, adv: 15, markPer: 1 }, o);
  const slot = 720 / c.cyl, dth = 0.25, K = 1e4, L0 = c.cyl / (2 * Math.PI), T = [], gt = [], marks = [];
  const torque = (th) => {
    let q = 0;
    for (let s = 0; s < c.cyl; s++) {
      const ph = ((th - s * slot) % 720 + 720) % 720;
      if (ph < 180) q += 1.6 * (c.weak[c.order[s]] ?? 1) * Math.sin(ph * Math.PI / 180);
      else if (ph > 540) q -= 0.6 * Math.sin((720 - ph) * Math.PI / 180);
    }
    return q;
  };
  let w = c.rpm * 6, t = 0, th = -c.adv - 60;  // deg/s, s, deg
  const every = 720 / c.markPer;
  while (t < c.secs) {
    const w0 = c.rpm * 6 * (1 + c.ramp * t), prev = th, dt = dth / w;
    th += dth;
    const k = Math.floor(th / 6);
    if (k !== Math.floor(prev / 6)) {
      const p = ((k % 60) + 60) % 60, at = t + (k * 6 - prev) / w;
      if (p < 58) { T.push(at * c.fs + (c.jitter ? c.jitter * gauss() : 0)); if (p === 0) gt.push(T.length - 1); }
    }
    const m = Math.floor((th + c.adv) / every);
    if (m !== Math.floor((prev + c.adv) / every)) marks.push((t + (m * every - c.adv - prev) / w) * c.fs);
    t += dt;
    const w2 = w * w + 2 * K * (torque(th) - L0 * (w / w0) ** 2) * dth;
    if (w2 < 250000) throw new Error('модель заглохла');
    w = Math.sqrt(w2);
  }
  return { T, gt, marks, fs: c.fs };
}
{
  const O = { order: [1, 3, 4, 2], cyl: 4, markCyl: 1 };
  const e = crankEngine({}), r = crankBalance(e.T, e.gt, e.marks, Object.assign({ fs: e.fs }, O)), v = balanceVerdict(r.rows, r.noise);
  check('баланс ровного мотора: без ошибки', r.error === '' && r.rows.length === 4, r.error);
  check('баланс ровного мотора: метки по порядку работы', r.labels.join() === '1,3,4,2');
  check('баланс ровного мотора: 800 ±150 об/мин', Math.abs(r.rpm - 800) < 150, r.rpm);
  check('баланс ровного мотора: вердикт ок', v.level === 'ok', JSON.stringify(r.rows));

  for (const dead of [1, 3, 4, 2]) {
    const d = crankEngine({ weak: { [dead]: 0.375 } }), b = crankBalance(d.T, d.gt, d.marks, Object.assign({ fs: d.fs }, O)), u = balanceVerdict(b.rows, b.noise);
    check('мёртвый цилиндр ' + dead + ' назван', u.level === 'bad' && u.flag.length === 1 && b.rows[u.flag[0]].label === String(dead), u.text + JSON.stringify(b.rows));
  }
  const dr = crankEngine({ weak: { 3: 0.375 } });
  const rot = crankBalance(dr.T, dr.gt, dr.marks, { fs: dr.fs, order: [1, 3, 4, 2], cyl: 4, markCyl: 4 });
  check('метка на цилиндре 4: номера сдвинуты', rot.labels.join() === '4,2,1,3');

  const acc = crankEngine({ weak: { 4: 0.375 }, ramp: 0.05 }), ba = crankBalance(acc.T, acc.gt, acc.marks, Object.assign({ fs: acc.fs }, O)), ua = balanceVerdict(ba.rows, ba.noise);
  check('разгон: цилиндр 4 всё равно назван', ua.flag.length === 1 && ba.rows[ua.flag[0]].label === '4', ua.text);
  check('разгон не даёт ложного: ровный мотор', balanceVerdict(...(() => { const g = crankEngine({ ramp: 0.05 }), b = crankBalance(g.T, g.gt, g.marks, Object.assign({ fs: g.fs }, O)); return [b.rows, b.noise]; })()).level === 'ok');

  const six = crankEngine({ cyl: 6, order: [1, 5, 3, 6, 2, 4], weak: { 6: 0.375 } }), bs = crankBalance(six.T, six.gt, six.marks, { fs: six.fs, cyl: 6, order: [1, 5, 3, 6, 2, 4], markCyl: 1 }), us = balanceVerdict(bs.rows, bs.noise);
  check('6 цилиндров: назван шестой', us.flag.length === 1 && bs.rows[us.flag[0]].label === '6', us.text);

  const pr = crankEngine({ markPer: 2, weak: { 3: 0.375 } }), bp = crankBalance(pr.T, pr.gt, pr.marks, Object.assign({ fs: pr.fs }, O)), up = balanceVerdict(bp.rows, bp.noise);
  check('метка раз в оборот: пары', bp.pair && bp.labels.join() === '1/4,3/2', bp.labels.join());
  check('метка раз в оборот: названа пара с третьим', bp.rows[up.flag[0]].label === '3/2', up.text);

  const noisy = crankBalance(dr.T, dr.gt, dr.marks.filter((m, i) => i !== 5), Object.assign({ fs: dr.fs }, O));
  check('пропавшая метка: цикл отброшен', noisy.skipped >= 1 && noisy.error === '', noisy.skipped);
  const wrong = crankBalance(dr.T, dr.gt, dr.T.filter((t, i) => i % 7 === 0), Object.assign({ fs: dr.fs }, O));
  check('метка не раз в цикл: отказ', /не раз в цикл/.test(wrong.error), wrong.error);
  const lost = dr.T.filter((t, i) => i !== 700), gtFix = dr.gt.map((g) => (g > 700 ? g - 1 : g));
  const skip = crankBalance(lost, gtFix, dr.marks, Object.assign({ fs: dr.fs }, O));
  check('потерянный зуб: цикл с ним отброшен, ответ верный', skip.skipped >= 1 && skip.rows[balanceVerdict(skip.rows, skip.noise).flag[0]].label === '3', JSON.stringify(skip.rows));
}

{
  reseed(77);
  let falseAlarm = 0, named = 0;
  for (let i = 0; i < 20; i++) {
    const a = crankEngine({ jitter: 0.2 }), ra = crankBalance(a.T, a.gt, a.marks, { fs: a.fs, order: [1, 3, 4, 2], cyl: 4, markCyl: 1 });
    if (balanceVerdict(ra.rows, ra.noise).level !== 'ok') falseAlarm++;
    const b = crankEngine({ jitter: 0.2, weak: { 2: 0.375 } }), rb = crankBalance(b.T, b.gt, b.marks, { fs: b.fs, order: [1, 3, 4, 2], cyl: 4, markCyl: 1 }), vb = balanceVerdict(rb.rows, rb.noise);
    if (vb.flag.length && rb.rows[vb.flag[0]].label === '2') named++;
  }
  check('шум зубьев 0,2 отсчёта: ложных нет из 20', falseAlarm === 0, falseAlarm);
  check('шум зубьев 0,2 отсчёта: цилиндр 2 назван 20 из 20', named === 20, named);
}

{
  // the whole road: a square 60-2 and a cam edge sampled like the 3 s window of the panel, through the worker
  reseed(5);
  const fs = 21845, e = crankEngine({ fs, weak: { 4: 0.375 }, jitter: 0 }), n = 65000;
  const tooth = new Float32Array(n), cam = new Float32Array(n);
  let w = 0, m = 0, hi = false;
  for (let i = 0; i < n; i++) {
    while (w < e.T.length && e.T[w] <= i) w++;
    const d = w ? i - e.T[w - 1] : 0;                       // rising at a tooth, half a pitch high
    tooth[i] = (d < 15 ? 5 : 0) + 0.03 * gauss();
    while (m < e.marks.length && e.marks[m] <= i) m++;
    hi = m > 0 && i - e.marks[m - 1] < 1500;
    cam[i] = (hi ? 5 : 0) + 0.03 * gauss();
  }
  const q = { an: 'balance', x: tooth, x2: cam, n, fs, opt: {}, P: { teeth: 60, missing: 2, cyl: 4, ref: 'edge', order: '1-3-4-2', markCyl: 1 } };
  const r = run(q);
  check('воркер: баланс без ошибки', r.error === '' && r.cycles >= 15, r.error + ' циклов ' + r.cycles);
  check('воркер: назван цилиндр 4', r.verdict.flag.length === 1 && r.rows[r.verdict.flag[0]].label === '4', r.verdict.text + JSON.stringify(r.rows));
  const none = run(Object.assign({}, q, { x2: new Float32Array(n) }));
  check('воркер: нет метки = причина, не цифры', !!none.error && !none.rows, none.error);
}

{
  const b = { rows: [{ label: '1', dev: 11, n: 17 }, { label: '3', dev: -32, n: 17 }], labels: ['1', '3'], pair: false, rpm: 790, cycles: 17, skipped: 1, noise: 0.5, error: '', verdict: { level: 'bad', text: 'цилиндр 3 отстаёт', flag: [1] } };
  const j = judge('balance', b, {});
  check('судья баланса: строки и уровень', j.level === 'bad' && j.rows[1].value === '-32.0' && j.rows[0].value === '+11.0' && /отброшено 1/.test(j.rows[3].value), JSON.stringify(j));
  check('судья баланса: причина вместо цифр', judge('balance', { error: 'мало целых циклов: 1' }, {}).text === 'мало целых циклов: 1');

  // compression humps once per cycle, sensor 25 bar/V, -12.5 bar at 0 V
  const fs = 20000, n = 40000, x = new Float32Array(n), T = 0.2 * fs;
  for (let i = 0; i < n; i++) { const ph = (i % T) / T, h = ph < 0.2 ? Math.sin(Math.PI * ph / 0.2) : 0; x[i] = 0.5 + 0.48 * h; }
  const r = analyzePressure(x, n, fs, { perV: 25, zero: -12.5 }), jp = judge('pressure', r, { perV: 25 });
  check('давление: шкала', near(r.pmax, 12, 0.05) && near(r.pmin, 0, 0.05), [r.pmax, r.pmin]);
  check('давление: горбы и обороты по циклам', r.peaks === 10 && near(r.rpm, 600, 5), [r.peaks, r.rpm]);
  check('давление: ровные горбы без тревоги', jp.level === 'none' && /12\.0/.test(jp.text), jp.text);
  check('давление: без шкалы просит шкалу', judge('pressure', r, {}).text.includes('шкалу'));
  const y = x.slice();
  for (let i = 0; i < n; i++) if (Math.floor(i / T) % 2) y[i] = 0.5 + (y[i] - 0.5) * 0.6;
  check('давление: разные горбы = предупреждение', judge('pressure', analyzePressure(y, n, fs, { perV: 25, zero: -12.5 }), { perV: 25 }).level === 'warn');
  const flat = analyzePressure(new Float32Array(n).fill(1), n, fs, { perV: 25, zero: -12.5 });
  check('давление: ровная линия без горбов', flat.peaks === 0 && near(flat.pmax, 12.5, 1e-3) && flat.rpm === 0);
}

done();
