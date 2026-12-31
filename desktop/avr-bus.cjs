// End-to-end Electron test for AVR TWI/Wire, full-duplex SPI, WS2812 ring,
// and sub-batch feedback sensors (DHT22, DS18B20/OneWire, HC-SR04, TM1637)
// using real compiled Arduino library sketches from arduino/libraries.
const { _electron: electron } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { once } = require('node:events');

async function uploadAndRun(page, id, source, marker, timeout = 90000) {
  await page.evaluate(id => lab.bench.select(id), id);
  const checkbox = page.locator('#inspector label.set:has-text("Run Arduino firmware") input');
  if (!(await checkbox.isChecked())) await checkbox.check();
  await page.evaluate(id => lab.bench.select(id), id);
  await page.waitForFunction(id => !!lab.data.code[id], id);
  await page.evaluate(({ id, source }) => {
    const m = monaco.editor.getEditors()[0].getModel();
    m.setValue(source);
    if (lab.data.code[id].source !== source) throw Error('wrong editor for ' + id);
    document.getElementById('build').click();
  }, { id, source });
  if (marker) {
    await page.waitForFunction(
      marker => document.getElementById('log').textContent.includes(marker),
      marker,
      { timeout }
    );
  }
}

async function waitLog(page, regexSrc, timeout = 90000) {
  await page.waitForFunction(
    src => new RegExp(src).test(document.getElementById('log').textContent),
    regexSrc,
    { timeout }
  );
  return page.evaluate(
    src => document.getElementById('log').textContent.match(new RegExp(src))?.[0] || '',
    regexSrc
  );
}

async function clearAndBuildScene(page, fn, arg) {
  await page.evaluate(() => {
    for (const p of [...lab.data.scene.parts]) lab.bench.remove?.(p.id);
    document.getElementById('log').textContent = '';
  });
  await page.evaluate(fn, arg);
}

