# Interfaces between components (contract — keep in sync)

```
[scope] rust/tmcd (daemon/tmcd3.lua = Lua fallback)  --USB-TMC-->  [host: laptop / Pi] rust/scoped (server/scoped.py = Python reference, used by server/test_scoped.py)  --WebSocket :8090/ws-->  [browser] web/index.html (+ web/dsp.js)
```

## 1. Daemon <-> server (USB-TMC, ASCII command, one reply per command)
Host sends a command string; daemon always answers exactly one reply.
- USB framing (gadget `/dev/usb_tmc`, bulk max packet 512): a reply goes out as USBTMC messages of at most 10240 bytes (12-byte header + data, EOM bit on the last). Each message is padded to a multiple of 4 bytes and **no ZLP is sent**, so a message whose padded length is a multiple of 512 (e.g. 12 + 1522 data + 2 pad = 1536) does not end with a short packet. A host that asks for more than that waits until its timeout (this caused the 5 s / 1 s stalls and the x0.4 stream dips, fixed 29.10). Hosts must read the first packet (<= 512), take `size` from the header and then read exactly `(12 + size + 3) & ~3` bytes in total: `rust/scoped` device.rs `UsbTmc::read`, `web/tmc_webusb.js`, `server/tmc.py`.
- `F?` -> frame: 16-byte header + samples
  header (little endian): `b"TO12"` magic | u32 seq | u16 npts | u8 flags (bit0 triggered, bit1 timeout/auto) | u8 lanes | 4 bytes zero
  `lanes` (byte 11, "chmask" byte): 2 = both channels (CH1 block, CH2 block); one-channel mode (`C 1` / `C 2`) = 1 | chmask<<4, i.e. 0x11 = CH1 only, 0x21 = CH2 only
  then nch*npts uint8 samples, channel-major (CH1 block, CH2 block).
- `G` -> stream chunk: only the samples written since the previous `G`; `G R` resets the cursor (0 samples).
  header (16 bytes, LE): `b"TO1G"` | u32 ptr | u16 n (<= 5000 = NMAX per lane with both channels; one lane (`C 1`/`C 2`) may carry up to 2*NMAX = 10000, with `GB Z` n up to BB_ZMAX = 30696 per lane (daemons before 6e24b30: 16000); the host `scoped` reads replies of up to 32768 bytes) | u8 flags (bit0 overrun: >5000 new samples, data lost; bit1 acquisition completed and was re-armed, small gap possible) | u8 lanes (as in the F? header; 2 = both channels) | u16 reg0D | u16 reg0E;
  Gap flag (bit0) is also set when the daemon's monotonic clock shows that, at the measured ring fill rate, the reader was away for >= 0.9 ring turn (the modular position cannot show that). The newest n samples are still delivered; the first reads of a stream (no rate estimate yet) are not checked.
  `ptr` = number of samples handed out (and skipped) since the stream reset, mod 0x14000 (RING); the host checks `ptr - n` against the previous `ptr` mod RING to count skipped samples (GS push). In GB mode it is the drain-side sample counter (u32, wraps at 2^32; see `GB Z`).
  then n bytes CH1, n bytes CH2 (only the selected lanes when `C 1`/`C 2`). One round trip ~3 ms. Used by the server for acq.mode "stream" / tdiv >= 5 ms/div.
