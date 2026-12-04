#!/usr/bin/env python3
# Живой просмотр: кадры по USB-TMC от tmcd.lua (4000 CH1 + 4000 CH2), страница на :8090
import http.server, socketserver, threading, time, json, os, sys, importlib, urllib.parse
D = os.path.expanduser("~/to1112")
st = {"w1": [], "w2": [], "n": 0, "t": 0.0}
hist = []  # (t, min1, max1, avg1, min2, max2, avg2) по кадрам, последние 120 с
cv = threading.Condition()
cmdq = []  # (команда, {"ev": Event, "r": ответ})
def reader():
    sys.argv = [sys.argv[0]]; tmc = None
    while True:
        try:
            if tmc is None:
                if "tmc" in sys.modules: tmc = importlib.reload(sys.modules["tmc"])
                else: import tmc
            while cmdq:  # команды управления (W/R/S/A) между кадрами
                c, box = cmdq.pop(0); tmc.tmc_write(c)
                box["r"] = tmc.tmc_read(maxlen=64, timeout=2000).decode(errors="replace"); box["ev"].set()
            tmc.tmc_write("F?"); r = tmc.tmc_read(maxlen=8192, timeout=15000)
            if len(r) != 8000: continue
            w1, w2 = list(r[:4000]), list(r[4000:]); t = time.time()
            with cv:
                st.update(w1=w1, w2=w2, n=st["n"] + 1, t=t)
                hist.append((round(t, 3), min(w1), max(w1), round(sum(w1) / 4000, 2), min(w2), max(w2), round(sum(w2) / 4000, 2)))
                while hist and hist[0][0] < t - 120: hist.pop(0)
                cv.notify_all()
        except BaseException as e:
            print("tmc:", e, flush=True)
            try:
                import usb.util; usb.util.dispose_resources(sys.modules["tmc"].dev)
            except Exception: pass
            tmc = None; time.sleep(1)
threading.Thread(target=reader, daemon=True).start()
def PAGE():
    with open(D + "/live.html", "rb") as f: return f.read()
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        u = urllib.parse.urlparse(self.path); q = urllib.parse.parse_qs(u.query)
        if u.path == "/h":
            since = float(q.get("since", ["0"])[0])
            with cv: h = [p for p in hist if p[0] > since]
            body = json.dumps({"now": time.time(), "h": h}).encode(); ct = "application/json"
        elif u.path == "/f":
            n = int(q.get("n", ["-1"])[0])
            with cv:
                cv.wait_for(lambda: st["n"] != n, timeout=1.0)  # long-poll: ждём новый кадр
                body = json.dumps(st).encode()
            ct = "application/json"
        elif u.path == "/fb":  # бинарный кадр: u32 n + u32 возраст_мс + 4000 CH1 + 4000 CH2
            n = int(q.get("n", ["-1"])[0])
            with cv:
                cv.wait_for(lambda: st["n"] != n, timeout=1.0)
                body = st["n"].to_bytes(4, "little") + int(max(0, time.time() - st["t"]) * 1000).to_bytes(4, "little") + bytes(st["w1"]) + bytes(st["w2"])
            ct = "application/octet-stream"
        elif u.path == "/cmd":  # /cmd?c=W%207d%200001 -> ответ демона на осциллографе
            box = {"ev": threading.Event(), "r": None}; cmdq.append((q.get("c", [""])[0], box))
            box["ev"].wait(20); body = json.dumps({"r": box["r"]}).encode(); ct = "application/json"
        elif u.path == "/delay":  # для headless-скриншота: держит onload 4 с
            time.sleep(4); body = b"GIF89a\x01\0\x01\0\0\0\0;"; ct = "image/gif"
        else:
            body = PAGE(); ct = "text/html; charset=utf-8"
        self.send_response(200); self.send_header("Content-Type", ct)
        self.send_header("Cache-Control", "no-store"); self.end_headers(); self.wfile.write(body)
class S(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True; allow_reuse_address = True
    def server_bind(self):  # без getfqdn (виснет без DNS)
        socketserver.TCPServer.server_bind(self); self.server_name = "localhost"; self.server_port = 8090
S(("0.0.0.0", 8090), H).serve_forever()
