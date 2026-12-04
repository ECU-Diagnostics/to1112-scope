// autoworker.js - runs the «Авто» panel analyzers off the page's main thread (autopanel.js posts a window per tick).
import * as A from './auto.js';
import { Measurer } from './measure.js';
import { analyzeIgnition } from './ignition.js';
import { parseOrder, refMarks, numberCompression, paradeRows, paradeVerdict, paradeTraces, crankBalance, balanceVerdict } from './cylinders.js';

const meas = new Measurer();
const FN = { ripple: 'alternatorRipple', lambda: 'analyzeLambda', injector: 'analyzeInjector' };

/** n box means of step bytes each, as volts: Store.windowDecim done on the bytes of Store.windowRaw */
export function boxMeans(u, step, n, v0, dv) {
  const out = new Float32Array(n);
  for (let i = 0, p = 0; i < n; i++) {
    let sum = 0;
    for (let j = 0; j < step; j++) sum += u[p++];
    out[i] = v0 + sum / step * dv;
  }
  return out;
}

/** the second channel or the marks of the Wi-Fi probe as a cycle mark -> {marks, cyl: {cyl, order, markCyl, kind, fs}} or {error} */
function cycleRef(y, n, fs, P) {
  const order = parseOrder(P.order, P.cyl);
  if (!order) return { error: 'порядок работы не на ' + P.cyl + ' цилиндров' };
  const m = P.marks ? { at: P.marks, error: P.marks.length < 2 ? 'меток щупа нет: проверьте связь и катушку на проводе' : '' } : refMarks(y, n, fs, P.ref);
  return m.error ? { error: m.error } : { marks: m.at, cyl: { cyl: P.cyl, order, markCyl: P.markCyl, kind: P.ref, fs } };
}

/** sparks of x; with a mark in x2 also rows, verdict and mean traces by cylinder */
function parade(x, x2, n, fs, opt, P) {
  const ign = analyzeIgnition(x, n, fs, opt);
  if ((!x2 && !P.marks) || ign.error) return { ign };
  const c = cycleRef(x2, n, fs, P);
  if (c.error) return { ign, refErr: c.error };
  const p = paradeRows(ign, c.marks, c.cyl);
  if (p.error) return { ign, refErr: p.error };
  const tr = paradeTraces(x, p.ev, p.slot, p.labels.length, fs, { base: ign.base, pol: ign.pol });
  return { ign, rows: p.rows, pair: p.pair, verdict: paradeVerdict(p.rows), traces: tr.traces, ms: tr.ms, pre: tr.pre };
}

/** {an, x, x2, n, fs, opt, P} -> analyzer result; a lane is volts or the {u, step, v0, dv} of Store.windowRaw.
 *  Both lanes end on the same sample: when one is longer, n counts from the end */
export function run(q) {
  const { an, n, fs, opt, P } = q, tm = { teeth: P.teeth, missing: P.missing };
  const volts = (l) => (l && l.u ? boxMeans(l.u.subarray(l.u.length - n * l.step), l.step, n, l.v0, l.dv) : l), x = volts(q.x), x2 = volts(q.x2);
  switch (an) {
    case 'generic': case 'battery': return meas.measure(x, n, fs, {});
    case 'edges': return A.edgeFreq(x, n, fs);
    case 'crank': return A.analyzeCrank(x, n, fs, tm);
    case 'crankcam': return A.crankCamPhase(x, x2, n, fs, tm);
    case 'tps2': return A.tpsPair(x, x2, n, fs);
    case 'relcomp': {
      const r = A.relCompression(x, n, fs, { cyl: P.cyl, mode: opt.mode });
      if (!x2 && !P.marks) return r;
      const c = cycleRef(x2, n, fs, P);
      return c.error ? Object.assign(r, { refErr: c.error }) : numberCompression(r, c.marks, c.cyl);
    }
    case 'parade': return parade(x, x2, n, fs, opt, P);
    case 'balance': {
      const t = A.crankTeeth(x, n, fs, tm);
      if (t.error) return { error: t.error };
      const c = cycleRef(x2, n, fs, P);
      if (c.error) return { error: c.error };
      const b = crankBalance(t.T, t.gt, c.marks, Object.assign({}, c.cyl, tm));
      return Object.assign(b, { verdict: balanceVerdict(b.rows, b.noise) });
    }
    case 'pressure': return A.analyzePressure(x, n, fs, { perV: P.perV, zero: P.zero });
    case 'injector': return A.analyzeInjector(x, n, fs, { ...opt, perCycle: P.inj || 1 });
    default: if (FN[an]) return A[FN[an]](x, n, fs, opt); throw new Error('нет анализатора ' + an);
  }
}

if (typeof WorkerGlobalScope !== 'undefined') {
  self.onmessage = (e) => {
    try { self.postMessage({ res: run(e.data) }); } catch (err) { self.postMessage({ error: String(err.message || err) }); }
  };
}