- `W rr vvvv` (hex) FPGA reg write -> "OK"; `R rr` -> "vvvv"; `S vvvvvvvv` 595 word -> "OK"; `A rr vvvv` ADC reg -> "OK"
- `B W rr vvvv;S vvvvvvvv;A rr vvvv;...` batch, applied atomically between acquisitions -> "OK"
- `N n` set npts, 1..5000 (NMAX; larger -> `ERR`; the daemon chunks SPI reads by the spidev buffer size; default 4000, `fpga.rs`) -> "OK"
- Limits (`rust/tmcd/src/engine.rs`, `proto.rs`): `W`/`A` reg <= FF, val <= FFFF; `S` word <= FFFFFFFF; `R` reg <= 3F, reply is 4 hex digits. Batch `B` body must start with whitespace, items separated by `;` (max 256), only `W`/`A`/`S` allowed; errors `ERR batch syntax`, `ERR empty batch`, `ERR batch item N: ...`, `ERR batch too long`. Items are applied under the FPGA lock, then re-armed, then `OK`.
- Other commands (Rust daemon, `rust/tmcd/src/engine.rs` `handle()`). The Lua daemon `daemon/tmcd3.lua` implements only `F?`, `W`/`S`/`A`, `R`, `B`, `N`, `T`, `V`, `D`, `X`, `Z`, `G`, `GS`, `GX`, `P`, `K`, `I`, `M`, `E`, `Q`; it has no `C`, `U`, `GB`, `GP`, `H`, `O`, `Y`, `HV`, `UR`, `MV`.
  - `C m` channel mask 1..3 (1 = CH1, 2 = CH2, 3 = both; default 3) -> "OK"; reflected in header byte 11
  - `U n` frame step 1..2 (ring units per sample of a lane; default `FRAME_STEP` = 2, `fpga.rs`) -> "OK"
  - `T ms` 0..60000 (default 100): how long `F?` waits for a finished acquisition; 0 = no wait -> "OK"
  - `V` -> "TMCD3 1" (also writes the `--marker` file once); `I` -> "TMCD3 2 cs= bufsiz= chunk= pre= spin= nmax= chm= spi=" (state)
  - `Z hz` SPI speed 1000000..100000000 -> "OK" (40 MHz direct is the default)
  - `Y 0|1` SPI select (1 = direct) -> "Y <spi_mode> <why>"; `Y` alone = same query; `Y d [len [reg]]` SPI diagnostics (`spi_diag`, defaults 131 and 2) -> "Y <text>"
  - `K [0|1]` chip-select mode (1 = mmap, 0 = sysfs; no arg = query) -> "K <cs_mode>"
  - `P [0|1]` prefetch (pre-armed next frame) on/off/query -> "P n" or "OK"
  - `GB 0|1|2` RAM stream buffer (drain thread; 2 = real-time drain). `GB 0` also frees the RAM. `GB` alone = stats: "GB <mode> fovf= rovf= lagmax_us= fillmax= fill= drains= cap="; the stats counters are reset by each `GB` query.
  - `GP 0|1` HW min/max trailer in `G` chunks (TO1G flags bit3, see section 2), no arg = query -> "GP 0|1". With `GP 1`, `G` reads the ring directly even in GB mode (`handle()`: the RAM buffer is used only when `GB` is on and `GP` is off).
  - Host `scoped`: after every `GB 1|2` it sends `GB Z n` with n chosen so a reply is a whole number of 10240-byte gadget messages (`stream::g_zn_for`): 30696 with one lane, 15348 with two (3 messages, one host round trip ~4 ms). On `ERR` (daemon with the old 16000 cap) it retries with the 16000-based value (10216 with one lane; with two lanes 15348 is below 16000 anyway); an `ERR` to that too is ignored (5000-sample replies as before). `GB 0` resets Z, so it is re-sent after each GB change.
  - `GB Z [n]` (opt-in, default 0): large `G` replies in GB mode, n = max samples per lane per reply, 0..BB_ZMAX (30696; 16000 in older daemons; 0 = off; no n = query) -> "GBZ n". The host must read at least the reply size. The `ptr` field (GB mode: sample counter u32, wraps at 2^32) and flags are unchanged. A reply whose length would be an exact multiple of 512 bytes is shortened by one sample, but this rule does not cover the 4-byte padding (see USB framing below), so hosts must not rely on it. Reset by `GB 0`; old hosts never send it.
  - `GS [min [ms]]` start the push stream: min samples 1..5000 (else 1000), ms 0..60000 (else 20). Replies with an immediate reset chunk (`do_stream(true)`), then the daemon pushes `TO1G` chunks on its own. `GX` stops the push (the push ends at the top of `handle()` for any command) -> "GX"
  - `D path hexoff hexlen` dump a regular file: len 1..8192; reply = byte `D` + data. Errors `ERR dump syntax`, `ERR range len`, `ERR open <path>`, `ERR not a file`, `ERR seek`, `ERR read`. Used by tools/push_bin.py, swap_daemon.py (grep only, not verified in detail)
  - `X cmd` run `sh -c "cmd 2>&1"`; reply = byte `X` + at most 8000 bytes of output; killed after 25 s. Errors `ERR exec syntax`, `ERR popen`
  - `M n` (1..2000) bench -> "M iter_us small_us bufsz spi_per_iter cs_mode"
  - `E n` echo test: n = 4..10016 (16 + 2*NMAX); reply = n raw bytes, first 4 are `TO1E`, rest zero
  - `H addr chadd n [step]`: addr hex < 0x14000, chadd < 4, n 1..4000, step 1..2 (default `FRAME_STEP`); reply = hex text of n bytes. Error `ERR H addr chadd n`. Source comment: keep n < 256 (a reply >= 512 bytes needs a ZLP the gadget does not send)
  - `O n` (signed, |n| < 0x14000) sets trigger offset -> "OK"; otherwise `ERR O offset`
  - `HV sr tdiv on1 vdiv1 cpd1 zero1 on2 vdiv2 cpd2 zero2` host view for the scope's own screen mirror (29.10): sample rate S/s, s/div, per channel on 0|1, V/div, codes per div, zero code -> "OK" (bad syntax -> `ERR`). While the host is active the scope screen draws a copy of what goes to the host: `F?` frames (min/max-decimated to 4000, <= 10 per s) and, in GB mode, the stream rolled into buckets of tdiv*10*sr/2000 samples (looks at <= 250k samples/s per lane, picture every 200 ms). `scoped` sends it after `C`/stream changes and on any scale change (`UsbReader::sync_hv`, only when the text changes); on `ERR` (old daemon) it stops sending. `HV` does not drop the prefetched frame.
  - `UR` -> "UR n": time/div steps (signed, T-/T+ on the scope's screen) pressed while the screen mirrors the host, reset by the read (29.10). `scoped` polls it every 0.25 s once `HV` is accepted (`UsbReader::poll_ur`), steps its own time/div table and pushes the new state to the browsers; during a recording the steps are dropped. On `ERR` (older daemon) it stops polling. Standalone the buttons change the scope's own time base as before.
  - `MV chm k hex` -> OK: channel `k` (0/1) of a still picture of the stopped host, `n` codes as hex (16..2000, even: min/max pairs over the host's 10 divisions); `chm` = channels of the picture, published when all arrived (lower channel first); needs `HV` first (29.10). The browser sends what it draws while stopped (`{"cmd":"mirror_view","p":[ch1|null, ch2|null]}`, divisions above the centre, 790 columns), `scoped` converts to codes on its HV scale (`UsbReader::send_mview`). Without it the scope froze on the last live frame while the browser zoomed/scrolled the record.
- `Q` -> "BYE", daemon exits (the scope reboots by design).
- Unknown command -> `ERR unknown command`; empty -> `ERR empty`; requests >= 4096 bytes -> `ERR too long`; errors are `ERR <text>`.
Daemon stays dumb (register level). Physics (sample rate formulas, V/div tables, trigger level math) lives in the server (`rust/scoped`, state.rs), so it can change without touching the scope console.
Lua daemon code MUST be pure ASCII (console upload corrupts UTF-8) and must pet /dev/watchdog at least every 0.5 s; the Rust daemon pets it itself.

## 2. Server <-> browser (WebSocket `/ws` on port 8090, plus static files from web/)
Server -> client, binary message (one per frame):
  u32 LE L | L bytes UTF-8 JSON header | samples (nch*npts uint8, channel-major)
  JSON header: {"seq":int, "npts":int, "nch":2, "sr":float Sa/s, "triggered":bool, "t":server_unix_time,
                "age_ms":float (time since acquisition), "ch":[{"zero":raw_code_of_0V, "cpd":codes_per_div, "vdiv":V, "on":bool}, ...],
                "tdiv":s/div, "trig_pos":0..1 (fraction of screen where trigger is)}
  Volts of sample s on channel k = (s - ch[k].zero) / ch[k].cpd * ch[k].vdiv
Server -> client, text message (`rust/scoped/src/hub.rs`):
  {"type":"hello","cid":N} first (your client id, hub.rs ~1220); {"type":"state","state":{...},"caps","tdivs","vdivs","stream_tdiv","calibrated"} on connect and after every change (hub.rs ~295; `get_state` sends it to the caller only);
  {"type":"error","msg":...} (unknown cmd -> `unknown cmd <repr>`); rec_locked errors add `"code":"rec_locked"`.
  {"type":"status",...} (status_msg, hub.rs ~301): keys usb, msg, daemon, fps, acq_fps, clients, drops, sr_eff, rec, rec_last, rec_file_err, rec_file_drops (see recording below).
Client -> server, text JSON (dispatch in `hub.rs` `handle_inner`):
  {"cmd":"set","path":"tdiv","value":1e-3} (paths below, applied by `state.rs` `apply_set`) | {"cmd":"run"} | {"cmd":"stop"} | {"cmd":"single"} (trig.mode=single, run, arm_single) | {"cmd":"autoset"} (starts a task; error "autoset already running" if one runs) |
  {"cmd":"raw","c":"R 0d"} (c 1..4000 chars; localhost only unless env `SCOPED_RAW_LAN` is set; reply {"type":"raw","c","r"}) |
  {"cmd":"stream_opts", ...} (keys push, peak, single, ram 0..2, gs_min 1..5000, gs_ms 0..60000, single_sr and dual_sr 100e3..3e6, defaults single 2.5e6 / dual 1e6 since 29.10 (S/s = register rate 250e6/d, no x2); localhost only unless `SCOPED_RAW_LAN`; reply {"type":"stream_opts","opts":...}) |
  {"cmd":"ack","seq":N} (enables ack mode: server keeps at most `ACK_MAX_INFLIGHT`=2 unacked frames, hub.rs:23, and waits; a 1 s timer clears the in-flight list) |
  {"cmd":"calib", "ch":0|1, "range": VRANGES name or "default", "zero", "cpd", "zero_res", "src":"meas"|"interp"} (reply {"type":"calib","calib":...}) | {"cmd":"get_calib"} | {"cmd":"calib_meta", "meta", "cores"} |
  {"cmd":"calib_zero","ch":0|1} (uses the stream tail mean, or the last raw frame; errors "calib_zero: no samples yet" / "calib_zero: no frame yet") |
  {"cmd":"get_state"} (state message to the caller only) |
  {"cmd":"rec_start", ...} and {"cmd":"rec_stop"} (see recording below).
State paths (`state.rs` `apply_set`): tdiv (s/div, 1-2-5 sequence), ch.0.vdiv / ch.1.vdiv (V/div, snapped and multiplied by probe; VRANGES table), ch.N.coupling ("DC"|"AC"|"GND"), ch.N.bwlimit (bool), ch.N.on (bool),
  ch.N.offset (V, clamped to +-YDIV*vdiv, vertical position), ch.N.probe (1|10|100),
  trig.mode ("auto"|"normal"|"single"), trig.source (0|1), trig.slope ("rise"|"fall"), trig.level (V, clamped to +-10*vdiv), trig.pos (0..1 horizontal),
  acq.mode ("normal"|"peak"|"avg"|"stream"|"roll"), acq.avg_n (clamped to AVG_MIN..AVG_MAX), acq.ch1x2 (bool), acq.ch1x2_order ("01"|"10"), acq.ch1x2_off (int, or "auto"/null), run (bool)
Stream mode (acq.mode "stream", or tdiv >= `stream_tdiv` = 5 ms/div, carried in the state message): no frames are sent; the server forwards every sample continuously.
  Binary message "TO1S" chunk (LE): offset 0 `b"TO1S"` | 4 u64 index (absolute index of the first sample; continuous within a seg) | 12 u32 seg (epoch: the browser clears its history when it changes) |
  Optional HW min/max (on automatically while acq.mode is "peak" in stream mode; otherwise off, `stream_opts peak`, tmcd `GP 1`; `stream_opts peak_reg` = experiment: also write W 01 6D55 in stream, unverified): flag bit3 of the TO1S flags byte = 4 extra bytes after CH2 (CH1 min, CH1 max, CH2 min, CH2 max); TO1G flags bit3 = 8-byte trailer (regs 0x15..0x18). See docs/reports/peak.md.
  16 u32 n | 20 u8 flags (bit0 gap = overrun/lost data, bit1 acquisition re-armed, bit2 resume after STOP) | 21 u8 nch (1 = CH1 only, when CH2 is off and not the trigger source; else 2) | 22 u8 sr_src (0 nominal, 1 measured, 2 pinned) | 23 reserved |
  24 f64 sr (effective samples/s) | 32 f64 t_end (server unix time of the last sample) | 40: n bytes CH1, then (nch=2) n bytes CH2.
  Text message {"type":"stream","seg","from_index","nch":1|2,"ch":[{zero,cpd,vdiv,on}] (nch entries),"tdiv","sr_nominal" (= delivered rate before the first measurement),"trig_pos","acq","stream_tdiv"}: calibration valid from `from_index` on; sent before the chunks it describes,
  on every calibration/timebase change and to each new client. A new `seg` = clear history (also whenever nch changes); the same seg with a new meta = calibration change. A jump of `index` without a gap flag (the per-client queue
  dropped old chunks, limit 16 MB) is also a gap: the client holds the last value across it and marks it. Volts = (code - zero) / cpd * vdiv.
  Triggering is done in the browser (software); the hardware trigger is forced to "normal" while streaming. STOP pauses the stream (index jumps by the elapsed time on resume, flag bit2).
Link loss (USB hiccup, 3 bad replies) does NOT start a new seg: the stream resumes in the same seg, the first chunk after it carries the gap flag (bit0) and `index` jumps over the lost samples. A new seg only on a real reset (mode/timebase/channel change).
Connection hygiene: the server sends `{"type":"hello","cid":N}` first (your client id); every send has a 15 s timeout; a client silent (no frames, no pong) for 75 s is dropped; TCP keepalive 30 s/10 s, TCP_USER_TIMEOUT 60 s. The server-side history tail is capped (16 M samples) whatever the timebase.

Recording ("Запись пуска", server side, stream mode only; survives browser disconnects):
  Client -> server: {"cmd":"rec_start","max_s":60,"pre_s":1} (both optional; max_s 1..120, default 60; pre_s 0..2 s of history before the click, default 1; Errors: already running; autoset running; not stream mode (tdiv >= 5 ms/div); "поток ещё не пошёл"; less than 512 MiB free in the rec dir. | {"cmd":"rec_stop"} (ANY client may stop; error "запись не идёт" if none).
  Server -> all clients (`hub.rs`): {"type":"rec","ev":"start","id","owner","max_s","pre_s","pre_samples","t_unix"} | {"type":"rec","ev":"stop","id","reason","owner","duration_s","samples","bytes","gaps","lost"} (reason: "stop" = rec_stop, "run_stop", "mode", "shutdown", or "time"/"size" from the rec.rs limit) | {"type":"rec","ev":"saved","rec":{id,file_bytes,samples,duration_s,n_gaps,lost_samples,end_reason,bin,csv,t_unix}} | {"type":"rec","ev":"error","id","msg"} (file not written).
  status.rec = {on:false} or {on:true,id,owner,elapsed_s,max_s,samples,bytes,gaps,lost,pre_samples} (1 Hz); status.rec_last = last saved record (as in ev saved); status.rec_file_err / rec_file_drops = write problems of the --record file (writes run on their own thread).
  While recording, commands set, run, stop, single, autoset, raw, stream_opts, calib, calib_meta, calib_zero from every client except the owner are rejected: {"type":"error","code":"rec_locked","msg":...}. The owner's run-stop (and leaving the stream mode) ends the recording (reason run_stop / mode). If the owner disconnects the recording goes on and ends by max_s, the 256 MiB size limit (reason time / size) or anybody's rec_stop. It never blocks forever (the 1 Hz tick enforces wall-clock max_s).
  Files: --rec-dir DIR (default `recordings/` next to the calib file); free space >= 512 MiB required; at most 20 files / 4 GiB kept (oldest pruned). HTTP (`rust/scoped/src/web.rs` `http_route`): GET /rec/list.json, GET /rec/<id>.to1r (as stored), GET /rec/<id>.full.csv (every sample, streamed; columns time_s,ch1_V,ch2_V,gap; t=0 at the first stored sample incl. pre-history; ch2 empty if nch=1; after a lost-data hole the time jumps and gap=1 on the first sample after it), GET /rec/<id>.csv (for table programs, at most ~100000 rows: the same as .full.csv if the file is that short, otherwise one row per N samples with columns time_s,ch1_V,ch1_min_V,ch1_max_V,ch2_V,ch2_min_V,ch2_max_V,gap, where ch*_V is the mean, time_s the first sample of the row, N is named in a comment line, a hole closes the row). Unknown or invalid id -> 404.
  Other HTTP routes: GET /ws (WebSocket upgrade), GET /state.json (state message), GET /status.json, GET /export.csv: frame mode = last frame, header `# TO1112 seq=...`; stream mode = last XDIV(10)*tdiv*sr samples, header `# TO1112 stream first_index= sr= (src) tdiv=`; both have a `# ch1 vdiv=..` line and columns time_s,ch1_V,ch2_V; 503 "no frame yet" if empty. Any other path is served statically from `--web`.
  TO1R v1 file: b"TO1R" | u16 LE version=1 | u16 reserved | u32 LE header_len | header JSON (format,version,id,start_unix,duration_s,end_reason,owner,max_s,pre_s,pre_samples,samples,chunks,nch,sr_first,sr_last,segs,n_gaps,lost_samples,gaps[{seg,index,lost,t_end,flag}],meta,mock) | records: u8 tag | u32 LE len | payload; tag 'M' = stream-meta JSON text (with added `probe`[2] and `t_unix`), tag 'C' = a verbatim TO1S chunk. Volts as in the stream (code - zero)/cpd*vdiv, times from index/sr.

Backpressure (frame mode): server sends only the newest frame; if a client is still busy (send buffer not drained) frames are dropped, never queued (latency first). In ack mode (`ack` command above) the server instead holds back frames while 2 are unacked.
Mock mode: `scoped --mock` (Rust, `rust/scoped/src/main.rs`) or `python3 server/scoped.py --mock` (Python reference) synthesizes realistic signals (sine/square/noise, honours tdiv/vdiv/trigger) so UI can be developed without hardware.
CLI (`rust/scoped/src/main.rs`): `--port` (default 8090), `--host`, `--mock`, `--cali`, `--web`, `--calib`, `--record`, `--rec-dir`, `--stream-push`, `--stream-single`, `--stream-peak`, `-v`.

## 3. Safety of the server (`scoped`, rust/scoped/src/rawguard.rs, web.rs)

raw policy (ws `{"cmd":"raw","c":"..."}`; the `raw` command is localhost-only anyway unless `SCOPED_RAW_LAN` is set):
- Default (no flag): `X` (root shell on the scope) and `Q` (stops the watchdog feed = reboot) are refused with `{"type":"error","code":"raw_denied","msg":"raw: ..."}`; nothing reaches the daemon.
- `W reg val` (also each item of `B ...;...`) passes only for registers the server writes itself: 00..03, 0A..0B, 0D..1A, 1F, 2C, 2F, 40..4B, 72..73, 7D. `A reg val` only 2B, 31, 33, 3A, 3B. `S word` only `0000B6xx` (the relay word). Anything else, or an unparsable item, is refused. A test runs the server's own generators (hwmap, trigger) and fails if one of their ops would be refused.
- Reads and ordinary commands (`R V I G* GP F? N C U T P D ...`) pass unchanged.
- `--allow-shell` (service tools: tools/swap_rs.py, swap_daemon.py, push_bin.py) lifts the refusals above. Even with it these stay refused: W 50..59 (PLL), 76 (LUT), 7A, A9, `A 00` (ADC reset), and `X` payloads that mention NAND/SPI0/memory/power-rail access (`/dev/mtd*`, `/dev/ubi*`, `/dev/mem`, `devmem`, `/dev/i2c`, `i2cset`, `flash_erase`, `nandwrite`, `ubi*` volume tools, SPI0 base `1c05000`, ...). SPI0/NAND and the MCU rails are not reachable through `W` at all; this filter closes the shell path to them. It is a seat belt against typos, not a sandbox: a deliberately obfuscated shell line can bypass it.
- Not covered by the policy (still possible via raw, out of scope): `Z hz`, `K`, `Y`.
- The released service files start scoped without the flag. A developer adds `--allow-shell` to ExecStart.

WebSocket origin: `/ws` upgrade is refused (HTTP 403) when (a) an `Origin` header is present and its authority differs from `Host` (cross-site page), or (b) the `Host` name is not local: accepted are IP literals, `localhost`, names without a dot (the PC / Pi host name) and `*.local`. This stops DNS rebinding (a page on evil.com re-pointed at 127.0.0.1 sends a matching Origin/Host). For access by a real domain name start scoped with `--allow-host NAME` (repeatable). Clients without Origin (python tools, curl) are not affected.
