#include <ESP32Servo.h>
Servo servo;
void setup() {
  Serial.begin(115200); Serial.printf("reset reason %d\n", esp_reset_reason());
  servo.setPeriodHertz(50); servo.attach(25, 500, 2500); servo.write(135);
  pinMode(26, OUTPUT);
}
void loop() {
  if (Serial.available()) digitalWrite(26, Serial.read() == '1');
  delay(5);
}
