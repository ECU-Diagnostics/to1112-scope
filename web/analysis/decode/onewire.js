// decode/onewire.js - Dallas 1-Wire (standard speed) from one analog line. Idle high, active low.
import { Wave, ann, hex } from './common.js';

export function crc8Dallas(bytes, n = bytes.length) { let c = 0; for (let i = 0; i < n; i++) { let b = bytes[i]; for (let k = 0; k < 8; k++) { const m = (c ^ b) & 1; c >>= 1; if (m) c ^= 0x8C; b >>= 1; } } return c; }
const ROMCMD = { 0x33: 'READ ROM', 0xF0: 'SEARCH ROM', 0x55: 'MATCH ROM', 0xCC: 'SKIP ROM', 0xEC: 'ALARM SEARCH', 0xA5: 'RESUME', 0x3C: 'OVERDRIVE SKIP', 0x69: 'OVERDRIVE MATCH' };
const FUNCMD = { 0x44: 'CONVERT T', 0xBE: 'READ SCRATCHPAD', 0x4E: 'WRITE SCRATCHPAD', 0x48: 'COPY SCRATCHPAD', 0xB8: 'RECALL E2', 0xB4: 'READ POWER SUPPLY' };

/** opts: fs, resetMinUs=400, bitThreshUs=25 (low shorter than this = 1). Needs fs >= ~500 kS/s. */
export function decodeOneWire(x, n, opts) {
  const fs = opts.fs, us = fs / 1e6, resetMin = (opts.resetMinUs || 400) * us, thr = (opts.bitThreshUs || 25) * us;
  const w = new Wave(x, n, {}), A = [], out = { annotations: A, bytes: [], roms: [] };
  let nbit = 0, val = 0, t0 = 0, phase = 'idle', romBytes = [], romWant = 0, bitsTs0 = 0;
  const finishByte = (t1) => {
    const v = val; out.bytes.push(v);
    let type = 'data', text = hex(v), err = null;
    if (phase === 'romcmd') { type = 'rom-command'; text = ROMCMD[v] || 'ROM cmd ' + hex(v); romBytes = []; romWant = (v === 0x33 || v === 0x55 || v === 0x69) ? 8 : 0; phase = romWant ? 'rom' : 'func'; }
    else if (phase === 'rom') {
      romBytes.push(v); type = 'rom-id';
      if (romBytes.length === romWant) { const ok = crc8Dallas(romBytes, 7) === romBytes[7]; if (!ok) err = 'ROM CRC mismatch'; out.roms.push({ bytes: romBytes.slice(), crcOk: ok }); phase = 'func'; text = 'ROM CRC ' + hex(v) + (ok ? ' ok' : ' BAD'); }
      else text = 'ROM[' + (romBytes.length - 1) + '] ' + hex(v);
    } else if (phase === 'func' && FUNCMD[v] !== undefined) { type = 'function'; text = FUNCMD[v]; if (v === 0xBE || v === 0x4E) phase = 'data'; }
    A.push(ann(fs, t0, t1, type, text, v, err)); nbit = 0; val = 0;
  };
  for (let i = 0; i < w.ne; i++) {
    if (w.lvl[i] !== 0) continue;                    // falling edge starts every pulse
    const tf = w.pos[i], tr = i + 1 < w.ne ? w.pos[i + 1] : n, width = tr - tf;
    if (width >= resetMin) {
      A.push(ann(fs, tf, tr, 'reset', 'RESET'));
      // presence: next low pulse within 300 us after release
      let present = false;
      if (i + 2 < w.ne && w.pos[i + 2] - tr < 300 * us) { const pw = (i + 3 < w.ne ? w.pos[i + 3] : n) - w.pos[i + 2]; if (pw > 15 * us && pw < 300 * us) { present = true; A.push(ann(fs, w.pos[i + 2], w.pos[i + 2] + pw, 'presence', 'PRESENCE')); i += 2; } }
      if (!present) A[A.length - 1].error = 'no presence pulse';
      phase = 'romcmd'; nbit = 0; val = 0; continue;
    }
    if (phase === 'idle') continue;
    const b = width < thr ? 1 : 0;
    if (nbit === 0) t0 = tf;
    val |= b << nbit; nbit++;
    if (nbit === 8) finishByte(Math.max(tr, tf + 60 * us));
  }
  return out;
}
