// node web/mathch.test.js
'use strict';
const M = require('./mathch.js');
let fails = 0, passes = 0;
function check(name, cond, info) {
  if (cond) { passes++; console.log('  ok   ' + name + (info ? '  (' + info + ')' : '')); }
  else { fails++; console.log('  FAIL ' + name + (info ? '  (' + info + ')' : '')); }
}
const a = Float32Array.from([3.5, 3.5, 2.5, 2.5]), b = Float32Array.from([1.5, 1.5, 2.5, 2.5]);
const o = new Float32Array(4);
check('sub = CAN differential', Array.from(M.combine(a, b, 4, 'sub', o)).join() === '2,2,0,0');
check('add', Array.from(M.combine(a, b, 4, 'add', o)).join() === '5,5,5,5');
check('mul', Array.from(M.combine(a, b, 4, 'mul', o)).join() === '5.25,5.25,6.25,6.25');
check('default op is sub', M.combine(a, b, 4, 'zzz', o)[0] === 2);

const out = new Float32Array(4096), H = 400;
// polyline: 2 V/div, 400px -> 50 px/div; v=2 V -> 50 px above center
let r = M.traceVolts(Float32Array.from([0, 2, -2]), 3, 10, 5, 100, H, 2, 0, out);
check('strip count/prim', r.count === 3 && r.prim === 'strip');
check('strip x', out[0] === 10 && out[2] === 15 && out[4] === 20);
check('strip y mapping', out[1] === 200 && out[3] === 150 && out[5] === 250);
r = M.traceVolts(Float32Array.from([0]), 1, 0, 1, 100, H, 2, 1, out);          // offset +1 V -> 25 px up
check('offset', out[1] === 175);
// decimated: 1000 samples square wave 0/2 V, dx 0.1 -> 100 columns, each holds a full min/max
const sq = new Float32Array(1000); for (let i = 0; i < 1000; i++) sq[i] = (i >> 2) & 1 ? 2 : 0;
r = M.traceVolts(sq, 1000, 0, 0.1, 100, H, 2, 0, out);
check('lines prim, one pair per column', r.prim === 'lines' && r.count === 200);
check('column spans min..max', out[1] === 150 && out[3] === 200 && out[0] === 0.5);
r = M.traceVolts(new Float32Array(1000), 1000, 0, 0.1, 100, H, 2, 0, out);
check('flat segment >= 1px', out[3] - out[1] >= 1);
r = M.traceVolts(new Float32Array(10), 10, 500, 5, 100, H, 2, 0, out);
check('offscreen -> few/no vertices', r.count <= 2);
r = M.traceVolts(new Float32Array(0), 0, 0, 1, 100, H, 2, 0, out);
check('empty', r.count === 0);
console.log(passes + ' passed, ' + fails + ' failed');
if (fails) process.exit(1);
