import { decodeCan, crc15 } from './can.js';
import { check, near, done, reseed, render, totalLen, gauss } from '../testutil.js';
reseed(33);
const fs = 1.25e6;
// ---- independent encoder (test-side): CRC written bitwise with a shift-register, different from the library loop
function crcRef(bits) { let r = 0; for (const b of bits) { const top = (r >> 14) & 1; r = (r << 1) & 0x7FFF; if (top ^ b) r ^= 0x4599; } return r; }
const num = (v, k) => { const o = []; for (let i = k - 1; i >= 0; i--) o.push(Math.floor(v / 2 ** i) % 2); return o; };
function frameBits(f) {
  const b = [0];
  if (f.ext) { b.push(...num(f.id >>> 18, 11), 1, 1, ...num(f.id & 0x3FFFF, 18), f.rtr ? 1 : 0, 0, 0); }
  else b.push(...num(f.id, 11), f.rtr ? 1 : 0, 0, 0);
  const dl = f.dlc !== undefined ? f.dlc : f.data.length; b.push(...num(dl, 4));
  if (!f.rtr) for (const d of f.data) b.push(...num(d, 8));
  b.push(...num(crcRef(b), 15));
  const out = []; let last = -1, run = 0;
  for (const x of b) { out.push(x); if (x === last) run++; else { last = x; run = 1; } if (run === 5) { out.push(x ^ 1); last = x ^ 1; run = 1; } }
  out.push(1, f.ack === false ? 1 : 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1);   // CRC delim, ACK slot, ACK delim, EOF(7), IFS(3)
  return out;
}
// bits (0=dominant) -> analog segments. samples per bit spb (maybe fractional)
function bitsToSegs(bits, spb, dom, rec) { return bits.map(b => [b ? rec : dom, spb]); }
function makeBus(frames, bitrate, o = {}) {
  const spb = fs / bitrate, bits = new Array(Math.ceil(12)).fill(1);
  for (const f of frames) bits.push(...frameBits(f));
  if (o.errorAfter !== undefined) {   // truncate and add error flag (6 dominant) + delimiter
    bits.length = o.errorAfter; bits.push(0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1);
    for (const f of o.thenFrames || []) bits.push(...frameBits(f));
  }
  const segsH = bitsToSegs(bits, spb, 3.5, 2.5), segsL = bitsToSegs(bits, spb, 1.5, 2.5);
  const n = totalLen(segsH) + 20, ed = o.edge || 2, nz = o.noise === undefined ? 0.03 : o.noise;
  return { n, h: render(segsH, n, ed, nz), l: render(segsL, n, ed, nz), bits };
}
const F1 = { id: 0x123, data: [0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88] };
const F2 = { id: 0x7FF, data: [0xFF, 0xFF, 0x00, 0x00, 0x1F] };               // heavy stuffing candidates
const F3 = { id: 0x1ABCDEF0 & 0x1FFFFFFF, ext: true, data: [0xDE, 0xAD] };
const F4 = { id: 0x000, data: [0x00, 0x00, 0x00] };                           // all-dominant: stuffing galore
const F5 = { id: 0x321, rtr: true, dlc: 4, data: [] };
const F6 = { id: 0x055, data: [], ack: false };

