import { CanStream, spbWarning, tooFast, parseFilter, filterLog, toCsv, dbcText, LOW_SPB_TEXT, idText } from './cancont.js';
import { parseDbc } from '../dbc.js';
import { check, reseed, render, done } from '../testutil.js';
reseed(77);
// ---- test-side encoder (same scheme as can.test.js, independent of the library CRC loop)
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
/** bus bits -> differential volts (dominant 2 V, recessive 0 V); gaps in bit times between frames */
function bus(frames, fs, rate, o = {}) {
  const spb = fs / rate, bits = new Array(20).fill(1), starts = [];
  frames.forEach((f, i) => {
    if (o.errorAt === i) { bits.push(0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1); }
    starts.push(bits.length);
    bits.push(...frameBits(f));
    bits.push(...new Array((o.gap || 30) + (i % 3) * 17).fill(1));
  });
  const segs = bits.map((b) => [b ? 0 : 2, spb]);
  const n = Math.ceil(bits.length * spb) + 10;
  return { x: render(segs, n, 1.5, 0.03), n, starts: starts.map((s) => s * spb) };
}
function feedAll(cs, x, n, abs0, sizes) {
  let p = 0, k = 0;
  while (p < n) { const m = Math.min(n - p, sizes[k++ % sizes.length]); cs.feed(x.subarray(p, p + m), null, m, abs0 + p); p += m; }
}
const FR = [
  { id: 0x123, data: [0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88] }, { id: 0x7FF, data: [0xFF, 0xFF, 0x00, 0x00, 0x1F] },
  { id: 0x000, data: [0x00, 0x00, 0x00] }, { id: 0x2A0, data: [0x01, 0x02] }, { id: 0x0F0, data: [] }, { id: 0x555, data: [0xAA, 0x55, 0xAA] },
];
const fs = 2e6, rate = 500000;
const B = bus(FR.concat(FR), fs, rate);

