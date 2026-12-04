# Glitches between stream samples: HW min/max regs 0x15..0x18 and peak detect

Status 28.10: implemented behind an OFF switch, NOT verified on hardware. Verify with `tools/hw/peak_check.py`.

## What is known (docs, no hardware)
- **Regs 0x15..0x18 = hardware min/max per ADC core** (ideas-hw.md section 1, evidence V from phoenix: `fpga_meas_extreme_value_raw @001a0254`,
  `_all_chns @001a043c`, `dso_acq_meas_extreme_value @0018b538`). Hi byte = max, lo byte = min (Phoenix subtracts 0x80).
  Phoenix polls up to 40 times until the difference is < +-4, i.e. the value is live/noisy, not latched per frame.
  CH1 = core 0 (0x15); in 2ch CH2 = core 3 (0x18); other cores for 1ch@250 / mode 10. Window length is NOT known
  (running at ADC rate; since-arm, since-last-read or sliding are all possible).
- **Conflict to check first:** trigger.md (H) writes 0x13..0x1A as trigger level words A/B (CH1: 0x13..0x16, CH2: 0x17..0x1A).
  So 0x15..0x18 are write-mapped as trigger comparator words AND read-mapped (per Phoenix) as min/max. Possible: separate
  read/write semantics of one address (normal for this FPGA), but then reading them needs no trigger traffic. If reads return
  the trigger words instead, the whole idea is dead (test A of the script shows it: values constant = trigger words).
- **Peak detect acquisition ("Пик")**: reg1 low byte 0x55 (acq.md, modes.md, maxrate.md), compress path `fpga_start_compress @0x1a0f18`
  (`W 7E 07F8`), done = reg0D bit5, then opcode 0xA5 (len 0) and 0xA3 reads 4000 B of "compress data", believed min/max pairs [H]
  (modes.md: payload layout [G]). Our server implements "Пик" only on the host (hwmap.set_acq_mode returns [], `Caps.peak` false on
  real hw; maxrate.rs sets reg1 = 0x55 only when `peak`). So the FPGA mode itself has never been read; `tmcd` has no 0xA3/0xA5 path.
  Its output (4000 B per transaction, pairs per decimation interval) would give a *gapless min/max stream* (ideas-link.md idea 5),
  but needs RE of the format + daemon work + hardware sessions; not attempted.

## Hypotheses (to decide with the script)
1. Regs are a free-running window min/max, reset by something (read, arm, or a timer). Then reading them once per G poll (every
   ~5 ms) gives min/max of "the interval since the previous read" = exactly what we need: one pair per chunk (<= 5000 samples).
2. Since-arm sticky: still useful as an overload/glitch flag, but cannot localise a glitch to a chunk. Re-arm (`W 7E 07F8`)
   happens only on d&2 in stream_fill, so the window would be huge. Would need a reset write: unknown, not tried.
3. Sliding with the Phoenix-style 40x poll: values noisy, glitch visible only if the read lands within the window.

Test A prints distinct values / lo<=hi / comparison with the stream's sample range; test B (timeline while the signal is removed)
distinguishes "follows" (windowed or reset-on-read) from "sticky".

