// node web/autopanel.fit.test.mjs — весь каталог «Авто» в замкнутом контуре: модель прибора (окно ±4 дел, упор АЦП, щуп) +
// настоящие AutoPanel и анализаторы: выбор проверки выставляет прибор, подгонка доводит сигнал до экрана, вердикт есть
import { createRequire } from 'node:module';
import { run } from './analysis/autoworker.js';
import { check, done } from './analysis/testutil.js';
const require = createRequire(import.meta.url);

let T = 0;
Object.defineProperty(globalThis, 'performance', { value: { now: () => T }, configurable: true });
const els = {};
globalThis.document = { getElementById: (id) => els[id] || (els[id] = { hidden: false, value: '', textContent: '', className: '', innerHTML: '', offsetParent: {}, classList: { remove() {}, add() {} },
  ls: {}, addEventListener(e, f) { this.ls[e] = f; }, dispatchEvent() {}, scrollIntoView() {}, checked: false }), querySelector: () => null };
globalThis.localStorage = { getItem: () => null, setItem() {} };
globalThis.window = globalThis;
globalThis.Worker = class { postMessage(q) { let m; try { m = { res: run(q) }; } catch (e) { m = { error: String(e) }; } this.onmessage({ data: m }); } };
const A = require('./autopanel.js');

// что должен намерить анализатор на этом сигнале: подпись -> [значение, допуск]
const WANT = {
  'crank-ind': { 'Обороты': [800, 5], 'Зубьев/оборот': [58, 0] }, 'crank-hall': { 'Обороты': [800, 5], 'Зубьев/оборот': [58, 0] },
  'crank-cam': { 'Угол ДПРВ': [0, 1] }, 'cam-hall': { 'Частота': [6.67, 0.1], 'Скважность': [50, 1] }, maf: { 'Среднее': [1.2, 0.01] },
  lambda: { 'Переключений': [1.5, 0.1] }, knock: { 'Частота': [7000, 50] }, 'inj-v': { 'Импульс': [3, 0.1], 'Обороты': [800, 10], 'АКБ': [14, 0.2] },
  'inj-i': { 'Частота': [6.67, 0.1] }, 'coil-pri': { 'Частота': [26.7, 0.2], 'Макс.': [320, 1] }, pwm: { 'Частота': [100, 1] },
  'bat-crank': { 'Минимум': [10.2, 0.05] }, alt: { 'Напряжение': [14.2, 0.05], 'Частота': [1200, 20] }, lin: { 'Макс.': [12, 0.05] },
};
const FS = 1.25e6, sq = (t, f, d) => ((t * f) % 1 < d ? 1 : 0);
function tooth(t, f) { const c = (t * f) % 60; return c >= 58 ? 0 : c % 1 < 0.5 ? 5 : 0; }
const SIG = {
  'crank-ind': (t) => 1.5 * Math.sin(2 * Math.PI * 800 * t) * ((t * 800) % 60 >= 58 ? 0 : 1),
  'crank-hall': (t) => tooth(t, 800),
  'crank-cam': (t, k) => (k ? (t * (800 / 120) % 1 < 0.1 ? 12 : 0) : tooth(t, 800)),
  'cam-hall': (t) => (t * (800 / 120) % 1 < 0.5 ? 5 : 0),
  maf: (t) => 1.2,
  tps: (t) => 0.6 + 4 * (t % 4 < 2 ? (t % 4) / 2 : 2 - (t % 4) / 2),
  lambda: (t) => (Math.sin(2 * Math.PI * 1.5 * t) > 0 ? 0.85 : 0.12),
  knock: (t) => 0.8 * Math.sin(2 * Math.PI * 7000 * t) * (t % 0.5 < 0.01 ? 1 : 0.02),
  'inj-v': (t) => { const q = t % 0.15; return q < 0.003 ? 0.3 : q < 0.0031 ? 70 : 14; },
  'inj-i': (t) => { const q = t % 0.15; return q < 0.001 ? 0.4 : q < 0.003 ? 0.15 : 0; },
  'coil-pri': (t) => { const q = t % 0.0375; return q < 0.0001 ? 320 : 13; },
  'coil-sec': (t) => 3 * Math.sin(2 * Math.PI * 500 * t) * (t % 0.03 < 0.002 ? 1 : 0),
  pwm: (t) => (t * 100 % 1 < 0.4 ? 0.5 : 13.5),
  'bat-crank': (t) => (t % 6 < 3 ? 12.6 : 10.2),
  'comp-rel': (t) => 0.25 * Math.sin(2 * Math.PI * 14 * t),
  alt: (t) => 14.2 + 0.1 * Math.sin(2 * Math.PI * 1200 * t),
  lin: (t) => (t * 19200 % 1 < 0.5 ? 12 : 0.5),
};

