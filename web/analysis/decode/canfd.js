// decode/canfd.js - CAN FD (ISO 11898-1:2015) + classic CAN decoder from analog samples.
// Same API/annotation format as can.js: decodeCanFd(a, b, n, {fs, source, bitrate, dataBitrate}).
// Arbitration phase at `bitrate` (0 = auto among CAN_BITRATES), data phase (after BRS=1) at `dataBitrate`
// (0 = auto: bit width measured right after BRS, snapped to CANFD_DATA_RATES, confirmed by CRC).
// Handles: FDF/res/BRS/ESI, DLC -> up to 64 bytes, stuff count (gray + parity), fixed stuff bits in the CRC field,
// CRC-17 (<=16 bytes) / CRC-21 (>16 bytes) computed over the stuffed stream, CRC-15 for classic frames.
import { Wave, ann, hex, robustMinGap } from './common.js';
import { crc15, spFor, CAN_BITRATES } from './can.js';

export const CANFD_DATA_RATES = [1000000, 2000000, 4000000, 5000000, 8000000];
export const FD_LEN = [0, 1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 20, 24, 32, 48, 64];
export const fdLen = (dlc) => FD_LEN[dlc & 15];
/** stuff count -> 3 gray bits (value of dynamic stuff bits mod 8) */
export const SC_GRAY = [0, 1, 3, 2, 6, 7, 5, 4];
const CRC_DEF = { 17: { poly: 0x1685B }, 21: { poly: 0x102899 } };

/** CRC-17/21 over bits (stuff bits included), register initialised with 1 in the MSB. w = 17 | 21. */
export function crcFd(bits, n, w) {
  const mask = 2 ** w - 1, top = 2 ** (w - 1), poly = CRC_DEF[w].poly;
  let crc = top;
  for (let i = 0; i < n; i++) { const nx = bits[i] ^ (crc >= top ? 1 : 0); crc = (crc * 2) & mask; if (nx) crc ^= poly; }
  return crc;
}

class Fail extends Error { constructor(kind, t) { super(kind); this.kind = kind; this.t = t; } }

/** one frame starting at SOF edge e. dbt: data-phase bit time (samples), null = probe (stop right after BRS=1).
 *  Returns {fr, fields, bs, tb} | {probe: true, tb} ; throws Fail with .fields/.bs/.tb attached. */
