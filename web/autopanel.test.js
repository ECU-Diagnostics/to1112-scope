// node web/autopanel.test.js — каталог проверок «Авто» (структура, лестницы В/дел и с/дел) и чистые вердикты
'use strict';
let fails = 0, passes = 0;
function check(name, cond, info) {
  if (cond) { passes++; console.log('  ok   ' + name + (info ? '  (' + info + ')' : '')); }
  else { fails++; console.log('  FAIL ' + name + (info ? '  (' + info + ')' : '')); }
}
const A = require('./autopanel.js');
const C = require('./core.js');

check('каталог не пуст, id уникальны', A.CATALOG.length >= 18 && new Set(A.CATALOG.map((t) => t.id)).size === A.CATALOG.length, A.CATALOG.length + ' проверок');
for (const t of A.CATALOG) { const e = A.validate(t); check('запись ' + t.id, e.length === 0, e.join('; ')); }
for (const [g] of A.GROUPS) check('группа ' + g + ' не пуста', A.CATALOG.some((t) => t.group === g));
// vdiv/tdiv — ровно на лестницах core.js (с учётом щупа)
for (const t of A.CATALOG) {
  t.settings.ch.forEach((c) => { if (c) check(t.id + ': vdiv на лестнице core', C.VDIV_ALL.concat(C.VDIV_ALL.map((v) => v * 10)).some((v) => Math.abs(v - c.vdiv) < 1e-9 * 1e3 + 1e-6 * v)); });
  check(t.id + ': tdiv на лестнице core', C.TDIV.some((v) => Math.abs(v - t.settings.tdiv) <= 1e-3 * v));
}
// подгонка под сигнал
{
  const pr = A.withProbe(A.forProfile(A.CATALOG.find((t) => t.id === 'crank-cam'), 12), [10, 10]);
  check('щуп ×1 в каталоге не сбрасывает стоящий ×10', pr.ch.every((c) => c.probe === 10));
  const inj = A.withProbe(A.forProfile(A.CATALOG.find((t) => t.id === 'inj-v'), 12), [1, 1]);
  check('×10 форсунки не понижается', inj.ch[0].probe === 10);
  const nochange = A.forProfile(A.CATALOG.find((t) => t.id === 'crank-cam'), 12);
  check('каталог не портится', A.withProbe(nochange, [10, 10]) && A.CATALOG.find((t) => t.id === 'crank-cam').settings.ch[0].probe === 1);
  check('Холл 0–5 В на 5 В/дел → 2 В/дел', A.fitVdiv({ mn: -0.1, mx: 5.1 }, 0, 5, 1) === 2, A.fitVdiv({ mn: -0.1, mx: 5.1 }, 0, 5, 1));
  check('12 В на 2 В/дел → выше', A.fitVdiv({ mn: 0, mx: 12 }, 0, 2, 1) === 5);
  check('упор АЦП → сразу на 2 шага вверх', A.fitVdiv({ mn: 0, mx: 8 }, 1, 2, 1) === 10);
  check('×10: лестница щупа', A.fitVdiv({ mn: -0.1, mx: 5.1 }, 0, 20, 10) === 2);
  check('верх лестницы в упоре: null', A.fitVdiv({ mn: 0, mx: 400 }, 1, 100, 10) === null);
  check('шум без датчика вниз не тянет', A.fitVdiv({ mn: -0.2, mx: 0.2 }, 0, 5, 1) === null);
  check('сигнал под размер не трогаем', A.fitVdiv({ mn: 0, mx: 5 }, 0, 2, 1) === null);
  const f = 800 / 60 * 60;   // 800 об/мин, 60 зубьев
  check('ДПКВ 800 об/мин: 1,5 оборота на экран = 10 мс/дел', A.fitTdiv(f, 90, 0.05) === 0.01, A.fitTdiv(f, 90, 0.05));
  check('рядом с целью развёртку не дёргаем', A.fitTdiv(f, 90, 0.02) === null && A.fitTdiv(f * 1.3, 90, 0.01) === null);
  check('стартер 200 об/мин: развёртка шире', A.fitTdiv(200, 90, 0.01) >= 0.05);
  check('нет частоты: null', A.fitTdiv(0, 90, 0.05) === null);
}
// опасные цепи: первичка только ×100, форсунка не ×1
const by = (id) => A.CATALOG.find((t) => t.id === id);
check('первичка: щуп ×100', by('coil-pri').settings.ch[0].probe === 100);
check('первичка: предупреждение про 400 В', /400 В/.test(by('coil-pri').hint));
check('вторичка: «никогда напрямую»', /НИКОГДА/.test(by('coil-sec').hint));
check('форсунка: щуп ×10', by('inj-v').settings.ch[0].probe === 10);
// валидатор ловит ошибки
const bad = JSON.parse(JSON.stringify(by('lin')));
bad.settings.ch[0].vdiv = 3; bad.settings.tdiv = 3e-3; bad.an = 'zzz';
check('validate находит 3 ошибки', A.validate(bad).length === 3, A.validate(bad).join('; '));
const bad2 = JSON.parse(JSON.stringify(by('lin'))); bad2.settings.ch[0].probe = 10; bad2.settings.ch[0].vdiv = 5000;
check('validate: vdiv > 10 В × проба', A.validate(bad2).length === 1);

