import { Wave } from './common.js';
import { decodeUart } from './uart.js';
import { decodeI2c } from './i2c.js';
import { decodeSpi } from './spi.js';
import { decodeOneWire, crc8Dallas } from './onewire.js';
import { decodeLin, linPidParity, linChecksum } from './lin.js';
import { check, near, done, reseed, render, totalLen } from '../testutil.js';
reseed(21);
const fs = 1.25e6;

// ---------- UART
function uartSegs(bytes, baud, o = {}) {
  const T = fs / baud, bits = o.bits || 8, segs = [], H = o.hi === undefined ? 3.3 : o.hi, L = 0;
  const lv = (b) => (b ^ (o.invert ? 1 : 0)) ? H : L;
  segs.push([lv(1), T * 3]);
  bytes.forEach((v, bi) => {
    const bb = [0]; let ones = 0;
    for (let k = 0; k < bits; k++) { const b = (v >> k) & 1; bb.push(b); ones += b; }
    if (o.parity) { let p = o.parity === 'even' ? ones & 1 : (ones & 1) ^ 1; if (o.badParity === bi) p ^= 1; bb.push(p); }
    bb.push(1); if (o.stop2) bb.push(1);
    for (const b of bb) segs.push([lv(b), T]);
    segs.push([lv(1), T * (o.gap || 0.5)]);
  });
  segs.push([lv(1), T * 3]); return segs;
}
{
  const bytes = [0x48, 0x69, 0x21, 0xA5, 0x00, 0xFF], segs = uartSegs(bytes, 115200);
  const n = totalLen(segs), x = render(segs, n, 2, 0.05);
  const r = decodeUart(x, n, { fs });                       // auto baud
  check('uart auto baud 115200', r.baud === 115200, r.baud);
  check('uart bytes (8N1)', JSON.stringify(r.bytes) === JSON.stringify(bytes), JSON.stringify(r.bytes));
  check('uart annotation time', near(r.annotations[1].s0, 3 * fs / 115200 + 1 * (10.5 * fs / 115200) , 3), r.annotations[1].s0.toFixed(1));
  check('uart text', r.annotations[0].text === "0x48 'H'");
}
{
  const bytes = [0x31, 0x7F, 0x00, 0x55], segs = uartSegs(bytes, 9600, { bits: 7, parity: 'odd', badParity: 2, stop2: true });
  const n = totalLen(segs), x = render(segs, n, 2, 0.05);
  const r = decodeUart(x, n, { fs, baud: 9600, bits: 7, parity: 'odd', stop: 2 });
  check('uart 7O2 values', JSON.stringify(r.bytes) === JSON.stringify(bytes), JSON.stringify(r.bytes));
  check('uart parity error flagged only on #2', r.annotations.map(a => a.error).join() === ',,parity,', r.annotations.map(a => a.error).join());
}
{
  const bytes = [0x5A, 0xC3, 0x01], segs = uartSegs(bytes, 38400, { invert: true, hi: 5 });
  const n = totalLen(segs), x = render(segs, n, 2, 0.1);
  const r = decodeUart(x, n, { fs, invert: true });
  check('uart inverted + auto 38400', r.baud === 38400 && JSON.stringify(r.bytes) === JSON.stringify(bytes), r.baud + ' ' + JSON.stringify(r.bytes));
  const r9 = decodeUart(x, n, { fs, invert: true, bits: 9 });   // wrong config must not crash
  check('uart wrong config no crash', Array.isArray(r9.annotations));
}
{ // framing error: stop bit low
  const T = fs / 9600, segs = [[3.3, T * 3], [0, T], ...[1, 0, 1, 0, 1, 0, 1, 0].map(b => [b ? 3.3 : 0, T]), [0, T], [3.3, T * 3]];
  const n = totalLen(segs), x = render(segs, n, 1);
  const r = decodeUart(x, n, { fs, baud: 9600 }); check('uart framing error', r.annotations.length === 1 && r.annotations[0].error === 'framing');
}