function scope() {
  const s = { tdiv: 1, acq: 'normal', level: 12.1, run: true, ch: [{ on: true, vdiv: 5, probe: 10 }, { on: true, vdiv: 20, probe: 10 }], sets: 0 };
  s.set = (p, v) => {
    s.sets++;
    if (p === 'tdiv') s.tdiv = v; else if (p === 'trig.level') s.level = v;
    else if (p === 'acq') s.acq = v;
    else { const m = /^ch\.(\d)\.(\w+)$/.exec(p); if (m && m[2] === 'vdiv') s.ch[+m[1]].vdiv = v; if (m && m[2] === 'probe') s.ch[+m[1]].probe = v; if (m && m[2] === 'on') s.ch[+m[1]].on = v; }
  };
  return s;
}
function harness(sc, sig) {
  const cod = (k, t) => { const w = 4 * sc.ch[k].vdiv; return Math.max(-w, Math.min(w, sig(t, k))); };
  const pts = (k, a, b, n) => { const x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = cod(k, (a + (b - a) * (i + 0.5) / n) / FS); return x; };
  const store = { head: 0, get tail() { return 0; },
    windowRaw: () => null,
    calAt: () => ({ vbase: [0, 0] }),
    windowDecim(k, a, b, out) { const n = Math.min(out.length, 65536); out.set(pts(k, a, b, n)); return { n, step: (b - a) / n, a }; },
    rangeVolts(k, a, b) { const x = pts(k, a, b, 20000); let mn = 1e9, mx = -1e9; for (const v of x) { if (v < mn) mn = v; if (v > mx) mx = v; } return { mn, mx }; },
    clip(k, a, b) { const x = pts(k, a, b, 2000), w = 4 * sc.ch[k].vdiv * 0.99; let c = 0; for (const v of x) if (Math.abs(v) >= w) c++; return c > 40 ? 1 : 0; } };
  const host = {
    stream: () => (sc.acq === 'normal' ? null : (store.head = Math.floor(T / 1000 * FS), { store, fs: FS, end: store.head })),
    view: () => ({ tdiv: sc.tdiv, level: sc.level, run: sc.run, rec: false, ch: sc.ch.map((c) => ({ ...c })) }),
    set: sc.set, softTrig(q) { sc.soft = q; }, canPreset() { sc.set('tdiv', 1e-4); },
    apply(s) { sc.acq = s.acq; s.ch.forEach((c, k) => { sc.ch[k].on = !!c; if (c) { sc.ch[k].vdiv = c.vdiv; sc.ch[k].probe = c.probe; } }); sc.tdiv = s.tdiv; sc.level = s.trig.level; },
  };
  const getData = () => { if (sc.acq !== 'normal') return null; const n = 4000, b = T / 1000 * FS; return { a: pts(0, b - 10 * sc.tdiv * FS, b, n), b: pts(1, b - 10 * sc.tdiv * FS, b, n), n, two: sc.ch[1].on, fs: n / (10 * sc.tdiv) }; };
  return { host, getData };
}
function drive(id, sig, sc, secs, onT) {
  const { host, getData } = harness(sc, sig);
  AutoPanel.init(getData, host);
  els.auTest.value = id; els.auTest.ls.change();
  for (let i = 0; i < secs * 20; i++) { T += 50; if (onT) onT(T); AutoPanel.tick(); }
}

