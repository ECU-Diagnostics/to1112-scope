import { analyzeCrank, crankCamPhase, analyzeInjector, relCompression, alternatorRipple, analyzeLambda, tpsPair } from './auto.js';
import { check, near, done, reseed, gauss } from './testutil.js';
reseed(77);

// ---------- crank / cam generators (angle domain) ----------
/** o: {fs,dur,rpm0,acc (rpm/s),phase0 (deg),teeth,miss,kind,amp (V per 1000 rpm),noise,dc,jit (deg sigma),cam:[[from,to],..] cycle deg} */
function crankSig(o) {
  const n = Math.round(o.fs * o.dur), x = new Float32Array(n), cam = new Float32Array(n), P = 360 / o.teeth, w = 1.2;
  const sh = new Float64Array(Math.ceil((o.rpm0 + (o.acc || 0) * o.dur) * 2 * o.dur / 60 + 40) * o.teeth * 2);
  if (o.jit) for (let i = 0; i < sh.length; i++) sh[i] = o.jit * gauss();
  for (let i = 0; i < n; i++) {
    const t = i / o.fs, rpm = o.rpm0 + (o.acc || 0) * t, ang = (o.phase0 || 0) + 6 * (o.rpm0 * t + 0.5 * (o.acc || 0) * t * t);
    const rev = Math.floor(ang / 360), a = ang - rev * 360;
    let v = 0;
    if (o.kind === 'hall') {
      const kk = Math.floor(a / P), s = sh[rev * o.teeth + kk] || 0;
      const u = a - s - kk * P;
      v = (kk < o.teeth - o.miss && u >= 0 && u < P / 2) ? 5 : 0;
      v += (o.noise || 0) * gauss();
    } else {
      let k = Math.round(a / P), r = rev, ua = a; if (k === o.teeth) { k = 0; r++; ua = a - 360; }
      if (k < o.teeth - o.miss) {
        const u = ua - k * P - (sh[r * o.teeth + k] || 0);
        v = -(o.amp * rpm / 1000) * (u / w) * Math.exp(-0.5 * (u / w) * (u / w)) * 1.6487;
      }
      v += (o.dc || 0) + (o.noise || 0) * gauss();
    }
    x[i] = v;
    if (o.cam) { const c = ((ang + (o.camWob || 0) * (Math.floor(ang / 720) & 1 ? 1 : -1)) % 720 + 720) % 720; let hi = 0; for (const [f, t2] of o.cam) if (c >= f && c < t2) hi = 1; cam[i] = 4.5 * hi + 0.03 * gauss(); }
  }
  return { x, cam, n };
}
const FS = 200e3;
{
  const g = crankSig({ fs: FS, dur: 0.5, rpm0: 800, phase0: 37, teeth: 60, miss: 2, kind: 'ind', amp: 2, noise: 0.02 });
  const r = analyzeCrank(g.x, g.n, FS);
  check('crank 60-2 inductive 800 rpm', r.kind === 'inductive' && near(r.rpm, 800, 3) && r.error === '', r.kind + ' ' + r.rpm.toFixed(1) + ' ' + r.error);
  check('  teeth per rev 58 ok, >= 5 revs', r.teethPerRev === 58 && r.teethOk && r.revs.length >= 5 && r.gaps.length === r.revs.length + 1, r.teethPerRev + ' ' + r.revs.length);
  check('  vpp ~ 2*amp*0.8 and clean jitter small', r.vpp > 2.5 && r.jitterPct < 0.3, r.vpp.toFixed(2) + ' ' + r.jitterPct.toFixed(3));
  check('  rev rpm in each rev', r.revs.every((q) => near(q.rpm, 800, 6) && q.teeth === 58));
  check('  gap spacing = 1 rev', near(r.gaps[1] - r.gaps[0], FS * 60 / 800, 3));
}
{
  const g = crankSig({ fs: FS, dur: 0.2, rpm0: 3000, phase0: 200, teeth: 60, miss: 2, kind: 'ind', amp: 1.1, noise: 0.06, dc: 0.4 });
  const r = analyzeCrank(g.x, g.n, FS);
  check('crank 3000 rpm, noisy, dc offset, other amplitude', near(r.rpm, 3000, 15) && r.teethOk && r.error === '', r.rpm.toFixed(1) + ' ' + r.teethPerRev + ' ' + r.error);
  const r2 = analyzeCrank(g.x, g.n, FS, { level: 0.4 });
  check('  explicit level works', near(r2.rpm, 3000, 15) && r2.teethOk);
}
{
  const g = crankSig({ fs: FS, dur: 0.6, rpm0: 800, acc: 500, phase0: 5, teeth: 60, miss: 2, kind: 'ind', amp: 1.5, noise: 0.02 });
  const r = analyzeCrank(g.x, g.n, FS);
  check('accelerating 800->1100: rev rpm rises, jitter stays low (trend removed)', r.revs.length > 6 && r.revs[r.revs.length - 1].rpm > r.revs[0].rpm + 150 && r.jitterPct < 0.4, r.revs[0].rpm.toFixed(0) + '..' + r.revs[r.revs.length - 1].rpm.toFixed(0) + ' j=' + r.jitterPct.toFixed(3));
}
{
  const g = crankSig({ fs: FS, dur: 0.5, rpm0: 1000, phase0: 90, teeth: 60, miss: 2, kind: 'ind', amp: 2, noise: 0.02, jit: 0.06 });
  const r = analyzeCrank(g.x, g.n, FS);
  // period std = sqrt(2)*sigma/pitch = 1.41 %
  check('timing jitter of 1% of pitch is reported (~1.4%)', r.jitterPct > 1.0 && r.jitterPct < 1.9 && r.teethOk, r.jitterPct.toFixed(2));
}
{
  const g = crankSig({ fs: FS, dur: 0.3, rpm0: 1200, phase0: 11, teeth: 36, miss: 1, kind: 'hall', noise: 0.05 });
  const r = analyzeCrank(g.x, g.n, FS, { teeth: 36, missing: 1 });
  check('Hall 36-1 1200 rpm', r.kind === 'hall' && near(r.rpm, 1200, 4) && r.teethPerRev === 35 && r.teethOk && r.error === '', r.kind + ' ' + r.rpm.toFixed(1) + ' ' + r.teethPerRev);
  check('  vpp ~ 5', near(r.vpp, 5, 0.5));
  const r2 = analyzeCrank(g.x, g.n, FS, { teeth: 60, missing: 1 });
  check('  wrong wheel opts: 35 teeth found but teethOk false', r2.teethPerRev === 35 && !r2.teethOk);
}
{
  const g = crankSig({ fs: FS, dur: 0.3, rpm0: 900, phase0: 11, teeth: 60, miss: 0, kind: 'hall', noise: 0.05 });
  const r = analyzeCrank(g.x, g.n, FS);
  check('wheel without gap: error + rpm from tooth period', r.error === 'пропуск зуба не найден' && near(r.rpm, 900, 4), r.error + ' ' + r.rpm.toFixed(1));
}
{
  const flat = new Float32Array(20000); for (let i = 0; i < flat.length; i++) flat[i] = 0.001 * gauss();
  const r = analyzeCrank(flat, flat.length, FS);
  check('flat signal -> нет зубьев', r.error === 'нет зубьев' && r.rpm === 0 && r.revs.length === 0, r.error);
  check('tiny / bad input safe', analyzeCrank(new Float32Array(3), 3, FS).error === 'мало данных' && analyzeCrank(flat, 100, 0).error === 'мало данных');
}
// ---------- cam phase ----------
{
  for (const C of [100, 213, 560]) {
    const g = crankSig({ fs: FS, dur: 0.5, rpm0: 1500, phase0: 20, teeth: 60, miss: 2, kind: 'ind', amp: 1.2 + C / 500, noise: 0.02, cam: [[C, C + 100 < 720 ? C + 100 : 720]] });
    const r = crankCamPhase(g.x, g.cam, g.n, FS);
    const exp = C % 360;
    check('cam edge at ' + C + ' deg: angle ' + exp + ' after gap', r.error === '' && r.edges.length >= 3 && near(r.deg, exp, 0.8) && r.spread < 1.2, r.deg.toFixed(2) + ' spread ' + r.spread.toFixed(2) + ' ' + r.error);
    check('  1 cam edge per 2 revs', r.camPerCycle === 1, String(r.camPerCycle));
  }
  // two edges per cycle at 100 and 500 crank deg -> alternate revs, deg uses 0..720
  const g = crankSig({ fs: FS, dur: 0.6, rpm0: 1500, phase0: 20, teeth: 60, miss: 2, kind: 'ind', amp: 1.5, noise: 0.02, cam: [[100, 200], [500, 600]] });
  const r = crankCamPhase(g.x, g.cam, g.n, FS);
  const d = r.edges.map((e) => e.deg);
  check('two edges per cycle: camPerCycle 2, alternate 320 deg apart', r.camPerCycle === 2 && near(d[1] - d[0], 320, 1) && near(d[2], d[0], 1.5) && near(d[3], d[1], 1.5), r.camPerCycle + ' ' + d.slice(0, 4).map((v) => v.toFixed(1)));
  const gn = crankSig({ fs: FS, dur: 0.3, rpm0: 1500, phase0: 20, teeth: 60, miss: 2, kind: 'ind', amp: 1.5, noise: 0.02 });
  check('cam flat -> error', crankCamPhase(gn.x, new Float32Array(gn.n), gn.n, FS).error === 'нет сигнала распредвала');
  check('crank flat -> error', crankCamPhase(new Float32Array(gn.n), gn.cam, gn.n, FS).error === 'нет зубьев');
}
{
  // a wheel of many marks: neighbours inside any fixed window are not one mark walking
  const six = [0, 1, 2, 3, 4, 5].map((i) => [40 + i * 120, 70 + i * 120]);
  const g = crankSig({ fs: FS, dur: 0.6, rpm0: 1500, phase0: 20, teeth: 60, miss: 2, kind: 'ind', amp: 1.5, noise: 0.02, cam: six });
  const r = crankCamPhase(g.x, g.cam, g.n, FS);
  check('six marks a cycle: stable angle, small spread', r.camPerCycle === 6 && r.spread < 1.5 && near(r.deg, 40, 1) && !r.sameWheel, r.camPerCycle + ' spread ' + r.spread);
  const close = crankSig({ fs: FS, dur: 0.6, rpm0: 1500, phase0: 20, teeth: 60, miss: 2, kind: 'ind', amp: 1.5, noise: 0.02, cam: [[40, 55], [70, 85], [100, 115], [400, 420]] });
  const rc = crankCamPhase(close.x, close.cam, close.n, FS);
  check('marks 30 deg apart: not one group', rc.camPerCycle === 4 && rc.spread < 1.5, rc.camPerCycle + ' spread ' + rc.spread);
  // a real walking angle has to stay visible, one mark or many
  for (const [name, cam, cpc] of [['one mark', [[213, 313]], 1], ['six marks', six, 6]]) {
    const w = crankSig({ fs: FS, dur: 0.6, rpm0: 1500, phase0: 20, teeth: 60, miss: 2, kind: 'ind', amp: 1.5, noise: 0.02, cam, camWob: 3 });
    const rw = crankCamPhase(w.x, w.cam, w.n, FS);
    check('walking angle, ' + name + ': spread 6 deg found', rw.camPerCycle === cpc && near(rw.spread, 6, 1.2) && !rw.sameWheel, rw.camPerCycle + ' spread ' + rw.spread);
  }
}
{
  // two crank wheels on the two channels: an emulator, or a probe on the wrong wire
  const wheel = (kind, phase0) => crankSig({ fs: FS, dur: 0.6, rpm0: 1100, phase0, teeth: 60, miss: 2, kind, amp: 2, noise: 0.02 });
  const r = crankCamPhase(wheel('hall', 20).x, wheel('hall', 20).x, wheel('hall', 20).n, FS);
  check('same Hall wheel on both: no cam, shift 0', r.sameWheel && r.teeth === 58 && Math.abs(r.shift) < 0.2 && r.shiftSpread < 0.5, JSON.stringify([r.sameWheel, r.teeth, r.shift, r.shiftSpread]));
  const s = crankCamPhase(wheel('hall', 20).x, wheel('hall', 17).x, wheel('hall', 20).n, FS);
  check('wheel 3 deg later: the shift says so', s.sameWheel && near(s.shift, 3, 0.2), String(s.shift));
  const e = crankCamPhase(wheel('hall', 17).x, wheel('hall', 20).x, wheel('hall', 20).n, FS);
  check('wheel 3 deg earlier: the sign turns', e.sameWheel && near(e.shift, -3, 0.2), String(e.shift));
  const i = crankCamPhase(wheel('ind', 20).x, wheel('ind', 17).x, wheel('ind', 20).n, FS);
  check('two inductive wheels: the same', i.sameWheel && near(i.shift, 3, 0.2), String(i.shift));
  const t = crankCamPhase(wheel('hall', 20).x, crankSig({ fs: FS, dur: 0.6, rpm0: 1100, phase0: 20, teeth: 60, miss: 0, kind: 'hall', noise: 0.02 }).x, wheel('hall', 20).n, FS);
  check('second wheel with no gap: a wheel, shift unknown', t.sameWheel && t.shift === undefined, JSON.stringify([t.sameWheel, t.shift, t.camPerCycle]));
}

