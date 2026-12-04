// 8-channel logic analyzer: ESP32-S3 LCD_CAM (camera input, 8-bit) + GDMA -> PSRAM ring,
// served over the SUMP / OLS protocol (PulseView "Openbench Logic Sniffer & SUMP compatibles").
//
// Principle
//  * Sample clock: LEDC generates it on LA_CLK_PIN; that pad is read back through the GPIO
//    matrix into the camera PCLK input.  The camera DE/HSYNC inputs are tied to constant 1,
//    so every PCLK rising edge latches D0..D7 into the LCD_CAM async FIFO -> GDMA -> PSRAM.
//  * The DMA writes a descriptor RING (owner check off, no write-back): the capture is gapless.
//    An ISR counts finished descriptors (4032 bytes each); a task scans the finished chunks for
//    the trigger pattern (software trigger: (sample & mask) == value) while DMA keeps running.
//  * After trigger + post-trigger samples the DMA is stopped and the window
//    [trig-pre, trig-pre+read) is sent to the host newest-sample-first (SUMP convention).
//
// SUMP commands implemented: 00 reset, 01 run, 02 id, 04 metadata, 11/13 xon/xoff (ignored),
// 80 divisor, 81 counts, 82 flags (channel groups), C0/C1/C2 trigger stage 0 mask/value/config.
// Extension (non-standard, for >256K-sample captures from custom scripts, see tools/la_dump.py):
//   90 <u32 LE>  read count in samples, 91 <u32 LE> post-trigger samples (override 81 when set).
#include "la.h"
#include "config.h"
#include <driver/gpio.h>
#include <driver/ledc.h>
#include <esp_heap_caps.h>
#include <esp_rom_gpio.h>
#include <esp_private/gdma.h>
#include <esp_private/periph_ctrl.h>
#include <esp_cache.h>
#include <hal/dma_types.h>
#include <soc/gpio_sig_map.h>
#include <soc/lcd_cam_struct.h>
#include <soc/lcd_cam_reg.h>
#include <soc/periph_defs.h>

#define CHUNK 4032u               // bytes per DMA descriptor (63 * 64: burst/cache-line friendly)
#define SUMP_CLOCK 100000000UL    // SUMP divisor base clock (sigrok/OLS assume 100 MHz)

static USBCDC *P;
static uint8_t *ring = nullptr;
static uint32_t nDesc = 0, ringBytes = 0;
static dma_descriptor_t *desc = nullptr;
static gdma_channel_handle_t rxChan = nullptr;
static volatile uint32_t descDone;      // incremented by ISR for every finished descriptor

// SUMP state
static uint32_t divisor = 4;            // 20 MS/s
static uint32_t readCnt = 4096, delayCnt = 2048;   // in samples
static uint8_t flags = 0;
static uint32_t trigMask = 0, trigVal = 0, trigCfg = 0;
static bool extCounts = false;

static const int dataPins[8] = {LA_D0, LA_D1, LA_D2, LA_D3, LA_D4, LA_D5, LA_D6, LA_D7};

static bool IRAM_ATTR onRecvDone(gdma_channel_handle_t, gdma_event_data_t *, void *) {
  descDone = descDone + 1;
  return false;
}

