#include <DHT.h>
DHT dht(4, DHT22);
volatile int moves = 0;
void IRAM_ATTR moved() { moves++; }
void setup() {
  Serial.begin(115200); dht.begin();
  pinMode(5, OUTPUT); pinMode(18, INPUT);
  pinMode(27, INPUT); attachInterrupt(27, moved, RISING);
}
void loop() {
  digitalWrite(5, LOW); delayMicroseconds(4); digitalWrite(5, HIGH); delayMicroseconds(10); digitalWrite(5, LOW);
  unsigned long us = pulseIn(18, HIGH, 60000);
  static float t = NAN, h = NAN; static unsigned long last = 0;
  if (millis() - last > 2100) { last = millis(); t = dht.readTemperature(); h = dht.readHumidity(); }
  Serial.printf("cm=%.1f t=%.1f h=%.1f pir=%d moves=%d\n", us * 0.0343 / 2, t, h, digitalRead(27), moves);
  delay(100);
}
