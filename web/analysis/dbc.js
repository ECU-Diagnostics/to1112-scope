// dbc.js - minimal DBC (CAN database) parser + signal decode/encode.
// Supports BO_/SG_ (Intel @1 and Motorola @0, signed, factor/offset, min/max, unit, simple multiplexing m<N>/M) and VAL_.
// Signals up to 53 bits are exact (JS Number); wider ones lose low bits.

const SG_RE = /^\s*SG_\s+(\w+)\s*(M|m\d+M?)?\s*:\s*(\d+)\|(\d+)@([01])([+-])\s*\(\s*([^,\s]+)\s*,\s*([^)\s]+)\s*\)\s*\[\s*([^|\s]*)\s*\|\s*([^\]\s]*)\s*\]\s*"([^"]*)"\s*(.*)$/;
const BO_RE = /^BO_\s+(\d+)\s+(\w+)\s*:\s*(\d+)\s+(\S+)/;

/** @returns {{messages:Array, std:Map, ext:Map, byName:Map}} */
export function parseDbc(text) {
  const db = { messages: [], std: new Map(), ext: new Map(), byName: new Map() };
  let cur = null;
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    let m;
    if ((m = BO_RE.exec(line))) {
      const raw = Number(m[1]), ext = raw >= 0x80000000;       // bit 31 = extended; J1939 DBCs (Vector) also set bit 30 (0xC0000000)
      cur = { id: ext ? raw & 0x1FFFFFFF : raw, ext, name: m[2], dlc: Number(m[3]), sender: m[4], signals: [], bySignal: new Map(), muxSel: null };
      db.messages.push(cur); (ext ? db.ext : db.std).set(cur.id, cur); db.byName.set(cur.name, cur);
    } else if (cur && (m = SG_RE.exec(line))) {
      const mux = m[2] || null;
      const s = { name: m[1], start: Number(m[3]), len: Number(m[4]), little: m[5] === '1', signed: m[6] === '-',
        factor: Number(m[7]), offset: Number(m[8]), min: Number(m[9]), max: Number(m[10]), unit: m[11], receivers: m[12].trim(),
        mux: mux === null ? null : mux[0] === 'M' ? 'M' : Number(mux.slice(1).replace('M', '')), values: null };
      if (mux && mux[0] === 'M') cur.muxSel = s;
      cur.signals.push(s); cur.bySignal.set(s.name, s);
    } else if ((m = /^VAL_\s+(\d+)\s+(\w+)\s+(.*);\s*$/.exec(line))) {
      const raw = Number(m[1]), id = raw >= 0x80000000 ? raw & 0x1FFFFFFF : raw;
      const msg = (raw >= 0x80000000 ? db.ext : db.std).get(id); const sig = msg && msg.bySignal.get(m[2]);
      if (sig) { sig.values = new Map(); const re = /(-?\d+)\s+"([^"]*)"/g; let t; while ((t = re.exec(m[3]))) sig.values.set(Number(t[1]), t[2]); }
    }
  }
  return db;
}

/** Bit positions (byte*8+bit, LSB-of-signal first for Intel / MSB first for Motorola) used by a signal. */
export function signalBits(s) {
  const out = []; let p = s.start;
  for (let i = 0; i < s.len; i++) {
    out.push(p);
    if (s.little) p++; else p = (p & 7) === 0 ? p + 15 : p - 1;
  }
  return out;
}

export function extractRaw(data, s) {
  let raw = 0, p = s.start; const L = data.length;
  if (s.little) { for (let i = 0; i < s.len; i++, p++) { const by = p >> 3; if (by < L && (data[by] >> (p & 7)) & 1) raw += 2 ** i; } }
  else { for (let i = 0; i < s.len; i++) { const by = p >> 3; raw = raw * 2 + (by < L ? (data[by] >> (p & 7)) & 1 : 0); p = (p & 7) === 0 ? p + 15 : p - 1; } }
  if (s.signed && s.len > 0 && raw >= 2 ** (s.len - 1)) raw -= 2 ** s.len;
  return raw;
}

export function insertRaw(data, s, raw) {
  if (s.signed && raw < 0) raw += 2 ** s.len;
  let p = s.start;
  if (s.little) {
    for (let i = 0; i < s.len; i++, p++) { const by = p >> 3; if (by >= data.length) continue; const b = Math.floor(raw / 2 ** i) % 2; data[by] = (data[by] & ~(1 << (p & 7))) | (b << (p & 7)); }
  } else {
    for (let i = 0; i < s.len; i++) { const by = p >> 3; const b = Math.floor(raw / 2 ** (s.len - 1 - i)) % 2; if (by < data.length) data[by] = (data[by] & ~(1 << (p & 7))) | (b << (p & 7)); p = (p & 7) === 0 ? p + 15 : p - 1; }
  }
}

export function findMessage(db, id, ext) {
  if (ext === undefined) return db.std.get(id) || (id > 0x7FF ? db.ext.get(id) : undefined) || db.ext.get(id);
  return (ext ? db.ext : db.std).get(id);
}

/** Decode a frame. Returns {message, signals:{name:{value,raw,unit,label}}} or null if the id is unknown.
 *  ext: true/false/undefined (undefined: ids > 0x7FF are looked up as extended). */
export function decode(db, id, data, ext) {
  const msg = findMessage(db, id, ext); if (!msg) return null;
  let sel = null; if (msg.muxSel) sel = extractRaw(data, msg.muxSel);
  const sigs = {};
  for (const s of msg.signals) {
    if (s.mux !== null && s.mux !== 'M' && s.mux !== sel) continue;
    const raw = extractRaw(data, s);
    sigs[s.name] = { value: raw * s.factor + s.offset, raw, unit: s.unit, label: s.values ? s.values.get(raw) : undefined };
  }
  return { message: msg.name, id: msg.id, signals: sigs };
}

/** Encode physical values {name: value} into a Uint8Array(dlc) (unspecified signals = 0). */
export function encode(db, idOrName, values, ext) {
  const msg = typeof idOrName === 'string' ? db.byName.get(idOrName) : findMessage(db, idOrName, ext); if (!msg) return null;
  const data = new Uint8Array(msg.dlc);
  for (const s of msg.signals) if (values[s.name] !== undefined) insertRaw(data, s, Math.round((values[s.name] - s.offset) / s.factor));
  return data;
}