// вердикты
const J = A.judge;
check('judge: нет данных', J('crank', null).level === 'none');
check('judge: ошибка анализатора', J('crank', { error: 'мало зубьев' }).text === 'мало зубьев');
check('crank ок', J('crank', { rpm: 800, vpp: 1.2, teethPerRev: 58, teethOk: true, jitterPct: 1 }, { teeth: 60, missing: 2 }).level === 'ok');
check('crank зубья не сходятся', J('crank', { rpm: 800, vpp: 1.2, teethPerRev: 40, teethOk: false, jitterPct: 1 }, { teeth: 60, missing: 2 }).level === 'bad');
check('battery 9.7 В ок', J('battery', { vmin: 9.7, vmax: 12.6, vmean: 11 }).level === 'ok');
check('battery 9.4 В отклонение', J('battery', { vmin: 9.4, vmax: 12.6, vmean: 11 }).level === 'warn');
check('battery 8 В плохо', J('battery', { vmin: 8, vmax: 12.6, vmean: 10 }).level === 'bad');
check('генератор норма', J('ripple', { vdc: 14.2, ripplePP: 0.2, rippleHz: 900, pattern: 'ok' }).level === 'ok');
check('генератор диод', J('ripple', { vdc: 14.2, ripplePP: 1.5, rippleHz: 300, pattern: 'diode' }).level === 'bad');
check('генератор 13.4 В', J('ripple', { vdc: 13.4, ripplePP: 0.1, rippleHz: 900, pattern: 'ok' }).level === 'warn');
check('лямбда норма', J('lambda', { min: 0.1, max: 0.85, mean: 0.45, switchHz: 2, richPct: 50, leanToRichMs: 80, richToLeanMs: 90 }).level === 'ok');
check('лямбда мёртвая', J('lambda', { min: 0.43, max: 0.47, mean: 0.45, switchHz: 0, richPct: 50, leanToRichMs: NaN, richToLeanMs: NaN }).level === 'bad');
check('компрессия ±10%', J('relcomp', { perCyl: [100, 98, 95, 99], crankRpm: 200, weakCyl: 2 }, { cyl: 4 }).level === 'ok');
const rc = J('relcomp', { perCyl: [100, 98, 70, 99], crankRpm: 200, weakCyl: 2 }, { cyl: 4 });
check('компрессия слабый цилиндр 3', rc.level === 'bad' && /3/.test(rc.text) && rc.rows.length === 5, rc.text);
const g = J('generic', { vmin: 0.1, vmax: 4.9, vmean: 2.5, freq: 120, duty: 40 });
check('generic: числа без вердикта', g.level === 'none' && g.rows.length === 5);


