/* «Авто» — автомобильная диагностика: каталог проверок (датчики, исполнительные, питание, шины), применение настроек
 * осциллографа одним нажатием, подсказка по подключению + «норма» и живой результат (раз в ~0.5 с).
 * Анализаторы — web/analysis/auto.js (грузится лениво, может отсутствовать -> «анализатор ещё не готов»);
 * общие числа (min/max/среднее/частота/скважность) — Measurer из analysis/measure.js через AnLib.
 * AutoPanel.init(getData, host): getData() -> {a, b, n, fs} | null (кадр, В); host = {stream() -> {store, fs, end} | null,
 *   apply(settings), canPreset()}.  AutoPanel.tick() — из цикла отрисовки.  Чистые части (CATALOG, judge, validate, forProfile) — для тестов.
 * ВАЖНО для vdiv: АЦП 8 бит, 32 кода/дел, 0 В = код 128 и аппаратного смещения нет (hostphys.js), поэтому видно ровно ±4·vdiv;
 * всё, что больше, прижимается к кодам 0/255. vdiv в каталоге выбран так, чтобы нормальный сигнал влезал в окно с запасом.
 * fit — подгонка под живой сигнал: v 'both'|'up' (В/дел в обе стороны или только расширять: медленным и импульсным сигналам окно нужно с запасом),
 * rev / n — сколько оборотов (по числу зубьев) или периодов держать на экране, lv — уровень триггера на середину размаха.  Нет fit (CAN) — только пресет.
 * v24: true — запись масштабируется профилем бортсети 24 В (vdiv и уровень триггера ×2, нормы в judge ×2). */
