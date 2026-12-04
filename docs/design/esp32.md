# esp32 combo firmware (console bridge + slcan CAN + SUMP logic analyzer)

Status: **compiles clean (arduino-cli, `--warnings all`), NOT tested on hardware.** Source: `esp32/combo/`
(`config.h` = every pin/tunable, `combo.ino`, `slcan.cpp`, `la.cpp`). Helpers: `tools/can_dbc.py`, `tools/la_dump.py`.
Binaries: `esp32/combo/build/` (merged image is git-ignored, 16 MB).

## Which USB port does what (decision)
Arduino-ESP32 3.3.10 prebuilt libs have `CONFIG_TINYUSB_CDC_MAX_PORTS=2`, so a 3-CDC composite is impossible
without rebuilding the core. Therefore the **fallback layout** is used (better anyway):

| Physical port | Linux device | Function |
|---|---|---|
| USB-C marked UART/COM (CH343, 1a86:55d3) | `/dev/ttyACM0` (as now) | **pure console bridge**, 115200 8N1, conserver.py unchanged |
| USB-C marked USB (ESP32-S3 native OTG, GPIO19/20) | 2 new `ttyACM*` (lower = CDC0) | CDC0 = **slcan**, CDC1 = **SUMP/OLS** |

Use `ls -l /dev/serial/by-id/` / product string "to1112 combo (slcan + SUMP)" to tell them apart (VID 303a). The console works with only the CH343 cable plugged; CAN/LA need the native cable (it also powers the board, so plug both for all features).

## 1. Console bridge (default, always on)
Arduino `Serial` (UART0, GPIO43/44 -> CH343) <-> `Serial1` (scope console). One FreeRTOS task on core 1, moves bytes in
1 KB blocks, no added/removed/translated bytes, no echo, no logging (DebugLevel=none). Ring buffers: host RX 16 KB, host TX 16 KB,
scope RX 32 KB, scope TX 32 KB (config.h). Pacing: the scope console has no flow control. conserver.py already paces (64-byte
writes + 20 ms = ~3.2 KB/s, well under the 11.5 KB/s of 115200), so the 32 KB TX ring is never filled by it; if something writes
faster, `Serial1.write` blocks (back-pressure to the CH343 side) rather than dropping bytes. I could not see the MicroPython main.py,
so the old bridge's exact behaviour is inferred (plain byte pump, no pacing of its own). Optional per-byte gap `CON_SCOPE_BYTE_GAP_US`.
Caveats: (a) the ROM/bootloader still prints a few lines at 115200 on UART0 at every reset (before the app) - these land in con.log,
harmless; (b) opening the port with DTR/RTS toggling resets the board via the CH343 auto-reset: conserver already sets dtr/rts False.
(c) **If the MicroPython bridge ran the host side at another baud or over a different path, change `CON_HOST_BAUD`.**

**Pins to confirm (TODO in config.h):** `CON_SCOPE_TX`=17 (ESP->scope RX), `CON_SCOPE_RX`=18 are guesses - read the real ones from
the MicroPython `main.py` (`machine.UART(n, tx=, rx=)`) and fix before flashing, otherwise the console is dead.
If the scope is also wired with a ground/level shifter nothing else changes. If MicroPython used UART2, set `CON_SCOPE_UART_NUM`
(note: `Serial1` object is hard-wired in combo.ino; for UART2 swap to `Serial2`).

## 2. CAN (TWAI + SN65HVD230) as slcan
Pins `CAN_TX_PIN`=4 (to transceiver D/TXD), `CAN_RX_PIN`=5 (R/RXD); `CAN_RS_PIN`=-1 (tie Rs to GND for high-speed mode).
SN65HVD230 is 3.3 V: power it from 3V3. Termination 120 ohm only where needed.
Commands: `S0..S8` (10k 20k 50k 100k 125k 250k 500k 800k 1M; default S6), `O` open, `L` listen-only (never ACKs), `C` close, `Z0/Z1`
timestamps (ms mod 60000, 4 hex), `t/T/r/R` tx and rx (std+ext+RTR), `F` status flags (RX full 01, overrun 08, warn 04, passive 20,
arb-lost 40, bus-error 80; latched, cleared on read), `V`,`v`,`N`, `M/m/U/Q` accepted and ignored (acceptance filter = accept all),
`s` (raw BTR) -> error. Extension `E`: `E<tec><rec><state>` + counters (rx tx txfail arb bus ovr qfull busoff) as text.
Replies: `\r` OK, `\a` error, `z\r`/`Z\r` after tx. Bus-off recovers automatically. Sample points ~80% (800k: 68%, 1M: 75%).
Not implemented: CAN FD, hardware filters (M/m), raw `s` timing.

