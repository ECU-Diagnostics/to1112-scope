/* «Анализ записи пуска» — окно разбора сохранённой записи (.to1r с сервера): обзор всей записи (min/max-огибающая, масштаб, разрывы),
 * вердикты анализаторов «Авто» по всей длине (АКБ при пуске, относительная компрессия, обороты).
 * Разбор файла — Web Worker recworker.js + to1r.js (без Worker — в этой же вкладке потоком); считает анализаторы analysis/recan.js
 * поверх analysis/auto.js и AutoPanel.judge — не дублируя их.  RecView.open({id, bin: url .to1r, ...}) вызывает recpanel.js.
 * Чистые части (fmtT, gapLines, summaryLines, listRow) — для node-тестов. */
(function (root) {
  'use strict';

  const fmtT = (s) => (s < 1 ? Math.round(s * 1000) + ' мс' : s < 100 ? s.toFixed(2).replace('.', ',') + ' с' : s.toFixed(0) + ' с');
  function fmtBytes(n) { n = +n || 0; return n < 1048576 ? Math.round(n / 1024) + ' КБ' : (n / 1048576).toFixed(n < 10485760 ? 1 : 0) + ' МБ'; }
  const p2 = (v) => (v < 10 ? '0' : '') + v;
  function dateText(unix) {
    if (!(unix > 0)) return '';
    const d = new Date(unix * 1000);
    return p2(d.getDate()) + '.' + p2(d.getMonth() + 1) + '.' + d.getFullYear() + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());
  }
  /** строка списка записей из элемента /rec/list.json */
  function listRow(f) {
    const dur = +f.duration_s;
    let t = (dateText(f.start_unix) || f.id) + ' · ' + (dur >= 10 ? Math.round(dur) : dur.toFixed(1)) + ' с · ' + fmtBytes(f.bytes) + ' · ' + (f.nch === 2 ? '2 канала' : '1 канал');
    const bad = f.n_gaps | 0;
    return { text: t, warn: bad ? 'разрывов: ' + bad : '', id: f.id };
  }
  /** разрывы записи -> [{t, text}] */
  function gapLines(bin) {
    return (bin.gaps || []).map((g) => ({ t: g.t, text: 'на ' + fmtT(g.t) + (g.lost ? ': потеряно ' + (g.lostS * 1000 < 10 ? (g.lostS * 1000).toFixed(1).replace('.', ',') : Math.round(g.lostS * 1000)) + ' мс (' + g.lost + ' отсчётов)' : ': разрыв потока (сбой чтения прибора)') }));
  }
  function summaryLines(h, bin) {
    const L = [];
    L.push('Длительность ' + fmtT(bin.duration) + ', ' + (bin.samples / 1e6).toFixed(2).replace('.', ',') + ' МОтсч, ' + (bin.nch === 2 ? '2 канала' : '1 канал') +
      (bin.srMax ? ', ' + (bin.srMax >= 1e6 ? (bin.srMax / 1e6).toFixed(2).replace('.', ',') + ' МС/с' : Math.round(bin.srMax / 1e3) + ' кС/с') : ''));
    if (h && h.pre_s > 0) L.push('Предыстория до команды «Запись»: ' + fmtT(h.pre_s) + ' (отмечена пунктиром)');
    if (bin.W < 1000) L.push('Свёртка ' + bin.W + ' бин/с — частота дискретизации записи низкая');
    if (bin.truncated) L.push('Запись слишком длинная — показан только начальный участок');
    if (bin.warning) L.push('Файл повреждён: ' + bin.warning);
    return L;
  }

  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const MAX_CAN_IDS = 40;
  /** итог декодирования -> {frames, html}: строка сводки и таблица ID */
  function canView(r, ids) {
    if (r.error) return { frames: 0, html: '<div class="hint recwarn">⚠ ' + esc(r.error) + '</div>' };
    const warn = r.warning ? '<div class="hint recwarn">⚠ ' + esc(r.warning) + '</div>' : '';
    if (!r.total) return { frames: 0, html: '<div class="hint">Кадров не найдено. Проверьте провод и канал; если скорость шины известна, выберите её вручную.</div>' + warn };
    const line = r.total + ' кадров, ID: ' + ids.length + (r.nerr ? ', ошибок: ' + r.nerr : '') + (r.bitrate ? ' · ' + r.bitrate / 1000 + ' кбит/с, ' + r.spb.toFixed(1).replace('.', ',') + ' точек/бит' : '');
    const rows = ids.slice(0, MAX_CAN_IDS).map((e) => '<tr><td>' + esc(e.id) + '</td><td>' + e.n + (e.bad ? ' <span class="recwarn">+' + e.bad + ' с ошибкой</span>' : '') + '</td><td>' + (e.period ? fmtT(e.period) : '—') + '</td><td>' + esc(e.last) + '</td></tr>').join('');
    const more = ids.length > MAX_CAN_IDS ? '<div class="hint">Показаны самые частые ' + MAX_CAN_IDS + ' ID, в файле все.</div>' : '';
    return { frames: r.total, html: '<div class="hint">' + esc(line) + '</div>' + warn + '<div class="recan-card"><table><tr><td>ID</td><td>Кадров</td><td>Период</td><td>Последние данные</td></tr>' + rows + '</table></div>' + more };
  }

  const api = { fmtT, fmtBytes, dateText, listRow, gapLines, summaryLines, canView };
  root.RecView = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof document === 'undefined' || !document.createElement) return;

  // ---------------------------------------------------------------- окно (браузер)
  const COLORS = ['#ffeb1a', '#1ae6ff'];
  const LEVEL = { ok: '#2fd16b', warn: '#ffb020', bad: '#ff4d4d', none: '#7a8591' };
  const ROLES = [['auto', 'Авто'], ['bat', 'АКБ (напряжение)'], ['cur', 'Ток стартера (клещи)'], ['crank', 'ДПКВ'], ['off', 'Не анализировать']];
  const ROLE_NAME = { bat: 'АКБ', cur: 'ток', crank: 'ДПКВ', flat: 'нет сигнала', off: 'пропущен' };
  let V = null, worker = null, canWorker = null, mods = null;

  function stored() {
    const o = { volt: 0, cyl: 4, teeth: 60, missing: 2 };
    try {
      const a = JSON.parse(localStorage.getItem('to1112.auto') || '{}');
      for (const k of ['cyl', 'teeth', 'missing']) if (a[k] > 0) o[k] = a[k];
      const r = JSON.parse(localStorage.getItem('to1112.rec') || '{}');
      if (r.volt === 12 || r.volt === 24) o.volt = r.volt;
      if (r.cyl > 0) o.cyl = r.cyl;
    } catch (e) { /* private mode */ }
    return o;
  }
  function saveOpts(o) { try { localStorage.setItem('to1112.rec', JSON.stringify({ volt: o.volt, cyl: o.cyl })); } catch (e) { /* ignore */ } }

  function build() {
    const el = document.createElement('div');
    el.className = 'recan';
    el.innerHTML = '<div class="recan-box"><div class="recan-head"><b id="raTitle"></b><button id="raClose" class="big" title="Закрыть (Esc)">✕ Закрыть</button></div>' +
      '<div id="raProg" class="hint"></div><div id="raBody" hidden>' +
      '<div id="raSum" class="hint"></div><div id="raCv"></div><div id="raInfo" class="hint recan-info">Колесо — масштаб, перетаскивание — сдвиг, двойной щелчок — вся запись</div>' +
      '<div id="raGaps" class="hint recwarn"></div>' +
      '<div class="recan-ctl"><label>Бортсеть <select id="raVolt"><option value="0">авто</option><option value="12">12 В</option><option value="24">24 В</option></select></label>' +
      '<label>Цилиндров <select id="raCyl"></select></label><span id="raRoles"></span><button id="raRun" class="big">Пересчитать</button></div>' +
      '<div id="raRes"></div>' +
      '<div class="recan-ctl"><b>CAN</b><label>Провод <select id="raCanSrc"><option value="0h">CH1: CAN-H</option><option value="0l">CH1: CAN-L</option><option value="1h">CH2: CAN-H</option><option value="1l">CH2: CAN-L</option><option value="diff">CH1 − CH2</option></select></label>' +
      '<label>Скорость <select id="raCanRate"><option value="0">авто</option><option value="125000">125 кбит/с</option><option value="250000">250 кбит/с</option><option value="500000">500 кбит/с</option><option value="1000000">1 Мбит/с</option></select></label>' +
      '<button id="raCanRun" class="big">Декодировать CAN</button><a id="raCanCsv" href="#" hidden>Кадры .csv</a></div>' +
      '<div id="raCanRes"></div></div></div>';
    document.body.appendChild(el);
    return el;
  }

  function close() {
    if (worker) { try { worker.terminate(); } catch (e) { /* ignore */ } worker = null; }
    stopCan();
    if (V && V.el) V.el.remove();
    V = null;
    document.removeEventListener('keydown', onKey);
  }
  function onKey(e) { if (e.key === 'Escape') close(); }

  function stopCan() {
    if (canWorker) { try { canWorker.terminate(); } catch (e) { /* ignore */ } canWorker = null; }
    if (V && V.canUrl) { URL.revokeObjectURL(V.canUrl); V.canUrl = ''; }
  }

  /** декодировать CAN из файла записи в отдельном Worker и показать итог */
  function runCan(item) {
    const { q } = V, my = V, res = q('raCanRes'), link = q('raCanCsv'), btn = q('raCanRun'), src = q('raCanSrc').value;
    stopCan();
    link.hidden = true; btn.disabled = true; res.innerHTML = '';
    const end = (html) => { stopCan(); btn.disabled = false; res.innerHTML = html; };
    let w;
    try { w = new Worker('reccanworker.js', { type: 'module' }); } catch (e) { end('<div class="hint recwarn">⚠ Браузер не запускает декодер: ' + esc(e.message || e) + '</div>'); return; }
    canWorker = w;
    w.onerror = (e) => { if (V === my) end('<div class="hint recwarn">⚠ Декодер упал: ' + esc(e.message || 'ошибка') + '</div>'); };
    w.onmessage = (e) => {
      const m = e.data || {};
      if (V !== my) return;
      if (m.type === 'progress') { res.textContent = 'Декодирование ' + fmtBytes(m.done) + (m.total ? ' из ' + fmtBytes(m.total) : '') + '…'; return; }
      if (m.type === 'error') { end('<div class="hint recwarn">⚠ ' + esc(m.msg) + '</div>'); return; }
      const v = canView(m.res, m.ids);
      end(v.html);
      if (v.frames) {
        my.canUrl = URL.createObjectURL(new Blob([m.csv], { type: 'text/csv' }));
        link.href = my.canUrl; link.download = (item.id || 'rec') + '-can.csv'; link.hidden = false;
      }
    };
    w.postMessage({ url: new URL(item.bin || '/rec/' + item.id + '.to1r', location.href).href, ch: src === '1h' || src === '1l' ? 1 : 0, source: src === 'diff' ? 'diff' : src[1], bitrate: +q('raCanRate').value });
  }

  /** скачать и свернуть запись: Worker, а без него — тем же кодом в этой вкладке */
  function loadRec(url, onProg) {
    const abs = new URL(url, location.href).href, W = 10000;
    const direct = () => root.To1r.load(abs, { W, onProgress: onProg });
    return new Promise((res, rej) => {
      let w = null, fell = false;
      const fall = () => { if (fell) return; fell = true; if (w) { try { w.terminate(); } catch (e) { /* ignore */ } } if (worker === w) worker = null; direct().then(res, rej); };
      try { w = new Worker('recworker.js'); } catch (e) { return fall(); }
      worker = w;
      w.onmessage = (e) => {
        const m = e.data;
        if (m.type === 'progress') onProg(m.done, m.total);
        else if (m.type === 'done') { w.terminate(); if (worker === w) worker = null; res({ header: m.header, bin: m.bin, bytes: m.bytes }); }
        else if (m.type === 'error') { w.terminate(); if (worker === w) worker = null; fell = true; rej(new Error(m.msg)); }
      };
      w.onerror = () => fall();   // скрипт воркера не загрузился/не поддерживается
      w.postMessage({ url: abs, W });
    });
  }

  function open(item) {
    if (V) close();
    if (!root.To1r) return;
    const el = build(), q = (id) => el.querySelector('#' + id);
    V = { el, q, bin: null, header: null, an: null, x0: 0, x1: 1, opts: stored(), roles: [], cv: [], drag: null };
    q('raTitle').textContent = 'Анализ записи · ' + (dateText(item.start_unix) || item.id);
    q('raClose').addEventListener('click', close);
    q('raCanRun').addEventListener('click', () => runCan(item));
    el.addEventListener('mousedown', (e) => { if (e.target === el) close(); });
    document.addEventListener('keydown', onKey);
    const prog = q('raProg'), my = V;
    prog.textContent = 'Загрузка…';
    loadRec(item.bin || '/rec/' + item.id + '.to1r', (d, t) => { prog.textContent = 'Загрузка ' + fmtBytes(d) + (t ? ' из ' + fmtBytes(t) : '') + '…'; })
      .then((r) => {
        if (V !== my) return;
        my.bin = r.bin; my.header = r.header; my.x1 = r.bin.n;
        prog.textContent = '';
        return (mods ? Promise.resolve(mods) : Promise.all([import('./analysis/recan.js'), import('./analysis/auto.js')])).then((m) => {
          mods = m;
          if (V !== my) return;
          q('raBody').hidden = false;
          setup();
          return run();
        });
      })
      .catch((e) => { if (V === my) prog.textContent = '⚠ Не удалось открыть запись: ' + (e.message || e); });
  }

  function setup() {
    const { q, bin } = V;
    q('raSum').innerHTML = summaryLines(V.header, bin).map(esc).join('<br>');
    const gl = gapLines(bin);
    q('raGaps').innerHTML = gl.length ? '⚠ Разрывы записи (' + gl.length + '): ' + gl.slice(0, 8).map((g) => esc(g.text)).join('; ') + (gl.length > 8 ? '; …' : '') + '. На графике отмечены красным; числа рядом с ними могут быть неполными.' : '';
    q('raVolt').value = String(V.opts.volt);
    q('raCyl').innerHTML = [3, 4, 5, 6, 8, 10, 12].map((c) => '<option value="' + c + '">' + c + '</option>').join('');
    q('raCyl').value = String(V.opts.cyl);
    q('raRoles').innerHTML = Array.from({ length: bin.nch }, (_, k) => '<label>CH' + (k + 1) + ' <select data-ch="' + k + '">' + ROLES.map((r) => '<option value="' + r[0] + '">' + r[1] + '</option>').join('') + '</select></label>').join(' ');
    q('raRun').addEventListener('click', () => run());
    const cvs = q('raCv');
    cvs.innerHTML = Array.from({ length: bin.nch }, (_, k) => '<canvas class="recan-cv" data-ch="' + k + '"></canvas>').join('');
    V.cv = Array.from(cvs.querySelectorAll('canvas'));
    for (const c of V.cv) {
      c.addEventListener('wheel', onWheel, { passive: false });
      c.addEventListener('pointerdown', onDown);
      c.addEventListener('pointermove', onMove);
      c.addEventListener('pointerup', onUp);
      c.addEventListener('pointercancel', onUp);
      c.addEventListener('dblclick', () => { V.x0 = 0; V.x1 = V.bin.n; draw(); });
    }
    root.addEventListener('resize', draw);
    draw();
  }

  async function run() {
    const my = V, { q } = V;
    my.opts.volt = +q('raVolt').value; my.opts.cyl = +q('raCyl').value;
    saveOpts(my.opts);
    my.opts.roles = Array.from(q('raRoles').querySelectorAll('select')).map((s) => s.value);
    const res = q('raRes');
    res.innerHTML = '<div class="hint">Считаю…</div>';
    try {
      if (!mods) mods = await Promise.all([import('./analysis/recan.js'), import('./analysis/auto.js')]);
      if (V !== my) return;
      if (!root.AutoPanel || !root.AutoPanel.judge) throw new Error('нет AutoPanel.judge');
      await new Promise((r) => setTimeout(r, 0));   // дать перерисовать «Считаю…»
      my.an = mods[0].analyzeRecord(my.bin, my.opts, { auto: mods[1], judge: root.AutoPanel.judge });
    } catch (e) {
      my.an = null; res.innerHTML = '<div class="hint recwarn">⚠ Анализ не выполнен: ' + esc(e.message || e) + '</div>'; draw(); return;
    }
    // определённые роли показываем в списках (Авто остаётся «Авто», подсказка рядом)
    q('raRoles').querySelectorAll('select').forEach((s) => { const r = my.an.roles[+s.dataset.ch]; if (r) s.options[0].textContent = 'Авто (' + (ROLE_NAME[r.auto] || r.auto) + ')'; });
    renderResults();
    draw();
  }

  function renderResults() {
    const a = V.an, res = V.q('raRes');
    let h = '<div class="hint">Бортсеть ' + a.volt + ' В' + (a.window ? ' · прокрутка стартером ' + fmtT(a.window[0]) + ' … ' + fmtT(a.window[1]) + ' (на графике оранжевым)' : '') + '</div>';
    if (!a.results.length) h += '<div class="hint">Подходящих проверок не нашлось: нужен канал с напряжением АКБ, токовыми клещами стартера или ДПКВ. Назначьте роль каналу вручную.</div>';
    for (const r of a.results) {
      h += '<div class="recan-card" style="border-left-color:' + LEVEL[r.level] + '"><div class="recan-ct"><b>' + esc(r.title) + '</b> <span style="color:' + LEVEL[r.level] + '">' + esc(r.text) + '</span></div>' +
        '<table>' + r.rows.map((x) => '<tr><td>' + esc(x.label) + '</td><td>' + esc(x.value) + (x.unit ? ' ' + esc(x.unit) : '') + '</td></tr>').join('') + '</table>' +
        (r.note ? '<div class="hint recwarn">⚠ ' + esc(r.note) + '</div>' : '') + '</div>';
    }
    res.innerHTML = h;
  }

  // ---- рисование
  function draw() {
    if (!V || !V.bin) return;
    const bin = V.bin, W = bin.W, E = mods && mods[0];
    V.cv.forEach((cv, k) => {
      const dpr = root.devicePixelRatio || 1, w = Math.max(100, cv.clientWidth), h = 150;
      if (cv.width !== Math.round(w * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
      const g = cv.getContext('2d');
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.fillStyle = '#0a0c0f'; g.fillRect(0, 0, w, h);
      const i0 = Math.max(0, Math.floor(V.x0)), i1 = Math.min(bin.n, Math.ceil(V.x1)), span = Math.max(1, V.x1 - V.x0);
      const X = (i) => (i - V.x0) / span * w;
      let lo = Infinity, hi = -Infinity;
      const px = Math.floor(w), env = E ? E.envelope(bin.min[k], bin.max[k], i0, i1, px) : null;
      if (!env) return;
      for (let p = 0; p < px; p++) { if (env.lo[p] < lo) lo = env.lo[p]; if (env.hi[p] > hi) hi = env.hi[p]; }
      if (!(hi > lo)) { lo -= 1; hi += 1; }
      const m = 0.08 * (hi - lo); lo -= m; hi += m;
      const Y = (v) => h - 14 - (v - lo) / (hi - lo) * (h - 22);
      // сетка по значению
      g.font = '10px sans-serif'; g.fillStyle = '#7a8591'; g.strokeStyle = '#1b2129'; g.lineWidth = 1;
      const st = niceStep((hi - lo) / 4);
      for (let v = Math.ceil(lo / st) * st; v < hi; v += st) { const y = Math.round(Y(v)) + 0.5; g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke(); g.fillText(+v.toFixed(3) + ' В', 3, y - 2); }
      // окно прокрутки
      if (V.an && V.an.window) { g.fillStyle = 'rgba(255,159,26,0.12)'; const a = X(V.an.window[0] * W), b = X(V.an.window[1] * W); g.fillRect(a, 0, b - a, h); }
      // огибающая
      g.fillStyle = COLORS[k];
      for (let p = 0; p < px; p++) { if (!isFinite(env.lo[p])) continue; const y1 = Y(env.hi[p]), y2 = Y(env.lo[p]); g.fillRect(p, y1, 1, Math.max(1, y2 - y1)); }
      // дыры (заполненные удержанием бины) и разрывы
      g.fillStyle = 'rgba(255,77,77,0.18)';
      for (const [a, b] of bin.holes) { if (b < V.x0 || a > V.x1) continue; g.fillRect(X(a), 0, Math.max(2, X(b) - X(a)), h); }
      g.strokeStyle = '#ff4d4d';
      for (const gp of bin.gaps) { const x = X(gp.t * W); if (x < 0 || x > w) continue; g.beginPath(); g.moveTo(x + 0.5, 0); g.lineTo(x + 0.5, h - 14); g.stroke(); }
      // старт записи (после предыстории)
      const pre = V.header && V.header.pre_s;
      if (pre > 0) { const x = X(pre * W); g.strokeStyle = '#8899aa'; g.setLineDash([4, 3]); g.beginPath(); g.moveTo(x + 0.5, 0); g.lineTo(x + 0.5, h - 14); g.stroke(); g.setLineDash([]); g.fillStyle = '#8899aa'; g.fillText('команда', x + 3, 11); }
      // результаты анализа на своём канале
      for (const r of V.an ? V.an.results : []) {
        if (r.ch !== k) continue;
        if (r.mark) { const x = X(r.mark.t * W); g.fillStyle = LEVEL[r.level]; g.fillRect(x - 1, 0, 2, h - 14); g.fillText(r.mark.label, Math.min(w - 60, x + 4), 24); }
        if (r.humps) { g.fillStyle = LEVEL[r.level]; for (const hp of r.humps) { const x = X(hp.t * W); if (x >= 0 && x <= w) { g.fillRect(x - 1, h - 14, 2, 6); } } }
      }
      // ось времени и подпись
      g.fillStyle = '#7a8591'; g.fillText('CH' + (k + 1) + (V.an && V.an.roles[k] ? ' · ' + (ROLE_NAME[V.an.roles[k].role] || '') : ''), w - 90, 11);
      const ts = niceStep(span / W / 6);
      for (let t = Math.ceil(V.x0 / W / ts) * ts; t * W < V.x1; t += ts) { const x = X(t * W); g.fillRect(Math.round(x), h - 14, 1, 4); g.fillText(fmtT(t), x + 2, h - 3); }
    });
  }
  function niceStep(raw) {
    if (!(raw > 0)) return 1;
    const e = Math.pow(10, Math.floor(Math.log10(raw))), f = raw / e;
    return (f < 1.5 ? 1 : f < 3.5 ? 2 : f < 7.5 ? 5 : 10) * e;
  }

  function clampView() {
    const n = V.bin.n, minSpan = Math.min(n, 50);
    let s = Math.min(n, Math.max(minSpan, V.x1 - V.x0));
    if (V.x0 < 0) V.x0 = 0;
    if (V.x0 + s > n) V.x0 = n - s;
    V.x1 = V.x0 + s;
  }
  function onWheel(e) {
    e.preventDefault();
    const r = e.currentTarget.getBoundingClientRect(), f = (e.clientX - r.left) / r.width, c = V.x0 + f * (V.x1 - V.x0);
    const k = e.deltaY < 0 ? 0.8 : 1.25;
    V.x0 = c - (c - V.x0) * k; V.x1 = c + (V.x1 - c) * k;
    clampView(); draw();
  }
  function onDown(e) { V.drag = { x: e.clientX, x0: V.x0, x1: V.x1 }; try { e.currentTarget.setPointerCapture(e.pointerId); } catch (er) { /* ignore */ } }
  function onUp() { V.drag = null; }
  function onMove(e) {
    const cv = e.currentTarget, r = cv.getBoundingClientRect();
    if (V.drag) {
      const d = (e.clientX - V.drag.x) / r.width * (V.drag.x1 - V.drag.x0);
      V.x0 = V.drag.x0 - d; V.x1 = V.drag.x1 - d; clampView(); draw();
    }
    const i = Math.min(V.bin.n - 1, Math.max(0, Math.floor(V.x0 + (e.clientX - r.left) / r.width * (V.x1 - V.x0))));
    const vals = V.bin.mean.map((m, k) => 'CH' + (k + 1) + ' ' + m[i].toFixed(2).replace('.', ',') + ' В (' + V.bin.min[k][i].toFixed(2).replace('.', ',') + '…' + V.bin.max[k][i].toFixed(2).replace('.', ',') + ')').join(' · ');
    V.q('raInfo').textContent = 't = ' + fmtT(i / V.bin.W) + ' · ' + vals + ((V.bin.holes || []).some(([a, b]) => i >= a && i < b) ? ' · РАЗРЫВ (данных нет)' : '');
  }

  api.open = open; api.close = close;
})(typeof window !== 'undefined' ? window : globalThis);