// ---------- I2C
function i2cSegs(events, q) {   // events: 'S','Sr','P', {byte, ack} ; returns [scl,sda] seg lists
  const scl = [], sda = []; let sc = 1, sd = 1;
  const put = (a, b, d) => { scl.push([a ? 3.3 : 0, d]); sda.push([b ? 3.3 : 0, d]); sc = a; sd = b; };
  put(1, 1, q * 4);
  for (const e of events) {
    if (e === 'S' || e === 'Sr') { if (e === 'Sr') { put(0, 1, q); put(1, 1, q); } put(1, 0, q * 2); put(0, 0, q); }
    else if (e === 'P') { put(0, 0, q); put(1, 0, q); put(1, 1, q * 4); }
    else {
      const bits = []; for (let k = 7; k >= 0; k--) bits.push((e.byte >> k) & 1); bits.push(e.ack ? 0 : 1);
      for (const b of bits) { put(0, b, q); put(1, b, q * 2); put(0, b, q); }
    }
  }
  return [scl, sda];
}
{
  const q = 3, ev = ['S', { byte: 0xA0, ack: 1 }, { byte: 0x12, ack: 1 }, { byte: 0x34, ack: 0 }, 'Sr', { byte: 0xA1, ack: 1 }, { byte: 0xAB, ack: 0 }, 'P'];
  const [a, b] = i2cSegs(ev, q), n = totalLen(a) + 20, scl = render(a, n, 1, 0.03), sda = render(b, n, 1, 0.03);
  const r = decodeI2c(scl, sda, n, { fs });
  const types = r.annotations.map(a => a.type).join(',');
  check('i2c sequence', types === 'start,address,ack,data,ack,data,ack,repeated start,address,ack,data,ack,stop', types);
  check('i2c transfers', r.transfers.length === 2 && r.transfers[0].addr === 0x50 && r.transfers[0].rw === 0 && JSON.stringify(r.transfers[0].data) === '[18,52]' && r.transfers[1].rw === 1 && r.transfers[1].data[0] === 0xAB);
  check('i2c ack flags', r.annotations.filter(a => a.type === 'ack').map(a => a.text).join() === 'ACK,ACK,NACK,ACK,NACK', r.annotations.filter(a => a.type === 'ack').map(a => a.text).join());
  check('i2c address text', r.annotations[1].text === '0x50 W', r.annotations[1].text);
}
{ // address NACK flagged
  const [a, b] = i2cSegs(['S', { byte: 0x92, ack: 0 }, 'P'], 3), n = totalLen(a) + 10;
  const r = decodeI2c(render(a, n), render(b, n), n, { fs }); check('i2c missing device error', r.annotations.some(x => x.type === 'address' && x.error));
}

// ---------- SPI
function spiSegs(words, bits, mode, q) {
  const cpol = mode >> 1, cpha = mode & 1, clk = [], mosi = [], miso = [], cs = [];
  const put = (c, m, s, c_, d) => { clk.push([c ? 3.3 : 0, d]); mosi.push([m ? 3.3 : 0, d]); miso.push([s ? 3.3 : 0, d]); cs.push([c_ ? 3.3 : 0, d]); };
  put(cpol, 0, 0, 1, q * 4);
  for (const [wm, wi] of words) {
    put(cpol, 0, 0, 0, q * 2);
    for (let k = bits - 1; k >= 0; k--) {
      const m = (wm >> k) & 1, s = (wi >> k) & 1;
      if (cpha === 0) { put(cpol, m, s, 0, q * 2); put(!cpol, m, s, 0, q * 2); }   // data valid before first edge; sample on first edge
      else { put(cpol, 0, 0, 0, q); put(!cpol, m, s, 0, q * 2); put(cpol, m, s, 0, q); }
    }
    put(cpol, 0, 0, 0, q * 2); put(cpol, 0, 0, 1, q * 4);
  }
  return { clk, mosi, miso, cs };
}
for (const mode of [0, 1, 2, 3]) {
  const words = [[0xA5, 0x5A], [0x3C, 0xC3], [0x01, 0xFE]], s = spiSegs(words, 8, mode, 4), n = totalLen(s.clk) + 10;
  const ch = { clk: render(s.clk, n, 1, 0.02), mosi: render(s.mosi, n, 1, 0.02), miso: render(s.miso, n, 1, 0.02), cs: render(s.cs, n, 1, 0.02) };
  const r = decodeSpi(ch, n, { fs, cpol: mode >> 1, cpha: mode & 1 });
  check('spi mode ' + mode + ' mosi', JSON.stringify(r.mosi) === '[165,60,1]', JSON.stringify(r.mosi));
  check('spi mode ' + mode + ' miso', JSON.stringify(r.miso) === '[90,195,254]', JSON.stringify(r.miso));
}
{ // 16-bit LSB-first, no CS (gap-based)
  const s = spiSegs([[0x1234, 0]], 16, 0, 4), n = totalLen(s.clk) + 10;
  // reverse bits order on the wire = LSB first: build by sending reversed word MSB-first
  const rev = (v) => { let r = 0; for (let k = 0; k < 16; k++) r |= ((v >> k) & 1) << (15 - k); return r; };
  const s2 = spiSegs([[rev(0x1234), 0]], 16, 0, 4);
  const r = decodeSpi({ clk: render(s2.clk, n), mosi: render(s2.mosi, n) }, n, { fs, bits: 16, msbFirst: false });
  check('spi 16-bit LSB-first without CS', r.mosi[0] === 0x1234, r.mosi[0] && r.mosi[0].toString(16));
}

