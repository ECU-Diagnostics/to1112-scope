-- uiphys.lua : pure physics/hardware tables for the on-device UI (ports of server/hwmap.py,
-- server/trigger.py, docs/reports/{frontend,acq,trigger,calib,extras}.md). No I/O except
-- load_cali(). PURE ASCII. Ops are {kind, a, b}: "W" reg,val | "A" adcreg,val | "S" word,0.
local bit = require("bit")
local floor, min, max, abs = math.floor, math.min, math.max, math.abs
local band, bor, lshift, rshift = bit.band, bit.bor, bit.lshift, bit.rshift
local M = {}

-- Feature switches. true = implemented; UNVERIFIED entries are untested on real hardware:
-- set to false to disable the corresponding register writes.
M.FEATURE = {
  ch2_595 = true,     -- UNVERIFIED: CH2 = byte1 of the 595 word (frontend.md; earlier hw test said no response)
  adc_gain = true,    -- UNVERIFIED: A 55/33/2b coarse gain per range (hwmap ADC_GAIN_ENABLED=False)
  offset_dac = true,  -- UNVERIFIED on hw: offset DAC 0x72/0x73 + gain regs (calib.md)
  cali_dat = true,    -- UNVERIFIED: parse /dso/app/root/cali.dat for DAC codes (layout from re/offset_calib.md)
  trig = true,        -- UNVERIFIED: trigger level/ctrl/holdoff regs (trigger.md)
  counter = true,     -- UNVERIFIED: FPGA frequency counter regs 0x04-0x0B, gate 0x24/0x25
  gen = true,         -- UNVERIFIED: DDS regs 0x50-0x59 (no waveform table load)
  dmm = true,         -- UNVERIFIED: FS9721-like frames from /dev/ttyS1
  dmm_i2c = true,     -- UNVERIFIED: DMM function over /dev/i2c-0 addr 0x0B
}
M.CPD = 25            -- ADC codes per division (phoenix)
M.ZERO_RAW = 128
M.BOOT_ZERO = {174, 82}   -- phoenix boot state zero codes when the offset DAC is not driven
M.CH2_SHIFT = 8

-- 14 vertical ranges: vdiv, name, adc gain code, att2, extra
M.VR = {
  {5e-4, "500uV", 13, 4, 1}, {1e-3, "1mV", 13, 4, 1}, {2e-3, "2mV", 13, 4, 1},
  {5e-3, "5mV", 10, 4, 1}, {1e-2, "10mV", 7, 4, 1}, {2e-2, "20mV", 5, 6, 1},
  {5e-2, "50mV", 2, 2, 1}, {0.1, "100mV", 0, 1, 1}, {0.2, "200mV", 5, 0, 1},
  {0.5, "500mV", 2, 4, 2}, {1, "1V", 0, 6, 2}, {2, "2V", 5, 7, 2},
  {5, "5V", 2, 1, 2}, {10, "10V", 0, 0, 2},
}
M.NVR = 14
M.DEF_RI = 11         -- 1 V/div (1-based index)

