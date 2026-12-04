const { buildHtml, esc } = require('./report.js');
let fails = 0, passes = 0;
function check(n, c, i) { if (c) passes++; else { fails++; console.log('FAIL ' + n, i ?? ''); } }
const png = 'data:image/jpeg;base64,AAAA';
const h = buildHtml({ car: 'Гранта <script>alert(1)</script>', date: '31.10.2026' }, [
  { title: 'ДПКВ', time: '22:10:00', settings: '10 мс/дел', level: 'bad', text: 'цилиндр 3 отстаёт', rows: [{ label: 'Цилиндр 3', value: '-32', unit: 'об/мин' }, { label: 'x"><img src=x onerror=1>', value: 1 }], image: png },
  { title: 'Просто снимок', time: '22:11:00', settings: '', image: 'javascript:alert(1)' },
]);
check('brand and date on top', h.includes('to1112-scope · 31.10.2026'));
check('car is escaped', h.includes('Гранта &lt;script&gt;') && !h.includes('<script'));
check('table cell is escaped', !h.includes('<img src=x'));
check('verdict with its word', h.includes('class="v bad"') && h.includes('<b>неисправность:</b> цилиндр 3 отстаёт'));
check('picture kept', h.includes('src="' + png + '"'));
check('a non-picture source is dropped', !h.includes('javascript:'));
check('row is printed', h.includes('<td>Цилиндр 3</td><td>-32 об/мин</td>'));
check('entry without a verdict has no empty box', (h.match(/class="v /g) || []).length === 1);
check('entries do not break across pages', h.includes('break-inside:avoid'));
check('esc handles a null', esc(null) === '' && esc(0) === '0');
console.log(passes + ' passed, ' + fails + ' failed'); if (fails) process.exit(1);
