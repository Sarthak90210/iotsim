#include <Wire.h>
#include <Adafruit_SSD1306.h>
#include <LiquidCrystal_I2C.h>
#include <Adafruit_MPU6050.h>
Adafruit_SSD1306 oled(128, 64, &Wire, -1);
LiquidCrystal_I2C lcd(0x27, 16, 2);
Adafruit_MPU6050 mpu;
void setup() {
  Serial.begin(115200); Wire.begin();
  Serial.print("found");
  for (int a = 1; a < 127; a++) { Wire.beginTransmission(a); if (Wire.endTransmission() == 0) Serial.printf(" %02x", a); }
  Serial.println();
  Serial.printf("oled=%d mpu=%d\n", oled.begin(SSD1306_SWITCHCAPVCC, 0x3C), mpu.begin());
  mpu.setAccelerometerRange(MPU6050_RANGE_4_G); mpu.setGyroRange(MPU6050_RANGE_500_DEG);
  oled.clearDisplay(); oled.setTextColor(WHITE); oled.setCursor(0, 0); oled.print("Hello"); oled.fillRect(100, 40, 20, 20, WHITE); oled.display();
  lcd.init(); lcd.backlight(); lcd.print("Hello lab"); lcd.setCursor(3, 1); lcd.print("row two");
}
void loop() {
  sensors_event_t a, g, t; mpu.getEvent(&a, &g, &t);
  Serial.printf("x=%.2f y=%.2f z=%.2f gx=%.2f gy=%.2f gz=%.2f\n", a.acceleration.x, a.acceleration.y, a.acceleration.z, g.gyro.x, g.gyro.y, g.gyro.z);
  delay(100);
}
