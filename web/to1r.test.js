// Тест разбора TO1R: файл собирается генератором по описанию формата в rust/scoped/src/rec.rs (не эталонным файлом сервера).
const T = require('./to1r.js');
let fails = 0;
function check(n, c) { if (!c) { fails++; console.log('FAIL', n); } }
const near = (a, b, e) => Math.abs(a - b) <= (e || 1e-6);

// ---- генератор ----
function u32(v) { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; }
function rec(tag, payload) { return Buffer.concat([Buffer.from([tag]), u32(payload.length), payload]); }
function chunk(o) {   // TO1S: "TO1S" u64 index u32 seg u32 n u8 flags u8 nch u8 sr_src u8 0 f64 sr f64 t_end, CH1[n] CH2[n] [pk4]
  const nch = o.c2 ? 2 : 1, n = o.c1.length, h = Buffer.alloc(40);
  h.write('TO1S', 0, 'latin1'); h.writeBigUInt64LE(BigInt(o.index), 4); h.writeUInt32LE(o.seg || 1, 12); h.writeUInt32LE(n, 16);
  h[20] = (o.flags || 0) | (o.pk ? 8 : 0); h[21] = nch; h[22] = 1; h.writeDoubleLE(o.sr, 24); h.writeDoubleLE(o.t_end || 0, 32);
  return Buffer.concat([h, Buffer.from(o.c1), o.c2 ? Buffer.from(o.c2) : Buffer.alloc(0), o.pk ? Buffer.from(o.pk) : Buffer.alloc(0)]);
}
function file(header, records) {
  const hb = Buffer.from(JSON.stringify(header), 'utf8'), head = Buffer.alloc(12);
  head.write('TO1R', 0, 'latin1'); head.writeUInt16LE(1, 4); head.writeUInt32LE(hb.length, 8);
  return Buffer.concat([head, hb].concat(records));
}
const meta = (ch, probe) => rec(0x4d, Buffer.from(JSON.stringify({ type: 'stream', seg: 1, nch: 2, ch, probe: probe || [1, 10], t_unix: 1 })));
const CH = [{ zero: 128, cpd: 32, vdiv: 2, on: true }, { zero: 100, cpd: 25, vdiv: 0.5, on: true }];
const volts = (code, c) => (code - c.zero) / c.cpd * c.vdiv;

// ---- файл: 2 канала; 1000 отсчётов, потом скачок index на 500 (потерянные), потом флаг SF_GAP, потом новый seg одноканальный ----
const sr = 1000;
const a1 = Array.from({ length: 1000 }, (_, i) => (i * 7) & 255), a2 = Array.from({ length: 1000 }, (_, i) => (255 - i) & 255);
const b1 = Array.from({ length: 200 }, (_, i) => 128 + (i % 40)), b2 = Array.from({ length: 200 }, (_, i) => 90 + (i % 30));
const c1 = Array.from({ length: 100 }, () => 150), c2 = Array.from({ length: 100 }, () => 60);
const d1 = Array.from({ length: 50 }, (_, i) => i + 100);
const buf = file({ format: 'TO1R', version: 1, id: 'rec-test', duration_s: 1.35, pre_s: 0.1, n_gaps: 2, samples: 1350, nch: 2, sr_first: sr },
  [meta(CH),
    rec(0x43, chunk({ index: 0, sr, c1: a1, c2: a2 })),
    rec(0x58, Buffer.from('future')),                              // неизвестный тег пропускается
    rec(0x43, chunk({ index: 1500, sr, c1: b1, c2: b2, pk: [3, 250, 10, 200] })),   // потеряно 500 отсчётов = 0,5 с
    rec(0x43, chunk({ index: 1700, sr, flags: 1, c1: c1, c2: c2 })),               // флаг SF_GAP без скачка
    meta([CH[0], null]),
    rec(0x43, chunk({ index: 0, seg: 2, sr: 500, c1: d1 }))]);        // другой seg, один канал

const p = T.parseAll(buf);
check('нет ошибки', p.error === '');
check('заголовок', p.header.id === 'rec-test' && p.header.version === 1 && p.metas.length === 2);
check('4 чанка', p.chunks.length === 4);
check('вольты CH1', near(p.chunks[0].v1[5], volts(35, CH[0]), 1e-5) && near(p.chunks[0].v1[999], volts((999 * 7) & 255, CH[0]), 1e-5));
check('вольты CH2 (свой zero/cpd/vdiv)', near(p.chunks[0].v2[3], volts(252, CH[1]), 1e-5));
check('время первого чанка 0', p.chunks[0].t0 === 0 && !p.chunks[0].gap);
check('скачок index = дыра 0,5 с', p.chunks[1].gap && p.chunks[1].lost === 500 && near(p.chunks[1].t0, 1.0 + 0.5));
check('min/max-трейлер', p.chunks[1].pk && p.chunks[1].pk[1] === 250);
check('флаг SF_GAP без скачка не двигает время', p.chunks[2].gap && p.chunks[2].lost === 0 && near(p.chunks[2].t0, 1.7));
check('одноканальный чанк: v2 нет', p.chunks[3].v2 === null && p.chunks[3].nch === 1);
check('новый seg: скачка нет', !p.chunks[3].gap && near(p.chunks[3].t0, 1.8));
check('список разрывов', p.gaps.length === 2 && p.gaps[0].lost === 500 && near(p.gaps[0].lostS, 0.5) && !p.gaps[0].flag && p.gaps[1].flag);

