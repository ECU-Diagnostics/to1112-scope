import { decodeCanFd, crcFd, fdLen } from './canfd.js';
import { decodeCan } from './can.js';
import { check, done, reseed, render, totalLen, gauss, rnd } from '../testutil.js';
reseed(77);
// ---- independent test-side encoder (own CRC by polynomial long division, own stuffing; no import of decoder code)
const num = (v, k) => { const o = []; for (let i = k - 1; i >= 0; i--) o.push(Math.floor(v / 2 ** i) % 2); return o; };
function crcDiv(bits, w, poly) {            // init register 1<<(w-1) == flip first bit; append w zeros; divide by full polynomial
  const m = bits.slice(); m[0] ^= 1; for (let i = 0; i < w; i++) m.push(0);
  const full = num(poly, w).slice(); full.unshift(1);          // w+1 coefficients
  for (let i = 0; i + w < m.length; i++) if (m[i]) for (let k = 0; k <= w; k++) m[i + k] ^= full[k];
  return m.slice(m.length - w);
}
const crc15Div = (bits) => { const m = bits.slice(); for (let i = 0; i < 15; i++) m.push(0); const g = [1, ...num(0x4599, 15)]; for (let i = 0; i + 15 < m.length; i++) if (m[i]) for (let k = 0; k <= 15; k++) m[i + k] ^= g[k]; return m.slice(-15); };
const GRAY = [[0, 0, 0], [0, 0, 1], [0, 1, 1], [0, 1, 0], [1, 1, 0], [1, 1, 1], [1, 0, 1], [1, 0, 0]];
const DLC_OF = { 12: 9, 16: 10, 20: 11, 24: 12, 32: 13, 48: 14, 64: 15 };
const dlcOf = (len) => len <= 8 ? len : DLC_OF[len];
// returns [{b, ph}] ; ph: N nominal, B BRS bit, D data phase, X CRC delimiter
function frameFd(f) {
  const data = f.data, L = data.length, brs = f.brs ? 1 : 0, esi = f.esi ? 1 : 0;
  const lg = [0];
  if (f.ext) lg.push(...num(Math.floor(f.id / 262144), 11), 1, 1, ...num(f.id % 262144, 18), 0, 1, 0);
  else lg.push(...num(f.id, 11), 0, 0, 1, 0);
  const brsAt = lg.length; lg.push(brs, esi, ...num(dlcOf(L), 4));
  for (const d of data) lg.push(...num(d, 8));
  const out = []; let last = -1, run = 0, stuffN = 0;
  lg.forEach((b, i) => {
    const ph = i < brsAt ? 'N' : i === brsAt ? 'B' : brs ? 'D' : 'N';
    out.push({ b, ph }); if (b === last) run++; else { last = b; run = 1; }
    if (run === 5 && i < lg.length - 1) { out.push({ b: b ^ 1, ph: i === brsAt ? (brs ? 'D' : 'N') : ph }); stuffN++; last = b ^ 1; run = 1; }
  });
  const crcW = L > 16 ? 21 : 17;
  let crc = crcDiv(out.map(x => x.b), crcW, crcW === 17 ? 0x1685B : 0x102899);
  if (f.badCrc) crc[crcW - 3] ^= 1;
  const sc = GRAY[f.badSc !== undefined ? f.badSc : stuffN % 8], par = (sc[0] ^ sc[1] ^ sc[2]);
  const tail = [...sc, par, ...crc], dph = brs ? 'D' : 'N';
  tail.forEach((b, i) => { if (i % 4 === 0) out.push({ b: out[out.length - 1].b ^ 1, ph: dph }); out.push({ b, ph: dph }); });
  out.push({ b: 1, ph: brs ? 'X' : 'N' }, { b: f.ack === false ? 1 : 0, ph: 'N' }, { b: 1, ph: 'N' });
  for (let i = 0; i < 7 + 3; i++) out.push({ b: 1, ph: 'N' });
  return { bits: out, stuffN };
}
function frameClassic(f) {
  const lg = [0, ...num(f.id, 11), 0, 0, 0, ...num(f.data.length, 4)]; for (const d of f.data) lg.push(...num(d, 8));
  lg.push(...crc15Div(lg));
  const out = []; let last = -1, run = 0;
  for (const b of lg) { out.push({ b, ph: 'N' }); if (b === last) run++; else { last = b; run = 1; } if (run === 5) { out.push({ b: b ^ 1, ph: 'N' }); last = b ^ 1; run = 1; } }
  for (let i = 0; i < 13; i++) out.push({ b: i === 1 ? 0 : 1, ph: 'N' });
  return { bits: out };
}
const TSN = 0.8, TSD = 0.7;     // transmitter sample points (differ from the decoder default on purpose)
function makeBus(frames, fs, rN, rD, o = {}) {
  const sN = fs / rN, sD = fs / rD, segsH = [], segsL = [];
  const add = (b, d) => { segsH.push([b ? 2.5 : 3.5, d]); segsL.push([b ? 2.5 : 1.5, d]); };
  for (let i = 0; i < 12; i++) add(1, sN);
  for (const f of frames) for (const { b, ph } of (f.fd === false ? frameClassic(f) : frameFd(f)).bits)
    add(b, ph === 'N' ? sN : ph === 'D' ? sD : ph === 'B' ? TSN * sN + (1 - TSD) * sD : TSD * sD + (1 - TSN) * sN);
  const n = totalLen(segsH) + 40;
  return { n, h: render(segsH, n, o.edge || 2, o.noise === undefined ? 0.03 : o.noise), l: render(segsL, n, o.edge || 2, o.noise === undefined ? 0.03 : o.noise) };
}
const rb = (k, runs) => { const a = []; for (let i = 0; i < k; i++) a.push(runs && i % 11 < 6 ? (i < k / 2 ? 0 : 0xFF) : Math.floor(rnd() * 256)); return a; };
const FA = { id: 0x123, brs: true, data: [0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88] };
const FB = { id: 0x1ABCDE, ext: true, brs: true, data: rb(12) };
const FC = { id: 0x7FF, brs: true, data: rb(64, true) };
const FD_ = { id: 0x055, brs: false, data: rb(20) };                   // FD without BRS, CRC-21, all at nominal rate
const FE = { id: 0x010, brs: true, esi: true, data: rb(16) };
const FG = { id: 0x321, fd: false, data: [1, 2, 3] };                  // classic frame on the same bus
const sameData = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