static bool laHwInit() {
  // memory
  uint32_t want = LA_BUF_BYTES;
  while (want >= 256 * 1024 && !ring) {
    nDesc = want / CHUNK;
    ringBytes = nDesc * CHUNK;
    ring = (uint8_t *)heap_caps_aligned_alloc(64, ringBytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!ring) want /= 2;
  }
  if (!ring) return false;
  desc = (dma_descriptor_t *)heap_caps_aligned_calloc(4, nDesc, sizeof(dma_descriptor_t), MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL);
  if (!desc) return false;
  for (uint32_t i = 0; i < nDesc; i++) {
    desc[i].dw0.size = CHUNK;
    desc[i].dw0.length = 0;
    desc[i].dw0.suc_eof = 0;
    desc[i].dw0.owner = DMA_DESCRIPTOR_BUFFER_OWNER_DMA;
    desc[i].buffer = ring + i * CHUNK;
    desc[i].next = &desc[(i + 1) % nDesc];       // ring
  }
  // peripheral
  periph_module_enable(PERIPH_LCD_CAM_MODULE);
  periph_module_reset(PERIPH_LCD_CAM_MODULE);
  // GDMA RX channel
  gdma_channel_alloc_config_t ac = {};
  ac.direction = GDMA_CHANNEL_DIRECTION_RX;
  if (gdma_new_ahb_channel(&ac, &rxChan) != ESP_OK) return false;
  gdma_connect(rxChan, GDMA_MAKE_TRIGGER(GDMA_TRIG_PERIPH_CAM, 0));
  gdma_strategy_config_t st = {};
  st.owner_check = false;            // free-running ring: hardware ignores the owner bit
  st.auto_update_desc = false;
  gdma_apply_strategy(rxChan, &st);
  gdma_transfer_config_t tc = {};
  tc.max_data_burst_size = 32;
  tc.access_ext_mem = true;
  gdma_config_transfer(rxChan, &tc);
  gdma_rx_event_callbacks_t cbs = {};
  cbs.on_recv_done = onRecvDone;
  gdma_register_rx_event_callbacks(rxChan, &cbs, nullptr);
  // pins
  for (int i = 0; i < 8; i++) {
    gpio_set_direction((gpio_num_t)dataPins[i], GPIO_MODE_INPUT);
    esp_rom_gpio_connect_in_signal(dataPins[i], CAM_DATA_IN0_IDX + i, false);
  }
  esp_rom_gpio_connect_in_signal(GPIO_MATRIX_CONST_ONE_INPUT, CAM_H_ENABLE_IDX, false);
  esp_rom_gpio_connect_in_signal(GPIO_MATRIX_CONST_ONE_INPUT, CAM_H_SYNC_IDX, false);
  esp_rom_gpio_connect_in_signal(GPIO_MATRIX_CONST_ONE_INPUT, CAM_V_SYNC_IDX, false);
  return true;
}

static bool clockStart(uint32_t hz) {
  // pick LEDC duty resolution so that the divider (10.8 fixed point) is exact if possible
  const uint64_t src = 80000000ULL;
  int bestRes = 1; double bestErr = 1e18;
  for (int res = 1; res <= 14; res++) {
    double div = (double)src / ((double)hz * (double)(1u << res));
    if (div < 1.0 || div >= 1023.9) continue;
    double q = div * 256.0, err = fabs(q - floor(q + 0.5));
    if (err < bestErr) { bestErr = err; bestRes = res; if (err == 0) break; }
  }
  gpio_set_direction((gpio_num_t)LA_CLK_PIN, GPIO_MODE_INPUT_OUTPUT);
  ledc_timer_config_t tcfg = {};
  tcfg.speed_mode = LEDC_LOW_SPEED_MODE;
  tcfg.duty_resolution = (ledc_timer_bit_t)bestRes;
  tcfg.timer_num = LEDC_TIMER_3;
  tcfg.freq_hz = hz;
  tcfg.clk_cfg = LEDC_USE_APB_CLK;
  if (ledc_timer_config(&tcfg) != ESP_OK) return false;
  ledc_channel_config_t ch = {};
  ch.gpio_num = LA_CLK_PIN;
  ch.speed_mode = LEDC_LOW_SPEED_MODE;
  ch.channel = LEDC_CHANNEL_7;
  ch.timer_sel = LEDC_TIMER_3;
  ch.duty = 1u << (bestRes - 1);
  ch.hpoint = 0;
  if (ledc_channel_config(&ch) != ESP_OK) return false;
  // loop the pad back into the camera pixel clock (pad output stays active)
  esp_rom_gpio_connect_in_signal(LA_CLK_PIN, CAM_PCLK_IDX, false);
  return true;
}
static void clockStop() { ledc_stop(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_7, 0); }

static void camConfigure() {
  LCD_CAM.cam_ctrl.val = 0;
  LCD_CAM.cam_ctrl.cam_clk_sel = 3;          // PLL_F160M functional clock
  LCD_CAM.cam_ctrl.cam_clkm_div_num = 2;     // 80 MHz module clock (>= 4x max PCLK)
  LCD_CAM.cam_ctrl.cam_clkm_div_b = 0;
  LCD_CAM.cam_ctrl.cam_clkm_div_a = 0;
  LCD_CAM.cam_ctrl.cam_vs_eof_en = 0;        // EOF by byte count only (never reached in practice)
  LCD_CAM.cam_ctrl.cam_stop_en = 0;
  LCD_CAM.cam_ctrl.cam_update = 1;
  LCD_CAM.cam_ctrl1.val = 0;
  LCD_CAM.cam_ctrl1.cam_rec_data_bytelen = 0xFFFF;
  LCD_CAM.cam_ctrl1.cam_vh_de_mode_en = 1;   // DE + HSYNC controlled, VSYNC internally 1
  LCD_CAM.cam_ctrl1.cam_2byte_en = 0;        // 8-bit
  LCD_CAM.cam_ctrl1.cam_clk_inv = 0;         // sample on rising PCLK
  LCD_CAM.cam_ctrl.cam_update = 1;
}

