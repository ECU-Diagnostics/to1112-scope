import { createRequire } from 'node:module';
import { batteryCrank, classify, activeWindow, envelope, analyzeRecord, smooth } from './recan.js';
import * as auto from './auto.js';
import { check, near, done, reseed, gauss } from './testutil.js';
const require = createRequire(import.meta.url);
const AutoPanel = require('../autopanel.js');
const deps = { auto, judge: AutoPanel.judge };
reseed(5);

// ---- синтетическая запись пуска: W = 10 кГц, 12 с; АКБ (CH1) и ток стартера в AC (CH2) ----
const W = 10000, N = 12 * W, rpm = 180, cyl = 4, per = 120 / (rpm * cyl);
function mk(volt, weakAmp) {
  const k = volt / 12, v = new Float32Array(N), c = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const t = i / W;
    let vb = 12.6 * k, ic = 0;
    if (t >= 1 && t < 5) {
      const j = Math.floor((t - 1) / per), u = (t - 1) / per - j, hump = Math.pow(0.5 - 0.5 * Math.cos(2 * Math.PI * u), 2);
      const surge = t < 1.15 ? 1.4 * (1.15 - t) / 0.15 : 0;   // бросок в начале: минимум ~8,7 В
      vb = (10.4 - 0.8 * hump - surge) * k;
      ic = (140 + 60 * hump * (j % cyl === 2 ? weakAmp : 1)) - 160;
    } else if (t >= 5 && t < 5.3) vb = (10.4 + (13.8 - 10.4) * (t - 5) / 0.3) * k;
    else if (t >= 5.3) vb = 13.8 * k;
    v[i] = vb + 0.02 * gauss(); c[i] = ic + 1.5 * gauss();
  }
  return { W, n: N, nch: 2, mean: [v, c], min: [v.map((x) => x - 0.05), c], max: [v.map((x) => x + 0.05), c], holes: [], gaps: [], clip: [0, 0], segs: [] };
}

