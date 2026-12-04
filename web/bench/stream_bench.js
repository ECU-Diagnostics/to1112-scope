// Node bench of the stream hot paths (no DOM): node web/bench/stream_bench.js [W]
'use strict';
const path = require('path');
const St = require(path.join(__dirname, '..', 'stream.js'));
const DSP = require(path.join(__dirname, '..', 'dsp.js'));
const W = +process.argv[2] || 1920, H = 800, SR = 2.5e6;
const CAP = 1 << 26;
const now = () => Number(process.hrtime.bigint()) / 1e6;

function mkChunks(nch, seconds, chunk) {
  const per = Math.round(SR / nch), total = per * seconds, out = [];
  let idx = 0, ph = 0;
  while (idx < total) {
    const n = Math.min(chunk, total - idx), d = [];
    for (let k = 0; k < nch; k++) {
      const u = new Uint8Array(n);
      for (let i = 0; i < n; i++) u[i] = 128 + 90 * Math.sin((idx + i) * (0.001 + 0.0003 * k)) + ((i * 2654435761 >>> 0) % 9) - 4;
      if (idx % 1000003 < n) u[3] = 250;
      d.push(u);
    }
    out.push({ seg: 1, index: idx, n, nch, flags: 0, sr: per, srSrc: 0, d });
    idx += n;
  }
  return out;
}
function med(a) { a = a.slice().sort((x, y) => x - y); return a[a.length >> 1]; }

for (const nch of [1, 2]) {
  const chunks = mkChunks(nch, 10, 16384);
  const st = new St.Store(CAP, 2, 1 << 16);
  st.setMeta({ seg: 1, from_index: 0, tdiv: 1e-3, sr_nominal: SR / nch });
  let t0 = now();
  for (const c of chunks) st.push(c);
  const tp = now() - t0;
  console.log(`[${nch}ch] push 10s data: ${tp.toFixed(0)} ms total (${(tp / 10).toFixed(1)} ms per 1 s of stream, ${chunks.length} chunks, ${(tp / chunks.length).toFixed(3)} ms/chunk)`);
  const sr = SR / nch, out = new Float32Array(4 * (W + 8)), dbuf = new Float32Array(8192);
  const ui = { vdiv: 1, offset: 0, H, hires: 0 };
  console.log('  tdiv       spanSmp   trace(ms)/ch  sinc/pts  clip  decim  measure rangeV  | per-frame(2ch trace)  per-meas');
  for (const tdiv of [1e-6, 5e-6, 20e-6, 100e-6, 1e-3, 10e-3, 50e-3, 0.2, 1]) {
    const span = Math.min(10 * tdiv * sr, st.lspan), right = st.head - 0.05 * sr, left = right - span;
    const bench = (f, n) => { const r = []; for (let i = 0; i < n; i++) { const a = now(); f(i); r.push(now() - a); } return med(r); };
    let kk = 0;
    const tr = bench((i) => { kk = st.trace(0, left - i * 7, span, W, ui, out).count; }, 40);
    const pt = span / W <= 1 / 3 ? bench((i) => st.points(0, left, span, W, ui, out), 40) : 0;
    const cl = bench(() => st.clip(0, Math.ceil(left), Math.floor(left + span)), 20);
    let w;
    const dc = bench(() => { w = st.windowDecim(0, Math.ceil(left), Math.floor(left + span), dbuf); }, 20);
    const ms = w.n >= 8 ? bench(() => DSP.measure(dbuf.subarray(0, w.n), sr / w.step), 10) : 0;
    const rv = bench(() => st.rangeVolts(0, Math.ceil(left), Math.floor(left + span)), 20);
    const trig = bench(() => st.findTrigger(0, Math.max(st.tail, st.head - Math.max(4 * span, 1 << 18)), st.head, 128, true, 2), 5);
    console.log(`  ${String(tdiv).padEnd(8)} ${String(Math.round(span)).padStart(9)}  ${tr.toFixed(3).padStart(8)} (${kk})  ${pt.toFixed(3).padStart(6)}  ${cl.toFixed(3)}  ${dc.toFixed(3)}  ${ms.toFixed(3)}  ${rv.toFixed(3)} trig ${trig.toFixed(3)}  | frame ${(2 * tr + trig).toFixed(2)}  meas ${(2 * (cl + dc + ms + rv)).toFixed(2)}`);
  }
  const spec = new Float32Array(8192); const a = Float32Array.from({ length: 8192 }, (_, i) => Math.sin(i));
  const f = []; for (let i = 0; i < 20; i++) { const t = now(); DSP.fft(a, 1e6, 'hann'); f.push(now() - t); }
  console.log(`  fft 8192 hann: ${med(f).toFixed(3)} ms`);
}

// ---- frame mode: ~800 fps x 4000 pts x 2 ch
{
  const C = require(path.join(__dirname, '..', 'core.js'));
  const n = 4000, hdr = { seq: 1, nch: 2, npts: n, sr: 1e8, trig_pos: 0.5, triggered: true,
    ch: [{ zero: 128, cpd: 25, vdiv: 1, on: true }, { zero: 128, cpd: 25, vdiv: 1, on: true }] };
  const smp = new Uint8Array(2 * n);
  for (let i = 0; i < n; i++) { smp[i] = 128 + 90 * Math.sin(i * 0.05) + ((i * 2654435761 >>> 0) % 5); smp[n + i] = 128 + 60 * Math.sin(i * 0.02); }
  const ab = C.encodeFrame(hdr, smp);
  const lut = new Float32Array(256), vl = new Float32Array(256), vb = new Float32Array(n), out = new Float32Array(4 * (W + 8) + 16000);
  const loop = (f, N) => { const r = []; for (let i = 0; i < N; i++) { const t = now(); f(); r.push(now() - t); } return med(r); };
  const dec = loop(() => C.decodeFrame(ab), 300);
  const fr = C.decodeFrame(ab);
  const tr = loop(() => { for (let k = 0; k < 2; k++) { C.yLut(lut, 128, 25, 1, 1, 0, H); const xm = C.xMap(n, 1e8, 0.5, 4e-6, 0.5, W); C.traceCodes(fr.data, k * n, n, lut, xm.x0, xm.dx, W, out); } }, 300);
  const xm = C.xMap(n, 1e8, 0.5, 4e-5, 0.5, W);
  const trd = loop(() => { for (let k = 0; k < 2; k++) C.traceCodes(fr.data, k * n, n, lut, xm.x0, xm.dx, W, out); }, 300);
  const cl = loop(() => { let hi = 0, lo = 0; for (let i = 0; i < 2 * n; i++) { const s = fr.data[i]; if (s >= 254) hi++; else if (s <= 1) lo++; } return hi + lo; }, 300);
  const vo = loop(() => { for (let k = 0; k < 2; k++) { C.voltLut(vl, 128, 25, 1); for (let i = 0; i < n; i++) vb[i] = vl[fr.data[k * n + i]]; } }, 300);
  const me = loop(() => { DSP.measure(vb, 1e8); }, 100);
  console.log(`[frame 2x4000] decode ${dec.toFixed(3)} ms/msg (x800/s = ${(dec * 800).toFixed(0)} ms/s)  trace(stripped) ${tr.toFixed(3)}  trace(decim) ${trd.toFixed(3)}  clip ${cl.toFixed(3)}  volts ${vo.toFixed(3)}  measure(1ch) ${me.toFixed(3)}`);
}
