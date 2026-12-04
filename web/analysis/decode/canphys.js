// decode/canphys.js - CAN physical layer from both wires (CAN_H on CH1, CAN_L on CH2) in frame mode.
// analyzeCanPhys(): settled recessive/dominant levels of H, L, H-L and the common mode, edge rise/fall (10-90 %),
// H/L skew, overshoot/ringing after edges, and per decoded frame: transmitter amplitude, ACK amplitude, bit clock error.
// CanPhysAgg keeps the last captures + a per-ID table; physVerdict() turns it into plain-language findings
// (ISO 11898-2 bus levels). Needs >= MIN_PHYS_SPB samples per bit; the decoder alone works from 2.5.
import { Wave, robustMinGap, autoThreshold } from './common.js';
import { CAN_BITRATES } from './can.js';

export const MIN_PHYS_SPB = 6;
const DOM_TH = 0.9, REC_TH = 0.5;       // ISO 11898-2 receiver: dominant > 0.9 V, recessive < 0.5 V

function median(a) {
  if (!a.length) return NaN;
  const s = Float64Array.from(a).sort(), m = s.length >> 1;
  return s.length & 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}
/** linear crossing of level v in x between samples i0..i1 (forward from i0 if dir > 0, backward otherwise) */
function cross(x, i0, i1, v, dir, n) {
  if (dir > 0) { for (let i = Math.max(1, i0); i <= i1 && i < n; i++) { const p = x[i - 1], c = x[i]; if ((p - v) * (c - v) <= 0 && p !== c) return i - 1 + (v - p) / (c - p); } }
  else { for (let i = Math.min(n - 1, i0); i >= i1 && i >= 1; i--) { const p = x[i - 1], c = x[i]; if ((p - v) * (c - v) <= 0 && p !== c) return i - 1 + (v - p) / (c - p); } }
  return NaN;
}

/** h, l: volts of CAN_H / CAN_L (n samples at fs). opts: bitrate (0/absent = estimate), annotations (decodeCan output
 *  on the same capture, for per-frame numbers). Returns {error} or
 *  {bitrate, spb, rec:{h,l,d,cm}, dom:{h,l,d,cm}, rise, fall, skewRise, skewFall (s, + = H later than L), over, under
 *   (fraction of the swing), glitches, edges, frames:[{id, ext, dDom, dAck, clk}]} */
