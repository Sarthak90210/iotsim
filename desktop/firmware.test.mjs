import assert from 'node:assert/strict';
import test from 'node:test';
import { arduinoOnly, esp8266Starter, is8266, programmable } from '../web/firmware.js';
import { pinsIn } from '../web/pins.js';

const pins = (board, source) => pinsIn(source, 'arduino', board).map(p => [source.slice(p.from,p.to), p.pin]);

test('manual I/O is preserved until the user enables the correct firmware engine', () => {
  assert.ok(programmable({kind:'esp32'}));
  for (const kind of ['uno','nano','promini','d1mini','nodemcu']) {
    assert.ok(arduinoOnly(kind));
    assert.equal(is8266(kind), ['nodemcu','d1mini'].includes(kind));
    assert.equal(programmable({kind}), false);
    assert.ok(programmable({kind,props:{firmware:true}}));
  }
  assert.equal(programmable({kind:'servo',props:{firmware:true}}), false);
});

test('ESP8266 numeric GPIO numbers, variant aliases and ADC lead to the correct headers', () => {
  for (const board of ['nodemcu','d1mini']) {
    assert.deepEqual(pins(board, esp8266Starter), Array(3).fill(['LED_BUILTIN','D4']));
    assert.deepEqual(pins(board, `constexpr int motor = D2;
      // pinMode(D6, OUTPUT);
      arm.attach(motor); digitalWrite(5, 1); pinMode(16, INPUT);
      digitalRead(0); analogRead(0); analogRead(A0); Wire.begin(4, 5);
      digitalRead(1); digitalRead(3); digitalRead(6); digitalRead(D11); analogRead(A1);`),
      [['D2','D2'],['5','D1'],['16','D0'],['0','D3'],['0','A0'],['A0','A0'],['4','D2'],['5','D1'],['1','TX'],['3','RX']]);
  }
  const extra = 'digitalRead(D9); digitalRead(D10); digitalWrite(LED_BUILTIN_AUX, LOW);';
  assert.deepEqual(pins('nodemcu',extra), [['D9','RX'],['D10','TX'],['LED_BUILTIN_AUX','D0']]);
  assert.deepEqual(pins('d1mini',extra), []);
});

test('AVR analog aliases and ESP32 GPIO labels stay distinct', () => {
  const source = 'pinMode(LED_BUILTIN, OUTPUT); digitalRead(14); analogRead(0); analogRead(A6); analogRead(7);';
  const common = [['LED_BUILTIN','D13'],['14','A0'],['0','A0']];
  assert.deepEqual(pins('uno',source),common);
  assert.deepEqual(pins('nano',source),[...common,['A6','A6'],['7','A7']]);
  assert.deepEqual(pins('promini',source),[...common,['A6','A6'],['7','A7']]);
  assert.deepEqual(pins('esp32','pinMode(LED_BUILTIN, OUTPUT); digitalRead(14); analogRead(0);'),
    [['LED_BUILTIN','2'],['14','14'],['0','0']]);
});

test('the pin finder is not confused by names that every object has', () => {
  const source = 'void setup() { Serial.println(WiFi.localIP().toString()); valueOf(1); constructor(2); digitalWrite(D2, HIGH); }';
  for (const board of ['esp32', 'nodemcu', 'uno']) assert.deepEqual(pinsIn(source, 'arduino', board).map(p => p.pin), board === 'nodemcu' ? ['D2'] : board === 'uno' ? ['D2'] : [], board);
  assert.deepEqual(pinsIn('x.toString(4)\nPin(5)', 'python').map(p => p.pin), ['5']);
});
