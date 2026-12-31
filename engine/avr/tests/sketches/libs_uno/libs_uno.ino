// Real Arduino library integration test sketch (Uno).
// Exercises Wire, SPI, SoftwareSerial, EEPROM, tone, Adafruit_NeoPixel, LiquidCrystal_I2C,
// OneWire, DHT, millis, micros, and Timer1 50 Hz servo pulse generation.
#include <Wire.h>
#include <SPI.h>
#include <SoftwareSerial.h>
#include <EEPROM.h>
#include <Adafruit_NeoPixel.h>
#include <LiquidCrystal_I2C.h>
#include <OneWire.h>
#include <DHT.h>

SoftwareSerial softSer(8, 7); // RX=D8, TX=D7
Adafruit_NeoPixel strip(2, 6, NEO_GRB + NEO_KHZ800);
LiquidCrystal_I2C lcd(0x27, 16, 2);
OneWire ow(2);
DHT dht(4, DHT22);

void setup() {
  Serial.begin(115200);
  // 1. EEPROM write + readback
  EEPROM.write(10, 0x5C);
  uint8_t ee = EEPROM.read(10);

  // 2. Wire scan & write
  Wire.begin();
  Wire.beginTransmission(0x3C);
  Wire.write(0x00);
  Wire.write(0xAF);
  uint8_t wErr = Wire.endTransmission();

  // 3. SPI transfer
  SPI.begin();
  pinMode(10, OUTPUT);
  digitalWrite(10, LOW);
  SPI.beginTransaction(SPISettings(4000000, MSBFIRST, SPI_MODE0));
  uint8_t spiRx = SPI.transfer(0xA5);
  SPI.endTransaction();
  digitalWrite(10, HIGH);

  // 4. LiquidCrystal_I2C init & print
  lcd.init();
  lcd.backlight();
  lcd.print("HI");

  // 5. Adafruit_NeoPixel frame on D6
  strip.begin();
  strip.setPixelColor(0, strip.Color(255, 0, 128));
  strip.setPixelColor(1, strip.Color(0, 200, 50));
  strip.show();

  // 6. SoftwareSerial TX + RX echo
  softSer.begin(9600);
  softSer.print("OK");
  uint32_t t0 = micros();
  uint8_t gotSoft = 0;
  while (micros() - t0 < 3000) {
    if (softSer.available()) { gotSoft = softSer.read(); break; }
  }

  // 7. OneWire reset (presence check)
  uint8_t owPres = ow.reset();

  // 8. DHT22 read
  dht.begin();
  float hum = dht.readHumidity();
  float tmp = dht.readTemperature();

  // 9. tone on D3
  tone(3, 1000, 5);

  // 10. Timer1 50 Hz 1.5 ms servo PWM on D9
  pinMode(9, OUTPUT);
  TCCR1A = _BV(COM1A1) | _BV(WGM11);
  TCCR1B = _BV(WGM13) | _BV(WGM12) | _BV(CS11);
  ICR1 = 39999;
  OCR1A = 3000;

  // 11. millis / micros timing check
  uint32_t m0 = millis();
  uint32_t u0 = micros();
  delay(10);
  uint32_t dm = millis() - m0;
  uint32_t du = micros() - u0;

  Serial.print("EE="); Serial.print(ee, HEX);
  Serial.print(" W="); Serial.print(wErr);
  Serial.print(" S="); Serial.print(spiRx, HEX);
  Serial.print(" SS="); Serial.print(gotSoft);
  Serial.print(" OW="); Serial.print(owPres);
  Serial.print(" DH="); Serial.print(hum, 1);
  Serial.print(","); Serial.print(tmp, 1);
  Serial.print(" DM="); Serial.print(dm);
  Serial.print(" DU="); Serial.println(du);
}

void loop() {}
