/*
 * tmc_webusb.js - USB-TMC (class 0xFE / sub 0x03) host over WebUSB, port of server/tmc.py.
 * Browser: global `TmcWebUsb`.  Node: module.exports = {TmcWebUsb, ...}.
 *
 * Bulk framing (12-byte header, little endian):
 *   DEV_DEP_MSG_OUT        : [1, tag, ~tag, 0, u32 size, attr(1=EOM), 0,0,0] + data, padded to 4
 *   REQUEST_DEV_DEP_MSG_IN : [2, tag, ~tag, 0, u32 maxlen, attr(0), termchar 0, 0,0]
 *   reply on bulk-IN       : [2, tag, ~tag, 0, u32 size, attr(bit0 EOM), 0,0] + data
 * bTag cycles 1..254 (same as tmc.py).  Commands are serialised (one in flight).
 * WebUSB has no transfer timeout: we race with a timer and, on timeout/error, run
 * recover() (INITIATE_ABORT_BULK_IN + INITIATE_CLEAR best effort, then clearHalt).
 */
(function (root, factory) {
  const m = factory();
  if (typeof module === 'object' && module.exports) module.exports = m;
  else { root.TmcWebUsb = m.TmcWebUsb; root.TmcWebUsbLib = m; }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const VID = 0x101f, PID = 0x101e;
  const MSG_OUT = 1, MSG_REQ_IN = 2;
  const REQ_INITIATE_ABORT_BULK_OUT = 1, REQ_CHECK_ABORT_BULK_OUT = 2,
        REQ_INITIATE_ABORT_BULK_IN = 3, REQ_CHECK_ABORT_BULK_IN = 4,
        REQ_INITIATE_CLEAR = 5, REQ_CHECK_CLEAR = 6;
  const te = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

  class TmcError extends Error {
    constructor(msg, kind) { super(msg); this.name = 'TmcError'; this.kind = kind || 'error'; }
  }

  function buildOut(tag, data) {
    const pad = (4 - (data.length % 4)) % 4;
    const m = new Uint8Array(12 + data.length + pad), dv = new DataView(m.buffer);
    m[0] = MSG_OUT; m[1] = tag; m[2] = 0xFF ^ tag; m[3] = 0;
    dv.setUint32(4, data.length, true);
    m[8] = 1;                       // EOM
    m.set(data, 12);
    return m;
  }
  function buildReq(tag, maxlen) {
    const m = new Uint8Array(12), dv = new DataView(m.buffer);
    m[0] = MSG_REQ_IN; m[1] = tag; m[2] = 0xFF ^ tag;
    dv.setUint32(4, maxlen, true);
    return m;
  }

  function withTimeout(p, ms, what) {
    let t;
    const to = new Promise((_, rej) => { t = setTimeout(() => rej(new TmcError(what + ' timeout ' + ms + ' ms', 'timeout')), ms); });
    return Promise.race([p, to]).finally(() => clearTimeout(t));
  }

  /** find USB-TMC interface + bulk endpoints in a WebUSB device configuration */
  function findTmc(dev) {
    const cfg = dev.configuration;
    if (!cfg) return null;
    for (const itf of cfg.interfaces) {
      for (const alt of itf.alternates) {
        if (alt.interfaceClass === 0xFE && alt.interfaceSubclass === 0x03) {
          let o = null, i = null;
          for (const e of alt.endpoints) {
            if (e.type !== 'bulk') continue;
            if (e.direction === 'out' && !o) o = e; else if (e.direction === 'in' && !i) i = e;
          }
          if (o && i) return { ifnum: itf.interfaceNumber, alt: alt.alternateSetting, out: o, in: i };
        }
      }
    }
    return null;
  }

  class TmcWebUsb {
    constructor(device, opts) {
      this.dev = device;
      this.opts = Object.assign({ writeTimeout: 2000 }, opts || {});
      this.tag = 0; this.lastTag = 0;
      this.info = null;
      this.chain = Promise.resolve();
      this.opened = false;
    }
    nextTag() { this.tag = (this.tag % 254) + 1; this.lastTag = this.tag; return this.tag; }

    async open() {
      const d = this.dev;
      if (!d.opened) await d.open();
      if (d.configuration == null) await d.selectConfiguration(1);
      const info = findTmc(d);
      if (!info) throw new TmcError('USB-TMC interface (0xFE/0x03) not found', 'nodev');
      this.info = info;
      await d.claimInterface(info.ifnum);
      if (info.alt) await d.selectAlternateInterface(info.ifnum, info.alt);
      this.opened = true;
      await this.recover(true);       // start from a clean state (clearHalt only)
    }
    async close() {
      this.opened = false;
      try { if (this.info) await this.dev.releaseInterface(this.info.ifnum); } catch (e) { /* ignore */ }
      try { await this.dev.close(); } catch (e) { /* ignore */ }
    }

    /** best-effort TMC abort/clear; the scope daemon may ignore the class requests */
    async recover(haltOnly) {
      const d = this.dev, inf = this.info;
      if (!inf) return;
      const ctl = async (fn) => { try { return await withTimeout(fn(), 500, 'ctl'); } catch (e) { return null; } };
      if (!haltOnly) {
        const epIn = inf.in.endpointNumber | 0x80;
        await ctl(() => d.controlTransferOut({ requestType: 'class', recipient: 'endpoint', request: REQ_INITIATE_ABORT_BULK_IN, value: this.lastTag, index: epIn }));
        for (let i = 0; i < 5; i++) {
          const r = await ctl(() => d.controlTransferIn({ requestType: 'class', recipient: 'endpoint', request: REQ_CHECK_ABORT_BULK_IN, value: 0, index: epIn }, 8));
          if (!r || !r.data || r.data.byteLength < 1 || r.data.getUint8(0) !== 0x02) break;   // 0x02 = STATUS_PENDING
        }
        await ctl(() => d.controlTransferOut({ requestType: 'class', recipient: 'interface', request: REQ_INITIATE_CLEAR, value: 0, index: inf.ifnum }));
        for (let i = 0; i < 5; i++) {
          const r = await ctl(() => d.controlTransferIn({ requestType: 'class', recipient: 'interface', request: REQ_CHECK_CLEAR, value: 0, index: inf.ifnum }, 2));
          if (!r || !r.data || r.data.byteLength < 1 || r.data.getUint8(0) !== 0x02) break;
        }
      }
      await ctl(() => d.clearHalt('out', inf.out.endpointNumber));
      await ctl(() => d.clearHalt('in', inf.in.endpointNumber));
    }

    async _bulkOut(msg) {
      const ep = this.info.out.endpointNumber;
      for (let attempt = 0; ; attempt++) {
        let res = null;
        try {
          res = await withTimeout(this.dev.transferOut(ep, msg), this.opts.writeTimeout, 'bulk-out');
        } catch (e) {
          if (attempt === 1) throw e;
          await this.recover(); continue;
        }
        if (res.status === 'ok') return;
        if (attempt === 1) throw new TmcError('bulk-out status ' + res.status, res.status);
        await this.recover();
      }
    }
    async _bulkIn(len, timeout) {
      const mps = this.info.in.packetSize || 64;
      len = Math.ceil(len / mps) * mps;          // multiple of wMaxPacketSize (no babble)
      const res = await withTimeout(this.dev.transferIn(this.info.in.endpointNumber, len), timeout, 'bulk-in');
      if (res.status !== 'ok') throw new TmcError('bulk-in status ' + res.status, res.status);
      return new Uint8Array(res.data.buffer, res.data.byteOffset, res.data.byteLength);
    }

    async write(cmd) {
      const data = typeof cmd === 'string' ? te.encode(cmd + '\n') : cmd;
      await this._bulkOut(buildOut(this.nextTag(), data));
    }
    /** read one device-dependent reply (Uint8Array).  Loops until EOM or short reply. */
    async read(maxlen, timeout) {
      maxlen = maxlen || 2048; timeout = timeout || 2000;
      const parts = []; let total = 0;
      for (;;) {
        const tag = this.nextTag();
        await this._bulkOut(buildReq(tag, maxlen));
        // first packet only: the gadget pads a message to 4 bytes and sends no zero-length packet, so a bigger
        // read of a message whose padded length is a multiple of 512 would wait for the timeout
        const mps = this.info.in.packetSize || 64;
        let chunk = await this._bulkIn(mps, timeout);
        if (chunk.length < 12) throw new TmcError('short TMC reply header (' + chunk.length + ')', 'proto');
        const dv = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        if (chunk[0] !== MSG_REQ_IN || chunk[1] !== tag || chunk[2] !== (0xFF ^ tag)) {
          throw new TmcError('bad TMC reply header (msg ' + chunk[0] + ' tag ' + chunk[1] + ' want ' + tag + ')', 'proto');
        }
        const size = dv.getUint32(4, true), attrs = chunk[8];
        if (size > maxlen) throw new TmcError('TMC reply larger than requested', 'proto');
        const got = [chunk.subarray(12)]; let have = chunk.length - 12;
        const full = (12 + size + 3) & ~3;         // padded message length
        while (have < size) {                      // the rest, read to its exact (padded) length
          const more = await this._bulkIn(full - 12 - have, timeout);
          if (!more.length) throw new TmcError('truncated TMC reply', 'proto');
          got.push(more); have += more.length;
        }
        let payload = got.length === 1 ? got[0] : concat(got);
        payload = payload.subarray(0, size);
        parts.push(payload); total += size;
        if (attrs & 1) break;                      // EOM
        if (size < maxlen) break;
        maxlen = Math.max(1, maxlen - size);
      }
      return parts.length === 1 ? parts[0] : concat(parts);
    }
    /** serialised write+read; on any error recovers the bus then rethrows */
    ask(cmd, o) {
      o = o || {};
      const run = async () => {
        try {
          await this.write(cmd);
          return await this.read(o.maxlen || 64, o.timeout || 3000);
        } catch (e) {
          await this.recover();
          throw e;
        }
      };
      const p = this.chain.then(run, run);
      this.chain = p.catch(() => {});
      return p;
    }
  }
  function concat(arrs) {
    let n = 0; for (const a of arrs) n += a.length;
    const o = new Uint8Array(n); let k = 0;
    for (const a of arrs) { o.set(a, k); k += a.length; }
    return o;
  }

  return { TmcWebUsb, TmcError, findTmc, buildOut, buildReq, VID, PID };
});
