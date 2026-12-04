/* «Запись пуска» — запись потока на сервере (scoped), не в браузере: кнопка, таймер, объём, предупреждение о разрывах,
 * ссылки на скачивание, блокировка управления у остальных клиентов. Протокол — docs/API.md, раздел «Recording».
 * RecPanel.init({send, toast, host, live}): host — контейнер (#recBox); send(obj) -> WS; live() -> true при работе с сервером (не мок).
 * RecPanel.onMessage(m) — вызывать на каждое текстовое сообщение сервера (hello / status / rec / error).
 * Чистые части (reduce, view, fmtBytes, fmtDur, gapText) — для node-тестов. Скачивание: .to1r — как есть, .csv — вольты (формат в docs/API.md).
 * Список сохранённых записей (/rec/list.json) и кнопка «Анализ» — окно разбора в recview.js (to1r.js + analysis/recan.js). */
(function (root) {
  'use strict';

  function fmtBytes(n) {
    n = +n || 0;
    if (n < 1024) return n + ' Б';
    if (n < 1048576) return (n / 1024).toFixed(0) + ' КБ';
    if (n < 1073741824) return (n / 1048576).toFixed(n < 10485760 ? 1 : 0) + ' МБ';
    return (n / 1073741824).toFixed(2) + ' ГБ';
  }
  function fmtDur(s) {
    s = Math.max(0, +s || 0);
    return s < 10 ? s.toFixed(1) + ' с' : Math.round(s) + ' с';
  }
  // «потеряно N отсчётов (≈ X мс) в M местах» — по числу потерянных отсчётов и частоте дискретизации (sr: S/s, может быть неизвестна)
  function gapText(gaps, lost, sr) {
    gaps = gaps | 0;
    if (!gaps) return '';
    let t = 'разрывов: ' + gaps;
    if (lost > 0 && sr > 0) t += ', потеряно ≈ ' + (lost / sr * 1000 < 10 ? (lost / sr * 1000).toFixed(1) : Math.round(lost / sr * 1000)) + ' мс';
    else if (lost > 0) t += ', потеряно ' + lost + ' отсчётов';
    return t;
  }
  const END = { stop: 'остановлена', time: 'достигнут лимит времени', size: 'достигнут лимит объёма', run_stop: 'остановлена кнопкой STOP',
    mode: 'прибор вышел из потокового режима', shutdown: 'сервер остановлен', stop_other: 'остановлена другим клиентом' };

  function initial() { return { cid: null, rec: { on: false }, last: null, err: null, fileErr: null, lockHit: 0 }; }

  // состояние ← сообщение сервера (мутирует и возвращает st)
  function reduce(st, m) {
    if (!m || typeof m !== 'object') return st;
    switch (m.type) {
      case 'hello': st.cid = m.cid; break;
      case 'status':
        st.rec = m.rec && typeof m.rec === 'object' ? m.rec : { on: false };
        if (m.rec_last) st.last = m.rec_last;
        st.fileErr = m.rec_file_err || null;
        break;
      case 'rec':
        if (m.ev === 'start') { st.rec = { on: true, id: m.id, owner: m.owner, max_s: m.max_s, elapsed_s: 0, samples: 0, bytes: 0, gaps: 0, lost: 0 }; st.err = null; st.last = null; }
        else if (m.ev === 'stop') { st.rec = { on: false }; st.stopped = m; }
        else if (m.ev === 'saved') { st.last = m.rec; st.err = null; }
        else if (m.ev === 'error') { st.err = m.msg || 'запись не сохранена'; }
        break;
      case 'error':
        if (m.code === 'rec_locked') st.lockHit++;
        break;
    }
    return st;
  }

  // что показать: mode idle | own (мы владелец) | foreign (пишет другой клиент)
  function view(st, opt) {
    opt = opt || {};
    const r = st.rec || { on: false };
    const v = { mode: 'idle', btn: '● Запись пуска', btnDisabled: !!opt.disabled, line: '', warn: '', lock: '', links: null, err: st.err || st.fileErr || '' };
    if (r.on) {
      v.mode = st.cid != null && r.owner === st.cid ? 'own' : 'foreign';
      v.btn = '■ Остановить запись';
      v.btnDisabled = false;
      v.line = fmtDur(r.elapsed_s) + ' из ' + fmtDur(r.max_s) + ' · ' + fmtBytes(r.bytes) + ' · ' + ((r.samples || 0) / 1e6).toFixed(2) + ' МОтсч';
      v.warn = gapText(r.gaps, r.lost, opt.sr);
      v.lock = v.mode === 'foreign' ? 'Идёт запись (клиент #' + r.owner + '): управление заблокировано. Остановить может любой клиент.'
        : 'Идёт запись: другие клиенты не могут менять настройки.';
      return v;
    }
    const l = st.last;
    if (l && l.id && !l.error) {
      v.line = 'Сохранено: ' + fmtDur(l.duration_s) + ' · ' + fmtBytes(l.file_bytes) + ' · ' + (END[l.end_reason] || l.end_reason || '');
      v.warn = gapText(l.n_gaps, l.lost_samples, opt.sr);
      v.links = { bin: l.bin, csv: l.csv, id: l.id };
    } else if (st.stopped && !st.err) v.line = 'Остановлено, файл записывается…';
    return v;
  }

  // ---------------------------------------------------------------- DOM
  const FULL_HINT = 'CSV со всеми точками: десятки байт на отсчёт, запись на 30 с займёт около гигабайта, таблицы его не откроют';
  const fullCsv = (csv) => csv.replace(/\.csv$/, '.full.csv');
  const st = initial();
  let host = null, api = null, els = null;

  function render() {
    if (!els) return;
    const live = !api.live || api.live();
    const v = view(st, { disabled: !live, sr: api.sr && api.sr() });
    els.box.dataset.mode = v.mode;
    els.btn.textContent = v.btn;
    els.btn.disabled = v.btnDisabled;
    els.btn.title = live ? 'Сервер пишет оба канала потока на диск, даже если браузер отключится. 3–60 с, предыстория 1 с.' : 'Запись доступна только при подключении к серверу (не в демо-режиме)';
    els.line.textContent = v.line;
    els.warn.textContent = v.warn ? '⚠ ' + v.warn + ' — на графике и в файле место помечено' : '';
    els.warn.hidden = !v.warn;
    els.lock.textContent = v.lock; els.lock.hidden = !v.lock;
    els.err.textContent = v.err ? '⚠ ' + v.err : ''; els.err.hidden = !v.err;
    els.links.hidden = !v.links;
    if (v.links) { els.bin.href = v.links.bin; els.csv.href = v.links.csv; els.bin.download = v.links.id + '.to1r'; els.csv.download = v.links.id + '.csv'; els.full.href = fullCsv(v.links.csv); els.full.download = v.links.id + '.full.csv'; }
    els.len.disabled = st.rec.on;
  }

  function build() {
    host.innerHTML = '<div class="row"><button id="recBtn" class="big recbtn"></button></div>' +
      '<div class="row"><label>Длина</label><select id="recLen" title="Максимальная длина записи"><option value="10">10 с</option><option value="30">30 с</option><option value="60" selected>60 с</option></select></div>' +
      '<div class="row hint" id="recLine"></div><div class="row hint recwarn" id="recWarn" hidden></div><div class="row hint reclock" id="recLock" hidden></div>' +
      '<div class="row hint recwarn" id="recErr" hidden></div>' +
      '<div class="row" id="recLinks" hidden><a id="recBin" href="#">.to1r</a> · <a id="recCsv" href="#" title="Для таблиц: до 100 тысяч строк, среднее и мин/макс">.csv</a> · <a id="recFull" href="#" title="' + FULL_HINT + '">все точки</a> · <button id="recAnLast" title="Разобрать эту запись: просадка АКБ, компрессия, обороты">Анализ</button></div>' +
      '<div class="row"><button id="recListBtn" title="Записи, сохранённые на сервере">Сохранённые записи ▾</button></div><div id="recList" hidden></div>';
    const q = (id) => host.querySelector('#' + id);
    els = { box: host, btn: q('recBtn'), len: q('recLen'), line: q('recLine'), warn: q('recWarn'), lock: q('recLock'), err: q('recErr'), links: q('recLinks'), bin: q('recBin'), csv: q('recCsv'), full: q('recFull'), anLast: q('recAnLast'), listBtn: q('recListBtn'), list: q('recList') };
    els.anLast.addEventListener('click', () => { if (st.last && window.RecView) RecView.open({ id: st.last.id, bin: st.last.bin, start_unix: st.last.start_unix }); });
    els.listBtn.addEventListener('click', () => { els.list.hidden = !els.list.hidden; if (!els.list.hidden) refreshList(); });
    els.btn.addEventListener('click', () => {
      if (st.rec.on) api.send({ cmd: 'rec_stop' });
      else api.send({ cmd: 'rec_start', max_s: +els.len.value || 60, pre_s: 1 });
    });
  }

  // ---- список сохранённых записей на сервере
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  function refreshList() {
    if (!els || els.list.hidden) return;
    els.list.innerHTML = '<div class="row hint">Загрузка…</div>';
    fetch('/rec/list.json').then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); }).then((j) => {
      const files = (j && j.files) || [];
      if (!files.length) { els.list.innerHTML = '<div class="row hint">Записей на сервере нет.</div>'; return; }
      els.list.innerHTML = files.map((f, i) => {
        const r = window.RecView ? RecView.listRow(f) : { text: f.id, warn: '' };
        return '<div class="row reclrow"><span>' + esc(r.text) + (r.warn ? ' <span class="recwarn">⚠ ' + esc(r.warn) + '</span>' : '') + '</span> <button data-i="' + i + '">Анализ</button> <a href="' + esc(f.csv) + '" download>.csv</a> <a href="' + esc(fullCsv(f.csv)) + '" download title="' + FULL_HINT + '">все точки</a></div>';
      }).join('');
      els.list.querySelectorAll('button[data-i]').forEach((b) => b.addEventListener('click', () => { if (window.RecView) RecView.open(files[+b.dataset.i]); }));
    }).catch(() => { els.list.innerHTML = '<div class="row hint recwarn">Список недоступен (нужно подключение к серверу).</div>'; });
  }

  function onMessage(m) {
    reduce(st, m);
    if (m && m.type === 'rec' && m.ev === 'saved') refreshList();
    if (m && m.type === 'error' && m.code === 'rec_locked' && api && api.toast) api.toast('Идёт запись пуска: управление заблокировано');
    render();
  }

  function init(o) { api = o; host = o.host; if (!host) return; build(); render(); }

  root.RecPanel = { init, onMessage, render, state: st, reduce, view, initial, fmtBytes, fmtDur, gapText };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.RecPanel;
})(typeof window !== 'undefined' ? window : globalThis);