## What the stream can carry (implemented, `GP` / `PEAK`)
Off by default everywhere. Per G chunk the daemon reads 4 regs (4 SPI reads, a few us each) after the sample read and before the re-arm.
- **tmcd G reply (TO1G), backward compatible:** header unchanged (16 B: `TO1G`, ptr u32, n u16, flags@10, lanes@11, regs 0D/0E @12..15 -
  there is no spare byte). New: flags bit3 (value 8, `G_FLAG_PK`) says an 8-byte trailer follows the lanes:
  `[reg15, reg16, reg17, reg18]` as u16 LE at offset `16 + lanes*n`. Reply length = `16 + lanes*n + 8`. Old hosts parse by n/lanes
  and ignore trailing bytes (scoped's parser does, tested); flags bit3 was never used before (values 1,2,6). Command `GP 1|0` switches
  it (`GP` queries, reply `GP 0|1`); default 0 and reset at daemon restart. OUTSZ grew by 8.
- **scoped:** `--stream-peak`, env `SCOPED_STREAM_PEAK=1`, or WS `{"cmd":"stream_opts","peak":true}` (localhost only like the other
  stream_opts). The stream session sends `GP 1` once (and `GP 0` when switched off; an old daemon answers ERR, only a warning), parses the
  trailer, and the TO1S chunk gets flag bit3 (`SF_PEAK`) plus **4 bytes after CH2**: `CH1 min, CH1 max, CH2 min, CH2 max`
  (CH1 = reg15, CH2 = reg18; lo byte = min, hi byte = max, raw codes, same scale as the samples). Chunks with a trailer are not merged in
  the client queue (the trailer describes one G interval). Header size stays 40; old browsers read n*nch bytes and ignore the rest.
- **web:** `decodeChunk` returns `c.pk`; `Store._peak` compares it with the chunk's own sample min/max for each channel that is on;
  `|HW - samples| > 2` codes is a glitch -> `store.spikes` (`{a,b,k,hi,lo,up,dn}`), `spikesIn(a,b)`. app.js draws an orange band with a
  channel-colour bar on top for each such chunk and a line "выброс между точками: N (CH1,2)", or "HW мин/макс: выбросов между точками нет"
  once any trailer was seen. `?peak=1` in the page URL sends the stream_opts enable on connect.
- Granularity: one verdict per G chunk (~5 ms at 1 MS/s), not the exact time of the glitch.

## Tests (no hardware)
tmcd mock test `stream_peak_trailer` (GP default off, flag, length, values); scoped: parse_g trailer / truncated trailer / old reply,
chunk encode, session sends GP once and chunks carry mock extremes (+spike); web/stream.test.js decode + spike detection.

## Not done / risks
- Semantics unknown (see hypotheses); the 8-byte trailer + 4 SPI reads cost ~50-100 us per chunk, to be measured at 1 MS/s (bench_hw G).
- The reg 0x15..0x18 read could, in theory, clear a trigger-level word if reads have side effects (nothing indicates it; the script is read-only).
- Peak-detect stream (0xA3) not implemented. Legacy server/scoped.py has no peak support.
- GP is sent only in G polling, not in GS push (push is off anyway).

## 29.10 addendum: "Пик" on slow timebases (ag/peakslow)
- Frame mode (< 5 ms/div): acq.mode peak writes W 01 6D55 (hwmap.set_acq_mode). Stream mode (>= 5 ms/div, acq.mode stream/roll): build_cfg forced
  the register to 6D00, so "Пик" did nothing at all there. 6D55 on the G ring is unverified: the stream timebase is the same decimation register,
  but whether the ring then holds min/max pairs per interval and what the time scale of a pair is, is unknown (the uniform-time assumption of
  the client would break). Therefore only as an opt-in experiment: `stream_opts {"peak_reg":true}` (localhost) -> W 01 6D55 in stream while acq.mode=peak.
- Default "Пик" in stream: the hub sets `stream::PEAK_MODE` on every rebuild; the stream session then sends `GP 1` and every TO1S chunk carries the
  regs 0x15..0x18 min/max trailer (hypothesis 1 above, still to be verified). The browser draws the orange glitch band and the line
  "ПИК · HW мин/макс..." (red "не приходит" if no trailer arrives, e.g. old daemon). Samples themselves are gapless at full stream rate, and the
  browser keeps per-block min/max, so only needles shorter than one sample period (~1 us) depend on the HW trailer.
- A software min/max in the daemon cannot catch needles between samples (it sees the same samples), so none was added.
- Why no frames at 20/10 ms/div: they are stream timebases (>= 5 ms/div); only TO1S chunks arrive. Not a bug; clients wait for TO1S there.