// ---------- 1-Wire
{
  const us = fs / 1e6, segs = [[1, 100 * us]];
  const low = (d) => segs.push([0, d * us]), high = (d) => segs.push([1, d * us]);
  const sendBit = (b) => { if (b) { low(6); high(74); } else { low(65); high(15); } };
  const sendByte = (v) => { for (let k = 0; k < 8; k++) sendBit((v >> k) & 1); };
  const reset = () => { low(480); high(30); low(120); high(300); };
  const rom = [0x28, 0xFF, 0x64, 0x1E, 0x0D, 0x00, 0x00]; rom.push(crc8Dallas(rom));
  reset(); sendByte(0x33); for (const b of rom) sendByte(b);
  reset(); sendByte(0xCC); sendByte(0x44); sendByte(0xBE);
  const n = totalLen(segs) + 100, x = render(segs, n, 2, 0.02);
  const r = decodeOneWire(x, n, { fs });
  const types = r.annotations.map(a => a.type);
  check('1wire resets+presence', types.filter(t => t === 'reset').length === 2 && types.filter(t => t === 'presence').length === 2);
  check('1wire bytes', JSON.stringify(r.bytes) === JSON.stringify([0x33, ...rom, 0xCC, 0x44, 0xBE]), r.bytes.map(b => b.toString(16)).join(' '));
  check('1wire rom cmds', r.annotations.filter(a => a.type === 'rom-command').map(a => a.text).join() === 'READ ROM,SKIP ROM');
  check('1wire ROM crc ok', r.roms.length === 1 && r.roms[0].crcOk && r.annotations.filter(a => a.type === 'function').map(a => a.text).join() === 'CONVERT T,READ SCRATCHPAD');
  check('crc8 known value (Maxim app note 27 example 02 1C B8 01 00 00 00 -> A2)', crc8Dallas([0x02, 0x1C, 0xB8, 0x01, 0, 0, 0]) === 0xA2, crc8Dallas([0x02, 0x1C, 0xB8, 0x01, 0, 0, 0]).toString(16));
}

