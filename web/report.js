/* Diagnostic report: every press of «В отчёт» keeps the screen, the verdict and the table of the current test; «Отчёт» opens them as a
 * printable page, a PDF is the browser's own print dialog.  Pictures stay in memory only, a closed tab loses the report.
 * Report.init(host): host = {image() -> data URL, title(), verdict() -> {level, text, rows} | null, settings(), toast(text)}.
 * Browser: global Report; Node: module.exports. */
(function () {
  'use strict';
  const BRAND = 'to1112-scope', LEVEL = { ok: 'норма', warn: 'внимание', bad: 'неисправность', none: '' };
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const CSS = 'body{font:14px/1.4 sans-serif;color:#111;margin:18px}h1{font-size:20px;margin:0}.sub{color:#555;margin:2px 0 16px}'
    + '.it{break-inside:avoid;page-break-inside:avoid;margin:0 0 22px}h2{font-size:16px;margin:0 0 4px}.t{color:#555;font-weight:normal;font-size:13px}'
    + '.v{padding:6px 8px;margin:4px 0;border-left:4px solid #999}.ok{border-color:#2a9d4a}.warn{border-color:#e0a000}.bad{border-color:#d33}'
    + 'img{width:100%;display:block;margin:6px 0}table{border-collapse:collapse}td{padding:2px 14px 2px 0;border-bottom:1px solid #ddd}';

  /** meta = {car, date}; items = [{title, time, settings, level, text, rows, image}] -> a whole HTML page; everything but the data URL of a picture is escaped */
  function buildHtml(meta, items) {
    const one = (t) => {
      const rows = (t.rows || []).map((r) => '<tr><td>' + esc(r.label) + '</td><td>' + esc(r.value) + ' ' + esc(r.unit) + '</td></tr>').join('');
      const lvl = t.level in LEVEL ? t.level : 'none', word = LEVEL[lvl];
      return '<section class="it"><h2>' + esc(t.title) + ' <span class="t">' + esc(t.time) + ' · ' + esc(t.settings) + '</span></h2>'
        + (t.text ? '<div class="v ' + lvl + '">' + (word ? '<b>' + word + ':</b> ' : '') + esc(t.text) + '</div>' : '')
        + (/^data:image\/(jpeg|png);base64,/.test(t.image || '') ? '<img alt="" src="' + esc(t.image) + '">' : '')
        + (rows ? '<table>' + rows + '</table>' : '') + '</section>';
    };
    return '<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>Отчёт ' + esc(meta.date) + '</title><style>' + CSS + '</style></head><body>'
      + '<h1>Отчёт диагностики</h1><div class="sub">' + esc(BRAND) + ' · ' + esc(meta.date) + (meta.car ? ' · ' + esc(meta.car) : '') + '</div>'
      + items.map(one).join('') + '</body></html>';
  }

  const api = { buildHtml, esc };
  if (typeof module !== 'undefined' && module.exports) { module.exports = api; return; }

  let host = null, items = [];
  const label = () => { for (const b of document.querySelectorAll('.repOpen')) b.textContent = items.length ? 'Отчёт (' + items.length + ')' : 'Отчёт'; };
  function add() {
    let image = '';
    try { image = host.image(); } catch (e) { host.toast('не удалось снять экран'); return; }
    const v = host.verdict() || {};
    items.push({ title: host.title(), time: new Date().toTimeString().slice(0, 8), settings: host.settings(), level: v.level, text: v.text, rows: v.rows, image });
    label(); host.toast('в отчёте записей: ' + items.length);
  }
  function open() {
    if (!items.length) { host.toast('отчёт пуст: нажмите «В отчёт»'); return; }
    const w = window.open('', '_blank');
    if (!w) { host.toast('браузер закрыл окно отчёта: разрешите всплывающие окна'); return; }
    w.document.write(buildHtml({ car: document.getElementById('repCar').value.trim(), date: new Date().toLocaleDateString('ru-RU') }, items));
    w.document.close();
    w.addEventListener('load', () => w.print(), { once: true });
  }
  function init(h) {
    host = h;
    for (const b of document.querySelectorAll('.repAdd')) b.onclick = add;
    for (const b of document.querySelectorAll('.repOpen')) b.onclick = open;
    document.getElementById('repClr').onclick = () => { items = []; label(); host.toast('отчёт очищен'); };
  }
  window.Report = { init };
})();
