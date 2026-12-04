-- ui_sim.lua : host test for daemon/ui.lua with a fake api and an in-memory framebuffer.
io.stdout:setvbuf("no")
-- usage: luajit tools/ui_sim.lua [bpp=16|32] [outdir=docs/reports/ui] [slow=20] [-joff via luajit -joff]
-- Dumps PPM -> PNG (pnmtopng), runs scripted touch events with assertions, prints timing.
local ffi = require("ffi")
local bit = require("bit")
local here = (arg[0]:match("^(.*)/tools/") or ".")
package.path = here .. "/daemon/?.lua;" .. package.path
local BPPA = tonumber(arg[1]) or 16
local OUT = arg[2] or (here .. "/docs/reports/ui")
local SLOW = tonumber(arg[3]) or 20
os.execute("mkdir -p " .. OUT)

local fbmem = ffi.new("uint8_t[?]", 800 * 480 * 4)
local fbinfo = {mem = fbmem, xres = 800, yres = 480, bpp = BPPA, line = 800 * BPPA / 8}
if BPPA == 16 then fbinfo.ro, fbinfo.rl, fbinfo.go, fbinfo.gl, fbinfo.bo, fbinfo.bl = 11, 5, 5, 6, 0, 5
else fbinfo.ro, fbinfo.rl, fbinfo.go, fbinfo.gl, fbinfo.bo, fbinfo.bl = 16, 8, 8, 8, 0, 8 end

-- virtual clock: cpu time * SLOW (ARM estimate) + idle usleep
local c0, idle = os.clock(), 0
local function now() return (os.clock() - c0) * SLOW + idle end

local regs = {}
local wlog = {}
local st = {out = ffi.new("uint8_t[?]", 16 + 2 * 5000), N = 4000, flags = 1, tf = -100, fn = 0, hostw = 0}
local armed = true
local evq = {}
local dmmq = ""
local U   -- ui module
local sigmode = "sine"
local api = {fb = fbinfo, st = st, now = now}
function api.rreg(r)
  if r == 0x04 or r == 0x06 then return 100 end
  return regs[r] or 0
