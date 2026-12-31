// the same firmware on two boards: each sends what it knows over UART2 and says what it hears
void setup() { Serial.begin(115200); Serial2.begin(9600, SERIAL_8N1, 16, 17); }
void loop() {
  static unsigned long last = 0; static int n = 0;
  if (millis() - last > 200) { last = millis(); Serial2.printf("ping %d from %llx\n", n++, ESP.getEfuseMac()); }
  while (Serial2.available()) Serial.write(Serial2.read());
}
