import { createRequire } from 'node:module';
import { run, boxMeans } from './autoworker.js';
import { check, done } from './testutil.js';

const n = 65536, fs = 78125, x = new Float32Array(n), P = { teeth: 60, missing: 2, cyl: 4 };
for (let i = 0; i < n; i++) x[i] = 13.8 + 0.2 * Math.sin(2 * Math.PI * 700 * i / fs);
for (const [an, opt] of [['generic', {}], ['battery', {}], ['crank', {}], ['ripple', {}], ['lambda', {}], ['injector', {}], ['relcomp', { mode: 'voltage' }]]) {
  const r = run({ an, x, n, fs, opt, P });
  check(an + ': result crosses the worker boundary', r && structuredClone(r) !== null);
}
{
  const fs2 = 62500, m = 50000, y = new Float32Array(m), tooth = fs2 / 800;
  for (let i = 0; i < m; i++) { const k = Math.floor(i / tooth) % 60; y[i] = k >= 58 ? 0 : (i % tooth) < tooth / 2 ? 5 : 0; }
  const f = run({ an: 'edges', x: y, n: m, fs: fs2, opt: {}, P: {} }).f;
  check('edges: 60-2 at 800 Hz, the gap does not move the median', Math.abs(f - 800) < 8, f);
  check('edges: a flat line has no rate', run({ an: 'edges', x: new Float32Array(m), n: m, fs: fs2, opt: {}, P: {} }).f === 0);
}
{
  // the wheel on x, one mark per cycle from the probe, and nothing at all on the second lane
  const fs3 = 78125, N = 1 << 19, w = new Float32Array(N), rev = 0.1, slot = fs3 * rev / 60, marks = [];
  for (let i = 0; i < N; i++) { const k = Math.floor(i / slot), t = k % 60; w[i] = t >= 58 ? 0 : (i - k * slot) < slot / 2 ? 5 : 0; }
  for (let i = 0; i * 2 * rev * fs3 + 900 < N; i++) marks.push(i * 2 * rev * fs3 + 900);
  const Q = { teeth: 60, missing: 2, cyl: 4, order: '1-3-4-2', markCyl: 1, ref: 'probe' }, opt = { teeth: 60, missing: 2 };
  const r = run({ an: 'balance', x: w, n: N, fs: fs3, opt, P: { ...Q, marks } });
  check('balance with probe marks needs no second lane', !r.error && r.rows && r.rows.length === 4, r.error || r);
  const e = run({ an: 'balance', x: w, n: N, fs: fs3, opt, P: { ...Q, marks: [] } });
  check('balance without marks says what is missing', /меток щупа/.test(e.error || ''), e);
  const lone = new Float32Array(N);
  check('a track of its own is not taken for marks', !!run({ an: 'balance', x: w, x2: lone, n: N, fs: fs3, opt, P: Q }).error);
}
check('crankcam takes both lanes', structuredClone(run({ an: 'crankcam', x, x2: x, n, fs, opt: {}, P })) !== null);
{
  const N = 20000, fs2 = 8000, a = new Float32Array(N), b = new Float32Array(N);
  for (let i = 0; i < N; i++) { const p = 1 - Math.abs(2 * i / N - 1); a[i] = 0.5 + 3.7 * p; b[i] = 4.5 - 3.7 * p; }
  const r = structuredClone(run({ an: 'tps2', x: a, x2: b, n: N, fs: fs2, opt: {}, P }));
  check('tps2 takes both lanes', r.kind === 'mirror' && r.error === '', JSON.stringify(r));
}
{
  const { Store } = createRequire(import.meta.url)('../stream.js');
  const st = new Store(1 << 19, 2, 1 << 12), N = 700000, out = new Float32Array(1 << 14), c = new Uint8Array(N);
  for (let i = 0; i < N; i++) c[i] = 128 + 100 * Math.sin(i / 977) + (i * 7919) % 13;
  st.setMeta({ seg: 1, from_index: 0, nch: 2, sr_nominal: 1e6, ch: [{ zero: 128, cpd: 25, vdiv: 1, on: true }] });
  for (let i = 0; i < N; i += 15000) { const m = Math.min(15000, N - i), l = c.subarray(i, i + m); st.push({ seg: 1, index: i, n: m, nch: 2, sr: 1e6, flags: 0, srSrc: 1, d: [l, l] }); }
  for (const [a, b] of [[200000, 600000], [600000, N], [300000, 690001]]) {   // the first and the last cross the ring end
    const w = st.windowDecim(0, a, b, out), r = st.windowRaw(0, a, b, out.length), v = boxMeans(r.u, r.step, r.n, r.v0, r.dv);
    check('windowRaw + boxMeans == windowDecim ' + a, r.n === w.n && r.step === w.step && r.a === w.a && v.every((y, i) => y === out[i]));
  }
  check('windowRaw leaves long windows to the block sums', st.windowRaw(0, 200000, N, 1024) === null);
}
let threw = false;
try { run({ an: 'zzz', x, n, fs, opt: {}, P }); } catch (e) { threw = true; }
check('unknown analyzer is an error', threw);
// the panel's way in: raw byte lanes, the second one longer than the first and ending on the same sample
{
  const f = 625e3, m = 625000, a = new Uint8Array(m), b = new Uint8Array(m + 2000), per = 0.0375, K = { cyl: 4, order: '1-3-4-2', markCyl: 1, ref: 'spark' };
  a.fill(128); b.fill(128);
  const spark = (u, i0, top) => { for (let i = i0; i < Math.min(u.length, i0 + 900); i++) u[i] = i < i0 + 8 ? top : 141; };
  for (let c = 0; 0.012 + (c + 1) * 4 * per < 1; c++) {
    const t = 0.012 + c * 4 * per;
    for (let k = 0; k < 4; k++) spark(a, Math.round((t + k * per) * f), k === 2 ? 190 : 240);
    spark(b, 2000 + Math.round(t * f), 230);
  }
  const lane = (u) => ({ u, step: 1, v0: -128 / 25, dv: 1 / 25 });
  const r = run({ an: 'parade', x: lane(a), x2: lane(b), n: m, fs: f, opt: {}, P: K });
  check('parade through the worker: rows by cylinder', r.rows && r.rows.map((q) => q.label).join() === '1,3,4,2', String(r.refErr));
  check('parade through the worker: weak cylinder 4, longer lane aligned at the end', r.verdict && r.verdict.flag[0] === 2 && /цилиндр 4/.test(r.verdict.text), r.verdict && r.verdict.text);
  check('parade through the worker: traces', r.traces && r.traces.length === 4 && structuredClone(r) !== null);
  check('parade without a mark: sparks only', !run({ an: 'parade', x: lane(a), n: m, fs: f, opt: {}, P: K }).rows);
  check('parade: wrong order is refused by name', /порядок/.test(run({ an: 'parade', x: lane(a), x2: lane(b), n: m, fs: f, opt: {}, P: Object.assign({}, K, { order: '1-2-3' }) }).refErr));
}

done();