// ---------- LIN
{
  check('LIN PID parity (id 0x3C -> 0x3C, id 0x10 -> 0x50)', linPidParity(0x3C) === 0x3C && linPidParity(0x10) === 0x50, linPidParity(0x10).toString(16));
  const baud = 19200, T = fs / baud, segs = [[1, T * 5], [0, T * 13], [1, T * 1.5]];
  const byte = (v) => { segs.push([0, T]); for (let k = 0; k < 8; k++) segs.push([(v >> k) & 1 ? 1 : 0, T]); segs.push([1, T * 1.4]); };
  const id = 0x10, pid = linPidParity(id), data = [0x11, 0x22, 0xFE];
  byte(0x55); byte(pid); data.forEach(byte); byte(linChecksum(data, pid, true));
  segs.push([1, T * 8]);
  // second frame: classic checksum on diagnostic id 0x3C
  segs.push([0, T * 14], [1, T]); byte(0x55); byte(linPidParity(0x3C)); [1, 2].forEach(byte); byte(linChecksum([1, 2], 0, false)); segs.push([1, T * 6]);
  const n = totalLen(segs), x = render(segs.map(([l, d]) => [l ? 12 : 0, d]), n, 2, 0.1);
  const r = decodeLin(x, n, { fs });
  check('lin 2 frames found', r.frames.length === 2, r.frames.length);
  const f = r.frames[0];
  check('lin frame 1', f && f.id === id && f.pidOk && JSON.stringify(f.data) === '[17,34,254]' && f.csOk && f.enhanced && near(f.baud, 19200, 200), JSON.stringify(f));
  check('lin frame 2 classic', r.frames[1] && r.frames[1].id === 0x3C && r.frames[1].csOk, JSON.stringify(r.frames[1]));
  check('lin annotation types', r.annotations.slice(0, 4).map(a => a.type).join() === 'break,sync,id,data');
  const bad = decodeLin(x, n, { fs, baud: 19200 }); check('lin with fixed baud', bad.frames.length === 2);
}
// ---------- robustness fixes (host review 27.10)
{ // SPI without CS: a runt clock glitch in the leading idle must not shrink the frame gap
  const s = spiSegs([[0xA5, 0]], 8, 0, 4), n = totalLen(s.clk, 200) + 10;
  const clk = render(s.clk, n, 1, 0, 200, 0), mosi = render(s.mosi, n, 1, 0, 200, 0); clk[10] = 3.3;
  const r = decodeSpi({ clk, mosi }, n, { fs });
  check('spi glitch-robust gap', r.mosi.join() === '165', r.mosi.join());
}
{ // SPI honours invert / threshold
  const s = spiSegs([[0xA5, 0]], 8, 0, 4), n = totalLen(s.clk) + 10, ch = { clk: render(s.clk, n), mosi: render(s.mosi, n), cs: render(s.cs, n) };
  check('spi invert', decodeSpi(ch, n, { fs, invert: true }).mosi[0] === 0x5A);
  check('spi explicit threshold', decodeSpi(ch, n, { fs, thresholdMosi: 100 }).mosi[0] === 0, 'all-low data');
}
{ // SPI clock too fast for fs
  const s = spiSegs([[0xA5, 0]], 8, 0, 0.5), n = totalLen(s.clk) + 10;
  const r = decodeSpi({ clk: render(s.clk, n, 0.5), mosi: render(s.mosi, n, 0.5) }, n, { fs });
  check('spi too-fast clock flagged', !!r.error && r.mosi.length === 0, r.error);
}
{ // UART: one glitch must not wreck auto-baud
  const bytes = [0x55, 0x48, 0x69, 0x21], segs = uartSegs(bytes, 9600), n = totalLen(segs), x = render(segs, n, 2, 0.05);
  const k = Math.floor(1.5 * fs / 9600); x[k] = 0;                      // 1-sample dip in the idle level
  const r = decodeUart(x, n, { fs });
  check('uart auto baud with glitch', r.baud === 9600 && JSON.stringify(r.bytes) === JSON.stringify(bytes), r.baud + ' ' + JSON.stringify(r.bytes));
}
{ // UART: too few samples per bit
  const f2 = 3e5, T = f2 / 115200, segs = [[3.3, T * 3], [0, T], [3.3, T * 3], [0, T], [3.3, T * 3]], n = totalLen(segs), x = render(segs, n, 0.2);
  const r = decodeUart(x, n, { fs: f2 }); check('uart spb guard', !!r.error && r.bytes.length === 0, r.error);
}
{ // flat noise is not decoded
  const n = 5000, x = render([[1.0, n]], n, 1, 0.01);
  check('uart flat noise ignored', decodeUart(x, n, { fs, baud: 9600 }).annotations.length === 0);
  const wv = new Wave(x, n, {}); check('wave flat noise no edges', wv.ne === 0 && wv.flat);
}
{ // I2C 10-bit: write addr, Sr, read with hi byte only
  const ev = ['S', { byte: 0xF4, ack: 1 }, { byte: 0xA5, ack: 1 }, { byte: 0x10, ack: 1 }, 'Sr', { byte: 0xF5, ack: 1 }, { byte: 0x77, ack: 0 }, 'P'];
  const [a, b] = i2cSegs(ev, 3), n = totalLen(a) + 20, r = decodeI2c(render(a, n, 1, 0.03), render(b, n, 1, 0.03), n, { fs });
  check('i2c 10-bit write addr', r.transfers[0].addr === 0x2A5 && r.transfers[0].data.join() === '16', JSON.stringify(r.transfers[0]));
  check('i2c 10-bit read after Sr', r.transfers[1].addr === 0x2A5 && r.transfers[1].rw === 1 && r.transfers[1].data.join() === '119', JSON.stringify(r.transfers[1]));
  const [a2, b2] = i2cSegs(['S', { byte: 0xF4, ack: 1 }, { byte: 0xA5, ack: 0 }, 'P'], 3), n2 = totalLen(a2) + 10;
  const r2 = decodeI2c(render(a2, n2), render(b2, n2), n2, { fs });
  check('i2c 10-bit low-byte NACK flagged', r2.annotations.some(x => x.type === 'address' && x.error && x.value === 0xA5));
}

