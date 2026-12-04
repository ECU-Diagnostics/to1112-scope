const V = require('./recview.js');
let fails = 0;
function check(n, c) { if (!c) { fails++; console.log('FAIL', n); } }

check('fmtT мс', V.fmtT(0.25) === '250 мс' && V.fmtT(1.5) === '1,50 с' && V.fmtT(120) === '120 с');
check('fmtBytes', V.fmtBytes(512 * 1024) === '512 КБ' && V.fmtBytes(5 * 1048576) === '5.0 МБ');
const r = V.listRow({ id: 'rec-20261029-101500', bytes: 3e6, start_unix: 1793268900, duration_s: 59.9, nch: 2, n_gaps: 2 });
check('listRow', /60 с/.test(r.text) && /2 канала/.test(r.text) && r.warn === 'разрывов: 2' && r.id === 'rec-20261029-101500');
check('listRow без разрывов', V.listRow({ id: 'x', bytes: 1, duration_s: 3.25, nch: 1, n_gaps: 0 }).warn === '');
const gl = V.gapLines({ gaps: [{ t: 1.5, lost: 500, lostS: 0.5 }, { t: 2, lost: 0, lostS: 0 }] });
check('gapLines', gl.length === 2 && /потеряно 500 мс \(500 отсчётов\)/.test(gl[0].text) && /сбой чтения/.test(gl[1].text));
const s = V.summaryLines({ pre_s: 1 }, { duration: 60, samples: 6e7, nch: 2, srMax: 2.5e6, W: 10000 });
check('summary', /60,00 с, 60,00 МОтсч, 2 канала, 2,50 МС\/с/.test(s[0]) && /Предыстория/.test(s[1]));
const ids = [{ id: '123', n: 100, bad: 1, period: 0.01, last: 'AA 01' }];
const cv = V.canView({ total: 101, nerr: 1, bitrate: 500000, spb: 5, warning: '' }, ids);
check('CAN: сводка и таблица', cv.frames === 101 && /101 кадров, ID: 1, ошибок: 1 · 500 кбит\/с, 5,0 точек\/бит/.test(cv.html) && /10,0 мс|10 мс/.test(cv.html) && /AA 01/.test(cv.html));
check('CAN: пусто', V.canView({ total: 0, warning: '' }, []).frames === 0 && /Кадров не найдено/.test(V.canView({ total: 0, warning: '' }, []).html));
check('CAN: отказ', /нет второго канала/.test(V.canView({ error: 'в записи нет второго канала' }, []).html));
console.log(fails ? fails + ' failed' : 'recview ok');
process.exit(fails ? 1 : 0);
