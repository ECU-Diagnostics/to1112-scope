// decode/spi.js - SPI from analog samples: clock + MOSI and/or MISO, optional CS.
import { Wave, ann, hex, robustMinGap } from './common.js';

/** chans: {clk, mosi?, miso?, cs?} Float arrays. opts: fs, cpol=0, cpha=0, bits=8, msbFirst=true, csActiveLow=true, idleGap (seconds; frame split without CS, default 4x clock period), threshold/hyst (V, all lines) or thresholdClk/Mosi/Miso/Cs, invert (data lines). */
export function decodeSpi(chans, n, opts) {
  const fs = opts.fs, o = Object.assign({ cpol: 0, cpha: 0, bits: 8, msbFirst: true, csActiveLow: true }, opts);
  const wo = (k, inv) => ({ threshold: o['threshold' + k] !== undefined ? o['threshold' + k] : o.threshold, hyst: o.hyst, invert: inv && !!o.invert });
  const C = new Wave(chans.clk, n, wo('Clk', false));
  const M = chans.mosi ? new Wave(chans.mosi, n, wo('Mosi', true)) : null, I = chans.miso ? new Wave(chans.miso, n, wo('Miso', true)) : null;
  const CS = chans.cs ? new Wave(chans.cs, n, wo('Cs', false)) : null;
  const sampleLvl = (o.cpol === o.cpha) ? 1 : 0;           // edge direction that latches data
  const out = { annotations: [], mosi: [], miso: [] };
  // clock period: smallest spacing backed by several edges (a runt glitch must not shrink it)
  const edges = []; for (let i = 0; i < C.ne; i++) if (C.lvl[i] === sampleLvl) edges.push(C.pos[i]);
  const per = robustMinGap(edges, edges.length);
  if (per > 0 && per < 4) {                               // < 4 samples per clock: data can't be latched reliably
    out.error = 'тактовая слишком быстрая для fs (' + per.toFixed(1) + ' отсч./такт, нужно >= 4)';
    out.annotations.push(ann(fs, edges[0], edges[edges.length - 1], 'error', out.error, null, 'clock too fast'));
    return out;
  }
  const gap = o.idleGap ? o.idleGap * fs : 4 * per;
  let nb = 0, vm = 0, vi = 0, t0 = 0, prevT = -Infinity, frameId = -1, tLast = 0;
  const flush = (partial) => {
    if (nb === 0) return;
    if (partial) { out.annotations.push(ann(fs, t0, tLast, 'error', 'incomplete word (' + nb + ' bits)', null, 'incomplete')); }
    nb = 0; vm = 0; vi = 0;
  };
  for (const t of edges) {
    let fid = 0;
    if (CS) {
      const act = CS.at(t) === (o.csActiveLow ? 0 : 1); if (!act) { flush(true); continue; }
      const j = CS.firstEdgeAtOrAfter(t) - 1; fid = j;
      if (fid !== frameId) { flush(true); frameId = fid; }
    } else if (t - prevT > gap) flush(true);
    if (nb === 0) t0 = t;
    const bm = M ? M.at(t) : 0, bi = I ? I.at(t) : 0;
    if (o.msbFirst) { vm = (vm << 1) | bm; vi = (vi << 1) | bi; } else { vm |= bm << nb; vi |= bi << nb; }
    nb++; tLast = t; prevT = t;
    if (nb === o.bits) {
      const w = o.bits > 8 ? 4 : 2;
      if (M) { out.annotations.push(ann(fs, t0, t, 'mosi', hex(vm >>> 0, w), vm >>> 0)); out.mosi.push(vm >>> 0); }
      if (I) { out.annotations.push(ann(fs, t0, t, 'miso', hex(vi >>> 0, w), vi >>> 0)); out.miso.push(vi >>> 0); }
      nb = 0; vm = 0; vi = 0;
    }
  }
  flush(!!CS);
  return out;
}
