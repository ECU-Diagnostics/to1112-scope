const { Data, risingEdges, skewOf } = require('./probe.js');
let fails = 0, passes = 0;
function check(n, c, i) { if (c) passes++; else { fails++; console.log('FAIL ' + n, i ?? ''); } }

const d = new Data();
d.feed({ type: 'probe', seg: 3, ev: [[1000.5, 0, 1500], [2000, 1, 800], [3000, 0, 1500]] });
check('marks of a channel inside the window', d.marks(0, 0, 2500, 1e6).length === 1 && d.marks(0, 0, 2500, 1e6)[0] === 1000.5);
check('the other input is apart', d.marks(1, 0, 1e6, 1e6).join() === '2000');
d.skew = 1;
check('skew in ms moves the marks in samples', d.marks(0, 0, 1e6, 1e6)[0] === 2000.5, d.marks(0, 0, 1e6, 1e6));
check('window applies after the skew', d.marks(0, 1500, 2500, 1e6).length === 1);
d.skew = 0;
d.feed({ type: 'probe', seg: 3, ev: [[1, 7, 0]], tr: [7, 0, 1, [1]] });
check('an input that does not exist is dropped', d.ev.length === 2 && d.tr.length === 2);
d.feed({ type: 'probe', info: { on: true } });
check('status does not touch the marks', d.info.on && d.marks(0, 0, 1e6, 1e6).length === 2);
d.feed({ type: 'probe', seg: 4, ev: [[5, 0, 1]] });
check('new segment: the old numbering is gone', d.marks(0, 0, 1e6, 1e6).join() === '5');
d.feed({ type: 'probe', seg: 4, tr: [1, 100, 10, [1000, 2000, 3000]] });
check('track points get their samples', d.tr[1].length === 3 && d.tr[1][2].idx === 120 && d.tr[1][2].y === 3000);
const big = new Data();
for (let i = 0; i < 9000; i++) big.feed({ seg: 1, ev: [[i, 0, 1]] });
check('ring keeps the newest', big.ev[0].length === 8192 && big.ev[0][8191].idx === 8999);
for (let i = 0; i < 300; i++) big.feed({ seg: 1, tr: [0, i * 100, 1, new Array(100).fill(1)] });
check('track ring is bounded', big.tr[0].length === 20000);

const n = 60000, x = new Float32Array(n), want = [];
for (let i = 0; i < n; i++) x[i] = (i % 5000) < 500 ? 5 : 0.1 * Math.sin(i);
for (let i = 5000; i < n; i += 5000) want.push(i);
const e = risingEdges(x, n);
check('edges of pulses with noise on the base', e.join() === want.join(), e);
check('a flat line has no edges', risingEdges(new Float32Array(100), 100).length === 0);

const edges = Array.from({ length: 20 }, (_, i) => 1000 + i * 5000);
const marks = edges.map((v, i) => v - 340 + (i % 3) * 8);
check('skew: the median of mark to edge', Math.abs(skewOf(marks, edges).skew - 332) < 9, skewOf(marks, edges));
check('skew counts every pair', skewOf(marks, edges).n === 20);
check('marks after the edges give a negative skew', Math.abs(skewOf(marks.map((v) => v + 1000), edges).skew + 660) < 9);
check('too few marks: no answer', skewOf(marks.slice(0, 5), edges).n === 0);
check('marks half a period off pair with nothing', skewOf(edges.map((v) => v + 2500), edges).n === 0);
const teeth = Array.from({ length: 3000 }, (_, i) => 1000 + i * 1250), far = Array.from({ length: 30 }, (_, i) => 3333 + i * 40000);
check('teeth 1 ms apart: any mark finds a tooth, no answer', skewOf(far, teeth, 50000).dense && skewOf(far, teeth, 50000).n === 0);
check('without the limit the same teeth give a false zero', skewOf(far, teeth).n === 30 && Math.abs(skewOf(far, teeth).skew) < 500);
const sparks = far.map((_, i) => 3333 + i * 60000), late = skewOf(sparks.map((v) => v - 900), sparks, 50000);
check('sparks 48 ms apart pass the limit', late.n === 30 && late.skew === 900, late);
check('missed marks do not spoil it', Math.abs(skewOf(marks.filter((_, i) => i % 2), edges).skew - 332) < 9);

console.log(passes + ' passed, ' + fails + ' failed'); if (fails) process.exit(1);
