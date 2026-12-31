// LED on PWM, button, pot, light and temperature sensor, buzzer, DAC back into the ADC
void setup() {
  Serial.begin(115200);
  ledcAttach(18, 5000, 10); ledcWrite(18, 256);    // a quarter
  pinMode(19, INPUT_PULLUP); pinMode(4, INPUT);    // the same button on a pull-up, and a bare wire
  tone(23, 440);
  dacWrite(25, 128);
}
void loop() {
  int bare = 0; for (int i = 0; i < 40; i++) { bare += digitalRead(4); delay(1); }
  Serial.printf("btn=%d bare=%d pot=%lu ldr=%lu tmp=%lu dac=%lu\n", digitalRead(19), bare,
    analogReadMilliVolts(34), analogReadMilliVolts(35), analogReadMilliVolts(32), analogReadMilliVolts(33));
}
