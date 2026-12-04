// decode/candump.js - SocketCAN candump log import + comparison with frames decoded from the scope.
// Formats: `(1698412345.123456) can0 123#DEADBEEF` (candump -l / -L), classic 123#R / 123#R4, FD `123##1AABB` (flags nibble:
// 1 = BRS, 2 = ESI), 8-digit ext IDs; also the plain terminal form `  can0  123   [8]  11 22 ...` (no timestamp unless -t a).
const LOG = /^\s*(?:\((\d+(?:\.\d+)?)\)\s+)?(\S+)\s+([0-9A-Fa-f]{3}|[0-9A-Fa-f]{8})(##?)([0-9A-Fa-fRr.]*)\s*$/;
const TERM = /^\s*(?:\((\d+(?:\.\d+)?)\)\s+)?(\S+)\s+([0-9A-Fa-f]{3,8})\s+\[(\d+)\]\s*((?:[0-9A-Fa-f]{2}\s*)*)$/;
const hexBytes = (s) => { const a = []; for (let i = 0; i + 1 < s.length; i += 2) a.push(parseInt(s.substr(i, 2), 16)); return a; };

/** one line -> frame {t, iface, id, ext, rtr, fd, brs, esi, dlc, data} | null (blank/comment/unparseable) */
export function parseCandumpLine(line) {
  let m = LOG.exec(line);
  if (m) {
    const [, ts, iface, ids, sep, rest] = m, ext = ids.length === 8, id = parseInt(ids, 16);
    const fr = { t: ts === undefined ? null : parseFloat(ts), iface, id, ext, rtr: false, fd: false, brs: false, esi: false, dlc: 0, data: [] };
    if (sep === '##') {
      if (!rest.length) return null;
      const fl = parseInt(rest[0], 16), hx = rest.slice(1).replace(/\./g, '');
      if (hx.length % 2 || /[Rr]/.test(rest)) return null;
      fr.fd = true; fr.brs = !!(fl & 1); fr.esi = !!(fl & 2); fr.data = hexBytes(hx); fr.dlc = fr.data.length;
    } else if (rest[0] === 'R' || rest[0] === 'r') {
      fr.rtr = true; const d = rest.slice(1); fr.dlc = d.length ? parseInt(d, 16) : 0; if (!(fr.dlc >= 0 && fr.dlc <= 15)) return null;
    } else {
      const hx = rest.replace(/\./g, '');
      if (hx.length % 2 || hx.length > 16 || /[Rr]/.test(hx)) return null;
      fr.data = hexBytes(hx); fr.dlc = fr.data.length;
    }
    return fr;
  }
  m = TERM.exec(line);
  if (m) {
    const ext = m[3].length > 3, data = m[5].trim() ? m[5].trim().split(/\s+/).map(h => parseInt(h, 16)) : [];
    return { t: m[1] === undefined ? null : parseFloat(m[1]), iface: m[2], id: parseInt(m[3], 16), ext, rtr: false, fd: data.length > 8, brs: false, esi: false, dlc: +m[4], data };
  }
  return null;
}

/** whole file text -> {frames, bad} (bad = 1-based numbers of non-blank lines that did not parse). */
export function parseCandump(text) {
  const frames = [], bad = []; const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i].trim(); if (!ln || ln[0] === '#') continue;
    const f = parseCandumpLine(ln); if (f) frames.push(f); else bad.push(i + 1);
  }
  return { frames, bad };
}

const key = (f) => (f.ext ? 'x' : 's') + f.id + (f.rtr ? 'r' + f.dlc : f.fd ? 'f' : 'c') + ':' + f.data.join(',');

/** Compare scope-decoded frames (decodeCan/decodeCanFd .frames, t0 in s from capture start) with a candump.
 *  Frames are paired in order by ID + format + data (scope frames with CRC errors are never paired: an adapter drops them).
 *  The clock offset is the median of (candump time - scope time) over pairs; pairs further than opts.tol seconds from it
 *  are reported in .skewed. opts: lookahead (default 40 candump frames), tol (default 5 ms), iface.
 *  Returns {pairs:[{scope,dump,dt}], onlyScope, onlyDump, skewed, offset, ok, summary}. onlyDump only lists frames that fall
 *  inside the matched time span (the scope sees just a window of the log). */
export function matchFrames(scope, dump, opts = {}) {
  const look = opts.lookahead || 40, tol = opts.tol === undefined ? 0.005 : opts.tol;
  const dm = opts.iface ? dump.filter(f => f.iface === opts.iface) : dump;
  const usedD = new Uint8Array(dm.length), pairs = [], onlyScope = [];
  let j = 0;
  for (const s of scope) {
    if (s.crcOk === false || s.error === 'CRC mismatch') { onlyScope.push(s); continue; }
    const k = key(s); let hit = -1;
    for (let q = j; q < Math.min(dm.length, j + look); q++) if (!usedD[q] && key(dm[q]) === k) { hit = q; break; }
    if (hit < 0) { onlyScope.push(s); continue; }
    usedD[hit] = 1; pairs.push({ scope: s, dump: dm[hit], dt: dm[hit].t === null ? null : dm[hit].t - s.t0 }); j = hit + 1;
  }
  const dts = pairs.map(p => p.dt).filter(v => v !== null).sort((a, b) => a - b);
  const offset = dts.length ? dts[dts.length >> 1] : null;
  const skewed = offset === null ? [] : pairs.filter(p => p.dt !== null && Math.abs(p.dt - offset) > tol);
  let onlyDump = [];
  if (pairs.length) {
    const lo = dm.indexOf(pairs[0].dump), hi = dm.indexOf(pairs[pairs.length - 1].dump);
    onlyDump = dm.filter((f, i) => i > lo && i < hi && !usedD[i]);
  }
  const ok = scope.length > 0 && !onlyScope.length && !onlyDump.length && !skewed.length;
  const summary = pairs.length + ' из ' + scope.length + ' кадров прибора найдено в candump' +
    (onlyScope.length ? ', только на приборе: ' + onlyScope.length : '') + (onlyDump.length ? ', только у адаптера: ' + onlyDump.length : '') +
    (skewed.length ? ', расхождение по времени: ' + skewed.length : '') + (offset !== null ? ', сдвиг часов ' + offset.toFixed(6) + ' с' : '');
  return { pairs, onlyScope, onlyDump, skewed, offset, ok, summary };
}
