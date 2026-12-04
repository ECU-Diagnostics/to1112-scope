# Latency / throughput audit (ADC -> pixels)

Status: daemon changes implemented and mock-tested only (never run on hardware). Numbers marked "est." are
estimates; measure with `tools/bench_hw.py`.

## Budget per F? frame (N=4000, 2 ch, 125 MSa/s). Measured 6.1 ms/frame = 163 fps @40 MHz SPI

| stage | before (est.) | after (est.) | change |
|---|---|---|---|
| SPI wire, 2x(4000+16) B + 3 reg xfers at ~50 MHz | 1.75 ms | 1.75 ms, but hidden behind host time (prefetch) | prefetch |
| CS via sysfs, 2 write() per xfer x 5 xfers | 0.2-0.3 ms | ~0.01 ms | mmap PE7 |
| idle `usleep(200)` before the daemon notices the command | ~0.25 ms | ~0.01 ms | 6 ms spin window |
| USB: 2 bulk OUT (cmd, request) + 1 bulk IN of 8 KB (musb PIO) | ~1.0-1.5 ms | same (see "combined OUT") | - |
| Host Python/libusb/scheduler (tmc_read copies 3x) | ~2-3 ms | ~1.5-2.5 ms | patches below |
| ws client present (GIL contention): 163 -> 85 fps | +5 ms | ~+0.5 ms | `setswitchinterval` |

Cycle was sum(host, SPI); with prefetch it is max(host, SPI). Expected raw F?: 163 -> 220-300 fps; with a ws client
85 -> 150+ fps (the GIL fix is the likely dominant part there). All unproven until measured.

## What changed in daemon/tmcd3.lua (protocol stays compatible; V still "TMCD3 1")
1. **CS by direct PIO**: GPIO135 = PE7. PIO page 0x01C20000, PE_CFG0 0x01C20890 (bits 30:28 = 001 output),
   PE_DAT 0x01C208A0 bit 7. Via /dev/mem mmap with self-test (CFG0 check + toggling by sysfs must show in DAT);
   on any failure falls back to sysfs written through an open fd. `K 0` forces sysfs, `K 1` mmap, `K` reports;
   touching `/tmp/tmcd3_sysfs` before start forces sysfs.
2. **Spin window**: after a command or prefetch the loop polls read() for 6 ms with no usleep.
3. **Prefetch** (`P 1` default, `P 0` off): right after answering F? the daemon reads the next finished frame and re-arms,
   so the next F? is answered with 0 SPI. Dropped on any state-changing command (W/S/A/B/N/G/...) and after 0.5 s of host
   silence (frame staleness bounded by one host cycle). UI grabs still only when host idle.
4. **bufsiz**: reads /sys/module/spidev/parameters/bufsiz; if >4096 (kernel cmdline `spidev.bufsiz=`) chunk = min(bufsiz-16, NMAX),
   else 4080 as before. tx buffer 8192.
5. **Push mode** `GS [minN [ms]]` / `GX`: GS replies with the first G chunk, then daemon emits chunks itself (>= minN samples,
   or >=1 after ms); any command ends it; `GX` replies "GX". Host needs only request OUT + IN per chunk (no command OUT).
6. Diagnostics: `I` info, `M n` on-device SPI loop time (us), `E n` USB-only echo of n bytes ("TO1E"+junk), `P`, `K`.
   All writes <= 10240 B; watchdog pet <= 0.5 s apart in all paths (mock test: max gap 0.2 s). NMAX unchanged.

Not done: SPI1 sample-delay bit (TCR 0x01C06008 SDC, bit 11) to try 60 MHz - risky, only an idea.
Not done: combined OUT (cmd+request in one bulk write): unknown whether the closed f_tmc.ko accepts two TMC messages in one
transfer; if it does it saves one OUT (~0.1-0.3 ms). Test by hand with a throwaway script, not in production.

## Push mode, gadget semantics (UNKNOWN, closed f_tmc.ko)
Strategy A (implemented in bench_hw `--push`): host sends REQUEST_DEV_DEP_MSG_IN per chunk, daemon has already written the
next chunk. Expected safe. Strategy B (raw ep_in reads with no request) only if A works and gadget allows. Risk: the gadget may
queue/drop writes that have no pending request, or hang (seen once with 32 KB write). Run `--push` last, power-cycle if stuck.
After GX the host must drain stale TO1G replies until it sees "GX".

## Risks
- PIO read-modify-write on PE_DAT could race another PE pin user (nothing else in daemon touches PE; kernel gpio drivers on PE
  are idle). Fallback `K 0`.
- /dev/mem may be absent: falls back automatically (mode shown by `I`).
- Prefetched frame is up to one host cycle old; trigger semantics unchanged (done flag checked before read).
- Spin burns CPU 6 ms after each command; UI step is delayed until spin ends (UI redraw already host-idle gated).
- Push mode: see above.

## Measure (hardware)
1. `cd daemon && ./upload.sh` (console), restart daemon. 2. Stop scoped.py. 3. `python3 tools/bench_hw.py` (add `--zsweep`, then
`--push` last). Look at: R median (USB floor), E rows (USB bandwidth), M rows (SPI per frame, K0 vs K1), F? P0/P1 and K0/K1
fps. Compare F? fps with `1000/(R + M)` to see what is left on the host. If K1 fails self-test, `I` shows cs=sysfs.

## Recommended patches (not applied)
server/scoped.py (top, after imports):
```python
sys.setswitchinterval(0.0005)   # USB thread otherwise waits up to 5 ms for the GIL when ws/json threads run
```
UsbReader: avoid double copy, `data = r[HDR.size:HDR.size+nch*npts]` (bytes already); tmc_read returns bytes so `bytes(...)` is redundant.
Stream (`StreamSession.step`): with daemon `I` reporting TMCD3 2, send `GS 1000 20` once and loop only `tmc_read(maxlen=16384)`
(no tmc_write per chunk); to leave stream mode send `GX` then drain until reply == b"GX". Keep fallback to polled `G` for old daemons
(`I` -> "ERR ..."). Cap poll period `min(0.05, max(0.010, 40.0/sr))` is fine for the polled path.
Avoid the pure-Python avg/peak loops per frame in `accumulate` if profiling shows >0.5 ms (use bytes.translate / numpy if available).
server/test_scoped.py: mock daemon should answer `I` with "ERR unknown command" and add one case with `I` -> TMCD3 2 + `GS`/`GX`.
tools/bench.py (not mine): N tests above NMAX=5000 are stale.
web/*: nothing required; ensure canvas drawing is requestAnimationFrame-throttled and ws sends only the newest frame (already so).
