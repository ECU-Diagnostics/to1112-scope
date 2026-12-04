// RecCan: a TO1R file is built byte by byte from the format in rust/scoped/src/rec.rs, with a CAN bus in 8-bit codes
import { createRequire } from 'node:module';
import { RecCan, idSummary } from './reccan.js';
import { toCsv } from './cancont.js';
import { check, reseed, gauss, near, timeit, done } from '../testutil.js';
const To1r = createRequire(import.meta.url)('../../to1r.js');
reseed(91);

function crcRef(bits) { let r = 0; for (const b of bits) { const top = (r >> 14) & 1; r = (r << 1) & 0x7FFF; if (top ^ b) r ^= 0x4599; } return r; }
const num = (v, k) => { const o = []; for (let i = k - 1; i >= 0; i--) o.push(Math.floor(v / 2 ** i) % 2); return o; };
function frameBits(f) {
  const b = [0];
  b.push(...num(f.id, 11), 0, 0, 0, ...num(f.data.length, 4));
  for (const d of f.data) b.push(...num(d, 8));
  b.push(...num(crcRef(b), 15));
  const out = []; let last = -1, run = 0;
  for (const x of b) { out.push(x); if (x === last) run++; else { last = x; run = 1; } if (run === 5) { out.push(x ^ 1); last = x ^ 1; run = 1; } }
  out.push(1, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1);
  return out;
}
/** frames every gapBits idle bits -> bus bits (1 = recessive) */
function busBits(frames, gapBits) {
  const bits = new Array(30).fill(1);
  for (const f of frames) { bits.push(...frameBits(f)); for (let i = 0; i < gapBits; i++) bits.push(1); }
  return bits;
}
/** CAN_H / CAN_L in volts at fs, 8-bit codes for zero 128 and 1 V/div at 25 codes/div; rise over 30% of a bit */
function codes(bits, fs, rate, noise) {
  const spb = fs / rate, n = Math.floor(bits.length * spb), h = new Uint8Array(n), l = new Uint8Array(n);
  let v = 0;
  for (let i = 0; i < n; i++) {
    const b = bits[Math.floor(i / spb)], want = b ? 0 : 1;
    v += (want - v) * 0.8;
    const code = (x) => Math.max(0, Math.min(255, Math.round(128 + 25 * (x + noise * gauss()))));
    h[i] = code(2.5 + v); l[i] = code(2.5 - v);
  }
  return { h, l, n };
}
const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
const rec = (tag, p) => Buffer.concat([Buffer.from([tag]), u32(p.length), p]);
function chunk(o) {
  const h = Buffer.alloc(40);
  h.write('TO1S', 0, 'latin1'); h.writeBigUInt64LE(BigInt(o.index), 4); h.writeUInt32LE(1, 12); h.writeUInt32LE(o.n, 16);
  h[20] = o.flags || 0; h[21] = o.c2 ? 2 : 1; h[22] = 1; h.writeDoubleLE(o.sr, 24); h.writeDoubleLE(0, 32);
  return rec(0x43, Buffer.concat([h, Buffer.from(o.c1.buffer, o.c1.byteOffset, o.n), ...(o.c2 ? [Buffer.from(o.c2.buffer, o.c2.byteOffset, o.n)] : [])]));
}
function file(sig, sr, o = {}) {
  const js = Buffer.from(JSON.stringify({ format: 'TO1R', version: 1, id: 'rec-1', duration_s: sig.n / sr, nch: o.one ? 1 : 2 }));
  const head = Buffer.alloc(12); head.write('TO1R', 0, 'latin1'); head.writeUInt16LE(1, 4); head.writeUInt32LE(js.length, 8);
  const ch = { zero: 128, cpd: 25, vdiv: 1, on: true };
  const parts = [head, js, rec(0x4D, Buffer.from(JSON.stringify({ type: 'stream', ch: [ch, ch] })))];
  const step = o.step || 23000;
  let idx = 0, skip = 0;
  for (let p = 0; p < sig.n; p += step) {
    const n = Math.min(step, sig.n - p);
    if (o.holeAt && p >= o.holeAt && !skip) { skip = o.hole; }
    parts.push(chunk({ index: idx + skip, n, sr, c1: sig.h.subarray(p, p + n), c2: o.one ? null : sig.l.subarray(p, p + n) }));
    idx += n;
  }
  return Buffer.concat(parts);
}
function decode(buf, o) {
  const rc = new RecCan(To1r, o), r = new To1r.Reader({ onHeader() {}, onMeta: (m) => rc.onMeta(m), onChunk: (c) => rc.onChunk(c) });
  for (let p = 0; p < buf.length; p += 1 << 16) r.push(new Uint8Array(buf.subarray(p, p + (1 << 16))));
  r.end();
  return rc.finish();
}
const mk = (k) => ({ id: [0x123, 0x2A0, 0x7E8][k % 3], data: Array.from({ length: 1 + k % 8 }, (_, i) => (k * 37 + i * 11) & 255) });
const FR = Array.from({ length: 300 }, (_, k) => mk(k));
const good = (r) => r.log.filter((x) => x.kind === 'frame' && x.crcOk);
const same = (r, frames) => { const g = good(r); return g.length === frames.length && g.every((x, i) => x.id === frames[i].id && x.data.join() === frames[i].data.join()); };