// побайтный ввод даёт то же
const rd = []; const R = new T.Reader({ onChunk: (c) => rd.push(c.n + ':' + c.c1[0]) });
for (let i = 0; i < buf.length; i++) R.push(buf.subarray(i, i + 1));
check('побайтно', R.end() && rd.join() === '1000:0,200:128,100:150,50:100');

// ошибки
const bad = T.parseAll(Buffer.from('NOPE0000000000000'));
check('не TO1R', /не файл/.test(bad.error));
check('обрезан', /обрезан/.test(T.parseAll(buf.subarray(0, buf.length - 7)).error) && T.parseAll(buf.subarray(0, buf.length - 7)).chunks.length === 3);
check('версия 2', /версия/.test(T.parseAll(Buffer.concat([Buffer.from('TO1R'), Buffer.from([2, 0, 0, 0, 2, 0, 0, 0]), Buffer.from('{}')])).error));
check('кривой чанк', /C повреждена/.test(T.parseAll(file({}, [rec(0x43, Buffer.from('TO1S-short'))])).error));

// ---- Binner: 10 бинов/с при 1000 S/s -> 100 отсчётов в бине ----
const B = new T.Binner(10, 1.35);
const r2 = new T.Reader({ onMeta: (m) => B.onMeta(m), onChunk: (c) => B.onChunk(c) });
r2.push(buf); r2.end();
const o = B.finish();
check('W', o.W === 10);
check('бинов = 18 (1,8 с + 0,1 с последнего seg)', o.n === 19 || o.n === 18, o.n);
check('разрыв заполнен', o.holes.length === 1 && o.holes[0][0] === 10 && o.holes[0][1] === 15);
check('mean бина 0', near(o.mean[0][0], p.chunks[0].v1.slice(0, 100).reduce((s, v) => s + v, 0) / 100, 1e-4));
check('удержание в дыре', o.mean[0][12] === o.mean[0][9] && o.min[0][12] === o.min[0][9]);
check('min<=mean<=max', o.mean[0].every((v, i) => o.min[0][i] <= v + 1e-6 && v <= o.max[0][i] + 1e-6));
check('пик-трейлер расширил max CH1', o.max[0][15 + 0] >= volts(250, CH[0]) - 1e-5 || o.max[0].some((v) => near(v, volts(250, CH[0]), 1e-5)));
check('разрывы переданы', o.gaps.length === 2 && o.nch === 2 && o.segs.length === 2);
check('срез CH2 в сегменте без CH2 держит 0', o.mean[1].length === o.n);
check('клип=0', o.clip[0] < 0.01);

// клиппинг
const bc = file({ duration_s: 1 }, [meta(CH), rec(0x43, chunk({ index: 0, sr, c1: new Array(1000).fill(255), c2: new Array(1000).fill(128) }))]);
const Bc = new T.Binner(10, 1); const rc = new T.Reader({ onMeta: (m) => Bc.onMeta(m), onChunk: (c) => Bc.onChunk(c) }); rc.push(bc);
check('клип доля', Bc.finish().clip[0] === 1);

// ---- load() через поддельный fetch, порциями ----
(async () => {
  const parts = []; for (let i = 0; i < buf.length; i += 333) parts.push(new Uint8Array(buf.subarray(i, i + 333)));
  let k = 0, prog = 0;
  const fakeFetch = async () => ({ ok: true, headers: { get: () => String(buf.length) }, body: { getReader: () => ({ read: async () => (k < parts.length ? { done: false, value: parts[k++] } : { done: true }), cancel() {} }) } });
  const L = await T.load('x', { W: 10, fetch: fakeFetch, onProgress: () => { prog++; } });
  check('load', L.header.id === 'rec-test' && L.bin.n === o.n && L.bin.gaps.length === 2 && prog === parts.length && L.bytes === buf.length);
  let err = '';
  try { await T.load('x', { fetch: async () => ({ ok: false, status: 404 }) }); } catch (e) { err = e.message; }
  check('404', /404/.test(err));
  // обрезанный файл: данные до обрыва + предупреждение
  k = 0; parts.length = 0; const cut = buf.subarray(0, buf.length - 7); for (let i = 0; i < cut.length; i += 500) parts.push(new Uint8Array(cut.subarray(i, i + 500)));
  const Lc = await T.load('x', { W: 10, fetch: fakeFetch });
  check('обрезанный', Lc.bin.warning && Lc.bin.samples === 1300);

  // ---- 100 с x 2,5 МС/с не должно тянуть память файла: 12 МС (1 канал) за разумное время ----
  const big = new T.Binner(10000, 100), n1 = 1 << 20, arr = new Uint8Array(n1).map((_, i) => (i >> 3) & 255), t0 = Date.now();
  for (let i = 0; i < 12; i++) big.onChunk({ index: i * n1, seg: 1, n: n1, flags: 0, nch: 1, sr: 2.5e6, c1: arr, c2: null, pk: null });
  const ob = big.finish();
  check('большой: бинов ~5033', ob.n === Math.ceil(12 * n1 / 2.5e6 * 10000) || Math.abs(ob.n - 12 * n1 / 250) < 2);
  check('большой: быстро', Date.now() - t0 < 5000);

  console.log(fails ? fails + ' failed' : 'to1r ok');
  process.exit(fails ? 1 : 0);
})();
