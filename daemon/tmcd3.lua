-- tmcd3.lua : production on-scope daemon for Hantek TO1112 custom firmware.
-- Runtime: LuaJIT 2.0.4 (FFI + bit) on F1C100s. PURE ASCII ONLY (console upload).
-- Contract: proj/docs/API.md section 1 (USB-TMC, one reply per command).
--
-- Commands (hex numbers, case-insensitive):
--   F?                 -> 16-byte header + 2*npts samples (CH1 block, CH2 block)
--   W rr vvvv          -> FPGA reg write, "OK"
--   R rr               -> FPGA reg read, "vvvv" (4 hex digits)
--   S vvvvvvvv         -> 74HC595 word, "OK"
--   A rr vvvv          -> ADC reg write (via FPGA reg 0x7A), "OK"
--   B item;item;...    -> batch of W/S/A items (all parsed first, applied only if
--                         all are valid), then re-arm, "OK"
--   N n                -> npts (decimal), 1..NMAX, "OK"
--   T ms               -> wait timeout for F? (decimal ms), 0..60000, "OK"
--   V                  -> "TMCD3 1" (version/identity probe)
--   D path off len     -> "D" + raw bytes of file at hex offset, len hex <= DMAX
--                         (flash backup: path /dev/mtdN), "ERR <reason>" on failure
--   X shell command    -> "X" + first XMAX bytes of its stdout+stderr (quick
--                         commands only: the watchdog is not petted while it runs)
--   Z hz               -> SPI clock for FPGA transfers (decimal Hz), "OK"
--   G [R]              -> gapless stream chunk: samples since previous G (R = reset)
--   GS [minN [ms]]     -> PUSH stream: reply = first chunk (like "G R"), then the daemon
--                         keeps writing G chunks by itself (host only issues bulk-IN
--                         requests) until ANY command arrives; "GX" -> "GX" ends it.
--                         chunk is sent when >= minN samples (default 1000) are waiting
--                         or ms (default 20) passed since the last chunk.
--   P [0|1]            -> "P n" = prefetch state; "P n" sets it (next F? frame is read
--                         right after the previous reply, see "Prefetch" below), "OK"
--   K [0|1]            -> chip-select backend: "K" -> "K mmap"|"K sysfs"; 0 = force sysfs,
--                         1 = (re)try PIO mmap; reply "K <mode>"
--   I                  -> info line "TMCD3 2 cs=.. bufsiz=.. chunk=.. pre=.."
--   M n                -> on-device SPI benchmark, n = 1..2000 ring reads (no USB):
--                         "M iter_us small_us bytes xfers mode" (N as set by "N")
--   E n                -> echo test: reply of n bytes (4..10016, "TO1E" + junk), USB only
--   Q                  -> "BYE", exit
--   anything else      -> "ERR <reason>"
--
-- Header (little endian): "TO12" | u32 seq | u16 npts | u8 flags | u8 nch=2 | u32 reserved=0
--   flags bit0 = triggered (reg 0x0D bit0 at completion)
--   flags bit1 = timeout/auto (frame was not triggered: FPGA auto-completed, or
--                daemon timeout expired)
--   flags bit2 = incomplete (extension, inside API "flags"): daemon timeout expired,
--                acquisition still running; data is a snapshot of the ring buffer
--                (TIMEOUT_MODE "snapshot") or the previous frame again ("replay").
--
-- Pipelining: one acquisition is always armed. On F?: if it is done, read it, re-arm
-- immediately (0x7E=0x07F8) BEFORE the USB write, so the next acquisition runs while
-- the reply travels and the host processes it. If not done, wait up to T ms (from the
-- F? request), petting the watchdog. On timeout the acquisition is NOT re-armed
-- (re-arming would restart it and slow timebases would never complete).
--
-- Auto trigger: phoenix does not force a trigger from the acquisition code; auto mode
-- is a hardware feature: dso_acq_set_trig_mode(0) sets reg 0x2C bit0 (auto),
-- modes 1/2 (normal/single) clear it, and the software just polls reg 0x0D bit1.
-- The force-trigger key lives in triger_helper_* (not RE'd). So this daemon never
-- forces; the server selects auto/normal via reg 0x2C bit0 (W/B) and T sets how long
-- F? may block.

local ffi = require("ffi")
local bit = require("bit")
local band, bor, rshift, lshift = bit.band, bit.bor, bit.rshift, bit.lshift
local tonumber, tostring, pcall, assert = tonumber, tostring, pcall, assert
local sfmt, ssub, sbyte, sgsub, sfind, supper = string.format, string.sub, string.byte, string.gsub, string.find, string.upper
local floor = math.floor
local io_open, print, io_flush = io.open, print, io.flush

-- ---------------------------------------------------------------- config
local NMAX = 5000             -- max npts per channel: reply 16+2*N must fit one 10240-byte usb_tmc write (16000 hung the gadget -> watchdog reset, 27.10)
local CHUNK = 4080            -- max samples per SPI bulk (4080+16 = 4096 = spidev bufsiz); raised below
                          -- if /sys/module/spidev/parameters/bufsiz is larger (kernel cmdline spidev.bufsiz=)
local RING = 0x14000          -- FPGA ring buffer size (address units)
local PET_S = 0.2             -- watchdog pet period in seconds (requirement <= 0.5)
local TIMEOUT_MODE = "snapshot"  -- on F? timeout: "snapshot" (read ring now) or "replay"
local WCHUNK = 16384          -- max bytes per write() on /dev/usb_tmc (see README)
local REQMAX = 4096           -- read() size on /dev/usb_tmc (must be <= 10240)
local DMAX = 8192             -- max bytes per D reply (1+DMAX must fit one 10240-byte write)
local XMAX = 8000             -- max bytes of X output
local CS_PIN = 135            -- sysfs GPIO of the FPGA chip select = PE7 (sunxi: 32*4 + 7)
local PIO_PAGE = 0x01C20000   -- F1C100s PIO block is 0x01C20800; mmap needs the page base
local PE_CFG0 = 0x890         -- PIO + 0x24*4 (port E) + 0x00: CFG0 (pins 0-7), PE7 = bits 30:28 (001 = output)
local PE_DAT = 0x8A0          -- port E DAT register (+0x10), PE7 = bit 7
local CS_BIT = 0x80
local SPIN_S = 0.006          -- after a command / prefetch keep polling usb_tmc without sleeping this long
local PRE_AGE = 0.5           -- prefetch only while the host spoke within this many s; a prefetched frame older than this is dropped
local PUSH_MIN, PUSH_MS = 1000, 0.02   -- GS defaults

ffi.cdef[[
int open(const char*, int); int close(int); int ioctl(int, unsigned long, void*);
int read(int, void*, int); int write(int, const void*, int);
int usleep(unsigned);
void* mmap(void*, unsigned, int, int, int, long);
struct spi_xfer { uint64_t tx, rx; uint32_t len, speed; uint16_t delay; uint8_t bits, cs_change, txn, rxn; uint16_t pad; };
struct tmcd3_ts { long s; long ns; };
int clock_gettime(int, struct tmcd3_ts*);
int gettimeofday(struct tmcd3_ts*, void*);
]]
local C = ffi.C
local SPI = 0x40206b00

-- ---------------------------------------------------------------- time
local ts = ffi.new("struct tmcd3_ts[1]")
local now
if pcall(function() return C.clock_gettime end) and C.clock_gettime(1, ts) == 0 then
  now = function() C.clock_gettime(1, ts); return tonumber(ts[0].s) + tonumber(ts[0].ns) * 1e-9 end
else
  now = function() C.gettimeofday(ts, nil); return tonumber(ts[0].s) + tonumber(ts[0].ns) * 1e-6 end
end

-- ---------------------------------------------------------------- GPIO CS + SPI
-- Chip select = GPIO135 = PE7. Two backends, both give the same pin:
--  sysfs: write "0"/"1" to the value file through a pre-opened fd (1 write() syscall, no stdio)
--  mmap : /dev/mem map of the PIO block, direct read-modify-write of port E DAT bit 7
--         (~0.2 us instead of a sysfs/gpiolib syscall of ~15-40 us on ARM926). It is enabled
--         only if a self-test passes: CFG0 says PE7 is an output and the DAT bit follows
--         sysfs writes 1,0,1. Otherwise (or after "K 0") sysfs is used.
local function wf(p, s) local f = io_open(p, "w"); if f then f:write(s); f:close() end end
wf("/sys/class/gpio/export", tostring(CS_PIN)); wf("/sys/class/gpio/gpio" .. CS_PIN .. "/direction", "out")
local csfd = C.open("/sys/class/gpio/gpio" .. CS_PIN .. "/value", 1)
assert(csfd >= 0, "gpio cs")
local function cs_lo_sysfs() C.write(csfd, "0", 1) end
local function cs_hi_sysfs() C.write(csfd, "1", 1) end
local cs_lo, cs_hi, cs_mode = cs_lo_sysfs, cs_hi_sysfs, "sysfs"
local pio_dat = nil
local function cs_try_mmap()
  if pio_dat == nil then
    local mfd = C.open("/dev/mem", 0x101002)              -- O_RDWR | O_SYNC
    if mfd < 0 then return false end
    local p = C.mmap(nil, 4096, 3, 1, mfd, PIO_PAGE)       -- PROT_READ|WRITE, MAP_SHARED
    C.close(mfd)
    if tonumber(ffi.cast("intptr_t", p)) == -1 or p == nil then return false end
    local b = ffi.cast("uint8_t*", p)
    local cfg = ffi.cast("uint32_t*", b + PE_CFG0)
    if band(rshift(cfg[0], 28), 7) ~= 1 then return false end
    pio_dat = ffi.cast("uint32_t*", b + PE_DAT)
  end
  local d = pio_dat
  cs_hi_sysfs(); if band(d[0], CS_BIT) == 0 then return false end
  cs_lo_sysfs(); if band(d[0], CS_BIT) ~= 0 then cs_hi_sysfs(); return false end
  cs_hi_sysfs(); if band(d[0], CS_BIT) == 0 then return false end
  cs_lo = function() local v = d[0]; d[0] = v - band(v, CS_BIT) end
  cs_hi = function() local v = d[0]; d[0] = v - band(v, CS_BIT) + CS_BIT end
  return true
end
local function cs_select(want_mmap)       -- returns the mode name
  cs_hi_sysfs()
  if want_mmap then
    local ok, r = pcall(cs_try_mmap)
    if ok and r then cs_mode = "mmap"; cs_hi(); return cs_mode end
  end
  cs_lo, cs_hi, cs_mode = cs_lo_sysfs, cs_hi_sysfs, "sysfs"
  cs_hi_sysfs()
  return cs_mode
end
cs_select(not (io_open("/tmp/tmcd3_sysfs", "r")))      -- touch /tmp/tmcd3_sysfs to stay on sysfs

do                                         -- spidev bulk size (bufsiz is a read-only module parameter)
  local f = io_open("/sys/module/spidev/parameters/bufsiz", "r")
  if f then
    local v = tonumber(f:read("*l")); f:close()
    if v and v > 4096 then CHUNK = v - 16; if CHUNK > NMAX then CHUNK = NMAX end end
  end
end

local fd = C.open("/dev/spidev1.0", 2); assert(fd >= 0, "spidev")
local tx = ffi.new("uint8_t[?]", 8192)        -- only tx[0..7] are ever non-zero; >= CHUNK+16
local r4 = ffi.new("uint8_t[8]")
local xfer = ffi.new("struct spi_xfer[1]")
local function addr_of(p) return tonumber(ffi.cast("intptr_t", p)) end
local R4A = addr_of(r4)
xfer[0].tx = addr_of(tx); xfer[0].speed = 40000000; xfer[0].bits = 8   -- SPI 40 MHz verified 27.10 (clean; 50 = same divider; 60 fails)

local nspi = 0                                 -- SPI transfer counter (diagnostics)
local function xfr(rxaddr, n)                  -- rxaddr: plain number (no cdata alloc)
  xfer[0].rx = rxaddr; xfer[0].len = n
  cs_lo(); local r = C.ioctl(fd, SPI, xfer); cs_hi()
  nspi = nspi + 1
  if r < 0 then error("spi ioctl failed", 0) end
  return r
end

local function rreg(reg)            -- phoenix fpga_read_u16bit: [A0, reg<<2,0,0], val=rx[2..3]
  ffi.fill(tx, 8, 0); tx[0] = 0xA0; tx[1] = band(lshift(reg, 2), 0xff); xfr(R4A, 4)
  return r4[2] + r4[3] * 256
end
local function wreg(reg, val)       -- phoenix fpga_write_u16bit: [A8, reg, hi, lo]
  ffi.fill(tx, 8, 0); tx[0] = 0xA8; tx[1] = reg; tx[2] = band(rshift(val, 8), 0xff); tx[3] = band(val, 0xff); xfr(R4A, 4)
end
local function raw8(b0, b1, b2, b3, b4, b5, b6, b7)   -- 8-byte FPGA packet (fpga_write_spi_*_data)
  tx[0] = b0; tx[1] = b1; tx[2] = b2; tx[3] = b3; tx[4] = b4; tx[5] = b5; tx[6] = b6; tx[7] = b7; xfr(R4A, 8)
end
local function w595(v)              -- fpga_write_spi_595_data
  raw8(0xA8, 0x7A, band(rshift(v, 8), 0xff), band(v, 0xff), band(rshift(v, 24), 0xff), band(rshift(v, 16), 0xff), 0, 1)
end
local function wadc(reg, val)       -- fpga_write_spi_adc_data((reg<<16|val)<<8)
  raw8(0xA8, 0x7A, band(val, 0xff), 0, band(reg, 0xff), band(rshift(val, 8), 0xff), 0, 8)
end
-- bulk read of n samples at FPGA address addr; samples land at rxaddr+16 (rx[0..15] junk)
local function bulk(addr, rxaddr, n)
  ffi.fill(tx, 8, 0)
  tx[0] = 0xA1; tx[1] = band(rshift(addr, 16), 0xff); tx[2] = band(rshift(addr, 8), 0xff); tx[3] = band(addr, 0xff)
  return xfr(rxaddr, n + 16)
end

-- ---------------------------------------------------------------- devices
local tmc = C.open("/dev/usb_tmc", 2); assert(tmc >= 0, "usb_tmc")
local wd = C.open("/dev/watchdog", 1)
local last_pet = -1
local function pet(t) if wd >= 0 then C.write(wd, "k", 1) end; last_pet = t end
local function pet_maybe() local t = now(); if t - last_pet >= PET_S then pet(t) end; return t end

-- ---------------------------------------------------------------- frame buffer
-- out = [16 header][N CH1][N CH2]. Bulk reads go straight into out: the 16 junk
-- bytes of each read land just before its destination and are overwritten by a later
-- read (pieces are read last-to-first, CH2 before CH1, header written last).
local OUTSZ = 16 + 2 * NMAX
local out = ffi.new("uint8_t[?]", OUTSZ)
local OUTA = addr_of(out)
local hdr32 = ffi.cast("uint32_t*", out)
local req = ffi.new("uint8_t[?]", REQMAX + 1)

local N = 4000
local timeout_s = 0.100
local seq = 0
local P_off, P_len, P_addr = {}, {}, {}
for i = 1, 16 do P_off[i] = 0; P_len[i] = 0; P_addr[i] = 0 end

local function read_chan(addr0, chadd, dstoff, n)   -- dstoff: byte offset of samples in out
  n = n or N
  local np, off, a = 0, 0, addr0
  while off < n do
    local len = n - off; if len > CHUNK then len = CHUNK end
    local room = RING - a; if len > room then len = room end   -- split at ring wrap
    np = np + 1; P_off[np] = off; P_len[np] = len; P_addr[np] = a
    off = off + len; a = a + len; if a >= RING then a = a - RING end
  end
  for i = np, 1, -1 do
    bulk(P_addr[i] + chadd, OUTA + dstoff + P_off[i] - 16, P_len[i])
  end
end

local function read_ring()          -- trigpos-centred window, both channels
  local tp = lshift(rreg(0x0E), 3)
  local start = (tp - floor(N / 2)) % RING
  read_chan(start, 1, 16 + N)       -- CH2 = addr+1 (as tmcd2)
  read_chan(start, 0, 16)           -- CH1 last: overwrites CH2 junk + header area
end

local function arm() wreg(0x7E, 0x07F8) end

-- state shared with the optional on-device UI (ui.lua); tf = last host command time
local ST = {out = out, N = N, flags = 0, fn = 0, tf = -100}
local function ui_grab()            -- UI-side frame fetch (never while the host is active)
  local st = rreg(0x0D)
  if band(st, 2) == 0 then return false end
  ST.flags = (band(st, 1) ~= 0) and 1 or 2
  read_ring(); arm(); ST.fn = ST.fn + 1
  return true
end

local function send(p, len)         -- p: cdata buffer or Lua string (strings < WCHUNK)
  local sent, tries = 0, 0
  while sent < len do
    local n = len - sent; if n > WCHUNK then n = WCHUNK end
    local r
    if sent == 0 then r = C.write(tmc, p, n)          -- common case: no pointer cdata
    else r = C.write(tmc, ffi.cast("const uint8_t*", p) + sent, n) end
    if r > 0 then sent = sent + r; tries = 0
    else
      tries = tries + 1; if tries > 10000 then return false end
      pet_maybe(); C.usleep(500)
    end
  end
  return true
end

local replied = false
local function reply(s) replied = true; send(s, #s) end

-- wait for reg 0x0D bit1 until deadline; returns status, done
local function wait_done(st, deadline)
  local k = 0
  while band(st, 2) == 0 do
    local t = pet_maybe()
    if t >= deadline then return st, false end
    k = k + 1; if k > 50 then C.usleep(100) end   -- spin first, then relax CPU
    st = rreg(0x0D)
  end
  return st, true
end

-- Prefetch: right after a reply to F? the daemon reads the NEXT finished acquisition into
-- `out` (pre_ok) while the host is still processing the previous frame, so the next F?
-- is answered with just the USB write. Cycle time becomes max(host, SPI) instead of the sum.
-- Dropped (pre_ok=false) on any command that can change what the frame means (W S A B N G
-- GS X ...), and when the host has been silent for PRE_AGE seconds.
local pre_en, pre_ok, pre_flags, want_pre = true, false, 0, false

local function send_frame(flags)
  seq = seq + 1; if seq > 0xFFFFFFFF then seq = 0 end
  out[0] = 0x54; out[1] = 0x4F; out[2] = 0x31; out[3] = 0x32       -- "TO12"
  hdr32[1] = seq
  out[8] = band(N, 0xff); out[9] = rshift(N, 8); out[10] = flags; out[11] = 2
  hdr32[3] = 0
  replied = true
  send(out, 16 + 2 * N)
end

local function try_prefetch()           -- one status poll; read the frame if the acquisition is done
  local st = rreg(0x0D)
  if band(st, 2) == 0 then return false end
  pre_flags = (band(st, 1) ~= 0) and 1 or 2
  read_ring()
  arm()
  pre_ok = true
  return true
end

local function do_frame()
  want_pre = pre_en
  if pre_ok then                    -- frame already in `out`
    pre_ok = false
    send_frame(pre_flags)
    return
  end
  local st = rreg(0x0D)
  local done = band(st, 2) ~= 0
  if not done and timeout_s > 0 then st, done = wait_done(st, now() + timeout_s) end
  local flags
  if done then
    flags = (band(st, 1) ~= 0) and 1 or 2
    read_ring()
    arm()                           -- next acquisition overlaps the USB transfer
  else
    flags = 6                       -- timeout/auto + incomplete; acquisition stays armed
    if TIMEOUT_MODE == "snapshot" then read_ring() end
  end
  send_frame(flags)
end

-- ---------------------------------------------------------------- command parsing
local function hexarg(s, maxv, what)
  if s == nil or s == "" then return nil, "missing " .. what end
  if #s > 8 or not sfind(s, "^%x+$") then return nil, "bad hex " .. what end
  local v = tonumber(s, 16)
  if v == nil or v > maxv then return nil, "range " .. what end
  return v
end
local function decarg(s, minv, maxv, what)
  if s == nil or s == "" or #s > 9 or not sfind(s, "^%d+$") then return nil, "bad " .. what end
  local v = tonumber(s)
  if v < minv or v > maxv then return nil, "range " .. what end
  return v
end
local function words(s)             -- up to 3 whitespace-separated words, no table
  local a, b, c = s:match("^%s*(%S+)%s*(%S*)%s*(%S*)")
  return a, b, c
end

-- parse one W/S/A item -> kind, a, b  or nil, err
local function parse_item(s)
  local op, x, y = words(s)
  if op == nil then return nil, "empty item" end
  op = supper(op)
  if op == "W" or op == "A" then
    local r, e = hexarg(x, 0xFF, "reg"); if not r then return nil, e end
    local v, e2 = hexarg(y, 0xFFFF, "val"); if not v then return nil, e2 end
    return op, r, v
  elseif op == "S" then
    local v, e = hexarg(x, 0xFFFFFFFF, "word"); if not v then return nil, e end
    return op, v, 0
  end
  return nil, "bad item op"
end
local function apply_item(k, a, b)
  if k == "W" then wreg(a, b) elseif k == "A" then wadc(a, b) else w595(a) end
end

local B_k, B_a, B_b = {}, {}, {}
local function do_batch(body)
  local n = 0
  if not sfind(body, "^%s") then return "ERR batch syntax" end
  for item in body:gmatch("[^;]+") do
    if sfind(item, "%S") then
      local k, a, b = parse_item(item)
      if not k then return "ERR batch item " .. (n + 1) .. ": " .. a end
      n = n + 1
      if n > 256 then return "ERR batch too long" end
      B_k[n] = k; B_a[n] = a; B_b[n] = b
    end
  end
  if n == 0 then return "ERR empty batch" end
  for i = 1, n do apply_item(B_k[i], B_a[i], B_b[i]); pet_maybe() end
  arm()                             -- discard the mixed-settings acquisition
  return "OK"
end

local dfile, dpath = nil, nil
local function do_dump(s)
  local path, xo, xl = s:match("^%S+%s+(%S+)%s+(%x+)%s+(%x+)%s*$")
  if not path then return "ERR dump syntax" end
  local off, len = tonumber(xo, 16), tonumber(xl, 16)
  if len < 1 or len > DMAX then return "ERR range len" end
  if dpath ~= path then
    if dfile then dfile:close() end
    dfile, dpath = io_open(path, "rb"), path
    if not dfile then dpath = nil; return "ERR open " .. path end
  end
  if not dfile:seek("set", off) then return "ERR seek" end
  local ok, d = pcall(dfile.read, dfile, len)
  if not ok or d == nil then dfile:close(); dfile, dpath = nil, nil; return "ERR read" end
  return "D" .. d
end
-- G: gapless stream. Returns only the samples written since the previous G
-- (live write pointer = reg 0x0F<<3). "G R" resets. Header: "TO1G" | u32 ptr |
-- u16 n | u8 flags (bit0 = overrun, data lost; bit1 = re-armed after this chunk,
-- possible gap) | u8 2 | u16 reg0D | u16 reg0E
local g_last = nil
local function stream_fill(reset, minn)   -- fills `out` with one chunk; returns n, or -1 if fewer than minn samples wait
  local p = lshift(rreg(0x0F), 3) % RING
  local fl = 0
  if g_last == nil or reset then g_last = p end
  local n = (p - g_last) % RING
  if minn and n < minn then return -1 end
  if n > NMAX then g_last = (p - NMAX) % RING; n = NMAX; fl = 1 end
  if n > 0 then
    read_chan(g_last, 1, 16 + n, n)
    read_chan(g_last, 0, 16, n)
  end
  g_last = p
  out[0] = 0x54; out[1] = 0x4F; out[2] = 0x31; out[3] = 0x47       -- "TO1G"
  hdr32[1] = p
  out[8] = band(n, 0xff); out[9] = rshift(n, 8); out[10] = fl; out[11] = 2
  local d, e = rreg(0x0D), rreg(0x0E)
  if band(d, 2) ~= 0 then arm(); fl = bor(fl, 2) end  -- acquisition completed: restart writing
  out[10] = fl
  out[12] = band(d, 0xff); out[13] = rshift(d, 8); out[14] = band(e, 0xff); out[15] = rshift(e, 8)
  return n
end
local function do_stream(s)
  local n = stream_fill(sfind(s, "R") ~= nil, nil)
  replied = true
  send(out, 16 + 2 * n)
end

-- push mode (GS): the main loop calls push_step() instead of sleeping while push is true.
local push, push_min, push_s, push_last = false, PUSH_MIN, PUSH_MS, 0
local pend_n = 0                      -- request length read while waiting inside a push write
local function send_push(len)         -- like send(), but a host command aborts the wait (returns false)
  local sent = 0
  while sent < len do
    local n = len - sent; if n > WCHUNK then n = WCHUNK end
    local r = C.write(tmc, ffi.cast("const uint8_t*", out) + sent, n)
    if r > 0 then sent = sent + r
    else
      local m = C.read(tmc, req, REQMAX)
      if m > 0 then pend_n = m; return false end
      pet_maybe(); C.usleep(100)
    end
  end
  return true
end
local function push_step(t)
  local minn = push_min
  if t - push_last >= push_s then minn = 1 end
  local n = stream_fill(false, minn)
  if n < 0 then C.usleep(50); return end
  if send_push(16 + 2 * n) then push_last = now() end
end

local function do_exec(s)
  local cmd = s:match("^%S+%s+(.+)$")
  if not cmd then return "ERR exec syntax" end
  local f = io.popen(cmd .. " 2>&1", "r")
  if not f then return "ERR popen" end
  local d = f:read(XMAX) or ""
  f:close()
  return "X" .. d
end

local function do_bench(x)         -- "M n": on-device SPI timing, no USB involved; leaves a fresh acquisition armed
  local v, e = decarg(x, 1, 2000, "n"); if not v then return "ERR " .. e end
  local x0 = nspi
  local t0 = now()
  for _ = 1, v do rreg(0x0D); read_ring(); arm(); pet_maybe() end   -- = the SPI work of one ready F?
  local t1 = now()
  local x1 = nspi
  local m = 200
  for _ = 1, m do rreg(0x0D) end
  local t2 = now()
  return sfmt("M %d %d %d %d %s", floor((t1 - t0) / v * 1e6), floor((t2 - t1) / m * 1e6),
    2 * (N + 16) + 12, floor((x1 - x0) / v), cs_mode)
end

local running = true
local function handle(n)
  push = false                      -- any command ends push mode (GS sets it again)
  if n >= REQMAX then reply("ERR too long"); return end
  if n == 2 and req[0] == 0x46 and req[1] == 0x3F then do_frame(); return end   -- "F?" hot path
  local s = ffi.string(req, n)
  local z = sfind(s, "\0", 1, true); if z then s = ssub(s, 1, z - 1) end   -- cut at NUL
  s = sgsub(s, "^%s+", ""); s = sgsub(s, "%s+$", "")
  local op, x = words(s)
  if op == nil then reply("ERR empty"); return end
  op = supper(op)
  if op ~= "F?" and op ~= "R" and op ~= "V" and op ~= "T" and op ~= "Z" and op ~= "D" and op ~= "K" and op ~= "I" and op ~= "P" then
    pre_ok = false; want_pre = false       -- anything else may change the meaning of a prefetched frame
  end
  if op == "F?" then
    do_frame()
  elseif op == "W" or op == "S" or op == "A" then
    local k, a, b = parse_item(s)
    if not k then reply("ERR " .. a) return end
    apply_item(k, a, b); reply("OK")
  elseif op == "R" then
    local r, e = hexarg(x, 0x3F, "reg"); if not r then reply("ERR " .. e) return end
    reply(sfmt("%04X", rreg(r)))
  elseif op == "B" then
    reply(do_batch(ssub(s, 2)))
  elseif op == "N" then
    local v, e = decarg(x, 1, NMAX, "npts"); if not v then reply("ERR " .. e) return end
    N = v; ST.N = v; reply("OK")
  elseif op == "T" then
    local v, e = decarg(x, 0, 60000, "ms"); if not v then reply("ERR " .. e) return end
    timeout_s = v / 1000; reply("OK")
  elseif op == "V" then
    reply("TMCD3 1")
  elseif op == "D" then
    reply(do_dump(s))
  elseif op == "X" then
    reply(do_exec(s))
  elseif op == "Z" then              -- SPI clock in Hz (experiment: link speed to the FPGA)
    local v, e = decarg(x, 1000000, 100000000, "hz"); if not v then reply("ERR " .. e) return end
    xfer[0].speed = v; reply("OK")
  elseif op == "G" then
    do_stream(ssub(s, 2))
  elseif op == "GS" then
    local a1, a2 = s:match("^%S+%s+(%d+)%s*(%d*)")
    push_min = (a1 and tonumber(a1) >= 1 and tonumber(a1) <= NMAX) and tonumber(a1) or PUSH_MIN
    push_s = (a2 and a2 ~= "" and tonumber(a2) <= 60000) and tonumber(a2) / 1000 or PUSH_MS
    do_stream("R"); push = true; push_last = now()
  elseif op == "GX" then
    reply("GX")
  elseif op == "P" then
    if x == nil or x == "" then reply("P " .. (pre_en and "1" or "0"))
    else pre_en = (x ~= "0"); if not pre_en then pre_ok = false; want_pre = false end; reply("OK") end
  elseif op == "K" then
    if x == "0" then cs_select(false) elseif x == "1" then cs_select(true) end
    reply("K " .. cs_mode)
  elseif op == "I" then
    reply(sfmt("TMCD3 2 cs=%s bufsiz=%d chunk=%d pre=%d spin=%g nmax=%d", cs_mode, CHUNK + 16, CHUNK, pre_en and 1 or 0, SPIN_S, NMAX))
  elseif op == "M" then
    reply(do_bench(x))
  elseif op == "E" then
    local v, e = decarg(x, 4, 16 + 2 * NMAX, "n"); if not v then reply("ERR " .. e) return end
    out[0] = 0x54; out[1] = 0x4F; out[2] = 0x31; out[3] = 0x45
    replied = true; send(out, v)
  elseif op == "Q" then
    reply("BYE"); running = false
  else
    reply("ERR unknown command")
  end
end

local function errmsg(e)
  local m = sgsub(tostring(e), "[^\32-\126]", "?")
  if #m > 200 then m = ssub(m, 1, 200) end
  return "ERR lua: " .. m
end

-- ---------------------------------------------------------------- main loop
pet(now())
-- Hook for FPGA self-init: /tmp/fpga_init.lua may return a function(api)
-- or a table with .init(api). It runs once before the first arm. Errors never kill us.
package.path = "/tmp/?.lua;./?.lua;" .. package.path
local api = {rreg = rreg, wreg = wreg, w595 = w595, wadc = wadc, raw8 = raw8, xfr = xfr,
               pet = pet_maybe, now = now, usleep = C.usleep, ffi = ffi, bit = bit,
             arm = arm, st = ST, grab = ui_grab}
do
  local okr, m = pcall(require, "fpga_init")
  if okr then
    local f = (type(m) == "function" and m) or (type(m) == "table" and m.init) or nil
    if f then
      local oki, e = pcall(f, api)
      print(oki and "TMCD3_INIT_OK" or ("TMCD3_INIT_ERR " .. errmsg(e)))
    end
  elseif not sfind(tostring(m), "not found", 1, true) then
    print("TMCD3_INIT_ERR " .. errmsg(m))
  end
  pet(now())
end
local ui, ui_on, ui_err = nil, false, 0
do
  local okr, m = pcall(require, "ui")
  if okr and type(m) == "table" and m.init then
    local oki, e = pcall(m.init, api)
    if oki and e then ui = m; ui_on = true; print("TMCD3_UI_OK")
    else print("TMCD3_UI_ERR " .. errmsg(e)) end
  elseif not sfind(tostring(m), "not found", 1, true) then
    print("TMCD3_UI_ERR " .. errmsg(m))
  end
  pet(now())
end
arm()
print("TMCD3_READY"); io_flush()
local t_act = 0                     -- time of the last command end / prefetch (spin window)
local t_pre = 0                     -- last prefetch status poll
while running do
  local t = pet_maybe()
  local n = pend_n
  if n > 0 then pend_n = 0 else n = C.read(tmc, req, REQMAX) end
  if n > 0 then
    ST.tf = t
    req[n] = 0
    replied = false
    local ok, e = pcall(handle, n)
    if not ok then
      push = false
      if not replied then pcall(reply, errmsg(e)) end
      pcall(print, errmsg(e))
    end
    t_act = now()
  elseif push then
    ST.tf = t
    local ok, e = pcall(push_step, t)
    if not ok then push = false; pcall(print, errmsg(e)) end
  else
    local busy = false
    if pre_ok and t - ST.tf > PRE_AGE then pre_ok = false; want_pre = false end
    if want_pre and not pre_ok and pre_en and t - ST.tf < PRE_AGE and t - t_pre >= 0.0005 then
      t_pre = t
      local ok, e = pcall(try_prefetch)
      if not ok then want_pre = false; pcall(print, errmsg(e)) end
      t_act = now(); busy = true
    end
    if not busy and t - t_act >= SPIN_S then
      if ui_on and not pre_ok then
        local oku, r = pcall(ui.step, api, t)
        if oku then busy = (r == true)
        else
          ui_err = ui_err + 1
          pcall(print, "TMCD3_UI_ERR " .. errmsg(r))
          if ui_err >= 5 then ui_on = false; print("TMCD3_UI_OFF") end
        end
      end
      if not busy then C.usleep(200) end
    end
  end
end
C.close(tmc); C.close(fd)
print("TMCD3_EXIT")
