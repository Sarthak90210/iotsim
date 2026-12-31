#include <Keypad.h>
#include <Adafruit_NeoPixel.h>
char keys[4][4] = {{'1','2','3','A'},{'4','5','6','B'},{'7','8','9','C'},{'*','0','#','D'}};
byte rows[4] = {13, 12, 14, 27}, cols[4] = {26, 25, 33, 32};
Keypad pad = Keypad(makeKeymap(keys), rows, cols, 4, 4);
Adafruit_NeoPixel ring(16, 5, NEO_GRB + NEO_KHZ800);
void setup() {
  Serial.begin(115200); pinMode(18, INPUT_PULLUP); ring.begin();
  ring.setPixelColor(0, 255, 0, 0); ring.setPixelColor(1, 0, 128, 0); ring.setPixelColor(15, 0, 0, 64); ring.show();
}
void loop() {
  static unsigned long last = 0;
  if (char k = pad.getKey()) Serial.printf("key=%c\n", k);
  if (millis() - last > 100) { last = millis(); Serial.printf("x=%d y=%d sw=%d\n", analogRead(34), analogRead(35), digitalRead(18)); }
}
