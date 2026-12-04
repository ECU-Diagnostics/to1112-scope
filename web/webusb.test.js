// node web/webusb.test.js  - tests for tmc_webusb / hostphys / transport_webusb with a fake USBDevice
'use strict';
const assert = require('assert');
const HP = require('./hostphys.js');
const { TmcWebUsb, TmcError, buildOut } = require('./tmc_webusb.js');
const WebUsbTransport = require('./transport_webusb.js');

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('ok   ' + name); }
  catch (e) { console.log('FAIL ' + name + '\n' + (e.stack || e)); process.exitCode = 1; }
}

/** Fake USBDevice emulating the daemon behind a USB-TMC bulk pipe. */
class FakeDev {
  constructor(o) {
    o = o || {};
    this.vendorId = 0x101f; this.productId = 0x101e; this.opened = false;
    this.configuration = { interfaces: [{ interfaceNumber: 0, alternates: [{ alternateSetting: 0, interfaceClass: 0xFE, interfaceSubclass: 3,
      endpoints: [{ endpointNumber: 1, direction: 'out', type: 'bulk', packetSize: 512 }, { endpointNumber: 2, direction: 'in', type: 'bulk', packetSize: 512 }] }] }] };
    this.log = []; this.regs = {}; this.word = 0; this.seq = 0; this.out = []; this.inq = []; this.pending = null;
    this.failFirstIn = o.failFirstIn || 0; this.hangIn = !!o.hangIn; this.cleared = 0; this.ctl = [];
    this.legacy = !!o.legacy; this.noBatch = !!o.noBatch; this.flags = o.flags == null ? 1 : o.flags;
    this.frameFn = o.frameFn || ((n) => { const a = new Uint8Array(n * 2); a.fill(174, 0, n); a.fill(82, n); return a; });
    this.npts = o.npts || 4000;
    this.gadget = !!o.gadget;                          // like the real gadget: pad to 4 bytes, no zero-length packet
  }
  async open() { this.opened = true; }
  async close() { this.opened = false; }
  async selectConfiguration() {}
  async claimInterface() {} async releaseInterface() {} async selectAlternateInterface() {}
  async clearHalt() { this.cleared++; }
  async controlTransferOut(s) { this.ctl.push(s.request); return { status: 'ok' }; }
  async controlTransferIn(s) { this.ctl.push(s.request); return { status: 'ok', data: new DataView(new Uint8Array([1, 0]).buffer) }; }
  async transferOut(ep, data) {
    const d = new Uint8Array(data.buffer ? data : data), dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
    assert.strictEqual(d[1] ^ d[2], 0xFF, 'bTagInverse');
    assert.strictEqual(d[3], 0);
    if (d[0] === 1) {                                   // DEV_DEP_MSG_OUT
      assert.strictEqual(d.length % 4, 0, 'padded to 4');
      const sz = dv.getUint32(4, true); assert.strictEqual(d[8] & 1, 1, 'EOM');
      const cmd = new TextDecoder().decode(d.subarray(12, 12 + sz)).replace(/\n$/, '');
      this.log.push(cmd);
      this.pending = this.reply(cmd);
    } else if (d[0] === 2) {                            // REQUEST_DEV_DEP_MSG_IN
      const maxlen = dv.getUint32(4, true);
      assert.ok(this.pending, 'request without command');
      const n = Math.min(maxlen, this.pending.length), eom = n === this.pending.length;
      const h = new Uint8Array(this.gadget ? (12 + n + 3) & ~3 : 12 + n), hv = new DataView(h.buffer);
      h[0] = 2; h[1] = d[1]; h[2] = d[2]; hv.setUint32(4, n, true); h[8] = eom ? 1 : 0;
      h.set(this.pending.subarray(0, n), 12);
      this.pending = this.pending.subarray(n);
      this.inq.push(h);
    } else throw new Error('bad msg id ' + d[0]);
    return { status: 'ok', bytesWritten: d.length };
  }
  async transferIn(ep, len) {
    if (this.hangIn) return new Promise(() => {});
    if (this.failFirstIn > 0) { this.failFirstIn--; this.inq.length = 0; return { status: 'stall' }; }
    const h = this.inq[0]; assert.ok(h, 'nothing to read');
    if (this.gadget && len > h.length && h.length % 512 === 0) return new Promise(() => {});   // waits for a ZLP
    const n = Math.min(len, h.length); const part = h.slice(0, n);
    if (n === h.length) this.inq.shift(); else this.inq[0] = h.subarray(n);
    return { status: 'ok', data: new DataView(part.buffer) };
  }
  reply(cmd) {
    const te = new TextEncoder();
    if (cmd === 'F?') {
      const n = this.npts, px = this.frameFn(n);
      if (this.legacy) return px.subarray(0, 8000);
      const f = new Uint8Array(16 + 2 * n), dv = new DataView(f.buffer);
      f.set(te.encode('TO12')); dv.setUint32(4, ++this.seq, true); dv.setUint16(8, n, true); f[10] = this.flags; f[11] = 2;
      f.set(px, 16); return f;
    }
    if (cmd[0] === 'B') {
      if (this.noBatch) return te.encode('ERR');
      for (const op of cmd.slice(2).split(';')) this.exec(op); return te.encode('OK');
    }
    if (cmd === 'Q') return te.encode('BYE');
    if (cmd[0] === 'Z') return new Uint8Array(+cmd.slice(2)).fill(0x5A);
    if (cmd[0] === 'R') return te.encode((this.regs[cmd.slice(2).trim()] || '0000'));
    this.exec(cmd); return te.encode('OK');
  }
  exec(op) {
    const p = op.split(' ');
    if (p[0] === 'W') this.regs[p[1]] = p[2];
    else if (p[0] === 'S') this.word = parseInt(p[1], 16);
    this.log.push('exec ' + op);
  }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // ---------------------------------------------------------------- tmc
  await test('buildOut header + padding', () => {
    const m = buildOut(7, new TextEncoder().encode('R 0d\n'));
    assert.deepStrictEqual(Array.from(m.subarray(0, 12)), [1, 7, 0xF8, 0, 5, 0, 0, 0, 1, 0, 0, 0]);
    assert.strictEqual(m.length, 20);
  });
  await test('ask short reply, tags cycle 1..254', async () => {
    const d = new FakeDev(), t = new TmcWebUsb(d); await t.open();
    assert.strictEqual(new TextDecoder().decode(await t.ask('W 02 0002')), 'OK');
    for (let i = 0; i < 130; i++) await t.ask('R 02');
    assert.ok(t.tag >= 1 && t.tag <= 254);
  });
  await test('F? 8016-byte reply over several maxlen chunks', async () => {
    const d = new FakeDev(), t = new TmcWebUsb(d); await t.open();
    const r = await t.ask('F?', { maxlen: 16384 });
    assert.strictEqual(r.length, 16 + 8000); assert.strictEqual(r[0], 0x54);
    const r2 = await t.ask('F?', { maxlen: 4096 });          // forces continuation requests
    assert.strictEqual(r2.length, 8016);
  });
  await test('stall on bulk-in -> TmcError, recover runs, next ask works', async () => {
    const d = new FakeDev({ failFirstIn: 1 }), t = new TmcWebUsb(d); await t.open();
    const c0 = d.cleared;
    await assert.rejects(t.ask('R 02'), (e) => e instanceof TmcError && e.kind === 'stall');
    assert.ok(d.cleared > c0, 'clearHalt called');
    assert.ok(d.ctl.includes(3) && d.ctl.includes(5), 'abort + clear class requests sent');
    assert.strictEqual(new TextDecoder().decode(await t.ask('R 02')), '0000');
  });
  await test('replies ending on a 512-byte boundary do not wait for a zero-length packet', async () => {
    const d = new FakeDev({ gadget: true }), t = new TmcWebUsb(d); await t.open();
    for (const n of [500, 1522, 4594, 10228, 7, 2000]) {
      const r = await t.ask('Z ' + n, { maxlen: 16384, timeout: 200 });
      assert.strictEqual(r.length, n, 'reply of ' + n + ' bytes');
    }
  });
  await test('timeout on hung bulk-in', async () => {
    const d = new FakeDev({ hangIn: true }), t = new TmcWebUsb(d); await t.open();
    await assert.rejects(t.ask('R 02', { timeout: 60 }), (e) => e.kind === 'timeout');
  });