// ---- primitives
{
  let ok17 = true, ok21 = true;
  for (let t = 0; t < 50; t++) {
    const k = 30 + Math.floor(rnd() * 200), bits = Array.from({ length: k }, () => rnd() < 0.5 ? 1 : 0);
    const r17 = crcDiv(bits, 17, 0x1685B).reduce((a, b) => a * 2 + b, 0), r21 = crcDiv(bits, 21, 0x102899).reduce((a, b) => a * 2 + b, 0);
    if (crcFd(bits, k, 17) !== r17) ok17 = false; if (crcFd(bits, k, 21) !== r21) ok21 = false;
  }
  check('crc17 library == long-division reference', ok17); check('crc21 library == long-division reference', ok21);
  check('DLC -> length table', [9, 10, 11, 12, 13, 14, 15].map(fdLen).join() === '12,16,20,24,32,48,64' && fdLen(8) === 8);
  const e = frameFd(FC); check('generator inserts dynamic stuff bits (64B heavy)', e.stuffN > 5, e.stuffN);
}
const ALL = [FA, FB, FC, FD_, FE, FG];
function verify(label, r, frames, rN, rD) {
  check(label + ' count', r.frames.length === frames.length, r.frames.length + ' tried ' + JSON.stringify(r.tried));
  frames.forEach((f, i) => {
    const d = r.frames[i]; if (!d) return;
    const fd = f.fd !== false;
    check(label + ' #' + i + ' id/data/flags', d.id === f.id && d.ext === !!f.ext && d.fd === fd && d.brs === !!f.brs && d.esi === !!f.esi && sameData(d.data, f.data) && d.len === f.data.length,
      JSON.stringify([d.id.toString(16), d.fd, d.brs, d.esi, d.len, d.error]));
    check(label + ' #' + i + ' crc ok', d.crcOk && !d.error && d.acked, 'crc' + d.crcBits + ' ' + d.error);
    if (fd) check(label + ' #' + i + ' crc width/stuffcount', d.crcBits === (f.data.length > 16 ? 21 : 17) && d.stuffCountOk && d.stuffCount === frameFd(f).stuffN % 8, d.stuffCount + '/' + frameFd(f).stuffN);
    if (fd && f.brs) check(label + ' #' + i + ' data bitrate', d.dataBitrate === rD, d.dataBitrate);
  });
}
{ const fs = 20e6, bus = makeBus(ALL, fs, 500000, 2000000);
  const r = decodeCanFd(bus.h, null, bus.n, { fs, source: 'h', bitrate: 500000, dataBitrate: 2000000 }); verify('500k/2M fixed', r, ALL, 500000, 2000000);
  const ty = (t) => r.annotations.filter(a => a.type === t).length;
  check('annotation types', ty('frame') === 6 && ty('ctrl') === 5 && ty('stuffcnt') === 5 && ty('crc') === 6 && ty('data') === 8 + 12 + 64 + 20 + 16 + 3, ['frame', 'ctrl', 'stuffcnt', 'crc', 'data'].map(ty).join());
  const ra = decodeCanFd(bus.h, null, bus.n, { fs, source: 'h' });
  check('500k/2M full auto', ra.bitrate === 500000 && ra.dataBitrate === 2000000, ra.bitrate + '/' + ra.dataBitrate); verify('500k/2M auto', ra, ALL, 500000, 2000000);
  const rl = decodeCanFd(bus.l, null, bus.n, { fs, source: 'l', bitrate: 500000 }); check('CAN_L source', rl.frames.length === 6 && rl.frames.every(f => f.crcOk));
  const rd = decodeCanFd(bus.h, bus.l, bus.n, { fs, source: 'diff', bitrate: 500000 }); check('diff source', rd.frames.length === 6 && rd.frames.every(f => f.crcOk));
}
{ const fs = 40e6, fr = [FA, FC, FB, FD_];
  for (const [rN, rD] of [[1000000, 5000000], [500000, 5000000], [250000, 4000000], [500000, 1000000]]) {
    const bus = makeBus(fr, fs, rN, rD), r = decodeCanFd(bus.h, null, bus.n, { fs, source: 'h' });
    check(rN / 1e3 + 'k/' + rD / 1e6 + 'M auto ok', r.bitrate === rN && r.dataBitrate === rD && r.frames.length === 4 && r.frames.every(f => f.crcOk), r.bitrate + '/' + r.dataBitrate + ' ' + r.frames.length);
  }
}
{ const fs = 20e6, bus = makeBus([FA, FC], fs, 500000, 2000000, { noise: 0.12 }), r = decodeCanFd(bus.h, null, bus.n, { fs, source: 'h', bitrate: 500000, dataBitrate: 2000000 });
  check('noise 0.12 V', r.frames.length === 2 && r.frames.every(f => f.crcOk), r.frames.length); }
