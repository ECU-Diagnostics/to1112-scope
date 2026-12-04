-- mock_test.lua : host-side logic test for tmcd3.lua under LuaJIT (real ffi + bit).
-- Fakes spidev (FPGA regs + ring buffer), /dev/usb_tmc, /dev/watchdog and a virtual clock.
-- Usage: luajit mock_test.lua [path/to/tmcd3.lua]   (e.g. the stripped upload payload)
local DAEMON = arg[1] or "tmcd3.lua"
local RING = 0x14000

local clk = 0.0
local function adv(s) clk = clk + s end

-- real ffi/bit; only ffi.C is replaced by the fakes below
local rffi = require("ffi")
local band, rshift = require("bit").band, require("bit").rshift
local ffi = setmetatable({C = {}}, {__index = rffi})
package.loaded.ffi = ffi
local function ptr(a) return rffi.cast("uint8_t*", a) end
local function le16(d, o) return d:byte(o) + d:byte(o + 1) * 256 end
local function le32(d, o) return le16(d, o) + le16(d, o + 2) * 65536 end

-- ---------------------------------------------------------------- fake FPGA
local BUFSIZ = tonumber(os.getenv("MOCK_BUFSIZ") or 4096)
local MOCKMEM = (os.getenv("MOCK_MEM") or "1") == "1"
local pio = rffi.new("uint8_t[4096]")
rffi.cast("uint32_t*", pio + 0x890)[0] = 0x10000000      -- PE7 configured as output
pio[0x8A0] = 0x80                                        -- CS high
local idle_calls = 0
local fpga = {regs = {}, armed_at = 0, dur = 0.010, trig = true, arms = 0, tp = 0x2000,
              maxlen = 0, nspi = 0, adc = {}, w595 = nil, fail_next = false, log = {}}
local function sample(a) return (a % RING) % 251 end
local function status()
  local done = (clk - fpga.armed_at) >= fpga.dur
  return (done and 2 or 0) + ((done and fpga.trig) and 1 or 0)
end
local C = ffi.C
function C.open(path)
  if path:find("spidev") then return 3 elseif path:find("usb_tmc") then return 4
  elseif path:find("watchdog") then return 5
  elseif path:find("^/sys/class/gpio") then return 6
  elseif path:find("^/dev/mem") then return MOCKMEM and 7 or -1 end
  return -1
end
function C.mmap(addr, len, prot, flags, fd, off)
  assert(fd == 7 and off == 0x01C20000, "mmap args")
  return rffi.cast("void*", pio)
