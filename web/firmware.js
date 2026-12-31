// Shared board eligibility for the code sheet and the guarded agent adapters.
export const isEsp32 = kind => kind === 'esp32' || kind === 'esp32s3' || kind === 'esp32c3';
export const is8266 = kind => kind === 'nodemcu' || kind === 'd1mini';
export const isAvr = kind => kind === 'uno' || kind === 'nano' || kind === 'promini' || kind === 'mega';
export const arduinoOnly = kind => is8266(kind) || isAvr(kind);
export const programmable = part => isEsp32(part?.kind) ||
  (arduinoOnly(part?.kind) && part.props?.firmware === true);
export const esp32S3Starter = `// ESP32-S3 DevKitC-1 has an onboard WS2812 RGB LED on GPIO 48.
void setup() {
  Serial.begin(115200);
}

void loop() {
  rgbLedWrite(48, 0, 32, 64); delay(500);
  rgbLedWrite(48, 0, 0, 0);   delay(500);
  Serial.printf("up for %lu ms\\n", millis());
}
`;
export const esp32S3PythonStarter = `from machine import Pin
import neopixel, time

np = neopixel.NeoPixel(Pin(48), 1)   # onboard WS2812 RGB LED
on = False

while True:
    on = not on
    np[0] = (0, 32, 64) if on else (0, 0, 0)
    np.write()
    print("up for", time.ticks_ms(), "ms")
    time.sleep_ms(500)
`;
export const esp32C3Starter = `// On ESP32-C3 SuperMini the blue LED on GPIO 8 lights when LOW.
// Serial uses USB CDC (CDCOnBoot=cdc); ADC2 (GPIO 5) is disabled in stock Arduino-ESP32.
void setup() {
  Serial.begin(115200);
  pinMode(8, OUTPUT);
}

void loop() {
  digitalWrite(8, LOW);  delay(500);
  digitalWrite(8, HIGH); delay(500);
  Serial.printf("up for %lu ms\\n", millis());
}
`;
export const esp32C3PythonStarter = `from machine import Pin
import time

led = Pin(8, Pin.OUT)          # blue LED on GPIO 8 (active low)

while True:
    led.value(0)
    print("up for", time.ticks_ms(), "ms")
    time.sleep_ms(500)
    led.value(1)
    time.sleep_ms(500)
`;
export const avrStarter = `void setup() {
  Serial.begin(9600);
  pinMode(LED_BUILTIN, OUTPUT);
}
void loop() {
  digitalWrite(LED_BUILTIN, HIGH);
  Serial.println("On");
  delay(500);
  digitalWrite(LED_BUILTIN, LOW);
  Serial.println("Off");
  delay(500);
}
`;
export const esp8266Starter = `// On NodeMCU and D1 mini the blue LED on D4 (GPIO2) lights when LOW.
void setup() {
  Serial.begin(115200);
  pinMode(LED_BUILTIN, OUTPUT);
}

void loop() {
  digitalWrite(LED_BUILTIN, LOW);
  Serial.println("LED on");
  delay(500);
  digitalWrite(LED_BUILTIN, HIGH);
  Serial.println("LED off");
  delay(500);
}
`;

