const Refs = require('./refs.js');
let fails = 0, passes = 0;
function check(n, c, i) { if (c) passes++; else { fails++; console.log('FAIL ' + n, i ?? ''); } }
const { COLS, fromCols, parse, band, same, diff } = Refs;

// a sine as mirror columns in divisions, for the channel settings of the view
function cols(fn, v, k = 0) {
  const a = new Float32Array(2 * COLS);
  for (let i = 0; i < COLS; i++) { const d = (fn(i / COLS) + v.ch[k].offset) / v.ch[k].vdiv; a[2 * i] = d - 0.02; a[2 * i + 1] = d + 0.02; }
  return a;
}
const view = (o) => Object.assign({ cw: 800, chh: 400, t0: -0.05, span: 0.1, ch: [{ vdiv: 2, offset: 1 }, { vdiv: 5, offset: 0 }], color: ['#ff0', '#0ff'], sweep: true }, o);
const sine = (f) => 3 * Math.sin(2 * Math.PI * 4 * f);
const V = view(), R = fromCols([cols(sine, V), null], V, 'дпкв', 0.01, '2026-10-31T20:00:00Z');

check('volts come back: the top of the sine', Math.abs(Math.max(...R.ch[0].hi) - 3.04) < 0.03, Math.max(...R.ch[0].hi));
check('volts come back with the offset removed', Math.abs(Math.min(...R.ch[0].lo) + 3.04) < 0.03, Math.min(...R.ch[0].lo));
check('absent channel stays absent', R.ch[1] === null);
check('rounding keeps a reference small', JSON.stringify(R).length < 40000, JSON.stringify(R).length);

const J = parse(JSON.parse(JSON.stringify({ refs: [R] })));
check('file round trip', J.length === 1 && J[0].name === 'дпкв' && J[0].ch[0].lo.length === COLS);
check('bare list is accepted', parse([R]).length === 1);
for (const bad of [null, 5, {}, { refs: [{}] }, [{ ch: [null, null], t0: 0, span: 1 }], [{ ...R, span: 0 }], [{ ...R, ch: [{ lo: [1], hi: [1] }, null] }], [{ ...R, ch: [{ lo: R.ch[0].lo.map(() => 'x'), hi: R.ch[0].hi }, null] }]])
  check('broken file is refused: ' + JSON.stringify(bad)?.slice(0, 40), parse(bad).length === 0);

const b = band(R, 0, V), iTop = R.ch[0].hi.indexOf(Math.max(...R.ch[0].hi));
check('same settings: 3 V at vdiv 2, offset 1 sits 2 divisions up', Math.abs(b.hi[iTop] - (200 - 2.02 * 50)) < 1.5, b.hi[iTop]);
const wide = band(R, 0, view({ t0: -0.1, span: 0.2 }));
check('two times slower base: the reference is half as wide, around the trigger', Math.abs(wide.x[0] - 200) < 1 && Math.abs(wide.x[COLS - 1] - 600) < 1, [wide.x[0], wide.x[COLS - 1]]);
const tall = band(R, 0, view({ ch: [{ vdiv: 4, offset: 0 }, { vdiv: 5, offset: 0 }] }));
check('other V/div: same volts, new pixels', Math.abs(tall.hi[iTop] - (200 - 0.76 * 50)) < 1.5, tall.hi[iTop]);

check('windows match', same(R, V));
check('rolling picture is not compared', !same(R, view({ sweep: false })) && diff(R, [cols(sine, V), null], view({ sweep: false })) === null);
check('taken without a trigger: laid over, not compared', diff({ ...R, sweep: false }, [cols(sine, V), null], V) === null);
check('other time base is not compared', diff(R, [cols(sine, V), null], view({ t0: -0.1, span: 0.2 })) === null);

const pct = (fn) => diff(R, [cols(fn, V), null], V)[0];
check('same signal: 0 %', pct(sine) === 0);
check('tiny amplitude change stays inside', pct((f) => sine(f) * 1.02) === 0, pct((f) => sine(f) * 1.02));
check('half amplitude falls out', pct((f) => sine(f) * 0.5) > 40, pct((f) => sine(f) * 0.5));
check('a flat line falls out', pct(() => 0) > 60, pct(() => 0));
check('a slip of one column is the trigger, not a fault', pct((f) => sine(f + 1 / COLS)) === 0);
check('a tenth of a period is a fault', pct((f) => sine(f + 0.025)) > 30, pct((f) => sine(f + 0.025)));
const drop = (f) => (f > 0.5 && f < 0.6 ? 0 : sine(f));
check('one lost stretch costs about its width', Math.abs(pct(drop) - 8) < 4, pct(drop));
check('channel absent on one side: null, the other still counts', diff({ ...R, ch: [R.ch[0], R.ch[0]] }, [cols(sine, V), null], V)[1] === null);

const W = view({ ch: [{ vdiv: 1, offset: 0 }, { vdiv: 5, offset: 0 }] });
const live = cols(sine, W);
check('compared in volts: another V/div of the same signal is 0 %', diff(R, [live, null], W)[0] === 0);

console.log(passes + ' passed, ' + fails + ' failed'); if (fails) process.exit(1);