// ---- errors
{ const fs = 20e6, bad = Object.assign({}, FC, { badCrc: true }), good = FA;
  const bus = makeBus([bad, good], fs, 500000, 2000000), r = decodeCanFd(bus.h, null, bus.n, { fs, source: 'h' });
  check('bad CRC flagged, next frame ok', r.frames.length === 2 && !r.frames[0].crcOk && r.frames[0].error === 'CRC mismatch' && r.frames[1].crcOk, JSON.stringify(r.frames.map(f => f.error)));
  check('bad CRC annotation', r.annotations.some(a => a.type === 'crc' && a.error === 'CRC mismatch'));
  const badSc = Object.assign({}, FB, { badSc: (frameFd(FB).stuffN + 3) % 8 });
  const b2 = makeBus([badSc, good], fs, 500000, 2000000), r2 = decodeCanFd(b2.h, null, b2.n, { fs, source: 'h', bitrate: 500000 });
  check('wrong stuff count flagged', r2.frames.length === 2 && r2.frames[0].crcOk && !r2.frames[0].stuffCountOk && /stuff count/.test(r2.frames[0].error) && r2.frames[1].error === null, JSON.stringify(r2.frames.map(f => f.error)));
  check('stuff count annotation error', r2.annotations.some(a => a.type === 'stuffcnt' && a.error));
}
// classic-only bus must still work through the FD decoder
{ const fs = 5e6, bus = makeBus([FG, { id: 0x7FF, fd: false, data: [0xFF, 0, 0xFF] }], fs, 500000, 2000000), r = decodeCanFd(bus.h, null, bus.n, { fs, source: 'h' });
  check('classic frames via FD decoder', r.frames.length === 2 && r.frames.every(f => f.crcOk && !f.fd) && r.frames[0].id === 0x321, r.frames.length + ' ' + r.bitrate); }
{ const fs = 20e6, bus = makeBus([FB], fs, 500000, 2000000), r = decodeCan(bus.h, null, bus.n, { fs, source: 'h', bitrate: 500000 });   // classic decoder must flag (not misdecode) ext FD
  check('can.js flags ext FD frame', r.frames.length === 0 && r.annotations.some(a => a.type === 'error' && a.error === 'fd')); }
{ const n = 5000, x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = 2.5 + 0.01 * gauss(); check('idle bus -> nothing', decodeCanFd(x, null, n, { fs: 20e6 }).frames.length === 0); }
{ const n = 40000, x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = 2.5 + (((i / 7) | 0) * 2654435761 >>> 13 & 1); check('noise bitstream no crash', Array.isArray(decodeCanFd(x, null, n, { fs: 20e6 }).frames)); }
{ const fs = 20e6, bus = makeBus([FC], fs, 500000, 2000000), m = Math.floor(bus.n * 0.6), r = decodeCanFd(bus.h, null, m, { fs, source: 'h', bitrate: 500000 }); check('truncated capture no crash', Array.isArray(r.frames)); }
done();
