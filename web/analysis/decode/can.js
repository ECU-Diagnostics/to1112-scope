// decode/can.js - classic CAN 2.0A/B decoder from analog samples.
// Sources: 'h' (CAN_H, dominant = high), 'l' (CAN_L, dominant = low), 'diff' (a - b, dominant = high).
// Features: auto bitrate among 33.3k/83.3k/100k/125k/250k/500k/800k/1M, configurable sample point with hard resync on edges,
// bit destuffing, CRC-15, ACK slot, stuff/form/CRC errors, error-frame recovery. CAN FD frames are flagged, not decoded.
import { Wave, ann, hex, robustMinGap } from './common.js';

export const CAN_BITRATES = [33333, 83333, 100000, 125000, 250000, 500000, 800000, 1000000];

/** CAN CRC-15 (poly 0x4599) over an array/Uint8Array of destuffed bits (SOF .. end of data). */
export function crc15(bits, n = bits.length) {
  let crc = 0;
  for (let i = 0; i < n; i++) { const nx = bits[i] ^ ((crc >> 14) & 1); crc = (crc << 1) & 0x7FFF; if (nx) crc ^= 0x4599; }
  return crc;
}

class Fail extends Error { constructor(kind, t) { super(kind); this.kind = kind; this.t = t; } }

function decodeAtRate(w, n, fs, bt, sp, A, frames) {
  let cursor = 0, errors = 0, good = 0;
  const win = 0.3 * bt;
  while (true) {
    // find SOF: falling edge (to dominant = bit 0) preceded by >= 7 recessive bit times
    let e = w.firstEdgeAtOrAfter(cursor);
    while (e < w.ne) {
      if (w.lvl[e] === 0 && (e > 0 ? w.pos[e] - w.pos[e - 1] : w.pos[e]) >= 6.5 * bt) break;
      if (e === 0 && w.lvl[0] === 0) break;          // record starts recessive: first frame may follow < 6.5 bits of idle, see `weak`
      e++;
    }
    if (e >= w.ne) break;
    // first edge with less than 6.5 recessive bits before it: idle is not proven (the record may start inside a frame), so
    // it counts only as a complete frame with a good CRC and leaves no trace otherwise
    const weak = e === 0 && w.pos[0] < 6.5 * bt;
    let tb = w.pos[e], ei = e;
    const bs = [], bitsArr = [];                  // raw bit start times; destuffed bits for CRC
    let lastb = -1, run = 0, stuffPending = false;
    const rawBit = () => {
      if (tb + bt > n + 0.5) throw new Fail('truncated', tb);
      const b = w.at(tb + sp * bt); bs.push(tb);
      // advance with hard resync
      const exp = tb + bt; let j = w.firstEdgeAtOrAfter(tb + 0.5 * bt);
      tb = (j < w.ne && Math.abs(w.pos[j] - exp) <= win) ? w.pos[j] : exp;
      return b;
    };
    const dataBit = () => {
      if (stuffPending) {
        const s = rawBit(); stuffPending = false;
        if (s === lastb) throw new Fail('stuff', bs[bs.length - 1]);
        lastb = s; run = 1;
      }
      const b = rawBit();
      if (b === lastb) run++; else { lastb = b; run = 1; }
      if (run === 5) stuffPending = true;
      return b;
    };
    const fields = [];
    const fld = (name, from, to, text, value, err) => fields.push({ name, from, to, text, value, err });
    const readN = (k) => { let v = 0; for (let i = 0; i < k; i++) { const b = dataBit(); bitsArr.push(b); v = v * 2 + b; } return v; };
    let fr = null;
    try {
      let k0 = bs.length; const sof = dataBit(); bitsArr.push(sof);
      if (sof !== 0) throw new Fail('form', tb);
      fld('sof', k0, bs.length, 'SOF', 0);
      k0 = bs.length; let id = readN(11); const b1 = readN(1), ide = readN(1);
      let ext = ide === 1, rtr, fd = false;
      if (!ext) { rtr = b1; const r0 = readN(1); if (r0 === 1) fd = true; }
      else { const lo = readN(18); id = id * 262144 + lo; rtr = readN(1); const r1 = readN(1); readN(1); if (r1 === 1) fd = true; }   // ext: FDF takes the r1 slot
      fld('id', k0, bs.length, 'ID ' + hex(id, ext ? 8 : 3) + (ext ? ' (ext)' : '') + (rtr ? ' RTR' : ''), id);
      if (fd) throw new Fail('fd', tb);
      k0 = bs.length; const dlc = readN(4); fld('dlc', k0, bs.length, 'DLC ' + dlc, dlc);
      const nb = rtr ? 0 : Math.min(dlc, 8), data = [];
      for (let i = 0; i < nb; i++) { k0 = bs.length; const v = readN(8); data.push(v); fld('data', k0, bs.length, hex(v), v); }
      const calc = crc15(bitsArr);
      k0 = bs.length; const crc = readN(15);
      if (stuffPending) { const s = rawBit(); stuffPending = false; if (s === lastb) throw new Fail('stuff', bs[bs.length - 1]); }
      const crcOk = crc === calc;
      fld('crc', k0, bs.length, 'CRC ' + hex(crc, 4) + (crcOk ? '' : ' (calc ' + hex(calc, 4) + ')'), crc, crcOk ? null : 'CRC mismatch');
      k0 = bs.length; const cd = rawBit(); const ack = rawBit(), ad = rawBit();
      fld('ack', k0, bs.length, ack === 0 ? 'ACK' : 'no ACK', ack === 0 ? 1 : 0, (cd !== 1 || ad !== 1) ? 'form error (delimiter)' : null);
      k0 = bs.length; let eofOk = true; for (let i = 0; i < 7; i++) if (rawBit() !== 1) eofOk = false;
      fld('eof', k0, bs.length, 'EOF', null, eofOk ? null : 'form error (EOF)');
      fr = { id, ext, rtr: !!rtr, dlc, data, crc, crcCalc: calc, crcOk, acked: ack === 0, t0: bs[0] / fs, t1: tb / fs, s0: bs[0], s1: tb,
        error: !crcOk ? 'CRC mismatch' : (cd !== 1 || ad !== 1 || !eofOk) ? 'form error' : null };
    } catch (ex) {
      if (!(ex instanceof Fail)) throw ex;
      if (weak) { cursor = w.pos[0] + 0.5 * bt; continue; }
      for (const f of fields) A.push(ann(fs, bs[f.from], bs[f.to] !== undefined ? bs[f.to] : tb, f.name, f.text, f.value, f.err));
      if (ex.kind === 'truncated') break;
      errors++;
      if (ex.kind === 'fd') A.push(ann(fs, bs[0], tb, 'error', 'CAN FD frame (not decoded)', null, 'fd'));
      else A.push(ann(fs, ex.t, ex.t + bt, 'error', ex.kind === 'stuff' ? 'Stuff error / error flag' : 'Form error', null, ex.kind));
      // recover: wait for >= 7 recessive bits
      let j = w.firstEdgeAtOrAfter(ex.t); while (j < w.ne && !(w.lvl[j] === 1 && (j + 1 < w.ne ? w.pos[j + 1] : n) - w.pos[j] >= 7 * bt)) j++;
      if (j >= w.ne) break;
      cursor = w.pos[j] + 7 * bt; continue;
    }
    if (weak && !fr.crcOk) { cursor = w.pos[0] + 0.5 * bt; continue; }
    for (const f of fields) A.push(ann(fs, bs[f.from], bs[f.to] !== undefined ? bs[f.to] : tb, f.name, f.text, f.value, f.err));
    A.push(Object.assign(ann(fs, fr.s0, fr.s1, 'frame',
      'ID ' + hex(fr.id, fr.ext ? 8 : 3) + (fr.rtr ? ' RTR' : '') + ' [' + fr.dlc + '] ' + fr.data.map(v => hex(v)).join(' ') + (fr.acked ? '' : ' (no ACK)'), fr.id, fr.error), { frame: fr }));
    frames.push(fr); if (fr.crcOk) good++;
    cursor = tb - 0.5 * bt;
  }
  return { good, errors };
}

