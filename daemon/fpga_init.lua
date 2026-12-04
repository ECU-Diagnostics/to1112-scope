-- fpga_init.lua : FPGA bring-up for the TO1112 daemon. ASCII only.
-- Reproduces what phoenix does (see docs/reports/init.md). Called by tmcd3 as init(api).
--
-- Modes (env FPGA_INIT_MODE, or first line of /tmp/fpga_init.mode; default "auto"):
--   check  : read ID + status only, never write anything.
--   repair : re-run ADF4360 PLL + ADC init (idempotent; stock does the same).
--   auto   : ID ok and PLL locked -> nothing; ID ok only -> repair; ID==0 -> report.
--   full   : like auto, but if ID==0 also run prep() (rails, drivers, bitstream) first.
--            NOTE: prep() must normally run BEFORE tmcd3 starts (spidev1.0 must exist):
--            luajit -e 'package.path="/tmp/?.lua;"..package.path;require("fpga_init").prep()'
local ffi = require("ffi")
local bit = require("bit")
local band, rshift = bit.band, bit.rshift

local M = {}

local function log(s) print("FPGA_INIT " .. s); io.flush() end

local function mode()
  local m = os.getenv("FPGA_INIT_MODE")
  if not m then
    local f = io.open("/tmp/fpga_init.mode", "r")
    if f then m = f:read("*l"); f:close() end
  end
  return ((m or "auto"):gsub("%s+", ""))
end

local function sh(cmd)
  local r = os.execute(cmd)
  return r == 0 or r == true
end

local function exists(p)
  local f = io.open(p, "r")
  if f then f:close(); return true end
  return false
end

local function slurp(p)
  local f = io.open(p, "r")
  if not f then return nil end
  local s = f:read("*a"); f:close(); return s
end

ffi.cdef[[
int open(const char*, int); int close(int); int ioctl(int, unsigned long, void*);
int read(int, void*, int);
int usleep(unsigned);
struct fi_i2c_msg { uint16_t addr; uint16_t flags; uint16_t len; uint8_t *buf; };
struct fi_i2c_rdwr { struct fi_i2c_msg *msgs; uint32_t nmsgs; };
]]
local C = ffi.C

-- ------------------------------------------------------------ MCU (msp430) over I2C
-- phoenix: /dev/i2c-0, ioctl I2C_RDWR (0x707), slave 0x0a. power_write(reg,val)=write [reg,val].
local function mcu_xfer(msgs, n)
  local fd = C.open("/dev/i2c-0", 2)
  if fd < 0 then return false end
  local d = ffi.new("struct fi_i2c_rdwr[1]")
  d[0].msgs = msgs; d[0].nmsgs = n
  local r = C.ioctl(fd, 0x707, d)
  C.close(fd)
  return r >= 0
end

function M.mcu_write(reg, val)
  local b = ffi.new("uint8_t[2]", reg, val)
  local m = ffi.new("struct fi_i2c_msg[1]")
  m[0].addr = 0x0a; m[0].flags = 0; m[0].len = 2; m[0].buf = b
  local ok = mcu_xfer(m, 1)
  C.usleep(100000)
  return ok
end

function M.mcu_read(reg)
  local w = ffi.new("uint8_t[1]", reg)
  local r = ffi.new("uint8_t[1]")
  local m = ffi.new("struct fi_i2c_msg[2]")
  m[0].addr = 0x0a; m[0].flags = 0; m[0].len = 1; m[0].buf = w
  m[1].addr = 0x0a; m[1].flags = 1; m[1].len = 1; m[1].buf = r
  if mcu_xfer(m, 2) then return r[0] end
  return nil
end

-- ------------------------------------------------------------ cold-start prep (no phoenix)
-- Order copied from dso_dev_init_later: rails -> drivers -> board id -> cfg_fpga.
local function loaded(name)
  local s = slurp("/proc/modules") or ""
  return s:find("\n" .. name:gsub("%-", "_") .. " ", 1, true) ~= nil
      or s:find("^" .. name:gsub("%-", "_") .. " ") ~= nil
end

local function board_id()
  local fd = C.open("/dev/tp_adc", 0)
  if fd < 0 then return nil end
  local b = ffi.new("uint8_t[4]")
  local n = C.read(fd, b, 4)
  C.close(fd)
  if n ~= 4 then return nil end
  return b[0] + b[1] * 256 + b[2] * 65536 + b[3] * 16777216
end

