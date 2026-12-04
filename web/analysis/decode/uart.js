// decode/uart.js - UART from analog samples. 5..9 data bits, parity none/even/odd/mark/space, 1/2 stop bits.
import { Wave, ann, hex, printable, robustMinGap } from './common.js';

const MIN_SPB = 3;   // samples per bit below which sampling mid-bit is meaningless
const STD_BAUD = [300, 600, 1200, 2400, 4800, 9600, 14400, 19200, 28800, 38400, 57600, 76800, 115200, 230400, 250000, 460800, 500000, 921600, 1000000];

/** Estimate bit time (samples) from edge spacing: shortest pulse cluster, glitch-tolerant. Returns 0 if not enough edges. */
export function estimateBitTime(w) {
  if (w.ne < 3) return 0;
  return robustMinGap(w.pos, w.ne);
}

/** Read one frame whose start (falling) edge is at ts. Returns {value, parityOk, stopOk, end, bitsArr?} or null if start glitch. */
export function readFrame(w, ts, bit, o) {
  if (w.at(ts + 0.5 * bit) !== 0) return null;
  let v = 0, ones = 0; const nb = o.bits;
  for (let k = 0; k < nb; k++) { const b = w.at(ts + (1 + k + 0.5) * bit); ones += b; if (o.msbFirst) v = (v << 1) | b; else v |= b << k; }
  let parityOk = true, idx = 1 + nb;
  if (o.parity !== 'none') {
    const pb = w.at(ts + (idx + 0.5) * bit); idx++;
    const exp = o.parity === 'even' ? ones & 1 : o.parity === 'odd' ? (ones & 1) ^ 1 : o.parity === 'mark' ? 1 : 0;
    parityOk = pb === exp;
  }
  let stopOk = true; for (let s = 0; s < o.stop; s++) if (w.at(ts + (idx + s + 0.5) * bit) !== 1) stopOk = false;
  return { value: v, parityOk, stopOk, end: ts + (idx + o.stop) * bit };
}

/** opts: fs (required), baud (0/undefined = auto), bits=8, parity='none', stop=1, msbFirst=false, invert=false, threshold(optional V). */
export function decodeUart(x, n, opts) {
  const fs = opts.fs, o = Object.assign({ bits: 8, parity: 'none', stop: 1, msbFirst: false, invert: false }, opts);
  const w = new Wave(x, n, o);
  let bit = o.baud ? fs / o.baud : estimateBitTime(w), baud = bit ? fs / bit : 0;
  if (!o.baud && baud) { for (const b of STD_BAUD) if (Math.abs(b / baud - 1) < 0.04) { baud = b; bit = fs / b; break; } }
  const out = { annotations: [], baud, bitTime: bit / fs, bytes: [] };
  if (!bit) return out;
  if (bit < MIN_SPB) { out.error = 'мало отсчётов на бит (' + bit.toFixed(1) + ' < ' + MIN_SPB + '): поднимите частоту дискретизации'; return out; }
  let i = 0;
  while (i < w.ne) {
    if (w.lvl[i] !== 0 || (i === 0 && w.init !== 1)) { i++; continue; }   // want idle(1) -> 0 falling edge
    const ts = w.pos[i], f = readFrame(w, ts, bit, o);
    if (!f) { i++; continue; }
    const err = !f.stopOk ? 'framing' : !f.parityOk ? 'parity' : null;
    const p = o.bits <= 8 ? printable(f.value) : null;
    out.annotations.push(ann(fs, ts, f.end, 'data', hex(f.value, o.bits > 8 ? 3 : 2) + (p ? " '" + p + "'" : ''), f.value, err));
    out.bytes.push(f.value);
    i = w.firstEdgeAtOrAfter(f.end - 0.6 * bit);
    while (i < w.ne && w.lvl[i] !== 0) i++;
    if (i < w.ne && w.pos[i] < f.end - 0.6 * bit) i++;
  }
  return out;
}
