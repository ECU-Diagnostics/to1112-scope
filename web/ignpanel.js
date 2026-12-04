/* Ignition helper panel (secondary ignition through an inductive / capacitive pickup), stream mode only.
 * Every ~0.5 s the newest second of the chosen channel goes to analysis/autoworker.js; the table shows the newest spark events:
 * firing voltage, burn time / voltage, coil rings, RPM.  Click a row -> jump to it.  With a cycle mark set in «Авто» the other
 * channel numbers the sparks: one table row per cylinder in firing order, a parade or raster plot of their mean waveforms.
 * IgnPanel.init(host): host = {stream() -> {store, fs, end} | null, jump(idx0, idx1)}; IgnPanel.tick() from the render loop. */
(function () {
  'use strict';
  const P = { on: false, ch: 0, pol: 'auto', spr: 0.5, thr: 0, view: 'parade' };
  const WIN = 1, MAX = 1 << 19;    // s, points: a whole second holds several cycles even at idle
  try { Object.assign(P, JSON.parse(localStorage.getItem('to1112.ign') || '{}')); } catch (e) { /* private mode */ }
  let host = null, lastT = 0, key = '', wk = null, wkErr = '', pend = null, last = null;
  const $ = (id) => document.getElementById(id);
  const save = () => { try { localStorage.setItem('to1112.ign', JSON.stringify(P)); } catch (e) { /* ignore */ } };
  const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
  const f = (v, d) => (isFinite(v) ? v.toFixed(d) : '—');

  function show() {
    const on = (id, ev, fn) => { const el = $(id); if (el) el.addEventListener(ev, fn); };
    const set = (id, v) => { const el = $(id); if (el) { if (el.type === 'checkbox') el.checked = !!v; else el.value = String(v); } };
    set('ignOn', P.on); set('ignCh', P.ch); set('ignPol', P.pol); set('ignSpr', P.spr); set('ignThr', P.thr); set('ignView', P.view);
    const read = () => {
      P.on = $('ignOn').checked; P.ch = +$('ignCh').value; P.pol = $('ignPol').value; P.spr = +$('ignSpr').value; P.thr = Math.max(0, +$('ignThr').value || 0); P.view = $('ignView').value;
      save(); lastT = 0; key = ''; plot(last);
    };
    for (const id of ['ignOn', 'ignCh', 'ignPol', 'ignSpr', 'ignThr', 'ignView']) on(id, 'change', read);
    on('ignTbl', 'click', (e) => {
      const r = e.target.closest('tr[data-i0]');
      if (r && host) host.jump(+r.dataset.i0, +r.dataset.i1);
    });
  }

  function out(info, html) {
    const i = $('ignInfo'), t = $('ignTbl');
    if (i && i.textContent !== info) i.textContent = info;
    const k = info + html;
    if (t && k !== key) { key = k; t.innerHTML = html; }
  }

  // two passes over a 2^19-point buffer are too long for the frame's own thread, the trace would stutter twice a second
  function worker() {
    if (wk || wkErr) return wk;
    try { wk = new Worker('analysis/autoworker.js', { type: 'module' }); } catch (e) { wkErr = String(e.message || e); return null; }
    wk.onmessage = (e) => {
      const q = pend, m = e.data;
      pend = null;
      if (!q || !P.on) return;
      if (m.error) { out('ошибка: ' + m.error, ''); return; }
      render(m.res, q);
    };
    wk.onerror = (e) => { pend = null; wk = null; wkErr = String(e.message || 'worker'); out('ошибка: ' + wkErr, ''); };
    return wk;
  }

  /** the plot follows the settings, not the result: appearing with the first sparks it would push the table under the finger */
  function layout(on) {
    const c = $('ignPlot'), w = $('ignViewW');
    if (c && c.hidden === on) { c.hidden = !on; w.hidden = !on; }
  }

  function plot(res) {
    const c = $('ignPlot');
    if (!c || c.hidden) return;
    const dpr = window.devicePixelRatio || 1, W = c.clientWidth, H = c.clientHeight, g = c.getContext('2d');
    if (c.width !== Math.round(W * dpr)) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }
    g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
    const tr = res && res.traces;
    if (!tr) return;
    const css = getComputedStyle(document.documentElement), col = (v) => css.getPropertyValue(v).trim();
    const flag = res.verdict ? res.verdict.flag : [], m = tr.length, ras = P.view === 'raster';
    let top = 0;
    for (const t of tr) for (const v of t) if (Math.abs(v) > top) top = Math.abs(v);
    if (!(top > 0)) return;
    g.font = '11px ' + col('--font'); g.textBaseline = 'top'; g.lineWidth = 1;
    for (let s = 0; s < m; s++) {
      const bw = ras ? W : W / m, bh = ras ? H / m : H, x0 = ras ? 0 : s * bw, y0 = ras ? s * bh : 0;
      const y1 = y0 + bh * (ras ? 0.85 : 0.8), k = bh * (ras ? 0.75 : 0.72) / top, t = tr[s];
      g.strokeStyle = col('--line'); g.beginPath();
      if (ras) { g.moveTo(0, y0 + bh - 0.5); g.lineTo(W, y0 + bh - 0.5); } else if (s) { g.moveTo(x0 + 0.5, 0); g.lineTo(x0 + 0.5, H); }
      g.stroke();
      const bad = flag.includes(s);
      g.strokeStyle = col(bad ? '--stop' : '--ch1'); g.beginPath();
      for (let i = 0; i < t.length; i++) {
        const px = x0 + (i + 0.5) / t.length * bw, py = y1 - t[i] * k;
        if (i) g.lineTo(px, py); else g.moveTo(px, py);
      }
      g.stroke();
      g.fillStyle = col(bad ? '--stop' : '--text'); g.textAlign = ras ? 'right' : 'center';
      g.fillText(res.rows[s].label, ras ? W - 4 : x0 + bw / 2, y0 + 2);
    }
    g.fillStyle = col('--dim'); g.textAlign = 'left';
    g.fillText(res.ms + ' мс · верх ' + top.toFixed(2) + ' В', 4, H - 13);
  }

  function table(res) {
    let h = '<table class="ign"><tr><th>цил</th><th>Uпр, В</th><th>Uгор, В</th><th>Tгор, мс</th><th>колеб.</th><th>искр</th></tr>';
    res.rows.forEach((r, s) => {
      const bad = res.verdict.flag.includes(s) ? ' class="bad"' : '', ok = r.n > 0;
      h += '<tr' + bad + '><td>' + esc(r.label) + '</td><td>' + (ok ? f(r.peak, 2) : '—') + '</td><td>' + (ok ? f(r.burnV, 2) : '—') + '</td><td>' + (ok ? f(r.burnTime * 1e3, 2) : '—') +
        '</td><td>' + (ok ? r.rings : '—') + '</td><td>' + r.n + (r.missed ? ' / −' + r.missed : '') + '</td></tr>';
    });
    return h + '</table>';
  }

  /** q: {a0, step, end, fs, marked} of the window that was sent */
  function render(res, q) {
    const v = $('ignVerdict'), r = res.ign, t1 = q.a0 / q.fs, fsw = q.fs / q.step;
    last = res;
    plot(res);
    if (v) {
      const text = res.verdict ? res.verdict.text + (res.pair ? ' (метка раз в оборот: названа пара)' : '') : res.refErr ? 'метка не дала номеров: ' + res.refErr : q.marked ? 'жду искры' : 'без метки номеров цилиндров нет: задайте её в «Авто»';
      const cl = 'auv au-' + (res.verdict ? res.verdict.level : res.refErr ? 'warn' : 'none');
      if (v.textContent !== text) v.textContent = text;
      if (v.className !== cl) v.className = cl;
    }
    const rows = r.events.filter((e) => !e.partial).slice(-8);
    if (!rows.length) { out(r.error || 'искр не найдено', ''); return; }
    const info = (r.rpm > 0 ? 'обороты ≈ ' + Math.round(r.rpm) + ' об/мин' : 'обороты: нужны ≥ 2 искры') + ' · порог ' + f(r.thr, 2) + ' В · ' + (r.pol > 0 ? '+' : '−') + ' полярность';
    const msg = [];
    if (r.missed > 0) msg.push('пропущено искр: ' + r.missed + ' (около ' + r.missedAt.slice(0, 3).map((a) => f(a * 1e3, 0) + ' мс').join(', ') + ')');
    if (r.weak > 0) msg.push('слабых искр ниже порога: ' + r.weak);
    if (r.rejected > 0) msg.push('отброшено выбросов: ' + r.rejected);
    const info2 = msg.length ? info + ' · ' + msg.join(' · ') : info;
    if (res.rows) { out(info2, table(res)); return; }
    let h = '<table class="ign"><tr><th>t, мс</th><th>Uпр, В</th><th>Uгор, В</th><th>Tгор, мс</th><th>колеб.</th><th>об/мин</th></tr>';
    for (const e of rows) {
      const i0 = q.a0 + e.idx * q.step, i1 = i0 + Math.round((e.burnTime + 3e-3) * q.fs);
      h += '<tr data-i0="' + i0 + '" data-i1="' + i1 + '"><td>' + f((e.idx / fsw + t1 - q.end / q.fs) * 1e3, 1) + '</td><td>' + f(e.peak, 2) + '</td><td>' + f(e.burnV, 2) +
        '</td><td>' + f(e.burnTime * 1e3, 2) + '</td><td>' + e.rings + (e.ringHz ? ' · ' + f(e.ringHz / 1e3, 1) + 'к' : '') + '</td><td>' + (e.rpm > 0 ? Math.round(e.rpm) : '—') + '</td></tr>';
    }
    out(info2, h + '</table>');
  }

  function tick() {
    if (!P.on || !host) return;
    const now = performance.now();
    if (now - lastT < 500 || pend) return;
    lastT = now;
    const st = host.stream(), cy = window.AutoPanel && AutoPanel.cylinders ? AutoPanel.cylinders() : { ref: 'none' }, want = cy.ref !== 'none';
    layout(want);
    if (!st) { out('нужен потоковый режим (медленная развёртка или «Поток»)', ''); return; }
    const S = st.store, N = Math.ceil(WIN * st.fs), b = Math.min(st.end, S.head);
    let x = S.windowRaw(P.ch, b - N, b, MAX);
    const pr = cy.ref === 'probe' && window.Probe;
    let y = x && want && !pr && st.two ? S.windowRaw(1 - P.ch, x.a, b, MAX) : null;
    if (y && y.a !== x.a) x = S.windowRaw(P.ch, y.a, b, MAX);        // the mark's scale changed later: both from the same sample
    if (!x || x.n < 64) { out('мало данных', ''); return; }
    const w = worker();
    if (!w) { out('ошибка: ' + wkErr, ''); return; }
    const lane = (l) => ({ u: l.u, step: l.step, v0: l.v0, dv: l.dv }), x1 = lane(x), x2 = y ? lane(y) : null;
    pend = { a0: x.a, step: x.step, end: b, fs: st.fs, marked: !!y || !!pr };
    w.postMessage({ an: 'parade', x: x1, x2, n: x.n, fs: st.fs / x.step, opt: { polarity: P.pol, sparksPerRev: P.spr, threshold: P.thr }, P: pr ? Object.assign({ marks: Probe.marks(x.a, x.step, x.n) }, cy) : cy }, [x1, x2].filter(Boolean).map((l) => l.u.buffer));
  }

  window.IgnPanel = { init(h) { host = h; show(); }, tick, render, layout, get active() { return P.on; } };
})();
