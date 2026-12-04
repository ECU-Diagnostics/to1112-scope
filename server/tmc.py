#!/usr/bin/env python3
# Минимальный USB-TMC хост через pyusb (без драйвера ядра) для Hantek TO1112 (101f:101e).
import usb.core, usb.util, sys, struct, time

dev = usb.core.find(idVendor=0x101f, idProduct=0x101e)
if dev is None:
    sys.exit("устройство 101f:101e не найдено")

cfg = dev.get_active_configuration()
intf = None
for i in cfg:
    if i.bInterfaceClass == 0xFE and i.bInterfaceSubClass == 0x03:
        intf = i; break
if intf is None:
    print("интерфейсы устройства:")
    for i in cfg:
        print("  if=%d class=0x%02x sub=0x%02x proto=0x%02x" %
              (i.bInterfaceNumber, i.bInterfaceClass, i.bInterfaceSubClass, i.bInterfaceProtocol))
    sys.exit("TMC-интерфейс (0xFE/0x03) не найден")

ifnum = intf.bInterfaceNumber
try:
    if dev.is_kernel_driver_active(ifnum):
        dev.detach_kernel_driver(ifnum)
except Exception as e:
    print("detach:", e)
usb.util.claim_interface(dev, ifnum)
time.sleep(0.1)

ep_out = usb.util.find_descriptor(intf, custom_match=lambda e:
    usb.util.endpoint_direction(e.bEndpointAddress)==usb.util.ENDPOINT_OUT and
    usb.util.endpoint_type(e.bmAttributes)==usb.util.ENDPOINT_TYPE_BULK)
ep_in = usb.util.find_descriptor(intf, custom_match=lambda e:
    usb.util.endpoint_direction(e.bEndpointAddress)==usb.util.ENDPOINT_IN and
    usb.util.endpoint_type(e.bmAttributes)==usb.util.ENDPOINT_TYPE_BULK)
print("TMC if=%d  OUT=0x%02x IN=0x%02x  maxpkt=%d" %
      (ifnum, ep_out.bEndpointAddress, ep_in.bEndpointAddress, ep_out.wMaxPacketSize))

_tag = [1]
def _nt():
    t = _tag[0]; _tag[0] = (_tag[0] % 254) + 1; return t

def _clear():
    try: ep_out.clear_halt()
    except Exception: pass
    try: ep_in.clear_halt()
    except Exception: pass

def tmc_write(cmd):
    data = (cmd + "\n").encode()
    t = _nt()
    hdr = struct.pack('<BBBB', 1, t, 0xFF ^ t, 0) + struct.pack('<I', len(data)) + struct.pack('<BBBB', 1, 0, 0, 0)
    msg = hdr + data
    if len(msg) % 4:
        msg += b'\x00' * (4 - len(msg) % 4)
    for attempt in (0, 1):
        try:
            ep_out.write(msg, timeout=2000); return
        except usb.core.USBError:
            _clear(); time.sleep(0.05)
    ep_out.write(msg, timeout=2000)

def tmc_read(maxlen=2048, timeout=2000):
    out = b''
    while True:
        t = _nt()
        req = struct.pack('<BBBB', 2, t, 0xFF ^ t, 0) + struct.pack('<I', maxlen) + struct.pack('<BBBB', 0, 0, 0, 0)
        for attempt in (0, 1):
            try:
                ep_out.write(req, timeout=2000); break
            except usb.core.USBError:
                _clear(); time.sleep(0.05)
        else:
            ep_out.write(req, timeout=2000)
        # первый пакет, потом ровно остаток: гаджет добивает сообщение до 4 байт и не шлёт ZLP, поэтому чтение
        # с запасом сообщения длиной кратно 512 ждёт до таймаута
        mps = ep_in.wMaxPacketSize or 512
        chunk = bytes(ep_in.read(mps, timeout=timeout))
        size = struct.unpack('<I', chunk[4:8])[0]
        full = (12 + size + 3) & ~3
        while len(chunk) < 12 + size and len(chunk) % mps == 0:
            more = bytes(ep_in.read(full - len(chunk), timeout=timeout))
            if not more:
                break
            chunk += more
        attrs = chunk[8]
        out += chunk[12:12+size]
        if attrs & 0x01:   # EOM
            break
        if size < maxlen:
            break
    return out

def ask(cmd, **kw):
    tmc_write(cmd)
    time.sleep(0.3)     # дать phoenix прочитать /dev/usbtmc0 и подготовить ответ
    return tmc_read(**kw)

if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "*IDN?"
    r = ask(cmd)
    print("<<", r[:200].decode(errors='replace') if cmd.endswith('?') else "ok")
