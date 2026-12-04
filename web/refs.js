/* Reference waveforms: the screen of a good sensor kept in volts and seconds, laid over the live trace as a band, with the share of the
 * screen the live trace leaves it by.  A reference is the same 790 columns of (low, high) the stopped mirror uses, so it survives any
 * V/div, offset or time base; the comparison itself needs the same time window and a triggered picture, a rolling one has no fixed phase.
 * Kept in localStorage, whole list to and from a JSON file.  Refs.init(host): host = {capture() -> {cols, view, tdiv} | null,
 * title() -> name of the test, toast(text), redraw()}; view = {cw, chh, t0, span, ch: [{vdiv, offset}], color: [css], sweep}.
 * Browser: global Refs; Node: module.exports. */
(function () {
  'use strict';
  const COLS = 790, KEY = 'to1112.refs', TOL = 0.1, SLIP = 2, TICK = 1000;   // TOL divisions, SLIP columns: what a good trigger and the 8 bits move by themselves

  const volts = (d, ch) => d * ch.vdiv - ch.offset;

  /** cols of OscCore.mirrorCols -> a reference; volts are rounded to 1/500 of a division, which keeps it near 20 kB */
  function fromCols(cols, view, name, tdiv, at) {
    const ch = cols.map((a, k) => {
      if (!a) return null;
      const c = view.ch[k], q = c.vdiv / 500, lo = new Array(COLS), hi = new Array(COLS);
      const dec = Math.max(0, Math.ceil(-Math.log10(q)));
      for (let i = 0; i < COLS; i++) { lo[i] = +volts(a[2 * i], c).toFixed(dec); hi[i] = +volts(a[2 * i + 1], c).toFixed(dec); }
      return { lo, hi };
    });
    return { id: at + '-' + Math.random().toString(36).slice(2, 7), name, at, tdiv, t0: view.t0, span: view.span, sweep: !!view.sweep, ch };
  }

  /** whatever came from a file or from storage -> the references that are whole; the rest are dropped */
  function parse(o) {
    const list = Array.isArray(o) ? o : o && Array.isArray(o.refs) ? o.refs : [], out = [];
    const lane = (c) => c && Array.isArray(c.lo) && Array.isArray(c.hi) && c.lo.length === COLS && c.hi.length === COLS && c.lo.every(Number.isFinite) && c.hi.every(Number.isFinite);
    for (const r of list) {
      if (!r || !Array.isArray(r.ch) || r.ch.length !== 2 || !Number.isFinite(r.t0) || !(r.span > 0)) continue;
      if (!r.ch.some(lane) || r.ch.some((c) => c !== null && !lane(c))) continue;
      out.push({ id: String(r.id || r.at || out.length), name: String(r.name || 'эталон').slice(0, 60), at: String(r.at || ''), tdiv: +r.tdiv || 0, t0: r.t0, span: r.span, sweep: !!r.sweep, ch: r.ch });
    }
    return out;
  }

  /** lane k of a reference -> pixels of this view: {x, lo, hi} */
  function band(r, k, v) {
    const c = r.ch[k], x = new Float32Array(COLS), lo = new Float32Array(COLS), hi = new Float32Array(COLS), m = v.ch[k], ppd = v.chh / 8;
    for (let i = 0; i < COLS; i++) {
      x[i] = (r.t0 + (i + 0.5) / COLS * r.span - v.t0) / v.span * v.cw;
      lo[i] = v.chh / 2 - (c.lo[i] + m.offset) / m.vdiv * ppd;
      hi[i] = v.chh / 2 - (c.hi[i] + m.offset) / m.vdiv * ppd;
    }
    return { x, lo, hi };
  }

  const same = (r, v) => !!r.sweep && !!v.sweep && Math.abs(v.span / r.span - 1) < 0.01 && Math.abs(v.t0 - r.t0) < 0.01 * r.span;

  /** per channel the percent of columns the live trace leaves the reference in, null where one of them is absent; null if the windows differ */
  function diff(r, cols, v) {
    if (!same(r, v)) return null;
    return [0, 1].map((k) => {
      const c = r.ch[k], a = cols[k];
      if (!c || !a) return null;
      const m = v.ch[k], tol = TOL * m.vdiv;
      let out = 0;
      for (let i = 0; i < COLS; i++) {
        let lo = Infinity, hi = -Infinity;
        for (let j = Math.max(0, i - SLIP); j <= Math.min(COLS - 1, i + SLIP); j++) { if (c.lo[j] < lo) lo = c.lo[j]; if (c.hi[j] > hi) hi = c.hi[j]; }
        if (volts(a[2 * i], m) > hi + tol || volts(a[2 * i + 1], m) < lo - tol) out++;
      }
      return 100 * out / COLS;
    });
  }

  const api = { COLS, TOL, fromCols, parse, band, same, diff };
  if (typeof module !== 'undefined' && module.exports) { module.exports = api; return; }

  let host = null, list = [], shown = null, lastT = 0;
  const $ = (id) => document.getElementById(id);
  const sel = () => list.find((r) => r.id === $('refSel').value) || null;
  const info = (t) => { $('refInfo').textContent = t; };

  function store() {
    try { localStorage.setItem(KEY, JSON.stringify(list)); return true; } catch (e) { host.toast('в браузере не поместилось: сохраните эталоны в файл'); return false; }
  }
  function fill() {
    const box = $('refSel'), was = box.value;
    box.textContent = '';
    for (const r of list) { const o = document.createElement('option'); o.value = r.id; o.textContent = r.name; box.append(o); }
    if (list.some((r) => r.id === was)) box.value = was;
    const none = !list.length;
    for (const id of ['refSel', 'refShow', 'refDel', 'refOut']) $(id).disabled = none;
    $('refShow').textContent = shown ? 'Скрыть' : 'Показать';
    if (!shown) info(none ? 'Настройте проверку на заведомо хорошем датчике и нажмите «Сохранить»' : 'Выберите эталон и нажмите «Показать»');
  }
  function save() {
    const c = host.capture();
    if (!c) { host.toast('нет осциллограммы: эталон снимается с экрана Y‑T'); return; }
    const at = new Date(), hm = at.toTimeString().slice(0, 5);
    const r = fromCols(c.cols, c.view, $('refName').value.trim().slice(0, 60) || (host.title() || 'Эталон') + ' ' + hm, c.tdiv, at.toISOString());
    list.push(r); store(); fill(); $('refSel').value = r.id; $('refName').value = '';
    host.toast('эталон сохранён');
  }
  function show() {
    shown = shown ? null : sel();
    lastT = 0; fill(); host.redraw();
  }
  function del() {
    const r = sel();
    if (!r) return;
    list = list.filter((q) => q !== r);
    if (shown === r) shown = null;
    store(); fill(); host.redraw();
  }
  function toFile() {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify({ refs: list })], { type: 'application/json' }));
    a.download = 'to1112-etalon-' + new Date().toISOString().slice(0, 10) + '.json';
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  async function fromFile(f) {
    let got = [];
    try { got = parse(JSON.parse(await f.text())); } catch (e) { /* reported below */ }
    if (!got.length) { host.toast('в файле нет эталонов'); return; }
    const add = got.filter((r) => !list.some((q) => q.id === r.id));
    list = list.concat(add); store(); fill();
    host.toast('добавлено эталонов: ' + add.length);
  }

  function draw(c, v) {
    if (!shown) return;
    c.save();
    c.beginPath(); c.rect(0, 0, v.cw, v.chh); c.clip();
    for (let k = 0; k < 2; k++) {
      if (!shown.ch[k]) continue;
      const b = band(shown, k, v);
      c.beginPath();
      for (let i = 0; i < COLS; i++) c[i ? 'lineTo' : 'moveTo'](b.x[i], Math.min(b.hi[i], b.lo[i] - 1.5));
      for (let i = COLS - 1; i >= 0; i--) c.lineTo(b.x[i], b.lo[i]);
      c.closePath();
      c.fillStyle = v.color[k]; c.globalAlpha = 0.3; c.fill();
    }
    c.restore();
  }
  function tick() {
    if (!shown) return;
    const t = performance.now();
    if (t - lastT < TICK) return;
    lastT = t;
    const c = host.capture(), d = c ? diff(shown, c.cols, c.view) : null, name = shown.name + ': ';
    if (!d) { info(name + (shown.sweep ? 'сравнение идёт при той же развёртке и по триггеру' : 'снят без триггера, только наложение')); return; }
    const p = d.map((v, k) => (v === null ? '' : 'CH' + (k + 1) + ' ' + Math.round(v) + ' %')).filter(Boolean);
    info(name + (p.length ? 'вне эталона ' + p.join(', ') : 'канал эталона выключен'));
  }
  function init(h) {
    host = h;
    try { list = parse(JSON.parse(localStorage.getItem(KEY) || '[]')); } catch (e) { list = []; }
    $('refSave').onclick = save; $('refShow').onclick = show; $('refDel').onclick = del; $('refOut').onclick = toFile;
    $('refIn').onclick = () => $('refFile').click();
    $('refFile').onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) fromFile(f); };
    fill();
  }
  window.Refs = { init, draw, tick, COLS };
})();
