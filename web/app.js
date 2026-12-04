/*
 * app.js — UI glue for the TO1112 web scope: websocket client (API.md section 2),
 * state mirror, panel binding, scene building, overlay (markers, cursors), measurements,
 * FFT/XY views, input handling.  Pure logic is in core.js, drawing in render.js,
 * math in dsp.js (read-only), fake server in mock.js.
 */
(function () {
  'use strict';
  const C = OscCore;
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const qs = new URLSearchParams(location.search);

  // ----------------------------------------------------------- error log
  function showErr(msg) {
    let el = $('#errlog');
    if (!el) {
      el = document.createElement('pre');
      el.id = 'errlog';
      document.body.appendChild(el);
    }
    el.textContent += msg + '\n';
    el.hidden = false;
    document.documentElement.dataset.errors = (+document.documentElement.dataset.errors || 0) + 1;
  }
  window.addEventListener('error', (e) => showErr('JS: ' + e.message + ' @' + (e.filename || '').split('/').pop() + ':' + e.lineno));
  window.addEventListener('unhandledrejection', (e) => showErr('Promise: ' + (e.reason && e.reason.message || e.reason)));

  // ------------------------------------------------------------- state
  const COL = [[1, 0.92, 0.1], [0.1, 0.9, 1]];
  const CHCSS = ['#ffeb1a', '#1ae6ff'];
  const MEAS = [
    ['vpp', 'Vpp', 'v'], ['vrms', 'Vскз', 'v'], ['vavg', 'Vср', 'v'], ['vmax', 'Vmax', 'v'], ['vmin', 'Vmin', 'v'],
    ['vamp', 'Vамп', 'v'], ['freq', 'Част.', 'f'], ['period', 'Период', 't'], ['duty', '+Скв.', 'p'],
    ['pwidth', '+Шир.', 't'], ['rise', 'Фронт', 't'], ['fall', 'Спад', 't'], ['overshoot', 'Выброс', 'p'],
    ['vtop', 'Vверх', 'v'], ['vbase', 'Vниз', 'v'], ['vac_rms', 'Vпер', 'v'], ['nwidth', '−Шир.', 't'],
  ];
  const PAIR = [['phase', 'Фаза', 'a', 'сдвиг CH2 относительно CH1, градусы'], ['delay', 'Задержка', 't', 'задержка CH2 относительно CH1 (+ = позже)']];

  let S = C.clone(C.DEFAULT_STATE);          // mirror of the server state
  let caps = null, tdivList = C.TDIV, vdivList = C.VDIV_BASE;
  let haveState = false;
  const pending = {};                        // path -> {v,t}: optimistic values not yet confirmed

  const UI = Object.assign({
    view: 'yt', strView: 'auto', draw: 'vector', thick: false, persist: 0, cursors: 'off', active: 0,
    hires: 1, ets: 1, fftSrc: 0, fftWin: 'hann', fftDb: 10, fftRef: 20,
    ct: [0.3, 0.7], cv: [0.3, 0.7], collapsed: { m: true },
    meas: { vpp: [1, 1], vrms: [1, 1], freq: [1, 1], period: [0, 0], duty: [0, 0] },
    sinc: true, mstat: false, mstatN: 64, hist: false, mpair: { phase: 0, delay: 0 }, fftAvg: 0, fftPk: true, fftWf: false,
    st: { type: 'edge', cond: 'lt', pol: 'pos', w1: 1e-3, w2: 2e-3, lo: -0.5, hi: 0.5, hold: 0, wmode: 'both' },   // software trigger (stream)
    mathOp: 'off', mathVdiv: 1, mathOff: 0,                  // math channel M = CH1 op CH2 (web/mathch.js)
  }, (() => { try { return JSON.parse(localStorage.getItem('to1112ui') || '{}'); } catch (e) { return {}; } })());
  UI.st = Object.assign({ type: 'edge', cond: 'lt', pol: 'pos', w1: 1e-3, w2: 2e-3, lo: -0.5, hi: 0.5, hold: 0, wmode: 'both' }, UI.st);
  if (qs.get('view')) UI.view = qs.get('view');
  if (qs.get('persist')) UI.persist = +qs.get('persist');
  if (qs.get('cursors')) UI.cursors = qs.get('cursors');
  // car-diagnostics layout (design note: automotive focus): once per browser, open «Авто» and fold the
  // general-purpose groups (screen, math, measurements, decoder, segments, export); the user's later folds are kept
  if (UI.autoMain !== 1) {
    UI.autoMain = 1;
    UI.collapsed = Object.assign({}, UI.collapsed, { au: false, ig: true, d: true, mc: true, m: true, dec: true, g: true, x: true });
  }
  function saveUI() { try { localStorage.setItem('to1112ui', JSON.stringify(UI)); } catch (e) { /* private mode */ } }

  // ----------------------------------------------------------- transport
  let ws = null, mock = null, connState = 'off', retry = 500;
  const useMock = qs.get('mock') === '1' || location.protocol === 'file:';
  let cur = null, nextFrame = null, curRecvT = 0;
  let nRecv = 0, nDraw = 0, jsAcc = 0, jsN = 0, lastFrameT = 0, frameDt = 0.05, lastSeq = -1;
  let srvStatus = {};
  let dirty = true, persistClear = false;

  function setConn(st, text) {
    connState = st;
    const el = $('#stConn');
    el.className = 'conn ' + (st === 'on' ? 'on' : st === 'mock' ? 'mock' : 'off');
    el.textContent = text;
  }
  function onText(txt) {
    let m;
    try { m = JSON.parse(txt); } catch (e) { return; }
    if (m.type === 'state') applyState(m);
    else if (m.type === 'error') { if (m.code === 'rec_locked' && window.RecPanel) RecPanel.onMessage(m); else toast(m.msg || 'ошибка сервера'); }
    else if (m.type === 'status') { srvStatus = m; if (window.RecPanel) RecPanel.onMessage(m); }
    else if (m.type === 'hello' || m.type === 'rec') { if (window.RecPanel) RecPanel.onMessage(m); }
    else if (m.type === 'stream') { ST().setMeta(m); dirty = true; }
    else if (m.type === 'probe') { if (window.Probe) Probe.feed(m); }
  }
  function onBin(ab) {
    if (ab.byteLength >= 40 && new DataView(ab).getUint32(0, true) === 0x53314f54) {      // "TO1S": stream chunk
      const c = OscStream.decodeChunk(ab);
      if (c) {
        ST().push(c); roll.noteChunk(performance.now()); strRecvT = performance.now(); nRecv++; dirty = true;
        strAge = Math.max(strAge, Date.now() - c.tEnd * 1000);
        document.documentElement.dataset.frames = nRecv;
      }
      return;
    }
    let f;
    try { f = C.decodeFrame(ab); } catch (e) { showErr('frame: ' + e.message); return; }
    nRecv++;
    nextFrame = f; nextFrame.t = performance.now();
    if (window.Seg) Seg.Panel.onFrame(f);                // segmented memory sees every frame, not only the newest per animation frame
    dirty = true;
  }
  function send(obj) {
    const s = JSON.stringify(obj);
    if (mock) mock.handle(s);
    else if (ws && ws.readyState === 1) ws.send(s);
    else toast('нет связи с сервером');
  }
  function connect() {
    if (useMock) {
      mock = new OscMock((d) => { if (typeof d === 'string') onText(d); else onBin(d); }, { fps: 50 });
      setConn('mock', 'МОК');
      mock.start();
      return;
    }
    const host = qs.get('ws') || location.host || 'localhost:8090';
    const url = (location.protocol === 'https:' ? 'wss://' : 'ws://') + host + '/ws';
    let w;
    try { w = new WebSocket(url); } catch (e) { setConn('off', 'нет связи'); return setTimeout(connect, retry); }
    w.binaryType = 'arraybuffer';
    ws = w;
    w.onopen = () => { retry = 500; setConn('on', host); if (qs.get('peak') === '1') send({ cmd: 'stream_opts', peak: true }); };
    w.onmessage = (ev) => { if (typeof ev.data === 'string') onText(ev.data); else onBin(ev.data); };
    w.onclose = () => {
      if (ws === w) ws = null;
      setConn('off', 'нет связи');
      dirty = true;
      setTimeout(connect, retry);
      retry = Math.min(retry * 1.6, 5000);
    };
    w.onerror = () => { /* onclose follows */ };
  }

  // set a state path: optimistic local apply + throttled send
  const lastSent = {}, stash = {}, timers = {};
  function setPath(path, value, immediate) {
    C.setPath(S, path, value);
    pending[path] = { v: value, t: performance.now() };
    persistClear = true; dirty = true; syncUI();
    const now = performance.now();
    const doSend = () => { lastSent[path] = performance.now(); send({ cmd: 'set', path, value: stash[path] }); delete stash[path]; timers[path] = 0; };
    stash[path] = value;
    if (immediate || now - (lastSent[path] || 0) >= 40) { clearTimeout(timers[path]); doSend(); }
    else if (!timers[path]) timers[path] = setTimeout(doSend, 40 - (now - lastSent[path]));
  }
  const cmd = (c) => send({ cmd: c });

  const DISPLAY_KEYS = (s) => JSON.stringify([s.tdiv, s.ch, s.trig, s.acq]);
  function applyState(m) {
    const before = DISPLAY_KEYS(S);
    S = C.deepMerge(C.clone(C.DEFAULT_STATE), m.state);
    const now = performance.now();
    for (const p of Object.keys(pending)) {          // keep our freshest drag values for a moment
      if (now - pending[p].t < 450 && (stash[p] !== undefined || now - (lastSent[p] || 0) < 450)) C.setPath(S, p, pending[p].v);
      else delete pending[p];
    }
    if (m.caps) caps = m.caps;
    if (m.stream_tdiv > 0) streamTdiv = m.stream_tdiv;
    if ('calibrated' in m) {                       // server: date of the last calib_run.py (null = never)
      const el = $('#stCal');
      if (el) { el.textContent = m.calibrated ? 'калибровано ' + String(m.calibrated).slice(0, 10) : 'не калибровано'; el.classList.toggle('dim', !!m.calibrated); }
    }
    if (S.tdiv !== prevTdiv) {
      if (sv.hist && sv.ok) sv.right = sv.left + sv.spanS / 2 + 5 * S.tdiv * sv.vsr;   // stopped record: tdiv zooms around the centre
      sv.span = 0; prevTdiv = S.tdiv;
    }
    // stopped after streaming: keep the recorded history on screen at any tdiv (no frames come while stopped)
    frozen = S.run === false && (frozen || wasStream) && !!store && store.head > store.tail;
    const nowStream = isStream();
    if (wasStream && !nowStream) { cur = null; nextFrame = null; }
    wasStream = nowStream;
    if (nowStream) trackSingle();
    if (Array.isArray(m.tdivs) && m.tdivs.length) tdivList = m.tdivs;
    if (Array.isArray(m.vdivs) && m.vdivs.length) vdivList = m.vdivs;
    haveState = true;
    if (DISPLAY_KEYS(S) !== before) persistClear = true;
    dirty = true; syncUI();
  }

  // ---------------------------------------------------------- helpers
  let toastT = 0;
  function toast(msg) {
    const el = $('#toast');
    el.textContent = msg; el.classList.add('show');
    clearTimeout(toastT); toastT = setTimeout(() => el.classList.remove('show'), 2500);
  }
  function vladder(k) {
    const p = S.ch[k].probe || 1;
    const base = vdivList;
    return p === 1 ? base : base.map((v) => +(v * p).toPrecision(3));
  }
  const srcCh = () => (S.trig.source | 0);
  function chOn(k) { return S.ch[k] && S.ch[k].on !== false; }

  // -------------------------------------------------------- panel binding
  function buildMeasPick() {
    const box = $('#measPick');
    box.innerHTML = '<span class="hd"></span><span class="hd k0">CH1</span><span class="hd k1">CH2</span>';
    for (const [id, name] of MEAS) {
      const l = document.createElement('span'); l.textContent = name; box.appendChild(l);
      for (let k = 0; k < 2; k++) {
        const cb = document.createElement('input');
        cb.type = 'checkbox'; cb.className = 'k' + k;
        cb.checked = !!(UI.meas[id] && UI.meas[id][k]);
        cb.addEventListener('change', () => {
          UI.meas[id] = UI.meas[id] || [0, 0]; UI.meas[id][k] = cb.checked ? 1 : 0; saveUI(); measDirty = true; dirty = true;
        });
        box.appendChild(cb);
      }
    }
    for (const [id, name, , tip] of PAIR) {
      const l = document.createElement('span'); l.textContent = name; l.title = tip; box.appendChild(l);
      const cb = document.createElement('input');
      cb.type = 'checkbox'; cb.title = tip; cb.checked = !!UI.mpair[id];
      cb.addEventListener('change', () => { UI.mpair[id] = cb.checked ? 1 : 0; saveUI(); measDirty = true; dirty = true; });
      box.appendChild(cb); box.appendChild(document.createElement('span'));
    }
  }
  const FMT = {
    tdiv: C.fmtTdiv, vdiv: C.fmtVdiv, volt: (x) => C.signed(C.fmtV(x), x),
    hpos: (p) => C.fmtT((0.5 - p) * 10 * S.tdiv),
    db: (x) => C.fmtNum(x, 3) + ' дБВ',
  };
  function syncUI() {
    for (const el of $$('[data-set]')) {
      const v = C.getPath(S, el.dataset.set);
      el.classList.toggle('on', v !== undefined && String(v) === el.dataset.val);
    }
    for (const el of $$('[data-tog]')) el.classList.toggle('on', !!C.getPath(S, el.dataset.tog));
    for (const el of $$('[data-ui]')) {
      const v = UI[el.dataset.ui];
      el.classList.toggle('on', v === C.parseVal(el.dataset.val));
    }
    for (const el of $$('[data-show]')) {
      const p = el.dataset.show;
      const v = p[0] === '@' ? UI[p.slice(1)] : C.getPath(S, p);
      el.textContent = v === undefined ? '—' : (FMT[el.dataset.fmt] || String)(v);
    }
    const ei = $('#etsInfo');                                // ETS progress / reason for the fallback
    if (ei) {
      const F = UI.ets | 0, txt = F < 2 ? '' : etsSt.on && cur
        ? 'ETS ×' + F + ': заполнено ' + Math.round(etsSt.fill * 100) + '% · кадров ' + etsSt.frames + (etsSt.rej ? ' (отброшено ' + etsSt.rej + ')' : '') + ' · ' + C.fmtSR(cur.hdr.sr) + (etsSt.spread != null && etsSt.spread < 0.5 ? ' · ВНИМАНИЕ: фазы запуска не меняются (сигнал синхронен с АЦП?) — бины не заполнятся' : '') + ' · ETS — только для повторяющегося сигнала'
        : 'ETS ×' + F + ': ' + (etsSt.why || '…');
      ei.hidden = !txt; if (ei.textContent !== txt) ei.textContent = txt;
    }
    const rbs = C.runBtnState(S.run, linkState());               // no link / no data: the stored S.run may be stale
    const rb = $('#bFabRun');
    rb.classList.toggle('isunk', rbs.cls === 'isunk'); rb.classList.toggle('isrun', rbs.cls === 'isrun'); rb.classList.toggle('isstop', rbs.cls === 'isstop');
    rb.textContent = rbs.text; rb.title = rbs.title;
    const pu = $('#puVal');
    $('#puCond').value = S.trig.pulse_w ? S.trig.pulse_cond || 'gt' : '';
    if (document.activeElement !== pu && document.activeElement !== $('#puUnit')) {
      const w = S.trig.pulse_w;
      if (!w) pu.value = '';
      else { const u = w < 1e-3 ? 1e-6 : 1e-3; $('#puUnit').value = u < 1e-3 ? '1e-6' : '1e-3'; pu.value = +(w / u).toPrecision(4); }
    }
    pu.disabled = $('#puCond').disabled = $('#puUnit').disabled = $('#gapTrig').disabled = isStream();
    const ho = $('#hoVal');
    if (ho && document.activeElement !== ho && document.activeElement !== $('#hoUnit')) {
      const h = S.trig.holdoff;
      if (h == null) ho.value = '';
      else { const u = h < 1e-3 ? 1e-6 : 1e-3; $('#hoUnit').value = String(u); ho.value = +(h / u).toPrecision(4); }
    }
    $('#fftWin').value = UI.fftWin;
    for (const el of $$('.fftopt')) el.hidden = UI.view !== 'fft';
    for (let k = 0; k < 2; k++) {
      const b = $('#bd' + k);
      const c = S.ch[k];
      b.textContent = C.fmtVdiv(c.vdiv) + ' ' + c.coupling + (c.probe > 1 ? ' ×' + c.probe : '') + (c.bwlimit ? ' BW' : '');
      b.parentNode.classList.toggle('offch', !c.on);
      b.parentNode.classList.toggle('sel', UI.active === k);
      $('.grp.c' + k).classList.toggle('active', UI.active === k);
    }
    const strm = isStream() && store && store.sr > 0;
    const srNow = strm ? store.sr : cur ? cur.hdr.sr : 0;
    $('#bdH').textContent = C.fmtTdiv(S.tdiv) + (srNow ? ' · ' + C.fmtSR(srNow) : '');
    $('#strRow').hidden = !isStream();
    syncSoft();
    $('#avgRow').hidden = S.acq.mode !== 'avg' || isStream();
    {
      // 1 канал 250 МС/с: подсказка, почему режим не действует
      const A = S.acq, hint = $('#ch1x2Hint');
      hint.hidden = !A.ch1x2;
      if (A.ch1x2) {
        $('#ch1x2Txt').textContent = A.ch1x2_active ? '250 МС/с, 1 канал (смещение ' + (A.ch1x2_off == null ? 'авто' : A.ch1x2_off) + ')' :
          S.ch[1].on ? 'не действует: включён CH2' : S.tdiv > 2.0e-6 * 1.001 ? 'не действует: нужно ≤ 2 мкс/дел' :
          S.trig.source !== 0 ? 'не действует: синхронизация не по CH1' : 'не действует в этом режиме сбора';
      }
    }
    const tMark = S.trig.pulse_w ? (S.trig.slope === 'fall' ? '⊔' : '⊓') + ({ gt: '>', lt: '<', eq: '=', ne: '≠' }[S.trig.pulse_cond] || '') + C.fmtT(S.trig.pulse_w) :
      { fall: '↓', both: '↕' }[S.trig.slope] || '↑';
    $('#bdT').textContent = 'CH' + (srcCh() + 1) + ' ' + tMark + ' ' + C.fmtV(S.trig.level) + ' · ' +
      ({ auto: 'авто', normal: 'ждущ.', single: 'однокр.' }[S.trig.mode] || S.trig.mode);
    $('#stTb').textContent = C.fmtTdiv(S.tdiv);
    $('#stSr').textContent = srNow ? C.fmtSR(srNow) + (strm && store.srSrc === 1 ? ' ~' : '') : '—';
    $('#stSr').title = strm ? 'частота потока: ' + (store.srSrc === 1 ? 'измерена' : store.srSrc === 2 ? 'закреплена' : 'номинальная') + '; номинал ' + C.fmtSR(store.nominal) : 'частота дискретизации';
    $('#stTrig').textContent = 'CH' + (srcCh() + 1) + ' ' + tMark + ' ' + C.fmtV(S.trig.level);
  }

  function stepTdiv(d) { sv.span = 0; setPath('tdiv', C.stepLadder(tdivList, S.tdiv, d), true); }
  function stepVdiv(k, d) { setPath('ch.' + k + '.vdiv', C.stepLadder(vladder(k), S.ch[k].vdiv, d), true); }
  function stepOffset(k, divs) { const c = S.ch[k]; setPath('ch.' + k + '.offset', C.roundTo(c.offset + divs * c.vdiv, c.vdiv / 50)); }
  function stepLevel(divs) { const k = srcCh(); setPath('trig.level', C.roundTo(S.trig.level + divs * S.ch[k].vdiv, S.ch[k].vdiv / 50)); }
  // the gap comes once per revolution and a short frame can miss it, so look through the frames of about 1.5 s
  let gapSeek = 0;
  function gapTrig() {
    clearInterval(gapSeek);
    let tries = 15;
    const look = () => {
      const f = cur, src = srcCh(), h = f && f.hdr0, hc = h && h.ch && h.ch[src];
      const g = hc && f.nch > src ? SoftTrig.toothGap(f.d0, src * f.n0, f.n0, h.sr, f.fp0 ? 256 : 1) : null;
      if (g) {
        clearInterval(gapSeek);
        setPath('trig.level', (g.code - hc.zero) / (hc.cpd || 1) * hc.vdiv, true);
        setPath('trig.slope', g.fall ? 'fall' : 'rise', true);
        setPath('trig.pulse_cond', 'gt', true);
        setPath('trig.pulse_w', g.width, true);
        setPath('trig.mode', 'normal', true);
        toast('Синхр. по пропуску: шире ' + C.fmtT(g.width));
      } else if (--tries <= 0 || S.run === false) {
        clearInterval(gapSeek);
        toast('Пропуск не найден: нужен запуск и развёртка 1–2 мс/дел');
      }
    };
    gapSeek = setInterval(look, 100);
    look();
  }

  function stepHpos(d) { setPath('trig.pos', C.clamp(C.roundTo(S.trig.pos + d * 0.05, 0.005), 0, 1)); }

  function act(a) {
    const p = a.split(':');
    switch (p[0]) {
      case 'runstop': S.run !== false ? cmd('stop') : cmd('run'); break;
      case 'single': cmd('single'); break;
      case 'hold': setPath('trig.holdoff', null, true); break;
      case 'gaptrig': gapTrig(); break;
      case 'autoset': cmd('autoset'); persistClear = true; break;
      case 'tdiv': stepTdiv(+p[1]); break;
      case 'hpos': if (+p[1] === 0) setPath('trig.pos', 0.5); else stepHpos(+p[1]); break;
      case 'vdiv': stepVdiv(+p[1], +p[2]); break;
      case 'off0': case 'off1': setPath('ch.' + p[0][3] + '.offset', 0); break;
      case 'tlev': stepLevel(+p[1] * 0.2); break;
      case 'tlev50': {
        const m = meas[srcCh()];
        if (m && isFinite(m.vmax)) setPath('trig.level', (m.vmax + m.vmin) / 2);
        else toast('нет измерения для 50%');
        break;
      }
      case 'pclear': persistClear = true; dirty = true; break;
      case 'png': snapshot(); break;
      case 'live': goLive(); break;
      case 'help': $('#help').hidden = !$('#help').hidden; break;
      case 'panel': $('#app').classList.toggle('nopanel'); resize(); break;
      case 'sel': UI.active = +p[1]; saveUI(); syncUI(); dirty = true; break;
      case 'fftreset': fftAv = null; wf.key = ''; spec = null; dirty = true; break;
      case 'mstatclear': statsReset(); measDirty = true; dirty = true; break;
      case 'evprev': case 'evnext': stepEvent(p[0] === 'evnext' ? 1 : -1); break;
      case 'evclear': if (softTr) softTr.clear(store.head); dirty = true; break;
      case 'fftref': UI.fftRef += +p[1] * UI.fftDb; saveUI(); syncUI(); dirty = true; break;
      default: break;
    }
  }
  function setUI(key, val) {
    UI[key] = val;
    if (key === 'view' || key === 'persist' || key === 'draw' || key === 'hires' || key === 'ets') persistClear = true;
    if (key === 'fftAvg' || key === 'fftPk' || key === 'fftWf') spec = null;
    if (key === 'mstat' || key === 'mstatN' || key === 'hist') { if (key === 'mstat' && val) statsReset(); measDirty = true; }
    if ((key === 'hires' || key === 'ets') && cur) { prepFrame(cur); checkClip(); measDirty = true; }
    saveUI(); syncUI(); dirty = true;
  }
  function toggleUI(key, a, b) { setUI(key, UI[key] === a ? b : a); }

  // the panel and the bars never shrink by themselves: only a change the user made, or a new window size, lets them go
  function holdLayout() {
    const rels = [];
    for (const g of $$('#panel > .grp')) { const rel = C.holdHeight(g); rels.push(rel); g.addEventListener('change', rel); }
    rels.push(C.holdHeight($('#status')));
    const relB = C.holdHeight($('#bottom'));
    rels.push(relB);
    if ($('#measPick')) $('#measPick').addEventListener('change', relB);
    window.addEventListener('resize', () => { for (const rel of rels) rel(); });
  }

  function bindPanel() {
    holdLayout();
    document.addEventListener('click', (e) => {
      const t = e.target.closest('button,[data-act]');
      if (!t) return;
      if (t.dataset.act) { act(t.dataset.act); return; }
      if (t.dataset.set) { setPath(t.dataset.set, C.parseVal(t.dataset.val), true); return; }
      if (t.dataset.tog) { setPath(t.dataset.tog, !C.getPath(S, t.dataset.tog), true); return; }
      if (t.dataset.ui) { setUI(t.dataset.ui, C.parseVal(t.dataset.val)); return; }
    });
    for (const h of $$('.grp h3')) {
      h.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        const g = h.parentNode;
        if (g.classList.contains('runrow')) return;
        g.classList.toggle('collapsed');
        UI.collapsed[g.dataset.grp] = g.classList.contains('collapsed'); saveUI();
      });
      const g = h.parentNode;
      if (g.dataset.grp in UI.collapsed) g.classList.toggle('collapsed', !!UI.collapsed[g.dataset.grp]);
    }
    bindSoft();
    const hoSet = () => {
      const t = $('#hoVal').value.trim().replace(',', '.'), v = parseFloat(t);
      if (t === '') setPath('trig.holdoff', null, true);
      else if (v >= 0) setPath('trig.holdoff', v * +$('#hoUnit').value, true);
      else syncUI();
    };
    $('#hoVal').addEventListener('change', hoSet); $('#hoUnit').addEventListener('change', hoSet);
    const puSet = () => {
      const on = $('#puCond').value, v = parseFloat($('#puVal').value.trim().replace(',', '.'));
      if (!on) { setPath('trig.pulse_w', null, true); return; }
      setPath('trig.pulse_cond', on, true);
      if (v > 0) setPath('trig.pulse_w', v * +$('#puUnit').value, true);
      else if (!S.trig.pulse_w) setPath('trig.pulse_w', 1e-3, true);
      else syncUI();
    };
    $('#puCond').addEventListener('change', puSet); $('#puVal').addEventListener('change', puSet); $('#puUnit').addEventListener('change', puSet);
    $('#fftWin').addEventListener('change', (e) => setUI('fftWin', e.target.value));
    $('#help').addEventListener('click', (e) => { if (e.target.id === 'help') act('help'); });
  }

  // ------------------------------------------------------------- geometry
  const scr = $('#scr'), wrap = $('#screenWrap');
  let renderer = null, glCanvas = $('#gl'), ov = $('#ov'), octx = ov.getContext('2d');
  let geo = null;
  const bufs = [null, null, null, null], mathBuf = [null], luts = [new Float32Array(256), new Float32Array(256)], lutx = new Float32Array(256);
  // same for fixed-point frames (avg / hi-res): index = code*256
  const luts16 = [new Float32Array(65536), new Float32Array(65536)], lutx16 = new Float32Array(65536);

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const portrait = matchMedia('(max-width: 700px), (orientation: portrait)').matches;
    const cs = getComputedStyle(wrap);
    const padX = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
    const padY = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
    let w = wrap.clientWidth - padX, h = wrap.clientHeight - padY;
    if (portrait) h = Math.max(w * 0.8, Math.min(window.innerHeight * 0.55, w * 1.2));
    if (w < 50 || h < 40) return;
    // fill the free area (divisions need not be square), aspect kept within 1:1.25 .. 1:2.2
    let cw = Math.min(w, h * 2.2), chh = Math.min(h, cw * 1.0);
    cw = Math.floor(cw); chh = Math.floor(chh);
    scr.style.width = cw + 'px'; scr.style.height = chh + 'px';
    const W = Math.round(cw * dpr), H = Math.round(chh * dpr);
    if (geo && geo.W === W && geo.H === H && geo.dpr === dpr) return;
    geo = { cw, chh, dpr, W, H };
    renderer.resize(W, H, dpr);
    ov.width = W; ov.height = H;
    const cap = Math.max(4 * (W + 8), 2 * 8200);
    for (let i = 0; i < 4; i++) bufs[i] = new Float32Array(cap);
    mathBuf[0] = new Float32Array(cap);
    persistClear = true; dirty = true;
  }

  // ----------------------------------------------------------- hi-res / peak
  // cur.data is u8 codes, or u16 fixed point (code*256) when cur.fp: avg frames from the server, hi-res output
  const PEAK_N = 8;
  let peakRing = [], peakKey = '';
  // ETS (equivalent-time sampling of a repetitive signal): frames are binned on an F times finer grid relative to
  // the sub-sample trigger instant (analysis/ets.js).  The result replaces the frame (npts*F points, sr*F) so
  // everything downstream (traces, cursors, measurements, time axis) just sees a faster frame.
  let etsAccs = null;                              // one accumulator per channel (same phase for both)
  const etsSt = { on: false, why: '', fill: 0, frames: 0, rej: 0 };       // shown next to the switch
  const ETS_MAXSPAN = 640;                                                 // samples per screen above which ETS is pointless
  function etsKey(f) {
    return JSON.stringify([UI.ets, S.tdiv, S.ch, S.trig, S.acq, f.n0, f.hdr0.sr, f.hdr0.trig_pos, f.hdr0.ch]);
  }
  function etsApply(f) {                           // sets f.data/fp/npts/hdr from the accumulator; false = show the raw frame
    const F = UI.ets | 0, E = AnLib.m && AnLib.m.ets, h = f.hdr0;
    etsSt.on = false;
    if (F < 2) { etsSt.why = ''; return false; }
    if (!E) { etsSt.why = 'модуль загружается'; return false; }
    if (S.acq.mode !== 'normal') { etsSt.why = 'только в режиме «Обычн.»'; return false; }
    if (!(h.sr > 0) || h.sr * S.tdiv * C.HDIV > ETS_MAXSPAN) { etsSt.why = 'не нужен: на экране и так >' + ETS_MAXSPAN + ' отсч.'; return false; }
    if (!etsAccs || etsAccs[0].F !== F) etsAccs = [new E.EtsAccumulator(F, 64), new E.EtsAccumulator(F, 64)];
    const A0 = etsAccs[0];
    const key = etsKey(f), n = f.n0, q = f.fp0 ? 256 : 1;
    if (A0.key !== key) for (const A of etsAccs) { A.reset(key); A.ensure(n); }
    if (f.etsKey !== key) {                        // feed each (frame, settings) pair once
      f.etsKey = key;
      const src = S.trig.source | 0, hc = h.ch && h.ch[src];
      if (hc && f.nch > src && h.triggered !== false) {
        const level = S.trig.level * (hc.cpd || 1) / hc.vdiv + hc.zero;   // code of the trigger level
        const tIdx = (h.trig_pos == null ? 0.5 : h.trig_pos) * n;
        const c = A0.phase(f.d0, src * n, n, level * q, S.trig.slope !== 'fall', tIdx);
        if (c >= 0) {
          for (let k = 0; k < f.nch && k < 2; k++) etsAccs[k].add(f.d0, k * n, n, c, tIdx, q);
          A0.accept(c);
        }
      } else A0.rejected++;
    }
    etsSt.fill = A0.fill(); etsSt.frames = A0.frames; etsSt.rej = A0.rejected; etsSt.spread = A0.phaseSpread();
    if (!A0.frames) { etsSt.why = A0.rejected > 2 ? 'нет пересечения уровня запуска у фронта' : 'ждём кадры'; return false; }
    const m = n * F, out = new Uint16Array(f.nch * m), tmp = new Float32Array(m);
    for (let k = 0; k < f.nch && k < 2; k++) {
      if (!etsAccs[k].output(tmp)) return false;
      for (let i = 0; i < m; i++) { const v = tmp[i] * 256; out[k * m + i] = v < 0 ? 0 : v > 65535 ? 65535 : Math.round(v); }
    }
    f.data = out; f.fp = true; f.npts = m;
    f.hdr = Object.assign({}, h, { sr: h.sr * F, npts: m, ets: F });
    etsSt.on = true; etsSt.why = '';
    return true;
  }
  function prepFrame(f) {
    f.env = null;
    if (f.hdr.roll) return;
    if (!f.d0) { f.d0 = f.data; f.fp0 = f.fp; f.n0 = f.npts; f.hdr0 = f.hdr; }    // keep the received samples: hi-res / ETS can change while stopped
    f.data = f.d0; f.fp = f.fp0; f.npts = f.n0; f.hdr = f.hdr0;
    etsApply(f);
    const k = UI.hires | 0, n = f.npts;
    if (k > 1) {                                   // hi-res: boxcar of k adjacent samples, keeps the fraction
      const src = f.data, sfp = f.fp, out = new Uint16Array(f.nch * n);
      for (let c = 0; c < f.nch; c++) DSP.boxcar(src, sfp ? 256 : 1, c * n, n, k, out.subarray(c * n, (c + 1) * n));
      f.data = out; f.fp = true;
    }
    if (S.acq.mode !== 'peak') { peakRing.length = 0; return; }
    const key = JSON.stringify([f.hdr.ch, f.hdr.sr, f.hdr.trig_pos, n, f.nch, f.fp]);
    if (key !== peakKey) { peakKey = key; peakRing.length = 0; }
    peakRing.push(f.data);
    if (peakRing.length > PEAK_N) peakRing.shift();
    f.env = DSP.peakHold(peakRing);                // min / max over the last PEAK_N frames, drawn when decimating
  }

  // ----------------------------------------------------------- derived data
  const meas = [null, null];
  let measDirty = true, lastMeasT = 0, measK = 0, measBusy = false;
  const volts = [null, null];
  let spec = null;
  function ensureVolts() {
    if (!cur || cur.hdr.roll) return false;
    const { hdr, data, npts } = cur;
    for (let k = 0; k < cur.nch && k < 2; k++) {
      if (!volts[k] || volts[k].length !== npts) volts[k] = new Float32Array(npts);
      const hc = hdr.ch[k];
      const v = volts[k], o = k * npts;
      if (cur.fp) {
        const q = hc.vdiv / (hc.cpd || 1);
        for (let i = 0; i < npts; i++) v[i] = (data[o + i] / 256 - hc.zero) * q;
        continue;
      }
      const lut = C.voltLut(luts[k], hc.zero, hc.cpd, hc.vdiv);
      for (let i = 0; i < npts; i++) v[i] = lut[data[o + i]];
    }
    return true;
  }
  // ADC clipping per channel: 1 = stuck at top (code 255), -1 = bottom (0), 0 = ok
  const clip = [0, 0];
  function checkClip() {
    clip[0] = clip[1] = 0;
    if (!cur || cur.hdr.roll) return;
    const { data, npts } = cur, q = cur.fp ? 256 : 1;
    for (let k = 0; k < cur.nch && k < 2; k++) {
      let hi = 0, lo = 0;
      for (let i = k * npts, e = i + npts; i < e; i++) { const s = data[i]; if (s >= 254 * q) hi++; else if (s <= q) lo++; }
      const lim = npts / 50;
      clip[k] = hi > lim ? 1 : lo > lim ? -1 : 0;
    }
  }
  function computeMeas(force) {
    const now = performance.now();
    if (isStream()) {
      if (!streamOn() || (!force && !measK && now - lastMeasT < 90)) return;
      if (!measK) lastMeasT = now;
      measDirty = false; measBusy = true;
      for (let k = force ? 0 : measK; k < 2; k++) {
        clip[k] = chOn(k) ? store.clip(k, Math.ceil(sv.left), Math.floor(sv.left + sv.spanS)) : 0;
        const want = MEAS.some(([id]) => UI.meas[id] && UI.meas[id][k]);
        meas[k] = null;
        if (!((want || k === srcCh()) && chOn(k))) continue;
        const a = Math.ceil(sv.left), b = Math.floor(sv.left + sv.spanS);
        const w = store.windowDecim(k, a, b, dbuf);              // whole screen, <= 8k points
        if (w.n < 8) continue;
        const m = DSP.measure(dbuf.subarray(0, w.n), sv.sr / w.step);
        if (w.step > 1) {                                        // peaks from every sample, not from the means
          const r = store.rangeVolts(k, a, b);
          if (r) { m.vmax = r.mx; m.vmin = r.mn; m.vpp = r.mx - r.mn; }
        }
        meas[k] = m;
        if (!k && !force) { measK = 1; measDirty = true; return; }   // two screens of samples in one frame miss vsync: the second channel takes the next
      }
      measK = 0;
      measExtra();
      renderMeas();
      return;
    }
    if (!cur || (!force && now - lastMeasT < 90)) return;
    lastMeasT = now; measDirty = false;
    if (!ensureVolts()) { meas[0] = meas[1] = null; renderMeas(); return; }
    for (let k = 0; k < 2; k++) {
      const want = MEAS.some(([id]) => UI.meas[id] && UI.meas[id][k]);
      meas[k] = (want || k === srcCh()) && chOn(k) && volts[k] ? DSP.measure(volts[k], cur.hdr.sr) : null;
    }
    measExtra();
    renderMeas();
  }
  // ---- CH2-CH1 phase / delay, running statistics (min/max/mean/sigma of the last N updates), voltage histogram
  const dbuf2 = new Float32Array(8192), pair = {};            // pair: {phase, delay} of the last update (NaN = none)
  const stats = {};                                            // key -> ring of the last 256 values
  let statKey = '', histData = null;
  const HB = 64;                                               // histogram rows over the screen height (+2 clamp bins)
  function chanSeg(k, buf) {                                   // visible window of channel k as volts -> {v,n,fs} | null
    if (isStream()) {
      if (!streamOn()) return null;
      const w = store.windowDecim(k, Math.ceil(sv.left), Math.floor(sv.left + sv.spanS), buf);
      return w.n >= 8 ? { v: buf, n: w.n, fs: sv.sr / w.step } : null;
    }
    return cur && !cur.hdr.roll && ensureVolts() && volts[k] ? { v: volts[k], n: cur.npts, fs: cur.hdr.sr } : null;
  }
  function statPush(key, x) {
    if (!isFinite(x)) return;
    const q = stats[key] || (stats[key] = { r: new Float64Array(256), n: 0, i: 0 });
    q.r[q.i] = x; q.i = (q.i + 1) & 255; if (q.n < 256) q.n++;
  }
  function statOf(key) {
    const q = stats[key];
    if (!q || !q.n) return null;
    const n = Math.min(q.n, UI.mstatN);
    let mn = Infinity, mx = -Infinity, sum = 0;
    for (let j = 0; j < n; j++) { const x = q.r[(q.i - 1 - j) & 255]; if (x < mn) mn = x; if (x > mx) mx = x; sum += x; }
    const mean = sum / n; let sq = 0;
    for (let j = 0; j < n; j++) { const d = q.r[(q.i - 1 - j) & 255] - mean; sq += d * d; }
    return { mn, mx, mean, sd: n > 1 ? Math.sqrt(sq / (n - 1)) : 0, n };
  }
  function statsReset() { for (const k in stats) delete stats[k]; }
  function measExtra() {
    const live = S.run !== false && !(isStream() && sv.hist);
    const key = [S.tdiv, S.acq.mode, isStream() ? Math.round(sv.spanS) + ':' + (store ? store.resets : 0) : 0].join('|');
    if (key !== statKey) { statKey = key; statsReset(); }
    pair.phase = pair.delay = NaN;
    if ((UI.mpair.phase || UI.mpair.delay) && chOn(0) && chOn(1) && AnLib.m) {
      const a = chanSeg(0, dbuf), b = a && chanSeg(1, dbuf2);
      if (a && b && a.n === b.n) {
        const r = AnLib.m.measure.phaseDelay(a.v, b.v, a.n, a.fs);
        pair.phase = r.phase; pair.delay = r.delay;
      }
    }
    histData = null;
    if (UI.hist && UI.view === 'yt' && chOn(UI.active)) {
      const k = UI.active, a = AnLib.m && chanSeg(k, dbuf);
      if (a) {
        const c = S.ch[k], top = 4 * c.vdiv - c.offset, bot = -4 * c.vdiv - c.offset, dv = (top - bot) / HB;
        const bins = new Float32Array(HB + 2);
        AnLib.m.measure.histogram(a.v, a.n, HB + 2, bot - dv, top + dv, bins);
        let mx = 1; for (let i = 1; i <= HB; i++) if (bins[i] > mx) mx = bins[i];
        histData = { k, bins, mx };
      }
    }
    if (!UI.mstat || !live) return;
    for (const [id] of MEAS) for (let k = 0; k < 2; k++) if (UI.meas[id] && UI.meas[id][k] && meas[k]) statPush(id + k, meas[k][id]);
    for (const [id] of PAIR) if (UI.mpair[id]) statPush(id, pair[id]);
  }
  const MF = { v: (x) => C.fmtV(x), f: (x) => C.fmtF(x), t: (x) => C.fmtT(x), p: (x) => C.fmtPct(x), a: (x) => (isFinite(x) ? C.fmtNum(x, 3) + '°' : '—') };
  function statTxt(key, kind) {
    const t = UI.mstat && statOf(key);
    if (!t) return '';
    const f = MF[kind];
    return '<span class="s"> мин ' + f(t.mn) + ' · макс ' + f(t.mx) + ' · ср ' + f(t.mean) + ' · σ ' + f(t.sd) + ' · n ' + t.n + '</span>';
  }
  function renderMeas() {
    const box = $('#meas');
    let h = '';
    for (const [id, name, kind] of MEAS) {
      for (let k = 0; k < 2; k++) {
        if (!(UI.meas[id] && UI.meas[id][k]) || !meas[k]) continue;
        h += '<span class="m k' + k + '"><span class="n">' + name + ' </span><span class="v">' + MF[kind](meas[k][id]) + '</span>' + statTxt(id + k, kind) + '</span>';
      }
    }
    for (const [id, name, kind] of PAIR) {
      if (UI.mpair[id]) h += '<span class="m"><span class="n">' + name + ' 2−1 </span><span class="v">' + MF[kind](pair[id]) + '</span>' + statTxt(id, kind) + '</span>';
    }
    if (box._h !== h) { box.innerHTML = h; box._h = h; }
  }
  function computeSpec() {
    spec = null;
    if (isStream()) {
      if (!streamOn()) return;
      const k = Math.min(UI.fftSrc, 1);
      const w = store.windowDecim(k, Math.ceil(sv.left), Math.floor(sv.left + sv.spanS), fbuf), n = w.n, fs = sv.sr / w.step;
      if (n < 16) return;
      const r = DSP.fft(fbuf.subarray(0, n), fs, UI.fftWin);
      spec = { k, db: r.dbv, nb: r.dbv.length, binHz: r.freqs.length > 1 ? r.freqs[1] : fs / 4096, fmax: fs / 2, t: performance.now(),
        x: fbuf, n, fs };
      let bi = 2, bv = -Infinity;
      for (let i = 2; i < spec.nb; i++) if (spec.db[i] > bv) { bv = spec.db[i]; bi = i; }
      spec.pk = { f: r.freqs[bi], db: bv };
      finishSpec(spec);
      return;
    }
    if (!cur || cur.hdr.roll || !ensureVolts()) return;
    const k = Math.min(UI.fftSrc, cur.nch - 1);
    const r = DSP.fft(volts[k], cur.hdr.sr, UI.fftWin);
    spec = { k, db: r.dbv, nb: r.dbv.length, binHz: r.freqs.length > 1 ? r.freqs[1] : cur.hdr.sr / 4096, fmax: cur.hdr.sr / 2,
      x: volts[k], n: cur.npts, fs: cur.hdr.sr };
    let bi = 2, bv = -Infinity;
    for (let i = 2; i < spec.nb; i++) if (spec.db[i] > bv) { bv = spec.db[i]; bi = i; }
    spec.pk = { f: r.freqs[bi], db: bv };
    finishSpec(spec);
  }
  // ---- spectrum averaging (exp N / max-hold), peak table, waterfall; on top of the dBV spectrum from DSP.fft
  // averaging runs on linear peak-volt magnitudes (analysis/fft.js SpectrumAverager); the result goes back to dB
  let fftAv = null, fftMag = null;
  const WF_W = 512, WF_H = 128;
  const wf = { key: '', cv: null, ctx: null, img: null, row: new Uint8Array(WF_W), lut: null, rows: 0 };
  function wfLut() {                                       // 0..255 -> r,g,b: black-blue-cyan-yellow-white
    const l = new Uint8Array(256 * 3), st = [[0, 0, 0, 20], [0.25, 20, 40, 160], [0.5, 30, 190, 210], [0.75, 250, 220, 40], [1, 255, 255, 255]];
    for (let i = 0; i < 256; i++) {
      const f = i / 255; let a = st[0], b = st[1];
      for (let j = 1; j < st.length; j++) if (f <= st[j][0]) { a = st[j - 1]; b = st[j]; break; }
      const w = (f - a[0]) / (b[0] - a[0] || 1);
      for (let q = 0; q < 3; q++) l[i * 3 + q] = a[q + 1] + (b[q + 1] - a[q + 1]) * w;
    }
    return l;
  }
  function wfPush(db, nb, key) {
    if (!wf.cv) {
      wf.cv = document.createElement('canvas'); wf.cv.width = WF_W; wf.cv.height = WF_H;
      wf.ctx = wf.cv.getContext('2d'); wf.img = wf.ctx.createImageData(WF_W, WF_H); wf.lut = wfLut();
    }
    if (wf.key !== key) { wf.key = key; wf.img.data.fill(0); wf.rows = 0; }
    AnLib.m.fft.waterfallRow(db, nb, wf.row, WF_W, UI.fftRef - 8 * UI.fftDb, UI.fftRef);
    const d = wf.img.data, rb = WF_W * 4;
    d.copyWithin(rb, 0, rb * (WF_H - 1));                  // scroll down one row, newest on top
    for (let x = 0; x < WF_W; x++) { const v = wf.row[x] * 3, o = x * 4; d[o] = wf.lut[v]; d[o + 1] = wf.lut[v + 1]; d[o + 2] = wf.lut[v + 2]; d[o + 3] = 255; }
    wf.ctx.putImageData(wf.img, 0, 0); wf.rows++;
  }
  function finishSpec(sp) {
    const F = AnLib.m && AnLib.m.fft;
    if (!F) return;
    const nb = sp.nb, df = sp.binHz;
    if (!fftMag || fftMag.length < nb) fftMag = new Float64Array(nb);
    const mag = fftMag.subarray(0, nb);
    for (let i = 0; i < nb; i++) mag[i] = Math.pow(10, sp.db[i] / 20) * Math.SQRT2;       // dBV rms -> volts peak
    const mode = UI.fftAvg | 0;
    if (mode) {
      const key = [sp.k, nb, sp.fs, UI.fftWin, mode, store ? store.resets : 0].join('|');
      if (!fftAv || fftAv.key !== key) fftAv = { key, a: new F.SpectrumAverager(nb, mode < 0 ? 'peak' : 'exp', mode < 0 ? 1 : mode) };
      fftAv.a.add(mag); fftAv.a.result(mag);
      let bi = 2, bv = -Infinity;
      for (let i = 0; i < nb; i++) { const d = 20 * Math.log10(Math.max(mag[i] * Math.SQRT1_2, 1e-12)); sp.db[i] = d; if (i >= 2 && d > bv) { bv = d; bi = i; } }
      sp.pk = { f: bi * df, db: bv };
      sp.avg = fftAv.a.count;
    } else { fftAv = null; sp.avg = 0; }
    sp.peaks = null;
    if (UI.fftPk) {
      const flat = UI.fftWin === 'flattop' || UI.fftWin === 'rect';
      sp.peaks = F.findPeaks(mag, df, { max: 5, minDist: 4, from: 2, minAmp: Math.pow(10, (UI.fftRef - 8 * UI.fftDb) / 20) * Math.SQRT2, ampRaw: flat });
    }
    if (UI.fftWf && UI.view === 'fft' && (S.run !== false && !(isStream() && sv.hist))) wfPush(sp.db, nb, [sp.k, nb, sp.fs, UI.fftRef, UI.fftDb, store ? store.resets : 0].join('|'));
  }

  // protocol decoder input (web/anpanel.js): visible samples as volts + sample -> canvas x
  function anData() {
    if (isStream()) {
      if (!streamOn()) return null;
      const n0 = streamVolts(0), n1 = streamVolts(1), n = Math.min(n0, n1) || n0;
      if (n < 16) return null;
      const s0 = Math.min(Math.floor(sv.left + sv.spanS), store.head) - n0, L = sv.left, sp = sv.spanS, cw = geo.cw;
      return { a: mbuf[0], b: mbuf[1], n, two: n1 >= 16, fs: sv.sr, xOf: (s) => (s0 + s - L) / sp * cw };
    }
    if (!cur || cur.hdr.roll || !ensureVolts()) return null;
    const n = cur.npts, cw = geo.cw;
    return { a: volts[0], b: volts[1] || volts[0], n, two: cur.nch > 1, fs: cur.hdr.sr, xOf: (s) => s / (n - 1) * cw, frame: true, key: cur, clip };
  }

  // host for the CAN log / ignition panels: continuous stream access + "show this packet"
  const anHost = {
    // CAN on two wires in frame mode: CH1 = CAN_H, CH2 = CAN_L, 100 us/div = 4 MS/s, 1 ms window: 8 samples per bit at
    // 500k and 2-4 whole frames per capture (the trigger point is fixed at the centre on this scope)
    canPreset() {
      if (S.acq.mode === 'stream' || S.acq.mode === 'roll') setPath('acq.mode', 'normal', true);
      for (const k of [0, 1]) { setPath('ch.' + k + '.on', true, true); setPath('ch.' + k + '.coupling', 'DC', true); setPath('ch.' + k + '.vdiv', 1, true); setPath('ch.' + k + '.offset', 0, true); }
      setPath('tdiv', 1e-4, true);
      setPath('trig.source', 0, true); setPath('trig.slope', 'rise', true); setPath('trig.level', 3.0, true); setPath('trig.mode', 'auto', true);
      if (S.run === false) cmd('run');
    },
    // «Авто»: применить набор настроек из каталога (autopanel.js); канал = null -> выключить
    apply(s) {
      setPath('acq.mode', s.acq, true);
      s.ch.forEach((c, k) => {
        if (!c) { setPath('ch.' + k + '.on', false, true); return; }
        setPath('ch.' + k + '.on', c.on, true); setPath('ch.' + k + '.coupling', c.coupling, true);
        setPath('ch.' + k + '.probe', c.probe, true); setPath('ch.' + k + '.vdiv', c.vdiv, true); setPath('ch.' + k + '.offset', c.offset, true);
      });
      setPath('tdiv', s.tdiv, true);
      setPath('trig.source', s.trig.source, true); setPath('trig.slope', s.trig.slope, true); setPath('trig.level', s.trig.level, true); setPath('trig.mode', s.trig.mode, true);
      if (S.run === false) cmd('run');
    },
    set(path, value) { setPath(path, value, true); },
    /** software trigger picked by the auto panel: {type, ...} over UI.st, null takes back only what it set */
    softTrig(st) {
      if (st) Object.assign(UI.st, st, { auto: true }); else if (UI.st.auto) Object.assign(UI.st, { type: 'edge', auto: false }); else return;
      saveUI(); syncSoft(); dirty = true;
    },
    view() { return { tdiv: S.tdiv, level: S.trig.level, run: S.run !== false, rec: !!(window.RecPanel && RecPanel.state.rec.on), ch: S.ch.map((c) => ({ on: c.on, vdiv: c.vdiv, probe: c.probe || 1 })) }; },
    marks: (a, step, n) => (window.Probe ? Probe.marks(a, step, n) : null),
    stream() { return streamOn() && store ? { store, fs: sv.sr, two: chOn(0) && chOn(1), on: [chOn(0), chOn(1)], end: sv.hist ? Math.floor(sv.left + sv.spanS) : store.head } : null; },
    jump(i0, i1) {
      if (!streamOn() || !store) return;
      enterHist();
      const span = Math.max(64, Math.min(3 * Math.max(1, i1 - i0), store.lspan));
      sv.span = span; sv.spanS = span; sv.right = (i0 + i1) / 2 + span / 2; sv.left = sv.right - span; sv.lastRight = sv.right;
      if (UI.view !== 'yt') setUI('view', 'yt');
      dirty = true;
    },
  };
  function bindMath() {
    const op = $('#mathOp'), vd = $('#mathVdiv'), of = $('#mathOff');
    if (!op) return;
    op.value = UI.mathOp; vd.value = UI.mathVdiv; of.value = UI.mathOff;
    op.addEventListener('change', () => { UI.mathOp = op.value; saveUI(); dirty = true; });
    vd.addEventListener('change', () => { UI.mathVdiv = +vd.value > 0 ? +vd.value : 1; vd.value = UI.mathVdiv; saveUI(); dirty = true; });
    of.addEventListener('change', () => { UI.mathOff = +of.value || 0; saveUI(); dirty = true; });
  }

  // ------------------------------------------------------------ stream mode
  // Continuous G samples live in OscStream.Store (history ring + min/max pyramid).  Display modes:
  //  roll  - newest at the right edge, scrolls smoothly (rAF), time axis from the measured sample rate
  //  sweep - software trigger on the newest level crossing (UI.strView auto: <50 ms/div)
  //  hist  - frozen window anywhere in the history (drag to pan, wheel/pinch zoom down to samples)
  let store = null, streamTdiv = 5e-3, strRecvT = 0, prevTdiv = 0, wasStream = false, frozen = false, singleArm = -1, singleDone = false;
  const roll = new OscStream.RollHead();
  const sv = { hist: false, byStop: false, right: 0, span: 0, mode: 'roll', left: 0, spanS: 0, ref: 0, sr: 0, vsr: 0, sweepT: -1, searched: 0,
    lastRight: 0, ok: false, stale: false, resets: -1, key: '' };
  const mbuf = [new Float32Array(65536), new Float32Array(65536)], fbuf = new Float32Array(8192);
  const dbuf = new Float32Array(8192);        // decimated whole-screen window for the measurements
  // Raw ring sized for the GB stream (2.5-2.7 MS/s on one channel, 1.25 MS/s x 2): 384 Mi samples per channel = ~150 s
  // raw at 2.7 MS/s (~320 s on two channels), so a 10 s/div record still zooms down to single samples; min/max blocks
  // 2^20 x 4096 = ~26 min.  Pages are only committed when written; a browser refusing the size falls back to smaller rings.
  function ST() {
    // Sizes tried from the largest down (RangeError / OOM -> next); navigator.deviceMemory (GiB, capped at 8 by the
    // browser) skips sizes that would take more than ~1/4 of RAM for both channels.
    const dm = navigator.deviceMemory, maxCap = dm ? dm * (1 << 30) / 8 : Infinity;
    for (const cap of [384 << 20, 256 << 20, 1 << 27, 1 << 26, 1 << 25, 1 << 24]) {
      if (store) break;
      if (cap > maxCap && cap > (1 << 24)) continue;
      try { store = new OscStream.Store(cap, 2, 1 << 20); console.info('stream ring: ' + (cap >> 20) + ' MiB/channel' + (dm ? ' (deviceMemory ' + dm + ' GiB)' : '')); }
      catch (e) { console.warn('stream ring', cap, e); }
    }
    return store;
  }
  function isStream() { return frozen || S.acq.mode === 'stream' || S.acq.mode === 'roll' || S.tdiv >= streamTdiv * 0.999; }
  const streamOn = () => sv.ok && isStream();
  /** time (s) at screen fraction f (0..1): relative to the trigger (sweep) or to the newest sample */
  const tOfFrac = (f) => streamOn() ? (sv.left + f * sv.spanS - sv.ref) / sv.vsr : (f - S.trig.pos) * 10 * S.tdiv;

  function trackSingle() {                  // software SINGLE: arm at the current head, capture the next crossing
    const armed = S.trig.mode === 'single' && S.run !== false;
    if (!armed) { singleArm = -1; singleDone = false; return; }
    if (singleArm < 0 && !singleDone) { singleArm = ST().head; sv.sweepT = -1; sv.searched = 0; sv.hist = false; sv.byStop = false; }
  }
  const STNAME = { edge: 'фронт', pulse: 'длит.', glitch: 'глитч', runt: 'рант', window: 'окно', timeout: 'таймаут' };
  const fmtTin = (x) => (x ? C.fmtT(x) : '0'), fmtVin = (x) => C.fmtV(x);
  /** panel <-> UI.st: field id, key, parser, formatter */
  const SOFT_IN = [['#stW1', 'w1', (t) => SoftTrig.parseTime(t), fmtTin], ['#stW1b', 'w1', (t) => SoftTrig.parseTime(t), fmtTin], ['#stW2', 'w2', (t) => SoftTrig.parseTime(t), fmtTin],
    ['#stLo', 'lo', SoftTrig.parseVolt, fmtVin], ['#stHi', 'hi', SoftTrig.parseVolt, fmtVin], ['#stHold', 'hold', (t) => SoftTrig.parseTime(t), fmtTin]];
  function syncSoft() {
    const st = UI.st, box = $('#stSoft');
    box.hidden = !isStream();
    $('#stType').value = st.type; $('#stPol').value = st.pol; $('#stCond').value = st.cond; $('#stWmode').value = st.wmode;
    for (const [id, key, , fmt] of SOFT_IN) { const el = $(id); if (el !== document.activeElement) { el.value = fmt(st[key]); el.classList.remove('bad'); } }
    for (const el of $$('#stSoft [data-for]')) {
      const f = el.dataset.for.split(' ');
      el.hidden = !(f.includes(st.type) || (f.includes('pulse2') && st.type === 'pulse' && (st.cond === 'in' || st.cond === 'out')));
    }
    if (st.type !== 'edge' || st.hold > 0) AnLib.load().then((m) => { if (!m) toast(AnLib.err); dirty = true; });
  }
  function setSoft(key, val) { UI.st[key] = val; UI.st.auto = false; saveUI(); syncSoft(); dirty = true; }
  function bindSoft() {
    for (const [id, key] of [['#stType', 'type'], ['#stPol', 'pol'], ['#stCond', 'cond'], ['#stWmode', 'wmode']]) $(id).addEventListener('change', (e) => setSoft(key, e.target.value));
    for (const [id, key, parse, fmt] of SOFT_IN) {
      const el = $(id);
      el.addEventListener('change', () => {
        const v = parse(el.value);
        if (!isFinite(v) || (key !== 'lo' && key !== 'hi' && v < 0)) { el.classList.add('bad'); return; }
        setSoft(key, v); el.value = fmt(v);
      });
    }
  }
  /** jump the (frozen) window to the previous / next software-trigger event */
  function stepEvent(dir) {
    if (!streamOn() || !softTr || !softActive()) { toast('нет программной синхронизации'); return; }
    const tp = S.trig.pos, ref = sv.mode === 'sweep' ? sv.sweepT : sv.left + tp * sv.spanS;
    const i = dir > 0 ? softTr.after(ref) : softTr.before(ref);
    if (i < 0) { toast(dir > 0 ? 'дальше событий нет' : 'раньше событий нет'); return; }
    enterHist();
    sv.right = softTr.pos[i] + (1 - tp) * sv.spanS; sv.lastRight = sv.right; dirty = true;
  }
  function drawHist(c, cw, chh) {
    const h = histData, bh = chh / HB, w = cw * 0.16, col = CHCSS[h.k];
    c.save(); c.globalAlpha = 0.4; c.fillStyle = col;
    for (let i = 0; i < HB; i++) {
      const n = h.bins[i + 1];
      if (n > 0) { const bw = Math.max(1, n / h.mx * w); c.fillRect(cw - bw, chh - (i + 1) * bh, bw, Math.max(1, bh - 0.5)); }
    }
    c.restore();
  }
  let stCntTxt = '';
  function drawSoftEvents(c, cw, chh) {
    const st = UI.st, [i0, i1] = softTr.range(sv.left, sv.left + sv.spanS);
    if (i1 - i0 < 400) {
      c.fillStyle = '#ffb020';
      for (let i = i0; i < i1; i++) {
        const x = (softTr.pos[i] - sv.left) / sv.spanS * cw;
        c.fillRect(Math.round(x) - 0.5, 0, 1, 8);
        c.beginPath(); c.moveTo(x - 4, 0); c.lineTo(x + 4, 0); c.lineTo(x, 6); c.closePath(); c.fill();
      }
    }
    if (st.type === 'runt' || st.type === 'window') {
      c.save(); c.setLineDash([4, 4]); c.strokeStyle = 'rgba(255,176,32,0.6)'; c.lineWidth = 1;
      for (const v of [st.lo, st.hi]) { const y = Math.round(yOfCh(srcCh(), v)) + 0.5; c.beginPath(); c.moveTo(0, y); c.lineTo(cw, y); c.stroke(); }
      c.restore();
    }
    const t = softTr.pos.length + ' соб.' + (i1 > i0 ? ' · на экране ' + (i1 - i0) : '');
    if (t !== stCntTxt) { stCntTxt = t; $('#stCnt').textContent = t; }
  }
  // software trigger (analysis/trigger.js, lazily loaded): everything but a plain edge without holdoff
  let softTr = null;
  const softActive = () => (UI.st.type !== 'edge' || UI.st.hold > 0) && !!(AnLib.m && AnLib.m.trigger);
  function softT() { return softTr || (softTr = new SoftTrig(AnLib.m.trigger.Trigger)); }
  function computeStreamView(now) {
    sv.ok = false;
    if (!store || store.seg < 0 || store.head <= store.tail) return false;
    const sr = store.sr || store.nominal;
    if (!(sr > 0)) return false;
    const head = store.head, tail = store.tail, ltail = store.ltail;
    sv.sr = sr; sv.vsr = store.vsr || sr;
    const span = Math.max(10, Math.min(sv.span > 0 ? sv.span : 10 * S.tdiv * sv.vsr, store.lspan));
    sv.spanS = span;
    if (store.resets !== sv.resets) {
      sv.resets = store.resets; sv.sweepT = -1; sv.searched = 0; roll.snap();
      if (sv.hist && !sv.byStop) sv.hist = false;
    }
    if (S.run === false && !sv.hist) { sv.hist = true; sv.byStop = true; sv.right = Math.min(sv.lastRight || head, head); }
    if (S.run !== false && sv.hist && sv.byStop) { sv.hist = false; sv.byStop = false; roll.snap(); }
    if (sv.hist) {
      sv.right = Math.max(ltail + 1, Math.min(sv.right, head));
      sv.mode = 'hist'; sv.left = sv.right - span; sv.ref = head; sv.stale = false;
    } else {
      let m = UI.strView;
      if (m === 'auto') m = S.tdiv >= 0.05 - 1e-9 && UI.st.type === 'edge' ? 'roll' : 'trig';
      const sw = m === 'trig' || singleArm >= 0;
      sv.mode = 'roll';
      if (sw) {
        const src = srcCh(), tp = S.trig.pos, need = (1 - tp) * span, hiLim = Math.floor(head - need);
        const c = store.calAt(head - 1).ch[src], rise = S.trig.slope !== 'fall';
        const T = c.zero + S.trig.level * c.cpd / c.vdiv;
        const soft = softActive(), st = UI.st;
        const key = [src, tp, span, T, rise, soft ? JSON.stringify(st) + S.trig.level : ''].join('|');
        if (key !== sv.key) { sv.key = key; sv.sweepT = -1; sv.searched = 0; }
        if (sv.sweepT >= 0 && sv.sweepT < tail) sv.sweepT = -1;
        if (soft) {                                              // pulse/glitch/runt/window/timeout/holdoff via analysis/trigger.js
          // vsr, not sr: sr moves with each chunk, a width that rounds one sample off is a new config, and that rescans 4 screens on this thread
          const cfg = SoftTrig.makeCfg(st, S.trig.level, S.trig.slope, 2 * c.vdiv / (c.cpd || 1), sv.vsr);
          try { softT().scan(store, src, cfg, Math.max(4 * span, 1 << 18), 1 << 21); } catch (e) { toast('триггер: ' + e.message); UI.st.type = 'edge'; syncSoft(); }
          const ix = softT().newest(hiLim, Math.max(tail, hiLim - Math.max(8 * span, 1 << 20)));
          if (ix >= 0 && softT().pos[ix] > sv.sweepT) sv.sweepT = softT().pos[ix];
          sv.searched = hiLim;
        } else {
          const from = Math.max(Math.floor(sv.sweepT), sv.searched - 1, hiLim - Math.max(4 * span, 1 << 18), tail);
          if (hiLim > from) {
            const t = store.findTrigger(src, from, hiLim + 1, T, rise, store.trigHyst(src, hiLim - Math.max(4 * span, 1 << 18), hiLim, T, rise));
            if (t >= 0) sv.sweepT = store.crossFrac(src, t, T);          // sub-sample position: the sweep does not jitter by a sample
            sv.searched = hiLim;
          }
        }
        if (singleArm >= 0 && sv.sweepT > singleArm) {            // captured: freeze and stop the server stream
          singleArm = -1; singleDone = true;
          sv.hist = true; sv.byStop = true; sv.right = sv.sweepT + need; sv.mode = 'hist';
          sv.left = sv.right - span; sv.ref = head; sv.stale = false;
          cmd('stop'); toast('SINGLE: захвачено');
          sv.lastRight = sv.right; sv.ok = true; return true;
        }
        sv.stale = sv.sweepT < 0 || (head - sv.sweepT) > 2 * span + 0.1 * sr;
        if (singleArm < 0 && sv.sweepT >= 0 && !(S.trig.mode === 'auto' && sv.stale)) {
          sv.mode = 'sweep'; sv.left = sv.sweepT - tp * span; sv.ref = sv.sweepT;
        }
      }
      if (sv.mode === 'roll') {
        const r = roll.step(now, head, sr);
        sv.right = r; sv.left = r - span; sv.ref = head;
      }
    }
    sv.lastRight = sv.left + span;
    sv.ok = true;
    return true;
  }
  function enterHist() {                     // freeze the window where it is (user started panning)
    if (sv.hist) return;
    sv.hist = true; sv.byStop = false; sv.right = sv.lastRight || (store ? store.head : 0);
  }
  function goLive() {
    sv.hist = false; sv.byStop = false; sv.span = 0; roll.snap(); dirty = true;
    if (S.run === false) cmd('run');
  }
  function zoomView(f, fx) {                 // f > 1 zoom out; fx = anchor fraction (hist only)
    if (!sv.ok) return;
    const a = sv.spanS, b = Math.max(10, Math.min(a * f, store.lspan));
    if (sv.hist) { const anchor = sv.left + fx * a; sv.right = anchor + (1 - fx) * b; }
    else sv.right = sv.left + a;
    sv.span = b; sv.spanS = b; sv.left = sv.right - b; sv.lastRight = sv.right; dirty = true;     // immediate: several wheel events per frame
  }
  function streamVolts(k, n) {               // newest part of the visible window as volts
    return store.window(k, Math.ceil(sv.left), Math.floor(sv.left + sv.spanS), mbuf[k]);
  }

  // ---- math channel M = CH1 op CH2 (volts, own V/div and offset); frame and stream mode, yt view only
  const MATH_COL = [1, 0.35, 0.9], mathN = 16384;
  const mw = [new Float32Array(mathN), new Float32Array(mathN), new Float32Array(mathN)];
  let mfv = null;
  const mathOn = () => UI.mathOp !== 'off' && !!window.MathCh && UI.view === 'yt';
  const mathVdiv = () => (UI.mathVdiv > 0 ? UI.mathVdiv : 1);
  function mathTraceStream(traces) {
    if (!chOn(0) || !chOn(1)) return;
    const W = geo.W, H = geo.H, a = Math.ceil(sv.left), b = Math.floor(sv.left + sv.spanS);
    const r0 = store.windowDecim(0, a, b, mw[0]), r1 = store.windowDecim(1, a, b, mw[1]);
    const n = Math.min(r0.n, r1.n);
    if (n < 2 || r0.step !== r1.step) return;
    MathCh.combine(mw[0], mw[1], n, UI.mathOp, mw[2]);
    const k = W / sv.spanS, r = MathCh.traceVolts(mw[2], n, (r0.a + (r0.step - 1) / 2 - sv.left) * k, r0.step * k, W, H, mathVdiv(), UI.mathOff, mathBuf[0]);
    if (r.count) traces.push({ v: mathBuf[0], count: r.count, prim: r.prim, color: MATH_COL, ch: null });
  }
  function mathTraceFrame(traces) {
    if (!cur || cur.nch < 2 || cur.hdr.roll || !ensureVolts()) return;
    const W = geo.W, H = geo.H, n = cur.npts, xm = C.xMap(n, cur.hdr.sr, cur.hdr.trig_pos, S.tdiv, S.trig.pos, W);
    if (!mfv || mfv.length !== n) mfv = new Float32Array(n);
    MathCh.combine(volts[0], volts[1], n, UI.mathOp, mfv);
    const r = MathCh.traceVolts(mfv, n, xm.x0, xm.dx, W, H, mathVdiv(), UI.mathOff, mathBuf[0]);
    if (r.count) traces.push({ v: mathBuf[0], count: r.count, prim: r.prim, color: MATH_COL, ch: null });
  }

  function buildSceneStream() {
    const W = geo.W, H = geo.H, traces = [];
    let pts = false;
    if (sv.ok) {
      if (UI.view === 'fft') {
        if (spec) {
          const r = C.traceSpectrum(spec.db, spec.nb, spec.binHz, spec.fmax, UI.fftRef, UI.fftDb, W, H, bufs[0]);
          traces.push({ v: bufs[0], count: r.count, prim: 'strip', color: COL[spec.k], ch: null });
        }
      } else {
        const dots = UI.draw === 'dots', pps = W / sv.spanS;
        for (let k = 0; k < 2; k++) {
          if (!chOn(k)) continue;
          const tui = { vdiv: S.ch[k].vdiv, offset: S.ch[k].offset, H, hires: UI.hires };
          // few samples per screen: band-limited (sinc) interpolation instead of straight lines between samples
          const r = UI.sinc && !dots && !(UI.hires > 1) && pps >= 2
            ? store.traceSinc(k, sv.left, sv.spanS, W, tui, bufs[k], DSP.sinc, pps >= 16 ? 16 : pps >= 8 ? 8 : pps >= 3 ? 4 : 2)
            : store.trace(k, sv.left, sv.spanS, W, tui, bufs[k]);
          if (!r.count) continue;
          traces.push({ v: bufs[k], count: r.count, prim: dots && r.prim === 'strip' ? 'points' : r.prim, color: COL[k], ch: k });
          if (r.prim === 'strip' && !dots && pps >= 3) {
            const n = store.points(k, sv.left, sv.spanS, W, { vdiv: S.ch[k].vdiv, offset: S.ch[k].offset, H, hires: UI.hires }, bufs[2 + k]);
            traces.push({ v: bufs[2 + k], count: n, prim: 'points', color: COL[k], ch: k }); pts = true;
          }
        }
        if (dots) pts = true;
        if (mathOn()) mathTraceStream(traces);
      }
    }
    return { traces, persist: { on: false }, thick: !!UI.thick, psize: pts ? Math.max(3, Math.round(3 * geo.dpr)) : undefined };
  }

  // ---------------------------------------------------------------- scene
  function buildScene(isNew) {
    if (isStream()) return buildSceneStream();
    const W = geo.W, H = geo.H;
    const traces = [];
    const P = { on: false };
    if (cur) {
      const { hdr, data, npts } = cur;
      const dots = UI.draw === 'dots';
      const LU = cur.fp ? luts16 : luts, LX = cur.fp ? lutx16 : lutx;
      if (UI.view === 'fft') {
        if (spec) {
          const k = spec.k;
          const r = C.traceSpectrum(spec.db, spec.nb, spec.binHz, spec.fmax, UI.fftRef, UI.fftDb, W, H, bufs[0]);
          traces.push({ v: bufs[0], count: r.count, prim: 'strip', color: COL[k], ch: null });
        }
      } else if (UI.view === 'xy' && cur.nch >= 2 && !hdr.roll) {
        const h0 = hdr.ch[0], h1 = hdr.ch[1];
        C.xLut(LX, h0.zero, h0.cpd, h0.vdiv, S.ch[0].vdiv, S.ch[0].offset, W);
        C.yLut(LU[1], h1.zero, h1.cpd, h1.vdiv, S.ch[1].vdiv, S.ch[1].offset, H);
        const r = C.xyCodes(data, 0, data, npts, npts, LX, LU[1], bufs[0], dots ? 'points' : 'strip');
        traces.push({ v: bufs[0], count: r.count, prim: r.prim, color: [0.45, 1, 0.55], ch: 0 });
        if (UI.persist) { P.on = true; }
      } else {
        for (let k = 0; k < cur.nch && k < 2; k++) {
          if (!chOn(k) || (hdr.ch[k] && hdr.ch[k].on === false)) continue;
          const hc = hdr.ch[k];
          C.yLut(LU[k], hc.zero, hc.cpd, hc.vdiv, S.ch[k].vdiv, S.ch[k].offset, H);
          let r;
          if (hdr.roll) {                       // min/max pairs per bucket
            const nb = npts >> 1, o = k * npts, out = bufs[k], dxb = W / nb;
            let j = 0;
            for (let b = 0; b < nb; b++) {
              const x = Math.floor(b * dxb) + 0.5;
              let y0 = LU[k][data[o + 2 * b]], y1 = LU[k][data[o + 2 * b + 1]];
              if (y0 - y1 < 1) { const m = (y0 + y1) / 2; y0 = m + 0.5; y1 = m - 0.5; }
              out[j++] = x; out[j++] = y0; out[j++] = x; out[j++] = y1;
            }
            r = { count: j >> 1, prim: 'lines' };
          } else {
            const xm = C.xMap(npts, hdr.sr, hdr.trig_pos, S.tdiv, S.trig.pos, W);
            r = dots ? C.pointsCodes(data, k * npts, npts, LU[k], xm.x0, xm.dx, W, bufs[k])
                     : C.traceCodes(data, k * npts, npts, LU[k], xm.x0, xm.dx, W, bufs[k]);
            if (cur.env && !dots && xm.dx < 1) r = C.traceEnv(cur.env.lo, cur.env.hi, k * npts, npts, LU[k], xm.x0, xm.dx, W, bufs[k]);   // peak: envelope while decimating
          }
          traces.push({ v: bufs[k], count: r.count, prim: r.prim, color: COL[k], ch: k });
        }
        if (UI.persist && !hdr.roll) P.on = true;
        if (mathOn()) mathTraceFrame(traces);
      }
    }
    if (P.on) {
      P.colors = COL;
      P.accumulate = isNew;
      P.decay = UI.persist < 0 ? 1 : Math.exp(-Math.max(frameDt, 0.005) / UI.persist);
    }
    return { traces, persist: P, thick: !!UI.thick };
  }

  // -------------------------------------------------------------- overlay
  const ppd = () => geo.chh / 8;
  function yOfCh(k, volts_) { return geo.chh / 2 - (volts_ + S.ch[k].offset) / S.ch[k].vdiv * ppd(); }
  function markers() {
    const m = [];
    if (UI.view === 'fft') return m;
    for (let k = 0; k < 2; k++) if (chOn(k)) m.push({ id: 'ch' + k, kind: 'ch', k, y: yOfCh(k, 0) });
    if (UI.view === 'yt') {
      m.push({ id: 'tl', kind: 'tl', y: yOfCh(srcCh(), S.trig.level) });
      if (!isStream() || (sv.ok && sv.mode === 'sweep')) m.push({ id: 'tp', kind: 'tp', x: S.trig.pos * geo.cw });
    }
    if (UI.view === 'yt' && UI.cursors.indexOf('t') >= 0) { m.push({ id: 'ct0', kind: 'ct', i: 0, x: UI.ct[0] * geo.cw }); m.push({ id: 'ct1', kind: 'ct', i: 1, x: UI.ct[1] * geo.cw }); }
    if (UI.view !== 'fft' && UI.cursors.indexOf('v') >= 0) { m.push({ id: 'cv0', kind: 'cv', i: 0, y: UI.cv[0] * geo.chh }); m.push({ id: 'cv1', kind: 'cv', i: 1, y: UI.cv[1] * geo.chh }); }
    return m;
  }
  function flagPath(c, x, y, w, h, dir) {            // pentagon flag pointing left/right
    c.beginPath();
    if (dir > 0) { c.moveTo(x, y - h / 2); c.lineTo(x + w - h / 2, y - h / 2); c.lineTo(x + w, y); c.lineTo(x + w - h / 2, y + h / 2); c.lineTo(x, y + h / 2); }
    else { c.moveTo(x, y); c.lineTo(x + h / 2, y - h / 2); c.lineTo(x + w, y - h / 2); c.lineTo(x + w, y + h / 2); c.lineTo(x + h / 2, y + h / 2); }
    c.closePath();
  }
  function refView() {
    const t0 = tOfFrac(0);
    return { cw: geo.cw, chh: geo.chh, t0, span: tOfFrac(1) - t0, ch: S.ch, color: CHCSS, sweep: !isStream() || (sv.ok && sv.mode === 'sweep') };
  }
  function refCapture() {
    if (UI.view !== 'yt') return null;
    const cols = C.mirrorCols(buildScene(false).traces, geo.W, geo.H, Refs.COLS);
    return cols[0] || cols[1] ? { cols, view: refView(), tdiv: S.tdiv } : null;
  }
  function drawOverlay() {
    const c = octx, d = geo.dpr, cw = geo.cw, chh = geo.chh;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, ov.width, ov.height);
    c.setTransform(d, 0, 0, d, 0, 0);
    c.font = '11px ui-monospace, "DejaVu Sans Mono", monospace';
    if (window.Refs && UI.view === 'yt') Refs.draw(c, refView());
    if (window.Probe && UI.view === 'yt' && streamOn()) Probe.draw(c, { left: sv.left, span: sv.spanS, cw, chh });
    c.textBaseline = 'middle'; c.textAlign = 'center';
    const clampY = (y) => Math.max(8, Math.min(chh - 8, y));
    const isDrag = drag && drag.id;
    const mk = markers();
    mk.sort((a, b) => (a.kind === 'ch' && a.k === UI.active) - (b.kind === 'ch' && b.k === UI.active));
    for (const m of mk) {
      if (m.kind === 'ch') {
        const y = clampY(m.y), col = CHCSS[m.k];
        c.fillStyle = col; flagPath(c, 0, y, 16, 14, 1); c.fill();
        c.fillStyle = '#000'; c.fillText(String(m.k + 1), 6, y + 0.5);
        if (m.y < 0 || m.y > chh) { c.fillStyle = col; c.fillText(m.y < 0 ? '▲' : '▼', 24, y); }
        if (isDrag && drag.id === m.id) { c.strokeStyle = col; c.globalAlpha = 0.5; c.setLineDash([4, 4]); c.beginPath(); c.moveTo(0, m.y); c.lineTo(cw, m.y); c.stroke(); c.setLineDash([]); c.globalAlpha = 1; }
      } else if (m.kind === 'tl') {
        const y = clampY(m.y);
        c.fillStyle = '#ff9f1a'; flagPath(c, cw - 16, y, 16, 14, -1); c.fill();
        c.fillStyle = '#000'; c.fillText('T', cw - 7, y + 0.5);
        c.strokeStyle = 'rgba(255,159,26,' + (isDrag && drag.id === 'tl' ? 0.7 : 0.25) + ')';
        c.setLineDash([2, 5]); c.beginPath(); c.moveTo(0, m.y); c.lineTo(cw, m.y); c.stroke(); c.setLineDash([]);
        if (isDrag && drag.id === 'tl') { c.fillStyle = '#ff9f1a'; c.textAlign = 'right'; c.fillText(C.fmtV(S.trig.level), cw - 22, y - 10); c.textAlign = 'center'; }
      } else if (m.kind === 'tp') {
        const x = Math.max(8, Math.min(cw - 8, m.x));
        c.fillStyle = '#ff9f1a'; c.beginPath(); c.moveTo(x - 7, 0); c.lineTo(x + 7, 0); c.lineTo(x, 11); c.closePath(); c.fill();
        c.strokeStyle = 'rgba(255,159,26,' + (isDrag && drag.id === 'tp' ? 0.7 : 0.2) + ')';
        c.setLineDash([2, 5]); c.beginPath(); c.moveTo(x, 11); c.lineTo(x, chh); c.stroke(); c.setLineDash([]);
        if (isDrag && drag.id === 'tp') { c.fillStyle = '#ff9f1a'; c.textAlign = 'left'; c.fillText(C.fmtT((0.5 - S.trig.pos) * 10 * S.tdiv), x + 10, 16); c.textAlign = 'center'; }
      } else if (m.kind === 'ct') {
        c.strokeStyle = '#8fd0ff'; c.setLineDash([5, 3]); c.beginPath(); c.moveTo(m.x, 0); c.lineTo(m.x, chh); c.stroke(); c.setLineDash([]);
        c.fillStyle = '#8fd0ff'; c.fillText('X' + (m.i + 1), Math.max(10, Math.min(cw - 10, m.x)), chh - 8);
      } else if (m.kind === 'cv') {
        c.strokeStyle = '#8fd0ff'; c.setLineDash([5, 3]); c.beginPath(); c.moveTo(0, m.y); c.lineTo(cw, m.y); c.stroke(); c.setLineDash([]);
        c.fillStyle = '#8fd0ff'; c.textAlign = 'right'; c.fillText('Y' + (m.i + 1), cw - 4, Math.max(8, m.y - 8)); c.textAlign = 'center';
      }
    }
    // scale labels: volts of each channel at every division line, time along the bottom
    if (UI.view === 'yt') {
      c.font = '10px ui-monospace, "DejaVu Sans Mono", monospace';
      c.textBaseline = 'middle';
      const on = [0, 1].filter((k) => chOn(k));
      on.forEach((k, n) => {
        const cc = S.ch[k], right = n === 1 || (on.length === 1 && false);
        c.fillStyle = CHCSS[k]; c.globalAlpha = 0.75;
        c.textAlign = right ? 'right' : 'left';
        for (let j = 0; j <= 8; j++) {
          const v = (4 - j) * cc.vdiv - cc.offset;
          const y = Math.max(7, Math.min(chh - 7, j * chh / 8));
          c.fillText(C.fmtV(Math.abs(v) < cc.vdiv * 1e-6 ? 0 : v), right ? cw - 20 : 20, y);
        }
        c.globalAlpha = 1;
      });
      c.fillStyle = 'rgba(200,210,220,0.65)'; c.textBaseline = 'alphabetic';
      for (let i = 1; i < 10; i++) {
        const t = tOfFrac(i / 10), sd = streamOn() ? sv.spanS / sv.vsr / 10 : S.tdiv;
        c.textAlign = 'center'; c.fillText(C.fmtT(Math.abs(t) < sd * 1e-6 ? 0 : t), i * cw / 10, chh - 3);
      }
      c.font = '11px ui-monospace, "DejaVu Sans Mono", monospace';
      c.textBaseline = 'middle';
    }
    if (mathOn()) {                                   // math channel: zero flag + legend
      const y = Math.max(8, Math.min(chh - 8, chh / 2 - UI.mathOff / mathVdiv() * ppd()));
      c.fillStyle = '#ff59e6'; flagPath(c, 0, y, 16, 14, 1); c.fill();
      c.fillStyle = '#000'; c.fillText('M', 6, y + 0.5);
      c.textAlign = 'left'; c.fillText('M = ' + MathCh.OPS[UI.mathOp] + '  ' + C.fmtVdiv(mathVdiv()) + (chOn(0) && chOn(1) ? '' : '  (нужны оба канала)'), 24, 12);
      c.textAlign = 'center';
    }
    if (window.AnPanel && UI.view === 'yt') { AnPanel.tick(); AnPanel.draw(c, geo); c.textBaseline = 'middle'; }
    if (window.IgnPanel) IgnPanel.tick();
    if (window.AutoPanel) AutoPanel.tick();
    if (window.Refs) Refs.tick();
    if (window.Probe) Probe.tick();
    // over-range warning
    for (let k = 0; k < 2; k++) {
      if (!clip[k] || !chOn(k)) continue;
      const t = 'CH' + (k + 1) + ' ЗАШКАЛ ' + (clip[k] > 0 ? '▲' : '▼') + ' — увеличьте В/дел';
      c.font = 'bold 13px ui-monospace, monospace'; c.textAlign = 'center';
      const y = 18 + 20 * k, wdt = c.measureText(t).width + 14;
      c.fillStyle = 'rgba(120,0,0,0.85)'; c.fillRect(cw / 2 - wdt / 2, y - 9, wdt, 18);
      c.fillStyle = '#fff'; c.fillText(t, cw / 2, y);
      c.font = '11px ui-monospace, "DejaVu Sans Mono", monospace';
    }
    c.textAlign = 'left';
    // cursor readout
    const lines = [];
    const ak = Math.min(UI.active, 1), cc = S.ch[ak];
    if (UI.view === 'yt' && UI.cursors.indexOf('t') >= 0) {
      const t0 = tOfFrac(UI.ct[0]), t1 = tOfFrac(UI.ct[1]), dt = t1 - t0;
      lines.push(['X1 ' + C.fmtT(t0) + '  X2 ' + C.fmtT(t1), '#8fd0ff']);
      lines.push(['ΔX ' + C.fmtT(dt) + '  1/ΔX ' + C.fmtF(1 / Math.abs(dt)), '#8fd0ff']);
    }
    if (UI.view !== 'fft' && UI.cursors.indexOf('v') >= 0) {
      const vy = (f) => (0.5 - f) * 8 * cc.vdiv - cc.offset;
      const v0 = vy(UI.cv[0]), v1 = vy(UI.cv[1]);
      lines.push(['CH' + (ak + 1) + ' Y1 ' + C.fmtV(v0) + '  Y2 ' + C.fmtV(v1), CHCSS[ak]]);
      lines.push(['ΔY ' + C.fmtV(v1 - v0), CHCSS[ak]]);
    }
    if (UI.view === 'fft') {
      if (UI.fftWf && wf.cv && wf.rows) {                // waterfall: the bottom third, same frequency axis as the plot
        c.globalAlpha = 0.9; c.drawImage(wf.cv, 0, 0, WF_W, Math.min(WF_H, wf.rows), 0, chh * 0.68, cw, chh * 0.32 * Math.min(WF_H, wf.rows) / WF_H); c.globalAlpha = 1;
      }
      c.fillStyle = 'rgba(200,210,220,0.8)';
      c.textBaseline = 'alphabetic';
      for (let j = 0; j <= 8; j += 1) {
        const y = j * chh / 8;
        c.textAlign = 'left'; c.fillText(C.fmtNum(UI.fftRef - j * UI.fftDb, 3), 3, Math.min(chh - 3, y + (j === 0 ? 11 : -3)));
      }
      if (spec) {
        for (let i = 1; i <= 10; i++) {
          c.textAlign = i === 10 ? 'right' : 'center';
          c.fillText(C.fmtF(spec.fmax * i / 10, 3), i * cw / 10 - (i === 10 ? 3 : 0), chh - 3);
        }
        const sx = spec.pk.f / spec.fmax * cw, sy = (UI.fftRef - spec.pk.db) / UI.fftDb * ppd();
        c.strokeStyle = '#ff9f1a'; c.beginPath(); c.moveTo(sx, sy - 12); c.lineTo(sx, sy - 4); c.stroke();
        lines.push(['FFT CH' + (spec.k + 1) + ' (' + UI.fftWin + ')  пик ' + C.fmtF(spec.pk.f) + ' ' + C.fmtNum(spec.pk.db, 3) + ' дБВ', CHCSS[spec.k]]);
        lines.push([C.fmtNum(UI.fftDb, 2) + ' дБ/дел, верх ' + C.fmtNum(UI.fftRef, 3) + ' дБВ' + (spec.avg ? '  · усредн. ' + (UI.fftAvg < 0 ? 'пик' : Math.min(spec.avg, UI.fftAvg)) : ''), '#9aa6b2']);
        if (spec.peaks && spec.peaks.length) {
          c.textAlign = 'center'; c.fillStyle = '#ff9f1a';
          spec.peaks.forEach((q, i) => {
            const px = q.freq / spec.fmax * cw, py = (UI.fftRef - q.ampDb) / UI.fftDb * ppd();
            c.fillRect(px - 0.5, py - 9, 1, 6); c.fillText(String(i + 1), px, py - 11);
          });
          c.textAlign = 'left'; c.fillStyle = 'rgba(200,210,220,0.8)';
          lines.push(['пики ' + spec.peaks.slice(0, 4).map((q, i) => (i + 1) + ': ' + C.fmtF(q.freq) + ' ' + C.fmtNum(q.ampDb, 3)).join(' · ') + ' дБВ', '#ff9f1a']);
        }
        const sm = window.AnPanel && spec.x ? AnPanel.fftLine(spec.x, spec.n, spec.fs, UI.fftWin) : null;
        if (sm) lines.push([sm, CHCSS[spec.k]]);
      }
      c.textBaseline = 'middle';
    }
    if (UI.view === 'xy') lines.push(['X–Y: X=CH1 ' + C.fmtVdiv(S.ch[0].vdiv) + '  Y=CH2 ' + C.fmtVdiv(S.ch[1].vdiv), '#9aa6b2']);
    if (isStream() && UI.view !== 'fft' && sv.ok) {
      const gs = store.gapsIn(sv.left, sv.left + sv.spanS);
      for (const g of gs) {
        const x0 = Math.max(0, (g.a - sv.left) / sv.spanS * cw), x1 = Math.min(cw, (g.b - sv.left) / sv.spanS * cw);
        c.fillStyle = 'rgba(255,70,70,0.14)'; c.fillRect(x0, 0, Math.max(1.5, x1 - x0), chh);
        c.fillStyle = 'rgba(255,70,70,0.7)'; c.fillRect(x0, 0, 1, chh);
      }
      if (softActive() && softTr && UI.view === 'yt') drawSoftEvents(c, cw, chh);
      const srTxt = C.fmtSR(sv.sr) + (store.srSrc === 1 ? ' (изм.)' : store.srSrc === 2 ? ' (закреп.)' : ' (номин.)');
      if (sv.mode === 'hist') lines.push(['ИСТОРИЯ ' + C.fmtT((sv.left + sv.spanS - sv.ref) / sv.vsr) + '  ' + srTxt + (sv.byStop ? '' : '  · L / 2×клик — в эфир'), '#ffb020']);
      else lines.push([(sv.mode === 'sweep' ? 'ПОТОК · синхр.: ' + (softActive() ? STNAME[UI.st.type] : 'программно') : 'ПОТОК · ROLL') + '  ' + srTxt, '#9aa6b2']);
      if (sv.span > 0 && sv.mode !== 'hist') lines.push(['вид ' + C.fmtT(sv.spanS / sv.vsr / 10) + '/дел (колесо; 2×клик — сброс)', '#9aa6b2']);
      else if (sv.mode === 'hist' && sv.span > 0) lines.push([C.fmtT(sv.spanS / sv.vsr / 10) + '/дел · ' + (sv.spanS / geo.W).toFixed(sv.spanS / geo.W < 10 ? 2 : 0) + ' выб/пикс', '#9aa6b2']);
      if (gs.length) lines.push(['пропуск данных: ' + gs.length, '#ff7070']);
      if (store.pkSeen || S.acq.mode === 'peak') {   // HW min/max (acq.mode peak, or ?peak=1): glitches that fell between the stream samples
        const sps = store.spikesIn(sv.left, sv.left + sv.spanS);
        for (const g of sps) {
          const x0 = Math.max(0, (g.a - sv.left) / sv.spanS * cw), x1 = Math.min(cw, (g.b - sv.left) / sv.spanS * cw);
          c.fillStyle = 'rgba(255,176,32,0.16)'; c.fillRect(x0, 0, Math.max(2, x1 - x0), chh);
          c.fillStyle = CHCSS[g.k]; c.fillRect(x0, 0, Math.max(2, x1 - x0), 3);
        }
        lines.push([sps.length ? 'выброс между точками: ' + sps.length + ' (CH' + [...new Set(sps.map((g) => g.k + 1))].join(',') + ')'
          : store.pkSeen ? 'ПИК · HW мин/макс: выбросов между точками нет' : 'ПИК: HW мин/макс от прибора не приходит (старый демон?)', sps.length ? '#ffb020' : store.pkSeen ? '#9aa6b2' : '#ff7070']);
      }
    }
    if (histData && UI.view === 'yt') drawHist(c, cw, chh);
    let y = 22;
    c.textAlign = 'left'; c.textBaseline = 'middle';
    for (const [t, col] of lines) {
      c.fillStyle = 'rgba(0,0,0,0.55)'; c.fillRect(22, y - 8, c.measureText(t).width + 8, 15);
      c.fillStyle = col; c.fillText(t, 26, y); y += 16;
    }
    if (!cur && !streamOn()) {
      c.fillStyle = '#7a8591'; c.textAlign = 'center'; c.font = '14px ui-monospace, monospace';
      c.fillText(connState === 'off' ? 'нет связи с сервером…' : 'ожидание данных…', cw / 2, chh / 2);
    } else if (S.run === false) {
      c.fillStyle = 'rgba(255,77,77,0.85)'; c.textAlign = 'right'; c.fillText('STOP', cw - 24, 12);
    }
  }

  // --------------------------------------------------------------- snapshot
  function snapCanvas() {
    ovForce = true; lastStatic = '';
    render(false);
    const c = document.createElement('canvas');
    c.width = geo.W; c.height = geo.H;
    const x = c.getContext('2d');
    x.drawImage(glCanvas, 0, 0); x.drawImage(ov, 0, 0);
    return c;
  }
  function snapshot() {
    snapCanvas().toBlob((b) => {
      if (!b) return toast('не удалось сохранить');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(b);
      a.download = 'to1112-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.png';
      a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    });
  }

  // ----------------------------------------------------------------- render
  function render(isNew) {
    if (!geo) return;
    if (persistClear && renderer.clearPersist) { renderer.clearPersist(); persistClear = false; }
    if (isStream()) {
      if (UI.view === 'xy') { UI.view = 'yt'; toast('X–Y недоступен в режиме потока'); }
      computeStreamView(frameTs || performance.now());
      if (UI.view === 'fft' && sv.ok && (!spec || performance.now() - spec.t > 120)) computeSpec();
      const lb = $('#bLive'), want = !!(sv.ok && sv.hist);
      if (lb.hidden === want) lb.hidden = !want;
    } else if ($('#bLive').hidden === false) $('#bLive').hidden = true;
    if (!isStream() && UI.view === 'fft' && cur) {
      const key = cur.hdr.seq + ':' + UI.fftSrc + UI.fftWin;
      if (!spec || spec.key !== key) { computeSpec(); if (spec) spec.key = key; }
    }
    // sweep view with a complete window and nothing changed: the picture is identical, keep the canvas (GPU + JS saved)
    const sk = isStream() ? staticKey() : '';
    if (!(sk && sk === lastStatic && !ovForce)) {
      renderer.draw(buildScene(isNew));
      lastStatic = sk;
    }
    // overlay text/markers: redraw at <= 10 Hz while the stream only scrolls; at once on any UI change
    const tn = performance.now();
    if (!isStream() || ovForce || (tn - ovT >= 100 && !measBusy) || ovGeo !== geo) { ovT = tn; ovGeo = geo; drawOverlay(); }   // the text waits for a frame without measurements
    measBusy = false;
  }
  let uiSig = '', ovForce = true, ovT = 0, ovGeo = null, lastStatic = '';
  // key of a stream picture that cannot change until the next trigger/UI change ('' = always redraw)
  function staticKey() {
    if (!store || !sv.ok || sv.mode !== 'sweep' || sv.stale || UI.view !== 'yt' || mathOn()) return '';
    const e = sv.left + sv.spanS + 2;
    if (store.head < e || store.tail > sv.left - 2) return '';      // window still filling / raw ring overrun
    return [sv.left, sv.spanS, store.resets, store.seg, store.cals.length, geo.W, geo.H, UI.draw, UI.sinc, UI.hires].join('|');
  }
  function statusBadge() {
    const el = $('#stRun');
    const now = performance.now();
    let cls = 'stop', txt = 'STOP';
    if (linkState() === 'off') { cls = 'unk'; txt = '?'; }
    else if (S.run !== false && isStream()) {
      const fresh = store && now - strRecvT < 600;
      if (!fresh || singleArm >= 0) { cls = 'wait'; txt = 'WAIT'; }
      else if (sv.mode === 'hist') { cls = 'auto'; txt = 'HIST'; }
      else if (sv.mode === 'sweep') { cls = sv.stale ? 'auto' : 'trig'; txt = sv.stale ? 'AUTO' : "TRIG'D"; }
      else { cls = 'run'; txt = 'ROLL'; }
    } else if (S.run !== false) {
      const fresh = cur && now - curRecvT < 600;
      if (S.trig.mode === 'single' && !fresh) { cls = 'wait'; txt = 'WAIT'; }
      else if (!fresh) { cls = 'wait'; txt = S.trig.mode === 'auto' ? 'AUTO' : 'WAIT'; }
      else if (cur.hdr.roll) { cls = 'run'; txt = 'ROLL'; }
      else if (cur.hdr.triggered) { cls = 'trig'; txt = "TRIG'D"; }
      else { cls = 'auto'; txt = 'AUTO'; }
    }
    if (el.textContent !== txt) el.textContent = txt;
    el.className = 'badge ' + cls;
  }

  let frameTs = 0;                          // rAF stamp of the running frame (vsync time, no JS start jitter)
  let rAcc = 0, strAge = -1;                // strAge: worst chunk age this second, ms (other clock: ignored)
  // segmented memory (web/segments.js): trigger description of the current stream view, null outside stream mode
  function segStream() {
    if (!isStream() || !store || store.seg < 0 || store.head <= store.tail) return null;
    const sr = store.vsr || store.sr || store.nominal;
    if (!(sr > 0)) return null;
    const src = srcCh(), c = store.calAt(store.head - 1).ch[src], st = UI.st;
    const cfg = softActive() ? SoftTrig.makeCfg(st, S.trig.level, S.trig.slope, 2 * c.vdiv / (c.cpd || 1), sr) : null;
    return { store, k: src, T: c.zero + S.trig.level * c.cpd / c.vdiv, rise: S.trig.slope !== 'fall', gap: Math.round((st.hold || 0) * sr),
      cfg, tp: S.trig.pos };
  }
  function loop(ts) {
    requestAnimationFrame(loop);
    frameTs = ts;
    if (window.Seg) Seg.Panel.tick();
    let isNew = false;
    if (nextFrame) {
      cur = nextFrame; nextFrame = null; isNew = true;
      prepFrame(cur);
      checkClip();
      curRecvT = cur.t;
      if (lastFrameT) frameDt = frameDt * 0.8 + 0.2 * (cur.t - lastFrameT) / 1000;
      lastFrameT = cur.t;
      measDirty = true;
    }
    if (isStream() && store && !sv.hist && S.run !== false) {
      // every chunk sets dirty, so a UI change is told from plain scrolling by a snapshot of the state
      const sig = JSON.stringify([S, UI, sv.span, sv.hist, geo && geo.W, connState, singleArm, drag && drag.id]);
      ovForce = isNew || sig !== uiSig; uiSig = sig;
      dirty = true; measDirty = true;
    } else {
      ovForce = true; uiSig = '';
      if (isStream() && sv.hist) measDirty = measDirty || dirty;
    }
    if (!dirty && !isNew) return;
    dirty = false;
    const t0 = performance.now();
    if (measDirty) computeMeas(false);
    render(isNew);
    frameTs = 0;
    const dt = performance.now() - t0;
    nDraw++; jsAcc += dt; jsN++;
    if (isNew && cur) {
      document.documentElement.dataset.frames = nRecv;
      const age = (cur.hdr.age_ms || 0) + (performance.now() - cur.t);
      rAcc = rAcc ? rAcc * 0.9 + age * 0.1 : age;
    }
  }
  setInterval(() => {                       // 1 Hz stats + status
    const fps = (srvStatus.fps != null) ? ' / srv ' + srvStatus.fps : '';
    syncUI();
    $('#stFps').textContent = nDraw + '/' + nRecv + ' к/с' + fps;
    $('#stFps').title = 'отрисовано / получено в секунду' + (srvStatus.drops != null ? '; потеряно сервером: ' + srvStatus.drops : '');
    $('#stLat').textContent = isStream() ? (store ? '⏱ ' + Math.round(Math.max(30, 2200 * roll.dt) + (strAge >= 0 && strAge < 60000 ? strAge : 0)) + ' мс' : '—') : cur ? '⏱ ' + Math.round(rAcc) + ' мс' : '—';
    $('#stJs').textContent = jsN ? 'JS ' + (jsAcc / jsN).toFixed(1) + ' мс' : '—';
    document.documentElement.dataset.fps = nDraw;
    nDraw = nRecv = 0; jsAcc = jsN = 0; strAge = -1;
  }, 1000);
  setInterval(() => { statusBadge(); if (S.run !== false && cur && performance.now() - curRecvT > 1500) { dirty = true; } linkBanner(); syncStatusOnly(); mirrorTick(); }, 200);

  // stopped: the scope's own screen gets no new data, so it shows what is drawn here (zoom/scroll of the record);
  // MIRROR_COLS = the scope's 10 divisions in px (tmcd ui GW), sent only when the picture changed
  const MIRROR_COLS = 790;
  let mirKey = '';
  function mirrorTick() {
    if (S.run !== false || mock || !geo || UI.view !== 'yt' || !ws || ws.readyState !== 1) { mirKey = ''; return; }
    if (isStream() ? !sv.ok : !cur) return;
    const p = C.mirrorCols(buildScene(false).traces, geo.W, geo.H, MIRROR_COLS).map((a) => a && Array.from(a, (v) => Math.round(v * 100) / 100));
    if (!p[0] && !p[1]) return;
    const key = JSON.stringify(p);
    if (key === mirKey) return;
    mirKey = key;
    send({ cmd: 'mirror_view', p });
  }
  // the last trace stays on screen after a link loss: say so loudly (in the car the laptop / Wi-Fi drops silently)
  // 'off' = no server link, 'stale' = running in auto/stream but no frames for 3 s, 'ok' otherwise
  function linkState() {
    if (connState === 'off') return 'off';
    const last = Math.max(curRecvT, strRecvT || 0);
    if (connState === 'on' && S.run !== false && last && performance.now() - last > 3000 && (isStream() || (S.trig && S.trig.mode === 'auto'))) return 'stale';
    return 'ok';
  }
  function linkBanner() {
    const el = $('#linkBanner'); if (!el) return;
    const now = performance.now(), last = Math.max(curRecvT, strRecvT || 0), ls = linkState();
    let t = '';
    if (ls === 'off') t = 'НЕТ СВЯЗИ С СЕРВЕРОМ';
    else if (ls === 'stale') t = 'НЕТ ДАННЫХ ' + Math.round((now - last) / 1000) + ' с — прибор не отвечает';
    if (el.textContent !== t) el.textContent = t;
    el.hidden = !t;
  }
  // keep the phone / laptop screen on while connected (Wake Lock needs https or localhost; silently absent otherwise)
  let wakeLock = null;
  async function keepAwake() {
    if (!navigator.wakeLock || document.visibilityState !== 'visible' || wakeLock) return;
    try { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } catch (e) { wakeLock = null; }
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { keepAwake(); dirty = true; } });
  keepAwake();
  function syncStatusOnly() { /* hook for future partial updates */ }

  // ------------------------------------------------------------ interaction
  let drag = null;
  const ptrs = new Map();
  let pinch = null, lastTap = { id: '', t: 0 };

  function local(e) { const r = scr.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
  function hit(p) {
    const ms = markers(), coarse = matchMedia('(pointer: coarse)').matches, pad = coarse ? 16 : 10;
    let best = null, bd = 1e9;
    for (const m of ms) {
      let d = 1e9;
      if (m.kind === 'ch') { if (p.x < (coarse ? 34 : 24)) d = Math.abs(p.y - Math.max(8, Math.min(geo.chh - 8, m.y))); if (d > pad + 4) d = 1e9; }
      else if (m.kind === 'tl') { if (p.x > geo.cw - (coarse ? 34 : 24)) d = Math.abs(p.y - Math.max(8, Math.min(geo.chh - 8, m.y))); if (d > pad + 4) d = 1e9; }
      else if (m.kind === 'tp') { if (p.y < (coarse ? 30 : 20)) d = Math.abs(p.x - m.x); if (d > pad + 4) d = 1e9; }
      else if (m.kind === 'ct') { d = Math.abs(p.x - m.x); if (d > pad) d = 1e9; }
      else if (m.kind === 'cv') { d = Math.abs(p.y - m.y); if (d > pad) d = 1e9; }
      if (d < bd) { bd = d; best = m; }
    }
    return best;
  }
  function dragTo(m, p) {
    const pd = ppd();
    switch (m.kind) {
      case 'ch': {
        const c = S.ch[m.k];
        const lim = 8 * c.vdiv;
        setPath('ch.' + m.k + '.offset', C.clamp(C.roundTo((geo.chh / 2 - p.y) / pd * c.vdiv, c.vdiv / 50), -lim, lim));
        break;
      }
      case 'tl': {
        const k = srcCh(), c = S.ch[k];
        setPath('trig.level', C.clamp(C.roundTo((geo.chh / 2 - p.y) / pd * c.vdiv - c.offset, c.vdiv / 50), -8 * c.vdiv, 8 * c.vdiv));
        break;
      }
      case 'tp': setPath('trig.pos', C.clamp(C.roundTo(p.x / geo.cw, 0.005), 0, 1)); break;
      case 'ct': UI.ct[m.i] = C.clamp(p.x / geo.cw, 0, 1); dirty = true; break;
      case 'cv': UI.cv[m.i] = C.clamp(p.y / geo.chh, 0, 1); dirty = true; break;
      default: break;
    }
  }
  function resetMarker(m) {
    if (m.kind === 'ch') setPath('ch.' + m.k + '.offset', 0, true);
    else if (m.kind === 'tl') setPath('trig.level', 0, true);
    else if (m.kind === 'tp') setPath('trig.pos', 0.5, true);
  }
  ov.addEventListener('pointerdown', (e) => {
    if (!geo) return;
    try { ov.setPointerCapture(e.pointerId); } catch (err) { /* synthetic pointer */ }
    const p = local(e);
    ptrs.set(e.pointerId, p);
    if (ptrs.size === 2) {                       // pinch start
      drag = null;
      const [a, b] = Array.from(ptrs.values());
      pinch = { dx: Math.abs(a.x - b.x) + 1, dy: Math.abs(a.y - b.y) + 1, ax: 0, ay: 0 };
      return;
    }
    if (ptrs.size > 2) return;
    const m = hit(p);
    if (m) {
      if (m.kind === 'ch') { UI.active = m.k; saveUI(); syncUI(); }
      const now = performance.now();
      if (lastTap.id === m.id && now - lastTap.t < 350) { resetMarker(m); lastTap.t = 0; drag = null; return; }
      lastTap = { id: m.id, t: now };
      drag = { id: m.id, m };
    } else drag = { id: null, sx: p.x, sy: p.y, axis: 0, sPos: S.trig.pos, sOff: S.ch[UI.active].offset, sRight: 0 };
    dirty = true;
  });
  ov.addEventListener('pointermove', (e) => {
    if (!ptrs.has(e.pointerId)) return;
    const p = local(e);
    ptrs.set(e.pointerId, p);
    if (pinch && ptrs.size === 2) {
      const [a, b] = Array.from(ptrs.values());
      const dx = Math.abs(a.x - b.x) + 1, dy = Math.abs(a.y - b.y) + 1;
      if (streamOn()) zoomView(pinch.dx / dx, (a.x + b.x) / 2 / geo.cw);
      else pinch.ax += Math.log(dx / pinch.dx);
      pinch.ay += Math.log(dy / pinch.dy);
      pinch.dx = dx; pinch.dy = dy;
      const T = Math.log(1.35);
      while (pinch.ax > T) { stepTdiv(-1); pinch.ax -= T; }       // spread = zoom in = faster timebase
      while (pinch.ax < -T) { stepTdiv(1); pinch.ax += T; }
      while (pinch.ay > T) { stepVdiv(UI.active, -1); pinch.ay -= T; }
      while (pinch.ay < -T) { stepVdiv(UI.active, 1); pinch.ay += T; }
      return;
    }
    if (!drag) return;
    if (drag.id) { dragTo(drag.m, p); return; }
    const dx = p.x - drag.sx, dy = p.y - drag.sy;       // background drag: pan
    if (!drag.axis && Math.hypot(dx, dy) > 6) drag.axis = Math.abs(dx) > Math.abs(dy) ? 1 : 2;
    if (drag.axis === 1 && streamOn()) {              // pan through the history
      if (!sv.hist) { enterHist(); }
      if (!drag.sRight) drag.sRight = sv.right;
      sv.right = drag.sRight - dx / geo.cw * sv.spanS;
      dirty = true;
    } else if (drag.axis === 1) setPath('trig.pos', C.clamp(C.roundTo(drag.sPos + dx / geo.cw, 0.005), 0, 1));
    else if (drag.axis === 2) { const c = S.ch[UI.active]; setPath('ch.' + UI.active + '.offset', C.roundTo(drag.sOff - dy / ppd() * c.vdiv, c.vdiv / 50)); }
  });
  function endPtr(e) {
    ptrs.delete(e.pointerId);
    if (ptrs.size < 2) pinch = null;
    if (ptrs.size === 0) {
      if (drag && drag.axis === 1 && streamOn() && sv.hist && !sv.byStop && sv.right >= store.head - sv.spanS * 0.02) goLive();
      drag = null; dirty = true;
    }
  }
  ov.addEventListener('pointerup', endPtr);
  ov.addEventListener('pointercancel', endPtr);
  ov.addEventListener('dblclick', (e) => { if (hit(local(e))) return; if (streamOn()) goLive(); else setPath('trig.pos', 0.5, true); });
  ov.addEventListener('mousemove', (e) => {
    if (!geo || drag) return;
    const m = hit(local(e));
    ov.style.cursor = !m ? 'crosshair' : (m.kind === 'ch' || m.kind === 'tl' || m.kind === 'cv') ? 'ns-resize' : 'ew-resize';
  });
  let wheelAcc = 0;
  ov.addEventListener('wheel', (e) => {
    e.preventDefault();
    wheelAcc += e.deltaMode === 1 ? e.deltaY * 30 : e.deltaY;
    const n = Math.trunc(wheelAcc / 40);
    if (!n) return;
    wheelAcc -= n * 40;
    const d = n > 0 ? 1 : -1, p = local(e);
    if (p.x < geo.cw * 0.08) stepOffset(UI.active, -d * 0.2 * Math.abs(n));
    else if (p.x > geo.cw * 0.92) stepLevel(-d * 0.2 * Math.abs(n));
    else if (e.shiftKey) stepVdiv(UI.active, d);
    else if (streamOn()) zoomView(Math.pow(1.25, d * Math.abs(n)), p.x / geo.cw);
    else stepTdiv(d);             // scroll down = slower
  }, { passive: false });

  window.addEventListener('keydown', (e) => {
    const tg = e.target && e.target.tagName;
    if (tg === 'SELECT' || tg === 'INPUT' || tg === 'TEXTAREA') return;
    if (e.altKey || (e.metaKey)) return;
    const k = e.key;
    if (e.ctrlKey) { if (k === 's' || k === 'S') { e.preventDefault(); snapshot(); } return; }
    let h = true;
    if (k === 'Escape') { $('#help').hidden = true; }
    else if (k === ' ') act('runstop');
    else if (k === 's' || k === 'S') act('single');
    else if (k === 'a' || k === 'A') act('autoset');
    else if (k === 'l' || k === 'L') act('live');
    else if (k === 'ArrowLeft') stepTdiv(1);
    else if (k === 'ArrowRight') stepTdiv(-1);
    else if (k === 'ArrowUp') { if (e.shiftKey) stepOffset(UI.active, 0.5); else stepVdiv(UI.active, 1); }
    else if (k === 'ArrowDown') { if (e.shiftKey) stepOffset(UI.active, -0.5); else stepVdiv(UI.active, -1); }
    else if (k === 'PageUp') stepLevel(0.2);
    else if (k === 'PageDown') stepLevel(-0.2);
    else if (k === '1' || k === '2') {
      const i = +k - 1;
      if (UI.active === i) setPath('ch.' + i + '.on', !S.ch[i].on, true); else { UI.active = i; saveUI(); syncUI(); dirty = true; }
    }
    else if (k === 't' || k === 'T') setPath('trig.source', 1 - srcCh(), true);
    else if (k === 'e' || k === 'E') setPath('trig.slope', S.trig.slope === 'rise' ? 'fall' : 'rise', true);
    else if (k === 'm' || k === 'M') setPath('trig.mode', { auto: 'normal', normal: 'single', single: 'auto' }[S.trig.mode] || 'auto', true);
    else if (k === 'c' || k === 'C') setUI('cursors', { off: 't', t: 'v', v: 'tv', tv: 'off' }[UI.cursors] || 'off');
    else if (k === 'f' || k === 'F') toggleUI('view', 'fft', 'yt');
    else if (k === 'x' || k === 'X') toggleUI('view', 'xy', 'yt');
    else if (k === 'd' || k === 'D') toggleUI('draw', 'dots', 'vector');
    else if (k === 'p' || k === 'P') setUI('persist', { 0: 0.2, 0.2: 1, 1: 5, 5: -1, '-1': 0 }[UI.persist] || 0);
    else if (k === '?' || k === 'h' || k === 'H') act('help');
    else h = false;
    if (h) e.preventDefault();
  });

  // ------------------------------------------------------------------ init
  function init() {
    try { renderer = OscRender.createRenderer(glCanvas, qs.get('gl') === '0'); }
    catch (e) { showErr('renderer: ' + e.message); return; }
    glCanvas = renderer.canvas;
    document.documentElement.dataset.renderer = renderer.kind;
    buildMeasPick();
    bindPanel();
    AnLib.load().then((m) => { if (m) { measDirty = true; dirty = true; } });      // trigger / measure / fft modules (ES modules, lazily)
    if (window.AnPanel) AnPanel.init(anData, anHost);
    if (window.IgnPanel) IgnPanel.init(anHost);
    if (window.AutoPanel) AutoPanel.init(anData, anHost);
    if (window.Report) Report.init({ toast, image: () => snapCanvas().toDataURL('image/jpeg', 0.85), title: () => (window.AutoPanel ? AutoPanel.testName() : 'Осциллограмма'),
      verdict: () => (window.AutoPanel ? AutoPanel.verdict() : null), settings: () => C.fmtT(S.tdiv) + '/дел, ' + [0, 1].filter(chOn).map((k) => 'CH' + (k + 1) + ' ' + C.fmtVdiv(S.ch[k].vdiv)).join(', ') });
    if (window.Probe) Probe.init({ stream: anHost.stream, toast, redraw: () => { ovForce = true; dirty = true; } });
    if (window.Refs) Refs.init({ capture: refCapture, toast, title: () => (window.AutoPanel ? AutoPanel.testName() : ''), redraw: () => { ovForce = true; dirty = true; } });
    if (window.RecPanel) RecPanel.init({ host: $('#recBox'), send, toast, live: () => !useMock, sr: () => (ST() && ST().sr) || 0 });
    if (window.Seg) Seg.Panel.init({ toast, stream: segStream, softCls: () => AnLib.m && AnLib.m.trigger && AnLib.m.trigger.Trigger });
    bindMath();
    syncUI();
    resize();
    new ResizeObserver(resize).observe(wrap);
    window.addEventListener('resize', resize);
    setConn('off', 'подключение…');
    connect();
    requestAnimationFrame(loop);
    window.__osc = { get store() { return store; }, sv, get S() { return S; }, UI, get cur() { return cur; }, send, setPath, act, get renderer() { return renderer; },
      get soft() { return softTr; }, get spec() { return spec; }, pair, stats, get histData() { return histData; }, wf, statOf };
  }
  init();
})();
