/* Web Worker (module): декодирует CAN из записи на сервере, не занимая вкладку (to1r.js + analysis/decode/reccan.js).
 * Вход: {url, ch, source, bitrate}. Выход: {type:'progress', done, total} ... {type:'done', res, ids, csv} | {type:'error', msg}. */
import './to1r.js';
import { RecCan, idSummary } from './analysis/decode/reccan.js';
import { toCsv } from './analysis/decode/cancont.js';

self.onmessage = async (e) => {
  const m = e.data || {};
  try {
    const To1r = self.To1r, rc = new RecCan(To1r, { ch: m.ch, source: m.source, bitrate: m.bitrate });
    const rd = await To1r.pump(m.url, { onProgress: (done, total) => self.postMessage({ type: 'progress', done, total }) }, { onHeader() {}, onMeta: (x) => rc.onMeta(x), onChunk: (c) => rc.onChunk(c) });
    const res = rc.finish(), ids = idSummary(res.log), csv = toCsv(res.log);
    res.log = null;
    if (rd.error) res.warning = (res.warning ? res.warning + '; ' : '') + rd.error;
    self.postMessage({ type: 'done', res, ids, csv });
  } catch (err) { self.postMessage({ type: 'error', msg: String((err && err.message) || err) }); }
};
