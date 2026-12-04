import { decodeCan } from './can.js';
import { analyzeCanPhys, CanPhysAgg, physVerdict } from './canphys.js';
import { check, near, done, reseed, render, totalLen } from '../testutil.js';
reseed(77);
const fs = 8e6, rate = 500000;
// test-side encoder (same scheme as can.test.js, own copy)
function crcRef(bits) { let r = 0; for (const b of bits) { const top = (r >> 14) & 1; r = (r << 1) & 0x7FFF; if (top ^ b) r ^= 0x4599; } return r; }
const num = (v, k) => { const o = []; for (let i = k - 1; i >= 0; i--) o.push(Math.floor(v / 2 ** i) % 2); return o; };
function frameBits(f) {
  const b = [0, ...num(f.id, 11), 0, 0, 0, ...num(f.data.length, 4)];
  for (const x of f.data) b.push(...num(x, 8));
  b.push(...num(crcRef(b), 15));
  const out = []; let last = -1, run = 0;
  for (const x of b) { out.push(x); if (x === last) run++; else { last = x; run = 1; } if (run === 5) { out.push(x ^ 1); last = x ^ 1; run = 1; } }
  return out;   // up to the CRC; delimiter/ACK/EOF are added by the bus builder (ACK comes from another node)
}
/** frames: [{id, data, hd, ld (dominant levels of the transmitter), clk (bit time factor)}]; o: rec levels, lshift (samples L later) */
function bus(frames, o = {}) {
  const rh = o.rh ?? 2.5, rl = o.rl ?? 2.5, spb = fs / rate, H = [[rh, 12 * spb]], Lw = [[rl, 12 * spb]];
  for (const f of frames) {
    const s = spb * (f.clk || 1), hd = f.hd ?? 3.5, ld = f.ld ?? 1.5;
    for (const b of frameBits(f)) { H.push([b ? rh : hd, s]); Lw.push([b ? rl : ld, s]); }
    for (const b of [1, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]) {           // CRC delim, ACK (receiver, 3.5/1.5), ACK delim, EOF, IFS
      H.push([b ? rh : 3.5, spb]); Lw.push([b ? rl : 1.5, spb]);
    }
  }
  H.push([rh, 40 + (o.tail || 0)]); Lw.push([rl, 40 + (o.tail || 0) - (o.lshift || 0)]);
  if (o.lshift) Lw.unshift([rl, o.lshift]);
  const n = totalLen(H), nz = o.noise ?? 0.02;
  return { n, h: render(H, n, o.edge || 1, nz), l: render(Lw, n, o.edge || 1, nz) };
}
function run(frames, o) {
  const b = bus(frames, o), dec = decodeCan(b.h, b.l, b.n, { fs, source: 'diff', bitrate: rate });
  return { dec, r: analyzeCanPhys(b.h, b.l, b.n, fs, { bitrate: rate, annotations: dec.annotations }) };
}
const F = (id, extra) => Object.assign({ id, data: [id & 0xFF, 0x55, 0xA0, 0x0F] }, extra);
const lv = (v, k) => v.filter((x) => x.lvl === k).map((x) => x.text).join(' | ');

