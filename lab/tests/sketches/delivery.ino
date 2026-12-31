// sends to one address and says whether it was acknowledged
#include <WiFi.h>
#include <esp_now.h>
#include <esp_mac.h>
uint8_t to[6]; bool ready = false; int got = 0; uint32_t sent;
void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_STA); esp_now_init();
  esp_now_register_send_cb([](const auto *, esp_now_send_status_t s) { Serial.printf("delivery %s after %lu us\n", s == ESP_NOW_SEND_SUCCESS ? "ok" : "failed", (unsigned long)(micros() - sent)); });
  esp_now_register_recv_cb([](const esp_now_recv_info_t *, const uint8_t *, int) { Serial.printf("received %d\n", ++got); });
  uint8_t m[6]; esp_read_mac(m, ESP_MAC_WIFI_STA);
  Serial.printf("I am %02x:%02x:%02x:%02x:%02x:%02x\n", m[0], m[1], m[2], m[3], m[4], m[5]);
}
void loop() {
  if (Serial.available()) {
    String s = Serial.readStringUntil('\n'); int b[6];
    if (sscanf(s.c_str(), "%x:%x:%x:%x:%x:%x", b, b + 1, b + 2, b + 3, b + 4, b + 5) == 6) { for (int i = 0; i < 6; i++) to[i] = b[i]; esp_now_peer_info_t p = {}; memcpy(p.peer_addr, to, 6); esp_now_add_peer(&p); ready = true; }
  }
  if (ready) { sent = micros(); esp_now_send(to, to, 6); }
  delay(200);
}