function attempt(w, n, fs, e, btN, spN, dbt, spD, snap) {
  let tb = w.pos[e], bt = btN, sp = spN;
  const bs = [], rawAll = [], destuffed = [], fields = [];
  let lastb = -1, run = 0, stuffPending = false, stuffN = 0, brsSeen = false;
  const rawBit = (after) => {
    if (tb + bt > n + 0.5) throw new Fail('truncated', tb);
    const b = w.at(tb + sp * bt); bs.push(tb);
    const from = tb + 0.5 * bt, smp = tb + sp * bt, end = tb + bt; let dur = bt, nbt = bt, snap = false;
    if (after) { const r = after(b); dur = r[0]; nbt = r[1]; snap = !!r[2]; }
    const exp = tb + dur;
    if (snap) {   // BRS: the transmitter's sample point is unknown, the first edge after ours is the ESI/DLC start
      const j = w.firstEdgeAtOrAfter(smp + 1e-6);
      tb = (j < w.ne && w.pos[j] <= end + 0.3 * nbt) ? w.pos[j] : exp;
    } else {
      const j = w.firstEdgeAtOrAfter(from);
      tb = (j < w.ne && Math.abs(w.pos[j] - exp) <= 0.3 * nbt) ? w.pos[j] : exp;
    }
    return b;
  };
  const dataBit = (after) => {
    if (stuffPending) {
      const s = rawBit(); stuffPending = false; rawAll.push(s);
      if (s === lastb) throw new Fail('stuff', bs[bs.length - 1]);
      lastb = s; run = 1; stuffN++;
    }
    const b = rawBit(after); rawAll.push(b);
    if (b === lastb) run++; else { lastb = b; run = 1; }
    if (run === 5) stuffPending = true;
    return b;
  };
  const fld = (name, from, to, text, value, err) => fields.push({ name, from, to, text, value, err });
  const readN = (k, after) => { let v = 0; for (let i = 0; i < k; i++) { const b = dataBit(i === k - 1 ? after : undefined); destuffed.push(b); v = v * 2 + b; } return v; };
  try {
    let k0 = bs.length; const sof = dataBit(); destuffed.push(sof);
    if (sof !== 0) throw new Fail('form', tb);
    fld('sof', k0, bs.length, 'SOF', 0);
    k0 = bs.length; let id = readN(11); const b1 = readN(1), ide = readN(1);
    const ext = ide === 1; let rtr, fd = false;
    if (!ext) { rtr = b1; if (readN(1) === 1) fd = true; }
    else { id = id * 262144 + readN(18); rtr = readN(1); if (readN(1) === 1) fd = true; if (!fd) readN(1); }   // ext: FDF is in the r1 slot
    let brs = 0, esi = 0, res = 0;
    if (fd) { res = readN(1); }
    fld('id', k0, bs.length, 'ID ' + hex(id, ext ? 8 : 3) + (ext ? ' (ext)' : '') + (rtr && !fd ? ' RTR' : ''), id);
    if (fd) {
      k0 = bs.length;
      brs = readN(1, (b) => {
        if (!b) return [bt, bt];
        brsSeen = true;
        if (dbt === null) throw Object.assign(new Fail('probe', tb), { probe: true });
        const d = [sp * bt + (1 - spD) * dbt, dbt, snap]; bt = dbt; sp = spD; return d;
      });
      esi = readN(1);
      fld('ctrl', k0, bs.length, 'FD' + (brs ? ' BRS' : '') + (esi ? ' ESI' : ''), (brs ? 2 : 0) | (esi ? 1 : 0), res ? 'reserved bit set' : null);
    }
    k0 = bs.length; const dlc = readN(4);
    const len = fd ? fdLen(dlc) : Math.min(dlc, 8), nb = (!fd && rtr) ? 0 : len, data = [];
    fld('dlc', k0, bs.length, 'DLC ' + dlc + (fd && len !== dlc ? ' (' + len + ' B)' : ''), dlc);
    for (let i = 0; i < nb; i++) { k0 = bs.length; const v = readN(8); data.push(v); fld('data', k0, bs.length, hex(v), v); }
    let crcW = 15, calc, crc, crcOk, scOk = true, scRx = null, scErr = null;
    if (!fd) {
      calc = crc15(destuffed);
      k0 = bs.length; crc = readN(15);
      if (stuffPending) { const s = rawBit(); stuffPending = false; if (s === lastb) throw new Fail('stuff', bs[bs.length - 1]); }
    } else {
      crcW = nb > 16 ? 21 : 17; calc = crcFd(rawAll, rawAll.length, crcW);
      const scCalc = stuffN & 7;
      let prev = lastb, i = 0; const tot = 4 + crcW; let sc = 0, par = 0; crc = 0; k0 = bs.length;
      const fsbBit = () => { const s = rawBit(); if (s === prev) throw new Fail('stuff', bs[bs.length - 1]); prev = s; };
      for (; i < tot; i++) {
        if (i % 4 === 0) fsbBit();
        const b = rawBit(); prev = b;
        if (i < 3) sc = sc * 2 + b; else if (i === 3) par = b; else crc = crc * 2 + b;
        if (i === 3) {
          scRx = SC_GRAY.indexOf(sc);
          if ((sc ^ (sc >> 1) ^ (sc >> 2) ^ par) & 1) scErr = 'stuff count parity error';
          else if (scRx !== scCalc) scErr = 'stuff count mismatch (got ' + scRx + ', counted ' + scCalc + ')';
          fld('stuffcnt', k0, bs.length, 'SC ' + (scRx < 0 ? '?' : scRx) + (scErr ? ' (counted ' + scCalc + ')' : ''), scRx, scErr);
          scOk = !scErr; k0 = bs.length;
        }
      }
    }
    crcOk = crc === calc;
    fld('crc', k0, bs.length, 'CRC' + (fd ? crcW : '') + ' ' + hex(crc, Math.ceil(crcW / 4)) + (crcOk ? '' : ' (calc ' + hex(calc, Math.ceil(crcW / 4)) + ')'), crc, crcOk ? null : 'CRC mismatch');
    k0 = bs.length;
    const back = (b) => { if (!(fd && brs)) return [bt, bt]; const d = [sp * bt + (1 - spN) * btN, btN]; bt = btN; sp = spN; return d; };
    const cd = rawBit(back), ack = rawBit(), ad = rawBit();
    fld('ack', k0, bs.length, ack === 0 ? 'ACK' : 'no ACK', ack === 0 ? 1 : 0, (cd !== 1 || ad !== 1) ? 'form error (delimiter)' : null);
    k0 = bs.length; let eofOk = true; for (let i = 0; i < 7; i++) if (rawBit() !== 1) eofOk = false;
    fld('eof', k0, bs.length, 'EOF', null, eofOk ? null : 'form error (EOF)');
    const error = !crcOk ? 'CRC mismatch' : !scOk ? scErr : (cd !== 1 || ad !== 1 || !eofOk) ? 'form error' : res ? 'reserved bit set' : null;
    const fr = { id, ext, rtr: !!rtr && !fd, fd, brs: !!brs, esi: !!esi, dlc, len: nb, data, crc, crcBits: crcW, crcCalc: calc, crcOk,
      stuffCount: scRx, stuffCountOk: scOk, stuffBits: stuffN, dataBitrate: brs ? Math.round(fs / dbt) : 0, acked: ack === 0, t0: bs[0] / fs, t1: tb / fs, s0: bs[0], s1: tb, error };
    return { fr, fields, bs, tb, brsSeen };
  } catch (ex) {
    if (ex.probe) return { probe: true, tb, bs, fields };
    if (ex instanceof Fail) { ex.fields = fields; ex.bs = bs; ex.tb = tb; ex.brsSeen = brsSeen; }
    throw ex;
  }
}

