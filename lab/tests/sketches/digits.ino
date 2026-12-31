// a 74HC595 with a digit on it, first bit by bit and then over SPI, a TM1637 clock, and an encoder
#include <SPI.h>
#include <TM1637Display.h>
TM1637Display clock4(22, 21);
volatile int turns = 0, presses = 0;
void IRAM_ATTR turned() { turns += digitalRead(33) ? 1 : -1; }
void IRAM_ATTR pressed() { presses++; }
void setup() {
  Serial.begin(115200); pinMode(5, OUTPUT); pinMode(18, OUTPUT); pinMode(23, OUTPUT);
  pinMode(32, INPUT); pinMode(33, INPUT); pinMode(25, INPUT_PULLUP);
  attachInterrupt(32, turned, FALLING); attachInterrupt(25, pressed, FALLING);
  digitalWrite(5, 0); shiftOut(23, 18, MSBFIRST, 0x06); digitalWrite(5, 1); // the digit 1
  clock4.setBrightness(7); clock4.showNumberDecEx(1234, 0x40, true);
  Serial.println("bits sent"); delay(300);
  SPI.begin(18, 19, 23); SPI.beginTransaction(SPISettings(4000000, MSBFIRST, SPI_MODE0));
  digitalWrite(5, 0); SPI.transfer(0x7f); digitalWrite(5, 1); // the digit 8
  digitalWrite(5, 0); int back = SPI.transfer(0x5b); digitalWrite(5, 1); // the digit 2
  Serial.printf("spi sent, got %02x\n", back);
}
void loop() { Serial.printf("turns=%d presses=%d\n", turns, presses); delay(100); }
