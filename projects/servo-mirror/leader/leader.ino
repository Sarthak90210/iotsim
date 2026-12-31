// Leader: reads three analog-feedback servos turned by hand and sends their angles over ESP-NOW.
#include <WiFi.h>
#include <esp_now.h>

const int FEEDBACK[3] = {32, 33, 34};          // ADC1 pins, which keep working while Wi-Fi is on
const int MV_AT_0 = 500, MV_AT_180 = 2500;     // calibrate for your own servos
uint8_t everyone[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};

struct __attribute__((packed)) Packet { uint32_t seq; uint32_t ms; int16_t deciDeg[3]; };

void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_STA);
  if (esp_now_init() != ESP_OK) { Serial.println("ESP-NOW init failed"); return; }
  esp_now_peer_info_t peer = {};
  memcpy(peer.peer_addr, everyone, 6);
  esp_now_add_peer(&peer);
  Serial.println("leader ready");
}

void loop() {
  static uint32_t seq = 0;
  Packet p = {seq++, millis(), {}};
  for (int i = 0; i < 3; i++) {
    int mv = analogReadMilliVolts(FEEDBACK[i]);
    p.deciDeg[i] = constrain(map(mv, MV_AT_0, MV_AT_180, 0, 1800), 0, 1800);
  }
  esp_now_send(everyone, (uint8_t *)&p, sizeof(p));
  if (p.seq % 25 == 0) Serial.printf("sent #%u  %.1f  %.1f  %.1f\n", p.seq, p.deciDeg[0] / 10.0, p.deciDeg[1] / 10.0, p.deciDeg[2] / 10.0);
  delay(20);
}