for (const t of A.CATALOG) {
  const sig = SIG[t.id];
  if (!sig) continue;
  T += 60000;
  const sc = scope();
  drive(t.id, sig, sc, 12);
  const vis = (k) => { const c = sc.ch[k]; let mx = 0; for (let i = 0; i < 40000; i++) mx = Math.max(mx, Math.abs(sig(i * 3e-5, k))); return mx / c.vdiv; };
  const chs = t.id === 'crank-cam' ? [0, 1] : [0];
  for (const k of chs) check(t.id + ' CH' + (k + 1) + ': сигнал влезает в ±4 дел', vis(k) <= 4 * 1.001, vis(k).toFixed(2) + ' дел, ' + sc.ch[k].vdiv + ' В/дел');
  check(t.id + ': щуп ×10 не потерян', sc.ch[0].probe >= 10, sc.ch[0].probe);
  const rows = Object.values(els).map((e) => /aucell/.test(e.innerHTML) ? e.innerHTML.replace(/<\/div><div class="aucell">/g, ' ; ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ') : '').join('');
  if (process.env.SHOW) console.log('   ' + t.id + ': ' + rows.slice(0, 180));
  for (const [name, [val, tol]] of Object.entries(WANT[t.id] || {})) {
    const m = new RegExp('([-\\d.]+) (?:\\S+ )?' + name.replace('.', '\\.')).exec(rows) || /$/.exec('');
    check(t.id + ': ' + name + ' = ' + val, Math.abs(+m[1] - val) <= tol, m[1]);
  }
  check(t.id + ': вердикт есть', els.auVerdict && els.auVerdict.textContent && !/ошибка|нет данных/.test(els.auVerdict.textContent), els.auVerdict.textContent + ' | ' + sc.tdiv + ' с/дел ' + sc.acq);
}
// развёртка
{
  T += 60000; const sc = scope(); drive('crank-hall', SIG['crank-hall'], sc, 8);
  check('ДПКВ 800 Гц: 1,5 оборота на экране', sc.tdiv === 0.01, sc.tdiv);
  T += 60000; const c2 = scope(); drive('cam-hall', SIG['cam-hall'], c2, 12);
  check('ДПРВ 6,67 Гц: 3 периода', c2.tdiv === 0.05, c2.tdiv);
  T += 60000; const c3 = scope(); drive('crank-cam', SIG['crank-cam'], c3, 8);
  check('ДПКВ+ДПРВ: 2,5 оборота, оба канала', c3.tdiv === 0.02 && c3.ch[0].vdiv === 2 && c3.ch[1].vdiv === 5, c3.tdiv + ' ' + c3.ch[0].vdiv + ' ' + c3.ch[1].vdiv);
}
// нет сигнала — не трогаем, сигнал пришёл позже — подгоняем; руками — молчим
{
  T += 60000; const sc = scope(); let on = false; const t0 = T;
  drive('crank-hall', (t, k) => (on ? tooth(t, 800) : 0), sc, 6, (t) => { on = t - t0 > 3000; });
  check('датчик заработал позже', sc.tdiv === 0.01, sc.tdiv);
  T += 60000; const s2 = scope(); drive('crank-hall', () => 0, s2, 4);
  check('нет сигнала: пресет на месте', s2.tdiv === 0.05 && s2.ch[0].vdiv === 5, s2.tdiv + ' ' + s2.ch[0].vdiv);
  T += 60000; const s3 = scope(); const t3 = T;
  drive('crank-hall', SIG['crank-hall'], s3, 8, (t) => { if (t - t3 === 3000) s3.tdiv = 0.1; });
  check('поменял руками — подгонка молчит', s3.tdiv === 0.1, s3.tdiv);
  T += 60000; const s4 = scope(); drive('crank-hall', SIG['crank-hall'], s4, 6); const n = s4.sets; for (let i = 0; i < 200; i++) { T += 50; AutoPanel.tick(); }
  check('установилось: команды не сыплются', s4.sets === n, s4.sets - n);
  T += 60000; const s5 = scope(); s5.run = false; drive('crank-hall', SIG['crank-hall'], s5, 4);
  check('Stop: подгонка не лезет', s5.sets === 0, s5.sets);
}
// зубчатый диск: триггер по пропуску, остальным проверкам — обычный фронт
{
  T += 60000; const sc = scope(); const { host, getData } = harness(sc, SIG['crank-hall']);
  AutoPanel.init(getData, host);
  els.auTest.value = 'crank-hall'; els.auTest.ls.change();
  for (let i = 0; i < 120; i++) { T += 50; AutoPanel.tick(); }
  check('ДПКВ: триггер по пропуску', sc.soft && sc.soft.type === 'pulse' && sc.soft.cond === 'gt' && Math.abs(sc.soft.w1 - 1.6 / 800) < 1e-4, JSON.stringify(sc.soft));
  els.auTest.value = 'tps'; els.auTest.ls.change();
  check('другая проверка: триггер снят', sc.soft === null);
  els.auTest.value = 'cam-hall'; els.auTest.ls.change();
  for (let i = 0; i < 120; i++) { T += 50; AutoPanel.tick(); }
  check('ДПРВ: без пропуска — фронт', sc.soft === null);
}
// шум: развёртку не дёргаем; канал CH2: пресет едет за щупом
{
  T += 60000; const sc = scope(); let s = 1; const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
  drive('crank-hall', () => 2.5 + 2 * (rnd() - 0.5), sc, 6);
  check('шум: развёртка на пресете', sc.tdiv === 0.05, sc.tdiv);
  check('toChan: щуп на CH2', (() => { const q = A.toChan(A.forProfile(A.CATALOG.find((t) => t.id === 'tps'), 12), 1); return !q.ch[0] && q.ch[1] && q.trig.source === 1; })());
  check('toChan: двухканальный не трогает', (() => { const q = A.toChan(A.forProfile(A.CATALOG.find((t) => t.id === 'crank-cam'), 12), 1); return q.ch[0] && q.ch[1]; })());
}
done();
