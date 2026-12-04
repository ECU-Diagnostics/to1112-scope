// slcan (Lawicel) adapter on top of the ESP32-S3 TWAI controller.
// Compatible with python-can interface "slcan" and SavvyCAN (CANable/slcan driver).
#include "slcan.h"
#include "config.h"
#include <driver/twai.h>

static USBCDC *P;
static volatile bool isOpen = false;
static volatile bool tsOn = false;
static volatile uint8_t bitrateIdx = 6;     // default S6 = 500k
static SemaphoreHandle_t drvLock;

// error/state counters
static volatile uint32_t cntRxQFull, cntArbLost, cntBusErr, cntOverrun, cntTxFail, cntRxOk, cntTxOk, cntBusOff;
static volatile uint8_t flagsLatched;       // Lawicel F bits, cleared on read

static twai_timing_config_t timingFor(int idx) {
  // 80 MHz TWAI source clock. bitrate = 80e6 / (brp * (1+tseg1+tseg2))
  struct T { uint32_t brp; uint8_t t1, t2, sjw; };
  static const T tab[9] = {
    {400, 15, 4, 3},  // S0 10k
    {200, 15, 4, 3},  // S1 20k
    {80, 15, 4, 3},   // S2 50k
    {40, 15, 4, 3},   // S3 100k
    {32, 15, 4, 3},   // S4 125k
    {16, 15, 4, 3},   // S5 250k
    {8, 15, 4, 3},    // S6 500k
    {4, 16, 8, 3},    // S7 800k (25 tq, sample 68%)
    {10, 5, 2, 1},    // S8 1M   (8 tq, sample 75%)
  };
  twai_timing_config_t t = {};
  t.brp = tab[idx].brp;
  t.tseg_1 = tab[idx].t1;
  t.tseg_2 = tab[idx].t2;
  t.sjw = tab[idx].sjw;
  t.triple_sampling = false;
  return t;
}

static bool canOpen(bool listen) {
  if (isOpen) return false;
#if CAN_RS_PIN >= 0
  pinMode(CAN_RS_PIN, OUTPUT); digitalWrite(CAN_RS_PIN, LOW);
#endif
  twai_general_config_t g = TWAI_GENERAL_CONFIG_DEFAULT((gpio_num_t)CAN_TX_PIN, (gpio_num_t)CAN_RX_PIN,
                                                        listen ? TWAI_MODE_LISTEN_ONLY : TWAI_MODE_NORMAL);
  g.tx_queue_len = CAN_TX_QUEUE;
  g.rx_queue_len = CAN_RX_QUEUE;
  g.alerts_enabled = TWAI_ALERT_RX_QUEUE_FULL | TWAI_ALERT_ARB_LOST | TWAI_ALERT_BUS_ERROR |
                     TWAI_ALERT_RX_FIFO_OVERRUN | TWAI_ALERT_TX_FAILED | TWAI_ALERT_BUS_OFF |
                     TWAI_ALERT_ERR_PASS | TWAI_ALERT_ABOVE_ERR_WARN | TWAI_ALERT_BUS_RECOVERED;
  twai_timing_config_t t = timingFor(bitrateIdx);
  twai_filter_config_t f = TWAI_FILTER_CONFIG_ACCEPT_ALL();
  if (twai_driver_install(&g, &t, &f) != ESP_OK) return false;
  if (twai_start() != ESP_OK) { twai_driver_uninstall(); return false; }
  cntRxQFull = 0; cntArbLost = 0; cntBusErr = 0; cntOverrun = 0; cntTxFail = 0; cntRxOk = 0; cntTxOk = 0; cntBusOff = 0;
  flagsLatched = 0;
  isOpen = true;
  return true;
}

static void canClose() {
  if (!isOpen) return;
  isOpen = false;               // rx task stops touching the driver
  xSemaphoreTake(drvLock, portMAX_DELAY);
  twai_stop();
  twai_driver_uninstall();
  xSemaphoreGive(drvLock);
}

static inline char hx(uint8_t v) { return "0123456789ABCDEF"[v & 15]; }