// ---------- injector ----------
/** low-side injector: battery vb, open pulses width w from t0 every `per`; peak-and-hold if hold>0 (level for the last part) */
function injSig(o) {
  const n = Math.round(o.dur * o.fs), x = new Float32Array(n), nz = o.noise || 0.03;
  for (let i = 0; i < n; i++) x[i] = o.vb + nz * gauss();
  for (let t0 = o.t0; t0 + o.w < o.dur - 0.003; t0 += o.per) {
    const a = Math.round(t0 * o.fs), b = Math.round((t0 + o.w) * o.fs);
    for (let i = a; i < b; i++) {
      const t = (i - a) / o.fs;
      x[i] = ((o.hold && t > o.w * o.holdAt) ? o.hold : 0.4) + nz * gauss();
    }
    for (let i = b; i < Math.min(n, b + Math.round(1.2e-3 * o.fs)); i++) {
      const u = (i - b) / o.fs;
      let sp = o.spike * Math.exp(-u / 80e-6); if (o.clamp) sp = Math.min(o.clamp, sp);
      const ring = 3 * Math.exp(-u / 200e-6) * Math.cos(2 * Math.PI * 12e3 * u);
      x[i] = o.vb + (u < 400e-6 ? sp : 0) + ring + nz * gauss();
    }
  }
  return x;
}
{
  const o = { fs: 1e6, dur: 0.4, vb: 13.8, w: 3.2e-3, per: 0.04, t0: 0.01, spike: 60, clamp: 48 };
  const x = injSig(o), r = analyzeInjector(x, x.length, o.fs);
  check('injector simple: events, width 3.2 ms', r.error === '' && r.events.length >= 8 && near(r.width, 3.2e-3, 0.04e-3), r.events.length + ' ' + (r.width * 1e3).toFixed(3) + ' ' + r.error);
  check('  battery ~13.8, peak ~ clamp, not hold', near(r.battery, 13.8, 0.3) && r.peak > 40 && r.events.every((q) => !q.hold), r.battery.toFixed(2) + ' ' + r.peak.toFixed(1));
  check('  vOn ~0.4, period 40 ms, rpm 3000, duty 8%', near(r.events[2].vOn, 0.4, 0.1) && near(r.period, 0.04, 1e-4) && near(r.rpm, 3000, 5) && near(r.duty, 0.08, 0.002), r.rpm.toFixed(1) + ' ' + r.duty.toFixed(3));
  const q = analyzeInjector(x, x.length, o.fs, { battery: 13.8 });
  check('  explicit battery same result', near(q.width, r.width, 2e-6));
}
{
  const o = { fs: 500e3, dur: 0.5, vb: 12.2, w: 1.4e-3, per: 0.0285, t0: 0.004, spike: 38, noise: 0.08 };   // no clamp, noisy, other battery, short pulse
  const x = injSig(o), r = analyzeInjector(x, x.length, o.fs);
  check('injector 12.2 V, 1.4 ms, 500 kS/s, noisy', near(r.battery, 12.2, 0.3) && near(r.width, 1.4e-3, 0.03e-3) && r.peak > 30 && near(r.rpm, 120 / 0.0285, 40), r.battery.toFixed(2) + ' ' + (r.width * 1e3).toFixed(3) + ' ' + r.rpm.toFixed(0));
}
{
  const o = { fs: 1e6, dur: 0.3, vb: 14.1, w: 3.0e-3, per: 0.05, t0: 0.01, spike: 55, clamp: 55, hold: 3.8, holdAt: 0.35 };
  const x = injSig(o), r = analyzeInjector(x, x.length, o.fs);
  check('peak-and-hold: flagged, full width incl. hold phase', r.events.length >= 5 && r.events.every((q) => q.hold) && near(r.width, 3.0e-3, 0.04e-3), r.events.length + ' ' + (r.width * 1e3).toFixed(3));
  check('  vOn = hold level', near(r.events[1].vOn, 3.8, 0.4), r.events[1].vOn.toFixed(2));
}
{
  const x = new Float32Array(50000).fill(0.2);
  check('injector: no battery -> error', analyzeInjector(x, x.length, 1e6).error === 'напряжение питания не найдено');
  const y = new Float32Array(50000).fill(13.5);
  check('injector: no pulses -> error', analyzeInjector(y, y.length, 1e6).error === 'импульсов не найдено');
  const o = { fs: 1e6, dur: 0.06, vb: 13.5, w: 2e-3, per: 0.5, t0: 0.012, spike: 50 };
  const z = injSig(o); const r = analyzeInjector(z, z.length, 1e6);
  check('injector: single pulse -> event kept, period 0 + message', r.events.length === 1 && r.period === 0 && r.error !== '', r.events.length + ' ' + r.error);
}

