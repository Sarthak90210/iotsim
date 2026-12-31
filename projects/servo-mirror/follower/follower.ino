// Follower: receives angles over ESP-NOW and drives three servos with 50 Hz PWM.
#include <WiFi.h>
#include <esp_now.h>

const int SERVO[3] = {25, 26, 27};
const int MIN_US = 500, MAX_US = 2500;
const int LOW_LIMIT = 0, HIGH_LIMIT = 1800;    // safety limits, in tenths of a degree

struct __attribute__((packed)) Packet { uint32_t seq; uint32_t ms; int16_t deciDeg[3]; };
volatile bool fresh = false;
Packet latest;

void onReceive(const esp_now_recv_info_t *info, const uint8_t *data, int len) {
  if (len != sizeof(Packet)) return;
  memcpy(&latest, data, len);
  fresh = true;
}

void writeServo(int pin, int deciDeg) {
  int us = map(constrain(deciDeg, LOW_LIMIT, HIGH_LIMIT), 0, 1800, MIN_US, MAX_US);
  ledcWrite(pin, (uint32_t)us * 65536 / 20000);
}

void setup() {
  Serial.begin(115200);
  for (int pin : SERVO) { ledcAttach(pin, 50, 16); writeServo(pin, 900); }
  WiFi.mode(WIFI_STA);
  if (esp_now_init() != ESP_OK) { Serial.println("ESP-NOW init failed"); return; }
  esp_now_register_recv_cb(onReceive);
  Serial.println("follower ready");
}

void loop() {
  static uint32_t count = 0;
  if (fresh) {
    fresh = false;
    for (int i = 0; i < 3; i++) writeServo(SERVO[i], latest.deciDeg[i]);
    if (count++ % 25 == 0) Serial.printf("got #%u  %.1f  %.1f  %.1f\n", latest.seq, latest.deciDeg[0] / 10.0, latest.deciDeg[1] / 10.0, latest.deciDeg[2] / 10.0);
  }
  delay(1);
}
