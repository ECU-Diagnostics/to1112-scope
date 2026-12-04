-- ui.lua : on-device touchscreen oscilloscope UI for the Hantek TO1112 (LuaJIT 2.0.4 + ffi + bit).
-- Loaded by tmcd3.lua via pcall(require, "ui"): ui.init(api) once, ui.step(api, t) from the
-- idle branch of the main loop (each call does at most one short job). PURE ASCII.
-- Layout 800x480: status line y0-21, grid 480x384 at (4,22), meter strip under it,
-- touch panel x490-800 (tabs, Run/Auto, page of buttons). See docs/reports/ui.md.
local ffi = require("ffi")
local bit = require("bit")
local P = require("uiphys")
local band, bor, lshift, rshift, arshift = bit.band, bit.bor, bit.lshift, bit.rshift, bit.arshift
local floor, min, max, abs, sqrt = math.floor, math.min, math.max, math.abs, math.sqrt
local sfmt, sbyte, ssub = string.format, string.byte, string.sub
local tonumber, pcall, type, pairs, ipairs, tostring = tonumber, pcall, type, pairs, ipairs, tostring
local C = ffi.C
local M = {}

pcall(ffi.cdef, "int open(const char*, int); int close(int); int ioctl(int, unsigned long, void*); int read(int, void*, int); int write(int, const void*, int);")
pcall(ffi.cdef, "void *mmap(void*, size_t, int, int, int, long);")
pcall(ffi.cdef, [[
struct ui_fix { char id[16]; unsigned long smem_start; uint32_t smem_len, type, type_aux, visual; uint16_t xpanstep, ypanstep, ywrapstep; uint32_t line_length; unsigned long mmio_start; uint32_t mmio_len, accel; uint16_t caps, res[2]; };
struct ui_ev { long s, us; uint16_t type, code; int32_t value; };
struct ui_term { uint32_t iflag, oflag, cflag, lflag; uint8_t line; uint8_t cc[19]; };
]])

-- ---------------------------------------------------------------- config
local CFG = {
  fb = "/dev/fb0", touch = "/dev/input/event0", dmm = "/dev/ttyS1", i2c = "/dev/i2c-0",
  -- touch transform: raw -> screen. swap first, then flip, then scale to 800x480
  tswap = false, tflipx = false, tflipy = false, tmaxx = 800, tmaxy = 480,
  save_paths = {"/data/ui_settings.lua", "/cache/ui_settings.lua", "/tmp/ui_settings.lua"},
  save_every = 5.0, cali_path = "/dso/app/root/cali.dat",
  nmaxui = 5200, max_errors = 5,
}
M.CFG = CFG
local W, H = 800, 480
local GX, GY, GW, GH, DIVPX = 4, 22, 480, 384, 48
local YC = GH / 2
local PX, PW = 490, 310
local STRIP_Y = GY + GH + 4

-- ---------------------------------------------------------------- font (8x16 VGA, ASCII 32..126)
local FONTHEX = {
  "000000000000000000000000000000000000183c3c3c18181800181800000000006666662400000000000000000000000000006c6cfe6c6c6cfe6c6c0000000018187cc6c2c07c060686c67c1818000000000000c2c60c183060c686000000000000386c6c3876dccccccc760000000000303030600000000000000000000000",
  "00000c18303030303030180c00000000000030180c0c0c0c0c0c1830000000000000000000663cff3c66000000000000000000000018187e181800000000000000000000000000000018181830000000000000000000007e0000000000000000000000000000000000001818000000000000000002060c183060c08000000000",
  "00007cc6c6cedef6e6c6c67c0000000000001838781818181818187e0000000000007cc6060c183060c0c6fe0000000000007cc606063c060606c67c0000000000000c1c3c6cccfe0c0c0c1e000000000000fec0c0c0fc060606c67c0000000000003860c0c0fcc6c6c6c67c000000000000fec606060c183030303000000000",
  "00007cc6c6c67cc6c6c6c67c0000000000007cc6c6c67e0606060c78000000000000000018180000001818000000000000000000181800000018183000000000000000060c18306030180c060000000000000000007e00007e000000000000000000006030180c060c1830600000000000007cc6c60c18181800181800000000",
  "00007cc6c6c6dedededcc07c00000000000010386cc6c6fec6c6c6c6000000000000fc6666667c66666666fc0000000000003c66c2c0c0c0c0c2663c000000000000f86c6666666666666cf8000000000000fe6662687868606266fe000000000000fe6662687868606060f00000000000003c66c2c0c0dec6c6663a00000000",
  "0000c6c6c6c6fec6c6c6c6c60000000000003c18181818181818183c0000000000001e0c0c0c0c0ccccccc78000000000000e666666c78786c6666e6000000000000f06060606060606266fe000000000000c3e7ffffdbc3c3c3c3c3000000000000c6e6f6fedecec6c6c6c60000000000007cc6c6c6c6c6c6c6c67c00000000",
  "0000fc6666667c60606060f00000000000007cc6c6c6c6c6c6d6de7c0c0e00000000fc6666667c6c666666e60000000000007cc6c660380c06c6c67c000000000000ffdb991818181818183c000000000000c6c6c6c6c6c6c6c6c67c000000000000c3c3c3c3c3c3c3663c18000000000000c3c3c3c3c3dbdbff666600000000",
  "0000c3c3663c18183c66c3c3000000000000c3c3c3663c181818183c000000000000ffc3860c183060c1c3ff0000000000003c30303030303030303c0000000000000080c0e070381c0e06020000000000003c0c0c0c0c0c0c0c0c3c0000000010386cc600000000000000000000000000000000000000000000000000ff0000",
  "303018000000000000000000000000000000000000780c7ccccccc76000000000000e06060786c666666667c0000000000000000007cc6c0c0c0c67c0000000000001c0c0c3c6ccccccccc760000000000000000007cc6fec0c0c67c000000000000386c6460f060606060f000000000000000000076cccccccccc7c0ccc7800",
  "0000e060606c7666666666e60000000000001818003818181818183c0000000000000606000e06060606060666663c000000e06060666c78786c66e60000000000003818181818181818183c000000000000000000e6ffdbdbdbdbdb000000000000000000dc6666666666660000000000000000007cc6c6c6c6c67c00000000",
  "0000000000dc66666666667c6060f000000000000076cccccccccc7c0c0c1e000000000000dc7666606060f00000000000000000007cc660380cc67c000000000000103030fc30303030361c000000000000000000cccccccccccc76000000000000000000c3c3c3c3663c18000000000000000000c3c3c3dbdbff6600000000",
  "0000000000c3663c183c66c3000000000000000000c6c6c6c6c6c67e060cf8000000000000fecc183060c6fe0000000000000e18181870181818180e00000000000018181818001818181818000000000000701818180e181818187000000000000076dc00000000000000000000000000000000000000000000000000000000",
}

-- ---------------------------------------------------------------- graphics
local BPP, PT, PA = 2, "uint16_t*", "uint16_t[?]"
local FB                 -- full screen surface
local WK, BG             -- work (grid) surface and static grid background
local rowc, GC = {}, {}
local FONT = ffi.new("uint8_t[?]", 96 * 16)
local col = {}           -- palette (packed after bpp is known)
local rgb

local function mksurf(base, w, h, stride)
  return {b = base, w = w, h = h, st = stride, p = ffi.cast(PT, base), sp = stride / BPP}
end

local function init_font()
  local n = 0
  for _, s in ipairs(FONTHEX) do
    for i = 1, #s, 2 do FONT[n] = tonumber(ssub(s, i, i + 1), 16); n = n + 1 end
  end
end

local function fillrect(s, x, y, w, h, c)
  x = floor(x); y = floor(y); w = floor(w); h = floor(h)
  if x < 0 then w = w + x; x = 0 end
  if y < 0 then h = h + y; y = 0 end
  if x + w > s.w then w = s.w - x end
  if y + h > s.h then h = s.h - y end
  if w <= 0 or h <= 0 then return end
  local row = rowc[c]
  if not row then row = ffi.new(PA, 800); for i = 0, 799 do row[i] = c end; rowc[c] = row end
  local n, st = w * BPP, s.st
  local p = s.b + y * st + x * BPP
  for i = 0, h - 1 do ffi.copy(p + i * st, row, n) end
end