static int fmtFrame(char *o, const twai_message_t &m) {
  int n = 0;
  bool rtr = m.rtr;
  if (m.extd) {
    o[n++] = rtr ? 'R' : 'T';
    for (int s = 28; s >= 0; s -= 4) o[n++] = hx(m.identifier >> s);
  } else {
    o[n++] = rtr ? 'r' : 't';
    for (int s = 8; s >= 0; s -= 4) o[n++] = hx(m.identifier >> s);
  }
  o[n++] = hx(m.data_length_code);
  if (!rtr) {
    uint8_t len = m.data_length_code > 8 ? 8 : m.data_length_code;
    for (int i = 0; i < len; i++) { o[n++] = hx(m.data[i] >> 4); o[n++] = hx(m.data[i]); }
  }
  if (tsOn) {
    uint16_t ts = millis() % 60000;
    o[n++] = hx(ts >> 12); o[n++] = hx(ts >> 8); o[n++] = hx(ts >> 4); o[n++] = hx(ts);
  }
  o[n++] = '\r';
  return n;
}

static void handleAlerts() {
  uint32_t a;
  while (twai_read_alerts(&a, 0) == ESP_OK) {
    if (a & TWAI_ALERT_RX_QUEUE_FULL) { cntRxQFull = cntRxQFull + 1; flagsLatched = flagsLatched | 0x01; }
    if (a & TWAI_ALERT_ARB_LOST)      { cntArbLost = cntArbLost + 1; flagsLatched = flagsLatched | 0x40; }
    if (a & TWAI_ALERT_BUS_ERROR)     { cntBusErr = cntBusErr + 1;  flagsLatched = flagsLatched | 0x80; }
    if (a & TWAI_ALERT_RX_FIFO_OVERRUN) { cntOverrun = cntOverrun + 1; flagsLatched = flagsLatched | 0x08; }
    if (a & TWAI_ALERT_TX_FAILED)     { cntTxFail = cntTxFail + 1; }
    if (a & TWAI_ALERT_ERR_PASS)      { flagsLatched = flagsLatched | 0x20; }
    if (a & TWAI_ALERT_ABOVE_ERR_WARN){ flagsLatched = flagsLatched | 0x04; }
    if (a & TWAI_ALERT_BUS_OFF)       { cntBusOff = cntBusOff + 1; twai_initiate_recovery(); }
    if (a & TWAI_ALERT_BUS_RECOVERED) { twai_start(); }
  }
}

static void rxTask(void *) {
  char line[40];
  for (;;) {
    if (!isOpen) { vTaskDelay(5); continue; }
    xSemaphoreTake(drvLock, portMAX_DELAY);
    twai_message_t m;
    esp_err_t e = isOpen ? twai_receive(&m, pdMS_TO_TICKS(5)) : ESP_ERR_INVALID_STATE;
    if (isOpen) handleAlerts();
    xSemaphoreGive(drvLock);
    if (e == ESP_OK) {
      if (m.flags & TWAI_MSG_FLAG_DLC_NON_COMP) m.data_length_code = 8;
      int n = fmtFrame(line, m);
      cntRxOk = cntRxOk + 1;
      P->write((const uint8_t *)line, n);
    } else if (e != ESP_ERR_TIMEOUT) {
      vTaskDelay(1);
    }
  }
}

static void reply(const char *s) { P->write((const uint8_t *)s, strlen(s)); }
static void ok() { P->write((uint8_t)'\r'); }
static void err() { P->write((uint8_t)7); }

static int hexv(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  return -1;
}
static bool parseHex(const char *s, int n, uint32_t &out) {
  out = 0;
  for (int i = 0; i < n; i++) { int v = hexv(s[i]); if (v < 0) return false; out = (out << 4) | v; }
  return true;
}

static void sendFrame(const char *l, int len) {
  if (!isOpen) { err(); return; }
  char c = l[0];
  bool ext = (c == 'T' || c == 'R'), rtr = (c == 'r' || c == 'R');
  int idn = ext ? 8 : 3;
  if (len < 1 + idn + 1) { err(); return; }
  twai_message_t m = {};
  uint32_t id, dlc;
  if (!parseHex(l + 1, idn, id) || !parseHex(l + 1 + idn, 1, dlc) || dlc > 8) { err(); return; }
  m.identifier = id; m.extd = ext; m.rtr = rtr; m.data_length_code = dlc;
  if (!rtr) {
    if (len < 1 + idn + 1 + (int)dlc * 2) { err(); return; }
    for (uint32_t i = 0; i < dlc; i++) {
      uint32_t b; if (!parseHex(l + 2 + idn + i * 2, 2, b)) { err(); return; }
      m.data[i] = b;
    }
  }
  if (twai_transmit(&m, 0) == ESP_OK) { cntTxOk = cntTxOk + 1; reply(ext ? "Z\r" : "z\r"); }
  else { cntTxFail = cntTxFail + 1; err(); }
}

