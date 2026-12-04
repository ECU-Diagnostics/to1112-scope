#pragma once
#include <Arduino.h>
#include <USBCDC.h>
void slcanBegin(USBCDC &port);   // starts its own FreeRTOS tasks
