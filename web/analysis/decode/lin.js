// decode/lin.js - LIN bus (single wire, dominant = low). Break/sync/PID/data/checksum, auto baud from sync field.
import { Wave, ann, hex } from './common.js';
import { readFrame } from './uart.js';

export function linPidParity(id) {
  const b = (k) => (id >> k) & 1;
  const p0 = b(0) ^ b(1) ^ b(2) ^ b(4), p1 = (b(1) ^ b(3) ^ b(4) ^ b(5)) ^ 1;
  return (id & 0x3F) | (p0 << 6) | (p1 << 7);
}
export function linChecksum(data, pid, enhanced) {
  let s = enhanced ? pid : 0; for (const d of data) { s += d; if (s > 255) s -= 255; }
  return (~s) & 0xFF;
}

/** opts: fs, baud (optional; else from sync field), invert=false. Returns {annotations, frames:[{id,pid,data,checksum,csOk,enhanced,baud}]}. */
export function decodeLin(x, n, opts) {
  const fs = opts.fs, w = new Wave(x, n, { invert: opts.invert }), A = [], frames = [], out = { annotations: A, frames };
  const uo = { bits: 8, parity: 'none', stop: 1, msbFirst: false };
  for (let i = 0; i + 8 < w.ne; i++) {
    if (w.lvl[i] !== 0) continue;
    const tb0 = w.pos[i], tb1 = w.pos[i + 1], brk = tb1 - tb0;   // candidate break (low), then delimiter (high)
    // sync field starts at the next falling edge (i+2); its falling edges are at 0,2,4,6,8 bit times
    if (w.lvl[i + 2] !== 0) continue;
    // sync 0x55 on the wire: falling edges at 0,2,4,6,8 bit times -> edge i+8 is 6T after edge i+2
    let bit;
    if (opts.baud) bit = fs / opts.baud;
    else { if (i + 8 >= w.ne) continue; bit = (w.pos[i + 8] - w.pos[i + 2]) / 6; }
    if (!(brk >= 9.5 * bit)) continue;
    const sync = readFrame(w, w.pos[i + 2], bit, uo);
    if (!sync || sync.value !== 0x55) continue;
    if (!opts.baud && Math.abs(sync.end - w.pos[i + 2] - 10 * bit) > bit) continue;
    A.push(ann(fs, tb0, tb1, 'break', 'BREAK', null, null));
    A.push(ann(fs, w.pos[i + 2], sync.end, 'sync', 'SYNC 0x55', 0x55));
    let t = sync.end, cnt = 0; const bytes = [];
    let tStart = t;
    for (;;) {
      let j = w.firstEdgeAtOrAfter(t - 0.6 * bit); while (j < w.ne && w.lvl[j] !== 0) j++;
      if (j >= w.ne) break;
      const ts = w.pos[j]; if (ts - t > 12 * bit) break;           // inter-byte space limit
      const lowEnd = j + 1 < w.ne ? w.pos[j + 1] : n; if (lowEnd - ts >= 9.5 * bit) break;   // next break
      const f = readFrame(w, ts, bit, uo); if (!f) break;
      bytes.push({ v: f.value, s0: ts, s1: f.end, err: f.stopOk ? null : 'framing' }); t = f.end; cnt++;
      if (cnt >= 10) break;
    }
    if (!bytes.length) { i += 1; continue; }
    const pidB = bytes[0], id = pidB.v & 0x3F, pidOk = linPidParity(id) === pidB.v;
    A.push(ann(fs, pidB.s0, pidB.s1, 'id', 'ID ' + hex(id) + ' (PID ' + hex(pidB.v) + ')', id, pidOk ? pidB.err : 'PID parity'));
    const fr = { id, pid: pidB.v, pidOk, data: [], checksum: null, csOk: null, enhanced: null, baud: fs / bit };
    if (bytes.length >= 2) {
      const cs = bytes[bytes.length - 1], dat = bytes.slice(1, -1);
      for (const d of dat) { fr.data.push(d.v); A.push(ann(fs, d.s0, d.s1, 'data', hex(d.v), d.v, d.err)); }
      fr.checksum = cs.v;
      const cl = linChecksum(fr.data, 0, false), en = linChecksum(fr.data, pidB.v, true);
      const diag = id >= 60;                     // 0x3C/0x3D diagnostic frames: classic checksum only (LIN 2.x 2.3.1.5)
      fr.csOk = cs.v === cl || (!diag && cs.v === en); fr.enhanced = cs.v === en && !diag;
      A.push(ann(fs, cs.s0, cs.s1, 'checksum', 'CS ' + hex(cs.v) + (fr.enhanced ? ' (enhanced)' : cs.v === cl ? ' (classic)' : ''), cs.v, fr.csOk ? null : 'checksum'));
    }
    frames.push(fr);
    i = w.firstEdgeAtOrAfter(t) - 1; if (i < 0) i = 0;
  }
  return out;
}