end
function api.wreg(r, v) regs[r] = v; wlog[#wlog + 1] = string.format("W %02X %04X", r, v) end
function api.wadc(r, v) wlog[#wlog + 1] = string.format("A %02X %04X", r, v) end
function api.w595(v) regs.w595 = v; wlog[#wlog + 1] = string.format("S %08X", v) end
function api.pet() end
function api.arm() armed = true end
function api.ui_events() local e = evq; evq = {}; return e end
function api.dmm_read() local d = dmmq; dmmq = ""; return d end
function api.dmm_write(c) wlog[#wlog + 1] = "DMM " .. c end
local seq = 0
function api.grab()
  if not armed then return false end
  local S = U.S()
  local d = (regs[2] or 0) + (regs[3] or 0) * 65536
  local sr = d > 0 and 250e6 / d or 1e5
  local N = st.N
  local f1, f2 = 1000, 1000
  for c = 1, 2 do
    local ch = S.ch[c]
    local vdiv = U.P.VR[ch.ri][1]
    local zero = 128 + math.floor(ch.off * 25 + 0.5)
    local amp = (c == 1) and 2.0 or 1.5
    for i = 0, N - 1 do
      local t = (i - N / 2) / sr
      local v
      if c == 1 then v = amp * math.sin(2 * math.pi * f1 * t) + 0.5
      else v = (math.floor((t * f2 * 2) % 2) == 0) and amp / 2 or -amp / 2 end
      local raw = math.floor(zero + v / vdiv * 25 + 0.5)
      if raw < 0 then raw = 0 elseif raw > 255 then raw = 255 end
      st.out[16 + (c - 1) * N + i] = raw
    end
  end
  st.flags = 1; st.fn = st.fn + 1
  return true
end

-- helpers
local function dump(name)
  local w, h = 800, 480
  local f = assert(io.open(OUT .. "/" .. name .. ".ppm", "wb"))
  f:write("P6\n800 480\n255\n")
  local rows = {}
  local p16 = ffi.cast("uint16_t*", fbmem)
  local p32 = ffi.cast("uint32_t*", fbmem)
  for y = 0, h - 1 do
    local t = {}
    for x = 0, w - 1 do
      local r, g, b
      if BPPA == 16 then
        local v = p16[y * w + x]
        r = bit.band(bit.rshift(v, 11), 31) * 255 / 31; g = bit.band(bit.rshift(v, 5), 63) * 255 / 63
        b = bit.band(v, 31) * 255 / 31
      else
        local v = p32[y * w + x]
        r = bit.band(bit.rshift(v, 16), 255); g = bit.band(bit.rshift(v, 8), 255); b = bit.band(v, 255)
      end
      t[#t + 1] = string.char(math.floor(r + 0.5), math.floor(g + 0.5), math.floor(b + 0.5))
    end
    rows[#rows + 1] = table.concat(t)
  end
  f:write(table.concat(rows)); f:close()
  os.execute(string.format("pnmtopng %s/%s.ppm > %s/%s.png 2>/dev/null; rm -f %s/%s.ppm", OUT, name, OUT, name, OUT, name))
end

local tmax, tsum, tn = 0, 0, 0
local frames0
local function run(n)
  for i = 1, n do
    local a = os.clock()
    local ok, did = pcall(U.step, api, now())
    local d = os.clock() - a
    if not ok then error("step error: " .. tostring(did)) end
    if d > tmax then tmax = d end
    tsum = tsum + d; tn = tn + 1
    if not did then idle = idle + 0.0002 end
  end
end
local function ev(t, c, v) evq[#evq + 1] = {t, c, v} end
local function press(x, y)
  ev(3, 0x35, x); ev(3, 0x36, y); ev(3, 0x39, 1); ev(1, 0x14a, 1); ev(0, 0, 0)
end
local function move(x, y) ev(3, 0x35, x); ev(3, 0x36, y); ev(0, 0, 0) end
local function release() ev(3, 0x39, -1); ev(1, 0x14a, 0); ev(0, 0, 0) end
local function tap(x, y) press(x, y); run(8); release(); run(8) end
local function findw(label)
  for _, b in ipairs(U.R.wl) do
    if b.lab then local l = b.lab(); if l == label then return b end end
  end
  error("no widget " .. label)
end
local function tapw(label) local b = findw(label); tap(b.x + b.w / 2, b.y + b.h / 2) end
local fails = 0
local function check(cond, msg)
  if cond then print("ok   " .. msg) else print("FAIL " .. msg); fails = fails + 1 end
end
local function logfind(pat)
  for i = #wlog, 1, -1 do if wlog[i]:find(pat) then return true end end
  return false
end

-- DMM frame builder: value digits string "1234", dp after digit k (0 none), neg, flags
local SEGC = {["0"] = 0x7d, ["1"] = 0x05, ["2"] = 0x5b, ["3"] = 0x1f, ["4"] = 0x27, ["5"] = 0x3e, ["6"] = 0x7e, ["7"] = 0x15, ["8"] = 0x7f, ["9"] = 0x3f}
local function dmmframe(digs, dp, neg)
  local n = {}
  for i = 0, 13 do n[i] = 0 end
  n[0] = 4 + 2           -- DC, auto
  local d = {}
  for i = 1, 4 do d[i] = SEGC[digs:sub(i, i)] end
  n[1] = bit.rshift(d[1], 4) + (neg and 8 or 0); n[2] = bit.band(d[1], 15)
  n[3] = bit.rshift(d[2], 4) + (dp == 1 and 8 or 0); n[4] = bit.band(d[2], 15)
  n[5] = bit.rshift(d[3], 4) + (dp == 2 and 8 or 0); n[6] = bit.band(d[3], 15)
  n[7] = bit.rshift(d[4], 4) + (dp == 3 and 8 or 0); n[8] = bit.band(d[4], 15)
  n[12] = 4              -- Volt
  local t = {}
  for i = 0, 13 do t[#t + 1] = string.char((i + 1) * 16 + n[i]) end
  return table.concat(t)
end

-- ---------------------------------------------------------------- scenario
local CFGp = {"/tmp/ui_sim_settings.lua"}
os.remove(CFGp[1])
U = require("ui")
U.CFG.save_paths = CFGp
U.CFG.save_every = 0.5
local t0 = os.clock()
U.init(api)
print(string.format("init %.1f ms (bpp %d)", (os.clock() - t0) * 1000, BPPA))
run(120)
dump("01_ch")
local S = U.S()
check(U.R.nf > 2, "frames rendered: " .. U.R.nf)
local ri0 = S.ch[1].ri
S.sel = 1
tapw("V+")
check(S.ch[1].ri == ri0 + 1, "V+ raises ch1 range")
run(30)
check(logfind("^S "), "595 word written after V+")
tapw("V-"); check(S.ch[1].ri == ri0, "V- lowers ch1 range")
tapw("CH2"); check(S.sel == 2, "CH2 selected")
tapw("DC"); check(S.ch[2].cpl == 1, "CH2 coupling -> AC")
tapw("CH1")
tapw("TRG")
run(40)
check(S.page == 2, "TRIG page")
local ti0 = S.ti
tapw("T+"); check(S.ti == ti0 + 1, "t/div +")
tapw("RISE"); check(S.trig.slope == "fall", "slope -> fall")
tapw("M:AUTO"); check(S.trig.mode == "normal", "mode -> normal")
tapw("M:NORM"); check(S.trig.mode == "single", "mode -> single")
tapw("M:SNGL"); check(S.trig.mode == "auto", "mode -> auto")
tapw("LVL+"); check(S.trig.lvl > 0.05, "level +")
run(40)
dump("02_trig")
tapw("MEA"); run(120)
check(S.page == 3, "MEAS page")
local stt = U.R.st[1]
check(stt and math.abs(stt.freq - 1000) < 30, "ch1 freq ~1 kHz: " .. tostring(stt and stt.freq))
check(stt and stt.vpp > 3.0 and stt.vpp < 5.0, "ch1 vpp ~4 V: " .. tostring(stt and stt.vpp))
dump("03_meas")
dmmq = dmmframe("1234", 1, false) .. dmmframe("1234", 1, false)
tapw("DMM"); run(80)
check(U.R.dmm and U.R.dmm.val == "1.234" and U.R.dmm.unit == "V", "dmm parsed 1.234 V: " .. tostring(U.R.dmm and U.R.dmm.val))
dump("04_dmm")
tapw("GEN"); run(40)
tapw("GEN OFF"); run(30)
check(S.gen.on and logfind("W 50 "), "gen on writes reg 0x50")
tapw("F+"); run(30); check(logfind("W 52 "), "gen freq writes")
dump("05_gen")
tapw("CH"); run(40)
-- drag channel offset on the left strip
local off0 = S.ch[1].off
press(20, 120); run(6); move(20, 90); run(6); move(20, 70); run(6); release(); run(20)
check(S.ch[1].off > off0 + 0.5, "drag moves ch1 offset up: " .. S.ch[1].off)
-- autoset
tapw("AUTO"); run(600)
check(U.R.as == nil, "autoset finished")
print("autoset ti=" .. S.ti .. " tdiv=" .. U.P.TD[S.ti] .. " ri1=" .. S.ch[1].ri .. " ri2=" .. S.ch[2].ri)
check(math.abs(U.P.TD[S.ti] - 0.0005) < 1e-9 or math.abs(U.P.TD[S.ti] - 0.0002) < 1e-9 or math.abs(U.P.TD[S.ti] - 0.001) < 1e-9, "autoset tdiv near 3 periods")
run(60)
dump("06_after_autoset")
-- stop / run
tapw("RUN"); check(not S.run, "RUN -> stop")
run(20); dump("07_stopped")
tapw("STOP"); check(S.run, "STOP -> run")
-- zoomed timebase (<3.2 us/div)
S.ti = 5; tapw("TRG"); tapw("T+"); run(80); dump("08_fast")
-- host activity suppresses the UI grab
st.tf = now(); run(10)
check(U.R.hostact, "host activity noticed")
st.tf = -100; run(10)
-- settings persistence
run(600)
local f = io.open(CFGp[1]); check(f ~= nil, "settings file written"); if f then f:close() end
print(string.format("step time: avg %.2f ms, max %.2f ms (host); x%d => ARM est avg %.1f ms, max %.1f ms",
  tsum / tn * 1000, tmax * 1000, SLOW, tsum / tn * 1000 * SLOW, tmax * 1000 * SLOW))
print(string.format("frames %d in virtual %.2f s => %.1f fps est (fps counter %.1f)", U.R.nf, now(), U.R.nf / now(), U.R.fps))
print(fails == 0 and "ALL OK" or (fails .. " FAILED"))
os.exit(fails == 0 and 0 or 1)
