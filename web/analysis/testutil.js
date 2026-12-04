// Shared helpers for analysis tests (node only).
let fails = 0, passes = 0;
export function check(name, cond, info) {
  if (cond) { passes++; console.log('  ok   ' + name + (info ? '  (' + info + ')' : '')); }
  else { fails++; console.log('  FAIL ' + name + (info ? '  (' + info + ')' : '')); }
}
export const near = (a, b, tol) => Math.abs(a - b) <= tol;
export function done() { console.log(passes + ' passed, ' + fails + ' failed'); if (fails) process.exit(1); }
let seed = 12345;
export function reseed(s) { seed = s >>> 0; }
export function rnd() { seed = (seed * 1664525 + 1013904223) >>> 0; return (seed + 0.5) / 4294967296; }
export function gauss() { return Math.sqrt(-2 * Math.log(rnd())) * Math.cos(2 * Math.PI * rnd()); }
export function timeit(f) { const t = process.hrtime.bigint(); f(); return Number(process.hrtime.bigint() - t) / 1e6; }
/** Render piecewise-constant segments [[level, durationSamples], ...] into a Float32Array of n samples.
 *  edge: linear transition width in samples at each boundary; noise: gaussian sigma. Durations may be fractional. */
export function render(segs, n, edge = 1, noise = 0, lead = 0, v0) {
  const x = new Float32Array(n), st = [], lv = [];
  let t = lead; if (lead > 0) { st.push(0); lv.push(v0 !== undefined ? v0 : segs[0][0]); }
  for (const [l, d] of segs) { st.push(t); lv.push(l); t += d; }
  let k = 0;
  for (let i = 0; i < n; i++) {
    while (k + 1 < st.length && st[k + 1] <= i) k++;
    let v = lv[k]; const d = i - st[k];
    if (k > 0 && d < edge) v = lv[k - 1] + (lv[k] - lv[k - 1]) * (d / edge);
    x[i] = v + (noise ? noise * gauss() : 0);
  }
  return x;
}
export function totalLen(segs, lead = 0) { let t = lead; for (const s of segs) t += s[1]; return Math.ceil(t); }
