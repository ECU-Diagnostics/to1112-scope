# Windows package (Windows 7 SP1 and Windows 10)

A ready-to-run folder for Windows: the user unpacks it and double-clicks `START.bat`. Nothing is installed
except the USB driver, and no network is needed: the server listens on `127.0.0.1` only.

**Tested by the author on a real TO1112 under Windows 7 SP1 and Windows 10: it starts from `START.bat` and works.**
One scope unit; other setups are untested.

## How it works

`scoped` is cross-compiled from `rust/scoped` for Windows with the Rust `i686-pc-windows-gnu` and
`x86_64-pc-windows-gnu` targets (MinGW). The user never starts the `.exe` directly; `START.bat` does everything:

1. Picks `bin32\scoped.exe` or `bin64\scoped.exe` from `PROCESSOR_ARCHITECTURE`.
2. Waits for the scope (USB `101F:101E`) and checks the registry for the WinUSB driver. On the first run it opens
   [Zadig](https://zadig.akeo.ie/) with short instructions to install WinUSB (once per PC).
3. Starts `scoped --host 127.0.0.1 --port 8090 --no-mirror --stop-file server\stop.flag`, waits for the port.
4. Opens a bundled portable Firefox ESR 115 (the last release that runs on Windows 7) with its own profile,
   updates and telemetry off (`policies.json`, `user.js`), so the user's own browser is not touched.
5. When the browser window is closed, it creates `stop.flag`: `scoped` exits cleanly (Windows has no SIGTERM for
   a console program), and is killed only if it does not stop within a few seconds.

`DIAG.bat` collects OS version, USB driver registry keys, processes, port state and the server log into
`diag.txt` for remote support.

The user-facing text (`START.bat`, `DIAG.bat`, `README.txt`) is in Russian, because the package was made for
Russian-speaking users.

## Building the package

These files are only the launcher. You supply yourself:

- `bin32/scoped.exe`, `bin64/scoped.exe`, built from `rust/scoped`;
- `web/` (copy of the repository's `web/`), `server/calib.json`, and your own `server/root_cali.dat` read from
  your scope (factory calibration; not included in this repository);
- `firefox32/`, `firefox64/`: portable Firefox ESR 115 (32- and 64-bit);
- `driver/zadig-2.9.exe` from the Zadig website.

Then:

```
python3 pack.py tools/release/win7 PKG TO1112-Win7.zip
```

`pack.py` writes the `.bat` files in CP866 with CRLF and `README.txt` in UTF-8 with a BOM (what Windows 7 `cmd` and
Notepad expect), puts the browser policy and profile in place, removes Firefox's updater and crash reporter, and zips
the folder.