## 3. Logic analyzer (SUMP/OLS)
8 channels D0..D7 = GPIO 6..13 (`LA_D0..7`), plus `LA_CLK_PIN`=14: **output** sample clock (LEDC, looped internally into the
LCD_CAM pixel-clock input) - leave unconnected (or probe it). Add a common ground. 3.3 V inputs only (not 5 V tolerant!).
Path: LCD_CAM camera 8-bit mode, DE/HSYNC/VSYNC tied to constant 1, GDMA RX ring (descriptors of 4032 B, owner-check off) into an up
to 6 MB PSRAM ring; ISR counts finished descriptors; a task scans finished chunks for the trigger while DMA keeps running (gapless).
Window sent = [trigger - pre, +read samples), newest sample first as SUMP requires. Pre/post given by PulseView's capture ratio.
* Max rate **20 MS/s** advertised (`LA_MAX_RATE_HZ`). Reason: sigrok/OLS compute `divisor = 100 MHz/rate - 1`; LEDC (80 MHz) can produce
  exactly the rates that divide 20 MHz (20M,10M,5M,4M,2M,1M,500k,...), so those are exact; other divisors are approximated by the
  fractional LEDC divider. 40 MS/s is physically probably possible (PSRAM DMA ~40 MB/s, S3 camera PCLK up to 40+ MHz) but is outside the
  100 MHz/N grid and the software trigger scan (~1 byte per 12 cycles at 240 MHz) is the limit; **max stable rate has to be measured** (test 4 below).
* Trigger: one stage, level pattern `(sample & mask) == value` (C0/C1; serial/edge/multi-stage ignored). No mask = immediate.
* Depth: PulseView/classic SUMP counts are 16-bit x4 => **262144 samples max** (what metadata reports). Several MB (up to
  ~ring-64 KB = ~5.9 MB) via the non-standard commands 0x90/0x91 used by `tools/la_dump.py`.
* Channel groups: only group 0 exists; if the host enables groups 1-3 they are sent as zero bytes.
* Biggest unverified item: LCD_CAM keeps receiving past the `cam_rec_data_bytelen` (64 KB) EOF in this DE-only/no-VSYNC configuration
  (`cam_stop_en=0`, ring without owner check). If captures freeze after ~65 KB the fix is in `camConfigure()`/`captureStart()` (re-trigger
  `cam_start` on the RX-EOF callback, or toggle VSYNC via a real pin like esp32-camera does).

## Build (on the PC; heavy work there)
```
rsync -a --exclude build ~/to1112/proj/esp32/combo/ user@build-host:to1112-combo/combo/
ssh user@build-host 'cd ~/to1112-combo && arduino-cli compile --fqbn esp32:esp32:esp32s3:PSRAM=opi,FlashSize=16M,FlashMode=qio,USBMode=default,CDCOnBoot=default,PartitionScheme=fatflash,DebugLevel=none combo --output-dir out --warnings all'
scp user@build-host:to1112-combo/out/combo.ino.{bin,bootloader.bin,partitions.bin,merged.bin} ~/to1112/proj/esp32/combo/build/
```
Options: `USBMode=default` = TinyUSB OTG (needed for 2 CDC); `CDCOnBoot=default` (=Disabled) keeps `Serial` on UART0/CH343; OPI PSRAM
for N16R8; flash 16 MB, QIO (N16 flash is quad; if the board does not boot try `FlashMode=dio`). Partition `ffat.csv`: app 2 MB at 0x10000.
Size: 400 KB (19% of app slot).

