local ffi = require("ffi"); local bit = require("bit")
ffi.cdef[[
int open(const char*,int); int close(int); int ioctl(int,unsigned long,void*);
int usleep(unsigned);
struct spi_xfer { uint64_t tx,rx; uint32_t len,speed; uint16_t delay; uint8_t bits,cs_change,txn,rxn; uint16_t pad; };
]]
local SPI=0x40206b00
local band,rshift,lshift=bit.band,bit.rshift,bit.lshift
local function wf(p,s) local f=io.open(p,"w"); if f then f:write(s); f:close() end end
wf("/sys/class/gpio/export","135"); wf("/sys/class/gpio/gpio135/direction","out")
local csf=assert(io.open("/sys/class/gpio/gpio135/value","w"))
local function cs(v) csf:write(v); csf:flush() end
local fd=ffi.C.open("/dev/spidev1.0",2); assert(fd>=0,"spidev")
local function ptr(b) return tonumber(ffi.cast("intptr_t",b)) end
local tx=ffi.new("uint8_t[4096]"); local xfer=ffi.new("struct spi_xfer[1]")
local function xfr(rx,n)
  xfer[0].tx=ptr(tx); xfer[0].rx=ptr(rx); xfer[0].len=n; xfer[0].speed=20000000; xfer[0].bits=8
  cs("0"); local r=ffi.C.ioctl(fd,SPI,xfer); cs("1"); return r
end
local r4=ffi.new("uint8_t[8]")
local function rreg(reg)            -- phoenix fpga_read_u16bit: [A0, reg<<2,0,0], val=rx[2..3]
  ffi.fill(tx,8,0); tx[0]=0xA0; tx[1]=band(lshift(reg,2),0xff); xfr(r4,4)
  return r4[2]+r4[3]*256
end
local function wreg(reg,val)        -- phoenix fpga_write_u16bit: [A8, reg, hi, lo]
  ffi.fill(tx,8,0); tx[0]=0xA8; tx[1]=reg; tx[2]=band(rshift(val,8),0xff); tx[3]=band(val,0xff); xfr(r4,4)
end
local N=4000
local function bulk(addr,rx)
  ffi.fill(tx,N+16,0)
  tx[0]=0xA1; tx[1]=band(rshift(addr,16),0xff); tx[2]=band(rshift(addr,8),0xff); tx[3]=band(addr,0xff)
  return xfr(rx,N+16)
end
-- TMCD2: команды по /dev/usb_tmc (строка от хоста), на каждую — ответ:
--   F?            -> 8000 байт кадра (CH1 4000 + CH2 4000)
--   W rr vvvv     -> запись регистра FPGA (hex), ответ "OK"
--   R rr          -> чтение регистра FPGA, ответ "vvvv"
--   S vvvvvvvv    -> слово сдвигового регистра 595 (реле/аттенюатор), ответ "OK"
--   A rr vvvv     -> регистр АЦП через FPGA, ответ "OK"
--   Q             -> выход
ffi.cdef[[int read(int,void*,int); int write(int,const void*,int);]]
local tmc=ffi.C.open("/dev/usb_tmc",2); assert(tmc>=0,"usb_tmc")
local wd=ffi.C.open("/dev/watchdog",1)
local function pet() if wd>=0 then ffi.C.write(wd,"k",1) end end
local b=ffi.new("uint8_t[4112]"); local out=ffi.new("uint8_t[8000]"); local req=ffi.new("uint8_t[1024]")
local function now() local f=io.open("/proc/uptime"); local t=f:read("*n"); f:close(); return t end
local function raw8(b0,b1,b2,b3,b4,b5,b6,b7)   -- 8-байтная посылка в FPGA (как fpga_write_spi_*_data)
  ffi.fill(tx,8,0); tx[0]=b0;tx[1]=b1;tx[2]=b2;tx[3]=b3;tx[4]=b4;tx[5]=b5;tx[6]=b6;tx[7]=b7; xfr(r4,8)
end
local function w595(v)   -- fpga_write_spi_595_data
  raw8(0xA8,0x7A,band(rshift(v,8),0xff),band(v,0xff),band(rshift(v,24),0xff),band(rshift(v,16),0xff),0,1)
end
local function wadc(reg,val)  -- fpga_write_spi_adc_data((reg<<16|val)<<8)
  raw8(0xA8,0x7A,band(val,0xff),0,band(reg,0xff),band(rshift(val,8),0xff),0,8)
end
local function reply(s) ffi.C.write(tmc,s,#s) end
local function frame()
  wreg(0x7e,0x07f8)
  local st=rreg(0xd); local t0=now(); local k=0
  while band(st,2)==0 do
    k=k+1; if k%256==0 then pet(); if now()-t0>12 then break end end
    st=rreg(0xd)
  end
  local tp=lshift(rreg(0xe),3)
  local start=tp-N/2; if start<0 then start=start+0x14000 end
  bulk(start,b); ffi.copy(out,b+16,N)
  bulk(start+1,b); ffi.copy(out+N,b+16,N)
  ffi.C.write(tmc,out,2*N)
end
print("TMCD2_READY"); io.flush()
while true do
  pet()
  local n=ffi.C.read(tmc,req,1024)
  if n>0 then
    local s=ffi.string(req,n)
    local c=s:sub(1,1)
    if c=="F" then frame()
    elseif c=="W" then local r,v=s:match("W%s+(%x+)%s+(%x+)"); wreg(tonumber(r,16),tonumber(v,16)); reply("OK")
    elseif c=="R" then local r=s:match("R%s+(%x+)"); reply(string.format("%04X",rreg(tonumber(r,16))))
    elseif c=="S" then local v=s:match("S%s+(%x+)"); w595(tonumber(v,16)); reply("OK")
    elseif c=="A" then local r,v=s:match("A%s+(%x+)%s+(%x+)"); wadc(tonumber(r,16),tonumber(v,16)); reply("OK")
    elseif c=="Q" then reply("BYE"); break   -- выход (Ctrl-C JIT-цикл не прерывает!)
    else reply("ERR") end
  else ffi.C.usleep(300) end
end
print("TMCD2_EXIT")
