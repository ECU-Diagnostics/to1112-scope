# Stream mode (continuous G samples) - report

## What was done
- Cause of the torn picture at slow timebases: a 4000-pt F? frame needs 10*tdiv to fill, the daemon returned a half-written ring, and the old server "Roll" stitched non-contiguous frames. Replaced by continuous streaming of every sample (daemon `G` command) and a browser-side history.
- server/scoped.py: `StreamSession` polls `G` (`G R` to start/resume), builds `TO1S` chunks, measures the effective sample rate (`RateEstimator`, 2..8 s window; `STREAM_RATE_FACTOR` pins it), bridges overruns/re-arms as index jumps with the gap flag, pauses on STOP. Active when acq.mode is stream/roll or tdiv >= `STREAM_TDIV` (5 ms/div). The hardware trigger is forced to "normal". Per-client queue merges contiguous chunks (<= 65536 samples) and drops the oldest over 2 MB. CSV export in stream mode = newest 10*tdiv of samples; recorder binary stores chunks. Mock (`MockReader`) emulates `G` (rate = nominal, `MOCK_RATE_FACTOR = 1.0` in rust/scoped/src/mock.rs since 29.10; the Python reference server/scoped.py still has 2.0, overrun flag) so everything runs without hardware.
- web/stream.js (new, `node web/stream.test.js`): history ring per channel (2^24 samples, Uint8), min/max pyramid (blocks 64 and 4096, updated incrementally), O(pixels) column builder, gap fill + list, calibration list, software trigger search (pyramid skips blocks without the level), smooth roll head tracker.
- web/app.js + index.html: modes ROLL (newest right, rAF-smooth), software-trigger sweep (auto: roll for >= 50 ms/div, sweep below; buttons Авто/Roll/Синхр.), HIST (drag horizontally or STOP; wheel/pinch zoom continuously down to single samples; L, LIVE button or double click return to live). Zoom: >1 sample/px -> min/max columns, otherwise a polyline plus dots when >= 3 px/sample. Measurements, clip banner and FFT use the visible window (newest <= 65536 / 8192 samples). Gaps are shaded red. Software SINGLE captures the next crossing, freezes and sends `stop`. Time labels are relative to the newest sample (roll/hist) or the trigger (sweep). XY is unavailable in stream mode.
- docs/API.md: G command, `TO1S` chunk, `stream` text message, `stream_tdiv`, acq.mode "stream".

## ws binary format (TO1S chunk, little endian, 40-byte header)
| off | field |
|---|---|
| 0 | `TO1S` |
| 4 | u64 index of first sample (continuous within a seg) |
| 12 | u32 seg (epoch; browser clears history when it changes) |
| 16 | u32 n |
| 20 | u8 flags: bit0 gap, bit1 re-arm, bit2 resume after stop |
| 21 | u8 nch = 2 |
| 22 | u8 sr_src: 0 nominal, 1 measured, 2 pinned |
| 24 | f64 sr (effective samples/s) |
| 32 | f64 t_end (server unix time) |
| 40 | n bytes CH1, n bytes CH2 |

Text `{"type":"stream","seg","from_index","nch","ch":[{zero,cpd,vdiv,on}],"tdiv","sr_nominal","trig_pos","acq","stream_tdiv"}` precedes the chunks it describes. Volts = (code - zero)/cpd*vdiv.

## Tested (no hardware)
- `python3 server/test_scoped.py`: 0 failed (new stream tests: chunks/rate, config changes, stop/resume/late client, export, session overrun/resume/pin with a fake clock, queue merge/drop).
- `node web/stream.test.js`: 31 checks (decode, pyramid == brute force with ring wrap, gaps, calibration, column builder, trigger search, roll head). Full-history 2-channel frame at 1920 px: ~3 ms. `node web/dsp.test.js`: 97 ok.
- Real `app.js` + `stream.js` under a fake DOM (node vm) against `scoped.py --mock` on port 8091: roll monotonic, sweep at 10 ms/div, drag-pan into history, zoom down to 10 samples (strip + dots), STOP/RUN, measurements, FFT, no JS errors. Not run in a real browser.

## Check on hardware
1. Daemon has `G` (otherwise the status says "no G command: update tmcd3.lua for stream mode").
2. Log line `stream rate: nominal ... measured ...` every 5 s: measured should equal nominal (`STREAM_NOMINAL_X = 1.0` since 29.10; the real rate = register rate 250e6/d, e.g. 1 kHz square = 1250 samples per half period at 2.5 MS/s). A stable factor of 2 would mean the old ring-unit bug is back; do not pin it with `STREAM_RATE_FACTOR` before finding why.
3. How often overrun (red bands) and re-arm (flag bit1) gaps occur; whether `G R` + forced hardware trigger "normal" behaves; picture at 50 ms/div must show no torn chunks and no lag (delay ~max(30 ms, 2.2 chunk intervals)).
4. Raw commands between polls (the `raw` command shares the USB queue with G).
5. Load at ~200 kS/s x 2 ch (USB round trips, browser at 60 fps); the 1 kS/s clamp at very slow tdiv; STOP/RUN gap; Chrome/Android memory with the 32 MB history.
Notes: Rust mock uses `MOCK_RATE_FACTOR = 1.0` (Python reference 2.0, obsolete); in stream mode the trigger registers are still re-applied when level/source change (harmless); a calibration change inside the visible history is drawn with each segment's own calibration.