async function run() {
  const tmp = fs.mkdtempSync(path.join(process.cwd(), '.electron-avr-bus-'));
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  server.close();
  const env = { ...process.env, LAB_PORT: String(port), LAB_ROOT: tmp };
  for (const folder of ['web', 'roms', 'examples', 'arduino']) {
    fs.symlinkSync(path.resolve(folder), path.join(tmp, folder), 'junction');
  }
  const file = path.join(tmp, 'projects', 'avrbus', 'project.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ scene: { parts: [], wires: [] }, code: {} }));

  let instance;
  try {
    instance = await electron.launch({
      executablePath: process.env.BENCH_EXECUTABLE || require('electron'),
      chromiumSandbox: true,
      env,
      args: ['--user-data-dir=' + path.join(tmp, 'profile'), ...(process.env.BENCH_EXECUTABLE ? [] : ['.'])],
    });
    const page = await instance.firstWindow();
    page.on('pageerror', e => console.error('PAGEERROR:', e.message));
    await page.waitForFunction(() => window.lab?.bench && location.hash === '#avrbus', null, { timeout: 45000 });
    await page.waitForFunction(() => !!window.monaco?.editor);
    console.log('Ready', await page.evaluate(() => lab.bench.stage.gpu));

    // ---- Scenario 1: Uno (SDA/SCL headers + A4/A5) with OLED + BME280 + unpowered LCD + swapped MPU, plus Nano beacon
    const s1 = await page.evaluate(() => {
      const u = lab.bench.add('uno').id;
      const n = lab.bench.add('nano').id;
      const oled = lab.bench.add('oled').id;
      const bmeSpec = lab.bench.add('bme280');
      bmeSpec.props = { ...bmeSpec.props, response_s: 0.01 };
      lab.bench.build(bmeSpec);
      const bme = bmeSpec.id;
      const lcd = lab.bench.add('lcd').id;
      const mpu = lab.bench.add('mpu').id;
      // OLED on Uno separate SDA/SCL headers + GND3 alias
      lab.bench.connect(u + '.5V', oled + '.V+');
      lab.bench.connect(u + '.GND3', oled + '.GND');
      lab.bench.connect(u + '.SDA', oled + '.SDA');
      lab.bench.connect(u + '.SCL', oled + '.SCL');
      // BME280 on A4/A5
      lab.bench.connect(u + '.5V', bme + '.V+');
      lab.bench.connect(u + '.GND', bme + '.GND');
      lab.bench.connect(u + '.A4', bme + '.SDA');
      lab.bench.connect(u + '.A5', bme + '.SCL');
      // Unpowered LCD (0x27)
      lab.bench.connect(u + '.GND', lcd + '.GND');
      lab.bench.connect(u + '.A4', lcd + '.SDA');
      lab.bench.connect(u + '.A5', lcd + '.SCL');
      // Swapped MPU (0x68)
      lab.bench.connect(u + '.5V', mpu + '.V+');
      lab.bench.connect(u + '.GND', mpu + '.GND');
      lab.bench.connect(u + '.A4', mpu + '.SCL');
      lab.bench.connect(u + '.A5', mpu + '.SDA');
      return { u, n, oled, bme, lcd, mpu };
    });
    console.log('Scenario 1 parts:', s1);

    const nanoBeacon = `void setup(){ Serial.begin(9600); pinMode(13,OUTPUT); digitalWrite(13,HIGH); Serial.println("NANO_OK"); } void loop(){}`;
    await uploadAndRun(page, s1.n, nanoBeacon, 'NANO_OK');

    const unoI2cSrc = `
#include <Wire.h>
#include <Adafruit_SSD1306.h>
#include <Adafruit_BME280.h>

Adafruit_SSD1306 display(128, 64, &Wire, -1);
Adafruit_BME280 bme;

void setup() {
  Serial.begin(9600);
  Wire.begin();
  Wire.setClock(400000);
  Serial.print("SCAN:");
  for (uint8_t addr = 1; addr < 127; addr++) {
    Wire.beginTransmission(addr);
    if (Wire.endTransmission() == 0) {
      Serial.print(" 0x");
      if (addr < 16) Serial.print("0");
      Serial.print(addr, HEX);
    }
  }
  Serial.println(" END");

  if (!display.begin(SSD1306_SWITCHCAPVCC, 0x3C)) {
    Serial.println("OLED_FAIL");
    return;
  }
  display.clearDisplay();
  display.fillRect(10, 10, 60, 30, SSD1306_WHITE);
  unsigned long t0 = millis();
  display.display();
  unsigned long t1 = millis();
  Serial.print("OLED_MS=");
  Serial.println(t1 - t0);

  if (!bme.begin(0x76)) {
    Serial.println("BME_FAIL");
    return;
  }
  Serial.print("BME_T1=");
  Serial.println(bme.readTemperature(), 2);
}
void loop() {
  delay(200);
  Serial.print("BME_T2=");
  Serial.println(bme.readTemperature(), 2);
  delay(1000);
}
`;
    const tOledStart = Date.now();
    await uploadAndRun(page, s1.u, unoI2cSrc, 'SCAN:');
    const scanLine = await waitLog(page, 'SCAN:.*END');
    console.log('I2C Scan:', scanLine);
    assert.match(scanLine, /0x3C/i);
    assert.match(scanLine, /0x76/i);
    assert.doesNotMatch(scanLine, /0x27/i);
    assert.doesNotMatch(scanLine, /0x68/i);
    const oledMsLine = await waitLog(page, 'OLED_MS=\\d+');
    const bmeT1Line = await waitLog(page, 'BME_T1=-?\\d+\\.\\d+');
    const bmeT1 = Number(bmeT1Line.split('=')[1]);
    await page.evaluate(id => lab.bench.on.touch(id, 0.95), s1.bme);
    await page.evaluate(() => { document.getElementById('log').textContent = ''; });
    const bmeT2Line = await waitLog(page, 'BME_T2=-?\\d+\\.\\d+');
    const bmeT2 = Number(bmeT2Line.split('=')[1]);
    console.log('OLED+BME280:', oledMsLine, bmeT1Line, bmeT2Line, 'wallMs=' + (Date.now() - tOledStart));
    assert.ok(bmeT2 > bmeT1 + 5, `expected BME280 temperature to rise after touch, got ${bmeT1} -> ${bmeT2}`);
    await page.waitForFunction(id => lab.state[id]?.px && lab.state[id].v > 10, s1.oled);
    const oledLit = await page.evaluate(id => {
      const raw = atob(lab.state[id].px);
      let bits = 0;
      for (let i = 0; i < raw.length; i++) {
        let v = raw.charCodeAt(i);
        while (v) { bits += v & 1; v >>= 1; }
      }
      return bits;
    }, s1.oled);
    console.log('OLED lit pixels (60x30=1800):', oledLit);
    assert.ok(oledLit >= 1000, `expected SSD1306 fillRect lit pixels, got ${oledLit}`);
    // Verify Nano kept running unaffected
    assert.ok(await page.evaluate(id => lab.state[id]?.pins?.D13 > 4.9, s1.n));

    // Clear bench cleanly for Scenario 2: Nano with LCD + MPU6050 (repeated start)
    await page.evaluate(() => {
      for (const p of [...lab.data.scene.parts]) lab.bench.remove(p.id);
      document.getElementById('log').textContent = '';
    });

    // ---- Scenario 2: LCD + MPU6050 on Nano
    const s2 = await page.evaluate(() => {
      const n = lab.bench.add('nano').id;
      const l = lab.bench.add('lcd').id;
      const m = lab.bench.add('mpu').id;
      lab.bench.connect(n + '.5V', l + '.V+');
      lab.bench.connect(n + '.GND', l + '.GND');
      lab.bench.connect(n + '.A4', l + '.SDA');
      lab.bench.connect(n + '.A5', l + '.SCL');
      lab.bench.connect(n + '.5V', m + '.V+');
      lab.bench.connect(n + '.GND', m + '.GND');
      lab.bench.connect(n + '.A4', m + '.SDA');
      lab.bench.connect(n + '.A5', m + '.SCL');
      return { n, l, m };
    });
    const lcdMpuSrc = `
#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <Adafruit_MPU6050.h>
LiquidCrystal_I2C lcd(0x27, 16, 2);
Adafruit_MPU6050 mpu;
void setup() {
  Serial.begin(9600);
  lcd.init();
  lcd.backlight();
  lcd.setCursor(0, 0);
  lcd.print("HELLO AVR");
  if (!mpu.begin(0x68)) {
    Serial.println("MPU_FAIL");
    return;
  }
  sensors_event_t a, g, t;
  mpu.getEvent(&a, &g, &t);
  Serial.print("MPU_AZ=");
  Serial.println(a.acceleration.z, 2);
}
void loop() {}
`;
    await uploadAndRun(page, s2.n, lcdMpuSrc, 'MPU_AZ=');
    const mpuLine = await waitLog(page, 'MPU_AZ=-?\\d+\\.\\d+');
    const lcdText = await page.evaluate(id => String.fromCharCode(...(lab.state[id]?.text || [])), s2.l);
    console.log('LCD+MPU:', mpuLine, JSON.stringify(lcdText.trim()));
    assert.match(lcdText, /HELLO AVR/);
    assert.ok(!mpuLine.includes('FAIL'));

    // ---- Scenario 3: Hardware SPI (74HC595 + MISO, ILI9341 TFT) + NeoPixel ring + DHT22 + DS18B20 + HC-SR04 + TM1637
    await page.evaluate(() => {
      for (const p of [...lab.data.scene.parts]) { lab.bench.select(p.id); lab.bench.deleteSelected(); }
      document.getElementById('log').textContent = '';
    });
    const s3 = await page.evaluate(() => {
      const u = lab.bench.add('uno').id;
      const sr = lab.bench.add('shift').id;
      const tft = lab.bench.add('tft').id;
      const rg = lab.bench.add('ring').id;
      // 74HC595 on SPI + MISO
      lab.bench.connect(u + '.5V', sr + '.V+');
      lab.bench.connect(u + '.GND', sr + '.GND');
      lab.bench.connect(u + '.5V', sr + '.MR');
      lab.bench.connect(u + '.GND', sr + '.OE');
      lab.bench.connect(u + '.D13', sr + '.SH');
      lab.bench.connect(u + '.D11', sr + '.DS');
      lab.bench.connect(u + '.D12', sr + '.Q7S');
      lab.bench.connect(u + '.D10', sr + '.ST');
      // NeoPixel ring on D6
      lab.bench.connect(u + '.5V', rg + '.V+');
      lab.bench.connect(u + '.GND', rg + '.GND');
      lab.bench.connect(u + '.D6', rg + '.DIN');
      return { u, sr, tft, rg };
    });
    const spiRingSrc = `
#include <SPI.h>
#include <Adafruit_NeoPixel.h>
Adafruit_NeoPixel ring(4, 6, NEO_GRB + NEO_KHZ800);
void setup() {
  Serial.begin(9600);
  pinMode(10, OUTPUT); digitalWrite(10, LOW);
  SPI.begin();
  SPI.transfer(0xA5);
  digitalWrite(10, HIGH); digitalWrite(10, LOW);
  uint8_t prev = SPI.transfer(0x3C);
  digitalWrite(10, HIGH); digitalWrite(10, LOW);
  Serial.print("MISO="); Serial.println(prev, HEX);

  ring.begin();
  ring.setPixelColor(0, ring.Color(255, 0, 128));
  ring.setPixelColor(1, ring.Color(0, 200, 50));
  ring.show();
  Serial.println("RING_DONE");
}
void loop() {}
`;
    await uploadAndRun(page, s3.u, spiRingSrc, 'RING_DONE');
    const misoLine = await waitLog(page, 'MISO=[0-9A-F]+');
    await page.waitForFunction(id => lab.state[id]?.leds?.[0]?.[0] === 255, s3.rg, { timeout: 15000 });
    const srOut = await page.evaluate(id => lab.state[id]?.out, s3.sr);
    const leds = await page.evaluate(id => lab.state[id]?.leds?.slice(0, 2), s3.rg);
    console.log('SPI 595 + Ring:', misoLine, 'srOut=0x' + srOut.toString(16), leds);
    assert.equal(misoLine, 'MISO=A5');
    assert.equal(srOut, 0x3C);
    assert.deepEqual(leds, [[255, 0, 128], [0, 200, 50]]);

    // ---- Scenario 4: ILI9341 TFT over hardware SPI
    await page.evaluate(() => {
      for (const p of [...lab.data.scene.parts]) { lab.bench.select(p.id); lab.bench.deleteSelected(); }
      document.getElementById('log').textContent = '';
    });
    const s4 = await page.evaluate(() => {
      const u = lab.bench.add('uno').id;
      const t = lab.bench.add('tft').id;
      lab.bench.connect(u + '.3V3', t + '.V+');
      lab.bench.connect(u + '.3V3', t + '.LED');
      lab.bench.connect(u + '.GND', t + '.GND');
      lab.bench.connect(u + '.D13', t + '.SCK');
      lab.bench.connect(u + '.D11', t + '.MOSI');
      lab.bench.connect(u + '.D10', t + '.CS');
      lab.bench.connect(u + '.D9', t + '.DC');
      lab.bench.connect(u + '.D8', t + '.RST');
      return { u, t };
    });
    const tftSrc = `
#include <SPI.h>
#include <Adafruit_ILI9341.h>
Adafruit_ILI9341 tft(10, 9, 8);
void setup() {
  Serial.begin(9600);
  tft.begin();
  tft.fillRect(0, 0, 12, 12, ILI9341_RED);
  Serial.println("TFT_DONE");
}
void loop() {}
`;
    await uploadAndRun(page, s4.u, tftSrc, 'TFT_DONE', 120000);
    await page.waitForFunction(id => lab.state[id]?.frame && lab.state[id].v > 100, s4.t, { timeout: 15000 });
    const tftInfo = await page.evaluate(id => {
      const s = lab.state[id];
      const raw = atob(s.frame || '');
      let nonZero = 0;
      for (let i = 0; i + 1 < raw.length; i += 2) {
        if (raw.charCodeAt(i) || raw.charCodeAt(i + 1)) nonZero++;
      }
      return { tftV: s.v, tftLight: s.light, nonZero };
    }, s4.t);
    console.log('TFT SPI:', tftInfo);
    assert.ok(tftInfo.tftV > 100 && tftInfo.tftLight > 0.1 && tftInfo.nonZero >= 144, `unexpected TFT state: ${JSON.stringify(tftInfo)}`);

    // ---- Scenario 5: Sub-batch feedback sensors (DHT22, DS18B20/OneWire, HC-SR04 pulseIn, TM1637 ACK)
    await page.evaluate(() => {
      for (const p of [...lab.data.scene.parts]) { lab.bench.select(p.id); lab.bench.deleteSelected(); }
      document.getElementById('log').textContent = '';
    });
    const s5 = await page.evaluate(() => {
      const u = lab.bench.add('uno').id;
      const dht = lab.bench.add('dht').id;
      const ds = lab.bench.add('ds18b20').id;
      const puSpec = lab.bench.add('resistor');
      puSpec.props = { ...puSpec.props, ohms: 4700 };
      lab.bench.build(puSpec);
      lab.bench.changed();
      const pu = puSpec.id;
      const sn = lab.bench.add('sonar').id;
      const tm = lab.bench.add('clock4').id;
      lab.bench.connect(u + '.5V', dht + '.V+'); lab.bench.connect(u + '.GND', dht + '.GND'); lab.bench.connect(u + '.D4', dht + '.DAT');
      lab.bench.connect(u + '.5V', ds + '.V+'); lab.bench.connect(u + '.GND', ds + '.GND'); lab.bench.connect(u + '.D2', ds + '.DAT');
      lab.bench.connect(u + '.5V', pu + '.1'); lab.bench.connect(pu + '.2', ds + '.DAT');
      lab.bench.connect(u + '.5V', sn + '.V+'); lab.bench.connect(u + '.GND', sn + '.GND');
      lab.bench.connect(u + '.D8', sn + '.TRIG'); lab.bench.connect(u + '.D9', sn + '.ECHO');
      lab.bench.connect(u + '.5V', tm + '.V+'); lab.bench.connect(u + '.GND', tm + '.GND');
      lab.bench.connect(u + '.D5', tm + '.CLK'); lab.bench.connect(u + '.D7', tm + '.DIO');
      return { u, dht, ds, sn, tm };
    });
    const sensorsSrc = `
#include <DHT.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <TM1637Display.h>

DHT dht(4, DHT22);
OneWire ow(2);
DallasTemperature ds(&ow);
TM1637Display disp(5, 7);

void setup() {
  Serial.begin(9600);
  disp.setBrightness(7, true);
  disp.showNumberDec(1234, true);
  Serial.println("TM_OK");

  digitalWrite(8, LOW); pinMode(8, OUTPUT); pinMode(9, INPUT);
  delayMicroseconds(2);
  digitalWrite(8, HIGH); delayMicroseconds(10); digitalWrite(8, LOW);
  unsigned long us = pulseIn(9, HIGH, 30000UL);
  Serial.print("SONAR_US="); Serial.println(us);

  ds.begin();
  ds.setResolution(9);
  uint8_t count = ds.getDeviceCount();
  ds.requestTemperatures();
  float dsT = ds.getTempCByIndex(0);
  Serial.print("DS_N="); Serial.print(count);
  Serial.print(" DS_T="); Serial.println(dsT, 2);

  dht.begin();
  delay(1100);
  float h = dht.readHumidity(true);
  float t = dht.readTemperature();
  Serial.print("DHT_H="); Serial.print(h, 1);
  Serial.print(" DHT_T="); Serial.println(t, 1);
}
void loop() {}
`;
    const tSens = Date.now();
    await uploadAndRun(page, s5.u, sensorsSrc, 'DHT_T=', 120000);
    const tmOk = await waitLog(page, 'TM_OK');
    const sonarLine = await waitLog(page, 'SONAR_US=\\d+');
    const dsLine = await waitLog(page, 'DS_N=\\d+ DS_T=-?\\d+\\.\\d+');
    const dhtLine = await waitLog(page, 'DHT_H=\\d+\\.\\d+ DHT_T=-?\\d+\\.\\d+');
    const tmSegs = await page.evaluate(id => lab.state[id]?.segs, s5.tm);
    console.log('Feedback sensors:', tmOk, tmSegs, sonarLine, dsLine, dhtLine, 'wallMs=' + (Date.now() - tSens));
    assert.ok(tmSegs && tmSegs.some(x => x > 0), `expected TM1637 segments lit, got ${JSON.stringify(tmSegs)}`);
    assert.ok(Number(sonarLine.split('=')[1]) > 100, `expected HC-SR04 echo pulse > 100us, got ${sonarLine}`);
    assert.match(dsLine, /DS_N=1/);
    assert.doesNotMatch(dsLine, /-127\.00/);
    assert.doesNotMatch(dhtLine, /nan/i);

    console.log('PASS all AVR bus, SPI, NeoPixel, and feedback sensor end-to-end checks');
  } finally {
    if (instance) await instance.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
}

run().catch(e => { console.error(e); process.exitCode = 1; });