static bool captureStart(uint32_t hz) {
  descDone = 0;
  gdma_reset(rxChan);
  camConfigure();
  LCD_CAM.cam_ctrl1.cam_reset = 1; LCD_CAM.cam_ctrl1.cam_reset = 0;
  LCD_CAM.cam_ctrl1.cam_afifo_reset = 1; LCD_CAM.cam_ctrl1.cam_afifo_reset = 0;
  gdma_start(rxChan, (intptr_t)&desc[0]);
  LCD_CAM.cam_ctrl1.cam_start = 1;
  return clockStart(hz);
}
static void captureStop() {
  clockStop();
  LCD_CAM.cam_ctrl1.cam_start = 0;
  gdma_stop(rxChan);
}

static inline void invalidate(uint32_t off, uint32_t len) {   // 64-byte aligned ranges only
  esp_cache_msync(ring + off, len, ESP_CACHE_MSYNC_FLAG_DIR_M2C | ESP_CACHE_MSYNC_FLAG_INVALIDATE | ESP_CACHE_MSYNC_FLAG_UNALIGNED);
}

// Write all n bytes (USBCDC::write may return less after its TX timeout).  false = host stalled/gone.
static bool wr(const uint8_t *p, size_t n) {
  int stalls = 0;
  while (n) {
    size_t k = P->write(p, n);
    if (k == 0) { if (++stalls >= 3) return false; vTaskDelay(1); continue; }
    stalls = 0; p += k; n -= k;
  }
  return true;
}

// SUMP reset (0x00): forget the custom counts and the trigger so the next host session starts clean
static void sumpReset() {
  extCounts = false;
  trigMask = 0; trigVal = 0; trigCfg = 0;
}

static void sendMeta() {
  auto str = [](uint8_t k, const char *s) { return wr(&k, 1) && wr((const uint8_t *)s, strlen(s) + 1); };
  auto u32 = [](uint8_t k, uint32_t v) { uint8_t b[5] = {k, (uint8_t)(v >> 24), (uint8_t)(v >> 16), (uint8_t)(v >> 8), (uint8_t)v}; return wr(b, 5); };
  auto u8 = [](uint8_t k, uint8_t v) { uint8_t b[2] = {k, v}; return wr(b, 2); };
  const uint8_t end = 0x00;
  bool ok = str(0x01, "to1112 ESP32-S3 LA") && str(0x02, "0.1") &&
            u32(0x20, 8) &&                 // probes
            u32(0x21, 262144) &&            // sample memory: classic SUMP count fields are 16-bit x4
            u32(0x23, LA_MAX_RATE_HZ) && u32(0x24, 2) && u8(0x40, 8) && u8(0x41, 2) && wr(&end, 1);
  if (ok) P->flush();
}

// returns true if a reset (0x00) byte arrived -> abort
static bool abortRequested() {
  while (P->available()) {
    if (P->peek() == 0x00) { P->read(); sumpReset(); return true; }
    P->read();                         // ignore anything else while capturing
  }
  return false;
}

