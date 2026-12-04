# web

Files: web/index.html, core.js, render.js, style.css, mock.js, plus NEW web/app.js (index.html already
referenced app.js but it did not exist; it holds all UI glue: WS client, state mirror, panel binding,
scene build, overlay markers/cursors, measurements, FFT/XY, input). dsp.js used unchanged.

## Done
- API.md contract: binary frame (u32 L + JSON + nch*npts u8), text state/error, cmds set/run/stop/single/autoset.
  Extras of the real server handled: state.tdivs/vdivs, status messages (fps/drops), roll frames (min/max pairs).
  No "ack" is sent (not in API.md).
- WebGL2 renderer (Canvas2D fallback, ?gl=0), 10x8 graticule, min/max column decimation, vector/dots, thick,
  phosphor persistence (off/0.2s/1s/5s/inf), CH1 yellow / CH2 cyan.
- Per-channel V/div, offset, coupling, BW, probe, on/off; timebase, trigger mode/source/slope/level, hpos, acq mode;
  run/stop/single/autoset. Stopped traces rescale client-side with V/div, T/div, position.
- Draggable markers: channel zero (left), trigger level (right), trigger pos (top), cursors; double-click resets;
  empty-area drag pans; wheel = T/div (Shift = V/div, left edge = offset, right edge = level); pinch = T/div / V/div.
- Measurements via DSP.measure (Vpp, Vrms, Vavg, Vmax, Vmin, Vamp, freq, period, duty, widths, rise, fall, overshoot),
  selectable per channel. Cursors time/voltage/both with deltas. FFT view (window, dB/div, top level, peak readout),
  XY, PNG snapshot, CSV link.
- Keyboard: Space S A arrows Shift+arrows PgUp/PgDn 1/2 T E M C F X D P Ctrl+S ?.
- Phone/desktop layout (<=700px or portrait stacks screen over panel).
- Optimistic update + 450 ms lock so server echoes do not make dragged values jump back.
- URL params: ?mock=1 (in-page mock.js, also automatic on file://), ?ws=host:port, ?gl=0, ?view= ?persist= ?cursors=.
- JS errors show in a red box and increment html[data-errors].

## Tested
node --check on all JS; scoped.py --mock on port 8192; headless Firefox via WebDriver BiDi (no chromium/playwright):
WebGL2 + Canvas2D, ws and ?mock=1, keys, synthetic pointer drags (server echo confirmed), FFT, XY, dots,
persistence, cursors, autoset, 390px phone iframe. No JS errors.

## Gaps
No sinc interpolation below 1 sample/px zoom; no delayed timebase; peak/avg are server-side only; FFT one source at a
time; real touch pinch untested on a device; latency figure excludes network time (clocks unsynchronised).