  // ------------------------------------------------------------ hostphys
  await test('timebase golden values from hwmap.py', () => {
    const t1 = HP.setTimebase(1e-3);
    assert.strictEqual(t1.sr, 400000);
    assert.deepStrictEqual(t1.ops, ['W 02 0271', 'W 03 0000', 'W 0d b078', 'W 0e 0009', 'W 0f 0000', 'W 10 9cf0', 'W 11 0009', 'W 12 0000']);
    assert.deepStrictEqual(HP.setTimebase(2e-4).ops, ['W 02 007d', 'W 03 0000', 'W 0d f018', 'W 0e 0001', 'W 0f 0000', 'W 10 ec30', 'W 11 0001', 'W 12 0000']);
    assert.deepStrictEqual(HP.timebaseForSr(1e3).ops, ['W 02 d090', 'W 03 0003', 'W 0d bb80', 'W 0e 0f23', 'W 0f 0000', 'W 10 3700', 'W 11 0f05', 'W 12 0000']);
  });
  await test('595 word: 1V DC = 0xB6B6, ranges, bw, AC', () => {
    assert.deepStrictEqual(HP.setVdiv([[10, 'DC', false], [10, 'DC', false]]), ['S 0000b6b6']);
    assert.strictEqual(HP.chanByte(10, 'DC', false), 0xB6);
    assert.strictEqual(HP.chanByte(10, 'AC', true), 0x10 | 0x08 | 6 | 0x80);
    assert.strictEqual(HP.chanByte(13, 'DC', false), 0x20 | 0x10 | 0 | 0x80);
    assert.strictEqual(HP.chanByte(0, 'DC', false), 0x20 | 0x10 | 4 | 0x40);
  });
  await test('snap / ladders / sample->volts / trigger level', () => {
    assert.strictEqual(HP.snap(0.3, HP.VDIVS), 0.2);
    assert.strictEqual(HP.TDIVS[0], 5e-9); assert.strictEqual(HP.TDIVS[HP.TDIVS.length - 1], 50);
    assert.strictEqual(HP.VDIVS.length, 14);
    const ch = { zero: 174, cpd: 32, vdiv: 1 };
    assert.strictEqual(HP.sampleToVolts(206, ch), 1); assert.strictEqual(HP.levelCode(0.5, ch), 190);
  });
  await test('applySet validation + probe/vdiv', () => {
    const st = HP.defaultState();
    HP.applySet(st, 'ch.0.probe', 10); assert.strictEqual(st.ch[0].vdiv, 10);
    HP.applySet(st, 'ch.0.vdiv', 3); assert.strictEqual(st.ch[0].vdiv, 2 * 10 > 3 ? 2 : 0);
    assert.throws(() => HP.applySet(st, 'ch.2.vdiv', 1)); assert.throws(() => HP.applySet(st, 'tdiv', -1));
    assert.throws(() => HP.applySet(st, 'run', 1)); HP.applySet(st, 'tdiv', 1.1e-3); assert.strictEqual(st.tdiv, 1e-3);
  });
  await test('buildCfg: groups, GND fake, CH2 range follows vdiv, roll', () => {
    const st = HP.defaultState(); st.ch[1].vdiv = 0.1; st.ch[0].coupling = 'GND';
    const cfg = HP.buildCfg(1, st, new HP.Calib(), HP.CAPS);
    assert.strictEqual(cfg.meta.sr, 2e6); assert.ok(cfg.meta.ch[0].sw_gnd);
    assert.strictEqual(cfg.meta.ch[1].range, '100mV'); assert.deepStrictEqual(cfg.groups.trigger, []);
    st.tdiv = 0.2; assert.ok(HP.buildCfg(2, st, new HP.Calib(), HP.CAPS).meta.roll);
  });
  await test('parseFrame TO12 / legacy / garbage', () => {
    const f = new Uint8Array(16 + 8); f.set([0x54, 0x4F, 0x31, 0x32]); new DataView(f.buffer).setUint32(4, 9, true);
    new DataView(f.buffer).setUint16(8, 4, true); f[10] = 3; f[11] = 2; f.set([1, 2, 3, 4, 5, 6, 7, 8], 16);
    const p = HP.parseFrame(f); assert.strictEqual(p.seq, 9); assert.deepStrictEqual(Array.from(p.data), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.strictEqual(HP.parseFrame(new Uint8Array(8000)).legacy, true); assert.strictEqual(HP.parseFrame(new Uint8Array(100)), null);
  });

  // ----------------------------------------------------------- transport
  function mk(devOpts, opts) {
    const d = new FakeDev(devOpts), msgs = [];
    const t = new WebUsbTransport((x) => msgs.push(x), Object.assign({ device: d }, opts));
    return { d, t, msgs, frames: () => msgs.filter((m) => m instanceof ArrayBuffer), texts: () => msgs.filter((m) => typeof m === 'string').map(JSON.parse) };
  }
  const dec = (ab) => { const L = new DataView(ab).getUint32(0, true); return { hdr: JSON.parse(new TextDecoder().decode(new Uint8Array(ab, 4, L))), data: new Uint8Array(ab, 4 + L) }; };

  await test('transport: frames follow API.md, config applied by batch, state sent', async () => {
    const x = mk(); x.t.start(); await wait(150);
    assert.ok(x.log === undefined);
    assert.ok(x.d.log.some((l) => l.startsWith('B W 02')), 'batch sent');
    assert.ok(x.d.log.filter((l) => l === 'F?').length >= 2);
    const f = dec(x.frames()[0]);
    assert.strictEqual(f.hdr.nch, 2); assert.strictEqual(f.hdr.npts, 4000); assert.strictEqual(f.hdr.sr, 2e6 / 1);
    assert.strictEqual(f.hdr.ch[0].zero, 174); assert.strictEqual(f.hdr.triggered, true); assert.strictEqual(f.data.length, 8000);
    assert.strictEqual(f.data[0], 174); assert.strictEqual(f.data[4000], 82);
    assert.ok(x.texts().some((m) => m.type === 'state' && m.state.tdiv === 2e-4));
    assert.ok(x.texts().some((m) => m.type === 'status' && m.usb === 'connected'));
    assert.strictEqual(x.d.word, 0x0000b6b6);
    await x.t.stop();
  });
  await test('transport: set tdiv/vdiv rewrites registers, ch.0 595 byte changes', async () => {
    const x = mk(); x.t.start(); await wait(60);
    x.t.handle(JSON.stringify({ cmd: 'set', path: 'tdiv', value: 1e-3 }));
    x.t.handle(JSON.stringify({ cmd: 'set', path: 'ch.0.vdiv', value: 0.1 })); await wait(100);
    assert.strictEqual(x.d.regs['02'], '0271'); assert.strictEqual(x.d.word & 0xFF, HP.chanByte(7, 'DC', false));
    assert.strictEqual(x.d.word >> 8, 0xB6);
    const last = dec(x.frames().pop()).hdr; assert.strictEqual(last.tdiv, 1e-3); assert.strictEqual(last.sr, 4e5);
    await x.t.stop();
  });
  await test('transport: bad command -> error message; stop -> no more F?', async () => {
    const x = mk(); x.t.start(); await wait(40);
    x.t.handle('{"cmd":"set","path":"nope","value":1}'); x.t.handle('not json');
    assert.strictEqual(x.texts().filter((m) => m.type === 'error').length, 2);
    x.t.handle('{"cmd":"stop"}'); await wait(350); const n = x.d.log.filter((l) => l === 'F?').length;
    await wait(300); assert.strictEqual(x.d.log.filter((l) => l === 'F?').length, n);
    await x.t.stop();
  });
  await test('transport: normal mode drops untriggered frames; single stops after one', async () => {
    const x = mk({ flags: 2 }); x.t.start(); await wait(60);
    const n0 = x.frames().length; assert.ok(n0 > 0, 'auto passes');
    x.t.handle('{"cmd":"set","path":"trig.mode","value":"normal"}'); await wait(60);
    const n1 = x.frames().length; await wait(60); assert.strictEqual(x.frames().length, n1, 'dropped');
    x.d.flags = 1; await wait(60); assert.ok(x.frames().length > n1);
    x.t.handle('{"cmd":"single"}'); await wait(100);
    const n2 = x.frames().length; await wait(300);
    assert.strictEqual(x.frames().length, n2); assert.strictEqual(x.texts().pop().state.run, false);
    await x.t.stop();
  });
  await test('transport: raw command, legacy daemon, batch fallback', async () => {
    const x = mk({ legacy: true, noBatch: true }); x.t.start(); await wait(100);
    x.t.handle('{"cmd":"raw","c":"R 0d"}'); await wait(60);
    const r = x.texts().find((m) => m.type === 'raw'); assert.deepStrictEqual([r.c, r.r], ['R 0d', 'f018']);
    assert.ok(x.d.log.some((l) => l === 'W 02 0002' || l.startsWith('W 02')), 'single ops after batch rejected');
    assert.strictEqual(dec(x.frames()[0]).hdr.seq, 0); assert.strictEqual(dec(x.frames()[1]).hdr.seq, 1);
    assert.ok(x.texts().some((m) => m.daemon && /legacy/.test(m.daemon)));
    await x.t.stop();
  });
  await test('transport: USB error -> disconnected status -> reconnect', async () => {
    const x = mk({ failFirstIn: 1 }); x.t.start(); await wait(80);
    assert.ok(x.texts().some((m) => m.type === 'status' && m.usb === 'disconnected'));
    await wait(1100); assert.ok(x.frames().length > 0, 'recovered'); await x.t.stop();
  });
  await test('transport: roll mode emits minmax packets', async () => {
    const x = mk({ frameFn: (n) => { const a = new Uint8Array(2 * n); for (let i = 0; i < n; i++) { a[i] = 100 + (i % 50); a[n + i] = 50; } return a; } });
    x.t.start(); x.t.handle('{"cmd":"set","path":"tdiv","value":0.2}'); await wait(300);
    const f = dec(x.frames().pop()); assert.strictEqual(f.hdr.roll, true); assert.strictEqual(f.hdr.roll_fmt, 'minmax');
    assert.strictEqual(f.data.length, f.hdr.npts * 2); assert.ok(f.data[0] <= f.data[1]);
    await x.t.stop();
  });
  await test('transport: calib_zero uses last frame mean; socketLike', async () => {
    const x = mk(); x.t.start(); await wait(60);
    x.t.handle('{"cmd":"calib_zero","ch":1}'); const c = x.texts().find((m) => m.type === 'calib');
    assert.strictEqual(c.calib.ch[1]['1V'].zero, 82); await x.t.stop();
    const d = new FakeDev(), got = []; const t = new WebUsbTransport(() => {}, { device: d });
    const s = t.socketLike(); s.onmessage = (e) => got.push(e.data); await wait(100); s.send('{"cmd":"get_state"}');
    assert.ok(got.some((g) => typeof g === 'string') && got.some((g) => g instanceof ArrayBuffer)); s.close();
  });

  console.log(passed + ' passed' + (process.exitCode ? ' (with failures)' : ''));
})();