{ // healthy bus: 60 ohm, symmetric
  const { dec, r } = run([F(0x100), F(0x200), F(0x300)]);
  check('healthy: 3 frames decoded', dec.frames.length === 3 && dec.frames.every((f) => f.crcOk), dec.frames.length);
  check('healthy: levels', near(r.rec.h, 2.5, 0.05) && near(r.rec.l, 2.5, 0.05) && near(r.dom.d, 2.0, 0.05) && near(r.rec.d, 0, 0.05), JSON.stringify([r.rec, r.dom]));
  check('healthy: per-frame tx/ack/clock', r.frames.length === 3 && r.frames.every((f) => near(f.dDom, 2.0, 0.05) && near(f.dAck, 2.0, 0.1) && Math.abs(f.clk) < 0.002), JSON.stringify(r.frames));
  check('healthy: no ringing, no skew', r.over < 0.1 && r.under < 0.1 && Math.abs(r.skewRise) < 30e-9 && r.glitches === 0, [r.over, r.under, r.skewRise, r.glitches].join());
  const ag = new CanPhysAgg(); ag.add(r);
  const v = physVerdict(ag.summary(), ag.table());
  check('healthy: no warnings', !v.some((x) => x.lvl !== 'ok'), lv(v, 'warn') + lv(v, 'bad'));
}
{ // one weak node + one node with a drifting clock, aggregated over several captures
  const ag = new CanPhysAgg();
  for (let k = 0; k < 4; k++) ag.add(run([F(0x100), F(0x2A0, { hd: 3.15, ld: 1.85 }), F(0x300, { clk: 1.008 })]).r);
  const t = ag.table(), weak = t.find((x) => x.id === 0x2A0), slow = t.find((x) => x.id === 0x300);
  check('agg: per-ID rows', t.length === 3 && t.every((x) => x.n === 4), JSON.stringify(t));
  check('agg: weak node amplitude', near(weak.d, 1.3, 0.06) && near(weak.ack, 2.0, 0.1), JSON.stringify(weak));
  check('agg: clock drift -0.8%', near(slow.clk, 1 / 1.008 - 1, 0.0015), slow.clk);
  const v = physVerdict(ag.summary(), t);
  check('verdict names the weak ID', v.some((x) => x.lvl === 'warn' && /0x2A0.*слабый/.test(x.text)), lv(v, 'warn'));
  check('verdict names the drifting clock', v.some((x) => x.lvl === 'warn' && /0x300.*кварц/.test(x.text)), lv(v, 'warn'));
}
{ // no terminators: big dominant swing; recessive leak; asymmetric common mode
  const { r } = run([F(0x111, { hd: 4.2, ld: 0.9 })]);
  const v = physVerdict(r, []);
  check('no terminators -> bad', v.some((x) => x.lvl === 'bad' && /нет обоих терминаторов/.test(x.text)), lv(v, 'bad'));
  const a = run([F(0x111, { hd: 3.5, ld: 2.2 })]).r;            // L barely moves: CM jumps by ~0.4 V, d = 1.3 V
  const va = physVerdict(a, []);
  check('L wire weak -> low swing + CM warning', va.some((x) => /ниже нормы/.test(x.text)) && va.some((x) => /синфазное/.test(x.text)), JSON.stringify(va));
  const b = run([F(0x111)], { rh: 2.8, rl: 2.2 }).r;
  check('recessive H-L 0.6 V -> bad', physVerdict(b, []).some((x) => x.lvl === 'bad' && /в покое/.test(x.text)), b.rec.d);
}
{ // L wire lagging by 3 samples (375 ns)
  const { r } = run([F(0x123), F(0x456)], { lshift: 3 });
  check('skew H earlier than L', near(r.skewRise, -3 / fs, 0.6 / fs) && near(r.skewFall, -3 / fs, 0.6 / fs), [r.skewRise, r.skewFall].join());
  check('skew verdict', physVerdict(r, []).some((x) => /перекос/.test(x.text)));
}
{ // reflections: +0.5 V / -0.5 V spikes on both wires right after each dominant edge (40 % of the swing in H-L)
  const b = bus([F(0x123), F(0x456)]), h = b.h.slice(), l = b.l.slice();
  for (let i = 1; i < b.n - 3; i++) if (b.h[i - 1] < 3.0 && b.h[i] >= 3.0) for (let k = 1; k <= 2; k++) { h[i + k] += 0.45; l[i + k] -= 0.45; }
  const r = analyzeCanPhys(h, l, b.n, fs, { bitrate: rate });
  check('ringing measured', r.over > 0.35 && r.under < 0.1, [r.over, r.under].join());
  check('ringing verdict', physVerdict(r, []).some((x) => x.lvl === 'bad' && /звон/.test(x.text)));
}
{ // the preset's 4 MS/s (8 samples per bit): every other sample of the 8 MS/s bus
  const b = bus([F(0x100), F(0x2A0, { hd: 3.15, ld: 1.85 }), F(0x300, { clk: 1.008 })]), m = b.n >> 1, h = new Float32Array(m), l = new Float32Array(m);
  for (let i = 0; i < m; i++) { h[i] = b.h[2 * i]; l[i] = b.l[2 * i]; }
  const dec = decodeCan(h, l, m, { fs: fs / 2, source: 'diff' }), r = analyzeCanPhys(h, l, m, fs / 2, { bitrate: dec.bitrate, annotations: dec.annotations });
  check('8 spb: decoded + levels', dec.frames.length === 3 && near(r.rec.d, 0, 0.05) && near(r.frames[0].dDom, 2.0, 0.05) && near(r.frames[1].dDom, 1.3, 0.06), dec.frames.length + ' ' + JSON.stringify(r.frames));
  check('8 spb: clock drift still seen', near(r.frames[2].clk, 1 / 1.008 - 1, 0.002), r.frames[2].clk);
}
{ // too few samples per bit, flat line
  const b = bus([F(0x10)]);
  check('spb < 6 refused', /точек на бит/.test(analyzeCanPhys(b.h, b.l, b.n, fs, { bitrate: 1000000 * 2 }).error || ''));
  const z = new Float32Array(500).fill(2.5);
  check('idle bus -> error, no throw', !!analyzeCanPhys(z, z, 500, fs).error);
  check('auto bitrate', analyzeCanPhys(b.h, b.l, b.n, fs).bitrate === rate);
}
{ // one glitch pulse (two close edges) is one glitch, not two
  const b = bus([F(0x100), F(0x200)]), h = b.h.slice(), l = b.l.slice();
  const gi = 6 * 16;                                           // in the idle lead: a 2-sample dip to dominant
  for (let i = gi; i < gi + 2; i++) { h[i] = 3.5; l[i] = 1.5; }
  const r = analyzeCanPhys(h, l, b.n, fs, { bitrate: rate });
  check('one glitch -> glitches===1', r.glitches === 1, r.glitches);
  const ag = new CanPhysAgg(); ag.add(r);
  check('glitch counted once in summary', ag.summary().glitches === 1);
}
{ // frame cut by the record border: no false warnings
  const b = bus([F(0x100), F(0x200)]), m = Math.floor(b.n * 0.6);
  const dec = decodeCan(b.h, b.l, m, { fs, source: 'diff', bitrate: rate });
  const r = analyzeCanPhys(b.h, b.l, m, fs, { bitrate: rate, annotations: dec.annotations });
  const ag = new CanPhysAgg(); ag.add(r);
  const v = physVerdict(ag.summary(), ag.table());
  check('cut frame: no NaN in text', !v.some((x) => /NaN|Infinity/.test(x.text)), JSON.stringify(v));
  check('cut frame: no warnings', !v.some((x) => x.lvl !== 'ok'), lv(v, 'warn') + lv(v, 'bad'));
}
{ // almost no edges -> "not enough data", never ok/bad on edges
  const base = { n: 1, bitrate: rate, spb: fs / rate, rec: { h: 2.5, l: 2.5, d: 0, cm: 2.5 }, dom: { h: 3.5, l: 1.5, d: 2, cm: 2.5 },
    rise: NaN, fall: NaN, skewRise: NaN, skewFall: NaN, over: NaN, under: NaN, overMed: NaN, underMed: NaN, glitches: 0, edges: 1 };
  const v = physVerdict(base, []);
  check('few edges -> мало данных', v.some((x) => /мало данных/.test(x.text)) && !v.some((x) => /звона нет|фронты/.test(x.text)) && !v.some((x) => x.lvl === 'bad'), JSON.stringify(v));
  const ag = new CanPhysAgg(); ag.add({ ...base, frames: [{ id: 1, ext: false, crcOk: true, dDom: NaN, dAck: NaN, clk: NaN }] });
  const s = ag.summary(), t = ag.table();
  check('agg: NaN stays out of aggregates', s.over !== -Infinity && isNaN(s.over) && isNaN(t[0].dMin) && !physVerdict(s, t).some((x) => /NaN|Infinity/.test(x.text)));
  const nl = physVerdict({ ...base, rec: { h: NaN, l: NaN, d: NaN, cm: NaN } }, []);
  check('no levels -> мало данных only', nl.length === 1 && /мало данных/.test(nl[0].text));
}
{ // fault-tolerant low-speed CAN (ISO 11898-3): recessive H 0.2 / L 4.8, dominant H 3.6 / L 1.4 -> no false "bad" from 11898-2 limits
  const { dec, r } = run([F(0x100), F(0x200), F(0x300)], { rh: 0.2, rl: 4.8, edge: 1 });
  const ag = new CanPhysAgg(); ag.add(r); const v = physVerdict(ag.summary(), ag.table());
  check('fault-tolerant CAN: frames decoded', dec.frames.length >= 3, dec.frames.length);
  check('fault-tolerant CAN: recognised, no bad', v.some((x) => /11898-3/.test(x.text)) && !v.some((x) => x.lvl === 'bad'), JSON.stringify(v));
}
{ // quiet bus: one frame in a record that is >99 % idle still gets analysed (auto threshold)
  const b = bus([F(0x100)], { tail: 128000 }), dec = decodeCan(b.h, b.l, b.n, { fs, source: 'diff', bitrate: rate });
  const r = analyzeCanPhys(b.h, b.l, b.n, fs, { annotations: dec.annotations });
  check('quiet bus: physics works (auto rate)', !r.error && r.bitrate === rate && near(r.dom.d, 2, 0.1), r.error || JSON.stringify(r.dom));
}
done();