local function find_file(name)
  local dirs = { "/dso/app", "/dso/etc", "/dso/fpga", "/dso", "/cache", "/data", "/tmp" }
  for _, d in ipairs(dirs) do
    if exists(d .. "/" .. name) then return d .. "/" .. name end
  end
  local p = io.popen("find /dso /cache /data -name '" .. name .. "' 2>/dev/null | head -n 1")
  local s = p and p:read("*l"); if p then p:close() end
  if s and #s > 0 then return s end
  return nil
end

function M.prep(pet)
  pet = pet or function() end
  log("prep: mcu rails")
  local r17 = M.mcu_read(0x17)
  log("prep: mcu reg17 before=" .. tostring(r17))
  M.mcu_write(0x17, 0xff)
  pet()
  log("prep: mcu reg17 after=" .. tostring(M.mcu_read(0x17)) .. " (stock: 0x3f)")
  for _, m in ipairs({ "lradc", "tp-adc", "spi-fpga-tn652" }) do
    if not loaded(m) then
      log("prep: insmod " .. m)
      sh("insmod /dso/etc/" .. m .. ".ko")
    end
    pet()
  end
  C.usleep(200000)
  local id = board_id()
  log("prep: board id=" .. tostring(id))
  local bin = (id and id > 2000) and "SCOPE_TOP_TWO_CHN.bin" or "psram_board_test.fs.bin"
  local path = find_file(bin)
  if not path then error("bitstream not found: " .. bin) end
  local cfg = find_file("cfg_fpga") or "/dso/app/cfg_fpga"
  local cmd = cfg .. " /dev/tn652_fpga_cfg " .. path
  log("prep: " .. cmd)
  if not sh(cmd) then error("cfg_fpga failed") end
  pet()
  C.usleep(100000)
  return true
end

-- ------------------------------------------------------------ SPI-side init (needs api)
function M.status(api)
  local id = api.rreg(0x0C)
  local st = api.rreg(0x0D)
  return id, st
end

-- ADF4360 words (R, control, N), packet sel=2. Locked flag = reg 0x0D bit 6.
local PLL_WORDS = { { 0x300065, 2500 }, { 0x0ff128, 25000 }, { 0x013812, 25000 } }
function M.pll(api)
  for try = 1, 3 do
    for _, wd in ipairs(PLL_WORDS) do
      local w = wd[1]
      api.raw8(0xA8, 0x7A, band(w, 0xff), 0, band(rshift(w, 16), 0xff), band(rshift(w, 8), 0xff), 0, 2)
      api.usleep(wd[2])
    end
    local st = api.rreg(0x0D)
    log(string.format("pll try %d status=0x%04x", try, st))
    if band(st, 0x40) ~= 0 then return true end
    api.usleep(200)
    if api.pet then api.pet() end
  end
  return false
end

-- ADC (reg,val) sequence from spi_adc_init; afterwards ADC is in 1-channel mode.
local ADC_WORDS = { {0x11,0x0007}, {0x11,0x0077}, {0x11,0x0777}, {0x12,0x4000},
                    {0x12,0x4700}, {0x12,0x4770}, {0x12,0x4777}, {0x31,0x0001} }
function M.adc(api)
  for _, rv in ipairs(ADC_WORDS) do api.wadc(rv[1], rv[2]) end
  return true
end

function M.repair(api)
  local okp = M.pll(api)
  M.adc(api)
  local id, st = M.status(api)
  log(string.format("repair done id=0x%04x status=0x%04x pll=%s", id, st, tostring(okp)))
  return okp
end

-- ------------------------------------------------------------ tmcd3 entry point
function M.init(api)
  local md = mode()
  local id, st = M.status(api)
  log(string.format("mode=%s id=0x%04x status=0x%04x (bit6 pll=%d bit7 fpllok=%d bit15 psram=%d)",
      md, id, st, band(rshift(st, 6), 1), band(rshift(st, 7), 1), band(rshift(st, 15), 1)))
  if md == "check" then return end
  if id == 0 or id == 0xffff then
    if md ~= "full" then
      log("FPGA not configured (id=0): run prep() first / mode=full")
      return
    end
    M.prep(api.pet)
    id, st = M.status(api)
    log(string.format("after prep id=0x%04x status=0x%04x", id, st))
    if id == 0 or id == 0xffff then error("FPGA still unconfigured") end
    M.repair(api)
    return
  end
  if md == "repair" or band(st, 0x40) == 0 then
    M.repair(api)
  else
    log("already initialised, nothing to do")
  end
end

return M
