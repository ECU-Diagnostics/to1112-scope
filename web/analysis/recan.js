// Анализ сохранённой записи пуска (результат To1r.Binner.finish(): бины mean/min/max по времени, W бинов/с).
// Сами анализаторы не дублируются: relCompression / analyzeCrank — из ./auto.js, вердикты и нормы — AutoPanel.judge (autopanel.js);
// здесь только то, чего нет в «Авто» для живого окна: просадка АКБ по всей записи (время ниже порогов, восстановление),
// выбор окна прокрутки, роли каналов, огибающая для обзора.

/** @param {ArrayLike<number>} x @returns {number} медиана (по прореженной выборке, не больше ~20000 значений) */
export function median(x, i0 = 0, i1 = x.length) {
  const n = i1 - i0;
  if (n <= 0) return NaN;
  const st = Math.max(1, Math.floor(n / 20000)), a = [];
  for (let i = i0; i < i1; i += st) a.push(x[i]);
  a.sort((p, q) => p - q);
  return a[a.length >> 1];
}
function quantile(x, n, q) {
  const st = Math.max(1, Math.floor(n / 20000)), a = [];
  for (let i = 0; i < n; i += st) a.push(x[i]);
  a.sort((p, q2) => p - q2);
  return a.length ? a[Math.min(a.length - 1, Math.floor(q * a.length))] : NaN;
}

/** скользящее среднее по окну w бинов (префиксные суммы), длина n */
export function smooth(x, n, w) {
  const pre = new Float64Array(n + 1), out = new Float32Array(n), h = Math.max(0, w >> 1);
  for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + x[i];
  for (let i = 0; i < n; i++) { const a = Math.max(0, i - h), b = Math.min(n, i + h + 1); out[i] = (pre[b] - pre[a]) / (b - a); }
  return out;
}

/** роль канала по форме сигнала: 'bat' (напряжение АКБ), 'crank' (прямоугольник/синус датчика), 'cur' (ток/пульсации вокруг нуля), 'flat' (нет сигнала) */
export function classify(mean, n) {
  if (!(n > 16)) return { role: 'flat', median: 0, span: 0 };
  const med = median(mean, 0, n), lo = quantile(mean, n, 0.02), hi = quantile(mean, n, 0.98), span = hi - lo;
  if (!(span > 0.02) && Math.abs(med) < 0.5) return { role: 'flat', median: med, span };
  if (med >= 6 && lo >= 2) return { role: 'bat', median: med, span };
  let ext = 0; const st = Math.max(1, Math.floor(n / 20000)); let tot = 0;
  for (let i = 0; i < n; i += st) { const v = mean[i]; tot++; if (v < lo + 0.15 * span || v > hi - 0.15 * span) ext++; }
  if (span > 0.5 && ext > 0.8 * tot) return { role: 'crank', median: med, span };
  return { role: 'cur', median: med, span };
}

/** участок «двигатель крутится»: самый длинный отрезок блоков по ~0,25 с, где размах сигнала выше 30% от максимального. -> [i0,i1) или null */
export function activeWindow(x, n, W) {
  const B = Math.max(8, Math.round(0.25 * W)), nb = Math.floor(n / B);
  if (nb < 2) return null;
  const sd = new Float64Array(nb);
  let mx = 0;
  for (let b = 0; b < nb; b++) {
    let s = 0, s2 = 0;
    for (let i = b * B; i < (b + 1) * B; i++) { const v = x[i]; s += v; s2 += v * v; }
    sd[b] = Math.sqrt(Math.max(0, s2 / B - (s / B) * (s / B)));
    if (sd[b] > mx) mx = sd[b];
  }
  if (!(mx > 0)) return null;
  let best = null, a = -1, gapRun = 0, lastOn = -1;
  const close = () => { if (a >= 0 && (!best || lastOn - a > best[1] - best[0])) best = [a, lastOn]; };
  for (let b = 0; b < nb; b++) {
    if (sd[b] > 0.3 * mx) { if (a < 0) a = b; lastOn = b; gapRun = 0; }
    else if (a >= 0 && ++gapRun > 1) { close(); a = -1; gapRun = 0; }
  }
  close();
  return best ? [best[0] * B, (best[1] + 1) * B] : null;
}

/**
 * Просадка АКБ при пуске по всей записи.
 * @param mean,mn  Float32Array в вольтах (mean — среднее бина, mn — минимум бина);  W — бинов/с;  volt — 12 | 24
 * @returns {{rest,vmin,tMin,vmax,vmean,below96,below10,crank:[i0,i1]|null,crankS,recoverS,endV,thr}} времена в секундах; null там, где не наступило
 */
