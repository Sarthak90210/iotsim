// transistors, a motor driver, and PWM smoothed by a capacitor
void setup() {
  Serial.begin(115200); pinMode(32, OUTPUT); pinMode(33, OUTPUT); pinMode(25, OUTPUT); pinMode(26, OUTPUT);
  ledcAttach(27, 1000, 8); ledcAttach(4, 5000, 8); ledcWrite(4, 128);
}
void loop() {
  if (Serial.available()) switch (Serial.read()) {
    case 'f': digitalWrite(25, 1); digitalWrite(26, 0); ledcWrite(27, 255); break;
    case 'h': ledcWrite(27, 128); break;
    case 'r': digitalWrite(25, 0); digitalWrite(26, 1); ledcWrite(27, 255); break;
    case 's': ledcWrite(27, 0); break;
    case 'm': digitalWrite(32, 1); break;
    case 'n': digitalWrite(32, 0); break;
    case 'l': digitalWrite(33, 1); break;
  }
  Serial.printf("rc=%lu\n", (unsigned long)analogReadMilliVolts(34)); delay(50);
}
