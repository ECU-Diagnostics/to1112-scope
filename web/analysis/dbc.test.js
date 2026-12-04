import fs from 'node:fs';
import os from 'node:os';
import { parseDbc, decode, encode, signalBits, extractRaw, insertRaw } from './dbc.js';
import { check, near, done, rnd, reseed } from './testutil.js';
reseed(77);
const DIR = os.homedir() + '/to1112/ext/opendbc/opendbc/dbc/';
// hand-made DBC: intel/motorola/signed/factor/offset/VAL_/mux/extended
const txt = `
BO_ 256 ENGINE: 8 ECU
 SG_ RPM : 0|16@1+ (0.25,0) [0|16383] "rpm" Vector__XXX
 SG_ TEMP : 16|8@1+ (1,-40) [-40|215] "C" Vector__XXX
 SG_ TORQ : 24|12@1- (0.5,0) [-1024|1023] "Nm" Vector__XXX
 SG_ GEAR : 36|4@1+ (1,0) [0|15] "" Vector__XXX
BO_ 512 MOTO: 8 ECU
 SG_ ANGLE : 7|16@0- (0.1,0) [-3276.8|3276.7] "deg" Vector__XXX
 SG_ SPD : 23|12@0+ (0.01,0) [0|40.95] "m/s" Vector__XXX
 SG_ FLAG : 39|1@0+ (1,0) [0|1] "" Vector__XXX
BO_ 2147484160 EXTMUX: 8 ECU
 SG_ SEL M : 0|2@1+ (1,0) [0|3] "" Vector__XXX
 SG_ A m0 : 8|8@1+ (1,0) [0|255] "" Vector__XXX
 SG_ B m1 : 8|8@1+ (2,0) [0|510] "" Vector__XXX
VAL_ 256 GEAR 0 "P" 1 "R" 2 "N" 3 "D" ;
`;
{
  const db = parseDbc(txt);
  check('parse counts', db.messages.length === 3 && db.std.get(256).signals.length === 4 && db.ext.has(512) );
  const d = Uint8Array.from([0x40, 0x1F, 90, 0xFE, 0xE7, 0x35, 0, 0]);   // RPM raw 0x1F40=8000 -> 2000 rpm ; TEMP raw 90 -> 50 ; TORQ raw (0xFE | (0x7 & 0xF)<<8)=...
  const r = decode(db, 256, d);
  check('intel unsigned + factor', r.signals.RPM.value === 2000 && r.signals.RPM.unit === 'rpm');
  check('offset', r.signals.TEMP.value === 50);
  const torqRaw = 0xFE | ((0xE7 & 0x0F) << 8); const torqS = torqRaw >= 2048 ? torqRaw - 4096 : torqRaw;
  check('intel signed 12 bit crossing bytes', r.signals.TORQ.raw === torqS && r.signals.TORQ.value === torqS * 0.5, torqS);
  check('VAL_ label', r.signals.GEAR.raw === 0xE && r.signals.GEAR.label === undefined && decode(db, 256, Uint8Array.from([0, 0, 0, 0, 0x30, 0, 0, 0])).signals.GEAR.label === 'D');
  // motorola: ANGLE start bit 7, len 16: byte0 = high byte, byte1 = low byte
  const m = decode(db, 512, Uint8Array.from([0xFF, 0x38, 0x01, 0x2C, 0x80, 0, 0, 0]));   // 0xFF38 = -200 -> -20.0
  check('motorola signed big-endian', near(m.signals.ANGLE.value, -20, 1e-9), m.signals.ANGLE.value);
  // SPD: start 23 (byte2 bit7), len 12: byte2 (0x01) high 8, byte3 high nibble (0x2C>>4=2): 0x012 =18? -> (0x01<<4)|2 = 0x12 = 18 -> 0.18
  check('motorola unsigned cross-byte', near(m.signals.SPD.value, 0.18, 1e-9), m.signals.SPD.raw);
  check('motorola single bit', m.signals.FLAG.raw === 1);
  const e1 = decode(db, 0x200, Uint8Array.from([1, 7, 0, 0, 0, 0, 0, 0]), true), e0 = decode(db, 0x200, Uint8Array.from([0, 7, 0, 0, 0, 0, 0, 0]), true);
  check('multiplex', e0.signals.A.value === 7 && !('B' in e0.signals) && e1.signals.B.value === 14 && !('A' in e1.signals));
  check('unknown id -> null', decode(db, 0x999, new Uint8Array(8)) === null);
  const enc = encode(db, 'ENGINE', { RPM: 2000, TEMP: 50, TORQ: -100.5, GEAR: 3 });
  const back = decode(db, 256, enc); check('encode/decode roundtrip', back.signals.RPM.value === 2000 && back.signals.TEMP.value === 50 && back.signals.TORQ.value === -100.5 && back.signals.GEAR.label === 'D');
}
// real opendbc files: parse, then roundtrip every non-overlapping message with random raw values
let nFiles = 0, nMsg = 0, nSig = 0, nRt = 0, bad = 0;
if (fs.existsSync(DIR)) {
  for (const f of fs.readdirSync(DIR).filter(f => f.endsWith('.dbc'))) {
    const db = parseDbc(fs.readFileSync(DIR + f, 'latin1')); nFiles++; nMsg += db.messages.length;
    for (const msg of db.messages) {
      nSig += msg.signals.length;
      const used = new Set(); let overlap = false, oob = false;
      for (const s of msg.signals) { if (s.mux !== null) { overlap = true; break; } for (const b of signalBits(s)) { if (used.has(b)) overlap = true; used.add(b); if ((b >> 3) >= msg.dlc) oob = true; } }
      if (overlap || oob || msg.dlc > 8) continue;
      const d = new Uint8Array(msg.dlc), want = [];
      for (const s of msg.signals) { const span = Math.min(s.len, 32); let raw = Math.floor(rnd() * 2 ** span); if (s.signed && s.len <= 32) raw -= 2 ** (span - 1); if (!s.signed && s.len > 32) raw = Math.floor(rnd() * 2 ** 32); insertRaw(d, s, raw); want.push(raw); }
      msg.signals.forEach((s, i) => { nRt++; if (extractRaw(d, s) !== want[i]) bad++; });
    }
  }
  check('parsed real opendbc corpus', nFiles > 50 && nMsg > 3000 && nSig > 15000, nFiles + ' files, ' + nMsg + ' msgs, ' + nSig + ' signals');
  check('insert/extract roundtrip on corpus (Intel+Motorola)', nRt > 5000 && bad === 0, nRt + ' signals, ' + bad + ' bad');
  const toy = parseDbc(fs.readFileSync(DIR + 'toyota_2017_ref_pt.dbc', 'latin1'));
  const sas = toy.byName.get('STEER_ANGLE_SENSOR');
  if (sas) { const f = encode(toy, 'STEER_ANGLE_SENSOR', { STEER_ANGLE: 12.5 }); const r = decode(toy, sas.id, f); check('toyota STEER_ANGLE_SENSOR roundtrip', near(r.signals.STEER_ANGLE.value, 12.5, 1e-9), JSON.stringify(r.signals.STEER_ANGLE)); }
  else check('toyota messages present', toy.messages.length > 20, toy.messages.length);
  const hy = parseDbc(fs.readFileSync(DIR + 'hyundai_2015_mcan.dbc', 'latin1')); check('hyundai parsed', hy.messages.length > 20, hy.messages.length);
  const pr = parseDbc(fs.readFileSync(DIR + 'toyota_prius_2010_pt.dbc', 'latin1')); const gm = pr.std.get(295); check('prius GEAR VAL_ labels', gm && gm.bySignal.get('GEAR').values.get(3) === 'D');
} else console.log('  (opendbc not found, corpus tests skipped)');
{ // J1939 DBC (Vector): extended flag with bit 30 set too (0xC0000000 + 29-bit id)
  const j = parseDbc('BO_ ' + (0xC0000000 + 0x18F00400) + ' EEC1: 8 ECU\n SG_ RPM : 24|16@1+ (0.125,0) [0|8031] "rpm" Vector__XXX\nVAL_ ' + (0xC0000000 + 0x18F00400) + ' RPM 0 "off" ;\n');
  check('J1939 0xC0000000 id', j.ext.has(0x18F00400) && j.messages[0].ext && j.messages[0].id === 0x18F00400, JSON.stringify(j.messages[0].id));
  check('J1939 VAL_ with 0xC0000000', j.ext.get(0x18F00400).bySignal.get('RPM').values && j.ext.get(0x18F00400).bySignal.get('RPM').values.get(0) === 'off');
}
done();