static void doCapture() {
  uint32_t hz = SUMP_CLOCK / (divisor + 1);
  if (hz > LA_MAX_RATE_HZ) hz = LA_MAX_RATE_HZ;
  if (hz < 10) hz = 10;
  uint32_t maxRead = ringBytes - 16 * CHUNK;
  uint32_t rd = readCnt, post = delayCnt;
  if (rd > maxRead) rd = maxRead;
  if (post > rd) post = rd;
  uint32_t pre = rd - post;
  bool useTrig = ((trigMask & 0xFF) != 0);   // only channels 0..7 exist

  bool clkOk = captureStart(hz);
  uint64_t scanned = 0;                // bytes (samples) already scanned, absolute
  bool found = false;
  uint64_t trigAbs = 0;
  uint64_t endAbs = 0;
  bool aborted = false;
  bool degraded = !clkOk;              // clock failed / scanner overrun: still send readCnt bytes (best effort)

  for (;;) {
    if (degraded) break;
    uint64_t written = (uint64_t)descDone * CHUNK;       // complete chunks only
    if ((written - scanned) > (uint64_t)(nDesc - 4) * CHUNK) { degraded = true; break; }   // scanner overrun
    if (!found) {
      if (!useTrig) {
        found = true; trigAbs = pre;
      } else {
        while (scanned + CHUNK <= written && !found) {
          uint32_t off = (uint32_t)((scanned / CHUNK) % nDesc) * CHUNK;
          invalidate(off, CHUNK);
          const uint8_t *p = ring + off;
          const uint8_t m = (uint8_t)trigMask, v = (uint8_t)trigVal;
          for (uint32_t i = 0; i < CHUNK; i++) {
            if ((p[i] & m) == v) { found = true; trigAbs = scanned + i; break; }
          }
          scanned += CHUNK;
        }
      }
      if (found) {
        uint64_t start = trigAbs > pre ? trigAbs - pre : 0;
        endAbs = start + rd;
      }
    }
    if (found && written >= endAbs) break;
    if (abortRequested()) { aborted = true; break; }
    vTaskDelay(1);
  }
  captureStop();
  if (aborted) return;
  // Degraded capture: send the newest rd samples that exist (zero-filled where there is no data), so a
  // SUMP host that waits for exactly readCnt samples never hangs.  The data is NOT trigger-aligned.
  uint64_t validEnd = UINT64_MAX;      // samples at absolute index >= validEnd are zero-filled
  if (degraded) {
    validEnd = clkOk ? (uint64_t)descDone * CHUNK : 0;
    endAbs = validEnd > rd ? validEnd : rd;
  }

  uint64_t start = endAbs - rd;
  // the window may begin before the ring start only in the first lap; it is always inside the last lap
  invalidate(0, ringBytes);
  // groups enabled (bit set in flags = disabled)
  uint8_t nb = 0, gsel[4];
  for (int g = 0; g < 4; g++) if (!(flags & (4 << g))) gsel[nb++] = g;
  uint8_t out[1024];
  uint32_t no = 0;
  for (uint64_t i = endAbs; i > start; ) {           // newest first
    i--;
    uint8_t s = i < validEnd ? ring[i % ringBytes] : 0;
    for (uint8_t k = 0; k < nb; k++) out[no++] = (gsel[k] == 0) ? s : 0;
    if (no > sizeof(out) - 4) { if (!wr(out, no)) return; no = 0; }   // host gone: stop sending
  }
  if (no && !wr(out, no)) return;
  P->flush();
}

static void laTask(void *) {
  uint8_t args[4];
  for (;;) {
    int c = P->read();
    if (c < 0) { vTaskDelay(1); continue; }
    if (c < 0x80) {
      switch (c) {
        case 0x00: sumpReset(); break;             // reset
        case 0x01: doCapture(); break;
        case 0x02: if (wr((const uint8_t *)"1ALS", 4)) P->flush(); break;
        case 0x04: sendMeta(); break;
        default: break;                            // xon/xoff/others ignored
      }
      continue;
    }
    bool full = true;
    for (int i = 0; i < 4 && full; i++) {          // long command: 4 argument bytes
      int b;
      uint32_t t0 = millis();
      while ((b = P->read()) < 0 && millis() - t0 < 500) vTaskDelay(1);
      if (b < 0) full = false; else args[i] = b;
    }
    if (!full) continue;                           // argument bytes missing: drop the command
    uint32_t le = args[0] | (args[1] << 8) | (args[2] << 16) | ((uint32_t)args[3] << 24);
    switch (c) {
      case 0x80: divisor = args[0] | (args[1] << 8) | (args[2] << 16); break;
      case 0x81:
        if (!extCounts) {
          readCnt = ((uint32_t)(args[0] | (args[1] << 8)) + 1) * 4;
          delayCnt = ((uint32_t)(args[2] | (args[3] << 8)) + 1) * 4;
        }
        break;
      case 0x82: flags = args[0]; break;
      case 0xC0: trigMask = le; break;
      case 0xC1: trigVal = le; break;
      case 0xC2: trigCfg = le; break;
      case 0x90: readCnt = le; extCounts = true; break;
      case 0x91: delayCnt = le; extCounts = true; break;
      default: break;                              // other trigger stages etc.: ignored
    }
  }
}

void laBegin(USBCDC &port) {
  P = &port;
  if (!laHwInit()) return;                        // no PSRAM etc.: SUMP port stays silent
  xTaskCreatePinnedToCore(laTask, "sump", 6144, nullptr, 3, nullptr, 1);
}
