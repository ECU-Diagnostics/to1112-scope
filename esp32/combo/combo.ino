// to1112 combo firmware: scope console bridge (CH343 UART0 <-> UART1) + slcan + SUMP.
// Native USB (TinyUSB, 2x CDC): CDC0 = slcan, CDC1 = SUMP/OLS.  CH343 port = console only.
#include <Arduino.h>
#include <USB.h>
#include <USBCDC.h>
#include "config.h"
#include "slcan.h"
#include "la.h"

USBCDC UsbCan(0);
USBCDC UsbLa(1);

static HardwareSerial &ScopeUart = Serial1;
static uint8_t bridgeBuf[1024];

static void bridgeTask(void *) {
  for (;;) {
    int n = Serial.available();           // host -> scope
    if (n > 0) {
      if (n > (int)sizeof(bridgeBuf)) n = sizeof(bridgeBuf);
      n = Serial.read(bridgeBuf, n);
      if (n > 0) {
#if CON_SCOPE_BYTE_GAP_US > 0
        for (int i = 0; i < n; i++) { ScopeUart.write(bridgeBuf[i]); delayMicroseconds(CON_SCOPE_BYTE_GAP_US); }
#else
        ScopeUart.write(bridgeBuf, n);    // blocks (backpressure) only if the 32K TX ring is full
#endif
      }
    }
    int m = ScopeUart.available();        // scope -> host
    if (m > 0) {
      if (m > (int)sizeof(bridgeBuf)) m = sizeof(bridgeBuf);
      m = ScopeUart.read(bridgeBuf, m);
      if (m > 0) Serial.write(bridgeBuf, m);
    }
    if (n <= 0 && m <= 0) vTaskDelay(1);
  }
}

void setup() {
  // Console first: it must be up as early as possible and must never print anything itself.
  Serial.setRxBufferSize(CON_BUF_HOST_RX);
  Serial.setTxBufferSize(CON_BUF_HOST_TX);
  Serial.begin(CON_HOST_BAUD);
  ScopeUart.setRxBufferSize(CON_BUF_SCOPE_RX);
  ScopeUart.setTxBufferSize(CON_BUF_SCOPE_TX);
  ScopeUart.begin(CON_SCOPE_BAUD, SERIAL_8N1, CON_SCOPE_RX, CON_SCOPE_TX);
  xTaskCreatePinnedToCore(bridgeTask, "bridge", 4096, nullptr, 5, nullptr, 1);

  UsbCan.setRxBufferSize(4096);
  UsbCan.setTxTimeoutMs(20);
  UsbLa.setRxBufferSize(4096);
  UsbLa.setTxTimeoutMs(2000);
  UsbCan.enableReboot(false);
  UsbLa.enableReboot(false);
  UsbCan.begin();
  UsbLa.begin();
  USB.manufacturerName("to1112");
  USB.productName("to1112 combo (slcan + SUMP)");
  USB.begin();

  slcanBegin(UsbCan);
  laBegin(UsbLa);
}

void loop() { vTaskDelay(portMAX_DELAY); }