local function glyph(ch, fg, bg, sc)
  local t = GC[sc]; if not t then t = {}; GC[sc] = t end
  t = t[fg]; if not t then t = {}; GC[sc][fg] = t end
  local t2 = t[bg]; if not t2 then t2 = {}; t[bg] = t2 end
  local g = t2[ch]
  if g then return g end
  local gw, gh = 8 * sc, 16 * sc
  g = ffi.new(PA, gw * gh)
  local base = (ch - 32) * 16
  for r = 0, 15 do
    local bits = FONT[base + r]
    for cx = 0, 7 do
      local v = band(bits, rshift(128, cx)) ~= 0 and fg or bg
      for dy = 0, sc - 1 do
        local o = (r * sc + dy) * gw + cx * sc
        for dx = 0, sc - 1 do g[o + dx] = v end
      end
    end
  end
  t2[ch] = g
  return g
end

-- opaque text via cached line bitmaps; returns x after the last char
local TC, TCN = {}, 0
local function text(s, x, y, str, fg, bg, sc)
  sc = sc or 1
  x = floor(x); y = floor(y)
  local n = #str
  if n == 0 then return x end
  local gw, gh = 8 * sc, 16 * sc
  local lw = n * gw
  if x < 0 or y < 0 or x + lw > s.w or y + gh > s.h then return x + lw end
  local key = str .. "\1" .. fg .. "\1" .. bg .. "\1" .. sc
  local ln = TC[key]
  if not ln then
    if TCN > 300 then TC = {}; TCN = 0 end
    ln = ffi.new(PA, lw * gh)
    for i = 1, n do
      local ch = sbyte(str, i)
      if ch < 32 or ch > 126 then ch = 63 end
      local g = glyph(ch, fg, bg, sc)
      for r = 0, gh - 1 do ffi.copy(ln + r * lw + (i - 1) * gw, g + r * gw, gw * BPP) end
    end
    TC[key] = ln; TCN = TCN + 1
  end
  local dst = s.b + y * s.st + x * BPP
  local lb = lw * BPP
  for r = 0, gh - 1 do ffi.copy(dst + r * s.st, ln + r * lw, lb) end
  return x + lw
end

local function textc(s, x, y, w, h, str, fg, bg, sc)
  sc = sc or 1
  if #str * 8 * sc > w - 2 then sc = 1 end
  local tw = #str * 8 * sc
  text(s, x + floor((w - tw) / 2), y + floor((h - 16 * sc) / 2), str, fg, bg, sc)
end

-- transparent text on the work surface (pixel writes)
local function ptext(s, x, y, str, fg)
  local p, sp = s.p, s.sp
  for i = 1, #str do
    local ch = sbyte(str, i)
    if ch >= 32 and ch <= 126 then
      for r = 0, 15 do
        local bits = FONT[(ch - 32) * 16 + r]
        if bits ~= 0 then
          for cx = 0, 7 do
            if band(bits, rshift(128, cx)) ~= 0 then
              local xx, yy = x + (i - 1) * 8 + cx, y + r
              if xx >= 0 and xx < s.w and yy >= 0 and yy < s.h then p[yy * sp + xx] = fg end
            end
          end
        end
      end
    end
  end
end

local SEG = {["0"] = 0x3F, ["1"] = 0x06, ["2"] = 0x5B, ["3"] = 0x4F, ["4"] = 0x66, ["5"] = 0x6D, ["6"] = 0x7D,
  ["7"] = 0x07, ["8"] = 0x7F, ["9"] = 0x6F, ["-"] = 0x40, [" "] = 0, L = 0x38, o = 0x5C, E = 0x79, r = 0x50,
  n = 0x54, F = 0x71, A = 0x77, d = 0x5E, c = 0x58, t = 0x78, ["_"] = 0x08, O = 0x3F, P = 0x73, H = 0x76}
local function seg7(s, x, y, sw, sh, th, ch, fg, gh, bg)
  local m = SEG[ch] or 0
  local ih = floor((sh - 3 * th) / 2)
  local function sg(bitn, rx, ry, rw, rh)
    fillrect(s, x + rx, y + ry, rw, rh, band(m, lshift(1, bitn)) ~= 0 and fg or gh)
  end
  fillrect(s, x, y, sw, sh, bg)
  sg(0, th, 0, sw - 2 * th, th)
  sg(1, sw - th, th, th, ih)
  sg(2, sw - th, 2 * th + ih, th, ih)
  sg(3, th, sh - th, sw - 2 * th, th)
  sg(4, 0, 2 * th + ih, th, ih)
  sg(5, 0, th, th, ih)
  sg(6, th, th + ih, sw - 2 * th, th)
