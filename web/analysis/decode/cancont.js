// decode/cancont.js - continuous (incremental) CAN decoding of a sample stream + packet log helpers.
// CanStream.feed() takes consecutive blocks of the bus signal (volts), keeps only the unfinished tail between calls
// (cut at the last idle gap of >= 7 recessive bit times), runs decodeCan() on it and appends finished frames / error
// frames to a log [{kind, idx, idx1, t, id, ext, rtr, dlc, data, crc, crcOk, acked, error, text}].
// Also: DBC description of a record, ID filter, CSV export, the "too few samples per bit" warning.
import { decodeCan, CAN_BITRATES } from './can.js';
import { MIN_SWING } from './common.js';
import { decode as dbcDecode } from '../dbc.js';

export const LOW_SPB_TEXT = 'мало точек на бит — используйте режим кадров или снизьте скорость';
export const MIN_SPB = 2.5;

/** warning text if fs/bitrate < 2.5 samples per bit (below that bits can't be told apart), else ''.
 *  2.5 (500k on two wires at 1.25 MS/s) decodes reliably thanks to the centred sample point (can.js spFor). */
export function spbWarning(fs, bitrate) { return bitrate > 0 && fs > 0 && fs / bitrate < MIN_SPB ? LOW_SPB_TEXT : ''; }

/** bitrates the sample rate cannot resolve with >= 2.5 samples per bit */
export function tooFast(fs) { return CAN_BITRATES.filter((r) => fs / r < MIN_SPB); }

