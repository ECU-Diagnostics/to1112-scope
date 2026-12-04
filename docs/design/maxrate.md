# Max rate / deep memory (phoenix RE)

Sources: phoenix dso_acq_control (re/acqctl.c), FUN_00185428 @0x185428, spi_adc_* @0x1a1f94.., read path dso_acq_read @0x18ed4c. Code: server/maxrate.py (+ test_maxrate.py).

## 1. Rate limits (VERIFIED, literal pools of dso_acq_control)
Class from FPGA reg 0x0C (fpga_init @0x19f760): bit13 = high class. TO1112 boot log: is_high=0 -> LOW.

| nch | low class max | high class max |
|-----|---------------|----------------|
| 1   | 250 MSa/s     | 1 GSa/s        |
| 2   | 125 MSa/s     | 500 MSa/s      |
| 3-4 | 62.5 MSa/s    | 250 MSa/s      |

Depth > 20000 (0x4e20) caps everything to the low-class column. Total ADC throughput is a constant 250 MSa/s in the low class. So 500 MSa/s is NOT reachable on this unit by phoenix logic: 1ch gives 250 MSa/s, a 2x gain over today's 125. The datasheet 500 needs the high-class bitstream/clock (unknown if reg writes can force it; not recommended).

## 2. Register sequence (phoenix order)
- ADC (via reg 0x7A sel 8, daemon "A rr vvvv"): reg 0x31 = 0x0001 (1ch) / 0x0102 (2ch) / 0x0204 (4ch). VERIFIED mechanism (set_clk_div edits shadow bits 8-9, set_chn_num @ jump table 0x185638 writes low bits 1/2/4), values HYPOTHESIS (assume init shadow 0x0001). Then 100 ms wait, then reg 0x3A/0x3B input select per slot (1ch: modes 11-14 = CH1..CH4; values not decoded: HYPOTHESIS to leave as init).
- reg0 (fpga_write_16bit_mask): channel enables CH1 0x04, CH2 0x08, CH3 0x10, CH4 0x20; bits[1:0] code: 1ch: E=1G 0, 500M 1, 250M 2, <250M 3; 2ch: 500M 0, 250M 1, <250M 2; 4ch: 250M 0, else 1. VERIFIED. Low class: 1ch@250 -> 2, 2ch -> 2.
- reg2 u32 = 250e6/E if E<=125e6, else 0. VERIFIED. (1ch 250 MSa/s => reg2 = 0.)
- reg 0x0D u48 = 125e6*(half+16)/E, reg 0x10 u48 = 125e6*half/E, half=(depth+32)/2. VERIFIED (4000 -> 2032/2016).
- reg 0x7D = extract factor: smallest divisor f>=2 of depth+32 with (depth+32)/f <= 4000, else 1. VERIFIED (cal_extract_factor @0x188d60).
- reg1 low byte: 0x00 normal/average, 0x55 peak detect, 0xAA type 3 (set_type @0x188cbc). High bits depend on M/E ratio and nch (bits 8-9: 1ch 0, 2ch 0x100, 3-4ch 0x200; bits 13-15 by ratio); meaning unknown, maxrate.py does NOT touch them: HYPOTHESIS. For 1ch use read-modify-write.
- reg 0x2C: bit0 trigger mode, bits1-2 acq mode (roll 01, scan 10), bits5-6 mem-use (0x20 if depth > 0x14000). reg 0x7F sample clk: 0xF0F0 default.
- Trigger level regs depend on dso_acq_get_adc_chn_mode (1ch modes 11-14 vs 2ch mode 5): trigger.py must be checked for 1ch.

## 3. Read layout
Opcodes (fpga_read_data_with_invalid @0x19f8b0): 0xA1 ring (mode 0), 0xA2, 0xA3 psram/compress, 0xA4, 0xA5, 0xA7 (depth==20000 exactly). Software issues 4000-byte reads at base + chunk*4000 + lane, lane = index among ENABLED channels, so with one channel lane 0 (VERIFIED in dso_acq_read). No software de-interleave: FPGA believed to store in time order (HYPOTHESIS). Ring 0x14000 addresses, trigpos = reg0E<<3 (as today).

## 4. Memory depth
On-chip ring: up to ~20000 points per channel via 0x7D extract + chunked 4000-byte reads (HYPOTHESIS that FPGA decimation by 0x7D keeps ring fixed). Deep (>20000) uses PSRAM: pointers reg 0x12/0x10, size 0x800000, reg0 bit 0x100, reg 0x2C bits5-6; needs PSRAM in the loaded TWO_CHN bitstream (check R 0D bit 15). Not planned in code.

## 5. Peak detect / average
Peak: reg1 low = 0x55; compress path fpga_start_compress @0x1a0f18 (W 7E 07F8), done = reg0D bit5, read via 0xA5 (len 0) then 0xA3; samples believed min/max pairs (HYPOTHESIS). Average is software only.

## 6. SPI speed
VERIFIED: spi_read_hw/spi_write_hw use speed_hz 0x1312d00 = 20 MHz (ioctl 0x40206b00). Same as ours: no gain.

## 7. Update-rate limits (unresolved)
Not RE'd: arm/poll loop, USB-TMC frame. Known: 4096-byte spidev chunk, N cap 5000 (usb_tmc hang).

## 8. Proposed edits (not done)
hwmap/scoped: call maxrate.set_mode for 1ch; read only lane 0; trigger.py write 1ch-mode regs; reg1 high bits RMW.

## 9. Hardware test (in order)
1. `R 0c` -> bit13 (0x2000) must be 0, bit15 = four-channel. `R 0d` bit15 = PSRAM.
2. 2ch baseline: apply set_mode(2,125e6) ops, `F?` as today.
3. 1ch: ops of set_mode(1,250e6,4000): A 31 0001; W 00 0006 (use R 00 first, keep other bits); W 02 0000/W 03 0000; W 7d 0001; W 0d 03f8..; read CH1 only. Expect a 4000-pt sine at 250 MSa/s (period in samples halves vs 125). If garbage/doubled samples, ADC 0x31 value or FPGA mode is wrong; restore with 2ch ops.
4. Depth 8000: W 7d 0004 plus windows; expect 2 chunks.
