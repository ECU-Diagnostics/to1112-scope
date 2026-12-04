// node web/mirror.test.js — картинка браузера на стопе для экрана прибора (OscCore.mirrorCols)
'use strict';
const C = require('./core.js');
let fails = 0;
const check = (n, c) => { if (!c) fails++; console.log((c ? '  ok   ' : '  FAIL ') + n); };
const W = 800, H = 400, P = 10;                       // 80 px per column, 50 px per division
const tr = (ch, prim, pts) => ({ ch, prim, count: pts.length / 2, v: Float32Array.from(pts) });
// CH1: a line from the left edge at +1 div to the right edge at -1 div
let r = C.mirrorCols([tr(0, 'strip', [0, 150, 800, 250])], W, H, P);
check('CH2 not drawn -> null', r[1] === null);
check('column 0 spans +1..+0.8 div', Math.abs(r[0][0] - 0.8) < 1e-6 && Math.abs(r[0][1] - 1) < 1e-6);
check('column 9 spans -0.8..-1 div', Math.abs(r[0][18] + 1) < 1e-6 && Math.abs(r[0][19] + 0.8) < 1e-6);
// CH2: min/max lines in column 2 only -> the rest is filled from it
r = C.mirrorCols([tr(1, 'lines', [200, 100, 200, 300]), tr(null, 'strip', [0, 0, 800, 0])], W, H, P);
check('math trace ignored', r[0] === null);
check('envelope kept', r[1][4] === -2 && r[1][5] === 2);
check('empty columns filled from the drawn one', r[1][0] === -2 && r[1][19] === 2);
r = C.mirrorCols([tr(0, 'points', [-50, 0])], W, H, P);
check('nothing on screen -> null', r[0] === null);
process.exit(fails ? 1 : 0);
