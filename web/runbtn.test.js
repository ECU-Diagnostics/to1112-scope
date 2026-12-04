// node web/runbtn.test.js — состояние плавающей RUN/STOP (OscCore.runBtnState) + статические проверки разметки/CSS
'use strict';
const fs = require('fs'), C = require('./core.js');
let fails = 0;
const check = (n, c) => { if (!c) fails++; console.log((c ? '  ok   ' : '  FAIL ') + n); };
const t = (run, link) => C.runBtnState(run, link);
check('run=true, link ok -> зелёная RUN', t(true, 'ok').cls === 'isrun' && t(true, 'ok').text === 'RUN');
check('run=false, link ok -> красная STOP', t(false, 'ok').cls === 'isstop' && t(false, 'ok').text === 'STOP');
check('run=undefined трактуется как RUN', t(undefined, 'ok').text === 'RUN');
check('off -> ? STOP серая', t(false, 'off').cls === 'isunk' && t(false, 'off').text === '? STOP' && /нет связи/.test(t(false, 'off').title));
check('stale -> ? RUN серая', t(true, 'stale').cls === 'isunk' && t(true, 'stale').text === '? RUN' && /не отвечает/.test(t(true, 'stale').title));
const html = fs.readFileSync(__dirname + '/index.html', 'utf8'), css = fs.readFileSync(__dirname + '/style.css', 'utf8'), app = fs.readFileSync(__dirname + '/app.js', 'utf8');
check('#fab вне #panel и содержит runstop+single', /<div id="fab">[\s\S]*?data-act="runstop"[\s\S]*?data-act="single"[\s\S]*?<\/div>\s*<main/.test(html));
check('#fab fixed, снизу (не поверх осциллограммы сверху)', /#fab \{[^}]*position: fixed[^}]*bottom:/.test(css) && !/#fab \{[^}]*top: 40px/.test(css));
check('портрет: резерв под кнопку внизу страницы', /#app \{ padding-bottom: calc\(68px/.test(css));
check('app.js берёт состояние из runBtnState(S.run, ...)', /C\.runBtnState\(S\.run, linkState\(\)\)/.test(app));
process.exit(fails ? 1 : 0);
