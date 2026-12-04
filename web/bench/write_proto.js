// Prototype of a faster Store._write (NOT applied: stream.js is owned by another task).
// node web/bench/write_proto.js  -> checks the pyramid equals the original and prints the speedup.
'use strict';
const path = require('path');
const St = require(path.join(__dirname, '..', 'stream.js'));
const B1 = 64, B2 = 4096;
function fastWrite(k, a, src, n, fillv) {
  const cap = this.cap, lcap = this.lcap, d = this.d[k], mn1 = this.mn1[k], mx1 = this.mx1[k];
  const mn2 = this.mn2[k], mx2 = this.mx2[k], sm1 = this.sm1[k], sm2 = this.sm2[k];
  let pos = a % cap, b2 = Math.floor(a / B2) % lcap, j = 0, first = this.fresh;
  while (j < n) {
    const run = Math.min(n - j, B1 - (pos & 63));            // samples left in this 64-block (never crosses cap: cap % 64 == 0)
    const b1 = pos >> 6;
    let mn, mx, sm, v;
    if (src) {
      v = src[j]; mn = mx = sm = v; d[pos] = v;
      for (let i = 1; i < run; i++) { v = src[j + i]; d[pos + i] = v; if (v < mn) mn = v; else if (v > mx) mx = v; sm += v; }
    } else { v = fillv; mn = mx = v; sm = v * run; d.fill(v, pos, pos + run); }
    if ((pos & 63) === 0 || first) { mn1[b1] = mn; mx1[b1] = mx; sm1[b1] = sm; }
    else { if (mn < mn1[b1]) mn1[b1] = mn; if (mx > mx1[b1]) mx1[b1] = mx; sm1[b1] += sm; }
    if ((pos & 4095) === 0 || first) { mn2[b2] = mn; mx2[b2] = mx; sm2[b2] = sm; }
    else { if (mn < mn2[b2]) mn2[b2] = mn; if (mx > mx2[b2]) mx2[b2] = mx; sm2[b2] += sm; }
    first = false;
    pos += run; j += run;
    if (pos === cap) pos = 0;
    if ((pos & 4095) === 0 && ++b2 === lcap) b2 = 0;
  }
  if (n) this.last[k] = src ? src[n - 1] : fillv;
}
const mk = () => new St.Store(1 << 24, 2, 1 << 12);
const chunks = []; let idx = 0, s = 1;
for (let c = 0; c < 400; c++) {
  const n = 1000 + (c * 977) % 20000, d = [new Uint8Array(n), new Uint8Array(n)];
  for (const u of d) for (let i = 0; i < n; i++) { s = (s * 1103515245 + 12345) >>> 0; u[i] = s >> 24; }
  chunks.push({ seg: 1, index: idx, n, nch: 2, flags: 0, sr: 1e6, srSrc: 0, d }); idx += n + (c % 50 === 7 ? 500 : 0);
}
const A = mk(), Bs = mk(); Bs._write = fastWrite;
let tA = 0, tB = 0;
for (const c of chunks) { let t = process.hrtime.bigint(); A.push(c); tA += Number(process.hrtime.bigint() - t); t = process.hrtime.bigint(); Bs.push(c); tB += Number(process.hrtime.bigint() - t); }
for (const f of ['d', 'mn1', 'mx1', 'sm1', 'mn2', 'mx2', 'sm2']) for (let k = 0; k < 2; k++) if (Buffer.compare(Buffer.from(A[f][k].buffer), Buffer.from(Bs[f][k].buffer))) { console.log('MISMATCH', f, k); process.exit(1); }
console.log('pyramid identical; original', (tA / 1e6).toFixed(0), 'ms, proto', (tB / 1e6).toFixed(0), 'ms');