/** Sample point for spb samples per bit: 0.75, but at least 1.25 samples before the next edge. Edge times are only
 *  known to about +-0.5 sample, so at 2.5 samples/bit a 0.75 sample point sits 0.6 samples from the next edge and a
 *  little noise flips bits; there the bit centre is the safest place. */
export const spFor = (spb) => Math.max(0.5, Math.min(0.75, 1 - 1.25 / spb));

/** opts: fs; source:'h'|'l'|'diff' (default 'h'); bitrate (0=auto); candidates; samplePoint (default: 0.75, moved towards
 *  the bit centre at few samples per bit, see spFor); threshold (V, optional).
 *  a: CAN_H / CAN_L / CH1 ; b: CH2 (diff only). Returns {annotations, frames, bitrate, tried}. */
export function decodeCan(a, b, n, opts) {
  const fs = opts.fs, src = opts.source || 'h';
  let sig = a;
  if (src === 'diff') { sig = new Float32Array(n); for (let i = 0; i < n; i++) sig[i] = a[i] - b[i]; }
  const w = new Wave(sig, n, { invert: src !== 'l', threshold: opts.threshold, hyst: opts.hyst });   // logic: recessive=1, dominant=0
  const out = { annotations: [], frames: [], bitrate: 0, tried: [] };
  if (w.ne < 4) return out;
  let cands = opts.bitrate ? [opts.bitrate] : (opts.candidates || CAN_BITRATES).slice();
  if (!opts.bitrate) {
    const m = robustMinGap(w.pos, w.ne);    // glitch-tolerant; sample point 0.75 needs >= ~2.5 samples/bit
    cands = cands.filter(r => fs / r >= 2.5).sort((p, q) => Math.abs(Math.log(fs / p / m)) - Math.abs(Math.log(fs / q / m)));
  }
  if (!cands.length) { out.error = 'мало отсчётов на бит CAN (нужно >= 2.5): поднимите частоту дискретизации'; return out; }
  let best = null;
  for (const r of cands) {
    const A = [], F = [], res = decodeAtRate(w, n, fs, fs / r, opts.samplePoint || spFor(fs / r), A, F);
    const score = res.good * 10 + F.length - res.errors * 5;
    out.tried.push({ bitrate: r, score, frames: F.length, good: res.good });
    if (!best || score > best.score) best = { score, r, A, F };
    if (!opts.bitrate && res.good >= 2 && res.errors === 0) break;       // clear winner (closest candidates tried first)
  }
  if (best) { out.annotations = best.A; out.frames = best.F; out.bitrate = best.r; }
  return out;
}
