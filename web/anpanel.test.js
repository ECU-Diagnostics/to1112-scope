// node web/anpanel.test.js — AnPanel continuous CAN decode on a real OscStream.Store (DOM stubbed; needs analysis/*, loaded via import())
'use strict';
let fails = 0, passes = 0;
function check(name, cond, info) {
  if (cond) { passes++; console.log('  ok   ' + name + (info ? '  (' + info + ')' : '')); }
  else { fails++; console.log('  FAIL ' + name + (info ? '  (' + info + ')' : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- DOM stubs
const els = {};
function el(id) {
  return els[id] || (els[id] = { id, value: '', hidden: false, innerHTML: '', textContent: '', style: {}, type: 'text', scrollTop: 0, clientHeight: 100, scrollHeight: 100,
    ls: {}, addEventListener(ev, fn) { this.ls[ev] = fn; } });
}
global.window = globalThis;
global.document = { getElementById: el, querySelectorAll: () => [], createElement: () => ({ click() {}, remove() {} }), body: { appendChild() {} } };
const mem = { 'to1112.decode': JSON.stringify({ proto: 'can', canSrc: 'h', canRate: 0 }) };
global.localStorage = { getItem: (k) => (k in mem ? mem[k] : null), setItem: (k, v) => { mem[k] = String(v); } };
require('./anpanel.js');
const OS = require('./stream.js');

// ---- CAN bus bits -> stream codes (1 MS/s, 250 kbit/s = 4 samples per bit)
function crcRef(bits) { let r = 0; for (const b of bits) { const top = (r >> 14) & 1; r = (r << 1) & 0x7FFF; if (top ^ b) r ^= 0x4599; } return r; }
const num = (v, k) => { const o = []; for (let i = k - 1; i >= 0; i--) o.push(Math.floor(v / 2 ** i) % 2); return o; };
function frameBits(f) {
  const b = [0];
  b.push(...num(f.id, 11), 0, 0, 0, ...num(f.data.length, 4));
  for (const d of f.data) b.push(...num(d, 8));
  b.push(...num(crcRef(b), 15));
  const out = []; let last = -1, run = 0;
  for (const x of b) { out.push(x); if (x === last) run++; else { last = x; run = 1; } if (run === 5) { out.push(x ^ 1); last = x ^ 1; run = 1; } }
  out.push(1, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1);
  return out;
}
const FR = [{ id: 0x123, data: [1, 2, 3, 4] }, { id: 0x7DF, data: [2, 1, 0] }, { id: 0x321, data: [0xAA, 0x55] }, { id: 0x100, data: [9] }];
const bits = new Array(40).fill(1);
for (let r = 0; r < 3; r++) for (const f of FR) { bits.push(...frameBits(f)); bits.push(...new Array(30).fill(1)); }
const spb = 4, N = bits.length * spb;
// H = 2.5 + dom/2, L = 2.5 - dom/2 (dominant 2 V diff): code = 128 + 25 V
const hc = new Uint8Array(N), lc = new Uint8Array(N);
for (let i = 0; i < N; i++) { const dom = bits[Math.floor(i / spb)] ? 0 : 2; hc[i] = Math.round(128 + 25 * (2.5 + dom / 2)); lc[i] = Math.round(128 + 25 * (2.5 - dom / 2)); }
const meta = { type: 'stream', seg: 1, from_index: 0, nch: 2, tdiv: 0.05, sr_nominal: 1e6, trig_pos: 0.5, ch: [{ zero: 128, cpd: 25, vdiv: 1 }, { zero: 128, cpd: 25, vdiv: 1 }] };
const store = new OS.Store(1 << 20, 2, 1 << 12); store.setMeta(meta);
let pushed = 0;
function push(to) { store.push({ seg: 1, index: pushed, n: to - pushed, nch: 2, flags: 0, srSrc: 1, sr: 1e6, tEnd: 0, d: [hc.slice(pushed, to), lc.slice(pushed, to)] }); pushed = to; }

let jumped = null, two = true, streamOn = true, presets = 0;
const host = { stream: () => (streamOn ? { store, fs: 1e6, two, end: store.head } : null), jump: (a, b) => { jumped = [a, b]; }, canPreset: () => { presets++; } };
let dat = { a: new Float32Array(100), b: new Float32Array(100), n: 100, two: true, fs: 1e6, xOf: (s) => s };

(async () => {
  AnPanel.init(() => dat, host);
  await sleep(300);                                              // lazy import of the decoders
  // data arrives in 3000-sample pieces, one panel tick (>150 ms apart) each
  while (pushed < N) { push(Math.min(N, pushed + 3000)); AnPanel.tick(); await sleep(160); }
  AnPanel.tick(); await sleep(160); AnPanel.tick();
  const html = el('canLog').innerHTML;
  const rows = (html.match(/class="decrow canrow/g) || []).length;
  check('log box visible in stream mode, window list hidden', el('canLogBox').hidden === false && el('decList').hidden === true);
  check('stream CAN: frames in the log (>= 11 of 12)', rows >= 11, rows + ' rows');
  check('ids present', ['123', '7DF', '321', '100'].every((s) => html.includes('>' + s + '</span>')));
  check('data bytes shown', html.includes('AA 55') && html.includes('01 02 03 04'));
  check('summary has bit rate', html.includes('250000 бит/с'), (html.match(/<div class="decsum">.*?<\/div>/) || [''])[0]);
  check('no samples-per-bit warning at 4 spb', !el('decHint').textContent.startsWith('мало точек'));
  // click row -> jump
  const m = /data-i0="(\d+)" data-i1="(\d+)"/.exec(html);
  el('canLog').ls.click({ target: { closest: () => ({ dataset: { i0: m[1], i1: m[2] } }) } });
  check('click row -> host.jump(i0, i1)', jumped && jumped[0] === +m[1] && jumped[1] === +m[2] && jumped[1] > jumped[0]);
  // filter
  el('canFilter').value = '7DF'; el('canFilter').ls.input();
  const f = el('canLog').innerHTML;
  check('filter 7DF', (f.match(/canrow/g) || []).length === 3 && !f.includes('>123<'), (f.match(/canrow/g) || []).length + ' rows');
  // fixed 500 kbit/s at 1 MS/s = 2 samples per bit -> the exact warning text
  el('decCanRate').value = '500000'; el('decCanRate').ls.change();
  await sleep(160); AnPanel.tick();
  check('2 samples/bit -> warning in the hint', el('decHint').textContent === 'мало точек на бит — используйте режим кадров или снизьте скорость', el('decHint').textContent);
  // frame mode, both wires at 8 MS/s (16 samples per bit at 500k): physics box, once per capture
  el('decCanRate').value = '0'; el('decCanRate').ls.change();
  el('canPreset').ls.click();
  check('preset -> host.canPreset + diff source', presets === 1 && el('decCanSrc').value === 'diff');
  streamOn = false;
  const fb = new Array(200).fill(1); fb.push(...frameBits(FR[0]), ...new Array(40).fill(1));
  const fn = fb.length * 16, fa = new Float32Array(fn), fl = new Float32Array(fn);
  for (let i = 0; i < fn; i++) { const dom = fb[Math.floor(i / 16)] ? 0 : 1; fa[i] = 2.5 + dom; fl[i] = 2.5 - dom; }
  const key = {};
  dat = { a: fa, b: fl, n: fn, two: true, fs: 8e6, xOf: (s) => s, frame: true, key };
  await sleep(160); AnPanel.tick(); await sleep(160); AnPanel.tick();
  const ph = el('canPhys').innerHTML;
  check('frame mode: physics verdicts', ph.includes('доминант H−L = 2.00') && ph.includes('1 кадров осц.') && ph.includes('ph ok'), ph.slice(0, 300));
  check('frame mode: ID row', ph.includes('<td>123</td><td>1</td>'), ph.slice(-400));
  dat = Object.assign({}, dat, { key: {} }); await sleep(160); AnPanel.tick();
  check('new capture accumulates', el('canPhys').innerHTML.includes('2 кадров осц.') && el('canPhys').innerHTML.includes('<td>123</td><td>2</td>'));
  dat = Object.assign({}, dat, { two: false, key: {} }); await sleep(160); AnPanel.tick();
  check('one channel -> hint', el('canPhys').innerHTML.includes('нужны оба канала'));
  // proto switched away -> log box hidden
  el('decProto').value = 'uart'; el('decProto').ls.change();
  check('proto != CAN hides the log', el('canLogBox').hidden === true);
  console.log(passes + ' passed, ' + fails + ' failed');
  if (fails) process.exit(1);
  process.exit(0);
})();
