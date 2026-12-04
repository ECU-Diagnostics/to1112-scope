/* Web Worker: скачивает запись пуска и сворачивает её в бины (to1r.js), не занимая вкладку.
 * Вход: {url, W}. Выход: {type:'progress', done, total} ... {type:'done', header, bin, bytes} | {type:'error', msg}. */
importScripts('to1r.js');

self.onmessage = function (e) {
  const m = e.data || {};
  To1r.load(m.url, { W: m.W, onProgress: (done, total) => self.postMessage({ type: 'progress', done, total }) })
    .then((r) => {
      const b = r.bin, tr = [];
      for (const k of ['mean', 'min', 'max']) for (const a of b[k]) tr.push(a.buffer);
      self.postMessage({ type: 'done', header: r.header, bin: b, bytes: r.bytes }, tr);
    })
    .catch((err) => self.postMessage({ type: 'error', msg: String((err && err.message) || err) }));
};
