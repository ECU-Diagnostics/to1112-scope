#!/usr/bin/env python3
"""Log CAN from the combo firmware's slcan port and decode with an opendbc DBC.

  can_dbc.py --port /dev/ttyACM1 --bitrate 500000 --dbc toyota_nodsu_pt_generated.dbc [--listen-only] [-o log.csv]

Needs python-can (always) and cantools (only for --dbc); both optional-imported with a clear message.
DBC names are resolved in ~/to1112/ext/opendbc/opendbc/dbc/ (not copied).  --list shows them.
"""
import argparse, os, sys, time

DBC_DIR = os.path.expanduser("~/to1112/ext/opendbc/opendbc/dbc")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    ap.add_argument("--port", default="/dev/ttyACM1", help="slcan serial port (native USB CDC0 of the board)")
    ap.add_argument("--bitrate", type=int, default=500000)
    ap.add_argument("--dbc", help="DBC file name (in opendbc dir) or a path")
    ap.add_argument("--list", action="store_true", help="list available DBC files and exit")
    ap.add_argument("--listen-only", action="store_true", help="L instead of O: never ACK / transmit")
    ap.add_argument("-o", "--out", help="CSV log file (time,id,ext,dlc,hex,decoded)")
    ap.add_argument("--seconds", type=float, default=0, help="stop after N seconds (0 = until Ctrl-C)")
    ap.add_argument("--raw", action="store_true", help="print raw frames only, do not decode")
    a = ap.parse_args()

    if a.list:
        for f in sorted(os.listdir(DBC_DIR)):
            if f.endswith(".dbc"):
                print(f)
        return 0

    try:
        import can
    except ImportError:
        sys.exit("python-can missing: pip install --user python-can pyserial")
    db = None
    if a.dbc and not a.raw:
        try:
            import cantools
        except ImportError:
            sys.exit("cantools missing: pip install --user cantools   (or use --raw)")
        p = a.dbc if os.path.exists(a.dbc) else os.path.join(DBC_DIR, a.dbc)
        db = cantools.database.load_file(p)

    bus = can.Bus(interface="slcan", channel=a.port, bitrate=a.bitrate, ttyBaudrate=115200)
    if a.listen_only:
        # python-can opens with 'O'; replace it by listen-only: C then L
        bus.serialPortOrig.write(b"C\r"); time.sleep(0.05)
        bus.serialPortOrig.write(b"L\r")
    out = open(a.out, "w") if a.out else None
    if out:
        out.write("time,id,ext,dlc,hex,decoded\n")
    t0 = time.time()
    n = 0
    try:
        while a.seconds <= 0 or time.time() - t0 < a.seconds:
            m = bus.recv(0.5)
            if m is None:
                continue
            n += 1
            dec = ""
            if db:
                try:
                    dec = str(db.decode_message(m.arbitration_id, bytes(m.data), decode_choices=False))
                except Exception:
                    try:
                        dec = db.get_message_by_frame_id(m.arbitration_id).name + " (decode error)"
                    except Exception:
                        dec = "?"
            t = m.timestamp - t0 if m.timestamp > 1e9 else m.timestamp
            hexd = bytes(m.data).hex()
            line = f"{t:10.4f} {m.arbitration_id:08X}{'x' if m.is_extended_id else ' '} [{m.dlc}] {hexd:<16} {dec}"
            print(line)
            if out:
                out.write(f"{t:.4f},{m.arbitration_id:X},{int(m.is_extended_id)},{m.dlc},{hexd},\"{dec}\"\n")
    except KeyboardInterrupt:
        pass
    finally:
        bus.shutdown()
        if out:
            out.close()
    print(f"{n} frames", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