// окно ±4 дел (8 бит, 32 кода/дел, без смещения): нормальный сигнал каталога должен влезать с запасом
const win = (id, k) => 4 * by(id).settings.ch[k || 0].vdiv;
for (const [id, vmax] of [['inj-v', 60], ['bat-crank', 14.5], ['alt', 14.7], ['maf', 4.7], ['tps', 4.7], ['tps-2', 5], ['lambda', 0.95], ['coil-pri', 380], ['crank-hall', 12], ['cam-hall', 12], ['crank-cam', 12], ['lin', 14.5], ['pwm', 14.5]])
  check('окно ' + id + ' вмещает ' + vmax + ' В', win(id) >= vmax * 1.05, '±' + win(id));
{
  const t2 = by('tps-2');
  check('ДПДЗ 2 дорожки: оба канала, окно вмещает 5 В', t2.settings.ch[0] && t2.settings.ch[1] && win('tps-2', 0) >= 5.25 && win('tps-2', 1) >= 5.25);
  check('ДПДЗ 2 дорожки: на месте и старый один канал', by('tps').an === 'generic' && by('tps').settings.ch[1] === null);
  const base = { min1: 0.5, max1: 4.2, min2: 0.8, max2: 4.5, swing1: 3.7, swing2: 3.7, moved: true, dead: 0, digital: false, kind: 'mirror', slope: -1, sum: 5, diff: 0.1, dev: 0.04, error: '' };
  const T = (o) => J('tps2', Object.assign({}, base, o));
  check('две дорожки: норма', T({}).level === 'ok' && T({}).rows.some((r) => r.value === 'встречные'), T({}).text);
  check('две дорожки: 0,2 В -> warn', T({ dev: 0.2 }).level === 'warn');
  check('две дорожки: 0,5 В -> bad', T({ dev: 0.5 }).level === 'bad' && /расходятся/.test(T({ dev: 0.5 }).text));
  check('две дорожки: мёртвая CH2 названа', T({ dead: 2 }).level === 'bad' && /CH2/.test(T({ dead: 2 }).text));
  check('две дорожки: педаль не нажата', T({ moved: false }).level === 'none' && /нажмите/.test(T({ moved: false }).text));
  check('две дорожки: цифровой датчик', T({ digital: true }).level === 'warn' && /цифровой/.test(T({ digital: true }).text));
  check('две дорожки: попутные показывают разность', T({ kind: 'offset' }).rows.some((r) => /Разность/.test(r.label)));
  check('две дорожки: отношение', T({ kind: 'ratio', slope: 0.5 }).rows.some((r) => /CH2\/CH1/.test(r.label)));
}
check('крэнк: окно 2 с', ['crank-ind', 'crank-hall', 'crank-cam'].every((id) => by(id).win === 2));
check('компрессия: AC, подсказка 1–10 мВ/А', by('comp-rel').settings.ch[0].coupling === 'AC' && /1–10 мВ\/А/.test(by('comp-rel').hint));