// ---------- compression ----------
/** hump train: amps[(j+j0) % cyl] per hump j; 'current' (A) or 'voltage' (dips) */
function compSig(o) {
  const n = Math.round(o.fs * o.dur), x = new Float32Array(n), per = 120 / (o.rpm * o.cyl);
  for (let i = 0; i < n; i++) {
    const t = i / o.fs + o.shift, j = Math.floor(t / per), u = t / per - j;
    const hump = Math.pow(0.5 - 0.5 * Math.cos(2 * Math.PI * u), 2) * o.amps[(j + o.j0) % o.cyl];
    const decay = 1 - 0.08 * i / n;
    x[i] = o.mode === 'voltage' ? 11.8 - 1.5 * hump * decay + o.noise * gauss() : (o.base + o.h * hump) * decay + o.noise * gauss();
  }
  return x;
}
for (const c of [{ cyl: 4, rpm: 190, mode: 'current', base: 140, h: 60, noise: 2, shift: 0.013, j0: 0 }, { cyl: 6, rpm: 240, mode: 'voltage', noise: 0.03, shift: 0.05, j0: 2 }, { cyl: 4, rpm: 150, mode: 'current', base: 90, h: 25, noise: 1.5, shift: 0.07, j0: 3 }]) {
  const amps = new Array(c.cyl).fill(1); amps[1] = 0.65;
  const o = Object.assign({ fs: 20e3, dur: 2.4, amps }, c), x = compSig(o);
  const r = relCompression(x, x.length, o.fs, { cyl: c.cyl, mode: c.mode });
  const per = 120 / (c.rpm * c.cyl), tag = c.mode + '/' + c.cyl + 'cyl';
  // hump centre is at u=0.5; weak humps are those with (j+j0)%cyl===1
  const weakHumps = r.humps.filter((h) => { const j = Math.round((h.idx / o.fs + c.shift) / per - 0.5); return ((j + c.j0) % c.cyl) === 1; });
  const weakCyls = new Set(weakHumps.map((h) => h.cyl));
  check('compression ' + tag + ': ' + r.humps.length + ' humps, no error', r.error === '' && r.humps.length >= c.cyl * 2, r.error);
  check('  crank rpm ' + c.rpm, near(r.crankRpm, c.rpm, c.rpm * 0.02), r.crankRpm.toFixed(1));
  check('  weak cylinder identified (<80%, ~65%)', r.weakCyl >= 0 && weakCyls.size === 1 && weakCyls.has(r.weakCyl) && near(r.perCyl[r.weakCyl], 65, 7), r.weakCyl + ' ' + r.perCyl.map((v) => v.toFixed(0)));
  check('  others ~100%', r.perCyl.every((v, k) => k === r.weakCyl || v > 90), r.perCyl.map((v) => v.toFixed(0)).join(','));
  const ok = Object.assign({}, o, { amps: new Array(c.cyl).fill(1) });
  const y = compSig(ok), q = relCompression(y, y.length, o.fs, { cyl: c.cyl, mode: c.mode });
  check('  healthy engine -> weakCyl -1', q.weakCyl === -1 && q.error === '', q.weakCyl + ' ' + q.perCyl.map((v) => v.toFixed(0)));
}
// a dead cylinder is a zero in its own place, the others stay on theirs
for (const c of [{ cyl: 4, dead: 2, h: 0.08 }, { cyl: 4, dead: 0, h: 0 }, { cyl: 6, dead: 4, h: 0.05 }, { cyl: 8, dead: 3, h: 0 }]) {
  const amps = new Array(c.cyl).fill(1); amps[c.dead] = c.h;
  const o = { fs: 20e3, dur: 4, rpm: 200, cyl: c.cyl, mode: 'current', base: 140, h: 60, noise: 1, shift: 0.013, j0: 0, amps }, x = compSig(o);
  const r = relCompression(x, x.length, o.fs, { cyl: c.cyl, mode: 'current' }), tag = c.cyl + ' cyl, hump ' + c.h * 100 + '%';
  const want = Math.floor(4 * 200 * c.cyl / 120);
  check('dead cylinder ' + tag + ': every slot counted', Math.abs(r.humps.length - want) <= 2, r.humps.length + ' of ' + want + ' ' + r.error);
  check('  it is the weak one, the rest ~100%', r.weakCyl >= 0 && r.perCyl[r.weakCyl] < 25 && r.perCyl.every((v, k) => k === r.weakCyl || v > 85), r.perCyl.map((v) => v.toFixed(0)).join(','));
  check('  crank rpm 200', near(r.crankRpm, 200, 6), r.crankRpm.toFixed(1));
}
{
  // peak & hold: 1.2 ms full on, then the driver chops every 200 us up to 5 ms; one pulse, 5 ms long
  const fs = 1e6, per = 0.04, n = fs * 0.4, x = new Float32Array(n).fill(13.8);
  for (let i = 0; i < n; i++) {
    const t = (i / fs) % per - 0.01;
    if (t < 0) continue;
    if (t < 5e-3) x[i] = t < 1.2e-3 || ((t - 1.2e-3) / 200e-6) % 1 < 0.5 ? 0.3 : 13.8;
    else if (t < 5.1e-3) x[i] = 50;
  }
  for (let i = 0; i < n; i++) x[i] += 0.05 * gauss();
  const r = analyzeInjector(x, n, fs);
  check('peak & hold: one event per pulse', r.events.length >= 9 && r.events.length <= 10, r.events.length);
  check('  width to the last rise, ~5 ms', near(r.width, 5e-3, 0.15e-3), (r.width * 1e3).toFixed(2));
  check('  hold phase seen, peak is the closing spike', r.events.every((q) => q.hold) && r.peak > 40, r.peak);
  check('  rpm by the injections per cycle', near(analyzeInjector(x, n, fs, { perCycle: 2 }).rpm, 1500, 5) && near(r.rpm, 3000, 5), r.rpm);
}
{
  // inductive sensor through 8 bits: the signal rests next to the comparator in the gap, noise of a couple of codes must not split the gap
  const fs = 1250643, n = Math.round(fs * 1.2), f = 1100, x = new Float32Array(n), Q = 0.4;
  for (const rest of [-0.2, -0.7, 0.5]) {
    for (let i = 0; i < n; i++) {
      const ph = (i / fs * f) % 60, k = Math.floor(ph), u = ph - k;
      const v = k >= 58 ? rest : u < 0.45 ? 7 - 7 * u : u < 0.5 ? 3.85 - 200 * (u - 0.45) : -7 + 8 * (u - 0.5);
      x[i] = Math.round((v + 0.45 * gauss()) / Q) * Q;
    }
    const r = analyzeCrank(x, n, fs, { teeth: 60, missing: 2 });
    check('8-bit inductive, rest ' + rest + ' V: every gap found', r.kind === 'inductive' && r.revs.length >= 20 && r.revs.every((q) => q.teeth === 58), r.kind + ' ' + r.revs.map((q) => q.teeth).join('/').slice(0, 60));
    check('  rpm and jitter stay clean', near(r.rpm, 1100, 3) && r.jitterPct < 1, r.rpm.toFixed(1) + ' ' + r.jitterPct.toFixed(2));
  }
}
{
  // the driver is in its off phase when the pulse ends: the pin sits at the battery, then the turn-off spike
  const fs = 1e6, x = new Float32Array(200000).fill(13.8);
  for (let t0 = 10000; t0 + 8000 < x.length; t0 += 40000) {
    for (let i = 0; i < 4900; i++) x[t0 + i] = i < 1200 || ((i - 1200) / 200) % 1 < 0.5 ? 0.3 : 13.8;
    for (let i = 5000; i < 5100; i++) x[t0 + i] = 55;
  }
  for (let i = 0; i < x.length; i++) x[i] += 0.05 * gauss();
  const r = analyzeInjector(x, x.length, fs);
  check('spike after a chop: seen, width to the spike', r.peak > 45 && near(r.width, 5e-3, 40e-6), r.peak.toFixed(1) + ' ' + (r.width * 1e3).toFixed(3));
}
{
  const f = new Float32Array(8000); for (let i = 0; i < f.length; i++) f[i] = 100 + 0.5 * gauss();
  check('compression: flat noise -> error', relCompression(f, f.length, 20e3, {}).error !== '');
  check('compression: tiny input safe', relCompression(new Float32Array(10), 10, 20e3).error === 'мало данных');
}