static void handleLine(const char *l, int len) {
  if (len == 0) { ok(); return; }   // bare CR (python-can sends \r\r\r on open)
  switch (l[0]) {
    case 'S':
      if (isOpen || len < 2 || l[1] < '0' || l[1] > '8') { err(); return; }
      bitrateIdx = l[1] - '0'; ok(); return;
    case 's': err(); return;        // raw BTR not supported
    case 'O': canOpen(false) ? ok() : err(); return;
    case 'L': canOpen(true) ? ok() : err(); return;
    case 'C': canClose(); ok(); return;
    case 'Z': if (isOpen || len < 2) { err(); return; } tsOn = (l[1] == '1'); ok(); return;
    case 'M': case 'm': case 'U': case 'Q': case 'P': case 'A': ok(); return;
    case 'V': reply("V0101\r"); return;
    case 'v': reply("v0101\r"); return;
    case 'N': reply("NC112\r"); return;
    case 'F': {
      uint8_t f = flagsLatched; flagsLatched = 0;
      char b[8]; snprintf(b, sizeof b, "F%02X\r", f);
      if (!isOpen) { err(); return; }
      reply(b); return;
    }
    case 'E': {                    // extension: error counters "E<tec2><rec2><state1>" + stats
      twai_status_info_t s = {};
      if (isOpen) twai_get_status_info(&s);
      char b[96];
      snprintf(b, sizeof b, "E%02X%02X%X rx=%lu tx=%lu txfail=%lu arb=%lu bus=%lu ovr=%lu qfull=%lu busoff=%lu\r",
               (unsigned)s.tx_error_counter, (unsigned)s.rx_error_counter, (unsigned)s.state,
               (unsigned long)cntRxOk, (unsigned long)cntTxOk, (unsigned long)cntTxFail, (unsigned long)cntArbLost,
               (unsigned long)cntBusErr, (unsigned long)cntOverrun, (unsigned long)cntRxQFull, (unsigned long)cntBusOff);
      reply(b); return;
    }
    case 't': case 'T': case 'r': case 'R': sendFrame(l, len); return;
    default: err(); return;
  }
}

// Host went away (DTR dropped / cable pulled) without sending 'C': close the CAN channel so the bus is
// released and the next session can configure it.  Runs in the Arduino event task (not an ISR).
static void onCdcEvent(void *, esp_event_base_t, int32_t id, void *data) {
  if (id != ARDUINO_USB_CDC_LINE_STATE_EVENT) return;
  arduino_usb_cdc_event_data_t *d = (arduino_usb_cdc_event_data_t *)data;
  if (!d->line_state.dtr) canClose();
}

static void cmdTask(void *) {
  char line[64]; int n = 0;
  bool discard = false;               // overlong line: ignore everything up to the next CR/LF
  for (;;) {
    int a = P->available();
    if (a <= 0) { vTaskDelay(1); continue; }
    while (a-- > 0) {
      int c = P->read();
      if (c < 0) break;
      if (c == '\r' || c == '\n') {
        if (discard) { discard = false; n = 0; continue; }     // tail of an overlong line
        if (n > 0 || c == '\r') handleLine(line, n);
        n = 0;
      } else if (discard) {
        continue;
      } else if (n < (int)sizeof(line) - 1) {
        line[n++] = c;
      } else {
        n = 0; discard = true; err();
      }
    }
  }
}

void slcanBegin(USBCDC &port) {
  P = &port;
  P->onEvent(ARDUINO_USB_CDC_LINE_STATE_EVENT, onCdcEvent);
  drvLock = xSemaphoreCreateMutex();
  xTaskCreatePinnedToCore(cmdTask, "slcan_cmd", 4096, nullptr, 4, nullptr, 0);
  xTaskCreatePinnedToCore(rxTask, "slcan_rx", 4096, nullptr, 5, nullptr, 0);
}
