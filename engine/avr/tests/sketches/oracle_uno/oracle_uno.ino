// Oracle comparison sketch for ATmega328P (Uno): ALU/mul/flags, Timer0 millis/micros + PWM,
// Timer1 CTC interrupt, USART TX, GPIO toggling, and SRAM data patterns.
#include <avr/io.h>
#include <avr/interrupt.h>

volatile uint32_t t1_hits = 0;
volatile uint16_t accum = 0x1234;
volatile uint8_t buf[16];

ISR(TIMER1_COMPA_vect) {
  t1_hits++;
  PORTB ^= _BV(5); // D13
  accum = (accum * 251U) ^ (uint16_t)t1_hits;
}

void setup() {
  Serial.begin(115200);
  DDRB |= _BV(5) | _BV(1);
  DDRD |= _BV(6) | _BV(5);
  analogWrite(6, 90);
  analogWrite(5, 200);

  // Timer1 CTC mode, OCR1A = 1999, prescaler /8 => 1 kHz interrupt @ 16 MHz.
  TCCR1A = 0;
  TCCR1B = 0;
  TCNT1 = 0;
  OCR1A = 1999;
  TCCR1B = _BV(WGM12) | _BV(CS11);
  TIMSK1 = _BV(OCIE1A);
  sei();
}

static uint32_t state = 0x13579BDFUL;

void loop() {
  for (uint8_t i = 0; i < 16; i++) {
    state = state * 1664525UL + 1013904223UL;
    int16_t a = (int8_t)(state >> 24);
    int16_t b = (int8_t)(state >> 16);
    int16_t p = a * b;
    buf[i] = (uint8_t)(p ^ (p >> 8) ^ (state & 0xFF));
  }
  uint32_t m = millis();
  uint32_t u = micros();
  if ((t1_hits % 25) == 0 && t1_hits > 0) {
    Serial.print("T=");
    Serial.print(t1_hits);
    Serial.print(" M=");
    Serial.print(m);
    Serial.print(" U=");
    Serial.print(u & 0xFFFF);
    Serial.print(" A=");
    Serial.println(accum, HEX);
  }
  delay(2);
}