// профиль 24 В
{
  const s12 = A.forProfile(by('bat-crank'), 12), s24 = A.forProfile(by('bat-crank'), 24);
  check('профиль 12 В = каталог', s12.ch[0].vdiv === 5 && s12.trig.level === 10);
  check('профиль 24 В: vdiv и триггер x2, на лестнице', s24.ch[0].vdiv === 10 && s24.trig.level === 20 && A.validate(Object.assign({}, by('bat-crank'), { settings: s24 })).length === 0);
  const si = A.forProfile(by('inj-v'), 24);
  check('форсунка 24 В: 50 В/дел на лестнице щупа x10', si.ch[0].vdiv === 50 && A.validate(Object.assign({}, by('inj-v'), { settings: si })).length === 0, String(si.ch[0].vdiv));
  check('без v24 настройки не меняются', A.forProfile(by('maf'), 24).ch[0].vdiv === by('maf').settings.ch[0].vdiv);
  check('АКБ 24 В: 20 В = просадка, 12 В норма', J('battery', { vmin: 20, vmax: 26, vmean: 24 }, { volt: 24 }).level === 'ok' && J('battery', { vmin: 17, vmax: 26, vmean: 24 }, { volt: 24 }).level === 'bad');
  check('генератор 28 В при 24 В профиле — ок', J('ripple', { vdc: 28.2, ripplePP: 0.4, rippleHz: 900, pattern: 'ok' }, { volt: 24 }).level === 'ok');
  check('генератор 28 В при 12 В профиле — bad', J('ripple', { vdc: 28.2, ripplePP: 0.4, rippleHz: 900, pattern: 'ok' }).level === 'bad');
}
// генератор в AC: напряжение не оценивается
{
  const r = J('ripple', { vdc: 0.01, ripplePP: 0.2, rippleHz: 900, pattern: 'ok' });
  check('генератор AC: нет ложного bad, сказано про DC', r.level === 'ok' && /DC/.test(r.text), r.level + ' ' + r.text);
  check('генератор AC: пульсации всё же оцениваются', J('ripple', { vdc: 0.0, ripplePP: 0.9, rippleHz: 900, pattern: 'ok' }).level === 'warn');
}
// обрезка
{
  const c = { P: { clip: 1 } };
  check('обрезка: bad -> warn «обрезан»', J('battery', { vmin: 7.5, vmax: 8, vmean: 8 }, c.P).level === 'warn' && /обрезан/.test(J('battery', { vmin: 7.5, vmax: 8, vmean: 8 }, c.P).text));
  check('обрезка: генерик тоже warn', J('generic', { vmin: 0, vmax: 4, vmean: 2, freq: 10, duty: 50 }, c.P).level === 'warn');
  check('обрезка: ошибка анализатора остаётся ошибкой', J('crank', { error: 'мало зубьев' }, c.P).level === 'none');
  check('без обрезки bad остаётся', J('battery', { vmin: 7.5, vmax: 8, vmean: 8 }, { clip: 0 }).level === 'bad');
}
// лямбда: verdict анализатора, задний зонд
{
  const L = (o) => Object.assign({ min: 0.1, max: 0.85, mean: 0.45, switchHz: 2, richPct: 50, leanToRichMs: 80, richToLeanMs: 90, verdict: 'ok' }, o);
  check('лямбда ok', J('lambda', L({})).level === 'ok');
  check('лямбда rich: богатая смесь', /богатая/.test(J('lambda', L({ verdict: 'rich', richPct: 90 })).text));
  check('лямбда lean: бедная смесь', /бедная/.test(J('lambda', L({ verdict: 'lean', richPct: 10 })).text));
  check('лямбда slow', /медленный/.test(J('lambda', L({ verdict: 'slow', switchHz: 0.4 })).text));
  check('лямбда dead: залипла на богатой', /богатой/.test(J('lambda', { min: 0.72, max: 0.8, mean: 0.76, switchHz: 0, richPct: 100, verdict: 'dead' }).text));
  check('лямбда dead: холодная ~0,45', /не переключается/.test(J('lambda', { min: 0.43, max: 0.47, mean: 0.45, switchHz: 0, richPct: 50, verdict: 'dead' }).text));
  check('лямбда: залипший богатый с error «мало переключений» не теряет verdict', /богатая/.test(J('lambda', L({ verdict: 'rich', richPct: 100, switchHz: 0, error: 'мало переключений' })).text));
  const flat = { min: 0.55, max: 0.68, mean: 0.62, switchHz: 0, richPct: 100, verdict: 'dead' };
  check('задний зонд ровный — не bad', J('lambda', flat, { rear: true }).level === 'ok');
  check('передний ровный — bad', J('lambda', flat).level === 'bad');
  check('задний переключается — warn катализатор', /катализатор/.test(J('lambda', L({}), { rear: true }).text));
}
// компрессия: «горб N по порядку вспышек»
{
  const r = J('relcomp', { perCyl: [100, 98, 70, 99], crankRpm: 200, weakCyl: 2 }, { cyl: 4 });
  check('компрессия: «горб 3 по порядку вспышек», не «цилиндр»', /горб 3 по порядку вспышек/.test(r.text) && !/цилиндр/.test(r.text), r.text);
}