function decodeAtRate(w, n, fs, btN, o, A, frames) {
  let cursor = 0, errors = 0, good = 0;
  const spN = o.sp || spFor(btN);
  const dr = o.dataBitrate ? [o.dataBitrate] : (o.dataCandidates || CANFD_DATA_RATES).filter(r => r >= fs / btN && fs / r >= 2.5);
  const run = (e, dbt, snap) => { try { return attempt(w, n, fs, e, btN, spN, dbt, dbt ? (o.sp || spFor(dbt)) : 0, snap); } catch (ex) { if (!(ex instanceof Fail)) throw ex; return { ex }; } };
  while (true) {
    let e = w.firstEdgeAtOrAfter(cursor);
    while (e < w.ne) {
      if (w.lvl[e] === 0 && (e > 0 ? w.pos[e] - w.pos[e - 1] : w.pos[e]) >= 6.5 * btN) break;
      if (e === 0 && w.lvl[0] === 0) break;          // record starts recessive: first frame may follow < 6.5 bits of idle, see `weak`
      e++;
    }
    if (e >= w.ne) break;
    const weak = e === 0 && w.pos[0] < 6.5 * btN;    // idle not proven: counts only as a complete error-free frame
    // candidate data-phase rates: fixed, or ordered by the bit width measured right after BRS
    let order = dr;
    if (!o.dataBitrate && dr.length > 1) {
      const p = run(e, null);
      if (p.probe) {
        const j = w.firstEdgeAtOrAfter(p.tb + 0.5 * btN), m = robustMinGap(w.pos.subarray(j, Math.min(w.ne, j + 26)), Math.min(w.ne - j, 26));
        if (m > 0) order = dr.slice().sort((a, b) => Math.abs(Math.log(fs / a / m)) - Math.abs(Math.log(fs / b / m)));
      }
    }
    let r = null;
    scan: for (const rate of order.length ? order : [0]) {
      for (const snap of [true, false]) {     // snap to the ESI edge, else trust the sample-point estimate (ESI=1)
        const c = run(e, rate ? fs / rate : btN, snap);
        if (!r) r = c;
        if (c.fr && !c.fr.error) { r = c; break scan; }
        if (!(c.fr ? c.fr.brs : c.ex.brsSeen) || (c.ex && c.ex.kind === 'truncated')) break scan;
      }
    }
    if (weak && (!r.fr || r.fr.error)) { cursor = w.pos[0] + 0.5 * btN; continue; }
    const done = r.fr ? r : r.ex;
    const fields = done.fields, bs = done.bs, tb = done.tb;
    const emit = () => { for (const f of fields) A.push(ann(fs, bs[f.from], bs[f.to] !== undefined ? bs[f.to] : tb, f.name, f.text, f.value, f.err)); };
    if (!r.fr) {
      const ex = r.ex; emit();
      if (ex.kind === 'truncated') break;
      errors++;
      A.push(ann(fs, ex.t, ex.t + btN, 'error', ex.kind === 'stuff' ? 'Stuff error / error flag' : 'Form error', null, ex.kind));
      let j = w.firstEdgeAtOrAfter(ex.t); while (j < w.ne && !(w.lvl[j] === 1 && (j + 1 < w.ne ? w.pos[j + 1] : n) - w.pos[j] >= 7 * btN)) j++;
      if (j >= w.ne) break;
      cursor = w.pos[j] + 7 * btN; continue;
    }
    const fr = r.fr; emit();
    A.push(Object.assign(ann(fs, fr.s0, fr.s1, 'frame',
      'ID ' + hex(fr.id, fr.ext ? 8 : 3) + (fr.fd ? ' FD' + (fr.brs ? ' BRS' : '') + (fr.esi ? ' ESI' : '') : '') + (fr.rtr ? ' RTR' : '') + ' [' + fr.len + '] ' +
      fr.data.map(v => hex(v)).join(' ') + (fr.acked ? '' : ' (no ACK)'), fr.id, fr.error), { frame: fr }));
    frames.push(fr); if (!fr.error) good++;
    cursor = tb - 0.5 * btN;
  }
  return { good, errors };
}

