/* Protocol decoder panel + FFT sine metrics on top of web/analysis (ES modules, loaded lazily).
 * app.js supplies the data: AnPanel.init(getData, host) where getData() -> {a, b, n, fs, xOf(sample) -> px} | null and
 * host = {stream() -> {store, fs} | null (continuous stream), jump(idx0, idx1) (show that sample range)}.
 * CAN in stream mode is decoded continuously (decode/cancont.js) into a packet log table (filter, DBC names, CSV, click -> jump).
 * CAN in frame mode with both channels (CH1 = CAN_H, CH2 = CAN_L): every new capture goes through decode/canphys.js
 * (levels, edges, ringing, per-ID amplitude / bit clock), accumulated and shown as plain-language findings. */
(function () {
  'use strict';
  const PROTO = [
    // car buses only (I2C / SPI / 1-Wire decoders stay in analysis/decode, just not offered)
    ['off', 'выкл'], ['can', 'CAN'], ['canfd', 'CAN FD'], ['lin', 'LIN'], ['uart', 'K-Line / UART'],
  ];
  const TWO = { i2c: 'SCL=CH1, SDA=CH2', spi: 'CLK=CH1, MOSI=CH2', can: 'CAN_H=CH1 (диф: CH1−CH2)', canfd: 'CAN_H=CH1 (диф: CH1−CH2)' };
  const P = { proto: 'off', src: 0, baud: 0, canRate: 0, canFdRate: 0, canSrc: 'h', parity: 'none' };
  try { Object.assign(P, JSON.parse(localStorage.getItem('to1112.decode') || '{}')); } catch (e) { /* private mode */ }
  if (!PROTO.some(([v]) => v === P.proto)) P.proto = 'off';
  let dbText = '';
  let mods = null, loading = null, getData = null, res = null, err = '', lastT = 0, map = null, listKey = '';
  let host = null, cs = null, csKey = '', fed = 0, db = null, dbName = '', logKey = '', warn = '', cbuf = null;
  const LOGROWS = 200;
  try { const t = localStorage.getItem('to1112.dbc'); if (t) { dbName = localStorage.getItem('to1112.dbcname') || 'DBC'; dbText = t; } } catch (e) { /* ignore */ }
  let fftCache = { key: '', line: null, t: 0 }, spectrum = null;
  let agg = null, physKey = null, physLast = null, physMsg = '', physHtml = '';

  function save() { try { localStorage.setItem('to1112.decode', JSON.stringify(P)); } catch (e) { /* ignore */ } }
  function load() {
    if (mods || loading) return loading;
    loading = Promise.all([
      import('./analysis/decode/uart.js'), import('./analysis/decode/i2c.js'), import('./analysis/decode/spi.js'),
      import('./analysis/decode/can.js'), import('./analysis/decode/lin.js'), import('./analysis/decode/onewire.js'),
      import('./analysis/fft.js'), import('./analysis/decode/cancont.js'), import('./analysis/dbc.js'), import('./analysis/decode/canphys.js'),
      import('./analysis/decode/canfd.js'), import('./analysis/decode/candump.js'),
    ]).then((m) => {
      mods = { uart: m[0].decodeUart, i2c: m[1].decodeI2c, spi: m[2].decodeSpi, can: m[3].decodeCan, lin: m[4].decodeLin,
        onewire: m[5].decodeOneWire, fft: m[6], cc: m[7], dbc: m[8], cp: m[9], canfd: m[10].decodeCanFd, dump: m[11] };
      agg = new m[9].CanPhysAgg();
      if (dbText) setDbc(dbText, dbName, false);
      return mods;
    }).catch((e) => { err = 'анализ не загрузился: ' + e.message; loading = null; });
    return loading;
  }

  function decode(d) {
    const x = P.src ? d.b : d.a, o = { fs: d.fs };
    switch (P.proto) {
      case 'uart': return mods.uart(x, d.n, Object.assign(o, { baud: +P.baud || 0, parity: P.parity }));
      case 'lin': return mods.lin(x, d.n, Object.assign(o, +P.baud ? { baud: +P.baud } : {}));
      case 'onewire': return mods.onewire(x, d.n, o);
      case 'i2c': return mods.i2c(d.a, d.b, d.n, o);
      case 'spi': return mods.spi({ clk: d.a, mosi: d.b }, d.n, o);
      case 'canfd': return mods.canfd(d.a, d.b, d.n, Object.assign(o, { source: P.canSrc, bitrate: +P.canRate || 0, dataBitrate: +P.canFdRate || 0 }));
      case 'can': return mods.can(d.a, d.b, d.n, Object.assign(o, { source: P.canSrc, bitrate: +P.canRate || 0 }));
    }
    return null;
  }

  /** called every frame; decodes at most every 150 ms */
  function tick() {
    if (P.proto === 'off' || !getData) { res = null; map = null; return; }
    const now = performance.now();
    if (now - lastT < 150) return;
    lastT = now;
    if (!mods) { load(); return; }
    streamCan();
    const d = getData();
    if (!d) { res = null; return; }
    if (TWO[P.proto] && !d.two) { res = null; err = 'нужны оба канала (' + TWO[P.proto] + ')'; if (P.proto === 'can') canPhys(d); renderList(); return; }
    try { res = decode(d); err = res && res.error ? res.error : ''; map = d.xOf; } catch (e) { res = null; err = e.message; }
    warn = P.proto === 'can' ? (cs && cs.bitrate ? mods.cc.spbWarning(d.fs, cs.bitrate) : mods.cc.spbWarning(d.fs, (res && res.bitrate) || +P.canRate)) : '';
    if (P.proto === 'can') canPhys(d);
    dumpMatch();
    renderList();
  }

  const TYPE_COL = { start: '#7ee787', stop: '#7ee787', addr: '#d2a8ff', id: '#d2a8ff', data: '#8fd0ff', ack: '#9aa6b2', nack: '#ffa657',
    crc: '#e3b341', sync: '#9aa6b2', reset: '#ffa657', presence: '#7ee787', bit: '#9aa6b2' };
  function draw(c, geo) {
    if (P.proto === 'off') return;
    const cw = geo.cw, y = geo.chh - 32, h = 14;
    if (err && (!res || !res.annotations.length)) {
      c.font = '11px ui-monospace, monospace'; c.textAlign = 'left'; c.textBaseline = 'middle';
      c.fillStyle = '#ffa657'; c.fillText('Декодер: ' + err, 6, y + h / 2);
      return;
    }
    if (warn) { c.font = '11px ui-monospace, monospace'; c.textAlign = 'left'; c.textBaseline = 'middle'; c.fillStyle = '#ffa657'; c.fillText(warn, 6, y - 10); }
    if (!res || !map) return;
    c.font = '10px ui-monospace, "DejaVu Sans Mono", monospace'; c.textAlign = 'center'; c.textBaseline = 'middle';
    let drawn = 0;
    for (const a of res.annotations) {
      let x0 = map(a.s0), x1 = map(a.s1);
      if (x1 < 0 || x0 > cw) continue;
      x0 = Math.max(0, x0); x1 = Math.min(cw, x1);
      const w = Math.max(1, x1 - x0), col = a.error ? '#ff6b6b' : (TYPE_COL[a.type] || '#8fd0ff');
      c.globalAlpha = 0.28; c.fillStyle = col; c.fillRect(x0, y, w, h);
      c.globalAlpha = 0.9; c.strokeStyle = col; c.strokeRect(x0 + 0.5, y + 0.5, w - 1, h - 1);
      c.globalAlpha = 1;
      if (w > 14 && a.text) {
        let t = a.text;
        if (c.measureText(t).width > w - 4) t = t.length > 3 && w > 30 ? t.slice(0, Math.max(1, Math.floor((w - 4) / 6.2))) : '';
        if (t) { c.fillStyle = '#e6edf3'; c.fillText(t, (x0 + x1) / 2, y + h / 2 + 0.5); }
      }
      if (++drawn > 3000) break;              // dense zoom-out: the list still has everything
    }
  }


  // ---- CAN physical layer: each new two-channel frame once (the decoder above re-runs on the same frame)
  function canPhys(d) {
    if (!d.frame) { physMsg = 'физика шины — в кадровом режиме с двумя каналами: «Пресет: CAN 2 провода»'; renderPhys(); return; }
    if (!d.two) { physMsg = 'нужны оба канала: CH1 = CAN_H, CH2 = CAN_L'; renderPhys(); return; }
    if (d.key === physKey) return;
    physKey = d.key;
    const r = mods.cp.analyzeCanPhys(d.a, d.b, d.n, d.fs, { bitrate: (res && res.bitrate) || +P.canRate, annotations: res ? res.annotations : [] });
    physLast = r; physMsg = r.error || '';
    agg.add(r);
    renderPhys();
  }
  function renderPhys() {
    const box = document.getElementById('canPhys');
    if (!box) return;
    const s = agg && agg.summary(), rows = agg ? agg.table() : [];
    let h = physMsg ? '<div class="decerr">' + esc(physMsg) + '</div>' : '';
    if (s) {
      const V = (v) => (isFinite(v) ? v.toFixed(2) : '—'), ns = (t) => (isFinite(t) ? Math.round(t * 1e9) : '—');
      h += '<div class="decsum">' + s.n + ' кадров осц. · ' + s.bitrate / 1000 + ' кбит/с · ' + s.spb.toFixed(1) + ' точек/бит</div>';
      for (const v of mods.cp.physVerdict(s, rows)) h += '<div class="ph ' + v.lvl + '">' + (v.lvl === 'ok' ? '✓ ' : v.lvl === 'warn' ? '⚠ ' : '✗ ') + esc(v.text) + '</div>';
      h += '<table><tr><th></th><th>H</th><th>L</th><th>H−L</th><th>(H+L)/2</th></tr>' +
        '<tr><th>покой</th><td>' + V(s.rec.h) + '</td><td>' + V(s.rec.l) + '</td><td>' + V(s.rec.d) + '</td><td>' + V(s.rec.cm) + '</td></tr>' +
        '<tr><th>доминант</th><td>' + V(s.dom.h) + '</td><td>' + V(s.dom.l) + '</td><td>' + V(s.dom.d) + '</td><td>' + V(s.dom.cm) + '</td></tr></table>' +
        '<div class="decsum">фронт ' + ns(s.rise) + ' / спад ' + ns(s.fall) + ' нс · перекос H/L ' + ns(s.skewRise) + ' / ' + ns(s.skewFall) + ' нс · выброс ' +
        (isFinite(s.over) ? Math.round(s.over * 100) : '—') + '% / ' + (isFinite(s.under) ? Math.round(s.under * 100) : '—') + '%</div>';
      if (rows.length) {
        h += '<table><tr><th>ID</th><th>кадров</th><th>H−L</th><th>мин–макс</th><th>ACK</th><th>такт, %</th></tr>';
        for (const x of rows) h += '<tr' + (x.bad ? ' class="bad"' : '') + '><td>' + mods.cc.idText(x) + (x.ext ? 'x' : '') + '</td><td>' + x.n + '</td><td>' + V(x.d) + '</td><td>' +
          V(x.dMin) + '–' + V(x.dMax) + '</td><td>' + V(x.ack) + '</td><td>' + (isFinite(x.clk) ? (x.clk * 100).toFixed(2) : '—') + '</td></tr>';
        h += '</table>';
      } else h += '<div class="decsum">по ID — когда кадр CAN целиком попадает в экран (триггер на SOF)</div>';
    }
    if (h !== physHtml) { box.innerHTML = h; physHtml = h; }
  }

  // ---- continuous CAN decode over the stream (not only the visible window) + packet log
  function streamCan() {
    const st = P.proto === 'can' && host && host.stream ? host.stream() : null;
    if (!st || !mods || !mods.cc) { if (cs) { cs = null; csKey = ''; } showLog(false); return; }
    const S = st.store, key = [P.canSrc, P.canRate, S.resets, S.seg, Math.round(st.fs)].join('|');
    if (!cs || key !== csKey) {
      csKey = key; fed = Math.max(S.tail, S.head - (1 << 20));
      cs = new mods.cc.CanStream({ fs: st.fs, source: P.canSrc, bitrate: +P.canRate || 0 });
    }
    showLog(true);
    if (P.canSrc === 'diff' && !st.two) { err = 'нужны оба канала (CH1−CH2)'; return; }
    if (!cbuf) cbuf = [new Float32Array(65536), new Float32Array(65536)];
    if (S.head - fed > (1 << 19)) fed = S.head - (1 << 19);          // fell behind: skip the oldest, the decoder resyncs
    if (fed < S.tail) fed = S.tail;
    while (fed < S.head) {
      const b = Math.min(S.head, fed + cbuf[0].length), n = S.window(0, fed, b, cbuf[0]);
      if (n <= 0) break;
      if (P.canSrc === 'diff') S.window(1, fed, b, cbuf[1]);
      cs.feed(cbuf[0], cbuf[1], n, fed); fed += n;
    }
  }
  function showLog(on) {
    const box = document.getElementById('canLogBox');
    if (box) box.hidden = !on;
    const dl = document.getElementById('decList');
    if (dl) dl.hidden = on;
  }
  function setDbc(text, name, persist) {
    try { db = mods.dbc.parseDbc(text); dbName = name; dbText = text; logKey = ''; } catch (e) { db = null; err = 'DBC: ' + e.message; return; }
    if (persist) { try { localStorage.setItem('to1112.dbc', text.length < 400000 ? text : ''); localStorage.setItem('to1112.dbcname', name); } catch (e) { /* too big */ } }
  }
  function renderLog() {
    const box = document.getElementById('canLog');
    if (!box || !cs) return;
    const fl = document.getElementById('canFilter'), f = mods.cc.parseFilter(fl ? fl.value : '');
    const key = [cs.version, fl ? fl.value : '', db ? dbName : '', cs.bitrate].join('|');
    if (key === logKey) return;
    logKey = key;
    const all = mods.cc.filterLog(cs.log, f), rows = all.slice(-LOGROWS);
    const atEnd = box.scrollTop + box.clientHeight >= box.scrollHeight - 8;
    let h = '<div class="decsum">' + cs.total + ' кадров' + (cs.nerr ? ', <b>' + cs.nerr + ' ошибок</b>' : '') + (cs.bitrate ? ' · ' + cs.bitrate + ' бит/с' : ' · скорость определяется…') +
      (f.any ? ' · показано ' + all.length : '') + (f.bad ? ' · <i>фильтр: «' + esc(f.bad) + '» не понят</i>' : '') + (db ? ' · DBC ' + esc(dbName) : '') + '</div>';
    for (const r of rows) {
      const bad = r.kind === 'error' || r.error, d = db ? mods.cc.dbcText(r, db) : '';
      h += '<div class="decrow canrow' + (bad ? ' bad' : '') + '" data-i0="' + r.idx + '" data-i1="' + r.idx1 + '"><span class="t">' + fmtT(r.t) + '</span> ' +
        (r.kind === 'frame' ? '<span class="ty">' + mods.cc.idText(r) + (r.ext ? 'x' : '') + '</span> [' + r.dlc + '] ' + (r.rtr ? 'RTR' : mods.cc.dataText(r)) +
          (r.crcOk ? '' : ' <i>CRC!</i>') + (r.error && r.crcOk ? ' <i>' + esc(String(r.error)) + '</i>' : '') + (d ? ' <span class="dbc">' + esc(d) + '</span>' : '')
          : '<span class="decerr">ошибка: ' + esc(String(r.error)) + '</span>') + '</div>';
    }
    box.innerHTML = h;
    if (atEnd) box.scrollTop = box.scrollHeight;
  }
  function csv() {
    if (!cs) return;
    const fl = document.getElementById('canFilter'), f = mods.cc.parseFilter(fl ? fl.value : '');
    const blob = new Blob([mods.cc.toCsv(mods.cc.filterLog(cs.log, f), db)], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = 'can_log.csv'; document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }
  function bindLog() {
    const on = (id, ev, fn) => { const el = document.getElementById(id); if (el) el.addEventListener(ev, fn); };
    on('canFilter', 'input', () => { logKey = ''; renderList(); });
    on('canCsv', 'click', csv);
    on('canClear', 'click', () => { if (cs) cs.clearLog(); logKey = ''; renderList(); });
    on('canPhysClr', 'click', () => { if (agg) agg.clear(); physMsg = ''; renderPhys(); });
    on('canPreset', 'click', () => {
      if (!host || !host.canPreset) return;
      host.canPreset();
      P.canSrc = 'diff'; save();
      const el = document.getElementById('decCanSrc'); if (el) el.value = 'diff';
      if (agg) agg.clear(); physKey = null; physMsg = 'жду кадры…'; csKey = ''; lastT = 0; renderPhys();
    });
    on('canDbc', 'change', (e) => {
      const fl = e.target.files && e.target.files[0];
      if (!fl) return;
      fl.text().then((t) => { if (!mods) return load().then(() => setDbc(t, fl.name, true)); setDbc(t, fl.name, true); renderList(); });
    });
    on('canLog', 'click', (e) => {
      const r = e.target.closest('.canrow');
      if (r && host && host.jump) host.jump(+r.dataset.i0, +r.dataset.i1);
    });
  }

  function renderList() {
    if (cs) renderLog();
    const box = document.getElementById('decList');
    if (!box) return;
    let h = '';
    if (err) h = '<div class="decerr">' + esc(err) + '</div>';
    else if (res) {
      const A = res.annotations.filter((a) => a.type !== 'bit');
      const extra = res.bitrate ? ' · ' + res.bitrate + ' бит/с' : res.baud ? ' · ' + Math.round(res.baud) + ' бод' : '';
      const nerr = A.filter((a) => a.error).length;
      h = '<div class="decsum">' + A.length + ' событий' + (nerr ? ', <b>' + nerr + ' ошибок</b>' : '') + extra + '</div>';
      for (const a of A.slice(-60)) {
        h += '<div class="decrow' + (a.error ? ' bad' : '') + '"><span class="t">' + fmtT(a.t0) + '</span> <span class="ty">' + a.type +
          '</span> ' + esc(a.text || '') + (a.error ? ' <i>' + esc(String(a.error)) + '</i>' : '') + '</div>';
      }
    }
    if (h !== listKey) { box.innerHTML = h; listKey = h; }
    const hint = document.getElementById('decHint');   // the two-channel / error hint must be visible without the list open
    if (hint) { hint.textContent = err || warn || TWO[P.proto] || ''; hint.style.color = err || warn ? '#ffa657' : ''; }
  }
  function esc(s) { return s.replace(/[&<>]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[ch]); }
  function fmtT(t) {
    const a = Math.abs(t);
    return a >= 1 ? t.toFixed(3) + 's' : a >= 1e-3 ? (t * 1e3).toFixed(3) + 'ms' : (t * 1e6).toFixed(2) + 'µs';
  }

  /** sine metrics line for the FFT view (x: volts, n samples, fs) -> string|null; recomputed at most 3x/s */
  function fftLine(x, n, fs, win) {
    if (!mods) { load(); return fftCache.line; }
    const now = performance.now();
    if (now - fftCache.t < 330) return fftCache.line;
    fftCache.t = now;
    let N = 1; while (N * 2 <= n && N < 65536) N *= 2;
    if (N < 256) return (fftCache.line = null);
    const wt = mods.fft.WINDOWS.indexOf(win) >= 0 ? win : 'hann';
    if (!spectrum || spectrum.n !== N) spectrum = new mods.fft.Spectrum(N, wt);
    else if (spectrum.windowType !== wt) spectrum.setWindow(wt);
    spectrum.analyze(x, n - N, true);
    const m = mods.fft.sineMetrics(spectrum, fs);
    if (!isFinite(m.thdDb) || m.amp <= 0) return (fftCache.line = null);
    const f = (v, d) => (isFinite(v) ? v.toFixed(d) : '—');
    fftCache.line = 'f0 ' + fmtF(m.f0) + '  THD ' + f(m.thdPct, 2) + '%  SNR ' + f(m.snrDb, 1) + ' дБ  SFDR ' + f(m.sfdrDb, 1) +
      ' дБ  ENOB ' + f(m.enob, 2);
    return fftCache.line;
  }
  function fmtF(v) { return v >= 1e6 ? (v / 1e6).toFixed(4) + ' МГц' : v >= 1e3 ? (v / 1e3).toFixed(3) + ' кГц' : v.toFixed(2) + ' Гц'; }

  // ---- CAN FD: compare the scope's frames with a candump log of a USB-CAN adapter (decode/candump.js)
  let dump = null, dumpKey = null, dumpTxt = '';
  function dumpMatch() {
    const info = document.getElementById('decDumpInfo');
    if (!info) return;
    if (P.proto !== 'canfd' || !dump) { info.textContent = dump && P.proto !== 'canfd' ? '' : dumpTxt; return; }
    if (!res || !res.frames) return;
    if (dumpKey !== res) { dumpKey = res; const m = mods.dump.matchFrames(res.frames, dump.frames); dumpTxt = (m.ok ? 'совпало: ' : 'расхождения: ') + m.summary; }
    info.textContent = dumpTxt;
  }
  function loadDump(file) {
    const info = document.getElementById('decDumpInfo');
    if (!file || !file.text) return;
    Promise.all([file.text(), load()]).then(([t]) => {
      const r = mods.dump.parseCandump(t); dump = r; dumpKey = null;
      dumpTxt = 'candump: ' + r.frames.length + ' кадров' + (r.bad.length ? ', нераспознано строк: ' + r.bad.length : '');
      if (info) info.textContent = dumpTxt;
    }).catch((e) => { if (info) info.textContent = 'candump: ' + e.message; });
  }

  function buildPanel() {
    const sel = document.getElementById('decProto');
    if (!sel) return;
    sel.innerHTML = PROTO.map(([v, t]) => '<option value="' + v + '">' + t + '</option>').join('');
    const bind = (id, key) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.value = String(P[key]);
      el.addEventListener('change', () => { P[key] = el.type === 'number' ? +el.value : el.value; save(); lastT = 0; listKey = ''; sync(); });
    };
    bind('decProto', 'proto'); bind('decSrc', 'src'); bind('decBaud', 'baud'); bind('decCanRate', 'canRate'); bind('decCanSrc', 'canSrc'); bind('decCanFdRate', 'canFdRate');
    bind('decParity', 'parity');
    const df = document.getElementById('decDump');
    if (df) df.addEventListener('change', () => loadDump(df.files && df.files[0]));
    sync();
  }
  function sync() {
    P.src = +P.src;
    const show = (cls, on) => document.querySelectorAll('.dec-' + cls).forEach((e) => { e.hidden = !on; });
    const pr = P.proto;
    show('src', pr === 'uart' || pr === 'lin' || pr === 'onewire');
    show('baud', pr === 'uart' || pr === 'lin');
    show('parity', pr === 'uart');
    show('can', pr === 'can' || pr === 'canfd');
    show('canphys', pr === 'can');
    show('canfd', pr === 'canfd');
    const hint = document.getElementById('decHint');
    if (hint) hint.textContent = TWO[pr] || '';
    if (pr !== 'off') load();
    else { res = null; err = ''; renderList(); }
    if (pr !== 'can') { showLog(false); warn = ''; }
  }

  window.AnPanel = {
    init(fn, h) { getData = fn; host = h || null; buildPanel(); bindLog(); },
    tick, draw, fftLine,
    get active() { return P.proto !== 'off'; },
  };
})();