// ---------- alternator ----------
/** 3-phase full-wave bridge ripple at electrical freq fe: 6 humps/period; failed diode: one phase positive half lost */
function altSig(o) {
  const n = Math.round(o.fs * o.dur), x = new Float32Array(n), w = 2 * Math.PI * o.fe;
  for (let i = 0; i < n; i++) {
    const t = i / o.fs;
    const ph = [0, 2 * Math.PI / 3, 4 * Math.PI / 3].map((p) => Math.sin(w * t + p));
    let pos = Math.max(ph[0], ph[1], ph[2]); const neg = Math.min(ph[0], ph[1], ph[2]);
    if (o.fail) pos = Math.max(ph[1], ph[2], -0.2);
    x[i] = o.vdc + o.k * (pos - neg - 1.654) + o.noise * gauss();
  }
  return x;
}
for (const c of [{ fe: 200, vdc: 14.2, k: 0.3 }, { fe: 330, vdc: 13.9, k: 0.8 }]) {
  const ok = altSig(Object.assign({ fs: 100e3, dur: 0.15, noise: 0.01, fail: false }, c));
  const r = alternatorRipple(ok, ok.length, 100e3);
  check('alternator healthy fe=' + c.fe + ': ok, 6*fe, pp small', r.pattern === 'ok' && near(r.rippleHz, 6 * c.fe, 6 * c.fe * 0.01) && r.ripplePP < 0.5 && near(r.vdc, c.vdc, 0.1) && r.error === '', r.pattern + ' ' + r.rippleHz.toFixed(0) + ' pp=' + r.ripplePP.toFixed(2) + ' cv=' + r.cv.toFixed(2));
  const bad = altSig(Object.assign({ fs: 100e3, dur: 0.15, noise: 0.01, fail: true }, c));
  const q = alternatorRipple(bad, bad.length, 100e3);
  check('alternator failed diode fe=' + c.fe + ': diode, pp bigger', q.pattern === 'diode' && q.ripplePP > 2 * r.ripplePP, q.pattern + ' pp=' + q.ripplePP.toFixed(2) + ' cv=' + q.cv.toFixed(2) + ' miss=' + q.missing + ' Hz=' + q.rippleHz.toFixed(0));
}
{
  const f = new Float32Array(20000).fill(14); for (let i = 0; i < f.length; i++) f[i] += 0.005 * gauss();
  const r = alternatorRipple(f, f.length, 50e3);
  check('alternator: flat DC -> ok, no period message', r.pattern === 'ok' && r.rippleHz === 0 && r.error !== '' && near(r.vdc, 14, 0.01), r.pattern + ' ' + r.error);
}