{
  const bin = mk(12, 0.6);
  check('роль CH1 = АКБ, CH2 = ток', classify(bin.mean[0], N).role === 'bat' && classify(bin.mean[1], N).role === 'cur');
  const b = batteryCrank(bin.mean[0], bin.min[0], N, W, 12);
  check('покой 12,6 В', near(b.rest, 12.6, 0.1), b.rest.toFixed(2));
  check('минимум ~8,6 В (с учётом min-огибающей)', near(b.vmin, 8.65, 0.25), b.vmin.toFixed(2));
  check('минимум по времени в начале пуска', b.tMin > 1 && b.tMin < 1.3, b.tMin.toFixed(2));
  check('время ниже 9,6 В: бросок + горбы, 0,05–0,6 с', b.below96 > 0.05 && b.below96 < 0.6, b.below96.toFixed(2));
  check('ниже 10 В больше, чем ниже 9,6', b.below10 > b.below96, b.below10.toFixed(2));
  check('окно прокрутки ~[1;5,2]', b.crank && near(b.crank[0] / W, 1, 0.15) && near(b.crank[1] / W, 5.15, 0.3), b.crank && b.crank.map((x) => x / W).join('..'));
  check('восстановление за 3,5–4,5 с от минимума', b.recoverS !== null && near(b.recoverS, 4.0, 0.5), String(b.recoverS));
  check('конечное напряжение 13,8', near(b.endV, 13.8, 0.1));

  const r = analyzeRecord(bin, { cyl: 4 }, deps);
  const bat = r.results.find((x) => x.id === 'battery'), rc = r.results.find((x) => x.id === 'relcomp');
  check('АКБ: вердикт bad (< 9 В)', bat && bat.level === 'bad' && /ниже 9,0/.test(bat.text), bat && bat.level + ' ' + bat.text);
  check('АКБ: строки про время и восстановление', bat.rows.some((x) => /Ниже 9,6/.test(x.label)) && bat.rows.some((x) => /Восстановление/.test(x.label)));
  check('определено 12 В', r.volt === 12);
  check('компрессия: нашлись горбы, окно из АКБ', rc && rc.window && near(rc.window[0], 0.9, 0.2), rc && JSON.stringify(rc.window));
  check('компрессия: слабый цилиндр ловится (bad/warn)', rc && (rc.level === 'bad' || rc.level === 'warn') && rc.rows.some((x) => /Обороты пуска/.test(x.label)), rc && rc.level + ' ' + rc.text);
  const rpmRow = rc.rows.find((x) => /Обороты пуска/.test(x.label));
  check('обороты прокрутки ~180', rpmRow && near(+rpmRow.value, rpm, 6), rpmRow && rpmRow.value);
  check('humps со временем', rc.humps.length >= 8 && rc.humps.every((h) => h.t > 0.8 && h.t < 5.4));

  const healthy = analyzeRecord(mk(12, 1), { cyl: 4 }, deps).results.find((x) => x.id === 'relcomp');
  check('здоровая компрессия не bad', healthy.level !== 'bad', healthy.level + ' ' + healthy.text);
}
{
  // 24 В: пороги вдвое, профиль угадывается
  const r = analyzeRecord(mk(24, 1), {}, deps), bat = r.results.find((x) => x.id === 'battery');
  check('24 В угадан', r.volt === 24);
  check('24 В: пороги ×2 (ниже 19,2 В)', bat.rows.some((x) => /Ниже 19,2/.test(x.label)), bat.rows.map((x) => x.label).join('|'));
  check('24 В: бросок до 17 В — bad (< 18 В)', bat.level === 'bad', bat.level + ' ' + bat.text);
  const r12 = analyzeRecord(mk(24, 1), { volt: 12 }, deps);   // принудительно 12 В: все 24 В выше порогов
  check('принудительные 12 В учитываются', r12.volt === 12 && r12.results[0].level !== 'bad');
}
{
  // здоровый пуск: минимум ~10,2 В
  const bin = mk(12, 1);
  for (let i = 0; i < N; i++) { const t = i / W; if (t >= 1 && t < 5) { bin.mean[0][i] += 1.6; bin.min[0][i] += 1.6; } }
  const bat = analyzeRecord(bin, {}, deps).results[0];
  check('здоровый: ok, ниже 9,6 нет', bat.level === 'ok' && /^0/.test(bat.rows.find((x) => /Ниже 9,6/.test(x.label)).value), bat.level + ' ' + bat.text);
}
{
  // разрыв в окне прокрутки -> предупреждение
  const bin = mk(12, 1); bin.holes = [[30000, 30500]];
  const rs = analyzeRecord(bin, { cyl: 4 }, deps).results;
  check('разрыв в окне: пометка в note', rs.every((x) => !x.window || /разрыв/.test(x.note)));
  check('разрыв: ok не остаётся ok', rs.every((x) => x.level !== 'ok'));
}
{
  // без пуска: ровное напряжение
  const v = new Float32Array(N).fill(12.5), bin = { W, n: N, nch: 1, mean: [v], min: [v], max: [v], holes: [], gaps: [], clip: [0], segs: [] };
  const bat = analyzeRecord(bin, {}, deps).results[0];
  check('без просадки: сообщение', bat.rows.some((x) => x.value === 'не найдена') && /без прокрутки/.test(bat.text), bat.text);
  // пуск без завершения: напряжение не вернулось
  const w = new Float32Array(N).fill(12.5); for (let i = 5 * W; i < N; i++) w[i] = 10.3;
  const nb = analyzeRecord({ W, n: N, nch: 1, mean: [w], min: [w], max: [w], holes: [], gaps: [], clip: [0], segs: [] }, {}, deps).results[0];
  check('не восстановилось: warn', nb.level === 'warn' && /не вернулось/.test(nb.text) && nb.rows.some((x) => x.value === 'не наступило'), nb.level + ' ' + nb.text);
}
{
  // обрезание АЦП -> не лучше warn
  const bin = mk(12, 1); bin.clip = [0.05, 0];
  check('клип -> warn «обрезан»', analyzeRecord(bin, {}, deps).results[0].level === 'warn');
  const r = analyzeRecord(mk(12, 1), { roles: ['auto', 'crank'] }, deps);
  check('ручная роль crank', r.results.some((x) => x.id === 'crank') && !r.results.some((x) => x.id === 'relcomp'));
  const off = analyzeRecord(mk(12, 1), { roles: ['auto', 'off'] }, deps);
  check('роль off пропускает канал', off.results.length === 1);
}
{
  // ДПКВ-холл на втором канале: 60-2 на 300 об/мин, свёрнутый до 10 кГц
  const n = 8 * W, h = new Float32Array(n), bat = new Float32Array(n).fill(12.5);
  for (let i = 0; i < n; i++) { const t = i / W, rev = Math.floor(t * 5), a = t * 5 - rev, kk = Math.floor(a * 60); h[i] = (kk < 58 && (a * 60 - kk) < 0.5) ? 5 : 0; }
  const bin = { W, n, nch: 2, mean: [bat, h], min: [bat, h], max: [bat, h], holes: [], gaps: [], clip: [0, 0], segs: [] };
  const r = analyzeRecord(bin, { teeth: 60, missing: 2 }, deps), c = r.results.find((x) => x.id === 'crank');
  const rr = c && c.rows.find((x) => x.label === 'Обороты');
  check('ДПКВ: роль угадана как crank', r.roles[1].role === 'crank');
  check('ДПКВ: обороты ~300', rr && near(+rr.value, 300, 10), rr && rr.value);
}
{
  // огибающая и сглаживание
  const mn = new Float32Array(1000).fill(0), mx = new Float32Array(1000).fill(1); mx[503] = 9; mn[777] = -4;
  const e = envelope(mn, mx, 0, 1000, 10);
  check('envelope: пики сохраняются', e.hi[5] === 9 && e.lo[7] === -4 && e.hi[0] === 1);
  const z = envelope(mn, mx, 500, 510, 100);
  check('envelope: масштаб больше бина — конечные значения', Array.from(z.hi).every((v) => isFinite(v)));
  const s = smooth(new Float32Array([0, 0, 6, 0, 0]), 5, 3);
  check('smooth', near(s[2], 2, 1e-6) && near(s[0], 0, 1e-6));
  check('activeWindow: пусто', activeWindow(new Float32Array(1000), 1000, 100) === null);
  const q = new Float32Array(10 * 100); for (let i = 300; i < 700; i++) q[i] = (i % 20 < 10) ? 5 : -5;
  const aw = activeWindow(q, q.length, 100);
  check('activeWindow: находит участок 3–7 с', aw && near(aw[0], 300, 30) && near(aw[1], 700, 30), JSON.stringify(aw));
}
done();