// F-1: вердикты по РЕАЛЬНОМУ выходу анализаторов на синтетическом сигнале
function injSig(vb, w, per, spike, fs, dur) {
  const n = Math.round(dur * fs), x = new Float32Array(n);
  x.fill(vb);
  for (let t0 = 0.01; t0 + w < dur - 0.003; t0 += per) {
    const a = Math.round(t0 * fs), b = Math.round((t0 + w) * fs);
    for (let i = a; i < b; i++) x[i] = 0.4;
    for (let i = b; i < Math.min(n, b + Math.round(1.2e-3 * fs)); i++) { const u = (i - b) / fs; x[i] = vb + (u < 400e-6 ? spike * Math.exp(-u / 80e-6) : 0); }
  }
  return x;
}
function crankSig(fs, dur, rpm, teeth, miss, camDeg) {
  const n = Math.round(fs * dur), x = new Float32Array(n), cam = new Float32Array(n), P = 360 / teeth;
  for (let i = 0; i < n; i++) {
    const ang = 6 * rpm * (i / fs), rev = Math.floor(ang / 360), a = ang - rev * 360, kk = Math.floor(a / P);
    x[i] = (kk < teeth - miss && a - kk * P < P / 2) ? 5 : 0;
    const c = ang % 720; cam[i] = (c >= camDeg && c < camDeg + 100) ? 4.5 : 0;
  }
  return { x, cam, n };
}
(async () => {
  const M = await import('./analysis/auto.js');
  {
    const fs = 1e6, x = injSig(13.8, 3.2e-3, 0.04, 60, fs, 0.4), r = M.analyzeInjector(x, x.length, fs);
    check('реальный analyzeInjector: events — массив', Array.isArray(r.events) && r.events.length >= 8);
    const j = J('injector', r);
    check('форсунка: исправная с пиком ~60 В -> ok', j.level === 'ok', j.level + ' ' + j.text + ' peak ' + r.peak.toFixed(1));
    const x2 = injSig(13.8, 3.2e-3, 0.04, 14, fs, 0.4), j2 = J('injector', M.analyzeInjector(x2, x2.length, fs));
    check('форсунка без пика (14 В) -> bad', j2.level === 'bad', j2.level + ' ' + j2.text);
    const flat = new Float32Array(50000).fill(13.5), j3 = J('injector', M.analyzeInjector(flat, flat.length, fs));
    check('форсунка: нет импульсов -> текст анализатора', j3.level === 'none' && /импульсов не найдено/.test(j3.text), j3.text);
    const j4 = J('injector', M.analyzeInjector(x, x.length, fs), { clip: 1 });
    check('форсунка: обрезка -> warn', j4.level === 'warn' && /обрезан/.test(j4.text));
  }
  {
    const fs = 200e3, g = crankSig(fs, 0.6, 1500, 60, 2, 100), r = M.crankCamPhase(g.x, g.cam, g.n, fs);
    check('реальный crankCamPhase: edges — массив', Array.isArray(r.edges) && r.edges.length >= 3 && r.error === '', r.error);
    const j = J('crankcam', r);
    check('ДПКВ+ДПРВ: стабильный угол -> ok, метки найдены', j.level === 'ok', j.level + ' ' + j.text + ' spread ' + r.spread.toFixed(2));
    const fake = Object.assign({}, r, { spread: 6 });
    check('ДПКВ+ДПРВ: разброс 6° -> bad (достижимо)', J('crankcam', fake).level === 'bad');
    const none = Object.assign({}, r, { edges: [] });
    check('ДПКВ+ДПРВ: пустой edges -> «меток не найдено»', /меток не найдено/.test(J('crankcam', none).text));
    const two = J('crankcam', Object.assign({}, r, { sameWheel: true, teeth: 58, shift: 0.28, shiftSpread: 0.6, spread: 180 }));
    check('ДПКВ+ДПРВ: второй диск -> warn без диагноза ГРМ', two.level === 'warn' && /не ДПРВ/.test(two.text) && !/плавает|цепь|ремень/.test(two.text), two.text);
    check('  и сдвиг в строках', two.rows.some((v) => /0\.3/.test(JSON.stringify(v))) && !two.rows.some((v) => /Угол ДПРВ/.test(JSON.stringify(v))), JSON.stringify(two.rows));
    const nan = J('crankcam', Object.assign({}, r, { sameWheel: true, teeth: 60 }));
    check('  сдвиг неизвестен: прочерк', nan.rows.every((v) => !/NaN/.test(JSON.stringify(v))), JSON.stringify(nan.rows));
  }
  console.log(passes + ' ok, ' + fails + ' fail');
  process.exit(fails ? 1 : 0);
})();