// ---------- lambda ----------
/** zirconia: lo/hi with linear edges (tr rise, tf fall seconds), f Hz, duty = rich fraction of the period */
function lamSig(o) {
  const n = Math.round(o.fs * o.dur), x = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / o.fs, per = 1 / o.f, tp = (t % per), tr = o.tr, tf = o.tf || o.tr, richEnd = o.duty * per;
    let v;
    if (tp < tr) v = o.lo + (o.hi - o.lo) * (tp / tr);
    else if (tp < richEnd) v = o.hi;
    else if (tp < richEnd + tf) v = o.hi - (o.hi - o.lo) * ((tp - richEnd) / tf);
    else v = o.lo;
    x[i] = v + o.noise * gauss();
  }
  return x;
}
{
  const o = { fs: 5e3, dur: 6, f: 1.5, duty: 0.5, lo: 0.12, hi: 0.82, tr: 0.08, noise: 0.015 };
  const N = o.fs * o.dur;
  let r = analyzeLambda(lamSig(o), N, o.fs);
  check('lambda ok: ~1.5 Hz, rich 50%', r.verdict === 'ok' && near(r.switchHz, 1.5, 0.05) && near(r.richPct, 50, 5) && near(r.min, 0.12, 0.1) && near(r.max, 0.82, 0.1), r.verdict + ' ' + r.switchHz.toFixed(2) + ' ' + r.richPct.toFixed(0));
  // 0.3 -> 0.6 V on a 0.12..0.82 linear ramp over 80 ms = 0.3/0.7*80 = 34 ms
  check('  rise/fall time 0.3->0.6 ~ 34 ms', near(r.leanToRichMs, 34, 6) && near(r.richToLeanMs, 34, 6), r.leanToRichMs.toFixed(1) + ' ' + r.richToLeanMs.toFixed(1));
  r = analyzeLambda(lamSig(Object.assign({}, o, { duty: 0.2, f: 1.5, lo: 0.05, hi: 0.7, noise: 0.03 })), N, o.fs);
  check('lambda lean (rich ~20% of the time)', r.verdict === "lean" && near(r.switchHz, 1.5, 0.1), r.verdict + " " + r.switchHz.toFixed(2) + " " + r.richPct.toFixed(0));
  r = analyzeLambda(lamSig(Object.assign({}, o, { duty: 0.85 })), N, o.fs);
  check('lambda rich (rich 85%)', r.verdict === 'rich', r.verdict);
  r = analyzeLambda(lamSig(Object.assign({}, o, { f: 0.3, dur: 12, tr: 0.1 })), o.fs * 12, o.fs);
  check('lambda slow by switching rate 0.3 Hz', r.verdict === 'slow' && near(r.switchHz, 0.3, 0.03), r.verdict + ' ' + r.switchHz.toFixed(2));
  r = analyzeLambda(lamSig(Object.assign({}, o, { f: 0.6, duty: 0.55, tr: 0.75, tf: 0.75, dur: 12 })), o.fs * 12, o.fs);
  check('lambda slow by transition time (>300 ms)', r.verdict === 'slow' && r.leanToRichMs > 300, r.verdict + ' ' + r.leanToRichMs.toFixed(0));
  r = analyzeLambda(lamSig(Object.assign({}, o, { lo: 0.42, hi: 0.5, noise: 0.01 })), N, o.fs);
  check('lambda dead: pp < 0.2 V', r.verdict === 'dead', r.verdict + ' ' + (r.max - r.min).toFixed(2));
  const fl = new Float32Array(5000).fill(0.45);
  check('lambda flat -> dead', analyzeLambda(fl, fl.length, 5e3).verdict === 'dead');
  check('lambda 1 cycle only: no slow verdict, message', (() => { const q = analyzeLambda(lamSig(Object.assign({}, o, { f: 0.4, dur: 2.4 })), o.fs * 2.4, o.fs); return q.verdict !== 'slow' && q.error === 'мало переключений'; })());
  check('lambda wideband unsupported', analyzeLambda(fl, fl.length, 5e3, { kind: 'wideband' }).error !== '');
}