check('crc15 library == reference', (() => { const bits = [0, 1, 1, 0, 0, 1, 0, 1, 1, 1, 0, 0, 0, 1, 1, 0, 1, 0, 1, 0]; return crc15(bits) === crcRef(bits); })());
{ // stuffing sanity of the generator itself: F4 must contain stuff bits
  const raw = frameBits(F4), plain = 1 + 11 + 3 + 24 + 15 + 13; check('generator inserts stuff bits', raw.length > plain, raw.length + ' > ' + plain);
}
for (const [rate, label] of [[500000, '500k (2.5 spb)'], [250000, '250k (5 spb)'], [125000, '125k (10 spb)']]) {
  const bus = makeBus([F1, F2, F3, F4, F5, F6], rate);
  const r = decodeCan(bus.h, null, bus.n, { fs, source: 'h' });
  check(label + ' auto bitrate', r.bitrate === rate, r.bitrate + ' ' + JSON.stringify(r.tried));
  if (rate === 500000) { check('500k 2.5 spb frames', r.frames.length === 6 && r.frames.every(f => f.crcOk), r.frames.length + ' tried ' + JSON.stringify(r.tried)); continue; }
  check(label + ' frame count', r.frames.length === 6, r.frames.length);
  check(label + ' ids', r.frames.map(f => f.id).join() === [F1.id, F2.id, F3.id, F4.id, F5.id, F6.id].join(), r.frames.map(f => f.id.toString(16)).join());
  check(label + ' data', JSON.stringify(r.frames[0].data) === JSON.stringify(F1.data) && JSON.stringify(r.frames[1].data) === JSON.stringify(F2.data) && JSON.stringify(r.frames[2].data) === '[222,173]' && r.frames[3].data.length === 3);
  check(label + ' crc ok/ext/rtr/ack', r.frames.every(f => f.crcOk) && r.frames[2].ext && r.frames[4].rtr && r.frames[4].dlc === 4 && r.frames[0].acked && !r.frames[5].acked);
}
{ // 1 Mbit/s needs >=3 spb: use higher-speed capture just for this
  const rate = 1000000, spb = 4, bits = [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, ...frameBits(F1), ...frameBits(F2)];
  const segs = bitsToSegs(bits, spb, 3.5, 2.5), n = totalLen(segs) + 10, x = render(segs, n, 1, 0.03);
  const r = decodeCan(x, null, n, { fs: 4e6, source: 'h' }); check('1M @4 MS/s auto', r.bitrate === rate && r.frames.length === 2 && r.frames.every(f => f.crcOk), r.bitrate + ' ' + r.frames.length);
}
// sources: CAN_L, differential, fractional bit time + clock error 1.5%
{
  const bus = makeBus([F1, F3, F2], 125000);
  const rl = decodeCan(bus.l, null, bus.n, { fs, source: 'l' }); check('CAN_L source', rl.frames.length === 3 && rl.frames.every(f => f.crcOk));
  const diff = decodeCan(bus.h, bus.l, bus.n, { fs, source: 'diff' }); check('differential CH1-CH2', diff.frames.length === 3 && diff.frames.every(f => f.crcOk) && diff.bitrate === 125000);
  const bus2 = makeBus([F1, F2, F3], 125000 * 1.015, { noise: 0.1 });
  const rd = decodeCan(bus2.h, null, bus2.n, { fs, source: 'h', bitrate: 125000 }); check('1.5% bit clock error + noise (resync)', rd.frames.length === 3 && rd.frames.every(f => f.crcOk), rd.frames.length + ' frames');
  const bus3 = makeBus([F1], 250000 / 1.3);   // 7.8 spb odd rate with fixed config sample point 0.7
  check('annotation types', diff.annotations.some(a => a.type === 'frame') && diff.annotations.filter(a => a.type === 'data').length === 8 + 5 + 2, diff.annotations.filter(a => a.type === 'data').length);
}
// CRC error detection: corrupt a data bit before stuffing recomputation (flip after encoding, then fix stuffing impossible) -> use mismatching CRC by editing frame data after CRC computed
{
  const bits = frameBits(F1); // flip a bit in the data field that is far from stuff boundaries and re-stuff is not needed if no run changes
  let idx = -1; for (let i = 40; i < 60; i++) { const t = bits.slice(); t[i] ^= 1; // choose flip that doesn't create/destroy a 5-run: check by destuff consistency
    let ok = true, last = -1, run = 0; for (let k = 0; k < 90; k++) { if (run === 5) { if (t[k] === last) ok = false; last = t[k]; run = 1; continue; } if (t[k] === last) run++; else { last = t[k]; run = 1; } }
    let ok0 = true; last = -1; run = 0; for (let k = 0; k < 90; k++) { if (run === 5) { if (bits[k] === last) ok0 = false; last = bits[k]; run = 1; continue; } if (bits[k] === last) run++; else { last = bits[k]; run = 1; } }
    if (ok && ok0 && !(t.slice(0, 90).join('') === bits.slice(0, 90).join(''))) { idx = i; break; } }
  const t = [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, ...bits]; t[idx + 12] ^= 1; t.push(1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1);
  const spb = 10, segs = bitsToSegs(t, spb, 3.5, 2.5), n = totalLen(segs), x = render(segs, n, 1, 0.02);
  const r = decodeCan(x, null, n, { fs: 1.25e6, source: 'h', bitrate: 125000 });
  check('CRC mismatch flagged', r.frames.length === 1 && !r.frames[0].crcOk && r.frames[0].error === 'CRC mismatch', JSON.stringify(r.frames.map(f => f.error)) + ' idx=' + idx);
}
// error frame mid-frame then recovery to next good frame
{
  const bus = makeBus([F1], 125000, { errorAfter: 12 + 40, thenFrames: [F2, F3] });
  const r = decodeCan(bus.h, null, bus.n, { fs, source: 'h', bitrate: 125000 });
  check('error flag detected', r.annotations.some(a => a.type === 'error'), r.annotations.filter(a => a.type === 'error').map(a => a.text).join());
  check('recovers after error frame', r.frames.length === 2 && r.frames[0].id === F2.id && r.frames[1].id === F3.id, r.frames.map(f => f.id.toString(16)).join());
}
// idle/garbage input must not hang or throw
{ const n = 5000, x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = 2.5 + 0.01 * gauss(); const r = decodeCan(x, null, n, { fs, source: 'h' }); check('idle bus -> nothing', r.frames.length === 0); }
{ const n = 20000, x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = 2.5 + (((i / 7) | 0) * 2654435761 >>> 13 & 1); const r = decodeCan(x, null, n, { fs, source: 'h' }); check('noise bitstream no crash', Array.isArray(r.frames)); }
// ---- quiet bus: the active level is < 1 % of the record (auto threshold must not use 1 % percentiles)
{
  const bits = [...new Array(12).fill(1), ...frameBits(F1), ...new Array(8000).fill(1)], spb = fs / 125000;
  const sh = bitsToSegs(bits, spb, 3.5, 2.5), sl = bitsToSegs(bits, spb, 1.5, 2.5), n = totalLen(sh) + 20;
  const h = render(sh, n, 2, 0.03), l = render(sl, n, 2, 0.03);
  const r = decodeCan(h, null, n, { fs, source: 'h' });
  check('quiet bus: 1 frame + 8000 idle bits (H)', r.frames.length === 1 && r.frames[0].crcOk && r.bitrate === 125000, r.frames.length + ' ' + r.bitrate);
  const rd = decodeCan(h, l, n, { fs, source: 'diff' }); check('quiet bus (diff)', rd.frames.length === 1 && rd.frames[0].crcOk, rd.frames.length);
  const rn = decodeCan(render([[2.5, n]], n, 1, 0.03), null, n, { fs, source: 'h' }); check('pure idle + noise: still nothing', rn.frames.length === 0 && rn.annotations.length === 0);
}
// ---- 33.3k / 83.3k / 100k / 800k
for (const rate of [33333, 83333, 100000, 800000]) {
  const f2 = rate === 800000 ? 8e6 : fs, bits = [...new Array(12).fill(1), ...frameBits(F1), ...frameBits(F3)], spb = f2 / rate;
  const segs = bitsToSegs(bits, spb, 3.5, 2.5), n = totalLen(segs) + 20, x = render(segs, n, 2, 0.03);
  const r = decodeCan(x, null, n, { fs: f2, source: 'h' });
  check(rate + ' auto-detected and decoded', r.bitrate === rate && r.frames.length === 2 && r.frames.every(f => f.crcOk), r.bitrate + ' ' + r.frames.length + ' ' + JSON.stringify(r.tried.slice(0, 3)));
}
// ---- first frame after < 6.5 recessive bits of idle
for (const idle of [0, 3, 6]) {
  const bits = [...new Array(idle).fill(1), ...frameBits(F1), ...frameBits(F2)], segs = bitsToSegs([...bits, 1, 1, 1, 1], fs / 125000, 3.5, 2.5);
  const n = totalLen(segs) + 20, x = render([[2.5, 0.0], ...segs], n, 2, 0.03);
  const r = decodeCan(x, null, n, { fs, source: 'h', bitrate: 125000 });
  check('first frame kept after ' + idle + ' idle bits', r.frames.length === 2 && r.frames[0].id === F1.id && r.frames.every(f => f.crcOk), r.frames.length);
}
{ // record starting inside a frame (tail of F1 incl. mid-frame dominant edges) must not leave a ghost frame or error
  const bits = [...frameBits(F1).slice(60), ...frameBits(F2), 1, 1, 1], segs = bitsToSegs(bits, fs / 125000, 3.5, 2.5), n = totalLen(segs) + 20;
  const r = decodeCan(render(segs, n, 2, 0.03), null, n, { fs, source: 'h', bitrate: 125000 });
  check('record starts mid-frame: only the whole frame', r.frames.length === 1 && r.frames[0].id === F2.id && r.frames[0].crcOk, r.frames.length + ' ' + r.frames.map(f => f.id.toString(16)));
}
done();
