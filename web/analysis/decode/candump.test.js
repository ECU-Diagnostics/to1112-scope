import { parseCandump, parseCandumpLine, matchFrames } from './candump.js';
import { check, done } from '../testutil.js';
const P = parseCandumpLine;
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
{ const f = P('(1698412345.123456) can0 123#DEADBEEF');
  check('classic std', f && f.t === 1698412345.123456 && f.iface === 'can0' && f.id === 0x123 && !f.ext && !f.fd && !f.rtr && eq(f.data, [0xDE, 0xAD, 0xBE, 0xEF]) && f.dlc === 4); }
{ const f = P('(0.000001) vcan0 1ABCDE12#0011'); check('classic ext (8 digits)', f.ext && f.id === 0x1ABCDE12 && eq(f.data, [0, 0x11])); }
{ const f = P('(1.5) can0 7FF#'); check('empty data', f && f.id === 0x7FF && f.data.length === 0 && f.dlc === 0 && !f.rtr); }
{ const f = P('(1.5) can0 123#R'); check('RTR', f.rtr && f.dlc === 0 && f.data.length === 0); const g = P('(1.5) can0 123#R4'); check('RTR with dlc', g.rtr && g.dlc === 4); }
{ const f = P('(1698412345.5) can0 123##1AABBCC'); check('FD BRS', f.fd && f.brs && !f.esi && eq(f.data, [0xAA, 0xBB, 0xCC]), JSON.stringify(f)); }
{ const f = P('(1.0) can0 123##3' + '00'.repeat(64)); check('FD BRS+ESI 64B', f.fd && f.brs && f.esi && f.data.length === 64 && f.dlc === 64); }
{ const f = P('(1.0) can0 123##0'); check('FD flags 0, no data', f.fd && !f.brs && !f.esi && f.data.length === 0); }
{ const f = P('(1.0) can0 12345678##2DEAD'); check('FD ext ESI', f.fd && f.ext && f.esi && !f.brs && f.id === 0x12345678); }
{ const f = P('(1.0) can0 123#DE.AD.BE'); check('dotted bytes', eq(f.data, [0xDE, 0xAD, 0xBE])); }
{ const f = P('  can0  123   [3]  11 22 33'); check('terminal form', f && f.id === 0x123 && f.dlc === 3 && eq(f.data, [0x11, 0x22, 0x33]) && f.t === null); }
{ const f = P('  can0  12345678   [0]'); check('terminal form ext no data', f && f.ext && f.data.length === 0); }
check('garbage -> null', P('hello') === null && P('(1.0) can0 12#00') === null && P('(1.0) can0 123#ABC') === null && P('(1.0) can0 123##') === null);
{ const r = parseCandump('# comment\r\n(1.0) can0 123#11\r\n\r\nbad line\n(2.0) can0 456##1AA\n(3.0) can0 7#00\n');
  check('file parse', r.frames.length === 2 && eq(r.bad, [4, 6]) && r.frames[1].fd, JSON.stringify(r.bad)); }

// ---- matching
const sc = (id, data, t0, extra) => Object.assign({ id, ext: false, rtr: false, fd: false, brs: false, esi: false, dlc: data.length, data, t0, crcOk: true, error: null }, extra);
const dp = (id, data, t, extra) => Object.assign({ t, iface: 'can0', id, ext: false, rtr: false, fd: false, brs: false, esi: false, dlc: data.length, data }, extra);
{ const scope = [sc(0x100, [1, 2], 0.001), sc(0x200, [3], 0.010, { fd: true, brs: true }), sc(0x100, [1, 2], 0.020)];
  const dump = [dp(0x050, [9], 99.0), dp(0x100, [1, 2], 100.0011), dp(0x200, [3], 100.0100, { fd: true, brs: true }), dp(0x100, [1, 2], 100.0210)];
  const m = matchFrames(scope, dump);
  check('match all, offset ~99.999', m.pairs.length === 3 && !m.onlyScope.length && !m.onlyDump.length && Math.abs(m.offset - 99.9999) < 1e-3 && m.skewed.length === 0 && m.ok, m.summary);
  const m2 = matchFrames(scope, dump.filter(f => f.id !== 0x200));
  check('scope-only frame detected', !m2.ok && m2.onlyScope.length === 1 && m2.onlyScope[0].id === 0x200 && m2.pairs.length === 2); }
{ const scope = [sc(0x100, [1], 0.0), sc(0x300, [5], 0.01)]; const dump = [dp(0x100, [1], 5.0), dp(0x222, [7], 5.005), dp(0x300, [5], 5.01)];
  const m = matchFrames(scope, dump); check('adapter-only frame between matches', m.onlyDump.length === 1 && m.onlyDump[0].id === 0x222 && !m.ok); }
{ const scope = [sc(0x100, [1], 0.0), sc(0x100, [1], 0.5), sc(0x100, [1], 1.0)]; const dump = [dp(0x100, [1], 10.0), dp(0x100, [1], 10.5), dp(0x100, [1], 11.1)];
  const m = matchFrames(scope, dump); check('time skew reported', m.skewed.length === 1 && m.skewed[0].scope.t0 === 1.0, m.summary); }
{ const m = matchFrames([sc(0x100, [1], 0, { crcOk: false, error: 'CRC mismatch' })], [dp(0x100, [1], 1)]); check('CRC-bad scope frame is not paired', m.pairs.length === 0 && m.onlyScope.length === 1); }
{ const m = matchFrames([sc(0x100, [1], 0), sc(0x100, [2], 0.1, { fd: true })], [dp(0x100, [1], 1), dp(0x100, [2], 1.1)]); check('fd vs classic distinguished', m.pairs.length === 1 && m.onlyScope.length === 1); }
{ const m = matchFrames([sc(0x100, [1], 0)], [dp(0x100, [1], null)]); check('no timestamps still pair', m.pairs.length === 1 && m.offset === null && m.ok); }
done();
