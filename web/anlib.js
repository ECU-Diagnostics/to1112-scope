/* Lazy loader for the ES-module analysis library (web/analysis) from the classic scripts.
 * AnLib.load() -> Promise; AnLib.m = {trigger, measure, fft, hires, ets, ignition} once loaded (null before).
 * Tests/headless runs without dynamic import() can AnLib.inject({...}) the same shape. */
(function (root) {
  'use strict';
  const L = { m: null, err: '', loading: null };
  L.load = function () {
    if (L.m) return Promise.resolve(L.m);
    if (L.loading) return L.loading;
    L.loading = Promise.all([import('./analysis/trigger.js'), import('./analysis/measure.js'), import('./analysis/fft.js'), import('./analysis/hires.js'), import('./analysis/ets.js'), import('./analysis/ignition.js')])
      .then((a) => { L.m = { trigger: a[0], measure: a[1], fft: a[2], hires: a[3], ets: a[4], ignition: a[5] }; return L.m; })
      .catch((e) => { L.err = 'анализ не загрузился: ' + e.message; L.loading = null; return null; });
    return L.loading;
  };
  L.inject = function (m) { L.m = m; };
  root.AnLib = L;
  if (typeof module !== 'undefined' && module.exports) module.exports = L;
})(typeof window !== 'undefined' ? window : globalThis);
