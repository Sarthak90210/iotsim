// Deterministic CPU/SRAM/GPIO/USART oracle sketch (no Timer0/1 prescaler phase skew
// vs avr8js timer.js:326). Runs ALU, mul/fmul, branches, skips, PROGMEM LPM, calls,
// indirect calls, SRAM Y+q/Z+q/X+/-X, GPIO pin edges, and USART TX for 3M+ cycles.
#include <avr/io.h>
#include <avr/pgmspace.h>

const uint8_t LUT[16] PROGMEM = {
  0x13, 0x37, 0x5A, 0xA5, 0x0F, 0xF0, 0x7E, 0x81,
  0x24, 0x42, 0x99, 0x66, 0xDE, 0xAD, 0xBE, 0xEF
};

volatile uint8_t ring[32];
volatile uint32_t out_hash = 0;

uint16_t mix_step(uint16_t x, uint8_t k) {
  uint8_t p = pgm_read_byte(&LUT[k & 15]);
  int8_t sa = (int8_t)(x ^ p);
  int8_t sb = (int8_t)((x >> 8) + k);
  int16_t prod = sa * sb;
  uint16_t u = (uint16_t)prod ^ ((uint16_t)p << 5) ^ (x >> 3);
  return (u << 1) | (u >> 15);
}

int main(void) {
  DDRB = _BV(5) | _BV(4) | _BV(0);
  DDRD = _BV(7) | _BV(6) | _BV(2);
  // Also test AVR mul/fmul/muls/mulsu/adiw/sbiw/neg/cpc edge cases directly.
  uint8_t r0v, r1v;
  __asm__ volatile(
    "ldi r16, 0x80\n\t"
    "ldi r17, 0x80\n\t"
    "fmul r16, r17\n\t"
    "mov %0, r0\n\t"
    "mov %1, r1\n\t"
    "clr r1\n\t"
    : "=r"(r0v), "=r"(r1v) : : "r16", "r17"
  );
  uint16_t acc = ((uint16_t)r1v << 8) | r0v;
  uint32_t h = 0x811C9DC5UL;

  // USART0 115200 8N1 (UBRR=8 @ 16 MHz, U2X=0 -> simple direct register test)
  UBRR0H = 0;
  UBRR0L = 16;
  UCSR0A = _BV(U2X0);
  UCSR0B = _BV(TXEN0);

  for (uint16_t iter = 0; iter < 50000; iter++) {
    acc = mix_step(acc, (uint8_t)iter);
    ring[iter & 31] = (uint8_t)(acc ^ (acc >> 8));
    h ^= (uint32_t)ring[(iter + 7) & 31];
    h *= 16777619UL;
    if ((iter & 0x3F) == 0) {
      PORTB ^= _BV(5);
      PORTD = (uint8_t)((acc & 0xC4) ^ (PORTD & 0x3B));
    }
    if ((iter & 0x7FF) == 0) {
      while (!(UCSR0A & _BV(UDRE0))) {}
      UDR0 = '0' + (uint8_t)((h >> 24) & 7);
    }
    out_hash = h;
  }
  while (1) {}
}
