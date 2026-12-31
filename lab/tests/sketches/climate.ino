// two thermometers on one wire, a BME280, a gas sensor and a colour display
#include <DallasTemperature.h>
#include <Adafruit_BME280.h>
#include <Adafruit_ILI9341.h>
OneWire wire(4); DallasTemperature probes(&wire); Adafruit_BME280 bme; Adafruit_ILI9341 tft(15, 2, 17);
void setup() {
  Serial.begin(115200); pinMode(35, INPUT);
  probes.begin(); int n = probes.getDeviceCount(); bool ok = bme.begin(0x76);
  Serial.printf("probes=%d bme=%d\n", n, ok);
  tft.begin(); tft.fillScreen(ILI9341_BLUE); tft.fillRect(0, 0, 40, 20, ILI9341_RED); tft.drawPixel(239, 319, ILI9341_WHITE);
  Serial.println("drawn");
}
void loop() {
  probes.requestTemperatures();
  Serial.printf("a=%.2f b=%.2f t=%.2f h=%.2f p=%.2f gas=%lu alarm=%d\n", probes.getTempCByIndex(0), probes.getTempCByIndex(1), bme.readTemperature(), bme.readHumidity(), bme.readPressure() / 100, (unsigned long)analogReadMilliVolts(34), !digitalRead(35));
}
