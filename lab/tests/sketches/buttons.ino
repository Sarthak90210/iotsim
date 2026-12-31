// The board's own buttons: BOOT is GPIO0 against ground, EN restarts the program.
int was = -1;

void setup() {
  Serial.begin(115200);
  pinMode(0, INPUT);
  Serial.printf("up %lu\n", millis());
}

void loop() {
  int now = digitalRead(0);
  if (now != was) { was = now; Serial.printf("boot=%d\n", now); }
  delay(2);
}
