# Analysis library (web/analysis/)

Plain ES modules, no dependencies, own code (libsigrokdecode was read for protocol details only).
Tests: `cd web/analysis && npm test` (or `node fft.test.js`, `node decode/can.test.js`, ...). 123 checks, all synthetic signals
generated in the tests (+ real DBC files read from `~/to1112/ext/opendbc`, never copied). Bench: `node web/analysis/bench.js`.

Conventions
- Sample input = float volts: `volts = (code - zero) * vdiv / cpd` (identical to `core.js voltLut`). Use `codesToVolts()` (measure.js)
  or the 256-entry LUT; `hires.js` functions take uint8 + `lut` directly.
- Time inside trigger/decoders is in SAMPLES (fractional); annotations also carry seconds (`t0/t1 = s/fs`).
- Hot paths write into caller buffers (Spectrum, Measurer, Trigger, Wave own their typed arrays; create once, reuse).
- `web/analysis/package.json` has `"type":"module"` only so `node` runs the tests; browsers ignore it.
  From the classic-script app use `const {Spectrum} = await import('./analysis/fft.js')` (server `static()` serves .js fine).

## fft.js
- `new RealFFT(n)` (n = 2^2..2^21): `.transform(x, re, im)` -> bins 0..n/2, unnormalised.
- `new Spectrum(n, 'rect'|'hann'|'flattop'|'blackmanharris')`: `.analyze(x, off=0, removeDc=false)` -> `.mag` (Float64Array n/2+1) = **peak volts of a sine in that bin**
  (coherent-gain corrected); `.cg .enbw .lobe`; `.setWindow(type)`; `.binHz(fs)`.
- `toDbv(mag,out)` (re 1 Vrms), `toDbm(mag,out,R=50)`; `SpectrumAverager(bins, 'rms'|'exp'|'peak'|'min', N)` `.add(mag)` `.result(out)` `.reset()`.
- `findPeaks(mag, df, {minAmp,minDist,max,from,ampRaw})` -> `[{bin,freq,amp,ampDb}]` (log-parabolic interpolation, <0.05 bin error with Hann/BH; use `ampRaw:true` for flat-top).
- `sineMetrics(spectrum, fs, {nHarm=9,f0})` -> `{f0,amp,thdDb,thdPct,snrDb,sinadDb,enob,sfdrDb,harmonics[]}` (alias-folded harmonics, window-lobe power sums normalised by ENBW). Best with BH or Hann, coherent or not.
- `waterfallRow(db, nbins, outUint8, outW, floorDb, ceilDb)`: max-pooled dB -> 0..255 row (push into an ImageData/GL texture row).
- `makeWindow(type, n, out)` -> `{cg,enbw,lobe}`.

## hires.js
- `boxcarDecimate(src, off, n, K, outFloat32, lut?)` (Hi-Res: +0.5*log2 K bits, `hiresGainBits(K)`), `envelopeDecimate(src,off,n,K,outMin,outMax,lut?)` (peak detect),
  `FrameAverager(len,N)` `.add(frame,lut?)` (cumulative then exponential, `reset()` on trigger/setting changes),
  `makeSincKernel(factor,a=8)` + `sincUpsample(src,start,n,kern,out,lut?,total?)` (Lanczos, output (n-1)*factor+1; pass `total`=whole buffer length so the window edges use real neighbours),
  `autoUpsampleFactor(pxPerSample)` -> 1/4/8/16/32.

## measure.js
- `new Measurer().measure(x, n, fs, {hyst, level, topBase})` -> `{vmax vmin vpp vmean vrms (AC+DC) vrmsAc vtop vbase vamp overshoot% preshoot% freq period riseTime fallTime posWidth negWidth duty% burstWidth rising falling cycleMean cycleRms}`
  (top/base = histogram modes so ringing does not distort them; freq from sub-sample mid-level crossings with 10% hysteresis; NaN = not measurable).
- `phaseDelay(a, b, n, fs)` -> `{delay s, phase deg (+ = B late), period, n}`; `findEdges(x,n,level,hyst,rise,fall)`; `histogram(x,n,bins,lo,hi,Uint32Array)`; `codesToVolts`.