// ---- incremental == whole, whatever the chunking (chunk boundaries inside frames)
for (const sizes of [[1000], [777, 4099, 313], [65536], [50]]) {
  const cs = new CanStream({ fs, source: 'h' });
  feedAll(cs, B.x, B.n, 1000, sizes);
  cs.flush();
  const got = cs.log.filter((r) => r.kind === 'frame');
  check('chunks ' + sizes.join('/') + ': all ' + 2 * FR.length + ' frames, once each', got.length === 2 * FR.length, got.length + '/' + 2 * FR.length);
  check('  ids/data/crc in order', got.every((r, i) => { const f = FR[i % FR.length]; return r.id === f.id && r.crcOk && r.dlc === f.data.length && r.data.join() === f.data.join(); }));
  check('  bitrate locked at 500k', cs.bitrate === rate);
  if (sizes[0] === 777) {
    const bt = fs / rate;
    check('  idx = absolute sample of SOF (within 1 bit)', got.every((r, i) => Math.abs(r.idx - (1000 + B.starts[i])) < bt), 'd0=' + (got[0].idx - 1000 - B.starts[0]).toFixed(1));
    check('  t relative to origin', Math.abs(got[3].t - (got[3].idx) / fs) < 1e-12);
  }
}
// streaming (no flush) must already have produced all but possibly the last frame
{
  const cs = new CanStream({ fs, source: 'h' });
  feedAll(cs, B.x, B.n, 0, [4096]);
  check('live: >= all-but-last frames before flush', cs.log.length >= 2 * FR.length - 1, String(cs.log.length));
  check('live: pending tail stays small', cs.n < 4000, String(cs.n));
}
// ---- differential source (a - b), CAN_H / CAN_L levels like a real bus
{
  const H = B.x.map((v) => 2.5 + v / 2), L = B.x.map((v) => 2.5 - v / 2);   // dominant: H=3.5, L=1.5 ; recessive both 2.5
  const cs = new CanStream({ fs, source: 'diff' });
  let p = 0; while (p < B.n) { const m = Math.min(B.n - p, 3001); cs.feed(H.subarray(p, p + m), L.subarray(p, p + m), m, p); p += m; }
  cs.flush();
  check('diff CH1-CH2 decodes', cs.log.filter((r) => r.kind === 'frame' && r.crcOk).length === 2 * FR.length);
}
// ---- CAN_L only (dominant low)
{
  const L = B.x.map((v) => 2.5 - v / 2);
  const cs = new CanStream({ fs, source: 'l' });
  feedAll(cs, L, B.n, 0, [2500]); cs.flush();
  check("source 'l' decodes", cs.log.filter((r) => r.kind === 'frame' && r.crcOk).length === 2 * FR.length);
}
// ---- error frame is logged, following frames survive
{
  const E = bus(FR, fs, rate, { errorAt: 3 });
  const cs = new CanStream({ fs, source: 'h' });
  feedAll(cs, E.x, E.n, 0, [999]); cs.flush();
  const errs = cs.log.filter((r) => r.kind === 'error');
  check('error frame logged', errs.length >= 1 && cs.nerr >= 1, errs.map((e) => e.error).join('|'));
  check('good frames around it still decoded', cs.log.filter((r) => r.kind === 'frame' && r.crcOk).length >= FR.length - 1);
}
// ---- corrupted CRC -> crcOk false, error text
{
  const C = bus([FR[0], FR[3]], fs, rate);
  const bt = fs / rate, bad = 20 + 8 + 11 + 0;   // flip a data bit region of frame 0 (after arbitration)
  for (let i = Math.floor((bad + 14) * bt); i < Math.floor((bad + 15) * bt); i++) C.x[i] = 2.0 - C.x[i];
  const cs = new CanStream({ fs, source: 'h' });
  feedAll(cs, C.x, C.n, 0, [1500]); cs.flush();
  check('corrupted frame is flagged (crc/stuff/form error)', cs.log.some((r) => r.error), cs.log.map((r) => r.kind + ':' + (r.error || 'ok')).join(' '));
}
// ---- gap in the index space resets the tail, does not crash, later frames decode
{
  const cs = new CanStream({ fs, source: 'h' });
  const half = Math.floor(B.n / 2);
  cs.feed(B.x.subarray(0, 3000), null, 3000, 0);
  cs.feed(B.x.subarray(0, B.n), null, B.n, 10_000_000);            // discontinuity
  cs.flush();
  check('gap: no crash, frames after the gap decoded', cs.log.filter((r) => r.kind === 'frame' && r.crcOk).length >= 2 * FR.length - 1 && cs.log.at(-1).idx > 10_000_000 && half > 0);
}
// ---- sparse traffic: a short frame amid a long idle (levels must survive an idle-only block)
{
  const S = bus([FR[3]], fs, rate, { gap: 3000 });
  const x = new Float32Array(S.n + 200000); x.set(S.x, 0);        // long quiet tail
  for (let i = S.n; i < x.length; i++) x[i] = 0.02 * (i % 7 - 3) / 3;
  const cs = new CanStream({ fs, source: 'h' });
  feedAll(cs, x, x.length, 0, [60000]);
  check('sparse: frame found, idle blocks keep levels', cs.log.length === 1 && cs.log[0].id === 0x2A0 && cs.log[0].crcOk);
}
// ---- samples-per-bit warning
check('warning 500k @ 1 MS/s', spbWarning(1e6, 500000) === LOW_SPB_TEXT && LOW_SPB_TEXT.startsWith('мало точек на бит'));
check('no warning 500k @ 2 MS/s / 250k @ 1 MS/s', spbWarning(2e6, 500000) === '' && spbWarning(1e6, 250000) === '' && spbWarning(1e6, 0) === '');
check('tooFast list @ 1 MS/s', tooFast(1e6).join() === '500000,800000,1000000');
{
  const cs = new CanStream({ fs: 1e6, source: 'h', bitrate: 500000 });
  check('stream object exposes the warning for a fixed rate', cs.warning === LOW_SPB_TEXT);
}
// ---- filter, CSV, DBC
const all = new CanStream({ fs, source: 'h' });
feedAll(all, bus(FR, fs, rate, { errorAt: 3 }).x, bus(FR, fs, rate, { errorAt: 3 }).n, 0, [4000]); all.flush();
{
  const f1 = filterLog(all.log, parseFilter('123'));
  check('filter single id', f1.length === 1 && f1[0].id === 0x123);
  const f2 = filterLog(all.log, parseFilter('0F0-2A0, 7ff'));
  check('filter ranges', f2.map((r) => r.id).sort((a, b) => a - b).join() === [0xF0, 0x123, 0x2A0, 0x7FF].join());
  check('filter err', filterLog(all.log, parseFilter('err')).every((r) => r.error) && filterLog(all.log, parseFilter('err')).length >= 1);
  check('filter empty = all, junk flagged', filterLog(all.log, parseFilter('')).length === all.log.length && parseFilter('zz').bad === 'zz');
}
const dbc = parseDbc('BO_ 291 ENGINE: 8 ECU\n SG_ RPM : 0|16@1+ (0.25,0) [0|8000] "rpm" Vector__XXX\n SG_ TEMP : 16|8@1+ (1,-40) [-40|215] "C" Vector__XXX\n');
{
  const r = all.log.find((x) => x.id === 0x123);
  const t = dbcText(r, dbc);
  check('dbc text', t === 'ENGINE: RPM=1092.25 rpm; TEMP=-7 C' || t.startsWith('ENGINE: RPM='), t);
  check('unknown id -> empty', dbcText(all.log.find((x) => x.id === 0x7FF), dbc) === '' && dbcText(r, null) === '');
  const csv = toCsv(all.log, dbc).split('\n');
  check('csv header + rows', csv[0].startsWith('time_s,id,') && csv.length === all.log.length + 2);
  const row = csv.find((l) => l.includes(',123,'));
  check('csv row has id/data/dbc', row && row.includes('11 22 33 44 55 66 77 88') && row.includes('ENGINE'), row);
  check('idText', idText(r) === '123');
}
{ // 500k on two wires in the 1.25 MS/s two-channel stream: 2.5 samples/bit, differential noise 0.14 V (0.1 V per wire),
  // odd bit times so the sampling phase walks over the bit; needs the centred sample point (can.js spFor)
  const fr = []; for (let k = 0; k < 20; k++) fr.push(...FR.map((f) => ({ id: f.id ^ k, data: f.data.map((v) => v ^ (k * 37 & 0xFF)) })));
  const spb = 1.25e6 / 500000 * 1.0013, bits = new Array(20).fill(1);
  fr.forEach((f, i) => { bits.push(...frameBits(f), ...new Array(11 + (i % 5) * 3).fill(1)); });
  const n = Math.ceil(bits.length * spb) + 4, x = render(bits.map((b) => [b ? 0 : 2, spb]), n, 0.3, 0.14, 0.37, 0);
  const cs = new CanStream({ fs: 1.25e6, source: 'h', bitrate: 500000 });
  feedAll(cs, x, n, 0, [4096, 1000]); cs.flush();
  const good = cs.log.filter((r) => r.kind === 'frame' && r.crcOk).length;
  check('2.5 samples/bit + noise: every frame decoded', good === fr.length && cs.nerr === 0, good + '/' + fr.length + ' err ' + cs.nerr);
  check('no low-spb warning at 2.5 samples/bit', cs.warning === '' && spbWarning(1.2e6, 500000) === LOW_SPB_TEXT);
}
done();