// ---------- no NaN, no throw ----------
{
  const fns = [(x, n) => analyzeCrank(x, n, 1e5), (x, n) => crankCamPhase(x, x, n, 1e5), (x, n) => analyzeInjector(x, n, 1e5), (x, n) => relCompression(x, n, 1e5), (x, n) => alternatorRipple(x, n, 1e5), (x, n) => analyzeLambda(x, n, 1e5)];
  const bad = (o) => JSON.stringify(o, (k, v) => (typeof v === 'number' && !Number.isFinite(v) ? '__NaN__' : v)).includes('__NaN__');
  let ok = true;
  for (const mk of [() => new Float32Array(0), () => new Float32Array(2000), () => new Float32Array(2000).fill(5), () => Float32Array.from({ length: 4000 }, () => 3 * gauss()), () => Float32Array.from({ length: 4000 }, (_, i) => (i % 2 ? 1 : -1))]) {
    for (const f of fns) { const x = mk(); try { const r = f(x, x.length); if (bad(r) || typeof r.error !== 'string') ok = false; } catch (e) { ok = false; console.log(String(e)); } }
  }
  check('degenerate inputs: no throw, no NaN, error string', ok);
}

// ---------- speed: 1 M samples ----------
{
  const N = 1e6, ms = (f) => { const t = process.hrtime.bigint(); f(); return Number(process.hrtime.bigint() - t) / 1e6; };
  const cr = crankSig({ fs: 1e6, dur: 1, rpm0: 3000, teeth: 60, miss: 2, kind: 'ind', amp: 1.5, noise: 0.02, cam: [[100, 400]] });
  const inj = injSig({ fs: 1e6, dur: 1, vb: 13.8, w: 2.5e-3, per: 0.02, t0: 0.01, spike: 50 });
  const cmp = compSig({ fs: 1e6, dur: 1, cyl: 4, rpm: 200, mode: 'current', base: 150, h: 50, noise: 2, shift: 0, j0: 0, amps: [1, 1, 1, 1] });
  const alt = altSig({ fs: 1e6, dur: 1, fe: 250, vdc: 14, k: 0.3, noise: 0.01, fail: false });
  const lam = lamSig({ fs: 1e6, dur: 1, f: 2, duty: 0.5, lo: 0.1, hi: 0.8, tr: 0.05, noise: 0.01 });
  const lim = 150;
  const t = [['crank', ms(() => analyzeCrank(cr.x, N, 1e6))], ['cam', ms(() => crankCamPhase(cr.x, cr.cam, N, 1e6))], ['injector', ms(() => analyzeInjector(inj, N, 1e6))], ['compression', ms(() => relCompression(cmp, N, 1e6))], ['alternator', ms(() => alternatorRipple(alt, N, 1e6))], ['lambda', ms(() => analyzeLambda(lam, N, 1e6))]];
  for (const [nm, v] of t) check('1 M samples ' + nm + ' < ' + lim + ' ms', v < lim, v.toFixed(0) + ' ms');
}