/** robust low/high levels of x[0..n): ignores up to 3 stray samples at each end */
function levels(x, n) {
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < n; i++) { const v = x[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
  if (!(mx - mn >= MIN_SWING)) return null;
  const B = 256, h = new Uint32Array(B), k = B / (mx - mn);
  for (let i = 0; i < n; i++) { let b = ((x[i] - mn) * k) | 0; if (b >= B) b = B - 1; h[b]++; }
  let a = 0, lo = 0, hi = B - 1;
  for (let b = 0; b < B; b++) { a += h[b]; if (a > 3) { lo = b; break; } }
  a = 0; for (let b = B - 1; b >= 0; b--) { a += h[b]; if (a > 3) { hi = b; break; } }
  return { lo: mn + (lo + 0.5) / k, hi: mn + (hi + 0.5) / k };
}

export class CanStream {
  /** o: fs (Hz), source 'h'|'l'|'diff' (diff: feed(a, b)), bitrate (0 = auto, then locked on the first good frame),
   *  origin (absolute index of t = 0), maxLog, maxPending (samples kept while no idle gap is found) */
  constructor(o) {
    this.fs = o.fs; this.source = o.source || 'diff'; this.userRate = o.bitrate || 0; this.origin = o.origin || 0;
    this.maxLog = o.maxLog || 20000; this.maxPending = o.maxPending || (1 << 20);
    this.log = []; this.total = 0; this.nerr = 0; this.dropped = 0;
    this.rate = this.userRate; this.lv = null;       // kept across resets: same bus
    this.reset(0);
  }
  /** forget the unfinished tail (stream restarted or a gap); the log is kept */
  reset(abs) {
    this.base = abs; this.sig = new Float32Array(1 << 16); this.n = 0; this.version = (this.version || 0) + 1;
  }
  clearLog() { this.log.length = 0; this.total = this.nerr = this.dropped = 0; this.version++; }
  get bitrate() { return this.rate; }
  get warning() { return spbWarning(this.fs, this.rate); }

  /** a (and b for 'diff') hold n volts starting at absolute sample index abs; blocks must be consecutive.
   *  Returns the number of new log records. */
  feed(a, b, n, abs) {
    if (n <= 0) return 0;
    if (abs !== this.base + this.n) this.reset(abs);          // gap or restart
    if (this.n + n > this.sig.length) { const s = new Float32Array(Math.max(this.sig.length * 2, this.n + n)); s.set(this.sig.subarray(0, this.n)); this.sig = s; }
    const s = this.sig, o = this.n;
    if (this.source === 'diff') for (let i = 0; i < n; i++) s[o + i] = a[i] - b[i];
    else for (let i = 0; i < n; i++) s[o + i] = a[i];
    this.n += n;
    return this._run(false);
  }
  /** decode everything left in the tail (end of the capture) */
  flush() { return this._run(true); }

  _run(final) {
    const fs = this.fs, n = this.n, s = this.sig;
    const lv = levels(s, n);
    if (lv) {
      if (!this.lv) this.lv = lv;
      else if (lv.hi - lv.lo > 0.5 * (this.lv.hi - this.lv.lo)) this.lv = lv;          // an idle block must not wipe the levels
    }
    if (!this.lv) return this._trim(this.n, 0, final);                    // flat line: nothing to decode, drop it
    const th = (this.lv.lo + this.lv.hi) / 2, hy = 0.1 * (this.lv.hi - this.lv.lo);
    const res = decodeCan(s, null, n, { fs, source: this.source === 'l' ? 'l' : 'h', bitrate: this.rate, threshold: th, hyst: hy });
    if (!this.rate && res.bitrate && res.frames.some((f) => f.crcOk)) this.rate = res.bitrate;       // lock
    const bt = this.rate ? fs / this.rate : 0;
    if (!bt && !final) return this._trim(0, 0, false);              // bit rate not known yet: keep collecting
    // Cut = what is final.  (1) a complete frame: keep its last 8 recessive bits (ACK delimiter + EOF) so the next
    // frame still sees >= 6.5 recessive bits before its SOF; (2) the start of the last recessive run >= 12 bit times
    // (idle bus; longer than ACK delim + EOF + IFS, so a frame that ends in it is complete).
    let cut = 0;
    for (const f of res.frames) cut = Math.max(cut, Math.floor(f.s1 - 8 * bt));
    if (bt) {
      const need = Math.ceil(12 * bt); let run = 0;
      for (let i = 0; i < n; i++) {
        const r = this.source === 'l' ? s[i] > th : s[i] < th;
        if (r) { run++; if (run === need && i - need + 1 > cut) cut = i - need + 1; } else run = 0;
      }
    }
    if (final) cut = n + 1;
    const out = [];
    for (const f of res.frames) out.push(this._frameRec(f));                 // every decoded frame is complete
    for (const an of res.annotations) if (an.type === 'error' && (an.s0 < cut || final)) out.push(this._errRec(an));
    out.sort((p, q) => p.idx - q.idx);
    for (const r of out) { this.log.push(r); this.total++; if (r.kind === 'error' || r.error) this.nerr++; }
    if (this.log.length > this.maxLog) { const d = this.log.length - this.maxLog; this.log.splice(0, d); this.dropped += d; }
    if (out.length) this.version++;
    return this._trim(Math.min(cut, n), out.length, final);
  }
  _trim(cut, cnt, final) {
    if (final) { this.reset(this.base + this.n); return cnt; }
    if (cut === 0 && this.n > this.maxPending) cut = this.n >> 1;      // no idle gap in sight: do not grow forever
    if (cut > 0) { this.sig.copyWithin(0, cut, this.n); this.n -= cut; this.base += cut; }
    return cnt;
  }
  _t(idx) { return (idx - this.origin) / this.fs; }
  _frameRec(f) {
    const idx = this.base + Math.round(f.s0), idx1 = this.base + Math.round(f.s1);
    return { kind: 'frame', idx, idx1, t: this._t(idx), id: f.id, ext: f.ext, rtr: f.rtr, dlc: f.dlc, data: f.data.slice(), crc: f.crc,
      crcOk: f.crcOk, acked: f.acked, error: f.error, text: '' };
  }
  _errRec(a) {
    const idx = this.base + Math.round(a.s0), idx1 = this.base + Math.round(a.s1);
    return { kind: 'error', idx, idx1, t: this._t(idx), id: null, ext: false, rtr: false, dlc: 0, data: [], crc: 0, crcOk: false, acked: false,
      error: a.text || String(a.error), text: a.text || '' };
  }
}

const hex = (v, w) => v.toString(16).toUpperCase().padStart(w, '0');
export const idText = (r) => (r.id === null ? '' : hex(r.id, r.ext ? 8 : 3));
export const dataText = (r) => r.data.map((v) => hex(v, 2)).join(' ');

/** "Name: sig=1.5 unit; ..." for a record when a parsed DBC is given and knows the ID, else '' */
export function dbcText(rec, db) {
  if (!db || rec.kind !== 'frame' || rec.rtr) return '';
  const d = dbcDecode(db, rec.id, rec.data, rec.ext);
  if (!d) return '';
  const p = [];
  for (const k in d.signals) {
    const s = d.signals[k], v = s.label !== undefined ? s.label : +s.value.toPrecision(6);
    p.push(k + '=' + v + (s.label === undefined && s.unit ? ' ' + s.unit : ''));
  }
  return d.message + (p.length ? ': ' + p.join('; ') : '');
}

/** "7DF, 100-1FF, 18DAF110" (hex ids and ranges), "err" (only errors), "ok", "rtr"; "" = everything */
export function parseFilter(str) {
  const f = { ranges: [], err: false, ok: false, rtr: false, any: false };
  for (const tok of String(str || '').split(/[\s,;]+/)) {
    if (!tok) continue;
    const t = tok.toLowerCase();
    if (t === 'err' || t === 'ошибки') f.err = true;
    else if (t === 'ok') f.ok = true;
    else if (t === 'rtr') f.rtr = true;
    else {
      const m = /^(?:0x)?([0-9a-f]+)(?:-(?:0x)?([0-9a-f]+))?$/.exec(t);
      if (!m) { f.bad = tok; continue; }
      const lo = parseInt(m[1], 16), hi = m[2] ? parseInt(m[2], 16) : lo;
      f.ranges.push([Math.min(lo, hi), Math.max(lo, hi)]);
    }
    f.any = true;
  }
  return f;
}
export function matches(rec, f) {
  if (!f.any) return true;
  if (f.err && (rec.kind === 'error' || rec.error)) return true;
  if (f.ok && rec.kind === 'frame' && !rec.error) return true;
  if (f.rtr && rec.rtr) return true;
  if (rec.id !== null) for (const [lo, hi] of f.ranges) if (rec.id >= lo && rec.id <= hi) return true;
  return false;
}
export function filterLog(log, f) { return f.any ? log.filter((r) => matches(r, f)) : log; }

const csvq = (s) => (/[",\n;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s);
/** CSV text (';' separated is not used: plain commas, quoted when needed) */
export function toCsv(log, db) {
  const rows = ['time_s,id,ext,dlc,data,crc_ok,ack,error,dbc,sample_index'];
  for (const r of log) {
    rows.push([r.t.toFixed(9), idText(r), r.kind === 'frame' ? (r.ext ? 1 : 0) : '', r.kind === 'frame' ? r.dlc : '', dataText(r),
      r.kind === 'frame' ? (r.crcOk ? 1 : 0) : '', r.kind === 'frame' ? (r.acked ? 1 : 0) : '', csvq(r.error || ''), csvq(dbcText(r, db)), r.idx].join(','));
  }
  return rows.join('\n') + '\n';
}
