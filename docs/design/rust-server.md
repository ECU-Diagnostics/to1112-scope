# Rust port of the host server (rust/scoped)

Drop-in replacement for `server/scoped.py`: same CLI (`--port --host --mock --cali --web --calib --record -v`, hidden `--tmc-module`), same `/ws` protocol (JSON + binary frames, TO1S stream chunks, `raw` only from localhost), same `/state.json`, `/status.json`, `/export.csv`, static serving of `web/`.

## Design
- Crate `rust/scoped` (standalone, not in a workspace; tmcd untouched). axum 0.8 + tokio (2 workers), rusb with `vendored` (static libusb).
- One dedicated device thread (`device.rs`: UsbReader / MockReader) posts frames and stream chunks into `Hub` under one mutex; async client tasks take the lock briefly.
- Modules mirror Python: hwmap, trigger, cali_dat, maxrate, state (State/Calib/build_cfg), frame (TO12 parse, WS packet encode), stream (TO1S chunk, StreamSession incl. parking trigger at 255), mock, record, hub (queues, drop policy, commands, autoset, CSV), web.
- Per-client queues: latest-frame-wins, ack mode (2 in flight), stream queue 2 MB with merge up to 65536 samples and drop-oldest.
- `UsbTmc` (real USB) is compile-only here; it was never executed. Tests use FakeTmc via `--tmc-module faketmc` + `FAKE_TMC_CTL`.

## Tests
- `SCOPED_BIN=<path> python3 server/test_scoped.py` (hook in test_scoped.py; expectations unchanged): 26 tests, 0 failed with the Rust binary (3 runs); Python still 0 failed (one transient failure seen once in one Python run, not reproduced).
- cargo test: fmt and stream-session unit tests pass.
- HTTP: bodies/status match Python; header names are lower-case and Connection/Content-Length handled by hyper. 403/404 are `text/plain` as in Python.
- Known differences: JSON float text (`5e-6` vs `5e-06`, `128.0` vs `128`, compact separators) - identical after parsing; malformed-JSON error text differs. Not done: gen_vectors byte-level comparison for hwmap/trigger/synth (covered indirectly by the test suite).

## Perf (mock, 1 client, localhost, 5 s)
| mode | python msgs/s, CPU | rust msgs/s, CPU |
|---|---|---|
| frame | 70.7, 20.0% | 70.4, 2.8% |
| stream (tdiv 50 ms) | 108.2, 14.8% | 117.8, 2.8% |

## Switch-over
1. Binary: `rust/scoped/dist/scoped` (rebuild: rsync `rust/scoped` to PC, `cargo build --release`).
2. Stop the Python server on :8090, start `rust/scoped/dist/scoped --port 8090 --host 0.0.0.0` with the same flags/env as before (`--cali`, `--calib server/calib.json`). Web and calib default to `<repo>/web` and `<repo>/server/calib.json` found relative to the binary/cwd.
3. First check with the real scope: status `usb` becomes connected, frames flow, stream mode works. The real USB path has not been run yet.
4. Rollback: stop the Rust binary and start `python3 server/scoped.py ...` again.
