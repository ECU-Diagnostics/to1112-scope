# webusb: Chrome WebUSB mode without the Python server

Files: web/tmc_webusb.js, web/hostphys.js, web/transport_webusb.js, web/webusb.test.js (`node web/webusb.test.js`, 19 tests, fake USBDevice emulating the daemon).

## Layers
- `TmcWebUsb` (tmc_webusb.js): USB-TMC framing identical to server/tmc.py. OUT: `[1,tag,~tag,0,u32 len,1(EOM),0,0,0]+data` padded to 4. IN: `[2,tag,~tag,0,u32 maxlen,0,0,0,0]`, reply header 12 bytes, size at +4, EOM bit0 at +8; follows up with more requests if no EOM and size==maxlen. bTag cycles 1..254, echo of tag/~tag is verified. Commands are serialised (promise chain). bulk-in length rounded up to wMaxPacketSize. Error path: `recover()` = INITIATE_ABORT_BULK_IN(3)/CHECK(4), INITIATE_CLEAR(5)/CHECK(6) class requests (best effort, errors ignored, the daemon may not implement them) + clearHalt on both endpoints; one retry for bulk-out. WebUSB has no transfer timeout: Promise.race with a timer (kind 'timeout').
- `HostPhys` (hostphys.js): port of hwmap.py (timebase, 595 byte/word, ranges, TDIVS/VDIVS, snap, trigger/offset hooks return [] like Python), of scoped.py apply_set, Calib (in-memory, optional localStorage), build_cfg, parse_frame (TO12 + legacy 8000 B), Roll (min/max buckets), sampleToVolts/levelCode. Golden register values checked against Python.
- `WebUsbTransport` (transport_webusb.js): the whole scoped.py pipeline in the page (state, cfg diff -> `B ...` batch with single-op fallback, F? loop, run/stop/single/normal/auto/roll, autoset, raw, calib, calib_zero, get_state, reconnect after USB error, status messages).

## Interface (same as web/mock.js OscMock)
```
const t = new WebUsbTransport(deliver, {storage?: localStorage});
await t.connect();   // inside a click handler: navigator.usb.requestDevice({101f:101e}) or reuse getDevices()
t.start();           // acquisition loop
t.handle(jsonText);  // exactly the client->server JSON of API.md
t.stop();
```
`deliver(data)` gets a string (JSON: state/status/error/raw/calib) or an ArrayBuffer (binary frame per API.md section 2, byte-identical layout to the Python server). `t.socketLike()` returns a WebSocket look-alike (send/onmessage/onopen/onclose/close, binaryType) for code that wants `ws`.

## Hook for core.js / index.html
core.js has no transport code; the page glue creates either a WebSocket or `new OscMock(deliver)` for `?mock=1`. Add a third branch, `?usb=1` (or a "Connect USB" button, WebUSB needs a user gesture):
1. `<script src="hostphys.js"><script src="tmc_webusb.js"><script src="transport_webusb.js">` before the glue.
2. `const t = new WebUsbTransport(onMessage, {storage: localStorage}); await t.connect(); t.start();` then use `t.handle(text)` wherever the WS does `ws.send(text)`. `onMessage(data)` is the same function the WS `onmessage` / mock `deliver` uses (it receives `data` directly, not an event).
3. Feature test: `WebUsbTransport.supported()` (Chrome, https or localhost; Android Chrome works). The TMC interface may be claimed by the kernel on Linux desktops (usbtmc driver): detach/unbind or use udev; Android has no such driver.
4. Note: server-only messages that the UI may expect: `caps`, `tdivs`, `vdivs` are included in state messages as in Python.

## Differences / caveats
- No recording, no CSV export (HTTP) and no multi-client logic (no ack/backpressure; ack ignored).
- Frames are always the newest (loop is synchronous: one F? at a time), so latency behaves like the Python server.
- calibration persists only if `storage` given (key `to1112.calib`); server/calib.json is not read.

## To verify on hardware
1. Chrome (phone or PC) opens the page over https/localhost, chooser shows the scope, claimInterface succeeds (on Linux PC make sure `usbtmc` is not bound: `echo -n 1-x:1.0 > /sys/bus/usb/drivers/usbtmc/unbind`).
2. `{"cmd":"raw","c":"R 0d"}` returns hex; `{"cmd":"raw","c":"F?"}` returns "<8016 bytes binary: 5457 4f31 32...>" (TO12 magic is 54 4f 31 32).
3. F? reply of 8016 bytes in one REQUEST_DEV_DEP_MSG_IN with maxlen 16384: check that transferIn(maxlen+12 rounded) gets header and payload together (if the daemon splits at 512 B, the code reads the rest; EOM expected on the last).
4. Whether the daemon needs the old 0.3 s pause between write and request (tmc.py `ask()` has it, scoped.py does not and works), same here: none.
5. Error recovery: unplug/replug cable, status goes disconnected then connected without page reload (a fresh `requestDevice` may be needed after replug on some Chromes; getDevices() is tried first).
6. Whether the daemon answers the class control requests (abort/clear); harmless if not.
7. Timing: fps vs the Python server (70-84 fps expected over USB).