export function batteryCrank(mean, mn, n, W, volt) {
  const k = volt === 24 ? 2 : 1, out = { rest: NaN, vmin: NaN, tMin: 0, vmax: -Infinity, vmean: NaN, below96: 0, below10: 0, crank: null, crankS: null, recoverS: null, endV: NaN, thr: 0 };
  if (!(n > 16) || !(W > 0)) return out;
  out.rest = median(mean, 0, Math.min(n, Math.max(16, Math.round(0.5 * W))));
  let vmin = Infinity, im = 0, sum = 0;
  const t96 = 9.6 * k, t10 = 10 * k;
  let b96 = 0, b10 = 0;
  for (let i = 0; i < n; i++) {
    const m = mn[i], v = mean[i];
    if (m < vmin) { vmin = m; im = i; }
    if (v > out.vmax) out.vmax = v;
    sum += v;
    if (v < t96) b96++;
    if (v < t10) b10++;
  }
  out.vmin = vmin; out.tMin = im / W; out.vmean = sum / n; out.below96 = b96 / W; out.below10 = b10 / W;
  out.endV = median(mean, Math.max(0, n - Math.round(0.3 * W)), n);
  // границы прокрутки: сглаживание 0,1 с гасит пульсации по горбам компрессии
  const sm = smooth(mean, n, Math.max(3, Math.round(0.1 * W)));
  const thr = out.rest * 0.9; out.thr = thr;
  let ds = -1;
  for (let i = 0; i < n; i++) if (sm[i] < thr) { ds = i; break; }
  if (ds < 0 || !(out.rest > 4)) return out;
  // начало ставим на последний бин выше покоя перед просадкой, конец — первое возвращение к 95% покоя после минимума
  while (ds > 0 && mean[ds - 1] < thr) ds--;
  let de = n;
  for (let i = Math.max(ds, im); i < n; i++) if (sm[i] >= 0.95 * out.rest) { de = i; break; }
  out.crank = [ds, de]; out.crankS = (de - ds) / W;
  out.recoverS = de < n ? (de - im) / W : null;
  return out;
}

/** огибающая для рисования: px столбцов по бинам [i0,i1) -> {lo, hi} (min/max на столбец; при масштабе > 1 бин на пиксель — по бинам) */
export function envelope(mn, mx, i0, i1, px) {
  const lo = new Float32Array(px), hi = new Float32Array(px), span = Math.max(1, i1 - i0);
  for (let p = 0; p < px; p++) {
    const a = Math.max(i0, Math.floor(i0 + p * span / px)), b = Math.min(i1, Math.max(a + 1, Math.floor(i0 + (p + 1) * span / px)));
    let l = Infinity, h = -Infinity;
    for (let i = a; i < b; i++) { if (mn[i] < l) l = mn[i]; if (mx[i] > h) h = mx[i]; }
    lo[p] = l; hi[p] = h;
  }
  return { lo, hi };
}

const fmt = (v, d) => (isFinite(v) ? v.toFixed(d).replace('.', ',') : '—');
const sec = (s) => (s < 1 ? Math.round(s * 1000) + ' мс' : fmt(s, 2) + ' с');
const row = (label, value, unit) => ({ label, value, unit: unit || '' });

/**
 * Все подходящие анализаторы «Авто» по всей записи.
 * @param bin  результат Binner.finish()
 * @param o    {volt: 12|24|0 (0 — угадать по АКБ), cyl, teeth, missing, roles: [auto|bat|cur|crank|off, ...]}
 * @param deps {auto: модуль analysis/auto.js, judge: AutoPanel.judge}
 * @returns {{volt, roles:[{role,auto}], results:[{id,ch,title,level,text,rows,window:[t0,t1]|null,note}], window:[t0,t1]|null}}
 */