(function (root) {
  'use strict';

  // ---------------------------------------------------------------- каталог
  // settings: ch = [CH1, CH2]; каждый = {on, coupling:'DC'|'AC', vdiv (В/дел на экране, уже с учётом щупа), probe:1|10|100, offset} или null (канал выкл.)
  //           tdiv (с/дел), acq 'normal'|'stream'|'roll', trig {source 0|1, slope 'rise'|'fall', level (В), mode 'auto'|'normal'|'single'}
  // an: id анализатора; ch: основной канал (0/1); win: окно анализа, с; opt: параметры анализатора
  const DC = (vdiv, o) => Object.assign({ on: true, coupling: 'DC', vdiv, probe: 1, offset: 0 }, o);
  const AC = (vdiv, o) => Object.assign({ on: true, coupling: 'AC', vdiv, probe: 1, offset: 0 }, o);
  const GROUPS = [['sensors', 'Датчики'], ['actuators', 'Исполнительные'], ['power', 'Питание и пуск'], ['bus', 'Шины']];
  const CATALOG = [
    { id: 'crank-ind', group: 'sensors', name: 'ДПКВ индуктивный', an: 'crank', ch: 0, win: 2, opt: { kind: 'ind' }, fit: { v: 'both', rev: 1.5, lv: 1 },
      hint: 'Щуп ×1 на сигнальный провод датчика, «земля» — на массу кузова. Датчик даёт синус с ростом амплитуды от оборотов; на пуске 0,5–2 В. Не касаться вращающихся частей.',
      settings: { ch: [AC(2), null], tdiv: 0.05, acq: 'stream', trig: { source: 0, slope: 'rise', level: 0, mode: 'auto' } },
      norm: 'На пуске 0,5–2 В размах, растёт с оборотами. Провал (пропуск) — 1–2 зуба на оборот (60−2, 36−1). Дрожание зубьев < 5%.' },
    { id: 'crank-hall', group: 'sensors', name: 'ДПКВ Холл', an: 'crank', ch: 0, win: 2, opt: { kind: 'hall' }, fit: { v: 'both', rev: 1.5, lv: 1 },
      hint: 'Сигнальный провод датчика Холла (прямоугольник 0–5 В или 0–12 В). Питание датчика должно быть подключено; щуп ×1, земля на массу.',
      settings: { ch: [DC(5), null], tdiv: 0.05, acq: 'stream', trig: { source: 0, slope: 'rise', level: 2.5, mode: 'auto' } },
      norm: 'Чистый прямоугольник 0 / 5 В (или 12 В), фронты без «дребезга». Пропуск зубьев один раз за оборот.' },
    { id: 'crank-cam', group: 'sensors', name: 'ДПКВ + ДПРВ синхронизация (2 канала)', an: 'crankcam', ch: 0, win: 2, opt: {}, fit: { v: 'both', rev: 2.5, lv: 1 },
      hint: 'CH1 — ДПКВ, CH2 — ДПРВ (Холл). Земли обоих щупов на массу кузова. Метки ДПРВ должны попадать на одно и то же место относительно пропуска зубьев.',
      settings: { ch: [DC(5), DC(5)], tdiv: 0.05, acq: 'stream', trig: { source: 0, slope: 'rise', level: 2.5, mode: 'auto' } },
      norm: 'Угол ДПРВ относительно ДПКВ стабилен от оборота к обороту (разброс < 1–2° коленвала). Постоянный сдвиг от нормы = растянутая цепь/ремень ГРМ или смещённая метка; плавание от цикла к циклу = датчик, проводка, фазовращатель.' },
    { id: 'cam-hall', group: 'sensors', name: 'ДПРВ Холл', an: 'generic', ch: 0, win: 0.5, opt: {}, fit: { v: 'both', n: 3, lv: 1 },
      hint: 'Сигнальный провод ДПРВ (Холл). Щуп ×1, земля на массу. Прокрутите двигатель стартером или заведите.',
      settings: { ch: [DC(5), null], tdiv: 0.05, acq: 'stream', trig: { source: 0, slope: 'rise', level: 2.5, mode: 'auto' } },
      norm: 'Прямоугольник 0 / 5 В (или 12 В). Один период на 2 оборота коленвала (за цикл), ровные фронты, скважность стабильна.' },
    { id: 'maf', group: 'sensors', name: 'ДМРВ / ДАД (аналоговый или частотный)', an: 'generic', ch: 0, win: 0.5, opt: {}, fit: { v: 'both', n: 5, lv: 1 },
      hint: 'Сигнальный провод ДМРВ/ДАД. Аналоговый: напряжение 0,5–4,5 В; частотный: прямоугольник — смотрите частоту. Щуп ×1, земля на массу.',
      settings: { ch: [DC(2), null], tdiv: 0.05, acq: 'stream', trig: { source: 0, slope: 'rise', level: 2.5, mode: 'auto' } },
      norm: 'ДМРВ на холостом 1,0–1,5 В (аналог.) и плавно растёт при газе. ДАД: ~1 В при вакууме на холостом, ~4 В при открытой дроссельной. Скачки и «ступеньки» — плохой датчик.' },
    { id: 'tps', group: 'sensors', name: 'ДПДЗ (датчик положения дросселя)', an: 'generic', ch: 0, win: 3, opt: {}, fit: { v: 'up' },
      hint: 'Сигнальный провод ДПДЗ. Зажигание включено. Плавно нажимайте педаль газа от нуля до упора и обратно — линия не должна иметь провалов.',
      settings: { ch: [DC(2), null], tdiv: 0.5, acq: 'roll', trig: { source: 0, slope: 'rise', level: 2, mode: 'auto' } },
      norm: 'От ~0,4–0,7 В (закрыт) до ~4,0–4,7 В (полностью открыт), плавно, без выбросов и провалов.' },
    { id: 'tps-2', group: 'sensors', name: 'ДПДЗ / педаль, две дорожки (2 канала)', an: 'tps2', ch: 0, win: 5, opt: {}, fit: { v: 'up' },
      hint: 'CH1 на первую сигнальную дорожку, CH2 на вторую, земли щупов на массу. Зажигание включено. Плавно нажмите педаль от нуля до упора и отпустите. Если вместо ровных линий пачки импульсов, датчик цифровой (SENT/ШИМ) и эта проверка не подходит.',
      settings: { ch: [DC(2), DC(2)], tdiv: 0.5, acq: 'roll', trig: { source: 0, slope: 'rise', level: 2, mode: 'auto' } },
      norm: 'Обе дорожки идут плавно и одна точно следует за другой на всём ходе: встречные (сумма постоянна), попутные (разность постоянна) или с отношением, например 1:2. Вторая дорожка может упереться в ~5 В в конце хода.' },
    { id: 'lambda', group: 'sensors', name: 'Лямбда-зонд (циркониевый)', an: 'lambda', ch: 0, win: 3, opt: {}, fit: { v: 'up' },
      hint: 'Сигнальный провод зонда (не нагреватель!). Щуп ×1, прогрейте двигатель до рабочей температуры, обороты ~2000 об/мин. Не прокалывать изоляцию проводов.',
      settings: { ch: [DC(0.5), null], tdiv: 0.5, acq: 'roll', trig: { source: 0, slope: 'rise', level: 0.45, mode: 'auto' } },
      norm: 'Размах 0,1–0,9 В, ≥ 1 переключение в секунду на 2000 об/мин, переход бедно→богато < 100–120 мс. Медленный или «зависший» зонд — на замену.' },
    { id: 'knock', group: 'sensors', name: 'Датчик детонации', an: 'generic', ch: 0, win: 0.5, opt: {}, fit: { v: 'up' },
      hint: 'Сигнальный провод датчика детонации (пьезо). Щуп ×1, земля на массу. Постучите по блоку возле датчика (мягко) — должен быть всплеск.',
      settings: { ch: [AC(0.2), null], tdiv: 0.05, acq: 'stream', trig: { source: 0, slope: 'rise', level: 0.1, mode: 'auto' } },
      norm: 'На ХХ — тихая линия (десятки мВ); при постукивании по блоку — всплеск сотни мВ — единицы вольт. Нет реакции — обрыв или неисправный датчик.' },

    { id: 'inj-v', group: 'actuators', name: 'Форсунка (напряжение)', an: 'injector', ch: 0, win: 0.6, opt: { mode: 'voltage' }, fit: { v: 'up' },
      hint: 'Щуп ×10 на минусовой (управляемый ЭБУ) провод форсунки, земля на массу. ВНИМАНИЕ: выброс отсечки до 60–80 В — щуп ×10, не ×1. Окно ±80 В; дизель/GDI и 24 В — пики выше, включите профиль 24 В.',
      v24: true,
      settings: { ch: [DC(20, { probe: 10 }), null], tdiv: 2e-3, acq: 'stream', trig: { source: 0, slope: 'fall', level: 6, mode: 'auto' } },
      norm: 'Холостой ход: импульс 2–4 мс, при газе шире. Пик отсечки 40–80 В. «Полка» (при высоком сопротивлении) ~12–14 В до открытия. Отсутствие пика — обрыв катушки/драйвера.' },
    { id: 'inj-i', group: 'actuators', name: 'Форсунка (ток, токовые клещи)', an: 'generic', ch: 0, win: 0.6, opt: {}, fit: { v: 'both', lv: 1 },
      hint: 'Токовые клещи на провод форсунки (шкала 10 мВ/А или 100 мВ/А — по прибору), в канал CH1. Клещи предварительно обнулить.',
      settings: { ch: [DC(0.2), null], tdiv: 2e-3, acq: 'stream', trig: { source: 0, slope: 'rise', level: 0.1, mode: 'auto' } },
      norm: 'Пиковый ток 3–4 А (высокоомные: ~1 А) за 1 мс, затем удержание 1–2 А. Ровная «ступенька» без провалов.' },
    { id: 'coil-pri', group: 'actuators', name: 'Катушка зажигания — первичка', an: 'generic', ch: 0, win: 0.2, opt: {}, fit: { v: 'up' },
      hint: 'ВНИМАНИЕ: напряжение первички до 400 В. ТОЛЬКО щуп ×100 или делитель с известным ослаблением (не ×1, не ×10!), рассчитанный на ≥ 1 кВ. Подключать к минусовому проводу катушки, земля на массу. Подключать при выключенном зажигании.',
      settings: { ch: [DC(100, { probe: 100 }), null], tdiv: 2e-3, acq: 'stream', trig: { source: 0, slope: 'rise', level: 100, mode: 'auto' } },
      norm: 'Выброс самоиндукции 250–400 В, время накопления 2–4 мс, колебания после выброса затухают за 3–5 периодов.' },
    { id: 'coil-sec', group: 'actuators', name: 'Вторичка зажигания (ёмкостный датчик)', an: 'ignhelper', ch: 0, win: 0.5, opt: {}, fit: { v: 'both' },
      hint: 'ВНИМАНИЕ: вторичную цепь (до 30 кВ) напрямую подключать НИКОГДА нельзя. Только ёмкостный датчик / индуктивный хомут на высоковольтный провод. Откроется панель «Зажигание». Для парада и номеров цилиндров вторые клещи на провод 1-го цилиндра или ДПРВ на другой канал, поле «Метка».',
      settings: { ch: [AC(5), null], tdiv: 0.05, acq: 'stream', trig: { source: 0, slope: 'rise', level: 1, mode: 'auto' } },
      norm: 'Пробой 8–15 кВ (на входе осциллографа — относительные вольты), горение 1–2 мс; короткое горение или «нет колебаний» = износ свечи/катушки.' },
    { id: 'pwm', group: 'actuators', name: 'Клапан ШИМ / РХХ', an: 'generic', ch: 0, win: 0.5, opt: {}, fit: { v: 'up', n: 5 },
      hint: 'Минусовой (управляемый) провод клапана ШИМ/регулятора ХХ, щуп ×10 (индуктивный выброс), земля на массу.',
      v24: true,
      settings: { ch: [DC(5, { probe: 10 }), null], tdiv: 5e-3, acq: 'stream', trig: { source: 0, slope: 'fall', level: 6, mode: 'auto' } },
      norm: 'Частота зависит от клапана (30–300 Гц), скважность меняется с нагрузкой (РХХ ~30–50% на ХХ). Чистые фронты, выброс отсечки есть.' },

    { id: 'bat-crank', group: 'power', name: 'Аккумулятор при пуске', an: 'battery', ch: 0, win: 3, opt: {}, fit: { v: 'up' },
      hint: 'Щуп ×1 на клеммы аккумулятора (плюс — сигнал, минус — земля). Включите запись и прокрутите стартер 3–5 секунд. Окно ±20 В; грузовик 24 В — включите профиль 24 В.',
      v24: true,
      settings: { ch: [DC(5), null], tdiv: 0.5, acq: 'roll', trig: { source: 0, slope: 'fall', level: 10, mode: 'auto' } },
      norm: 'Покой 12,4–12,8 В; при пуске не ниже 9,6 В (летом) / 9,0 В (зимой). Ниже — слабая АКБ, плохие клеммы или стартер тянет большой ток.' },
    { id: 'comp-rel', group: 'power', name: 'Относительная компрессия (ток стартера)', an: 'relcomp', ch: 0, win: 3, opt: { mode: 'current' }, fit: { v: 'both' },
      hint: 'Токовые клещи 1–10 мВ/А (на 100 мВ/А ток стартера 100–300 А не влезет в окно) на плюсовой кабель стартера, в CH1; канал в AC — убирает постоянный ток стартера, остаются горбы. Отключить зажигание или топливный насос, прокрутить двигатель 3–5 секунд с открытой дроссельной. Без метки номера горбов относительные, от первого горба. С меткой на другом канале (клещи на провод 1-го цилиндра или ДПРВ) горбы получают номера цилиндров; зажигание тогда не отключать.',
      settings: { ch: [AC(0.1), null], tdiv: 0.2, acq: 'stream', trig: { source: 0, slope: 'rise', level: 0, mode: 'auto' } },
      norm: 'Пики тока по цилиндрам одинаковы: допустимо ±10% между цилиндрами. Низкий пик = хуже компрессия в цилиндре.' },
    { id: 'balance', group: 'power', name: 'Баланс цилиндров (ДПКВ + метка)', an: 'balance', ch: 0, win: 3, opt: {}, fit: { v: 'both' },
      hint: 'ДПКВ на выбранный канал, метку на другой: клещи на провод 1-го цилиндра или ДПРВ, в поле «Метка» указать какую. Двигатель на прогретом холостом ходу, нагрузки выключить. Считается, сколько оборотов добавляет каждый цилиндр за свой рабочий ход. С ДПРВ номер верен, только если фронт метки рядом с ВМТ указанного цилиндра; сдвиг находится отключением форсунки и правится полем «метка на».',
      settings: { ch: [DC(5), DC(5)], tdiv: 0.05, acq: 'stream', trig: { source: 0, slope: 'rise', level: 0, mode: 'auto' } },
      norm: 'Отклонения по цилиндрам в пределах разброса циклов. Цилиндр с минусом недодаёт: зажигание, топливо или компрессия. Пороги предварительные, на живом моторе не проверены.' },
    { id: 'pressure', group: 'power', name: 'Датчик давления (компрессия, вакуум)', an: 'pressure', ch: 0, win: 2, opt: {}, fit: { v: 'both' },
      hint: 'Линейный датчик с выходом в вольтах: в свечное отверстие или на вакуум. Шкалу возьмите из паспорта: датчик 0,5–4,5 В на 0–100 бар даёт 25 бар на вольт и −12,5 бар при 0 В. Питание датчика отдельное, на массу осциллографа.',
      settings: { ch: [DC(1), null], tdiv: 0.1, acq: 'stream', trig: { source: 0, slope: 'rise', level: 2.5, mode: 'auto' } },
      norm: 'Горбы одной высоты от цикла к циклу. Норму компрессии берите по двигателю; на бензиновом при прокрутке обычно 10–14 бар. Падение высоты от цикла к циклу на прокрутке бывает при зажатом датчике и при утечке.' },
    { id: 'alt', group: 'power', name: 'Пульсации генератора', an: 'ripple', ch: 0, win: 0.5, opt: {}, fit: { v: 'up' },
      hint: 'Щуп ×1 на клеммы АКБ при работающем двигателе (2000–2500 об/мин), включить ближний свет. Напряжение меряется в DC (5 В/дел, 1 код = 0,16 В — пульсации грубые); для точных пульсаций переключите CH1 в AC и 0,2 В/дел — тогда напряжение не оценивается. Грузовик 24 В — профиль 24 В.',
      v24: true,
      settings: { ch: [DC(5), null], tdiv: 5e-3, acq: 'stream', trig: { source: 0, slope: 'rise', level: 14, mode: 'auto' } },
      norm: 'Напряжение 13,8–14,7 В; пульсации < 0,5 В размах. Ровные «зубцы» с провалами = пробит диод выпрямителя.' },

    { id: 'can2', group: 'bus', name: 'CAN, 2 провода', an: 'canpreset', ch: 0, win: 0, opt: {},
      hint: 'CH1 — CAN_H (OBD-II контакт 6), CH2 — CAN_L (контакт 14), земли на массу (контакт 4/5). «Применить» — готовый пресет; разбор — в панели «Декодер».',
      settings: { ch: [DC(1), DC(1)], tdiv: 1e-4, acq: 'normal', trig: { source: 0, slope: 'rise', level: 3, mode: 'auto' } },
      norm: 'CAN_H 2,5→3,5 В, CAN_L 2,5→1,5 В, разность ~2 В доминанта и ~0 В рецессив; без ошибок и обрывов (подробно — в декодере).' },
    { id: 'lin', group: 'bus', name: 'LIN', an: 'generic', ch: 0, win: 0.2, opt: {}, fit: { v: 'up' },
      hint: 'Сигнальный провод LIN (одиночный, 12 В уровни), щуп ×1, земля на массу.',
      v24: true,
      settings: { ch: [DC(5), null], tdiv: 1e-3, acq: 'normal', trig: { source: 0, slope: 'fall', level: 6, mode: 'auto' } },
      norm: 'Рецессив ≈ напряжению АКБ, доминанта < 20% от него; скорость 9,6 / 19,2 кбит/с. Декодер: панель «Декодер», LIN.' },
  ];

  // обычные порядки работы; своё значение вводится в том же поле
  const ORDERS = {
    3: ['1-2-3', '1-3-2'], 4: ['1-3-4-2', '1-2-4-3'], 5: ['1-2-4-5-3'],
    6: ['1-5-3-6-2-4', '1-4-3-6-2-5', '1-2-3-4-5-6'], 8: ['1-8-4-3-6-5-7-2', '1-5-4-8-6-3-7-2', '1-3-7-2-6-5-4-8'],
  };

  const AN_IDS = ['crank', 'crankcam', 'tps2', 'injector', 'relcomp', 'balance', 'pressure', 'ripple', 'lambda', 'generic', 'battery', 'ignhelper', 'canpreset'];
  const ACQ = ['normal', 'stream', 'roll'];
  const VDIV_BASE = [];
  for (let e = -12; e <= 4; e++) for (const m of [1, 2, 5]) { const v = +(m * Math.pow(10, e)).toPrecision(3); if (v >= 500e-6 * 0.999 && v <= 10 * 1.001) VDIV_BASE.push(v); }
  const near = (a, b) => Math.abs(a - b) <= 1e-9 + 1e-3 * Math.abs(b);
  const onLadder = (v, lad) => lad.some((x) => near(v, x));
  const onTdiv = (v) => { for (let e = -9; e <= 2; e++) for (const m of [1, 2, 5]) if (near(v, m * Math.pow(10, e)) && v >= 5e-9 * 0.999 && v <= 50 * 1.001) return true; return false; };

  /** проверка записи каталога; возвращает список ошибок (пустой = ок) */
  function validate(t) {
    const er = [], s = t.settings;
    for (const k of ['id', 'group', 'name', 'hint', 'norm', 'an']) if (!t[k] || typeof t[k] !== 'string') er.push('нет поля ' + k);
    if (!GROUPS.some((g) => g[0] === t.group)) er.push('неизвестная группа');
    if (!AN_IDS.includes(t.an)) er.push('неизвестный анализатор ' + t.an);
    if (!s || typeof s !== 'object') return er.concat('нет settings');
    if (!Array.isArray(s.ch) || s.ch.length !== 2) er.push('ch должен быть массивом из 2');
    else s.ch.forEach((c, k) => {
      if (c === null) return;
      if (c.coupling !== 'DC' && c.coupling !== 'AC') er.push('CH' + (k + 1) + ': coupling');
      if (![1, 10, 100].includes(c.probe)) er.push('CH' + (k + 1) + ': probe');
      else if (!onLadder(c.vdiv, VDIV_BASE.map((v) => v * c.probe))) er.push('CH' + (k + 1) + ': vdiv ' + c.vdiv + ' вне лестницы');
      if (typeof c.on !== 'boolean' || !isFinite(c.offset)) er.push('CH' + (k + 1) + ': on/offset');
    });
    if (!onTdiv(s.tdiv)) er.push('tdiv ' + s.tdiv + ' вне 5 нс..50 с');
    if (!ACQ.includes(s.acq)) er.push('acq');
    const tr = s.trig;
    if (!tr || ![0, 1].includes(tr.source) || !['rise', 'fall'].includes(tr.slope) || !['auto', 'normal', 'single'].includes(tr.mode) || !isFinite(tr.level)) er.push('trig');
    else if (s.ch && !s.ch[tr.source]) er.push('trig.source указывает на выключенный канал');
    if (!(t.ch === 0 || t.ch === 1) || !(t.win >= 0)) er.push('ch/win');
    else if (s.ch && s.ch[0] === null && s.ch[1] === null) er.push('нет включённых каналов');
    return er;
  }

  /** настройки записи под профиль бортсети: 12 В — как в каталоге; 24 В — для записей с v24 vdiv (ближайший шаг лестницы >= 2x) и уровень триггера x2 */
  function forProfile(t, volt) {
    const s = JSON.parse(JSON.stringify(t.settings));
    if (volt !== 24 || !t.v24) return s;
    s.ch.forEach((c) => {
      if (!c) return;
      const lad = VDIV_BASE.map((v) => v * c.probe), want = c.vdiv * 2 * 0.999;
      const up = lad.filter((v) => v >= want);
      c.vdiv = up.length ? up[0] : lad[lad.length - 1];
    });
    s.trig.level *= 2;
    return s;
  }

  /** настройки каталога под щуп, который реально стоит: запись ×1 значит «подходит любой», её щуп не переключаем (иначе вольты врут в 10 раз) */
  /** одноканальный пресет — на выбранный канал: иначе щуп на CH2, а пресет выключает CH2 и анализировать нечего */
  function toChan(s, k) {
    if (s.ch[k] || !s.ch[1 - k]) return s;
    s.ch[k] = s.ch[1 - k]; s.ch[1 - k] = null;
    if (s.trig.source === 1 - k) s.trig.source = k;
    return s;
  }
  /** метка цикла идёт вторым каналом: включаем его, даже если проверке он не нужен (искра — клещи на проводе, ДПРВ — Холл 5 В) */
  function withMark(s, k, ref, probes) {
    if (ref !== 'spark' && ref !== 'edge') return s;
    const m = 1 - k, probe = probes && probes[m] > 1 ? probes[m] : 1, vdiv = (ref === 'edge' ? 2 : 1) * probe;
    s.ch[m] = { on: true, coupling: 'DC', vdiv, probe, offset: 0 };
    return s;
  }
  function withProbe(s, probes) {
    s.ch.forEach((c, k) => { if (c && c.probe === 1 && probes && probes[k] > 1) c.probe = probes[k]; });
    return s;
  }

  // ---------------------------------------------------------------- подгонка под сигнал (чистая)
  const FIT_HEAD = 1.15, FIT_LOW = 1.25, FIT_MIN_DIV = 0.19, FIT_T = 2.2, TDIVS = [];
  for (let e = -3; e <= 0; e++) for (const m of [1, 2, 5]) if (m * Math.pow(10, e) >= 5e-3 * 0.999) TDIVS.push(+(m * Math.pow(10, e)).toPrecision(3));
  /** В/дел под размах: r = {mn, mx} В, clip != 0 — в упоре АЦП; видно ±4 дел вокруг 0, смещения нет.  -> новое значение или null (оставить) */
  function fitVdiv(r, clip, vdiv, probe, up) {
    const lad = VDIV_BASE.map((v) => v * probe), i = lad.findIndex((v) => v >= vdiv * 0.999);
    if (i < 0) return null;
    if (clip) return i + 2 < lad.length ? lad[i + 2] : lad[lad.length - 1] > vdiv * 1.001 ? lad[lad.length - 1] : null;
    const need = Math.max(Math.abs(r.mn), Math.abs(r.mx)) / 4 * FIT_HEAD;
    if (need > vdiv) { const up = lad.find((v) => v >= need); return up && up > vdiv * 1.001 ? up : null; }
    if (up) return null;
    // тихий сигнал вниз не тянем: на линии без датчика во весь экран встанет шум
    if (r.mx - r.mn < FIT_MIN_DIV * vdiv) return null;
    const dn = lad.find((v) => v >= need * FIT_LOW);
    return dn && dn < vdiv * 0.999 ? dn : null;
  }
  /** с/дел под частоту: на 10 делений — span периодов; мелкие расхождения не трогаем, развёртка не должна дрожать вместе с оборотами */
  function fitTdiv(f, span, tdiv) {
    if (!(f > 0) || !(span > 0)) return null;
    const want = span / f / 10, best = TDIVS.reduce((a, v) => (Math.abs(Math.log(v / want)) < Math.abs(Math.log(a / want)) ? v : a));
    const r = best / tdiv;
    return r >= FIT_T || r <= 1 / FIT_T ? best : null;
  }

  // ---------------------------------------------------------------- вердикты (чистые)
  const num = (v, d, u) => (isFinite(v) ? v.toFixed(d) + (u ? ' ' + u : '') : '—');
  const R = (label, value, unit) => ({ label, value, unit: unit || '' });

  const CLIP_TEXT = 'сигнал обрезан (упёрся в коды 0/255) — увеличьте В/дел, числа и вердикт недостоверны';

  /** an — id анализатора, res — его результат (или числа Measurer), P — {teeth, missing, cyl, volt: 12|24, rear: bool, clip: 0|±1};
   *  -> {rows, level:'ok'|'warn'|'bad'|'none', text}.  P.clip != 0 (сигнал в упоре АЦП) -> вердикт не лучше warn «сигнал обрезан», а не ложный bad */
  function judge(an, res, P) {
    P = P || {};
    const j = judge1(an, res, P);
    if (P.clip && (j.level !== 'none' || an === 'generic') && res && !(res.error && an !== 'lambda')) return { rows: j.rows, level: 'warn', text: CLIP_TEXT };
    return j;
  }

  function judge1(an, res, P) {
    const k = P.volt === 24 ? 2 : 1;   // нормы бортсети 24 В — вдвое
    if (!res) return { rows: [], level: 'none', text: 'нет данных' };
    if (res.error && !(an === 'lambda' && res.verdict)) return { rows: [], level: 'none', text: String(res.error) };
    const rows = [];
    let level = 'ok', text = 'норма';
    const O = { ok: 0, warn: 1, bad: 2 };
    const worse = (l, t) => { if (O[l] > O[level]) { level = l; text = t; } };
    switch (an) {
      case 'crank':
        rows.push(R('Обороты', isFinite(res.rpm) ? Math.round(res.rpm) : '—', 'об/мин'), R('Размах', num(res.vpp, 2), 'В'),
          R('Зубьев/оборот', isFinite(res.teethPerRev) ? res.teethPerRev : '—'), R('Дрожание', num(res.jitterPct, 1), '%'));
        if (res.teethOk === false) worse('bad', 'число зубьев не сходится с ' + (P.teeth - P.missing) + ' за оборот — проверьте схему (' + P.teeth + '−' + P.missing + ') или датчик');
        else if (res.jitterPct > 5 && res.rpm >= 500) worse('warn', 'дрожание зубьев > 5%');   // на стартере неравномерность естественна
        else if (!(res.rpm > 0)) worse('warn', 'обороты не определены');
        break;
      case 'crankcam':
        if (res.sameWheel) {
          rows.push(R('Сдвиг CH2−CH1', num(res.shift, 1), '°'), R('Разброс сдвига', num(res.shiftSpread, 1), '°'), R('Зубьев на CH2', res.teeth));
          worse('warn', 'на CH2 такой же зубчатый диск: это ДПКВ, не ДПРВ');
          break;
        }
        rows.push(R('Угол ДПРВ', num(res.deg, 1), '°'), R('Разброс', num(res.spread, 1), '°'), R('Меток/цикл', isFinite(res.camPerCycle) ? res.camPerCycle : '—'));
        if (!((res.edges || []).length > 0)) worse('warn', 'меток не найдено');
        else if (res.spread > 4) worse('bad', 'угол плавает > 4° от цикла к циклу: датчик, проводка, фазовращатель');
        else if (res.spread > 1.5) worse('warn', 'разброс угла > 1,5°');
        break;
      case 'injector':
        rows.push(R('Импульс', num(res.width * 1e3, 2), 'мс'), R('Пик', num(res.peak, 0), 'В'), R('Обороты', isFinite(res.rpm) ? Math.round(res.rpm) : '—', 'об/мин'), R('Скважность', num(res.duty * 100, 1), '%'));
        if (isFinite(res.battery)) rows.push(R('АКБ', num(res.battery, 1), 'В'));
        if (!((res.events || []).length > 0)) worse('warn', 'импульсов не найдено');
        else if (res.peak < 30 * k) worse('bad', 'пик отсечки < ' + 30 * k + ' В — проверьте катушку форсунки/драйвер');
        else if (res.peak < 35 * k || res.peak > 90 * k) worse('warn', 'пик отсечки вне ' + 35 * k + '–' + 90 * k + ' В');
        break;
      case 'relcomp': {
        const pc = Array.isArray(res.perCyl) || ArrayBuffer.isView(res.perCyl) ? Array.from(res.perCyl) : [];
        const mx = Math.max.apply(null, pc.concat([0])), mn = Math.min.apply(null, pc.concat([Infinity]));
        const nm = res.labels;
        for (let i = 0; i < pc.length; i++) rows.push(R(nm ? 'Цилиндр ' + nm[i] : 'Горб ' + (i + 1), mx > 0 ? Math.round(100 * pc[i] / mx) : '—', '%'));
        rows.push(R('Обороты пуска', isFinite(res.crankRpm) ? Math.round(res.crankRpm) : '—', 'об/мин'));
        const dev = mx > 0 ? (mx - mn) / mx : 0, weak = res.weakCyl >= 0 && isFinite(res.weakCyl) ? res.weakCyl + 1 : pc.indexOf(mn) + 1;
        const who = nm ? 'цилиндр ' + nm[weak - 1] : 'горб ' + weak + ' по порядку вспышек';
        if (!pc.length) worse('warn', 'пики не найдены — прокрутите стартером 3–5 с');
        else if (dev > 0.2) worse('bad', who + ' слабее на ' + Math.round(100 * dev) + '%' + (nm ? (res.pair ? ' (метка раз в оборот: названа пара)' : '') : ' (номер относительный, от первого горба)'));
        else if (dev > 0.1) worse('warn', 'разброс > 10%, слабее ' + who);
        else if (res.refErr) worse('warn', 'метка не дала номеров: ' + res.refErr);
        break;
      }
      case 'balance':
        for (const r of res.rows) rows.push(R('Цилиндр ' + r.label, (r.dev > 0 ? '+' : '') + num(r.dev, 1), 'об/мин'));
        rows.push(R('Обороты', Math.round(res.rpm), 'об/мин'), R('Циклов', res.cycles + (res.skipped ? ', отброшено ' + res.skipped : '')));
        level = res.verdict.level; text = res.verdict.text + (res.pair && level !== 'ok' ? ' (метка раз в оборот: названа пара)' : '');
        break;
      case 'pressure':
        if (!(P.perV > 0)) return { rows: [], level: 'none', text: 'задайте шкалу датчика: бар на вольт' };
        rows.push(R('Максимум', num(res.pmax, 2), 'бар'), R('Минимум', num(res.pmin, 2), 'бар'), R('Среднее', num(res.pmean, 2), 'бар'));
        if (res.peaks) rows.push(R('Горбов', res.peaks), R('Разброс горбов', num(res.spreadPct, 0), '%'));
        if (res.rpm > 0) rows.push(R('Обороты', Math.round(res.rpm), 'об/мин'));
        level = 'none'; text = 'максимум ' + num(res.pmax, 1, 'бар') + ': сравните с нормой двигателя';
        if (res.spreadPct > 15) { level = 'warn'; text = 'горбы разной высоты, разброс ' + Math.round(res.spreadPct) + ' %: проверьте герметичность датчика'; }
        break;
      case 'ripple':
        // в AC постоянной составляющей нет (vdc ~ 0): напряжение не оценивается, только пульсации
        const ac = Math.abs(res.vdc) < 5, lo = 13.8 * k, hi = 14.7 * k, rng = lo.toFixed(1).replace('.', ',') + '–' + hi.toFixed(1).replace('.', ',') + ' В';
        rows.push(R('Напряжение', ac ? '—' : num(res.vdc, 2), 'В'), R('Пульсации', num(res.ripplePP, 2), 'В размах'), R('Частота', num(res.rippleHz, 0), 'Гц'));
        if (res.pattern === 'diode') worse('bad', 'картина пробитого диода выпрямителя');
        else if (!ac && (res.vdc < 13.0 * k || res.vdc > 15.0 * k)) worse('bad', 'напряжение вне ' + rng);
        else if (!ac && (res.vdc < lo || res.vdc > hi)) worse('warn', 'напряжение чуть вне ' + rng);
        else if (res.ripplePP >= 0.5 * k) worse('warn', 'пульсации ≥ ' + String(0.5 * k).replace('.', ',') + ' В');
        else if (ac) text = 'пульсации в норме; напряжение не проверено — для него нужен DC';
        break;
      case 'lambda': {
        rows.push(R('Мин.', num(res.min, 2), 'В'), R('Макс.', num(res.max, 2), 'В'), R('Переключений', num(res.switchHz, 1), 'Гц'),
          R('Богатая смесь', num(res.richPct, 0), '%'), R('Бедно→богато', num(res.leanToRichMs, 0), 'мс'), R('Богато→бедно', num(res.richToLeanMs, 0), 'мс'));
        const sw = res.max - res.min, v = res.verdict;
        if (P.rear) {
          // после катализатора: в норме почти ровный ~0,5–0,7 В с медленными колебаниями; переключения как у переднего — катализатор «сдал»
          if (res.max < 0.2) worse('bad', 'нет сигнала заднего зонда (< 0,2 В) — обрыв/холодный зонд');
          else if (res.switchHz >= 1 && sw >= 0.5) worse('warn', 'задний зонд переключается как передний — катализатор потерял ёмкость');
          else text = 'задний зонд: ровный сигнал без частых переключений — норма';
          break;
        }
        if (v === 'dead' || (!v && sw < 0.3)) worse('bad', res.mean > 0.6 ? 'зонд завис на богатой смеси (высокий уровень без переключений)' : res.mean < 0.3 ? 'зонд завис на бедной смеси (низкий уровень без переключений)' : 'зонд не переключается (мёртвый/холодный)');
        else if (v === 'slow') worse('warn', 'зонд медленный: ' + num(res.switchHz, 1) + ' Гц, фронты ' + num(Math.max(res.leanToRichMs || 0, res.richToLeanMs || 0), 0) + ' мс — на замену');
        else if (v === 'lean') worse('warn', 'смесь бедная (богатых < 30% времени) — подсос воздуха, мало топлива');
        else if (v === 'rich') worse('warn', 'смесь богатая (богатых > 70% времени) — избыток топлива');
        else if (res.error) worse('warn', String(res.error));
        else if (res.switchHz < 1) worse('warn', 'переключений < 1 в секунду');
        else if (res.min > 0.2 || res.max < 0.7) worse('warn', 'размах уже 0,1–0,9 В');
        else if (res.leanToRichMs > 120 || res.richToLeanMs > 120) worse('warn', 'фронты медленнее 120 мс');
        break;
      }
      case 'tps2': {
        rows.push(R('CH1', num(res.min1, 2) + ' – ' + num(res.max1, 2), 'В'), R('CH2', num(res.min2, 2) + ' – ' + num(res.max2, 2), 'В'));
        if (res.error) { worse('warn', String(res.error)); break; }
        if (res.digital) { worse('warn', 'на линии импульсы или сильная помеха: цифровой датчик (SENT/ШИМ) этой проверкой не оценить'); break; }
        if (!res.moved) { level = 'none'; text = 'нажмите педаль от нуля до упора и отпустите'; break; }
        if (res.dead) { worse('bad', 'дорожка CH' + res.dead + ' не двигается вместе с другой: обрыв, питание датчика или износ'); break; }
        if (res.kind === 'mirror') rows.push(R('Дорожки', 'встречные', ''), R('Сумма CH1+CH2', num(res.sum, 2), 'В'));
        else if (res.kind === 'offset') rows.push(R('Дорожки', 'попутные', ''), R('Разность CH2−CH1', num(res.diff, 2), 'В'));
        else rows.push(R('Дорожки', 'с отношением', ''), R('CH2/CH1', num(res.slope, 2), ''));
        rows.push(R('Макс. расхождение', num(res.dev, 2), 'В'));
        if (res.dev > 0.3) worse('bad', 'дорожки расходятся на ' + num(res.dev, 2) + ' В: провал или износ дорожки');
        else if (res.dev > 0.15) worse('warn', 'дорожки расходятся на ' + num(res.dev, 2) + ' В');
        else text = 'дорожки согласованы на всём ходе';
        break;
      }
      case 'battery':
        rows.push(R('Минимум', num(res.vmin, 2), 'В'), R('Максимум', num(res.vmax, 2), 'В'), R('Среднее', num(res.vmean, 2), 'В'));
        if (res.vmin < 9 * k) worse('bad', 'просадка ниже ' + (9 * k).toFixed(1).replace('.', ',') + ' В — АКБ/клеммы/стартер');
        else if (res.vmin < 9.6 * k) worse('warn', 'просадка ниже ' + (9.6 * k).toFixed(1).replace('.', ',') + ' В');
        break;
      default:   // generic
        rows.push(R('Мин.', num(res.vmin, 2), 'В'), R('Макс.', num(res.vmax, 2), 'В'), R('Среднее', num(res.vmean, 2), 'В'),
          R('Частота', num(res.freq, res.freq < 100 ? 1 : 0), 'Гц'), R('Скважность', num(res.duty, 1), '%'));
        level = 'none'; text = 'сравните с «нормой» выше';
    }
    return { rows, level, text };
  }

  const api = { CATALOG, GROUPS, AN_IDS, ORDERS, validate, judge, forProfile, toChan, withMark, withProbe, fitVdiv, fitTdiv, VDIV_BASE };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof document === 'undefined' || !document.getElementById) return;

  // ---------------------------------------------------------------- панель (браузер)
  const P = { test: 'crank-ind', teeth: 60, missing: 2, cyl: 4, inj: 1, ch: 0, volt: 12, rear: false, ref: 'none', order: '1-3-4-2', markCyl: 1, perV: 0, zero: 0 };
  try { Object.assign(P, JSON.parse(localStorage.getItem('to1112.auto') || '{}')); } catch (e) { /* private mode */ }
  const save = () => { try { localStorage.setItem('to1112.auto', JSON.stringify(P)); } catch (e) { /* ignore */ } };
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  let getData = null, host = null, lastT = 0, key = '', wk = null, pend = null, epoch = 0, wkErr = '', settling = false;
  const buf = [null, null];
  const FIT_EVERY = 700, FIT_SETTLE = 350, FIT_WIN = 2;   // мс, мс, с
  // импульс в пропуске длится m + 0,5 периода зуба (m зубьев нет), обычный — около половины: порог посередине, для 36-1 это 1,1
  const gapPeriods = (m) => 0.6 + 0.5 * m;
  let gapW = 0;           // с: на этой ширине держим триггер по пропуску
  let fit = null;   // {t: данные годны с этого времени, seen: {значение: тиков подряд}, set: {путь: что выставили}, last: ms}

  function cur() { return CATALOG.find((t) => t.id === P.test) || CATALOG[0]; }

  // the analyzers run in a worker: alternatorRipple alone took 80 ms on a 65536-point window, every 0.5 s on the
  // frame's own thread (the roll stopped for 5 frames twice a second)
  function worker() {
    if (wk || wkErr) return wk;
    try { wk = new Worker('analysis/autoworker.js', { type: 'module' }); } catch (e) { wkErr = String(e.message || e); return null; }
    wk.onmessage = (e) => {
      const q = pend, m = e.data;
      pend = null;
      if (!q || q.epoch !== epoch) return;              // the test or its options changed meanwhile
      if (m.error) { out('none', 'ошибка анализа: ' + m.error, []); return; }
      if (q.fit) { fitStep(m.res.f); return; }
      const j = judge(q.an, m.res, Object.assign({}, P, { clip: q.clip }));
      out(j.level, j.text, j.rows);
    };
    wk.onerror = (e) => { pend = null; wk = null; wkErr = String(e.message || 'worker'); out('none', 'ошибка анализа: ' + wkErr, []); };
    return wk;
  }
  function restart() { lastT = 0; key = ''; epoch++; }

  // подгонка по живому сигналу идёт, пока проверка выбрана: двигатель заводят позже, чем выбирают датчик.  Руками поменяли
  // В/дел, развёртку или уровень — подгонка замолкает до следующего выбора или «Применить»
  function fitStart() {
    const t = cur();
    gapW = 0; if (host.softTrig) host.softTrig(null);
    fit = t.fit ? { t: performance.now() + FIT_SETTLE, seen: {}, set: {}, last: 0 } : null;
  }
  const fitSecs = (now) => Math.min(FIT_WIN, (now - fit.t) / 1000);
  const hasCyls = (t) => t.an === 'relcomp' || t.an === 'ignhelper' || t.an === 'balance';
  const usesMark = (t) => hasCyls(t) && P.ref !== 'none' && P.ref !== 'probe';
  const probeMark = (t) => hasCyls(t) && P.ref === 'probe';
  const twoCh = (t) => t.an === 'crankcam' || t.an === 'tps2';
  function fitChans(t) { return twoCh(t) ? [0, 1] : usesMark(t) ? [P.ch, 1 - P.ch] : [P.ch]; }
  /** новое значение применяем на втором подряд тике с тем же ответом, расширение по упору АЦП — сразу */
  function fitWant(path, v, now) {
    const n = (fit.seen[path] && fit.seen[path][0] === v ? fit.seen[path][1] : 0) + 1;
    fit.seen[path] = [v, n];
    if (!now && n < 2) return false;
    delete fit.seen[path]; fit.set[path] = v; host.set(path, v);
    return true;
  }
  /** {mn, mx, clip} канала за последние N отсчётов потока или по кадру */
  function fitRange(k, st, N) {
    if (st) { const r = st.store.rangeVolts(k, st.end - N, st.end); return r && { mn: r.mn, mx: r.mx, clip: st.store.clip(k, st.end - N, st.end) }; }
    const d = getData && getData();
    if (!d || !(d.n >= 64) || (k && !d.two)) return null;
    const x = k ? d.b : d.a;
    let mn = Infinity, mx = -Infinity;
    for (let i = 0; i < d.n; i++) { if (x[i] < mn) mn = x[i]; if (x[i] > mx) mx = x[i]; }
    return { mn, mx, clip: d.clip ? d.clip[k] : 0 };
  }
  function fitStep(f) {
    const st = host.stream && host.stream(), v = host.view && host.view(), t = cur();
    if (!fit || !v || !t.fit) return;
    if (!fit.set.tdiv) { fit.set.tdiv = v.tdiv; v.ch.forEach((c, k) => { fit.set['ch.' + k + '.vdiv'] = c.vdiv; }); }
    for (const p in fit.set) if (p !== 'trig.level' && !near(fit.set[p], p === 'tdiv' ? v.tdiv : v.ch[+p[3]].vdiv)) { fit = null; return; }   // руками
    const now = performance.now(), N = st ? Math.ceil(fitSecs(now) * st.fs) : 0, main = twoCh(t) ? 0 : P.ch;
    if ((st && (N < 256 || st.end < st.store.head)) || v.rec || !v.run) return;
    let moved = false, live = false;
    for (const k of fitChans(t)) {
      const c = v.ch[k], r = c && c.on && fitRange(k, st, N);
      if (!r) continue;
      const vd = fitVdiv(r, r.clip, c.vdiv, c.probe, t.fit.v === 'up'), p = 'ch.' + k + '.vdiv';
      if (vd !== null) { if (fitWant(p, vd, r.clip !== 0)) moved = true; } else delete fit.seen[p];
      if (k !== main || r.mx - r.mn < FIT_MIN_DIV * c.vdiv) continue;
      live = true;
      const mid = +((r.mn + r.mx) / 2).toFixed(2);
      if (t.fit.lv && Math.abs(mid - v.level) > 0.15 * (r.mx - r.mn) && fitWant('trig.level', mid)) moved = true;
    }
    const span = t.fit.rev ? t.fit.rev * P.teeth : t.fit.n, td = st && live ? fitTdiv(f, span, v.tdiv) : null;
    if (td !== null) { if (fitWant('tdiv', td)) moved = true; } else delete fit.seen.tdiv;
    // зубья одинаковы, и фронт каждый кадр ловит случайный зуб: метка скачет по экрану; синхронизируемся по самому пропуску
    if (st && live && t.fit.rev && P.missing > 0 && f > 0 && host.softTrig) {
      const w = gapPeriods(P.missing) / f;
      if (!gapW || Math.abs(w / gapW - 1) > 0.25) { gapW = w; host.softTrig({ type: 'pulse', pol: 'either', cond: 'gt', w1: w }); }
    }
    if (moved) fit.t = now + FIT_SETTLE;
  }

  function show() {
    const sel = $('auTest');
    if (!sel) return;
    let h = '';
    for (const [g, gn] of GROUPS) {
      h += '<optgroup label="' + esc(gn) + '">';
      for (const t of CATALOG) if (t.group === g) h += '<option value="' + t.id + '">' + esc(t.name) + '</option>';
      h += '</optgroup>';
    }
    sel.innerHTML = h;
    if (!CATALOG.some((t) => t.id === P.test)) P.test = CATALOG[0].id;
    sel.value = P.test;
    $('auPerV').value = P.perV || ''; $('auZero').value = P.zero || '';
    $('auTeeth').value = P.teeth; $('auMiss').value = P.missing; $('auCyl').value = P.cyl; $('auCh').value = P.ch;
    if ($('auInj')) $('auInj').value = P.inj;
    if ($('auVolt')) $('auVolt').value = P.volt;
    if ($('auRear')) $('auRear').value = P.rear ? '1' : '0';
    const orders = () => {
      if (!$('auOrder')) return;
      if (P.order.split('-').length !== P.cyl) P.order = ORDERS[P.cyl][0];
      $('auOrders').innerHTML = ORDERS[P.cyl].map((v) => '<option value="' + v + '">').join('');
      $('auMark').innerHTML = Array.from({ length: P.cyl }, (_, i) => '<option value="' + (i + 1) + '">' + (i + 1) + '</option>').join('');
      if (P.markCyl > P.cyl) P.markCyl = 1;
      $('auOrder').value = P.order; $('auMark').value = P.markCyl; $('auRef').value = P.ref;
    };
    orders();
    sel.addEventListener('change', () => { P.test = sel.value; P.ch = cur().ch; $('auCh').value = P.ch; save(); info(); apply(); });
    const rd = () => {
      const ref0 = P.ref, ch0 = P.ch;
      P.perV = Math.max(0, Math.min(10000, +$('auPerV').value || 0)); P.zero = Math.max(-10000, Math.min(10000, +$('auZero').value || 0));
      P.teeth = Math.max(4, Math.min(240, +$('auTeeth').value || 60)); P.missing = Math.max(0, Math.min(4, +$('auMiss').value || 0));
      P.cyl = +$('auCyl').value || 4; P.ch = +$('auCh').value || 0;
      if ($('auInj')) P.inj = +$('auInj').value || 1;
      if ($('auVolt')) P.volt = +$('auVolt').value === 24 ? 24 : 12;
      if ($('auRear')) P.rear = $('auRear').value === '1';
      if ($('auRef')) { P.ref = $('auRef').value; P.order = $('auOrder').value.trim().replace(/[^0-9]+/g, '-'); P.markCyl = +$('auMark').value || 1; orders(); }
      save(); restart(); info();
      if (usesMark(cur()) && (P.ref !== ref0 || P.ch !== ch0)) apply();   // the mark needs its channel on and scaled, Apply alone would leave it dark
    };
    $('auScheme').addEventListener('change', (e) => {
      const m = /^(\d+)-(\d+)$/.exec(e.target.value);
      if (m) { $('auTeeth').value = m[1]; $('auMiss').value = m[2]; rd(); }
      e.target.value = '';
    });
    for (const id of ['auTeeth', 'auMiss', 'auCyl', 'auInj', 'auCh', 'auVolt', 'auRear', 'auRef', 'auOrder', 'auMark', 'auPerV', 'auZero']) if ($(id)) $(id).addEventListener('change', rd);
    $('auApply').addEventListener('click', apply);
    const tb = $('bAuto');
    if (tb) tb.addEventListener('click', openPanel);
    info();
  }

  function openPanel() {
    const app = $('app'); if (app) app.classList.remove('nopanel');
    const g = document.querySelector('[data-grp="au"]');
    if (g) { g.classList.remove('collapsed'); if (g.scrollIntoView) g.scrollIntoView({ block: 'start' }); }
    window.dispatchEvent(new Event('resize'));
  }

  function info() {
    const t = cur();
    $('auHint').textContent = t.hint;
    $('auNorm').textContent = 'Норма: ' + t.norm;
    $('auTwo').hidden = t.an !== 'crank' && t.an !== 'crankcam' && t.an !== 'balance';
    $('auScaleW').hidden = t.an !== 'pressure';
    const cyls = hasCyls(t);
    $('auCylW').hidden = !cyls;
    if ($('auRefW')) { $('auRefW').hidden = !cyls; $('auOrderW').hidden = !cyls || P.ref === 'none'; }
    if ($('auInjW')) $('auInjW').hidden = t.an !== 'injector';
    if ($('auVoltW')) $('auVoltW').hidden = !t.v24;
    if ($('auRearW')) $('auRearW').hidden = t.an !== 'lambda';
    $('auChW').hidden = twoCh(t) || t.an === 'canpreset' || t.an === 'ignhelper';
  }

  function apply() {
    const t = cur();
    if (!host) return;
    const v = host.view && host.view();
    if (v && v.rec) { restart(); return; }             // setting a scope mid-recording would end or spoil the recording
    if (t.an === 'canpreset' && host.canPreset) host.canPreset(); else if (host.apply) host.apply(withProbe(withMark(toChan(forProfile(t, P.volt), P.ch), P.ch, usesMark(t) ? P.ref : 'none', v && v.ch.map((c) => c.probe)), v && v.ch.map((c) => c.probe)));
    fitStart();
    if (t.an === 'ignhelper') {
      const g = document.querySelector('[data-grp="ig"]');
      if (g) g.classList.remove('collapsed');
      const on = $('ignOn'); if (on && !on.checked) { on.checked = true; on.dispatchEvent(new Event('change')); }
      if (g && g.scrollIntoView) g.scrollIntoView({ block: 'start' });
    }
    restart();
  }

  let lastOut = null;
  function out(level, text, rows) {
    lastOut = { level, text, rows };
    const k = level + text + JSON.stringify(rows);
    if (k === key) return;
    key = k;
    const v = $('auVerdict'), r = $('auRows');
    v.className = 'auv au-' + level; v.textContent = text;
    r.innerHTML = rows.map((x) => '<div class="aucell"><div class="auval">' + esc(x.value) + '<small> ' + esc(x.unit) + '</small></div><div class="aulab">' + esc(x.label) + '</div></div>').join('');
  }

  const AN_MAX = 1 << 16;   // windows over AN_MAX*64 samples go through the 64-block sums (no per-sample loop)
  /** newest `win` seconds of channel k as {x, n, fs}; the stream if there is one, else the latest frame */
  function fetchCh(k, win) {
    const st = host.stream && host.stream();
    if (st) {
      // the whole window as box means from the pyramid, <= AN_MAX points: raw 1M samples at 2.5 MS/s took
      // 100-250 ms per tick on the main thread (the roll stuttered every 0.5 s) and covered only 0.4 s of a 3 s window
      // the sample loop itself still cost 50 ms per tick on a 3 s window: raw bytes go to the worker, it averages them
      const S = st.store, N = Math.max(256, Math.ceil(win * st.fs));
      const b = Math.min(st.end, S.head);
      settling = b - S.calAt(b - 1).vbase[k] < N / 2 && b - S.tail >= N / 2;   // диапазон только что сменился: вердикт по обрывку был бы ложным
      if (settling) return null;
      const r = S.windowRaw(k, b - N, b, AN_MAX);
      if (r) return r.n >= 64 ? Object.assign(r, { fs: st.fs / r.step, clip: S.clip ? S.clip(k, r.a, b) : 0 }) : null;
      if (!buf[k]) buf[k] = new Float32Array(AN_MAX);
      const w = S.windowDecim(k, b - N, b, buf[k]);
      return w.n >= 64 ? { x: buf[k], n: w.n, a: w.a, step: w.step, fs: st.fs / w.step, clip: S.clip ? S.clip(k, w.a, b) : 0 } : null;
    }
    const d = getData && getData();
    if (!d || !(d.n >= 64)) return null;
    return { x: k ? d.b : d.a, n: d.n, fs: d.fs, clip: d.clip ? d.clip[k] : 0 };
  }

  const chOff = (k) => { const st = host.stream && host.stream(); return !!(st && st.on && !st.on[k]); };
  function tick() {
    if (!host) return;
    const now = performance.now();
    if (now - lastT < 500) return;                     // сначала таймер: offsetParent вызывает раскладку
    lastT = now;
    const rows = $('auRows');
    if (!rows || rows.offsetParent === null) return;   // панель/группа свёрнута — не считаем
    const t = cur();
    if (fit && !pend && now - fit.last >= FIT_EVERY && now - fit.t >= 300) {
      fit.last = now;
      if (!t.fit.rev && !t.fit.n) { fitStep(0); }
      const w = (t.fit.rev || t.fit.n) && worker(), c = w && fetchCh(twoCh(t) ? 0 : P.ch, fitSecs(now));
      if (c) {
        const x = c.u ? { u: c.u, step: c.step, v0: c.v0, dv: c.dv } : c.x.slice(0, c.n);
        pend = { epoch, fit: true };
        w.postMessage({ an: 'edges', x, n: c.n, fs: c.fs, opt: {}, P: {} }, [(x.u || x).buffer]);
        return;
      }
    }
    if (t.an === 'canpreset') { out('none', 'разбор кадров — в панели «Декодер» (CAN)', []); return; }
    if (t.an === 'ignhelper') { out('none', 'результаты — в панели «Зажигание» ниже', []); return; }
    if (t.an === 'balance' && P.ref === 'none') { out('none', 'балансу нужна метка: выберите её в поле «Метка»', []); return; }
    if (pend) return;                                  // the previous window is still being analysed
    const off = fitChans(t).find(chOff);
    if (off !== undefined) { out('none', 'CH' + (off + 1) + ' выключен: нажмите «Применить»', []); return; }
    const c = fetchCh(twoCh(t) ? 0 : P.ch, t.win || 0.5);
    if (!c) { out('none', settling ? 'жду данные после смены диапазона' : 'нет данных (запустите сбор)', []); return; }
    const mark = usesMark(t) ? fetchCh(1 - P.ch, t.win) : null, pm = probeMark(t) ? c.step && host.marks && host.marks(c.a, c.step, c.n) : null;
    if (probeMark(t) && !pm) { out('none', 'метке щупа нужен потоковый режим', []); return; }
    if (t.an === 'balance' && !mark && !pm) { out('none', 'нужны оба канала', []); return; }
    const c2 = twoCh(t) ? fetchCh(1, t.win) : mark;
    if (twoCh(t) && !c2) { out('none', 'нужны оба канала', []); return; }
    const w = worker();
    if (!w) { out('none', 'ошибка анализа: ' + wkErr, []); return; }
    const n = c2 ? Math.min(c.n, c2.n) : c.n, lane = (l) => (l.u ? { u: l.u, step: l.step, v0: l.v0, dv: l.dv } : l.x.slice(0, n));
    const x = lane(c), x2 = c2 ? lane(c2) : null, tr = [x, x2].filter(Boolean).map((l) => (l.u || l).buffer);
    pend = { epoch, an: t.an, clip: c.clip || (c2 && c2.clip) || 0 };
    w.postMessage({ an: t.an, x, x2, n, fs: c.fs, opt: t.opt || {}, P: { perV: P.perV, zero: P.zero, teeth: P.teeth, missing: P.missing, cyl: P.cyl, inj: P.inj, ref: P.ref, order: P.order, markCyl: P.markCyl, marks: pm } }, tr);
  }

  root.AutoPanel = Object.assign({ init(g, h) { getData = g; host = h; show(); }, tick, apply, openPanel, cylinders: () => ({ ref: P.ref, cyl: P.cyl, order: P.order, markCyl: P.markCyl }), testName: () => cur().name, verdict: () => lastOut }, api);
})(typeof window !== 'undefined' ? window : globalThis);