-- time/div list: 1-2-5 from 5 ns to 200 ms (no roll mode on device)
M.TD = {}
do
  local dec = 1e-9
  while dec < 1 do
    for _, m in ipairs({1, 2, 5}) do
      local v = tonumber(string.format("%.3g", m * dec))
      if v >= 5e-9 * 0.999 and v <= 0.2 * 1.001 then M.TD[#M.TD + 1] = v end
    end
    dec = dec * 10
  end
end
M.DEF_TI = 17

-- ---------------------------------------------------------------- front end
-- cpl: 0 DC, 1 AC, 2 GND. bw: bool. ri: 1-based range.
function M.chan_byte(ri, cpl, bw)
  local r = M.VR[ri]
  local att2 = r[4]
  if cpl == 2 then att2 = 5 end
  local b = band(att2, 7) + 0x10 + lshift(r[5], 6)
  if cpl == 0 then b = b + 0x20 end
  if bw then b = b + 8 end
  return band(b, 0xFF)
end

function M.word(c1, c2)
  local w = M.chan_byte(c1.ri, c1.cpl, c1.bw)
  if M.FEATURE.ch2_595 then w = w + lshift(M.chan_byte(c2.ri, c2.cpl, c2.bw), M.CH2_SHIFT)
  else w = w + lshift(0xB6, 8) end
  return w
end

function M.adc_ops(r1, r2)
  if not M.FEATURE.adc_gain then return {} end
  local g1, g2 = M.VR[r1][3], M.VR[r2][3]
  return {{"A", 0x55, 0x0020}, {"A", 0x33, 0x0001}, {"A", 0x2B, band(g1, 15) + lshift(band(g2, 15), 4)}}
end

-- ---------------------------------------------------------------- timebase
-- sr = 400/tdiv clamped to [1k, 125M]; reg2 = 250e6/sr; reg0D/0F = pre, reg10/12 = post
local function u48(base, v)
  local lo = v % 65536; local mid = floor(v / 65536) % 65536; local hi = floor(v / 4294967296) % 65536
  return {{"W", base, lo}, {"W", base + 1, mid}, {"W", base + 2, hi}}
end
function M.timebase(tdiv)
  local sr = 400 / tdiv
  if sr > 125e6 then sr = 125e6 elseif sr < 1e3 then sr = 1e3 end
  local d = max(2, floor(250e6 / sr + 0.5))
  local sra = 250e6 / d
  local ops = {{"W", 2, d % 65536}, {"W", 3, floor(d / 65536)}}
  for _, o in ipairs(u48(0x0D, floor(125e6 * 2032 / sra + 0.5))) do ops[#ops + 1] = o end
  for _, o in ipairs(u48(0x10, floor(125e6 * 2016 / sra + 0.5))) do ops[#ops + 1] = o end
  return sra, ops
end

-- ---------------------------------------------------------------- offset DAC
local DEF = {zero = 0x7FFF, up = 0x83B8, dn = 0x7CEC, amp = 0x400}
local cali = nil          -- {zero={},up={},dn={},amp={}} indexed [ch*14+vb] (0-based)
local GAIN_REGS = {{0x40, 0x41, 0x44, 0x46}, {0x42, 0x43, 0x48, 0x4A}}

function M.load_cali(path)
  if not M.FEATURE.cali_dat then return false end
  local f = io.open(path, "rb"); if not f then return false end
  local d = f:read("*a"); f:close()
  if #d < 0x141C then return false end
  local function u16(o) return d:byte(o + 1) + d:byte(o + 2) * 256 end
  local function u32(o) return u16(o) + u16(o + 2) * 65536 end
  if u32(0) ~= 0x12345678 or u32(0x13E8) ~= 0x89ABCDEF then return false end
  local flags, ver = u32(0x1418), u32(4)
  local base = 8 + 0x6A0               -- mode 1 = 2-channel
  local t = {zero = {}, up = {}, dn = {}, amp = {}, bias = band(flags, 1) ~= 0,
             ampok = band(flags, 2) ~= 0 and ver == 0x101}
  for i = 0, 55 do
    t.up[i] = u16(base + 0x400 + 2 * i); t.zero[i] = u16(base + 0x470 + 2 * i)
    t.dn[i] = u16(base + 0x4E0 + 2 * i); t.amp[i] = u32(base + 0x5C0 + 4 * i)
  end
  cali = t
  return true
end

local function cget(name, ch, ri)
  if cali and cali.bias and name ~= "amp" then return cali[name][ch * 14 + ri - 1] end
  if cali and cali.ampok and name == "amp" then
    local v = cali.amp[ch * 14 + ri - 1]; return (v and v ~= 0) and v or DEF.amp
  end
  return DEF[name]
end

function M.bias_limit(ri)
  local vb = M.VR[ri][1] * 1e6
  local lim
  if vb <= 128000 then lim = 23e6 / vb elseif vb <= 1.28e6 then lim = 230e6 / vb else lim = 1.15e9 / vb end
  return floor(min(lim, 120))
end

local function ctdiv(a, b) local q = floor(abs(a) / abs(b)); if (a >= 0) == (b >= 0) then return q end return -q end
function M.dac_code(ch, ri, bias)
  local z, u, d = cget("zero", ch, ri), cget("up", ch, ri), cget("dn", ch, ri)
  local code
  if bias > 0 then code = z + ctdiv(bias * (u - z), 69)
  elseif bias < 0 then code = z + ctdiv(bias * (z - d), 69) else code = z end
  if code <= 0 then return 0 end
  return code > 0xFFFE and 0xFFFF or code
end

-- bias in ADC codes relative to 128. ch 0/1. returns ops, zero_eff (raw code of 0 V)
function M.offset_ops(ch, ri, bias, cpl)
  if not M.FEATURE.offset_dac then return {}, M.BOOT_ZERO[ch + 1] end
  local lim = M.bias_limit(ri)
  bias = max(-lim, min(lim, bias))
  local ops = {{"W", 0x72 + ch, M.dac_code(ch, ri, bias)}}
  local zr = bias + M.ZERO_RAW
  local g, off
  if cpl == 2 then g, off = 0, zr * 1024 else g = cget("amp", ch, ri); off = zr * (1024 - g) end
  off = off % 33554432
  local r = GAIN_REGS[ch + 1]
  ops[#ops + 1] = {"W", r[1], g}; ops[#ops + 1] = {"W", r[2], g}
  ops[#ops + 1] = {"W", r[3], off % 65536}; ops[#ops + 1] = {"W", r[3] + 1, floor(off / 65536)}
  ops[#ops + 1] = {"W", r[4], off % 65536}; ops[#ops + 1] = {"W", r[4] + 1, floor(off / 65536)}
  return ops, zr
end

-- ---------------------------------------------------------------- trigger
local SENS = {24, 22, 20, 18, 16, 12, 11, 6, 6, 11}
local function clamp(v, lo, hi) if v < lo then return lo elseif v > hi then return hi end return v end
function M.sens(ri) return SENS[ri] or 6 end
local function level_regs(code, sens, ch)
  local mid = clamp(floor(code + 0.5), 0, 255)
  local hi, lo = clamp(mid + sens, 0, 255), clamp(mid - sens, 0, 255)
  local a, b = lo + mid * 256, mid + hi * 256
  local r = ch == 1 and {0x17, 0x18, 0x19, 0x1A} or {0x13, 0x14, 0x15, 0x16}
  return {{"W", r[1], a}, {"W", r[2], b}, {"W", r[3], a}, {"W", r[4], b}}
end
-- src 0/1, slope "rise"/"fall", mode "auto"/"normal"/"single", code = raw level code,
-- reg2c = current value of reg 0x2C, force = true to add force bit
function M.trigger_ops(src, slope, mode, code, ri, reg2c)
  if not M.FEATURE.trig then return {} end
  local ops = {{"W", 0x2F, 0}}
  local lr = level_regs(code, M.sens(ri), src)
  for _, o in ipairs(lr) do ops[#ops + 1] = o end
  lr = level_regs(code, M.sens(ri), 1 - src)       -- mirror, as trigger.py default
  for _, o in ipairs(lr) do ops[#ops + 1] = o end
  ops[#ops + 1] = {"W", 0x1F, 2 + (src == 1 and 4 or 0) + (slope == "fall" and 0x20 or 0)}
  ops[#ops + 1] = {"W", 0x0A, 1}; ops[#ops + 1] = {"W", 0x0B, 0}      -- holdoff 20 ns
  ops[#ops + 1] = {"W", 0x2C, band(reg2c, 0xFFFE) + (mode == "auto" and 1 or 0)}
  return ops
end

-- ---------------------------------------------------------------- counter / generator
function M.counter_gate_ops(ms)
  local n = floor(ms * 125e6 / 1000 + 0.5)
  return {{"W", 0x24, n % 65536}, {"W", 0x25, floor(n / 65536)}}
end
M.COUNTER_REG = {0x04, 0x06}     -- u32 lo16 at reg, hi16 at reg+1
M.DDS_FS_INC = 1407374           -- 2^48/200e6 (integer part)

-- GEN frequency list 1-2-5 (Hz): 0.1 .. 10M (sine max 25M per report)
M.GF = {}
do
  local dec = 0.1
  while dec < 1e7 do
    for _, m in ipairs({1, 2, 5}) do M.GF[#M.GF + 1] = tonumber(string.format("%.3g", m * dec)) end
    dec = dec * 10
  end
  M.GF[#M.GF + 1] = 1e7
end

function M.gen_freq_ops(f)
  local inc = floor(M.DDS_FS_INC * f + 0.5)
  return {{"W", 0x52, inc % 65536}, {"W", 0x53, floor(inc / 65536) % 65536},
          {"W", 0x54, floor(inc / 4294967296) % 65536}}
end
function M.gen_amp_ops(code) return {{"W", 0x57, clamp(floor(code), 0, 0xFFFF)}} end
function M.gen_off_ops(volts)
  local v = floor(volts * 2048 + 0.5)
  if v < 0 then v = v + 4294967296 end
  return {{"W", 0x58, v % 65536}, {"W", 0x59, floor(v / 65536) % 65536}}
end
function M.gen_amp_code(volts) return clamp(floor(volts / 7 * 2048 + 0.5), 1, 0xFFFF) end

return M