// ---------- two-track throttle / pedal ----------
{
  const fs = 13107, N = 5 * fs;
  /** p: 0..1 pedal, up and back; f1/f2: track laws of p; mod(i, t, p, ch, v) -> volts */
  const tracks = (f1, f2, mod, noise = 0.01) => {
    const a = new Float32Array(N), b = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const t = i / fs, p = 1 - Math.abs(t / 2.5 - 1);
      const u = f1(p) + noise * gauss(), v = f2(p) + noise * gauss();
      a[i] = mod ? mod(i, t, p, 0, u) : u; b[i] = mod ? mod(i, t, p, 1, v) : v;
    }
    return [a, b];
  };
  const rise = (p) => 0.5 + 3.7 * p, fall = (p) => 4.5 - 3.7 * p, toyota = (p) => Math.min(5, 2.1 + 3.7 * p), half = (p) => 0.25 + 1.85 * p;
  const pair = (f1, f2, mod, noise) => { const [a, b] = tracks(f1, f2, mod, noise); return tpsPair(a, b, N, fs); };

  const mir = pair(rise, fall);
  check('opposed tracks: kind and sum', mir.kind === 'mirror' && near(mir.sum, 5, 0.03), JSON.stringify(mir));
  check('opposed tracks: dev small', mir.moved && mir.dev < 0.05, mir.dev);
  const off = pair(rise, (p) => 1.5 + 3.3 * p * 0.85 + 0.555 * p);
  check('offset tracks: kind and diff', off.kind === 'offset' && off.dev < 0.05, JSON.stringify(off));
  const rat = pair(rise, half);
  check('ratio tracks: 1:2', rat.kind === 'ratio' && near(rat.slope, 0.5, 0.01) && rat.dev < 0.05, JSON.stringify(rat));
  const zero = pair(rise, (p) => fall(p) + 0.25);
  check('zero error of one channel stays out of dev', zero.kind === 'mirror' && zero.dev < 0.05 && near(zero.sum, 5.25, 0.03), JSON.stringify(zero));

  const dip = (ms, at, to) => (i, t, p, ch, v) => (ch === 1 && t >= at && t < at + ms / 1000 ? to : v);
  const d20 = pair(rise, fall, dip(20, 1.25, 0.2));
  check('20 ms dip on one track found', d20.dev > 1.5, d20.dev);
  const d5 = pair(rise, fall, dip(5, 1.25, 0.5));
  check('5 ms dip on one track found', d5.dev > 0.3, d5.dev);
  const d5r = pair(rise, half, dip(5, 1.25, 0.2));
  check('ratio track: dip in main track volts', d5r.dev > 0.3, d5r.dev);

  const spikes = (i, t, p, ch, v) => (i % 397 === ch * 7 ? v + (i % 2 ? 3 : -3) : v);
  const sp = pair(rise, fall, spikes, 0.02);
  check('ignition spikes on both tracks: no false alarm', sp.dev < 0.15 && sp.kind === 'mirror', sp.dev);

  const knee = (p) => 0.1 + 4.3 * p + 0.2 * Math.exp(-p / 0.06);
  const bent = pair(knee, fall);
  check('a smooth 0.2 V bend near one end stays under the warn level', bent.dev < 0.15, JSON.stringify(bent));
  const wear = (i, t, p, ch, v) => (ch === 1 && p > 0.48 && p < 0.52 ? v + 0.8 : v);
  const worn = pair(rise, fall, wear);
  check('wear spot hit on every pass is found', worn.dev > 0.3, worn.dev);
  const once = (i, t, p, ch, v) => (ch === 1 && t < 2.5 && p > 0.3 && p < 0.7 ? v - 0.6 : v);
  const oneWay = pair(rise, fall, once);
  check('wide sag on one pass only is found', oneWay.dev > 0.25, oneWay.dev);

  const toy = pair(rise, toyota);
  check('second track clips at 5 V at full travel: no alarm', toy.kind === 'offset' && toy.dev < 0.05, JSON.stringify(toy));
  const open = pair(rise, toyota, (i, t, p, ch, v) => (ch === 1 && t >= 1 && t < 1.5 ? 5 : v));
  check('pulled to 5 V at mid travel is an error', open.dev > 1, open.dev);
  const fall0 = pair(rise, fall, (i, t, p, ch, v) => (ch === 1 && t >= 1 && t < 1.5 ? 0 : v));
  check('dropped to 0 V at mid travel is an error', fall0.dev > 1, fall0.dev);

  const still = pair(() => 0.6, () => 4.4);
  check('pedal not pressed', !still.moved && !still.dead && still.error === '', JSON.stringify(still));
  const dead1 = pair(() => 0.02, fall), dead2 = pair(rise, () => 5);
  check('dead track named', dead1.dead === 1 && dead2.dead === 2, dead1.dead + ' ' + dead2.dead);
  const part = pair((p) => rise(p * 0.3), (p) => fall(p * 0.3));
  check('short travel still compared', part.moved && part.kind === 'mirror' && part.dev < 0.05, JSON.stringify(part));
  const pulses = pair(() => 0, () => 0, (i, t, p, ch) => ((i >> 1) & 1 ? 5 : 0), 0);
  check('pulse train is called digital', pulses.digital, JSON.stringify(pulses));
  check('short buffer -> error', tpsPair(new Float32Array(8), new Float32Array(8), 8, fs).error === 'мало данных');
  check('missing channel -> error', tpsPair(new Float32Array(8), undefined, 8, fs).error === 'мало данных');
}
done();