/** opts: fs; source:'h'|'l'|'diff' (default 'h'); bitrate (0=auto); dataBitrate (0=auto); candidates; dataCandidates;
 *  samplePoint; threshold. Returns {annotations, frames, bitrate, dataBitrate, tried}. */
export function decodeCanFd(a, b, n, opts) {
  const fs = opts.fs, src = opts.source || 'h';
  let sig = a;
  if (src === 'diff') { sig = new Float32Array(n); for (let i = 0; i < n; i++) sig[i] = a[i] - b[i]; }
  const w = new Wave(sig, n, { invert: src !== 'l', threshold: opts.threshold, hyst: opts.hyst });
  const out = { annotations: [], frames: [], bitrate: 0, dataBitrate: 0, tried: [] };
  if (w.ne < 4) return out;
  let cands = opts.bitrate ? [opts.bitrate] : (opts.candidates || [500000, 1000000, 250000, 125000]).slice();
  if (!opts.bitrate) cands = cands.filter(r => fs / r >= 2.5);
  if (!cands.length) { out.error = 'мало отсчётов на бит CAN (нужно >= 2.5): поднимите частоту дискретизации'; return out; }
  let best = null;
  for (const r of cands) {
    const A = [], F = [], res = decodeAtRate(w, n, fs, fs / r, { sp: opts.samplePoint, dataBitrate: opts.dataBitrate, dataCandidates: opts.dataCandidates }, A, F);
    const score = res.good * 10 + F.length - res.errors * 5;
    out.tried.push({ bitrate: r, score, frames: F.length, good: res.good });
    if (!best || score > best.score) best = { score, r, A, F };
    if (!opts.bitrate && res.good >= 2 && res.errors === 0) break;
  }
  if (best) {
    out.annotations = best.A; out.frames = best.F; out.bitrate = best.r;
    const fdf = best.F.filter(f => f.brs && f.dataBitrate); out.dataBitrate = fdf.length ? fdf[0].dataBitrate : 0;
  }
  return out;
}
export { CAN_BITRATES };
