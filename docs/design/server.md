# server (scoped.py) report, 27.10

scoped.py implements docs/API.md fully (all state paths, run/stop/single/autoset/raw, newest-frame
backpressure, USB reconnect, mock honours every setting). Tests: `python3 server/test_scoped.py`
(own server on :8191, mock + fake-tmc reconnect test; no hardware).

## Changes this round
- Offset: `hwmap.set_offset(ch, codes, range_id=rid, coupling=...)`, codes clamped to `hwmap.bias_limit`,
  whole codes; zero in frame header = `hwmap.ZERO_RAW + bias` when CAPS["offset"] (else calibrated zero).
  Fallback cpd 25 (was 32). `--cali FILE` -> `hwmap.load_calibration` (enables offset DAC). In mock the
  offset cap is on.
- Trigger: `trigger.trigger_regs(state, chcal)` (WITHOUT sr, so 0x0D/0x10 stay owned by the timebase group),
  `ops_to_strings`; any exception falls back to `hwmap.set_trigger`. CH2 range_id = DEFAULT_RANGE while
  CH2 595 byte is unknown (done in build_cfg). Group order: timebase, offset, frontend, trigger, acq.
  NOT done: reg 0x2C shadow (reg2c passed as 0), force_cmd/unforce_cmd for forced frames.
- acq.mode avg/peak: software (exp. average alpha 1/4; peak = value farthest from zero over last 4 frames),
  applies to hardware frames too until HW peak/average registers are known. roll = server min/max buckets.
- USB: queued `raw` commands answered "ERROR usb disconnected" instead of hanging; full register
  re-apply on every reconnect; handles pyusb errors and tmc.py's sys.exit() at import (device absent).
  Hidden `--tmc-module NAME` lets tests inject a fake tmc.

## Needs hardware verification
- Trigger registers incl. level units, hysteresis (SENS), CTRL word; normal/single are still server-side
  dropping of untriggered frames (flags bit0 from daemon).
- Offset DAC + gain correction writes (cali.dat) and resulting zero = 128+bias.
- Reconnect with the real pyusb (unplug cable / scope reboot): expect status usb=disconnected -> connected.
- avg/peak are cosmetic software versions.
