/*
 * transport_webusb.js - drop-in replacement for the WebSocket link to server/scoped.py.
 * Runs the whole scoped.py pipeline in the browser: UI commands -> HostPhys state/cfg ->
 * daemon ops over USB-TMC (TmcWebUsb) -> F? frames -> API.md section 2 messages.
 *
 * SAME interface as web/mock.js (OscMock):
 *     const t = new WebUsbTransport(deliver, opts);   // deliver(data): string (JSON text) | ArrayBuffer (binary frame)
 *     await t.connect();     // MUST run in a user gesture (navigator.usb.requestDevice); optional if opts.device given
 *     t.start();             // begins acquisition loop (call after connect)
 *     t.handle(jsonString);  // client->server JSON commands (set/run/stop/single/autoset/raw/calib/calib_zero/get_state/ack)
 *     t.stop();              // stop loop + release USB
 * Also: t.socketLike() -> object with send/close/onopen/onmessage/onclose/binaryType (WebSocket look-alike).
 * Messages out: binary frames (u32 L | JSON | samples), {"type":"state"|"status"|"error"|"raw"|"calib"}.
 *
 * Browser: global `WebUsbTransport` (needs HostPhys + TmcWebUsb loaded first).
 */
(function (root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  const HP = isNode ? require('./hostphys.js') : root.HostPhys;
  const T = isNode ? require('./tmc_webusb.js') : root.TmcWebUsbLib;
  const m = factory(HP, T);
  if (isNode) module.exports = m; else root.WebUsbTransport = m;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (HP, TL) {
  'use strict';

  const te = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const ROLL_MAX_FPS = 30;
  const FILTERS = [{ vendorId: TL.VID, productId: TL.PID }];
  const clone = (o) => JSON.parse(JSON.stringify(o));

  class WebUsbTransport {
    constructor(deliver, opts) {
      this.deliver = deliver;
      this.opts = opts || {};
      this.usb = this.opts.usb || (typeof navigator !== 'undefined' ? navigator.usb : null);
      this.device = this.opts.device || null;
      this.now = this.opts.now || (() => Date.now() / 1000);
      this.caps = this.opts.mock ? Object.fromEntries(Object.keys(HP.CAPS).map((k) => [k, true])) : Object.assign({}, HP.CAPS);
      this.calib = new HP.Calib(null, this.opts.storage || null);
      this.state = HP.defaultState();
      this.cfgId = 0; this.cfg = null; this.singleFrom = 0;
      this.tmc = null; this.applied = {}; this.batchOk = true; this.legacy = null; this.legacySeq = 0;
      this.stopping = true; this.loopP = null; this.wakeR = null;
      this.pktN = 0; this.rollT = 0; this.roll = new HP.Roll();
      this.lastRaw = null; this.rawWaiters = []; this.autosetBusy = false;
      this.status = { usb: 'starting', msg: '', daemon: null, fps: 0, acq_fps: 0, clients: 1, drops: 0 };
      this.nAcq = 0;
      this.rebuild();
    }
    static supported() { return typeof navigator !== 'undefined' && !!navigator.usb; }

    // ------------------------------------------------------------ lifecycle
    /** Ask the user for the scope (user gesture!) or reuse a previously granted one. */
    async connect() {
      if (!this.usb) throw new Error('WebUSB unavailable (needs Chrome, https or localhost)');
      const known = (await this.usb.getDevices()).filter((d) => d.vendorId === TL.VID && d.productId === TL.PID);
      this.device = known[0] || await this.usb.requestDevice({ filters: FILTERS });
      return this.device;
    }
    start() {
      if (!this.stopping) return;
      this.stopping = false;
      this.sendState(); this.sendStatus();
      this.loopP = this._loop();
    }
    async stop() {
      this.stopping = true; this._wake();
      const t = this.tmc; this.tmc = null;
      if (t) { try { await t.close(); } catch (e) { /* ignore */ } }
      try { await this.loopP; } catch (e) { /* ignore */ }
    }
    socketLike() {
      const self = this;
      const s = { binaryType: 'arraybuffer', readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null,
        send(t) { self.handle(t); }, close() { self.stop(); s.readyState = 3; if (s.onclose) s.onclose({}); } };
      this.deliver = (d) => { if (s.onmessage) s.onmessage({ data: d }); };
      this.start();
      setTimeout(() => s.onopen && s.onopen({}), 0);
      return s;
    }

    // ------------------------------------------------------------ messages
    sendJson(o) { this.deliver(JSON.stringify(o)); }
    sendState() { this.sendJson({ type: 'state', state: clone(this.state), caps: this.caps, tdivs: HP.TDIVS, vdivs: HP.VDIVS,
      calibrated: (this.calib.data.meta || {}).date || null }); }
    sendStatus() { this.sendJson(Object.assign({ type: 'status' }, this.status)); }
    setStatus(kw) {
      let ch = false;
      for (const k of Object.keys(kw)) if (this.status[k] !== kw[k]) ch = true;
      Object.assign(this.status, kw);
      if (ch) this.sendStatus();
    }
    sendPacket(hdr, body, tAcq) {
      const h = Object.assign({}, hdr);
      const now = this.now();
      h.t = Math.round(now * 1e4) / 1e4;
      h.age_ms = Math.round((now - tAcq) * 1e4) / 10;
      const j = te.encode(JSON.stringify(h));
      const ab = new ArrayBuffer(4 + j.length + body.length);
      new DataView(ab).setUint32(0, j.length, true);
      const u = new Uint8Array(ab); u.set(j, 4); u.set(body, 4 + j.length);
      this.pktN++;
      this.deliver(ab);
    }

    // -------------------------------------------------------------- config
    rebuild() { this.cfgId++; this.cfg = HP.buildCfg(this.cfgId, this.state, this.calib, this.caps); this._wake(); }
    _wake() { if (this.wakeR) { const r = this.wakeR; this.wakeR = null; r(); } }
    _sleepWake(ms) { return new Promise((res) => { const t = setTimeout(() => { this.wakeR = null; res(); }, ms); this.wakeR = () => { clearTimeout(t); res(); }; }); }
    armSingle() { this.singleFrom = this.cfgId + 1; }

    // ------------------------------------------------------------- commands
    /** Client -> "server" JSON text.  Errors are reported as {"type":"error"}. */
    handle(text) {
      const err = (e) => this.sendJson({ type: 'error', msg: e.message || String(e) });
      try {
        const msg = JSON.parse(text);
        if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) throw new Error('JSON object expected');
        const st = this.state;
        switch (msg.cmd) {
          case 'set': {
            const old = st.trig.mode;
            HP.applySet(st, msg.path, msg.value);
            if (msg.path === 'trig.mode' && msg.value === 'single' && old !== 'single') { st.run = true; this.armSingle(); }
            if (msg.path === 'run' && msg.value && st.trig.mode === 'single') this.armSingle();
            this.rebuild(); this.sendState(); break;
          }
          case 'run': st.run = true; if (st.trig.mode === 'single') this.armSingle(); this.rebuild(); this.sendState(); break;
          case 'stop': st.run = false; this.rebuild(); this.sendState(); break;
          case 'single': st.trig.mode = 'single'; st.run = true; this.armSingle(); this.rebuild(); this.sendState(); break;
          case 'autoset':
            if (this.autosetBusy) throw new Error('autoset already running');
            this.autosetBusy = true;
            this.autoset().catch(err).finally(() => { this.autosetBusy = false; });
            break;
          case 'raw': {
            const c = msg.c;
            if (typeof c !== 'string' || !c || c.length > 4000) throw new Error("raw: 'c' must be a command string");
            this.raw(c).then((r) => this.sendJson({ type: 'raw', c, r }), err);
            break;
          }
          case 'ack': break;
          case 'calib': {
            if (msg.ch !== 0 && msg.ch !== 1) throw new Error('calib: ch must be 0 or 1');
            const rn = msg.range || this.cfg.meta.ch[msg.ch].range;
            if (rn !== 'default' && !HP.VRANGES.some((r) => r[1] === rn)) throw new Error('calib: unknown range ' + rn);
            this.calib.set(msg.ch, rn, msg.zero, msg.cpd);
            this.rebuild(); this.sendState(); this.sendJson({ type: 'calib', calib: this.calib.data }); break;
          }
          case 'calib_zero': {
            if (msg.ch !== 0 && msg.ch !== 1) throw new Error('calib_zero: ch must be 0 or 1');
            if (!this.lastRaw) throw new Error('calib_zero: no frame yet');
            const { fr, chans } = this.lastRaw, s = chans[msg.ch], m = fr.cfg.meta.ch[msg.ch];
            let sum = 0; for (let i = 0; i < s.length; i++) sum += s[i];
            const off = this.caps.offset ? st.ch[msg.ch].offset / m.vdiv * m.cpd : 0;
            this.calib.set(msg.ch, m.range, sum / s.length - off, null);
            this.rebuild(); this.sendState(); this.sendJson({ type: 'calib', calib: this.calib.data }); break;
          }
          case 'get_state': this.sendState(); break;
          default: throw new Error('unknown cmd ' + JSON.stringify(msg.cmd));
        }
      } catch (e) { err(e); }
    }

    async raw(c) {
      if (!this.tmc) throw new Error('USB not connected');
      const r = await this.tmc.ask(c, { maxlen: 16384, timeout: 20000 });
      let ascii = r.length < 512;
      for (let i = 0; ascii && i < Math.min(r.length, 256); i++) if (!((r[i] >= 32 && r[i] < 127) || r[i] === 9 || r[i] === 10 || r[i] === 13)) ascii = false;
      if (r.length && ascii) return new TextDecoder().decode(r).trim();
      return '<' + r.length + ' bytes binary: ' + Array.from(r.subarray(0, 16), (x) => x.toString(16).padStart(2, '0')).join('') + '...>';
    }

    // ----------------------------------------------------------- acq loop
    async _apply(cfg) {
      const ops = HP.diffGroups(cfg.groups, this.applied);
      if (ops.length) {
        let done = false;
        if (this.batchOk) {
          const r = await this.tmc.ask('B ' + ops.join(';'));
          if (r.length >= 2 && r[0] === 0x4F && r[1] === 0x4B) done = true;
          else this.batchOk = false;
        }
        if (!done) for (const op of ops) await this.tmc.ask(op);
      }
      this.applied = Object.assign({}, cfg.groups);
    }
    async _openUsb() {
      if (!this.device) {
        if (!this.usb) throw new Error('no WebUSB device');
        const known = (await this.usb.getDevices()).filter((d) => d.vendorId === TL.VID && d.productId === TL.PID);
        if (!known.length) throw new Error('scope not authorised: call connect() from a click');
        this.device = known[0];
      }
      const t = new TL.TmcWebUsb(this.device, this.opts.tmc);
      await t.open();
      this.tmc = t; this.applied = {}; this.batchOk = true; this.legacy = null;
    }
    async _loop() {
      while (!this.stopping) {
        try {
          if (!this.tmc) {
            this.setStatus({ usb: 'connecting', msg: '' });
            await this._openUsb();
            this.setStatus({ usb: 'connected', msg: '' });
          }
          const cfg = this.cfg;
          await this._apply(cfg);
          if (!cfg.run) { await this._sleepWake(250); continue; }
          const m = cfg.meta;
          const tmo = Math.floor(15000 + 2000 * HP.NPTS / m.sr);
          const r = await this.tmc.ask('F?', { maxlen: 16384, timeout: tmo });
          if (this.stopping) break;
          const f = HP.parseFrame(r);
          if (!f) { this.setStatus({ msg: 'bad frame reply (' + r.length + ' bytes)' }); continue; }
          if (this.legacy !== f.legacy) { this.legacy = f.legacy; this.setStatus({ daemon: f.legacy ? 'tmcd2 (legacy, no header)' : 'tmcd3' }); }
          if (f.legacy) f.seq = this.legacySeq++;
          this.onFrame(f, cfg);
          await sleep(0);
        } catch (e) {
          if (this.stopping) break;
          this.setStatus({ usb: 'disconnected', msg: (e && e.message) || String(e) });
          const t = this.tmc; this.tmc = null;
          if (t) { try { await t.close(); } catch (x) { /* ignore */ } }
          await this._sleepWake(1000);
        }
      }
    }

    onFrame(f, cfg) {
      this.nAcq++;
      const tAcq = this.now();
      const m = cfg.meta;
      const chans = [f.data.subarray(0, f.npts), f.data.subarray(f.npts, 2 * f.npts)];
      m.ch.forEach((c, k) => { if (c.sw_gnd) chans[k] = new Uint8Array(f.npts).fill(Math.floor(c.zero + 0.5) & 0xFF); });
      const fr = { npts: f.npts, sr: m.sr, t_acq: tAcq, cfg, flags: f.flags, seq: f.seq };
      this.lastRaw = { fr, chans };
      const ws = this.rawWaiters; this.rawWaiters = ws.filter((w) => !w(fr));
      const st = this.state;
      if (!st.run) return;
      const base = { seq: f.seq, nch: 2, tdiv: m.tdiv, ch: m.hdr_ch, acq: m.acq, flags: f.flags };
      if (m.roll) {
        this.roll.add(fr, m, chans);
        const nowm = tAcq;
        if (nowm - this.rollT < 1 / ROLL_MAX_FPS) return;
        this.rollT = nowm;
        const b = this.roll.body();
        Object.assign(base, { npts: b.npts, sr: 2.0 / this.roll.bdt, triggered: false, trig_pos: 1.0, roll: true,
                              roll_fmt: 'minmax', roll_span: HP.XDIV * m.tdiv, t_end: Math.round(b.t_end * 1e4) / 1e4 });
        this.sendPacket(base, b.body, tAcq);
        return;
      }
      const trig = !!(f.flags & HP.FLAG_TRIG);
      const mode = st.trig.mode;
      if (mode !== 'auto') {
        if (!trig) return;
        if (mode === 'single' && cfg.id < this.singleFrom) return;
      }
      Object.assign(base, { npts: f.npts, sr: m.sr, triggered: trig, trig_pos: m.trig_pos, roll: false });
      const body = new Uint8Array(2 * f.npts); body.set(chans[0], 0); body.set(chans[1], f.npts);
      this.sendPacket(base, body, tAcq);
      if (mode === 'single') { st.run = false; this.rebuild(); this.sendState(); }
    }

    /** wait for n raw frames acquired with cfg id >= minCfg */
    waitRaw(minCfg, n, timeout) {
      n = n || 2; timeout = timeout || 4000;
      return new Promise((res) => {
        let got = 0;
        const to = setTimeout(() => { this.rawWaiters = this.rawWaiters.filter((w) => w !== w1); res(null); }, timeout);
        const w1 = (fr) => {
          if (fr.cfg.id >= minCfg && ++got >= n) { clearTimeout(to); res(this.lastRaw); return true; }
          return false;
        };
        this.rawWaiters.push(w1);
      });
    }

    async autoset() {
      const st = this.state;
      st.run = true; st.trig.mode = 'auto'; st.acq.mode = 'normal';
      for (const c of st.ch) { c.offset = 0; if (c.coupling === 'GND') c.coupling = 'DC'; }
      if (st.tdiv >= HP.ROLL_TDIV) st.tdiv = 1e-3;
      this.rebuild(); this.sendState();
      const need = async () => { const g = await this.waitRaw(this.cfgId); if (!g) throw new Error('autoset: no frames'); return g; };
      const mnmx = (s) => { let a = 255, b = 0; for (let i = 0; i < s.length; i++) { if (s[i] < a) a = s[i]; if (s[i] > b) b = s[i]; } return [a, b]; };
      for (let it = 0; it < 6; it++) {
        const { fr, chans } = await need();
        let changed = false;
        st.ch.forEach((c, n) => {
          if (!c.on || (n === 1 && !this.caps.ch2_vdiv)) return;
          const m = fr.cfg.meta.ch[n], [mn, mx] = mnmx(chans[n]);
          const steps = HP.VDIVS.map((v) => v * c.probe);
          let bi = 0, bd = Infinity;
          steps.forEach((s, k) => { const d = Math.abs(s - m.vdiv); if (d < bd) { bd = d; bi = k; } });
          let nw;
          if (mn <= 0 || mx >= 255) nw = steps[Math.min(bi + 2, steps.length - 1)];
          else {
            const vmax = (mx - m.zero) / m.cpd * m.vdiv, vmin = (mn - m.zero) / m.cpd * m.vdiv;
            const need6 = Math.max((vmax - vmin) / 6, Math.max(Math.abs(vmax), Math.abs(vmin)) / 3.8);
            nw = steps.find((v) => v >= need6); if (nw === undefined) nw = steps[steps.length - 1];
          }
          nw = HP.g6(nw);
          if (nw !== c.vdiv) { c.vdiv = nw; changed = true; }
        });
        if (!changed) break;
        this.rebuild(); this.sendState();
      }
      let { fr, chans } = await need();
      const pp = st.ch.map((c, n) => { if (!c.on) return -1; const [a, b] = mnmx(chans[n]); return b - a; });
      const src = pp[0] >= pp[1] ? 0 : 1;
      for (let it = 0; it < 6; it++) {
        const s = chans[src], [mn, mx] = mnmx(s);
        if (mx - mn < 6) break;
        const mid = (mn + mx) / 2, h = (mx - mn) / 4, cross = []; let armed = false, nw;
        for (let i = 0; i < s.length; i++) {
          if (s[i] < mid - h) armed = true; else if (armed && s[i] > mid + h) { cross.push(i); armed = false; }
        }
        if (cross.length >= 3) {
          const per = (cross[cross.length - 1] - cross[0]) / (cross.length - 1) / fr.cfg.meta.sr;
          nw = HP.TDIVS.find((v) => v >= per * 3 / HP.XDIV); if (nw === undefined) nw = HP.TDIVS[HP.TDIVS.length - 1];
          nw = Math.min(nw, 0.05);
        } else if (st.tdiv < 0.05) nw = HP.snap(st.tdiv * 10, HP.TDIVS);
        else break;
        if (nw === st.tdiv) break;
        st.tdiv = nw; this.rebuild(); this.sendState();
        ({ fr, chans } = await need());
      }
      const m = fr.cfg.meta.ch[src], [a, b] = mnmx(chans[src]);
      st.trig.source = src; st.trig.slope = 'rise';
      st.trig.level = HP.g6(Math.round(((a + b) / 2 - m.zero) / m.cpd * m.vdiv * 1e4) / 1e4);
      this.rebuild(); this.sendState();
    }
  }

  return WebUsbTransport;
});
