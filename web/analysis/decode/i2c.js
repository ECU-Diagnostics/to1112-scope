// decode/i2c.js - I2C from two analog channels (SCL, SDA). 7-bit and 10-bit addresses, ACK/NACK, repeated START.
import { Wave, ann, hex } from './common.js';

/** opts: fs. thresholdScl/thresholdSda optional. Returns {annotations, transfers:[{addr,rw,data:[],acks:[]}]}. */
export function decodeI2c(scl, sda, n, opts) {
  const fs = opts.fs, S = new Wave(scl, n, { threshold: opts.thresholdScl }), D = new Wave(sda, n, { threshold: opts.thresholdSda });
  const out = { annotations: [], transfers: [] };
  let si = 0, di = 0, inFrame = false, nbit = 0, val = 0, byteIdx = 0, bitStart = 0, tr = null, isAck = false, pend10 = -1, last10 = null, wasSr = false;
  const A = out.annotations;
  const sclFallBefore = (t) => { const j = S.firstEdgeAtOrAfter(t) - 1; return j >= 0 ? S.pos[j] : t - 1; };
  const sclFallAfter = (t) => { const j = S.firstEdgeAtOrAfter(t + 1e-9); return j < S.ne ? S.pos[j] : t + 1; };
  while (si < S.ne || di < D.ne) {
    const ts = si < S.ne ? S.pos[si] : Infinity, td = di < D.ne ? D.pos[di] : Infinity;
    if (td <= ts) {                              // SDA edge
      const t = td, l = D.lvl[di++];
      if (S.at(t) === 1) {                        // while SCL high: START / STOP
        if (l === 0) {
          A.push(ann(fs, t, t + 0, inFrame ? 'repeated start' : 'start', inFrame ? 'Sr' : 'S'));
          wasSr = inFrame; if (!inFrame) last10 = null; inFrame = true; nbit = 0; val = 0; byteIdx = 0; isAck = false; pend10 = -1;
          tr = { addr: -1, rw: 0, data: [], acks: [] }; out.transfers.push(tr);
        } else if (inFrame) { A.push(ann(fs, t, t, 'stop', 'P')); inFrame = false; }
      }
    } else {                                     // SCL edge
      const t = ts, l = S.lvl[si++];
      if (l === 1 && inFrame) {                  // rising: sample SDA
        const b = D.at(t - 1e-6);
        if (!isAck) {
          if (nbit === 0) bitStart = sclFallBefore(t);
          val = (val << 1) | b; nbit++;
          if (nbit === 8) { isAck = true; }
        } else {
          const ack = b === 0, end = sclFallAfter(t);
          const first = byteIdx === 0;
          let type = 'data', text = hex(val), err = null, addrLo = false;
          if (first) {
            const rw = val & 1;
            if ((val >> 3) === 0x1E) {
              const hi = ((val >> 1) & 3) << 8; tr.rw = rw; type = 'address';
              // Sr + 11110xx R repeats the 10-bit address of the preceding write: no low-address byte follows
              if (rw && wasSr && last10 && last10.hi === hi) { tr.addr = last10.addr; text = '10-bit ' + hex(tr.addr, 3) + ' R'; }
              else { pend10 = hi; text = '10-bit addr hi ' + (rw ? 'R' : 'W'); }
            }
            else { tr.addr = val >> 1; tr.rw = rw; type = 'address'; text = hex(val >> 1) + (rw ? ' R' : ' W'); }
          } else if (pend10 >= 0) { tr.addr = pend10 | val; last10 = { hi: pend10, addr: tr.addr }; pend10 = -1; addrLo = true; type = 'address'; text = '10-bit ' + hex(tr.addr, 3) + (tr.rw ? ' R' : ' W'); }
          else tr.data.push(val);
          if (!ack && (byteIdx === 0 || addrLo)) err = 'no ACK from device';
          tr.acks.push(ack);
          A.push(ann(fs, bitStart, end, type, text, val, err));
          A.push(ann(fs, t, end, 'ack', ack ? 'ACK' : 'NACK', ack ? 1 : 0));
          byteIdx++; nbit = 0; val = 0; isAck = false;
        }
      }
    }
  }
  return out;
}