## trigger.js
`new Trigger({type, ...})`, `feed(chunk, n)` returns k events in `t.pos[i]` (absolute fractional sample, stream-continuous across chunks) and `t.aux[i]`; `reset()`.
Types: `edge{slope,level,hyst}`, `pulse{polarity,cond:lt|gt|in|out,w1,w2}` (event at trailing edge, aux=width), `glitch{w1}`, `runt{polarity,lo,hi}` (aux=peak),
`timeout{slope,w1}` (also missing-pulse; event at lastEdge+w1), `window{lo,hi,mode}` (aux=+1 enter/-1 exit). Common: `holdoff`, `maxEvents`. `splitPos(p)` -> `{index,frac}` for ETS.

## decode/ (all return `{annotations:[{t0,t1,s0,s1,type,text,value,error}], ...}`)
- `common.js`: `Wave` (Schmitt + sub-sample edges, `.at(t)`), `autoThreshold`.
- `uart.js` `decodeUart(x,n,{fs,baud?,bits:5-9,parity:none|even|odd|mark|space,stop,msbFirst,invert})` -> `{baud,bytes}`; auto-baud from shortest pulse, snaps to standard rates; framing/parity errors in `error`.
- `can.js` `decodeCan(a,b,n,{fs,source:'h'|'l'|'diff',bitrate?,samplePoint=.75})` -> `{frames:[{id,ext,rtr,dlc,data,crc,crcOk,acked,t0,t1,error}],bitrate,tried}`;
  stuffing, CRC-15, ACK, form/stuff errors, error-frame recovery, hard resync, auto 125k/250k/500k/1M (500k works at 2.5 samples/bit, i.e. at the 1.25 MS/s max rate). CAN FD flagged only. `crc15(bits)`.
- `lin.js` `decodeLin(x,n,{fs,baud?})` -> frames with PID parity, classic/enhanced checksum; baud from the sync field.
- `i2c.js` `decodeI2c(scl,sda,n,{fs})` -> annotations start/address/data/ack/stop + `transfers[]` (7/10-bit, repeated start).
- `spi.js` `decodeSpi({clk,mosi?,miso?,cs?},n,{fs,cpol,cpha,bits,msbFirst,idleGap})` -> `mosi[]`, `miso[]` words, CS or gap framing.
- `onewire.js` `decodeOneWire(x,n,{fs})` -> reset/presence/ROM cmd/ROM id (CRC8)/function names; `crc8Dallas`.

## dbc.js
`parseDbc(text)` -> db; `decode(db,id,data,ext?)` -> `{message,signals:{name:{value,raw,unit,label}}}`; `encode(db,nameOrId,{sig:val})`; `signalBits`, `extractRaw`, `insertRaw`.
Intel/Motorola, signed, factor/offset, VAL_, simple multiplexing. Verified on 58 opendbc files (3916 messages, 29355 signals; insert/extract round-trip 24334 signals, 0 errors).
Read DBC text with `latin1`; in the browser let the user load a file (`<input type=file>` -> `parseDbc(await f.text())`).

## Performance (node 26, 1M samples, best of 3, this laptop)
| operation | ms |
|---|---|
| Spectrum.analyze 1M (Hann, FFT 2^20) | 69 |
| Spectrum.analyze 64K | 2.3 |
| boxcarDecimate K=16 (uint8+LUT) | 2.0 |
| envelopeDecimate K=16 | 8.8 |
| sincUpsample x8, 4096-sample window | 3.1 |
| Measurer.measure | 17.9 |
| Trigger edge / pulse | 10.4 / 10.9 |
| decodeUart (auto baud) | 22.7 |
Decoders allocate one `Wave` (~n/2 edges max, 9 bytes each) per call; run them on the displayed window / a frozen capture, not per animation frame on 1M points.

## Integration (app.js / render.js / index.html) - for whoever owns those files
1. **Loading**: in app.js add `let AN = {}; async function loadAnalysis(name){ return AN[name] || (AN[name] = await import('./analysis/'+name+'.js')); }`.
   No index.html change needed (dynamic import from a classic script). Load lazily when the feature is first enabled.
