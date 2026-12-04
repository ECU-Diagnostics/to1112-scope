# calib report (27.10)

No cali.dat copy exists anywhere (no copy was available to the author); parser written against the layout in re/offset_calib.md sec. 2b. UNVERIFIED against a real file.

Files: server/cali_dat.py (parse/load/parse_od/build, Cali.dac_code/amp), server/hwmap.py (CPD=25, load_calibration, offset_ops, set_offset, bias_limit, offset_to_bias), server/calib.json (cpd 25), server/test_calib.py (7 tests pass; DAC codes reproduce boot log 0x848E / 0x8020, gain regs reproduce 33529724).

API change: `set_offset(ch, offset_codes, range_id=None, coupling="DC")` (extra optional args; scoped.py must pass rid and c["coupling"]). CAPS["offset"] turns True only via hwmap.load_calibration(path).
Not written: reg 0x27/0x3E (DVM zero, needs read-modify-write low nibble).

Needed in scoped.py (not mine): fallback cpd 32 -> 25 (Calib.get line ~76, mock Calib((128,32)...)); when offset is active use zero=128 (hwmap.ZERO_RAW) and zero_eff = 128 + round(off_codes) instead of calib.json 174/82; pass rid/coupling to set_offset; call hwmap.load_calibration.

Hardware check (scope console): `ls -l /dso/app/root/`, `od -A x -t x4 -N 8 /dso/app/root/cali.dat` (12345678 00000101), `od -A n -t x1 -v /dso/app/root/cali.dat > ...` then python3 server/cali_dat.py file. Via TMC: `R 32`,`R 33` (expect 848e/8020), `R 40`..`R 4B`. Test: `B W 72 826f;W 40 0400;W 41 0400;W 44 0000;W 45 0000;W 46 0000;W 47 0000` style ops from hwmap.set_offset(0,0,10) -> zero raw 128; then offset 46 -> 174.

## Home calibration (28.10, a6-cal)
- `python3 tools/hw/calib_run.py` (see its docstring): step A zeros for all 14 ranges x 2 channels with the inputs shorted (or server GND coupling if caps.gnd), step B gain from a known DC voltage typed from a multimeter (several references allowed; unmeasured ranges get the attenuator-group mean ratio, src "interp"). Restores the scope state, backs up the old file to calib_backup_<time>.json.
- File format (backward compatible, server `--calib FILE`): per range `{zero, cpd}` as before plus optional `zero_res` (residual codes, used only when the offset DAC is driven: zero_eff = 128 + offset code + zero_res) and `src` ("meas"|"interp"); per channel optional `cores` {k, off[k], range, sr} (per-ADC-core offsets for the future 1 ch 250 MS/s mode: STORED ONLY, not applied); top-level `meta` {date, zero_by, gain_refs_V, ...}.
- WS: `calib` accepts `zero_res`, `src`; new `get_calib` (-> {"type":"calib"}) and `calib_meta` {meta, cores}; the `state` message carries `calibrated` (meta.date or null). UI: status-bar field `#stCal` ("калибровано ГГГГ-ММ-ДД" / "не калибровано").
- Limits: 1.5 V / 5 V cannot fill the <=200 mV/div ranges, so their gain is interpolated (a divider, e.g. 1.5 V through 1:100, would give a real value). Core phase mapping (index mod 4) is a guess until checked at 250 MS/s. With CH1 zero 174 the positive headroom is only ~3.2 div.
