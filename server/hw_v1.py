import json, sys, time, urllib.request, urllib.parse
U = "http://localhost:8090"
def cmd(c): return json.load(urllib.request.urlopen(U + "/cmd?c=" + urllib.parse.quote(c), timeout=30))["r"]
def frame(n=-1):
    b = urllib.request.urlopen(U + "/fb?n=%d" % n, timeout=30).read()
    return int.from_bytes(b[:4], "little"), b[8:4008], b[4008:8008]
def rate(sec=2.0):
    n0 = frame()[0]; t = time.time(); n = n0
    while time.time() - t < sec: n = frame(n)[0]
    return (n - n0) / (time.time() - t)
if __name__ == "__main__":
    for a in sys.argv[1:]: print(a, "->", cmd(a))

FCLK = 125_000_000
def w(r, v): cmd("W %x %x" % (r, v & 0xffff))
def set_sr(sr, pre=2032, post=2016):
    """частота дискретизации sr (Sa/s) на канал: регистр 2 = 250M/sr, 0x0D/0x10 = окна до/после триггера в тактах fclk"""
    d = round(250_000_000 / sr); a = round(FCLK * pre / sr); b = round(FCLK * post / sr)
    w(2, d); w(3, d >> 16)
    w(0xd, a); w(0xe, a >> 16); w(0xf, a >> 32)
    w(0x10, b); w(0x11, b >> 16); w(0x12, b >> 32)
    return d, a, b