## Flash (esptool is needed: `pipx run esptool` or `pip install --user esptool`; the Arduino-ESP32 package also bundles one)
**First back up the MicroPython image:** `esptool --chip esp32s3 -p /dev/ttyACM0 -b 921600 read_flash 0 0x1000000 ~/to1112/esp32-micropython-backup.bin`
(close conserver.py first - it holds the port; stop it so that the CH343 is free; enter download mode with BOOT+RESET if auto-reset fails).
Flash combined image: `esptool --chip esp32s3 -p /dev/ttyACM0 -b 921600 write_flash 0x0 ~/to1112/proj/esp32/combo/build/combo.ino.merged.bin`
or per part: `write_flash 0x0 combo.ino.bootloader.bin 0x8000 combo.ino.partitions.bin 0xe000 boot_app0.bin 0x10000 combo.ino.bin`
(S3 bootloader offset is 0x0). Then press RESET and restart conserver.py.
**Rollback to MicroPython:** `esptool --chip esp32s3 -p /dev/ttyACM0 -b 921600 write_flash 0 ~/to1112/esp32-micropython-backup.bin`.
(Erase is implicit; `erase_flash` first only if the layout acts weird.)

## Test plan (exact commands; laptop; in this order, console first because it is the lifeline)
1. Console: stop nothing else; `python3 ~/to1112/conserver.py &`; `echo 'echo hi' > ~/to1112/con.in; sleep 1; tail -3 ~/to1112/con.log` must show `hi`.
   Then a 60-70 KB heredoc upload exactly as usual and `md5sum` on the scope vs local. If dead: fix `CON_SCOPE_TX/RX` in config.h, rebuild.
2. USB enumeration: plug native port; `ls -l /dev/serial/by-id/` -> two interfaces of "to1112 combo"; lower ttyACM = slcan, higher = SUMP.
3. slcan without bus (loopback check, no transceiver needed only for protocol): `printf 'V\r' > /dev/ttyACM1` with
   `stty -F /dev/ttyACM1 raw 115200; timeout 1 cat /dev/ttyACM1 & printf 'V\r'>/dev/ttyACM1` -> `V0101`. `S6\rO\r` -> `\r\r`; `E\r` -> `E0000...`.
   Real bus: `pip install --user python-can cantools pyserial`; `python3 ~/to1112/proj/tools/can_dbc.py --port /dev/ttyACM1 --bitrate 500000 --listen-only --raw --seconds 10`
   (use L first on any unknown bus!). With a DBC: `--dbc toyota_nodsu_pt_generated.dbc` (see `--list`). Quick python-can: `python3 -m can.viewer -i slcan -c /dev/ttyACM1 -b 500000`.
   Two-node test: connect ESP CAN to another CAN node/adapter on the same bus with termination; send `T123456788AABBCCDDEEFF0011\r` and observe the other side.
4. Logic analyzer: wire a known signal (e.g. scope's 1 kHz probe-comp / a PWM) to D0 + GND. `sigrok-cli -d ols:conn=/dev/ttyACM2 --config samplerate=1m --samples 100000 -O ascii --channels 0` (or open PulseView -> "Openbench Logic Sniffer & SUMP compatibles", the port above, 8 channels, rate 1 MHz..20 MHz).
   Raw/long: `python3 ~/to1112/proj/tools/la_dump.py --port /dev/ttyACM2 --rate 20000000 --samples 4000000 --pre 100000 --trig-mask 1 --trig-value 1 -o /tmp/cap.vcd`.
   Stability sweep: feed a 1 MHz square wave, capture 4M samples at 20/10/5 MS/s, check the transitions are evenly spaced (period = rate/1e6 samples +-0). Probe the clock pin 14 with the scope to verify the exact rate. If it works with margin, raise `LA_MAX_RATE_HZ` (and fix the rate quantisation, see above).
5. All three at once: run CAN traffic + 20 MS/s capture while a heredoc upload runs on the console; verify md5 again.

## Open items / risks
* Scope-side UART pins (TODO), CAN/LA pin choice (free to change, avoid 26-37, 19/20, 43/44, 0/3/45/46).
* LA ring/EOF behaviour and max rate unverified on silicon (see above). ESP32-S3 pad matrix loop-back of LEDC to CAM PCLK is the standard trick but unconfirmed here.
* `CDC0`/`CDC1` order on the host depends on enumeration; slcan is the first interface.