// ---------- quiet K-Line / LIN (the active level is < 1 % of the record) and diagnostic checksum
{
  const ub = (b) => { const o = [0]; for (let i = 0; i < 8; i++) o.push((b >> i) & 1); o.push(1); return o; };
  const baud = 10400, spb = fs / baud, bytes = [0x81, 0x13, 0xF1, 0x01, 0x00, 0x86], bits = []; bytes.forEach(b => bits.push(...ub(b)));
  const segs = [[12, 0.4 * fs], ...bits.map(b => [b ? 12 : 0.3, spb]), [12, 1000]], n = totalLen(segs), x = render(segs, n, 1, 0.05);
  for (const o of [{ fs, baud }, { fs }]) {
    const r = decodeUart(x, n, o);
    check('K-Line 10400 after 400 ms silence' + (o.baud ? '' : ' (auto baud)'), r.bytes.length === 6 && r.bytes.join() === bytes.join(), r.bytes.length + ' bytes');
  }
  const bl = [...Array(13).fill(0), 1, ...ub(0x55), ...ub(linPidParity(0x10)), ...ub(1), ...ub(linChecksum([1], linPidParity(0x10), true))];
  const s2 = [[12, 0.2 * fs], ...bl.map(b => [b ? 12 : 0.3, fs / 19200]), [12, 1000]], n2 = totalLen(s2), x2 = render(s2, n2, 1, 0.05);
  const r2 = decodeLin(x2, n2, { fs }); check('LIN after 200 ms silence', r2.frames.length === 1 && r2.frames[0].csOk && r2.frames[0].id === 0x10, r2.frames.length);
  const pid = linPidParity(0x3C), s3 = [[1, fs / 19200 * 5], [0, fs / 19200 * 13], [1, fs / 19200]];
  const T = fs / 19200, by = (v) => { s3.push([0, T]); for (let k = 0; k < 8; k++) s3.push([(v >> k) & 1 ? 1 : 0, T]); s3.push([1, T * 1.4]); };
  by(0x55); by(pid); by(1); by(2); by(linChecksum([1, 2], pid, true)); s3.push([1, T * 6]);
  const n3 = totalLen(s3), r3 = decodeLin(render(s3.map(([l, d]) => [l ? 12 : 0, d]), n3, 2, 0.1), n3, { fs });
  check('LIN 0x3C with enhanced checksum is a checksum error', r3.frames.length === 1 && r3.frames[0].csOk === false && r3.frames[0].enhanced === false, JSON.stringify(r3.frames[0]));
}

done();
