// ATmega2560 >64 KiB and >128 KiB flash test:
// - PROGMEM arrays placed explicitly at byte addresses 0x12000 (>64 KiB) and 0x22000 (>128 KiB)
// - pgm_read_byte_far reads both
// - far_compute() placed explicitly at 0x24000 (>128 KiB, word 0x12000)
// - Timer1 interrupt fires while executing inside far_compute()
#include <avr/io.h>
#include <avr/pgmspace.h>
#include <avr/interrupt.h>

const uint8_t data_64k[16] __attribute__((section(".far64k"), used)) = {
  0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88,
  0x99, 0xAA, 0xBB, 0xCC, 0xDD, 0xEE, 0xF0, 0x0F
};

const uint8_t data_128k[16] __attribute__((section(".far128k"), used)) = {
  0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5, 0xA6, 0xA7,
  0xB8, 0xB9, 0xBA, 0xBB, 0xBC, 0xBD, 0xBE, 0xBF
};

volatile uint16_t isr_count = 0;

ISR(TIMER1_COMPA_vect) {
  isr_count++;
}

__attribute__((section(".farcode"), noinline, used))
uint16_t far_compute(uint16_t n) {
  uint16_t sum = 0;
  for (uint16_t i = 0; i < n; i++) {
    sum = (sum + i) ^ (uint16_t)(i << 1);
  }
  return sum;
}

typedef uint16_t (*fn_t)(uint16_t);
volatile fn_t fn_ptr;

void setup() {
  Serial.begin(115200);
  TCCR1A = 0;
  TCCR1B = _BV(WGM12) | _BV(CS10); // /1 prescaler
  OCR1A = 200; // fires frequently inside far_compute!
  TIMSK1 = _BV(OCIE1A);
  sei();

  uint16_t s64 = 0, s128 = 0;
  uint32_t a64 = pgm_get_far_address(data_64k);
  uint32_t a128 = pgm_get_far_address(data_128k);
  for (uint8_t i = 0; i < 16; i++) {
    s64 += pgm_read_byte_far(a64 + i);
    s128 += pgm_read_byte_far(a128 + i);
  }

  uint16_t r_direct = far_compute(500);
  fn_ptr = far_compute;
  uint16_t r_indirect = fn_ptr(500);

  Serial.print("A64="); Serial.print(a64, HEX);
  Serial.print(" S64="); Serial.print(s64);
  Serial.print(" A128="); Serial.print(a128, HEX);
  Serial.print(" S128="); Serial.print(s128);
  Serial.print(" FD="); Serial.print(r_direct, HEX);
  Serial.print(" FI="); Serial.print(r_indirect, HEX);
  Serial.print(" IRQ="); Serial.println(isr_count);
}

void loop() {}