export function analyzeCanPhys(h, l, n, fs, opts = {}) {
  if (n < 64) return { error: 'мало точек' };
  const d = new Float32Array(n);
  for (let i = 0; i < n; i++) d[i] = h[i] - l[i];
  let rate = opts.bitrate || 0;
  if (!rate) {
    const w = new Wave(d, n, { threshold: (DOM_TH + REC_TH) / 2, hyst: 0.1 });
    if (w.ne < 4) return { error: 'на шине нет переключений (H−L не доходит до 0,9 В)' };
    const m = robustMinGap(w.pos, w.ne);
    rate = CAN_BITRATES.slice().sort((p, q) => Math.abs(Math.log(fs / p / m)) - Math.abs(Math.log(fs / q / m)))[0];
  }
  const spb = fs / rate;
  if (spb < MIN_PHYS_SPB) return { error: 'для физики шины нужно ≥ ' + MIN_PHYS_SPB + ' точек на бит (сейчас ' + spb.toFixed(1) + '): короче развёртка' };
  // state per sample (bus's own two clusters, so a leaking recessive level is still found), then "settled" = inside
  // a run and >= q samples away from both of its ends
  const at = autoThreshold(d, n, 0.05);     // narrow band: a weak node at half the swing is still dominant
  if (!(at.swing >= 0.3)) return { error: 'на шине нет переключений (размах H−L < 0,3 В)', bitrate: rate, spb };
  const st = new Int8Array(n);
  for (let i = 0; i < n; i++) st[i] = d[i] > at.hi ? 1 : d[i] < at.lo ? 0 : -1;
  const q = Math.max(1, Math.ceil(0.25 * spb)), lv = { 0: { h: [], l: [] }, 1: { h: [], l: [] } };
  const settled = new Uint8Array(n);
  for (let i = 0; i < n;) {
    let j = i; while (j < n && st[j] === st[i]) j++;
    if (st[i] >= 0) {
      const stride = Math.max(1, Math.floor((j - i) / 64));      // long idle runs must not drown the dominant bits
      for (let k = i + q; k < j - q; k++) { settled[k] = 1; if ((k - i) % stride === 0) { lv[st[i]].h.push(h[k]); lv[st[i]].l.push(l[k]); } }
    }
    i = j;
  }
  if (!lv[1].h.length || !lv[0].h.length) return { error: 'нет устойчивых доминантных и рецессивных битов', bitrate: rate, spb };
  const L = (s) => { const H = median(lv[s].h), Lo = median(lv[s].l); return { h: H, l: Lo, d: H - Lo, cm: (H + Lo) / 2 }; };
  const rec = L(0), dom = L(1), sw = dom.d - rec.d, mid = (dom.d + rec.d) / 2;
  const hMid = (dom.h + rec.h) / 2, lMid = (dom.l + rec.l) / 2;
  const rise = [], fall = [], skR = [], skF = [], over = [], under = [];
  let glitches = 0, edges = 0;
  const w = new Wave(d, n, { threshold: mid, hyst: 0.15 * sw });
  const hw = Math.max(2, Math.ceil(0.5 * spb));
  for (let e = 0; e < w.ne; e++) {
    const t = w.pos[e], i = Math.round(t), up = w.lvl[e] === 1;       // up: recessive -> dominant (H-L rises)
    const prev = e > 0 ? w.pos[e - 1] : -Infinity, next = e + 1 < w.ne ? w.pos[e + 1] : Infinity;
    // a glitch is a pulse = two close edges: count it once, on its trailing edge (before the record-border skip),
    // and measure neither edge as a bit edge
    if (t - prev < 0.6 * spb) { glitches++; continue; }
    if (next - t < 0.6 * spb) continue;
    if (i - hw < 1 || i + hw >= n) continue;                            // edge cut by the record border
    edges++;
    const v10 = rec.d + 0.1 * sw, v90 = rec.d + 0.9 * sw;
    const a = cross(d, i + 1, i - hw, up ? v10 : v90, -1, n), b = cross(d, i, i + hw, up ? v90 : v10, 1, n);
    if (isFinite(a) && isFinite(b) && b >= a) (up ? rise : fall).push((b - a) / fs);
    const th = cross(h, i - hw, i + hw, hMid, 1, n), tl = cross(l, i - hw, i + hw, lMid, 1, n);
    if (isFinite(th) && isFinite(tl)) (up ? skR : skF).push((th - tl) / fs);
    // overshoot against the level this same bit settles to (ACK and other nodes drive other amplitudes)
    const len = Math.min(next - t, spb), e1 = Math.min(n, Math.floor(t + 0.9 * len)), e0 = Math.ceil(t + 0.6 * len);
    let ex = up ? -Infinity : Infinity, tg = 0, nt = 0;
    for (let k = e0; k < e1; k++) { tg += d[k]; nt++; }
    for (let k = i + 1; k < Math.min(n, t + 0.5 * len); k++) ex = up ? Math.max(ex, d[k]) : Math.min(ex, d[k]);
    if (nt && isFinite(ex)) (up ? over : under).push(Math.max(0, up ? ex - tg / nt : tg / nt - ex) / sw);
  }
  // per decoded frame: transmitter = settled dominant before the ACK field, ACK = middle bit of the ack field
  const frames = [], A = opts.annotations || [];
  let ack = null;
  for (const an of A) {
    if (an.type === 'ack') { ack = an; continue; }
    if (an.type !== 'frame' || !an.frame) continue;
    const fr = an.frame, s0 = Math.max(0, Math.floor(fr.s0)), aS = ack && ack.s0 > fr.s0 && ack.s0 < fr.s1 ? ack.s0 : fr.s1;
    const tx = [];
    for (let k = s0; k < aS && k < n; k++) if (settled[k] && st[k] === 1) tx.push(d[k]);
    let dAck = NaN;
    if (fr.acked && aS < fr.s1) {
      const ak = []; for (let k = Math.ceil(aS + 1.25 * spb); k < aS + 1.75 * spb && k < n; k++) ak.push(d[k]);
      dAck = median(ak);
    }
    // bit clock of the transmitter: least-squares bit time from its own edges (SOF .. before ACK)
    // (bit counts from the running estimate: 1 % over 100 bits is a whole bit)
    let sxk = 0, skk = 0, p0 = NaN, bt = spb;
    for (let e = w.firstEdgeAtOrAfter(fr.s0 - 0.5 * spb); e < w.ne && w.pos[e] < aS - 0.5 * spb; e++) {
      if (isNaN(p0)) { p0 = w.pos[e]; continue; }
      const dt = w.pos[e] - p0, k = Math.round(dt / bt);
      if (k > 0) { sxk += dt * k; skk += k * k; bt = sxk / skk; }
    }
    frames.push({ id: fr.id, ext: fr.ext, crcOk: fr.crcOk, dDom: median(tx), dAck, clk: skk > 0 ? spb / bt - 1 : NaN });
    ack = null;
  }
  return { bitrate: rate, spb, fs, rec, dom, rise: median(rise), fall: median(fall), skewRise: median(skR), skewFall: median(skF),
    over: over.length ? Math.max(...over) : NaN, overMed: median(over), under: under.length ? Math.max(...under) : NaN, underMed: median(under),
    glitches, edges, frames };
}

