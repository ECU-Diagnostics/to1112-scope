// decode/reccan.js - CAN log of a stored TO1R recording: the chunks go through CanStream, the same decoder as the live stream.
// RecCan gets the Reader events of to1r.js; a hole in the recording drops the unfinished frame, the time keeps running across it.
import { CanStream, idText, dataText } from './cancont.js';

const BLOCK = 1 << 18;     // ~100 ms at 2.5 MS/s: while the bit rate is unknown each feed rescans the kept tail

export class RecCan {
  /** To1r: the to1r.js API. o: {ch 0|1, source 'h'|'l'|'diff' (diff = CH1 - CH2), bitrate (0 = auto), maxLog} */
  constructor(To1r, o) {
    this.o = Object.assign({ ch: 0, source: 'diff', bitrate: 0, maxLog: 500000 }, o);
    this.luts = To1r.lutsOf(null); this.lutsOf = To1r.lutsOf; this.clock = new To1r.Clock();
    this.cs = null; this.a = new Float32Array(BLOCK); this.b = new Float32Array(BLOCK); this.m = 0; this.abs = 0;
    this.oneCh = false; this.srJump = false;
  }
  onMeta(m) { this.luts = this.lutsOf(m); }
  _feed() { if (this.m) { this.cs.feed(this.a, this.b, this.m, this.abs); this.abs += this.m; this.m = 0; } }
  onChunk(c) {
    const k = this.clock.track(c), o = this.o, diff = o.source === 'diff';
    if ((diff || o.ch === 1) && c.nch < 2) { this.oneCh = true; return; }
    if (!this.cs) this.cs = new CanStream({ fs: c.sr, source: o.source, bitrate: o.bitrate, maxLog: o.maxLog });
    const cs = this.cs;
    if (Math.abs(c.sr / cs.fs - 1) > 0.02) this.srJump = true;
    if (k.gap) { this._feed(); this.abs = Math.round(k.t0 * cs.fs); cs.reset(this.abs); }
    const p = !diff && o.ch === 1 ? c.c2 : c.c1, lp = this.luts[!diff && o.ch === 1 ? 1 : 0], q = c.c2, lq = this.luts[1];
    for (let i = 0; i < c.n; i++) {
      this.a[this.m] = lp[p[i]];
      if (diff) this.b[this.m] = lq[q[i]];
      if (++this.m === BLOCK) this._feed();
    }
  }
  /** the end of the file: decodes the tail -> {fs, bitrate, spb, total, nerr, dropped, log, warning, error} */
  finish() {
    const cs = this.cs;
    if (!cs) return { fs: 0, bitrate: 0, spb: 0, total: 0, nerr: 0, dropped: 0, log: [], warning: '', error: this.oneCh ? 'в записи нет второго канала' : 'в записи нет данных' };
    this._feed(); cs.flush();
    const w = [];
    if (cs.warning) w.push(cs.warning);
    if (this.srJump) w.push('скорость потока менялась во время записи, время кадров приблизительное');
    if (cs.dropped) w.push('журнал переполнен, в начале пропущено кадров: ' + cs.dropped);
    return { fs: cs.fs, bitrate: cs.bitrate, spb: cs.bitrate ? cs.fs / cs.bitrate : 0, total: cs.total, nerr: cs.nerr, dropped: cs.dropped, log: cs.log, warning: w.join('; '), error: '' };
  }
}

/** the IDs of a log, busiest first: {id (text), n, period (s, median), last (data of the last frame), bad (frames with CRC or stuff errors)} */
export function idSummary(log) {
  const m = new Map();
  for (const r of log) {
    if (r.kind !== 'frame') continue;
    const k = idText(r);
    let e = m.get(k);
    if (!e) m.set(k, e = { id: k, n: 0, bad: 0, last: '', t: [] });
    if (!r.crcOk || r.error) { e.bad++; continue; }
    e.n++; e.last = dataText(r); e.t.push(r.t);
  }
  const out = [...m.values()].map((e) => {
    const d = [];
    for (let i = 1; i < e.t.length; i++) d.push(e.t[i] - e.t[i - 1]);
    d.sort((p, q) => p - q);
    return { id: e.id, n: e.n, bad: e.bad, last: e.last, period: d.length ? d[d.length >> 1] : 0 };
  });
  return out.sort((p, q) => q.n - p.n || (p.id < q.id ? -1 : 1));
}
