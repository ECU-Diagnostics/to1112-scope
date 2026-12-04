/* Чтение записей пуска TO1R v1 (формат — rust/scoped/src/rec.rs): потоковый разбор, вольты как в CSV-экспорте сервера,
 * разрывы, свёртка для обзора и анализа.  Работает и в странице, и в Web Worker, и в node (module.exports).
 *
 *   Reader      — push(Uint8Array) по кускам; события onHeader(h), onMeta(m), onChunk(c).  c.c1/c.c2 — view в буфер, живёт только внутри вызова.
 *   Binner      — сворачивает чанки в бины по времени (W бинов/с): mean/min/max в вольтах на канал + список разрывов.
 *   pump(url,o,h) — fetch + Reader потоком в свои обработчики.
 *   load(url,o) — pump + Binner (память ~ W·длина, а не размер файла).
 *   parseAll(buf) — малые файлы целиком (тесты): {header, metas, chunks[{...,v1,v2 в вольтах}], gaps}.
 * Время: 0 = первый сохранённый отсчёт (предыстория включена); дыра = флаг SF_GAP и/или скачок index в том же seg;
 * скачок index добавляет (index - ожидаемый)/sr к времени (как write_csv на сервере). */
(function (root) {
  'use strict';
  const SF_GAP = 1, SF_PEAK = 8, HDR = 40, MAX_REC = 64 << 20;
  const td = typeof TextDecoder !== 'undefined' ? new TextDecoder() : null;
  const utf8 = (u8) => (td ? td.decode(u8) : Buffer.from(u8).toString('utf8'));
  const DEF = { zero: 128, cpd: 25, vdiv: 1, on: true };

  /** таблица кодов АЦП -> вольты для канала meta.ch[k] (как volt_lut на сервере, без округления до 5 знаков) */
  function lut(c) {
    c = Object.assign({}, DEF, c || {});
    const t = new Float32Array(256), cpd = Math.max(1e-9, +c.cpd || 25);
    for (let s = 0; s < 256; s++) t[s] = (s - c.zero) / cpd * c.vdiv;
    return t;
  }
  /** meta.ch -> два LUT (канал вне meta — значения по умолчанию, как на сервере) */
  function lutsOf(m) {
    const a = m && Array.isArray(m.ch) ? m.ch : null;
    return a ? [lut(a[0]), lut(a[1])] : [lut(DEF), lut(DEF)];
  }

  /** TO1S-чанк (40 байт заголовка + CH1[n] + CH2[n] если nch=2 [+4 байта min/max]) */
  function parseChunk(b) {
    if (b.length < HDR || b[0] !== 0x54 || b[1] !== 0x4f || b[2] !== 0x31 || b[3] !== 0x53) return null;
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const index = Number(dv.getBigUint64(4, true)), seg = dv.getUint32(12, true), n = dv.getUint32(16, true);
    const flags = b[20], nch = b[21];
    if (nch < 1 || nch > 2 || b.length !== HDR + nch * n + (flags & SF_PEAK ? 4 : 0)) return null;
    const t = HDR + nch * n;
    return { index, seg, n, flags: flags & ~SF_PEAK, nch, sr: dv.getFloat64(24, true), t_end: dv.getFloat64(32, true),
      c1: b.subarray(HDR, HDR + n), c2: nch > 1 ? b.subarray(HDR + n, HDR + 2 * n) : null,
      pk: flags & SF_PEAK ? [b[t], b[t + 1], b[t + 2], b[t + 3]] : null };
  }

  class Reader {
    constructor(h) {
      Object.assign(this, { onHeader: null, onMeta: null, onChunk: null, error: '', state: 0, buf: null, header: null }, h || {});
      this.bytes = 0;
    }
    push(u8) {
      if (this.error) return;
      this.bytes += u8.length;
      let b = u8;
      if (this.buf && this.buf.length) { b = new Uint8Array(this.buf.length + u8.length); b.set(this.buf); b.set(u8, this.buf.length); }
      let p = 0;
      const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
      for (;;) {
        if (this.state === 0) {
          if (b.length - p < 12) break;
          if (b[p] !== 0x54 || b[p + 1] !== 0x4f || b[p + 2] !== 0x31 || b[p + 3] !== 0x52) { this.error = 'это не файл TO1R'; return; }
          const ver = dv.getUint16(p + 4, true), hl = dv.getUint32(p + 8, true);
          if (ver !== 1) { this.error = 'версия TO1R ' + ver + ' не поддерживается'; return; }
          if (hl > 16 << 20) { this.error = 'заголовок слишком большой'; return; }
          if (b.length - p < 12 + hl) break;
          try { this.header = JSON.parse(utf8(b.subarray(p + 12, p + 12 + hl))); } catch (e) { this.error = 'заголовок не разобран'; return; }
          p += 12 + hl; this.state = 1;
          if (this.onHeader) this.onHeader(this.header);
        } else {
          if (b.length - p < 5) break;
          const tag = b[p], len = dv.getUint32(p + 1, true);
          if (len > MAX_REC) { this.error = 'запись повреждена (длина)'; return; }
          if (b.length - p - 5 < len) break;
          const pl = b.subarray(p + 5, p + 5 + len);
          p += 5 + len;
          if (tag === 0x4d) {
            let m; try { m = JSON.parse(utf8(pl)); } catch (e) { this.error = 'запись M повреждена'; return; }
            if (this.onMeta) this.onMeta(m);
          } else if (tag === 0x43) {
            const c = parseChunk(pl);
            if (!c) { this.error = 'запись C повреждена'; return; }
            if (this.onChunk) this.onChunk(c);
          }   // неизвестный тег — пропуск (совместимость вперёд)
        }
      }
      this.buf = p < b.length ? b.slice(p) : null;   // копия хвоста: чужой буфер не держим
    }
    /** конец данных: хвоста быть не должно */
    end() {
      if (!this.error && !this.header) this.error = 'файл пуст или обрезан';
      else if (!this.error && this.buf && this.buf.length) this.error = 'файл обрезан (хвост ' + this.buf.length + ' Б отброшен)';
      return !this.error;
    }
  }

  /** учёт времени и разрывов: track(c) -> {t0, gap, lost}, t0 — время первого отсчёта чанка */
  class Clock {
    constructor() { this.t = 0; this.next = null; this.gaps = []; }
    track(c) {
      let gap = (c.flags & SF_GAP) !== 0, lost = 0;
      if (this.next && this.next.seg === c.seg && c.index > this.next.index) {
        lost = c.index - this.next.index;
        this.t += lost / c.sr; gap = true;
      }
      const t0 = this.t;
      if (gap) this.gaps.push({ t: t0, lost, lostS: lost / c.sr, seg: c.seg, flag: (c.flags & SF_GAP) !== 0 });
      this.t += c.n / c.sr;
      this.next = { seg: c.seg, index: c.index + c.n };
      return { t0, gap, lost };
    }
  }

  function parseAll(buf) {
    const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf), out = { header: null, metas: [], chunks: [], gaps: [], error: '' };
    let luts = [lut(DEF), lut(DEF)];
    const clk = new Clock();
    const r = new Reader({
      onHeader: (h) => { out.header = h; },
      onMeta: (m) => { out.metas.push(m); luts = lutsOf(m); },
      onChunk: (c) => {
        const k = clk.track(c), v1 = new Float32Array(c.n), v2 = c.c2 ? new Float32Array(c.n) : null;
        for (let i = 0; i < c.n; i++) { v1[i] = luts[0][c.c1[i]]; if (v2) v2[i] = luts[1][c.c2[i]]; }
        out.chunks.push({ seg: c.seg, index: c.index, n: c.n, nch: c.nch, sr: c.sr, t0: k.t0, gap: k.gap, lost: k.lost, pk: c.pk, v1, v2 });
      },
    });
    r.push(u8); r.end();
    out.gaps = clk.gaps; out.error = r.error;
    return out;
  }

  /** Свёртка потока в бины по времени (W бинов/с, фактически min(W, sr)). Пустые бины (дыры) заполняются удержанием,
   *  их диапазоны — в holes. */
  class Binner {
    constructor(W, expectS) {
      this.Wmax = W || 10000; this.W = 0; this.cap = 0; this.nb = 0; this.maxBins = 4e6;
      this.expect = Math.max(1, Math.ceil((expectS || 10) * this.Wmax * 1.05));
      this.clock = new Clock(); this.luts = [lut(DEF), lut(DEF)]; this.nch = 1; this.ch = null;
      this.clipN = [0, 0]; this.samples = 0; this.segs = []; this.srMin = Infinity; this.srMax = 0; this.truncated = false;
    }
    onMeta(m) { this.luts = lutsOf(m); }
    alloc(cap) {
      const g = (old, T, fill) => { const a = new T(cap); if (fill !== undefined) a.fill(fill); if (old) a.set(old.subarray(0, Math.min(old.length, cap))); return a; };
      const mk = (o) => ({ sum: g(o && o.sum, Float64Array), cnt: g(o && o.cnt, Uint32Array),
        vmn: g(o && o.vmn, Float32Array, Infinity), vmx: g(o && o.vmx, Float32Array, -Infinity) });
      this.ch = [mk(this.ch && this.ch[0]), mk(this.ch && this.ch[1])]; this.cap = cap;
    }
    onChunk(c) {
      const k = this.clock.track(c);
      this.samples += c.n; this.nch = Math.max(this.nch, c.nch);
      if (c.sr < this.srMin) this.srMin = c.sr;
      if (c.sr > this.srMax) this.srMax = c.sr;
      if (!this.segs.length || this.segs[this.segs.length - 1].seg !== c.seg) this.segs.push({ seg: c.seg, t: k.t0, sr: c.sr });
      if (!this.W) { this.W = Math.max(1, Math.min(this.Wmax, Math.floor(c.sr))); this.alloc(this.expect); }
      const W = this.W, step = W / c.sr, base = k.t0 * W;
      const last = Math.floor(base + (c.n - 1) * step);
      if (last >= this.maxBins) { this.truncated = true; return; }
      if (last >= this.cap) this.alloc(Math.max(last + 1, Math.ceil(this.cap * 1.5)));
      if (last + 1 > this.nb) this.nb = last + 1;
      for (let q = 0; q < c.nch; q++) {
        const B = this.ch[q], codes = q ? c.c2 : c.c1, lt = this.luts[q], sum = B.sum, cnt = B.cnt, vmn = B.vmn, vmx = B.vmx;
        let clip = 0;
        for (let i = 0; i < c.n; i++) {
          const b = (base + i * step) | 0, code = codes[i], v = lt[code];
          sum[b] += v; cnt[b]++;
          if (v < vmn[b]) vmn[b] = v;
          if (v > vmx[b]) vmx[b] = v;
          if (code === 0 || code === 255) clip++;
        }
        this.clipN[q] += clip;
        if (c.pk) {   // аппаратные min/max между отсчётами расширяют огибающую
          const b = (base + (c.n >> 1) * step) | 0, lo = lt[c.pk[2 * q]], hi = lt[c.pk[2 * q + 1]];
          if (lo < vmn[b]) vmn[b] = lo;
          if (hi > vmx[b]) vmx[b] = hi;
        }
      }
    }
    /** -> {W, n, nch, mean[], min[], max[], filled, holes[[b0,b1)], gaps, segs, samples, clip[], srMin, srMax, duration, truncated} */
    finish() {
      const n = this.nb, out = { W: this.W || this.Wmax, n, nch: this.nch, mean: [], min: [], max: [], filled: 0, holes: [], gaps: this.clock.gaps,
        segs: this.segs, samples: this.samples, clip: [this.samples ? this.clipN[0] / this.samples : 0, this.samples ? this.clipN[1] / this.samples : 0],
        srMin: isFinite(this.srMin) ? this.srMin : 0, srMax: this.srMax, duration: this.clock.t, truncated: this.truncated };
      for (let q = 0; q < this.nch; q++) {
        const B = this.ch[q], me = new Float32Array(n), mn = new Float32Array(n), mx = new Float32Array(n);
        let pm = 0, pn = 0, px = 0, filled = 0, hole = -1;
        for (let b = 0; b < n; b++) {
          if (B.cnt[b]) { pm = B.sum[b] / B.cnt[b]; pn = B.vmn[b]; px = B.vmx[b]; if (hole >= 0) { if (q === 0) out.holes.push([hole, b]); hole = -1; } }
          else { filled++; if (hole < 0) hole = b; }
          me[b] = pm; mn[b] = pn; mx[b] = px;
        }
        if (q === 0) { if (hole >= 0) out.holes.push([hole, n]); out.filled = filled; }
        out.mean.push(me); out.min.push(mn); out.max.push(mx);
      }
      return out;
    }
  }

  /** Скачать потоком в обработчики Reader h {onHeader, onMeta, onChunk}. o: {onProgress(done,total), signal, fetch}. -> Promise<Reader> */
  async function pump(url, o, h) {
    o = o || {};
    const f = o.fetch || root.fetch.bind(root);
    const resp = await f(url, { signal: o.signal });
    if (!resp.ok) throw new Error('сервер ответил ' + resp.status);
    const total = +resp.headers.get('content-length') || 0;
    const rd = new Reader(h);
    if (resp.body && resp.body.getReader) {
      const R = resp.body.getReader();
      for (;;) {
        const { done, value } = await R.read();
        if (done) break;
        rd.push(value);
        if (rd.error) { try { R.cancel(); } catch (e) { /* ignore */ } break; }
        if (o.onProgress) o.onProgress(rd.bytes, total);
      }
    } else {
      rd.push(new Uint8Array(await resp.arrayBuffer()));
    }
    rd.end();
    return rd;
  }

  /** Скачать и свернуть. o: {W, onProgress(done,total), signal, fetch}. -> Promise<{header, bin, bytes}> (обрезанный файл: bin.warning) */
  async function load(url, o) {
    o = o || {};
    let bin = null, header = null;
    const rd = await pump(url, o, {
      onHeader: (h) => { header = h; bin = new Binner(o.W, h.duration_s); },
      onMeta: (m) => bin && bin.onMeta(m),
      onChunk: (c) => bin.onChunk(c),
    });
    if (!bin || !bin.samples) throw new Error(rd.error || 'в записи нет данных');
    const out = bin.finish();
    if (rd.error) out.warning = rd.error;
    return { header, bin: out, bytes: rd.bytes };
  }

  const api = { Reader, Binner, Clock, parseChunk, parseAll, pump, load, lut, lutsOf, SF_GAP, SF_PEAK };
  root.To1r = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : (typeof self !== 'undefined' ? self : globalThis));