export function analyzeRecord(bin, o, deps) {
  o = Object.assign({ volt: 0, cyl: 4, teeth: 60, missing: 2, roles: [] }, o);
  const W = bin.W, n = bin.n, res = [], roles = [];
  const holesT = (bin.holes || []).map(([a, b]) => [a / W, b / W]);
  const holeIn = (t0, t1) => holesT.some(([a, b]) => b > t0 && a < t1);
  for (let q = 0; q < bin.nch; q++) {
    const c = classify(bin.mean[q], n), want = o.roles[q] && o.roles[q] !== 'auto' ? o.roles[q] : c.role;
    roles.push({ role: want, auto: c.role, median: c.median, span: c.span });
  }
  let volt = o.volt;
  const bq = roles.findIndex((r) => r.role === 'bat');
  if (!volt) volt = bq >= 0 && roles[bq].median > 18 ? 24 : 12;
  const P = (q) => ({ volt, teeth: o.teeth, missing: o.missing, cyl: o.cyl, clip: bin.clip[q] > 0.002 ? 1 : 0 });
  let win = null;   // окно прокрутки в бинах
  const out = { volt, roles, results: res, window: null };

  if (bq >= 0) {
    const b = batteryCrank(bin.mean[bq], bin.min[bq], n, W, volt);
    const j = deps.judge('battery', { vmin: b.vmin, vmax: b.vmax, vmean: b.vmean }, P(bq));
    const rows = [row('Покой до пуска', fmt(b.rest, 2), 'В'), ...j.rows];
    let level = j.level, text = j.text;
    rows.push(row('Ниже ' + fmt(9.6 * volt / 12, 1) + ' В', sec(b.below96)), row('Ниже ' + fmt(10 * volt / 12, 0) + ' В', sec(b.below10)));
    if (b.crank) {
      win = b.crank;
      rows.push(row('Минимум был на', fmt(b.tMin, 2), 'с записи'), row('Длительность просадки', sec(b.crankS)));
      rows.push(row('Восстановление после минимума', b.recoverS === null ? 'не наступило' : sec(b.recoverS)));
      if (b.recoverS === null && level === 'ok') { level = 'warn'; text = 'напряжение не вернулось к покою до конца записи (двигатель не завёлся?)'; }
    } else {
      rows.push(row('Просадка', 'не найдена'));
      if (level === 'ok') text = 'просадки ниже 90% покоя нет — запись без прокрутки стартером?';
    }
    const w = b.crank ? [b.crank[0] / W, b.crank[1] / W] : null;
    res.push({ id: 'battery', ch: bq, title: 'Аккумулятор при пуске', level, text, rows, window: w, mark: { t: b.tMin, label: fmt(b.vmin, 2) + ' В' }, note: '' });
  }
  for (let q = 0; q < bin.nch; q++) {
    const r = roles[q].role;
    if (r === 'cur') {
      const own = win || activeWindow(bin.mean[q], n, W);
      if (!own || own[1] - own[0] < 0.5 * W) { res.push({ id: 'relcomp', ch: q, title: 'Относительная компрессия (CH' + (q + 1) + ')', level: 'none', text: 'не найдено участка прокрутки со стартером (≥ 0,5 с)', rows: [], window: null, note: '' }); continue; }
      const pad = Math.round(0.1 * W), a = Math.max(0, own[0] - pad), e = Math.min(n, own[1] + pad);
      const r1 = deps.auto.relCompression(bin.mean[q].subarray(a, e), e - a, W, { cyl: o.cyl, mode: 'current' });
      const j = deps.judge('relcomp', r1, P(q));
      res.push({ id: 'relcomp', ch: q, title: 'Относительная компрессия (CH' + (q + 1) + ', ' + o.cyl + ' цил.)', level: j.level, text: j.text, rows: j.rows, window: [a / W, e / W],
        humps: (r1.humps || []).map((h) => ({ t: (a + h.idx) / W, pct: h.pct })), note: '' });
    } else if (r === 'crank') {
      const a = win ? win[0] : 0, e = win ? win[1] : n;
      const r1 = deps.auto.analyzeCrank(bin.mean[q].subarray(a, e), e - a, W, { teeth: o.teeth, missing: o.missing });
      const j = deps.judge('crank', r1, P(q));
      res.push({ id: 'crank', ch: q, title: 'ДПКВ (CH' + (q + 1) + ', ' + o.teeth + '−' + o.missing + ')', level: j.level, text: j.text, rows: j.rows, window: win ? [a / W, e / W] : null,
        note: bin.W < 5000 ? 'частота сворачивания ' + bin.W + ' бин/с мала для зубьев' : '' });
    }
  }
  out.window = win ? [win[0] / W, win[1] / W] : null;
  for (const r of res) {
    if (r.window && holeIn(r.window[0], r.window[1])) {
      r.note = (r.note ? r.note + '; ' : '') + 'в этом участке есть разрыв записи — числа могут быть неполными';
      if (r.level === 'ok') { r.level = 'warn'; r.text = 'норма, но в участке есть разрыв записи'; }
    }
  }
  return out;
}