const bits = busBits(FR, 40);
const one = codes(bits, 2.5e6 * 1.0007, 500000, 0.04);
{
  const r = decode(file(one, 2.5e6 * 1.0007, { one: true }), { ch: 0, source: 'h', bitrate: 0 });
  check('500k on CAN_H at 2.5 MS/s, auto rate: every frame in order', same(r, FR) && r.bitrate === 500000 && r.nerr === 0, `${good(r).length} ${r.bitrate} ${r.nerr}`);
  check('5 samples per bit are reported', near(r.spb, 5, 0.01));
  const t = good(r).map((x) => x.t), want = 30 / 500000;
  check('first frame time', near(t[0], want, 4e-6), String(t[0]));
  const ids = idSummary(r.log), cycle = [];     // true period of each ID: three frames + their idle gaps on the bus
  for (let i = 0; i + 3 <= FR.length; i++) cycle.push((frameBits(FR[i]).length + frameBits(FR[i + 1]).length + frameBits(FR[i + 2]).length + 120) / 500000);
  const period = cycle.sort((p, q) => p - q)[cycle.length >> 1];
  check('id summary counts and period', ids.length === 3 && ids[0].n === 100 && ids.every((e) => e.bad === 0 && near(e.period, period, period * 0.1)), `${ids[0].period} ~ ${period}`);
  const csv = toCsv(r.log);
  check('csv has a line per frame', csv.split('\n').length === FR.length + 2 && csv.startsWith('time_s,id,'));
}
{
  const two = codes(bits, 1250019, 500000, 0.04);
  const r = decode(file(two, 1250019), { source: 'diff', bitrate: 500000 });
  check('500k CH1-CH2 at 1.25 MS/s (2.5 samples per bit)', same(r, FR) && r.nerr === 0 && r.warning === '', `${good(r).length} ${r.nerr} ${r.warning}`);
  const l = decode(file(two, 1250019), { ch: 1, source: 'l', bitrate: 500000 });
  check('500k CAN_L on CH2 alone', same(l, FR), String(good(l).length));
}
{
  const two = codes(busBits(FR, 40), 1e6, 500000, 0.04);
  const r = decode(file(two, 1e6), { source: 'diff', bitrate: 500000 });
  check('too few samples per bit is said out loud', /мало точек/.test(r.warning), r.warning);
}
{
  const hole = 500000, r = decode(file(one, 2.5e6, { one: true, holeAt: 92000, hole }), { ch: 0, source: 'h', bitrate: 500000 });
  const g = good(r), jump = g.findIndex((x, i) => i && x.t - g[i - 1].t > 0.1);
  check('a hole costs at most the frame it cut, the time jumps over it', g.length >= FR.length - 2 && g.length <= FR.length && jump > 0, `${g.length} jump@${jump}`);
}
{
  const r = decode(file(one, 2.5e6, { one: true }), { source: 'diff' });
  check('CH1-CH2 on a one-channel file is refused', r.error === 'в записи нет второго канала' && r.total === 0, r.error);
}
{
  const idle = { h: new Uint8Array(400000).fill(190), l: new Uint8Array(400000).fill(190), n: 400000 };
  const r = decode(file(idle, 2.5e6, { one: true }), { ch: 0, source: 'h' });
  check('a flat line gives an empty log and no error', r.total === 0 && r.error === '' && r.nerr === 0, JSON.stringify([r.total, r.error]));
}
{
  // a long dense file: ten seconds, the speed of the whole path counts for a 60 s recording
  const B = busBits(Array.from({ length: 1800 }, (_, k) => mk(k)), 20), rep = Array.from({ length: 18 }, () => B).flat();
  const sig = codes(rep, 2.5e6, 500000, 0.04), buf = file(sig, 2.5e6, { one: true });
  let r;
  const ms = timeit(() => { r = decode(buf, { ch: 0, source: 'h', bitrate: 0 }); });
  check('dense bus: 10 s decode in well under real time', ms < 5000 && good(r).length >= 32000, `${(sig.n / 2.5e6).toFixed(1)} s of signal, ${ms.toFixed(0)} ms, ${good(r).length} frames, ${r.nerr} errors`);
}
done();
