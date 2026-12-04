# On-device touchscreen UI (ui.lua)

No hardware was available; everything below was verified only in the host simulator
(`luajit tools/ui_sim.lua [16|32] [outdir] [slowfactor]`, fake api + in-memory framebuffer, scripted touches,
about 30 asserts, PNG screenshots in `docs/reports/ui/`).

## Files
- `daemon/ui.lua` - UI: gfx on /dev/fb0 (RGB565 or 32 bit, mmap), 8x16 bitmap font, 7-segment digits, evdev touch,
  widgets (5 pages: CH, TRG, MEA, DMM, GEN, plus RUN/STOP and AUTOSET), measurements, autoset, settings, DMM, counter.
- `daemon/uiphys.lua` - pure physics/register tables (ranges, timebase ops, offset DAC, trigger, DDS, counter). Nothing here touches hardware.
- `tools/ui_sim.lua`, `tools/gen_font.py` (prints the FONTHEX table embedded in ui.lua).
- `daemon/tmcd3.lua` hunks: shared state `ST` (out, N, flags, fn, tf), `ui_grab()`, `api` hoisted out of the init `do` block
  and extended with `arm, st, grab`; after the fpga_init hook `pcall(require,"ui")` + `ui.init(api)`;
  idle branch of the main loop calls `pcall(ui.step, api, t)`; `ST.tf = t` on every host command; `ST.N` follows "N".
  UI is switched off after 5 errors (`TMCD3_UI_OFF`). F? hot path and API.md section 1 are unchanged.
- `daemon/upload.sh`: also uploads `uiphys.lua` and `ui.lua` to /tmp before d3.lua (`UI=0` for daemon only). Payload 68 KB (13.5 KB daemon only).

## Behaviour
- Host priority: if the host sent any command within the last 1 s the UI does not grab frames (display freezes, no register writes
  from the UI except user touches). The UI grabs only when the host is quiet. Touch changes still apply (last writer wins).
- One pipeline phase per step (BG copy + CH1, CH2, overlay, 3 blit chunks, stats), widget redraw has a 10 ms budget.
- Settings persist to /data/ui_settings.lua (fallback /cache, /tmp), at most every 5 s.
- Drag on grid: left 56 px = selected channel offset, right 56 px = trigger level, middle = pan (display only).
- Text is English ASCII. Config table `ui.CFG` (fb/touch/dmm/i2c paths, tswap/tflipx/tflipy, tmaxx/tmaxy, save paths, nmaxui).

## Simulator results
Step time on host avg 0.14 ms, max ~2.2 ms; with x20 ARM slowdown: avg ~3 ms, max ~45 ms (JIT on). With `luajit -joff`
x20: avg 11 ms, max 145 ms and ~3 fps, so the JIT MUST be working on the target (check `jit.status()`).
The max step is probably the first-time text/glyph cache build or the BG copy; if the USB host feels laggy
(a command waits up to one step), reduce CFG or split that phase. Estimated 12 fps (target 15).
mock_test.lua: same 4 pre-existing failures before and after (N 10000 > NMAX 5000, an unrelated change); the UI gets "no fb" there and is ignored.

## UNVERIFIED (guesses, check on hardware)
- CH2 595 byte, adc_gain, offset DAC and cali.dat usage, trigger registers, bias/zero codes (zero adjust via ZERO button persists in zadj).
- Counter regs 0x04-0x07 / 0x24-0x25 with 100 ms gate (MEA page "HW cnt").
- DDS regs 0x50-0x59, amplitude scale is a guess, sine only (waveform table load NOT implemented).
- DMM: FS9721 frame layout (sigrok), 2400 8N1 on /dev/ttyS1, I2C 0x0B code 0x0C = enable; function names unknown so FN-/+ cycles by code.
- Trigger level is in display divisions (code = 128 + lvl*25).

## Hardware checks (in this order)
1. Boot log prints `TMCD3_UI_OK` (else `TMCD3_UI_ERR ...` shows the reason, e.g. fb or mmap).
2. Screen shows the UI, colours right (fb bpp/format; line_length handled by mmap code, check no skew/colour swap).
3. Touch: press tabs; if mirrored/swapped set `CFG.tswap/tflipx/tflipy` (and check tmaxx/tmaxy from EVIOCGABS).
4. fps and jit: status line shows fps; `jit.status()` must be on. Host F? works while UI runs and display freezes with a USB badge.
5. Traces/ground markers/trigger marker match a known signal (CH1 cal output): volts/div, time/div, offset, trigger level.
6. CH2 enable/gain/offset (595 byte), AUTOSET, RUN/STOP/single.
7. Settings file written and restored after daemon restart.
8. MEA page counter, DMM page (serial frames, I2C enable), GEN page output on the generator pin.