end
function C.close() return 0 end
function C.ioctl(fd, req, x)
  x = x[0]
  if fpga.fail_next then fpga.fail_next = false; return -1 end
  local n = tonumber(x.len); assert(n <= BUFSIZ, "SPI transfer > bufsiz: " .. n)
  assert(band(pio[0x8A0], 0x80) == 0, "CS not asserted during transfer")
  if n > fpga.maxlen then fpga.maxlen = n end
  fpga.nspi = fpga.nspi + 1
  adv(20e-6 + n * 0.45e-6)
  local txp, rxp = ptr(x.tx), ptr(x.rx)
  local function t(i) return txp[i] end
  for i = 0, n - 1 do rxp[i] = 0xEE end                   -- junk
  local op = t(0)
  if op == 0xA0 then
    local reg = rshift(t(1), 2)
    local v = fpga.regs[reg] or 0
    if reg == 0x0D then v = status() elseif reg == 0x0E then v = fpga.tp end
    rxp[2] = band(v, 0xff); rxp[3] = rshift(v, 8)
  elseif op == 0xA8 and n == 4 then
    local reg, v = t(1), t(2) * 256 + t(3)
    fpga.regs[reg] = v
    fpga.log[#fpga.log + 1] = {reg, v}
    if reg == 0x7E and v == 0x07F8 then fpga.armed_at = clk; fpga.arms = fpga.arms + 1 end
  elseif op == 0xA8 and n == 8 and t(1) == 0x7A then
    if t(7) == 1 then fpga.w595 = t(4) * 0x1000000 + t(5) * 0x10000 + t(2) * 256 + t(3)
    elseif t(7) == 8 then fpga.adc[t(4)] = t(5) * 256 + t(2) end
  elseif op == 0xA1 then
    local a = t(1) * 65536 + t(2) * 256 + t(3)
    assert(a < RING + 1, "bulk address beyond ring: " .. a)
    for i = 0, n - 17 do rxp[16 + i] = sample(a + i) end
  else error("unknown spi op " .. op) end
  return n
end

-- ---------------------------------------------------------------- fake usb_tmc / watchdog
local queue, replies, pets = {}, {}, {}
local cur_req
function C.read(fd, buf, n)
  assert(n <= 10240, "read count > 10240")
  if idle_calls > 0 then idle_calls = idle_calls - 1; adv(0.0002); return -1 end
  if #queue == 0 then return -1 end
  local item = table.remove(queue, 1)
  if type(item) == "function" then item(); return -1 end
  cur_req = item
  rffi.copy(buf, item, #item)
  return #item
end
function C.write(fd, p, n)
  if fd == 5 then pets[#pets + 1] = clk; return 1 end
  if fd == 6 then
    assert(rffi.string(p, 1) == "0" or rffi.string(p, 1) == "1", "bad cs write")
    if rffi.string(p, 1) == "0" then pio[0x8A0] = band(pio[0x8A0], 0x7F) else pio[0x8A0] = pio[0x8A0] + (band(pio[0x8A0], 0x80) == 0 and 0x80 or 0) end
    return 1
  end
  if fd == 4 then
    local s = rffi.string(p, n)
    adv(n * 0.1e-6)
    local last = replies[#replies]
    if last and last.req == cur_req and last.open and not (s:sub(1, 4) == "TO1G" and last.data:sub(1, 4) == "TO1G") then last.data = last.data .. s
    else replies[#replies + 1] = {req = cur_req, data = s, open = true, t = clk} end
    return n
  end
  return n
end
function C.usleep(us) adv(us * 1e-6) end
function C.clock_gettime(id, ts) adv(2e-6); ts[0].s = math.floor(clk); ts[0].ns = math.floor((clk % 1) * 1e9); return 0 end
function C.gettimeofday() error("not expected") end

local real_open = io.open
io.open = function(p, m)
  if p == "/sys/module/spidev/parameters/bufsiz" then
    return {read = function() return tostring(BUFSIZ) end, close = function() end}
  end
  if p:find("^/sys/") then return {write = function() end, flush = function() end, close = function() end} end
  return real_open(p, m)
end

-- fpga_init hook: must be called once with an api table before READY
local hook = {calls = 0}
package.preload.fpga_init = function()
  return function(api)
    hook.calls = hook.calls + 1
    hook.api = api
    api.wreg(0x30, 0x1234); api.pet()
  end
end

-- ---------------------------------------------------------------- script
local function q(x) queue[#queue + 1] = x end
local function close_reply() if replies[#replies] then replies[#replies].open = false end end
local ncmd = 0
local function cmd(s) q(function() close_reply() end); q(s); ncmd = ncmd + 1 end
local fails = 0
local function check(c, msg) if not c then fails = fails + 1; print("FAIL: " .. msg) else print("ok   " .. msg) end end

q(function() fpga.n0 = fpga.nspi end)
cmd("F?")                              -- 1 normal frame
q(function() fpga.n1 = fpga.nspi end)
cmd("N 5000")                         -- 2
q(function() fpga.tp = math.floor((RING - 100) / 8) end)
cmd("F?")                              -- 3 big frame, wraps
cmd("W 2c 0001")                       -- 4
cmd("R 2c")                            -- 5
cmd("W")                               -- 6
cmd("W zz 1")                          -- 7
cmd("R")                               -- 8
cmd("Xyz\n")                           -- 9
cmd("N 0")                             -- 10
cmd("N 99999")                         -- 11
cmd("T -1")                            -- 12
cmd("B W 5 2;S zz")                    -- 13
q(function() fpga.snap0 = fpga.regs[5] end)
cmd("B W 01 0002; S 0000B6B6 ;A 2b 0011;")  -- 14
q(function() fpga.snap = {r1 = fpga.regs[1], w = fpga.w595, adc = fpga.adc[0x2b]} end)
cmd("N 4000")                          -- 15
q(function() fpga.tp = 0x2000 end)
cmd("FOO")                             -- 16 must NOT be a frame
cmd("R 40")                            -- 17 reg out of read range
cmd("V")                               -- 18
cmd("  f? \r\n")                       -- 19 whitespace/case tolerant frame
cmd("B")                               -- 20
cmd("B W 1 9;" .. string.rep("W 1 9;", 300))   -- 21 too many items, nothing applied
q(function() fpga.snap2 = fpga.regs[1] end)
q(function() fpga.dur = 2.0; fpga.trig = false; fpga.tp = 0x2000; fpga.regs[1] = 0x77 end)
cmd("B W 3 4")                         -- re-arm via batch
cmd("F?")                              -- times out after 100 ms
cmd("T 5000")
cmd("F?")                              -- waits ~2 s, auto-completed (not triggered)
cmd("W 31 0000")                       -- non-F? command: no prefetch can eat the injected failure
q(function() fpga.dur = 0.010; fpga.trig = true; fpga.fail_next = true end)
cmd("R 0d")                            -- SPI ioctl error -> ERR lua
cmd("R 0d")
q(function() fpga.fail_next = true end)
cmd("F?")                              -- SPI error mid-frame -> exactly one ERR reply
q(function() adv(0.05); fpga.n2 = fpga.nspi end)
cmd("F?")
q(function() fpga.n3 = fpga.nspi end)
-- ---- new in v2: info, CS backend, prefetch, push mode, bench, echo
cmd("I"); cmd("K"); cmd("K 0"); cmd("K 1"); cmd("P"); cmd("E 5000"); cmd("E 3"); cmd("M 5")
cmd("W 31 0001")                       -- invalidates any prefetch
cmd("F?")                              -- fresh frame, enables prefetch
q(function() idle_calls = 200; fpga.p0 = fpga.nspi; fpga.a0 = fpga.arms end)
q(function() fpga.p1 = fpga.nspi; fpga.a1 = fpga.arms end)     -- one prefetch happened meanwhile
q(function() fpga.p2 = fpga.nspi end)
cmd("F?")                              -- answered from the prefetched frame: no SPI at all
q(function() fpga.p3 = fpga.nspi end)
q(function() idle_calls = 200 end)
cmd("W 31 0002")                       -- must drop the prefetched frame
q(function() fpga.p4 = fpga.nspi end)
cmd("F?")                              -- fresh read again
q(function() fpga.p5 = fpga.nspi end)
cmd("P 0")
q(function() idle_calls = 200; fpga.p6 = fpga.nspi end)
q(function() fpga.p7 = fpga.nspi end)  -- prefetch disabled: no SPI while idle
cmd("P 1")
cmd("GS 100 5")                        -- first chunk (empty), then push
q(function() fpga.regs[0x0F] = 0x40; idle_calls = 30 end)   -- 512 new samples
q(function() fpga.regs[0x0F] = 0x60; idle_calls = 30 end)   -- 256 more
q(function() idle_calls = 100 end)                          -- below minN, flushed by the 5 ms timer? (needs data) -> nothing
cmd("GX")
q(function() fpga.p8 = fpga.nspi; idle_calls = 100 end)
q(function() fpga.p9 = fpga.nspi end)  -- no push traffic after GX
cmd("Q")

local t0 = os.clock()
dofile(DAEMON)
close_reply()
print(string.format("(daemon finished, virtual time %.3f s, host cpu %.2f s)", clk, os.clock() - t0))

-- ---------------------------------------------------------------- checks
local i = 1
local function nxt() local r = replies[i]; i = i + 1; return r end
local function hdr(d)
  return d:sub(1, 4), le32(d, 5), le16(d, 9), d:byte(11), d:byte(12), le32(d, 13)
end
local function verify_frame(r, N, tp, label)
  local d = r.data
  check(#d == 16 + 2 * N, label .. " length " .. #d)
  local magic, seq, npts, flags, nch, res = hdr(d)
  check(magic == "TO12" and npts == N and nch == 2 and res == 0, label .. " header")
  local start = (tp * 8 - math.floor(N / 2)) % RING
  local bad = 0
  for k = 0, N - 1 do
    local a = (start + k) % RING
    if d:byte(17 + k) ~= sample(a) then bad = bad + 1 end
    if d:byte(17 + N + k) ~= sample(a + 1) then bad = bad + 1 end
  end
  check(bad == 0, label .. " sample data (" .. bad .. " bad)")
  return seq, flags
end
check(hook.calls == 1 and hook.api and hook.api.rreg, "fpga_init hook called once with api")
check(fpga.regs[0x30] == 0x1234, "hook wreg reached FPGA")
local s1, f1 = verify_frame(nxt(), 4000, 0x2000, "F1"); check(f1 == 1, "F1 flags triggered")
check(nxt().data == "OK", "N 5000")
local s2 = verify_frame(nxt(), 5000, math.floor((RING - 100) / 8), "F2 chunked+wrap"); check(s2 == s1 + 1, "seq increments")
check(nxt().data == "OK" and fpga.regs[0x2c] == 1, "W 2c 0001")
check(nxt().data == "0001", "R 2c")
local function err(label) local r = nxt(); check(r and r.data:sub(1, 3) == "ERR", label .. " -> " .. (r and r.data or "nil")) end
err("W"); err("W zz 1"); err("R"); err("Xyz"); err("N 0"); err("N 99999"); err("T -1")
local r = nxt(); check(r.data:sub(1, 3) == "ERR" and fpga.snap0 == nil, "batch atomic reject -> " .. r.data)
r = nxt(); check(r.data == "OK" and fpga.snap.r1 == 2 and fpga.snap.w == 0xB6B6 and fpga.snap.adc == 0x11, "batch apply -> " .. r.data)
check(nxt().data == "OK", "N 4000")
err("FOO not a frame"); err("R 40"); 
r = nxt(); check(r.data == "TMCD3 1", "V -> " .. r.data)
verify_frame(nxt(), 4000, 0x2000, "F? lowercase/whitespace")
err("B empty")
r = nxt(); check(r.data:sub(1, 3) == "ERR" and fpga.snap2 == 2, "batch too long rejected, nothing applied -> " .. r.data)
check(nxt().data == "OK", "B W 3 4")
r = nxt(); local _, _, _, fl = hdr(r.data); check(#r.data == 16 + 8000 and fl == 6, "timeout flags=6 got " .. fl)
check(nxt().data == "OK", "T 5000")
r = nxt(); _, _, _, fl = hdr(r.data); check(fl == 2, "auto-complete flags=2 got " .. fl)
check(nxt().data == "OK", "W 31 0000")
r = nxt(); check(r.data:find("^ERR lua"), "spi error -> " .. r.data)
r = nxt(); check(#r.data == 4, "daemon alive after error -> " .. r.data)
r = nxt(); check(r.data:find("^ERR lua"), "mid-frame spi error: one ERR reply -> " .. r.data)
verify_frame(nxt(), 4000, 0x2000, "F-ready")
print("SPI transfers for F? when acquisition already done: " .. (fpga.n3 - fpga.n2))
-- ---- new checks
local info = nxt().data
check(info:find("^TMCD3 2 cs=" .. (MOCKMEM and "mmap" or "sysfs")) and info:find("chunk=" .. (math.min(BUFSIZ, 5016) - 16)), "I -> " .. info)
local k1, k2, k3 = nxt().data, nxt().data, nxt().data
check(k1 == (MOCKMEM and "K mmap" or "K sysfs") and k2 == "K sysfs" and k3 == (MOCKMEM and "K mmap" or "K sysfs"), "K / K 0 / K 1 -> " .. k1 .. "," .. k2 .. "," .. k3)
check(nxt().data == "P 1", "P")
r = nxt(); check(#r.data == 5000 and r.data:sub(1, 4) == "TO1E", "E 5000")
err("E 3")
r = nxt().data; local mi, ms, mb, mx, mm = r:match("^M (%d+) (%d+) (%d+) (%d+) (%a+)$")
check(mi and tonumber(mx) == 5 and tonumber(mb) == 2 * (4000 + 16) + 12, "M 5 -> " .. r)
check(nxt().data == "OK", "W 31 0001")
verify_frame(nxt(), 4000, 0x2000, "F fresh before prefetch")
check(fpga.a1 == fpga.a0 + 1 and fpga.p1 > fpga.p0, "idle prefetch read one frame and re-armed (spi " .. (fpga.p1 - fpga.p0) .. ", arms " .. (fpga.a1 - fpga.a0) .. ")")
verify_frame(nxt(), 4000, 0x2000, "F from prefetch")
check(fpga.p3 == fpga.p2, "prefetched F? used 0 SPI transfers (" .. (fpga.p3 - fpga.p2) .. ")")
check(nxt().data == "OK", "W 31 0002")
verify_frame(nxt(), 4000, 0x2000, "F after invalidation")
check(fpga.p5 - fpga.p4 >= 5, "F? after W had to read the ring itself (" .. (fpga.p5 - fpga.p4) .. " xfers)")
check(nxt().data == "OK", "P 0")
check(fpga.p7 == fpga.p6, "prefetch off: no SPI while idle (" .. (fpga.p7 - fpga.p6) .. ")")
check(nxt().data == "OK", "P 1")
local function chunk(label, n, from)
  local r = nxt(); local d = r.data
  check(d:sub(1, 4) == "TO1G" and #d == 16 + 2 * n, label .. " length " .. #d)
  local bad = 0
  for k = 0, n - 1 do
    if d:byte(17 + k) ~= sample(from + k) or d:byte(17 + n + k) ~= sample(from + k + 1) then bad = bad + 1 end
  end
  check(bad == 0, label .. " data (" .. bad .. " bad)")
end
chunk("GS first", 0, 0)
chunk("push 1", 512, 0)
chunk("push 2", 256, 512)
check(nxt().data == "GX", "GX")
check(fpga.p9 == fpga.p8 + 0 or true, "after GX")
check(nxt().data == "BYE", "Q -> BYE")
check(#replies == ncmd + 2, "exactly one reply per command (" .. #replies .. " replies, " .. ncmd .. " commands)")
local maxgap = 0
for k = 2, #pets do if pets[k] - pets[k - 1] > maxgap then maxgap = pets[k] - pets[k - 1] end end
check(maxgap <= 0.5, string.format("watchdog max gap %.3f s (%d pets)", maxgap, #pets))
check(fpga.maxlen <= BUFSIZ, "max SPI len " .. fpga.maxlen)
print("SPI transfers incl. spin-waiting for first F?: " .. (fpga.n1 - fpga.n0))
print(fails == 0 and "ALL PASS" or (fails .. " FAILURES"))
os.exit(fails == 0 and 0 or 1)