/** accumulates analyzeCanPhys() results of consecutive captures (last `keep`) and a per-ID table */
export class CanPhysAgg {
  constructor(keep = 100) { this.keep = keep; this.clear(); }
  clear() { this.caps = []; this.ids = new Map(); this.n = 0; }
  add(r) {
    if (!r || r.error) return;
    this.n++; this.caps.push(r); if (this.caps.length > this.keep) this.caps.shift();
    for (const f of r.frames) {
      const k = (f.ext ? 'x' : '') + f.id;
      let e = this.ids.get(k);
      if (!e) this.ids.set(k, (e = { id: f.id, ext: f.ext, n: 0, d: [], ack: [], clk: [], bad: 0 }));
      e.n++; if (!f.crcOk) e.bad++;
      for (const [arr, v] of [[e.d, f.dDom], [e.ack, f.dAck], [e.clk, f.clk]]) if (isFinite(v)) { arr.push(v); if (arr.length > 50) arr.shift(); }
    }
  }
  /** medians over the kept captures, same shape as one result (+ frames count, idle lists dropped) */
  summary() {
    const C = this.caps; if (!C.length) return null;
    const m = (f) => median(C.map(f).filter(isFinite)), mx = (f) => { const a = C.map(f).filter(isFinite); return a.length ? Math.max(...a) : NaN; };
    const lvl = (k) => ({ h: m((c) => c[k].h), l: m((c) => c[k].l), d: m((c) => c[k].d), cm: m((c) => c[k].cm) });
    return { n: this.n, bitrate: C[C.length - 1].bitrate, spb: C[C.length - 1].spb, rec: lvl('rec'), dom: lvl('dom'),
      rise: m((c) => c.rise), fall: m((c) => c.fall), skewRise: m((c) => c.skewRise), skewFall: m((c) => c.skewFall),
      over: mx((c) => c.over), under: mx((c) => c.under), overMed: m((c) => c.overMed), underMed: m((c) => c.underMed),
      glitches: C.reduce((s, c) => s + c.glitches, 0), edges: C.reduce((s, c) => s + c.edges, 0) };
  }
  /** per-ID rows sorted by ID: {id, ext, n, bad, d, dMin, dMax, ack, clk} */
  table() {
    const out = [];
    for (const e of this.ids.values()) out.push({ id: e.id, ext: e.ext, n: e.n, bad: e.bad, d: median(e.d), dMin: e.d.length ? Math.min(...e.d) : NaN, dMax: e.d.length ? Math.max(...e.d) : NaN,
      ack: median(e.ack), clk: median(e.clk) });
    return out.sort((a, b) => a.id - b.id);
  }
}