2. **Volts**: after a frame arrives, build volts once per channel with the existing LUT (`voltLut`) into a Float32Array (app already keeps `volts[k]`); pass that to everything below.
3. **FFT view** (UI.view === 'fft'): replace the ad-hoc spectrum by one `Spectrum(N, UI.fftWin)` per channel (N = largest power of 2 <= npts, capped at 2^20). UI: window select (Hann/Flat-top/BH/Rect), unit select (dBV/dBm/V), averaging (off/8/32/peak-hold) via `SpectrumAverager`; call `analyze` -> `toDbv` -> draw polyline in render.js's existing plot path. Peak table: `findPeaks(mag, fs/N, {max:5})` shown in the measurement strip with marker lines. "Sine quality" popup: `sineMetrics` (THD, SNR, SINAD, ENOB). Waterfall: keep a canvas strip; every frame `waterfallRow` into one row of an ImageData, scroll by one pixel (cheap; no GL needed).
4. **Acquire modes** (a new `Acquire` select: Normal / Hi-Res / Peak / Average N): Hi-Res -> `boxcarDecimate` to the display width when samples-per-pixel >= 2 (draw the Float32 result with the same y-transform as volts; label "+x.x bit"); Peak -> `envelopeDecimate` and let render.js draw min/max vertical bars (it already draws vector bars for dense data, see lines ~266); Average -> `FrameAverager` fed only with trigger-aligned frames, `reset()` on any change of timebase/vdiv/trigger. Pixel-level interpolation: when px-per-sample > 2 use `sincUpsample` with `autoUpsampleFactor` on the visible window only (pass `total` = npts) and switch the line renderer to the upsampled array.
5. **Measurements panel**: replace/augment `DSP.measure` (app.js ~370/380) with one `Measurer` per channel: `M.measure(volts[k], n, sr)` on the visible window (cursor gates optional via subarray). Add rows for Vtop/Vbase/Vamp/overshoot/preshoot/rise/fall/+width/-width/duty/burst/edge counts, plus a "Phase CH1->CH2" row via `phaseDelay`. A histogram (vertical, beside the plot) via `histogram`.
6. **Software trigger** (needed for stream mode where the hardware trigger is not used): a "Soft trigger" panel (type, level from the existing trigger-level marker, hysteresis, width/w1/w2 in time units -> convert to samples with `sr`). Feed each stream chunk to `Trigger.feed`; use `t.pos[i]` to align frames (fractional offset -> ETS/sub-sample shift of the drawn trace) and to stop/mark "triggered" on the history ring; a marker at the event time in the overlay.
7. **Decode panel** ("Decode" button next to Measure): protocol select + per-protocol options (baud/bits/parity; CAN source+bitrate or "auto"; I2C SCL/SDA channel pick; SPI clk/mosi/miso/cs channel picks + mode). Run on the visible window (or frozen capture) in a debounced timer (150 ms); cache by (window, options). Draw annotations in render.js overlay as a bar under each channel: rect from `t0` to `t1` (convert seconds to x with the same time->px mapping used for cursors), text if wide enough, red fill when `error`. Provide a list view (time, type, text) below with click-to-scroll. CAN: additionally `parseDbc` (file input) and show `decode(db, frame.id, frame.data, frame.ext)` signals in the frame annotation tooltip/list.
8. **Threshold sharing**: decoders auto-detect thresholds; add optional per-channel override fields (`threshold`) wired to the trigger-level marker for noisy captures.
9. **Sample rates**: max 1.25 MS/s => UART up to ~230k baud (>=5 spb), I2C up to ~100 kHz, SPI up to ~200 kHz clock, CAN up to 500k (marginal, 1M not possible), 1-Wire standard speed OK (0.8 us resolution). Show a warning in the decode panel when spb < 4 (UART/SPI/I2C) or < 2.5 (CAN).

Known limits: CAN FD frames are only detected; LIN has no LDF/length tables (frame length = bytes until idle); 1-Wire overdrive untested; the `sineMetrics` harmonic search assumes a single dominant tone.