end
-- number string "-12.34" in 7-seg cells; nmax cells reserved (right aligned)
local function drawnum(s, x, y, str, nmax, sw, sh, th, fg, gh, bg)
  local pitch = sw + 2 * th
  local cells, dots = {}, {}
  for i = 1, #str do
    local ch = ssub(str, i, i)
    if ch == "." then dots[#cells] = true else cells[#cells + 1] = ch end
  end
  local x0 = x + (nmax - #cells) * pitch
  fillrect(s, x, y, nmax * pitch, sh, bg)
  for i = 1, #cells do
    seg7(s, x0 + (i - 1) * pitch, y, sw, sh, th, cells[i], fg, gh, bg)
    if dots[i] then fillrect(s, x0 + (i - 1) * pitch + sw + 2, y + sh - th, th, th, fg) end
  end
end

-- ---------------------------------------------------------------- state
local A                              -- daemon api
local S                              -- persistent settings
local R = {d = {}, T = {}, st = {}, zero = {128, 128}, zero0 = {128, 128}, reg2c = 0, r50 = 0,
           ph = 0, fN = 0, fr = nil, fsr = 1000, ftd = 1e-3, fflags = 0, fps = 0, nf = 0, errs = 0}
local VR, TD, CPD, NVR = P.VR, P.TD, P.CPD, P.NVR

local function clamp(v, lo, hi) if v < lo then return lo elseif v > hi then return hi end return v end
local function round(v) return floor(v + 0.5) end

local function defaults()
  return {
    ch = {{on = true, ri = P.DEF_RI, cpl = 0, bw = false, probe = 1, off = 1.0},
          {on = true, ri = P.DEF_RI, cpl = 0, bw = false, probe = 1, off = -1.0}},
    ti = P.DEF_TI, hoff = 0.0, run = true, sel = 1, page = 1,
    trig = {src = 0, slope = "rise", mode = "auto", lvl = 0.0},
    gen = {on = false, fi = 13, amp = 1.0, off = 0.0}, dmm = {fn = 0},
    zadj = {{}, {}},
  }
end

local function limitoff(c)
  local ch = S.ch[c]
  local lim = floor(P.bias_limit(ch.ri) / CPD * 10) / 10
  if lim > 4 then lim = 4 end
  ch.off = clamp(round(ch.off * 50) / 50, -lim, lim)
end

local function norm()
  for c = 1, 2 do
    local ch = S.ch[c]
    ch.ri = clamp(floor(ch.ri), 1, NVR); ch.cpl = clamp(floor(ch.cpl), 0, 2)
    ch.probe = (ch.probe == 10) and 10 or 1
    ch.on = ch.on and true or false; ch.bw = ch.bw and true or false
    limitoff(c)
  end
  S.ti = clamp(floor(S.ti), 1, #TD); S.hoff = clamp(S.hoff, -5, 5)
  S.sel = (S.sel == 2) and 2 or 1; S.page = clamp(floor(S.page), 1, 5)
  local t = S.trig
  t.src = (t.src == 1) and 1 or 0
  if t.slope ~= "fall" then t.slope = "rise" end
  if t.mode ~= "normal" and t.mode ~= "single" then t.mode = "auto" end
  t.lvl = clamp(t.lvl, -4, 4)
  S.gen.fi = clamp(floor(S.gen.fi), 1, #P.GF); S.gen.amp = clamp(S.gen.amp, 0.05, 3.5)
  S.gen.off = clamp(S.gen.off, -3, 3); S.dmm.fn = clamp(floor(S.dmm.fn), 0, 11)
end

-- ---------------------------------------------------------------- number formatting
local PFX = {{1e9, "G"}, {1e6, "M"}, {1e3, "k"}, {1, ""}, {1e-3, "m"}, {1e-6, "u"}, {1e-9, "n"}}
local function trimz(s)
  if string.find(s, ".", 1, true) then
    s = string.gsub(s, "0+$", ""); s = string.gsub(s, "%.$", "")
  end
  return s
end
-- engineering format: returns number string and unit with SI prefix
local function eng(v, unit)
  local a = abs(v)
  if a < 1e-13 then return "0.000", unit end
  local sc, p = 1e-9, "n"
  for i = 1, #PFX do
    if a >= PFX[i][1] * 0.9995 then sc, p = PFX[i][1], PFX[i][2]; break end
  end
  local x = v / sc
  local ax = abs(x)
  local s
  if ax < 9.9995 then s = sfmt("%.3f", x) elseif ax < 99.995 then s = sfmt("%.2f", x)
  elseif ax < 999.95 then s = sfmt("%.1f", x) else s = sfmt("%.0f", x) end
  return s, p .. unit
end
-- number string whose digit cells (digits and minus) do not exceed maxc
local function engd(v, unit, maxc)
  local s, u = eng(v, unit)
  while #(string.gsub(s, "%.", "")) > maxc and string.find(s, ".", 1, true) do s = ssub(s, 1, -2) end
  if ssub(s, -1) == "." then s = ssub(s, 1, -2) end
  return s, u
end
local function engs(v, unit, maxn)
  local s, u = eng(v, unit)
  while #s + #u > maxn and string.find(s, ".", 1, true) do s = ssub(s, 1, -2) end
  if ssub(s, -1) == "." then s = ssub(s, 1, -2) end
  return s .. u
end
local function lab(v, unit) local s, u = eng(v, unit); return trimz(s) .. u end

-- ---------------------------------------------------------------- persistence
local function ser(v)
  local t = type(v)
  if t == "number" then
    if v ~= v or v == math.huge or v == -math.huge then return "0" end
    return sfmt("%.10g", v)
  elseif t == "boolean" then return tostring(v)
  elseif t == "string" then return sfmt("%q", v)
  elseif t == "table" then
    local parts = {}
    for k, x in pairs(v) do
      local ks = (type(k) == "number") and ("[" .. sfmt("%d", k) .. "]") or k
      parts[#parts + 1] = ks .. "=" .. ser(x)
    end
    return "{" .. table.concat(parts, ",") .. "}"
  end
  return "nil"
end

local function merge(def, t)
  if type(t) ~= "table" then return end
  for k, d in pairs(def) do
    local x = t[k]
    if type(d) == "table" then merge(d, x)
    elseif type(x) == type(d) then def[k] = x end
  end
end

local function load_settings()
  S = defaults()
  for _, p in ipairs(CFG.save_paths) do
    local f = loadfile(p)
    if f then
      local ok, t = pcall(f)
      if ok and type(t) == "table" then
        merge(S, t)
        if type(t.zadj) == "table" then
          for c = 1, 2 do
            if type(t.zadj[c]) == "table" then
              for k, v in pairs(t.zadj[c]) do
                if type(k) == "number" and type(v) == "number" then S.zadj[c][k] = v end
              end
            end
          end
        end
        break
      end
    end
  end
  S.run = true; S.gen.on = false
  norm()
end

local function save_settings()
  local data = "return " .. ser(S) .. "\n"
  local list = CFG.save_paths
  if R.spath then list = {R.spath} end
  for _, p in ipairs(list) do
    local f = io.open(p, "w")
    if f then
      local ok = f:write(data)
      f:close()
      if ok then R.spath = p; return true end
    end
  end
  return false
end

-- ---------------------------------------------------------------- hardware apply
local function run_ops(ops)
  for i = 1, #ops do
    local o = ops[i]
    local k = o[1]
    if k == "W" then
      A.wreg(o[2], o[3])
      if o[2] == 0x2C then R.reg2c = o[3] end
      if o[2] == 0x50 then R.r50 = o[3] end
    elseif k == "A" then A.wadc(o[2], o[3])
    else A.w595(o[2]) end
  end
end

local function apply_fe()
  run_ops({{"S", P.word(S.ch[1], S.ch[2]), 0}})
  local ch1, ch2 = S.ch[1], S.ch[2]
  run_ops(P.adc_ops(ch1.ri, ch2.ri))
  for c = 1, 2 do
    local ch = S.ch[c]
    local ops, z = P.offset_ops(c - 1, ch.ri, round(ch.off * CPD), ch.cpl)
    run_ops(ops)
    R.zero0[c] = z
    R.zero[c] = z + (S.zadj[c][ch.ri] or 0)
  end
end

local function apply_tb()
  local sr, ops = P.timebase(TD[S.ti])
  run_ops(ops)
  R.sr = sr
end

local function trig_code() return clamp(round(128 + S.trig.lvl * CPD), 1, 254) end

local function apply_trg()
  local t = S.trig
  run_ops(P.trigger_ops(t.src, t.slope, t.mode, trig_code(), S.ch[t.src + 1].ri, R.reg2c))
end

local function apply_gen()
  local g = S.gen
  run_ops(P.gen_freq_ops(P.GF[g.fi]))
  run_ops(P.gen_amp_ops(P.gen_amp_code(g.amp)))
  run_ops(P.gen_off_ops(g.off))
  local r = R.r50
  if g.on then r = band(r, 0xFFFE) else r = bor(r, 1) end
  run_ops({{"W", 0x50, r}})
end

local function mark(g)
  if g and g ~= "none" then R.d[g] = true end
  R.save = true; R.redraw = true; R.wdirty = true
end

local function apply_dirty(tm)
  local d = R.d
  if not (d.fe or d.tb or d.trg or d.gen) then return false end
  if tm - (R.lapply or 0) < 0.08 then return false end
  R.lapply = tm
  if d.fe then d.fe = false; pcall(apply_fe) end
  if d.tb then d.tb = false; pcall(apply_tb) end
  if d.trg then d.trg = false; pcall(apply_trg) end
  if d.gen then d.gen = false; if P.FEATURE.gen then pcall(apply_gen) end end
  pcall(A.arm)
  R.sinceapply = tm
  return true
end

-- ---------------------------------------------------------------- DMM (FS9721-like frames on ttyS1)
local SEGMAP = {[0x7d] = "0", [0x05] = "1", [0x5b] = "2", [0x1f] = "3", [0x27] = "4", [0x3e] = "5",
                [0x7e] = "6", [0x15] = "7", [0x7f] = "8", [0x3f] = "9", [0x68] = "L", [0x00] = " "}
-- f: 14-char string. Returns {val=, unit=, mode=} or nil
local function parse_fs9721(f)
  if #f < 14 then return nil end
  local b = {}
  for i = 0, 13 do b[i] = band(sbyte(f, i + 1), 0x0F) end
  local function dig(i) return SEGMAP[bor(lshift(band(b[i], 7), 4), b[i + 1])] end
  local d1, d2, d3, d4 = dig(1), dig(3), dig(5), dig(7)
  if not (d1 and d2 and d3 and d4) then return nil end
  local s = d1 .. (band(b[3], 8) ~= 0 and "." or "") .. d2 .. (band(b[5], 8) ~= 0 and "." or "") ..
            d3 .. (band(b[7], 8) ~= 0 and "." or "") .. d4
  local val
  if string.find(s, "L", 1, true) then val = "OL"
  else
    val = string.gsub(s, " ", "")
    if val == "" then val = "0" end
    if band(b[1], 8) ~= 0 then val = "-" .. val end
  end
  local u = ""
  if band(b[9], 8) ~= 0 then u = "u" elseif band(b[9], 4) ~= 0 then u = "n"
  elseif band(b[9], 2) ~= 0 then u = "k" elseif band(b[10], 8) ~= 0 then u = "m"
  elseif band(b[10], 2) ~= 0 then u = "M" end
  local base = ""
  if band(b[12], 4) ~= 0 then base = "V" elseif band(b[12], 8) ~= 0 then base = "A"
  elseif band(b[11], 4) ~= 0 then base = "ohm" elseif band(b[11], 8) ~= 0 then base = "F"
  elseif band(b[12], 2) ~= 0 then base = "Hz" elseif band(b[13], 8) ~= 0 then base = "C"
  elseif band(b[10], 4) ~= 0 then base = "%" end
  local mode = ""
  if band(b[0], 8) ~= 0 then mode = "AC" elseif band(b[0], 4) ~= 0 then mode = "DC" end
  if band(b[0], 2) ~= 0 then mode = mode .. " AUTO" end
  if band(b[11], 1) ~= 0 then mode = mode .. " HOLD" end
  if band(b[11], 2) ~= 0 then mode = mode .. " REL" end
  if band(b[9], 1) ~= 0 then mode = mode .. " DIODE" end
  if band(b[10], 1) ~= 0 then mode = mode .. " BEEP" end
  return {val = val, unit = u .. base, mode = mode}
end
M.parse_fs9721 = parse_fs9721

-- find the newest valid 14-byte frame in a byte string; returns frame, rest
local function dmm_extract(buf)
  local n = #buf
  local best, bpos = nil, 0
  for p = 1, n - 13 do
    local ok = true
    for i = 0, 13 do
      if rshift(sbyte(buf, p + i), 4) ~= i + 1 then ok = false; break end
    end
    if ok then best = ssub(buf, p, p + 13); bpos = p + 13 end
  end
  if not best then
    -- fallback: frame starts at a byte with high nibble 1 and the next frame start is 14 later
    for p = 1, n - 14 do
      if rshift(sbyte(buf, p), 4) == 1 and rshift(sbyte(buf, p + 14), 4) == 1 then
        best = ssub(buf, p, p + 13); bpos = p + 13
      end
    end
  end
  if best then return best, ssub(buf, bpos + 1) end
  if n > 64 then buf = ssub(buf, -30) end
  return nil, buf
end
M.dmm_extract = dmm_extract

local function open_dmm()
  if not P.FEATURE.dmm then return end
  local fd = C.open(CFG.dmm, bor(0x800, 0x100))
  if fd < 0 then return end
  local t = ffi.new("struct ui_term")
  if C.ioctl(fd, 0x5401, t) == 0 then
    t.iflag = 0; t.oflag = 0; t.lflag = 0
    t.cflag = 0x0B + 0x30 + 0x80 + 0x800
    t.cc[5] = 0; t.cc[6] = 0
    C.ioctl(fd, 0x5402, t)
  else
    os.execute("stty -F " .. CFG.dmm .. " 2400 raw -echo cs8 -cstopb -parenb 2>/dev/null")
  end
  R.dfd = fd; R.dbuf = ""; R.dtmp = ffi.new("uint8_t[64]")
end

local function dmm_poll(tm)
  R.dpoll = tm
  local raw
  if A.dmm_read then raw = A.dmm_read()
  elseif R.dfd then
    local n = C.read(R.dfd, R.dtmp, 64)
    if n and n > 0 then raw = ffi.string(R.dtmp, n) end
  end
  if not raw or #raw == 0 then
    if R.dmm and tm - R.dmm.t > 3 then R.dmm = nil; R.wdirty = true end
    return
  end
  local buf = (R.dbuf or "") .. raw
  local fr
  fr, R.dbuf = dmm_extract(buf)
  if fr then
    local r = parse_fs9721(fr)
    if r then
      r.t = tm
      local hx = {}
      for i = 1, 14 do hx[i] = sfmt("%x", band(sbyte(fr, i), 15)) end
      r.hex = table.concat(hx)
      R.dmm = r; R.wdirty = true
    end
  end
end

local function dmm_write(code)
  if A.dmm_write then A.dmm_write(code); return end
  if not P.FEATURE.dmm_i2c then return end
  local fd = C.open(CFG.i2c, 2)
  if fd < 0 then return end
  if C.ioctl(fd, 0x0706, ffi.cast("void*", 0x0B)) == 0 then
    local b = ffi.new("uint8_t[2]", 1, code)
    C.write(fd, b, 2)
  end
  C.close(fd)
end

-- ---------------------------------------------------------------- measurements
local function calc_stats(c)
  local N = R.fN
  if N < 16 then return end
  local buf = R.fr + (c - 1) * N
  local ch = S.ch[c]
  local sr = R.fsr
  local scr = sr * R.ftd * 10
  local start = N / 2 - (0.5 + S.hoff / 10) * scr
  local i0 = max(0, floor(start)); local i1 = min(N - 1, floor(start + scr))
  if i1 - i0 < 4 then i0 = 0; i1 = N - 1 end
  local stride = max(1, floor((i1 - i0) / 400))
  local sum, sq, n, mn, mx = 0, 0, 0, 255, 0
  for i = i0, i1, stride do
    local v = buf[i]
    sum = sum + v; sq = sq + v * v; n = n + 1
    if v < mn then mn = v end
    if v > mx then mx = v end
  end
  local z = R.zero[c]
  local k = VR[ch.ri][1] * ch.probe / CPD
  local mean = sum / n
  local st = {mean = mean, mn = mn, mx = mx, clip = (mn <= 0 or mx >= 255)}
  st.dc = (mean - z) * k; st.vpp = (mx - mn) * k
  st.vmax = (mx - z) * k; st.vmin = (mn - z) * k
  local ms = sq / n - 2 * z * mean + z * z
  st.vrms = sqrt(ms > 0 and ms or 0) * k
  -- frequency over the whole frame with hysteresis crossings
  local s2 = max(1, floor(N / 1500))
  local a, b2 = 255, 0
  for i = 0, N - 1, s2 do
    local v = buf[i]
    if v < a then a = v end
    if v > b2 then b2 = v end
  end
  st.fmn, st.fmx = a, b2
  if b2 - a >= 4 then
    local mid, h = (a + b2) / 2, max(2, (b2 - a) / 4)
    local lo, hi = mid - h, mid + h
    local armed, cnt, first, last = false, 0, 0, 0
    for i = 0, N - 1, s2 do
      local v = buf[i]
      if v < lo then armed = true
      elseif armed and v > hi then
        if cnt == 0 then first = i end
        last = i; cnt = cnt + 1; armed = false
      end
    end
    if cnt >= 2 then
      local per = (last - first) / (cnt - 1) / sr
      st.per = per; st.freq = 1 / per
    end
  end
  R.st[c] = st
end

local STY = {}
-- ---------------------------------------------------------------- framebuffer setup
local function open_fb()
  local f = A.fb
  if f then return f end
  local fd = C.open(CFG.fb, 2)
  if fd < 0 then error("no fb") end
  local v = ffi.new("uint32_t[40]")
  if C.ioctl(fd, 0x4600, v) ~= 0 then error("FBIOGET_VSCREENINFO") end
  local fx = ffi.new("struct ui_fix")
  if C.ioctl(fd, 0x4602, fx) ~= 0 then error("FBIOGET_FSCREENINFO") end
  local line = fx.line_length
  local len = max(fx.smem_len, line * v[3], line * v[1])
  local p = C.mmap(nil, len, 3, 1, fd, 0)
  if p == ffi.cast("void*", -1) then error("mmap fb") end
  return {mem = ffi.cast("uint8_t*", p), xres = v[0], yres = v[1], bpp = v[6], line = line,
          ro = v[8], rl = v[9], go = v[11], gl = v[12], bo = v[14], bl = v[15]}
end

local function setup_gfx(f)
  local bpp = f.bpp
  if bpp == 16 then BPP, PT, PA = 2, "uint16_t*", "uint16_t[?]"
  elseif bpp == 32 or bpp == 24 then BPP, PT, PA = 4, "uint32_t*", "uint32_t[?]"
  else error("unsupported bpp " .. tostring(bpp)) end
  local ro, rl, go, gl, bo, bl = f.ro, f.rl, f.go, f.gl, f.bo, f.bl
  if not rl or rl == 0 or not gl or gl == 0 or not bl or bl == 0 then
    if BPP == 2 then ro, rl, go, gl, bo, bl = 11, 5, 5, 6, 0, 5
    else ro, rl, go, gl, bo, bl = 16, 8, 8, 8, 0, 8 end
  end
  rgb = function(r, g, b)
    return bor(lshift(rshift(r, 8 - rl), ro), lshift(rshift(g, 8 - gl), go), lshift(rshift(b, 8 - bl), bo))
  end
  W = min(800, f.xres or 800); H = min(480, f.yres or 480)
  FB = mksurf(f.mem, W, H, f.line)
  local n = GW * GH * BPP
  WK = mksurf(ffi.new("uint8_t[?]", n), GW, GH, GW * BPP)
  BG = mksurf(ffi.new("uint8_t[?]", n), GW, GH, GW * BPP)
  rowc = {}; GC = {}; TC = {}; TCN = 0
end

local function setup_colors()
  col.bg = rgb(14, 16, 22); col.panel2 = rgb(22, 26, 34)
  col.black = rgb(0, 0, 0); col.grid = rgb(52, 62, 74); col.axis = rgb(78, 90, 102)
  col.tick = rgb(120, 132, 144)
  col.c1 = rgb(255, 220, 0); col.c2 = rgb(0, 224, 255)
  col.txt = rgb(228, 232, 238); col.dim = rgb(120, 130, 142)
  col.btn = rgb(42, 50, 64); col.sel = rgb(26, 96, 168); col.red = rgb(176, 40, 40)
  col.grn = rgb(28, 128, 72); col.border = rgb(96, 106, 124)
  col.segoff = rgb(30, 36, 46); col.warn = rgb(255, 140, 0); col.white = rgb(255, 255, 255)
  STY.n = {col.btn, col.txt, col.border}; STY.s = {col.sel, col.txt, col.border}
  STY.r = {col.red, col.white, col.border}; STY.g = {col.grn, col.white, col.border}
  STY.d = {col.bg, col.txt, col.bg}; STY.y = {col.btn, col.c1, col.border}
  STY.c = {col.btn, col.c2, col.border}; STY.ys = {col.sel, col.c1, col.border}
  STY.cs = {col.sel, col.c2, col.border}; STY.dy = {col.bg, col.c1, col.bg}
  STY.dc = {col.bg, col.c2, col.bg}; STY.dd = {col.bg, col.dim, col.bg}
end

local function build_bg()
  local s = BG
  fillrect(s, 0, 0, GW, GH, col.black)
  for i = 0, 10 do
    local x = i * DIVPX; if x >= GW then x = GW - 1 end
    fillrect(s, x, 0, 1, GH, (i == 5) and col.axis or col.grid)
  end
  for j = 0, 8 do
    local y = j * DIVPX; if y >= GH then y = GH - 1 end
    fillrect(s, 0, y, GW, 1, (j == 4) and col.axis or col.grid)
  end
  for i = 0, 49 do        -- ticks on the centre axes, 5 per division
    local x = floor(i * DIVPX / 5)
    fillrect(s, x, YC - 3, 1, 7, col.tick)
  end
  for j = 0, 39 do
    local y = floor(j * DIVPX / 5)
    fillrect(s, GW / 2 - 3, y, 7, 1, col.tick)
  end
end

-- ---------------------------------------------------------------- trace rendering
local LUT = {}
local function build_lut()
  local ypx = DIVPX / CPD
  for r = 0, 255 do
    local y = floor(YC - (r - 128) * ypx + 0.5)
    LUT[r] = clamp(y, 0, GH - 1)
  end
end

local function draw_trace(c)
  local ch = S.ch[c]
  local N = R.fN
  if not ch.on or N < 16 then return end
  local buf = R.fr + (c - 1) * N
  local scr = R.fsr * R.ftd * 10
  local start = N / 2 - (0.5 + S.hoff / 10) * scr
  local per = scr / GW
  local color = (c == 1) and col.c1 or col.c2
  local p, sp = WK.p, WK.sp
  local lut = LUT
  local prev
  local dense = per >= 1
  local step = 1
  if dense then step = max(1, floor(per / 4)) end
  for x = 0, GW - 1 do
    local a = start + x * per
    local lo, hi
    if dense then
      local i0 = floor(a); local i1 = floor(a + per) - 1
      if i0 < 0 or i1 > N - 1 then prev = nil
      else
        lo = 1000; hi = -1
        for i = i0, i1, step do
          local y = lut[buf[i]]
          if y < lo then lo = y end
          if y > hi then hi = y end
        end
      end
    else
      local pos = a + per * 0.5
      local k = floor(pos)
      if k < 0 or k + 1 > N - 1 then prev = nil
      else
        local ya, yb = lut[buf[k]], lut[buf[k + 1]]
        local y = floor(ya + (yb - ya) * (pos - k) + 0.5)
        lo = y; hi = y
      end
    end
    if lo then
      if prev then
        if prev < lo then lo = prev elseif prev > hi then hi = prev end
      end
      for y = lo, hi do p[y * sp + x] = color end
      -- last sample of the column (continuity)
      if dense then
        local ie = floor(a + per) - 1
        prev = lut[buf[ie]]
      else prev = floor((lo + hi) / 2) end
    end
  end
end

local function marker(s, x, y, color, ch, right)
  fillrect(s, x, y - 8, 11, 16, color)
  ptext(s, x + 1, y - 8, ch, col.black)
end

local function draw_overlay()
  local s = WK
  local ypx = DIVPX / CPD
  for c = 1, 2 do
    local ch = S.ch[c]
    if ch.on then
      local y = floor(YC - (R.zero[c] - 128) * ypx + 0.5)
      y = clamp(y, 8, GH - 9)
      marker(s, 0, y, c == 1 and col.c1 or col.c2, tostring(c))
    end
  end
  -- trigger level marker + dotted line
  local t = S.trig
  local ly = clamp(floor(YC - t.lvl * DIVPX + 0.5), 8, GH - 9)
  local tc = (t.src == 0) and col.c1 or col.c2
  for x = 12, GW - 13, 8 do fillrect(s, x, ly, 3, 1, tc) end
  marker(s, GW - 11, ly, tc, "T")
  -- trigger position marker (top)
  local xt = floor((0.5 + S.hoff / 10) * GW + 0.5)
  if xt >= 5 and xt < GW - 5 then
    for r = 0, 4 do fillrect(s, xt - 4 + r, r, 9 - 2 * r, 1, col.white) end
  end
  if not S.run then ptext(s, GW - 48, 14, "STOP", col.warn) end
  if R.fN < 16 then
    ptext(s, GW / 2 - 80, 40, "waiting for trigger", col.dim)
  end
end

local function blit(r0, r1)
  local d = FB.b + (GY + r0) * FB.st + GX * BPP
  local sp = WK.b + r0 * WK.st
  local n = WK.st
  for r = 0, r1 - r0 - 1 do ffi.copy(d + r * FB.st, sp + r * n, n) end
end

-- ---------------------------------------------------------------- widgets
local ALW, PGW = {}, {}
local PY0 = 138
local function wbtn(list, c, r, cs, label, act, o)
  local b = {x = PX + c * 78, y = PY0 + r * 58, w = cs * 78 - 4, h = 50, lab = label, act = act}
  if o then for k, v in pairs(o) do b[k] = v end end
  list[#list + 1] = b
  return b
end

local function paint_btn(b, label, style)
  local st = STY[style] or STY.n
  if st[3] ~= st[1] then
    fillrect(FB, b.x, b.y, b.w, b.h, st[3])
    fillrect(FB, b.x + 2, b.y + 2, b.w - 4, b.h - 4, st[1])
  else
    fillrect(FB, b.x, b.y, b.w, b.h, st[1])
  end
  textc(FB, b.x + 2, b.y + 2, b.w - 4, b.h - 4, label, st[2], st[1], 2)
end

-- ---- actions
local function vlabel(c) return lab(VR[S.ch[c].ri][1] * S.ch[c].probe, "V") end
local function tlabel() return lab(TD[S.ti], "s") end
local CPLN = {[0] = "DC", [1] = "AC", [2] = "GND"}
local MODEN = {auto = "M:AUTO", normal = "M:NORM", single = "M:SNGL"}

local function act_sel(c) return function() S.sel = c; mark("none"); R.wl_reset = true end end
local function act_ri(d) return function()
  local ch = S.ch[S.sel]; ch.ri = clamp(ch.ri + d, 1, NVR); limitoff(S.sel); mark("fe") end end
local function act_off(d) return function()
  local ch = S.ch[S.sel]; ch.off = ch.off + d; limitoff(S.sel); mark("fe") end end
local function act_ti(d) return function() S.ti = clamp(S.ti + d, 1, #TD); mark("tb") end end
local function act_lvl(d) return function() S.trig.lvl = clamp(round((S.trig.lvl + d) * 50) / 50, -4, 4); mark("trg") end end
local function act_hoff(d) return function() S.hoff = clamp(S.hoff + d, -5, 5); mark("none") end end

local function autoset_start()
  R.as = {ph = 1, it = 0, t0 = A.now(), wait = true}
  for c = 1, 2 do
    local ch = S.ch[c]; ch.off = 0; if ch.cpl == 2 then ch.cpl = 0 end
  end
  S.run = true; S.trig.mode = "auto"
  if S.ti > 18 then S.ti = 17 end
  mark("fe"); R.d.tb = true; R.d.trg = true
end

local function gen_step(key, list, d)
  return function()
    local g = S.gen
    g[key] = clamp(g[key] + d, list[1], list[2]); mark("gen")
  end
end

local function build_widgets()
  -- permanent: tabs, run/stop, auto, status, strip
  local names = {"CH", "TRG", "MEA", "DMM", "GEN"}
  for i = 1, 5 do
    ALW[#ALW + 1] = {x = PX + (i - 1) * 62, y = GY, w = 58, h = 50,
      lab = function() return names[i], (S.page == i) and "s" or "n" end,
      act = function() S.page = i; mark("none"); R.pgsw = true end}
  end
  ALW[#ALW + 1] = {x = PX, y = 80, w = 152, h = 50,
    lab = function() if S.run then return "RUN", "g" end return "STOP", "r" end,
    act = function()
      S.run = not S.run
      if S.run then pcall(A.arm) end
      mark("none")
    end}
  ALW[#ALW + 1] = {x = PX + 156, y = 80, w = 152, h = 50,
    lab = function() if R.as then return "AUTO...", "s" end return "AUTO", "n" end,
    act = autoset_start}
  -- status line
  ALW[#ALW + 1] = {x = 0, y = 0, w = W, h = 20,
    key = function() return R.statkey end,
    paint = function(b)
      fillrect(FB, 0, 0, W, 20, col.bg)
      local x = 4
      for _, sg in ipairs(R.statseg) do x = text(FB, x, 2, sg[1], sg[2], col.bg, 1) end
    end}
  -- readout strip under the grid
  local cells = {{"Vdc", "dc", "V", 0}, {"Vpp", "vpp", "V", 120}, {"Vrms", "vrms", "V", 240}, {"Freq", "freq", "Hz", 360}}
  for _, cd in ipairs(cells) do
    ALW[#ALW + 1] = {x = GX + cd[4], y = STRIP_Y, w = 120, h = 66,
      key = function()
        local st = R.st[S.sel]
        local v = st and st[cd[2]]
        if not v then return "-" .. S.sel end
        return engs(v, cd[3], 7) .. S.sel .. (st.clip and "c" or "")
      end,
      paint = function(b)
        local st = R.st[S.sel]
        local v = st and st[cd[2]]
        local colr = (S.sel == 1) and col.c1 or col.c2
        fillrect(FB, b.x, b.y, b.w, b.h, col.bg)
        text(FB, b.x + 2, b.y, cd[1], col.dim, col.bg, 1)
        local s = v and engs(v, cd[3], 7) or "---"
        if cd[2] == "vpp" and st and st.clip then colr = col.warn end
        text(FB, b.x + 2, b.y + 20, s, colr, col.bg, 2)
      end}
  end

  -- page 1: CH
  local L = {}
  PGW[1] = L
  wbtn(L, 0, 0, 1, function() return "CH1", (S.sel == 1) and "ys" or "y" end, act_sel(1))
  wbtn(L, 1, 0, 1, function() return "CH2", (S.sel == 2) and "cs" or "c" end, act_sel(2))
  wbtn(L, 2, 0, 1, function() local ch = S.ch[S.sel]; if ch.on then return "ON", "g" end return "OFF", "n" end,
    function() local ch = S.ch[S.sel]; ch.on = not ch.on; mark("none") end)
  wbtn(L, 3, 0, 1, function() return CPLN[S.ch[S.sel].cpl], "n" end,
    function() local ch = S.ch[S.sel]; ch.cpl = (ch.cpl + 1) % 3; mark("fe") end)
  wbtn(L, 0, 1, 1, function() return "V-", "n" end, act_ri(-1), {rep = true})
  wbtn(L, 1, 1, 2, function() return vlabel(S.sel) .. "/d", (S.sel == 1) and "dy" or "dc" end, nil)
  wbtn(L, 3, 1, 1, function() return "V+", "n" end, act_ri(1), {rep = true})
  wbtn(L, 0, 2, 1, function() return "POS-", "n" end, act_off(-0.1), {rep = true})
  wbtn(L, 1, 2, 2, function() return sfmt("pos %+.1fd", S.ch[S.sel].off), "dd" end, nil)
  wbtn(L, 3, 2, 1, function() return "POS+", "n" end, act_off(0.1), {rep = true})
  wbtn(L, 0, 3, 1, function() return "x" .. S.ch[S.sel].probe, "n" end,
    function() local ch = S.ch[S.sel]; ch.probe = (ch.probe == 1) and 10 or 1; mark("none") end)
  wbtn(L, 1, 3, 1, function() return S.ch[S.sel].bw and "BW20" or "FULL", "n" end,
    function() local ch = S.ch[S.sel]; ch.bw = not ch.bw; mark("fe") end)
  wbtn(L, 2, 3, 1, function() return "ZERO", "n" end,
    function()
      local st = R.st[S.sel]
      if st then
        local ch = S.ch[S.sel]
        S.zadj[S.sel][ch.ri] = clamp(st.mean - R.zero0[S.sel], -40, 40)
        R.zero[S.sel] = R.zero0[S.sel] + S.zadj[S.sel][ch.ri]
        mark("none")
      end
    end)
  wbtn(L, 3, 3, 1, function() return "CTR", "n" end,
    function() S.ch[S.sel].off = 0; mark("fe") end)
  wbtn(L, 0, 4, 4, function()
      local ch = S.ch[S.sel]
      return sfmt("CH%d zero adj %+.1f codes", S.sel, S.zadj[S.sel][ch.ri] or 0), "dd" end, nil)

  -- page 2: TRIG
  L = {}
  PGW[2] = L
  wbtn(L, 0, 0, 1, function() return "T-", "n" end, act_ti(-1), {rep = true})
  wbtn(L, 1, 0, 2, function() return tlabel() .. "/d", "d" end, nil)
  wbtn(L, 3, 0, 1, function() return "T+", "n" end, act_ti(1), {rep = true})
  wbtn(L, 0, 1, 1, function() return S.trig.src == 0 and "SRC1" or "SRC2", S.trig.src == 0 and "y" or "c" end,
    function() S.trig.src = 1 - S.trig.src; mark("trg") end)
  wbtn(L, 1, 1, 1, function() return S.trig.slope == "rise" and "RISE" or "FALL", "n" end,
    function() S.trig.slope = (S.trig.slope == "rise") and "fall" or "rise"; mark("trg") end)
  wbtn(L, 2, 1, 2, function() return MODEN[S.trig.mode], "n" end,
    function()
      local m = S.trig.mode
      S.trig.mode = (m == "auto") and "normal" or ((m == "normal") and "single" or "auto")
      mark("trg")
    end)
  wbtn(L, 0, 2, 1, function() return "LVL-", "n" end, act_lvl(-0.1), {rep = true})
  wbtn(L, 1, 2, 2, function()
      local t = S.trig
      local ch = S.ch[t.src + 1]
      local v = (trig_code() - R.zero[t.src + 1]) / CPD * VR[ch.ri][1] * ch.probe
      return engs(v, "V", 9), "d" end, nil)
  wbtn(L, 3, 2, 1, function() return "LVL+", "n" end, act_lvl(0.1), {rep = true})
  wbtn(L, 0, 3, 1, function() return "H-", "n" end, act_hoff(-0.5), {rep = true})
  wbtn(L, 1, 3, 2, function() return sfmt("H %+.1fd", S.hoff), "dd" end, nil)
  wbtn(L, 3, 3, 1, function() return "H+", "n" end, act_hoff(0.5), {rep = true})
  wbtn(L, 0, 4, 1, function() return "FORCE", "n" end,
    function() pcall(run_ops, {{"W", 0x2F, 0x80}, {"W", 0x2F, 0}}); pcall(A.arm) end)
  wbtn(L, 1, 4, 1, function() return "LVL50", "n" end,
    function()
      local st = R.st[S.trig.src + 1]
      if st then S.trig.lvl = clamp(round(((st.fmn + st.fmx) / 2 - 128) / CPD * 50) / 50, -4, 4); mark("trg") end
    end)
  wbtn(L, 2, 4, 1, function() return "H=0", "n" end, function() S.hoff = 0; mark("none") end)
  wbtn(L, 3, 4, 1, function() return "ARM", "n" end,
    function() S.run = true; pcall(A.arm); mark("none") end)

  -- page 3: MEAS (cells)
  L = {}
  PGW[3] = L
  local mc = {{"Vdc", "dc", "V"}, {"Vpp", "vpp", "V"}, {"Vrms", "vrms", "V"}, {"Freq", "freq", "Hz"},
              {"Vmax", "vmax", "V"}, {"Vmin", "vmin", "V"}, {"Period", "per", "s"}, {"HW cnt", "hw", "Hz"}}
  for i, cd in ipairs(mc) do
    local c = ((i - 1) % 2) * 2
    local r = floor((i - 1) / 2)
    local b = wbtn(L, c, r, 2, nil, nil)
    b.key = function()
      local st = R.st[S.sel]
      local v = (cd[2] == "hw") and R.hwf[S.sel] or (st and st[cd[2]])
      if not v then return "-" .. S.sel end
      local s, u = engd(v, cd[3], 5)
      return s .. u .. S.sel
    end
    b.paint = function(b2)
      local st = R.st[S.sel]
      local v = (cd[2] == "hw") and R.hwf[S.sel] or (st and st[cd[2]])
      local colr = (S.sel == 1) and col.c1 or col.c2
      fillrect(FB, b2.x, b2.y, b2.w, b2.h, col.panel2)
      text(FB, b2.x + 4, b2.y + 1, cd[1], col.dim, col.panel2, 1)
      local s, u = "---", ""
      if v then s, u = engd(v, cd[3], 5) end
      drawnum(FB, b2.x + 4, b2.y + 18, s, 5, 13, 30, 4, colr, col.segoff, col.panel2)
      text(FB, b2.x + 4 + 5 * 21 + 4, b2.y + 32, u, col.txt, col.panel2, 1)
    end
  end
  wbtn(L, 0, 4, 2, function() return "CH1", (S.sel == 1) and "ys" or "y" end, act_sel(1))
  wbtn(L, 2, 4, 2, function() return "CH2", (S.sel == 2) and "cs" or "c" end, act_sel(2))

  -- page 4: DMM
  L = {}
  PGW[4] = L
  local big = wbtn(L, 0, 0, 4, nil, nil)
  big.h = 108
  big.key = function()
    local d = R.dmm
    if not d then return "none" end
    return d.val .. d.unit .. d.mode
  end
  big.paint = function(b)
    local d = R.dmm
    fillrect(FB, b.x, b.y, b.w, b.h, col.panel2)
    local s = d and d.val or "----"
    drawnum(FB, b.x + 6, b.y + 8, s, 5, 28, 64, 7, col.txt, col.segoff, col.panel2)
    text(FB, b.x + 6 + 5 * 42 + 6, b.y + 40, d and d.unit or "", col.txt, col.panel2, 2)
    text(FB, b.x + 6, b.y + 80, d and d.mode or "no data from DMM", col.dim, col.panel2, 2)
  end
  local hx = wbtn(L, 0, 2, 4, nil, nil)
  hx.h = 24
  hx.key = function() return R.dmm and R.dmm.hex or "" end
  hx.paint = function(b)
    fillrect(FB, b.x, b.y, b.w, b.h, col.bg)
    text(FB, b.x, b.y + 4, "raw " .. (R.dmm and R.dmm.hex or "-"), col.dim, col.bg, 1)
  end
  hx.y = PY0 + 112
  wbtn(L, 0, 3, 1, function() return "FN-", "n" end,
    function() S.dmm.fn = (S.dmm.fn + 11) % 12; dmm_write(S.dmm.fn); mark("none") end)
  wbtn(L, 1, 3, 2, function() return "fn code " .. S.dmm.fn, "dd" end, nil)
  wbtn(L, 3, 3, 1, function() return "FN+", "n" end,
    function() S.dmm.fn = (S.dmm.fn + 1) % 12; dmm_write(S.dmm.fn); mark("none") end)
  wbtn(L, 0, 4, 2, function() return "ENABLE", "n" end, function() dmm_write(0x0C) end)

  -- page 5: GEN
  L = {}
  PGW[5] = L
  wbtn(L, 0, 0, 2, function() return S.gen.on and "GEN ON" or "GEN OFF", S.gen.on and "g" or "n" end,
    function() S.gen.on = not S.gen.on; mark("gen") end)
  wbtn(L, 2, 0, 2, function() return "sine", "dd" end, nil)
  wbtn(L, 0, 1, 1, function() return "F-", "n" end, gen_step("fi", {1, #P.GF}, -1), {rep = true})
  wbtn(L, 1, 1, 2, function() return lab(P.GF[S.gen.fi], "Hz"), "d" end, nil)
  wbtn(L, 3, 1, 1, function() return "F+", "n" end, gen_step("fi", {1, #P.GF}, 1), {rep = true})
  wbtn(L, 0, 2, 1, function() return "AMP-", "n" end, gen_step("amp", {0.05, 3.5}, -0.05), {rep = true})
  wbtn(L, 1, 2, 2, function() return sfmt("amp %.2fV", S.gen.amp), "d" end, nil)
  wbtn(L, 3, 2, 1, function() return "AMP+", "n" end, gen_step("amp", {0.05, 3.5}, 0.05), {rep = true})
  wbtn(L, 0, 3, 1, function() return "OFS-", "n" end, gen_step("off", {-3, 3}, -0.1), {rep = true})
  wbtn(L, 1, 3, 2, function() return sfmt("ofs %+.1fV", S.gen.off), "d" end, nil)
  wbtn(L, 3, 3, 1, function() return "OFS+", "n" end, gen_step("off", {-3, 3}, 0.1), {rep = true})
  wbtn(L, 0, 4, 4, function() return "DDS regs UNVERIFIED", "dd" end, nil)
end

local function set_page()
  fillrect(FB, PX, PY0, PW, H - PY0, col.bg)
  local wl = {}
  for _, b in ipairs(ALW) do wl[#wl + 1] = b; b.last = nil end
  for _, b in ipairs(PGW[S.page]) do wl[#wl + 1] = b; b.last = nil end
  R.wl = wl; R.wi = 1; R.wdirty = true; R.pgsw = false
end

-- status line text
local function status_update(tm)
  local parts = {}
  local function add(s, c) parts[#parts + 1] = {s, c} end
  for c = 1, 2 do
    local ch = S.ch[c]
    if ch.on then
      add(sfmt("%d:%s %s  ", c, vlabel(c), CPLN[ch.cpl]), c == 1 and col.c1 or col.c2)
    else add(sfmt("%d:off  ", c), col.dim) end
  end
  add(tlabel() .. "/d  ", col.txt)
  add(lab(R.sr or 1000, "S/s") .. "  ", col.dim)
  local ts
  if not S.run then ts = "Stop"
  elseif R.gotf and tm - R.gotf < 0.5 + 2 * 10 * R.ftd then ts = (R.fflags == 1) and "Trig'd" or "Auto"
  else ts = "Wait" end
  add(ts .. "  ", (ts == "Trig'd") and col.txt or col.warn)
  add(sfmt("%dfps  ", round(R.fps)), col.dim)
  if R.hostact then add("USB", col.warn) end
  local k = {}
  for i, sg in ipairs(parts) do k[i] = sg[1] .. sg[2] end
  R.statseg = parts; R.statkey = table.concat(k)
end

-- ---------------------------------------------------------------- touch
local function tmap(rx, ry)
  local u, v, du, dv = rx, ry, CFG.tmaxx, CFG.tmaxy
  if CFG.tswap then u, v, du, dv = ry, rx, CFG.tmaxy, CFG.tmaxx end
  local x, y = u * W / du, v * H / dv
  if CFG.tflipx then x = W - 1 - x end
  if CFG.tflipy then y = H - 1 - y end
  return clamp(floor(x), 0, W - 1), clamp(floor(y), 0, H - 1)
end

local function hit(x, y)
  local wl = R.wl
  if not wl then return nil end
  for i = 1, #wl do
    local b = wl[i]
    if b.act and x >= b.x and x < b.x + b.w and y >= b.y and y < b.y + b.h then return b end
  end
end

local function on_press(x, y, tm)
  local b = hit(x, y)
  if b then
    b.act(b, x, y)
    R.wdirty = true
    if b.rep then R.rep = b; R.rept = tm + 0.4 end
    R.lastpress = b
    return
  end
  if x >= GX and x < GX + GW and y >= GY and y < GY + GH then
    local gx = x - GX
    if gx < 56 then R.drag = "off" elseif gx > GW - 56 then R.drag = "lvl"
    else R.drag = "hpos"; R.dsx = x; R.dh0 = S.hoff end
  end
end

local function on_drag(x, y)
  local d = R.drag
  if d == "off" then
    S.ch[S.sel].off = (GY + YC - y) / DIVPX; limitoff(S.sel); mark("fe")
  elseif d == "lvl" then
    S.trig.lvl = clamp(round((GY + YC - y) / DIVPX * 50) / 50, -4, 4); mark("trg")
  elseif d == "hpos" then
    S.hoff = clamp(round((R.dh0 + (x - R.dsx) / DIVPX) * 10) / 10, -5, 5); mark("none")
  end
end

local function touch_event(ty, code, v, tm)
  local T = R.T
  if ty == 3 then
    if code == 0x2f then T.slot = v
    elseif (T.slot or 0) ~= 0 then return
    elseif code == 0x35 or code == 0 then T.rx = v; T.mv = true
    elseif code == 0x36 or code == 1 then T.ry = v; T.mv = true
    elseif code == 0x39 then T.down = (v >= 0); T.ch = true end
  elseif ty == 1 and code == 0x14a then T.down = (v ~= 0); T.ch = true
  elseif ty == 0 and code == 0 then
    if T.rx and T.ry then
      local x, y = tmap(T.rx, T.ry)
      if T.down and not T.was then T.was = true; on_press(x, y, tm)
      elseif T.down and T.was and T.mv then on_drag(x, y)
      elseif not T.down and T.was then T.was = false; R.drag = nil; R.rep = nil end
    elseif not T.down then T.was = false; R.drag = nil; R.rep = nil end
    T.mv = false; T.ch = false
  end
end

local function open_touch()
  if A.ui_events then return end
  local fd = C.open(CFG.touch, 0x800)
  if fd < 0 then return end
  R.tfd = fd; R.evb = ffi.new("struct ui_ev[16]")
  local ai = ffi.new("int32_t[6]")
  for _, pr in ipairs({{0x35, "x"}, {0, "x"}}) do
    if C.ioctl(fd, 0x80184540 + pr[1], ai) == 0 and ai[2] > 0 then CFG.tmaxx = ai[2] + 1; break end
  end
  for _, pr in ipairs({{0x36, "y"}, {1, "y"}}) do
    if C.ioctl(fd, 0x80184540 + pr[1], ai) == 0 and ai[2] > 0 then CFG.tmaxy = ai[2] + 1; break end
  end
end

local function poll_touch(tm)
  R.tpoll = tm
  local did = false
  if A.ui_events then
    local evs = A.ui_events()
    if evs then for i = 1, #evs do touch_event(evs[i][1], evs[i][2], evs[i][3], tm); did = true end end
  elseif R.tfd then
    local n = C.read(R.tfd, R.evb, ffi.sizeof(R.evb))
    if n and n > 0 then
      local sz = ffi.sizeof("struct ui_ev")
      for i = 0, floor(n / sz) - 1 do
        local e = R.evb[i]
        touch_event(e.type, e.code, e.value, tm); did = true
      end
    end
  end
  if R.rep and tm >= R.rept then
    R.rept = tm + 0.12
    R.rep.act(R.rep); R.wdirty = true; did = true
  end
  return did
end

-- ---------------------------------------------------------------- autoset (port of scoped.autoset)
local function as_finish()
  local t = S.trig
  local best, pp = 1, -1
  for c = 1, 2 do
    local st = R.st[c]
    if S.ch[c].on and st and st.fmx - st.fmn > pp then pp = st.fmx - st.fmn; best = c end
  end
  local st = R.st[best]
  t.src = best - 1; t.mode = "auto"
  if st then t.lvl = clamp(round(((st.fmn + st.fmx) / 2 - 128) / CPD * 50) / 50, -4, 4) end
  S.sel = best
  R.as = nil
  mark("trg")
end

local function autoset_frame(tm)
  local as = R.as
  if tm - as.t0 > 30 then R.as = nil; return end
  if as.ph == 1 then
    local changed = false
    for c = 1, 2 do
      local ch, st = S.ch[c], R.st[c]
      if ch.on and st then
        local new = ch.ri
        if st.mn <= 0 or st.mx >= 255 then new = min(ch.ri + 2, NVR)
        else
          local k = VR[ch.ri][1] / CPD
          local vmax, vmin = (st.mx - R.zero[c]) * k, (st.mn - R.zero[c]) * k
          local need = max((vmax - vmin) / 6, max(abs(vmax), abs(vmin)) / 3.8)
          new = NVR
          for j = 1, NVR do if VR[j][1] >= need then new = j; break end end
        end
        if new ~= ch.ri then ch.ri = new; changed = true; limitoff(c) end
      end
    end
    as.it = as.it + 1
    if changed and as.it < 6 then mark("fe"); return end
    as.ph = 2; as.it = 0
  end
  -- horizontal
  local src, pp = 1, -1
  for c = 1, 2 do
    local st = R.st[c]
    if S.ch[c].on and st and st.fmx - st.fmn > pp then pp = st.fmx - st.fmn; src = c end
  end
  local st = R.st[src]
  if not st or pp < 6 then as_finish(); return end
  local new = S.ti
  if st.per then
    local want = st.per * 3 / 10
    new = #TD
    for j = 1, #TD do if TD[j] >= want * 0.999 then new = j; break end end
    for j = 1, #TD do if TD[j] >= 0.0499 then new = min(new, j); break end end
  elseif TD[S.ti] < 0.05 then new = min(S.ti + 3, #TD)
  else as_finish(); return end
  as.it = as.it + 1
  if new == S.ti or as.it >= 6 then as_finish(); return end
  S.ti = new; mark("tb")
end

-- ---------------------------------------------------------------- pipeline
local function counter_job(tm)
  R.cpoll = tm
  if not P.FEATURE.counter then return end
  if not R.cnt_init then R.cnt_init = true; pcall(run_ops, P.counter_gate_ops(100)) end
  for c = 1, 2 do
    local r = P.COUNTER_REG[c]
    local ok, lo = pcall(A.rreg, r)
    local ok2, hi = pcall(A.rreg, r + 1)
    if ok and ok2 then R.hwf[c] = (lo + hi * 65536) / 0.1 end
  end
  R.wdirty = true
end

local function pipeline(tm)
  local ph = R.ph
  if ph == 1 then
    ffi.copy(WK.b, BG.b, WK.st * GH)
    draw_trace(1)
    R.ph = 2
  elseif ph == 2 then
    draw_trace(2); R.ph = 3
  elseif ph == 3 then
    draw_overlay(); R.ph = 4
  elseif ph == 4 then blit(0, 128); R.ph = 5
  elseif ph == 5 then blit(128, 256); R.ph = 6
  elseif ph == 6 then
    blit(256, GH)
    R.ph = R.newf and 7 or 0
  elseif ph == 7 then
    R.newf = false
    if R.as then calc_stats(1); calc_stats(2) else calc_stats(S.sel) end
    if R.as then autoset_frame(tm) end
    R.nf = R.nf + 1
    R.fcnt = (R.fcnt or 0) + 1
    if tm - (R.fpst or tm) >= 1 then R.fps = R.fcnt / (tm - R.fpst); R.fcnt = 0; R.fpst = tm end
    R.fpst = R.fpst or tm
    R.wdirty = true
    R.ph = 0
  end
end

local function try_grab(tm)
  local ST = A.st
  R.hostact = (tm - ST.tf) <= 1.0
  if R.hostact or not S.run then return false end
  if tm - (R.lgrab or 0) < 0.004 then return false end
  R.lgrab = tm
  if not A.grab() then return false end
  local N = ST.N
  if N > CFG.nmaxui then N = CFG.nmaxui end
  R.fN = N
  ffi.copy(R.fr, ST.out + 16, 2 * N)
  R.fflags = ST.flags; R.fsr = R.sr or 1000; R.ftd = TD[S.ti]
  R.gotf = tm; R.newf = true; R.ph = 1
  if S.trig.mode == "single" and R.fflags == 1 then S.run = false; mark("none") end
  return true
end

-- ---------------------------------------------------------------- init / step
function M.init(api)
  A = api
  local f = open_fb()
  setup_gfx(f)
  setup_colors()
  init_font()
  build_lut()
  build_bg()
  load_settings()
  R.fr = ffi.new("uint8_t[?]", 2 * CFG.nmaxui)
  R.hwf = {}
  pcall(P.load_cali, CFG.cali_path)
  pcall(open_touch)
  pcall(open_dmm)
  local ok, v = pcall(A.rreg, 0x2C); if ok then R.reg2c = v end
  ok, v = pcall(A.rreg, 0x50); if ok then R.r50 = v end
  fillrect(FB, 0, 0, W, H, col.bg)
  R.statseg = {}; R.statkey = ""
  build_widgets()
  pcall(apply_fe); pcall(A.pet)
  pcall(apply_tb); pcall(apply_trg); pcall(A.arm)
  status_update(A.now())
  set_page()
  R.ph = 1; R.fN = 0
  R.lsave = A.now()
  R.up = true
  return true
end

function M.step(api, t)
  if not R.up then return false end
  local tm = t or A.now()
  local did = false
  if tm - (R.tpoll or 0) >= 0.006 then did = poll_touch(tm) or did end
  if R.pgsw then set_page(); did = true end
  if apply_dirty(tm) then did = true end
  if R.ph > 0 then
    pipeline(tm); did = true
  else
    try_grab(tm)
    if R.ph == 0 and R.redraw then R.redraw = false; R.ph = 1; did = true
    elseif R.ph > 0 then did = true end
  end
  if R.ph == 0 or R.step_i == 1 then
    -- background jobs when the pipeline is not mid-frame
    if tm - (R.stt or 0) >= 0.25 then R.stt = tm; R.wdirty = true end
    if R.wdirty then
      status_update(tm)
      local wl = R.wl
      local deadline = A.now() + 0.010
      local i = R.wi
      while i <= #wl do
        local b = wl[i]
        local k, l, sty
        if b.key then k = b.key() else l, sty = b.lab(); k = l .. "|" .. sty end
        if k ~= b.last then
          b.last = k
          if b.paint then b.paint(b) else paint_btn(b, l, sty) end
          did = true
          if A.now() > deadline then i = i + 1; break end
        end
        i = i + 1
      end
      if i > #wl then R.wi = 1; R.wdirty = false else R.wi = i end
    end
    if P.FEATURE.dmm and tm - (R.dpoll or 0) >= 0.05 and (R.dfd or A.dmm_read) then dmm_poll(tm) end
    if S.page == 3 and tm - (R.cpoll or 0) >= 0.5 then counter_job(tm) end
    if R.save and tm - R.lsave >= CFG.save_every then
      R.save = false; R.lsave = tm; save_settings()
    end
  end
  R.step_i = ((R.step_i or 0) + 1) % 3
  return did
end

M.S = function() return S end
M.R = R
M.P = P
return M