/** per-ID findings (weak transmitter, clock drift, CRC errors) appended to `out` */
function nodeChecks(out, rows, V, say) {
  // per node
  if (rows.length >= 2) {
    const ds = rows.filter((x) => isFinite(x.d)).map((x) => x.d), md = median(ds);
    for (const x of rows) {
      const name = 'ID 0x' + x.id.toString(16).toUpperCase().padStart(x.ext ? 8 : 3, '0');
      if (isFinite(x.d) && md > 0 && x.d < 0.8 * md) say('warn', name + ': размах ' + V(x.d) + ' при обычных ' + V(md) + ' — у этого блока слабый трансивер или плохой контакт в его разъёме');
      if (isFinite(x.clk) && Math.abs(x.clk) > 0.005) say(Math.abs(x.clk) > 0.01 ? 'bad' : 'warn', name + ': тактовая частота уплыла на ' + (x.clk * 100).toFixed(2) + '% — кварц/резонатор блока');
      if (x.bad > 0 && x.bad >= 0.1 * x.n) say('warn', name + ': ' + x.bad + ' из ' + x.n + ' кадров с ошибкой CRC');
    }
  }
  return out;
}

/** plain-language findings for a summary (+ optional ID table): [{lvl: 'ok'|'warn'|'bad', text}] */
export function physVerdict(s, rows = []) {
  const out = [], V = (v) => v.toFixed(2) + ' В', ns = (t) => Math.round(t * 1e9) + ' нс';
  const say = (lvl, text) => out.push({ lvl, text });
  if (!s) return out;
  const r = s.rec, dm = s.dom, res = 1 / (s.spb * s.bitrate);      // one sample, s
  if (![r.h, r.l, r.d, r.cm, dm.h, dm.l, dm.d, dm.cm].every(isFinite)) { say('warn', 'мало данных: уровни шины не измерены (нет устойчивых битов)'); return out; }
  // fault-tolerant low-speed CAN (ISO 11898-3): recessive H ~0.2 V / L ~4.8 V, dominant H ~3.6 / L ~1.4. The 11898-2 level
  // and edge checks do not apply (slow edges are by design): say so and keep only the per-node checks
  if (r.d < -1 || (r.h < 1 && r.l > 4)) {
    say('warn', 'похоже на отказоустойчивую CAN (ISO 11898-3): покой H ' + V(r.h) + ', L ' + V(r.l) + ', доминант H ' + V(dm.h) + ', L ' + V(dm.l) + ' — оценка уровней и фронтов по 11898-2 неприменима, проверяются только блоки по ID');
    return nodeChecks(out, rows, V, say);
  }
  // recessive: both wires near 2.5 V, H-L ~ 0
  if (r.h < 1.5 || r.h > 3.5 || r.l < 1.5 || r.l > 3.5) say('bad', 'покой: H ' + V(r.h) + ', L ' + V(r.l) + ' — норма 2,0–3,0 В: нет питания трансиверов, обрыв массы или провод на массе/плюсе');
  else if (r.h < 2.0 || r.h > 3.0 || r.l < 2.0 || r.l > 3.0) say('warn', 'покой: H ' + V(r.h) + ', L ' + V(r.l) + ' — край нормы 2,0–3,0 В');
  else say('ok', 'покой: H ' + V(r.h) + ', L ' + V(r.l) + ' (норма 2,0–3,0)');
  if (Math.abs(r.d) > REC_TH) say('bad', 'в покое H−L = ' + V(r.d) + ': приёмники видят «доминант» — утечка/замыкание между проводами или узел держит шину');
  else if (Math.abs(r.d) > 0.15) say('warn', 'в покое H−L = ' + V(r.d) + ' (должно быть ≈ 0): утечка или перекос подтяжки');
  // dominant
  if (dm.d < 1.2) say('bad', 'доминант H−L = ' + V(dm.d) + ' (норма 1,5–3,0): лишний терминатор, замыкание на шине или слабый трансивер');
  else if (dm.d < 1.5) say('warn', 'доминант H−L = ' + V(dm.d) + ' — ниже нормы 1,5 В: проверить терминаторы (должно быть 60 Ом между H и L при выключенном зажигании)');
  else if (dm.d > 3.0) say('bad', 'доминант H−L = ' + V(dm.d) + ' — выше 3,0 В: похоже, нет обоих терминаторов (обрыв шины)');
  else if (dm.d > 2.6) say('warn', 'доминант H−L = ' + V(dm.d) + ' — высоковато: похоже, стоит только один терминатор (120 Ом вместо 60)');
  else say('ok', 'доминант H−L = ' + V(dm.d) + ' (норма 1,5–3,0, обычно ≈ 2 В при 60 Ом)');
  if (dm.h < 2.75 || dm.l > 2.25) say('warn', 'доминант: H ' + V(dm.h) + ' (норма ≥ 2,75), L ' + V(dm.l) + ' (норма ≤ 2,25)');
  // common mode: should not jump between recessive and dominant
  const dcm = dm.cm - r.cm;
  if (Math.abs(dcm) > 0.5) say('bad', 'синфазное смещение скачет на ' + V(dcm) + ' между битами: несимметрия H/L — провода не витая пара, один провод через сопротивление, или массы узлов разные');
  else if (Math.abs(dcm) > 0.25) say('warn', 'синфазное смещение меняется на ' + V(dcm) + ' (≤ 0,25 хорошо): лёгкая несимметрия H/L');
  // edges (NaN = not measured: edge cut by the record border, noise, no clean edges)
  const fin = (v) => (isFinite(v) ? v : NaN), enough = s.edges >= 4;
  const sk = Math.max(Math.abs(s.skewRise) || 0, Math.abs(s.skewFall) || 0);
  if (!enough) say('warn', 'мало данных: чистых фронтов ' + (s.edges || 0) + ' (нужно ≥ 4) — перекос, скорость фронтов и звон не оценены');
  else {
    if (sk > Math.max(2 * res, 0.05 / s.bitrate)) say('warn', 'перекос H/L на фронтах ' + ns(sk) + ': провода разной длины/ёмкости или один провод с плохим контактом');
    const slow = Math.max(fin(s.rise) || 0, fin(s.fall) || 0);
    if (!isFinite(s.rise) && !isFinite(s.fall)) say('warn', 'мало данных: время фронтов не измерено');
    else if (slow > 0.15 / s.bitrate) say('bad', 'фронты затянуты: ' + ns(slow) + ' (' + Math.round(slow * s.bitrate * 100) + '% бита) — большая ёмкость шины, нет терминатора или слабый узел');
    else if (slow > 2 * res) say('ok', 'фронты: подъём ' + ns(s.rise) + ', спад ' + ns(s.fall));
    else say('ok', 'фронты быстрее точки развёртки (' + ns(res) + '): короче развёртка — точнее');
    const ring = Math.max(fin(s.over) || 0, fin(s.under) || 0), haveRing = isFinite(s.over) || isFinite(s.under);
    const gl = s.glitches > 1 + 0.01 * s.edges ? ', ложных перескоков: ' + s.glitches + ' на ' + s.edges + ' фронтов' : '';
    if (!haveRing && !gl) say('warn', 'мало данных: звон не измерен');
    else if (ring > 0.4) say('bad', 'звон/выбросы после фронтов до ' + Math.round(ring * 100) + '% размаха' + gl + ' — отражения: нет терминатора на конце или длинный отвод');
    else if (ring > 0.2 || gl) say('warn', 'выбросы после фронтов до ' + Math.round(ring * 100) + '% размаха (≤ 20% хорошо)' + gl + ': проверить терминаторы и отводы');
    else say('ok', 'звона нет (выбросы ≤ ' + Math.round(ring * 100) + '%)');
  }
  return nodeChecks(out, rows, V, say);
}
