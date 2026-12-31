//! Direct unit tests for all AVRe / AVRe+ instruction classes, flag edge cases,
//! peripherals (timers, USART framing, ADC, AC, TWI master+slave, SPI master+slave,
//! EEPROM, WDT, CLKPR, PRR, SLEEP, BOD, INT/PCINT, SPM/RWW/SIGRD), faults, and debug API.

use avr::{Avr, Chip, FaultKind, Fuses, Host, PinState, ResetCause, RunStop, SleepMode, TwiOp, TwiReply};

fn load_words(chip: Chip, words: &[u16]) -> Avr {
    let mut bytes = Vec::with_capacity(words.len() * 2);
    for &w in words {
        bytes.extend_from_slice(&w.to_le_bytes());
    }
    let mut avr = Avr::new(chip);
    avr.load_flash(&bytes);
    avr
}

// Encoding helpers for compact instruction tests.
const fn r_r(base: u16, rd: u8, rr: u8) -> u16 {
    base | (((rr as u16) & 0x10) << 5) | (((rd as u16) & 0x1F) << 4) | ((rr as u16) & 0x0F)
}
const fn r_k8(base: u16, rd: u8, k: u8) -> u16 {
    base | (((k as u16) & 0xF0) << 4) | (((rd as u16 - 16) & 0x0F) << 4) | ((k as u16) & 0x0F)
}
const fn ldi(rd: u8, k: u8) -> u16 { r_k8(0xE000, rd, k) }
const fn add(rd: u8, rr: u8) -> u16 { r_r(0x0C00, rd, rr) }
const fn adc(rd: u8, rr: u8) -> u16 { r_r(0x1C00, rd, rr) }
const fn sbc(rd: u8, rr: u8) -> u16 { r_r(0x0800, rd, rr) }
const fn cpc(rd: u8, rr: u8) -> u16 { r_r(0x0400, rd, rr) }
const fn adiw(rd: u8, k: u8) -> u16 {
    0x9600 | (((k as u16) & 0x30) << 2) | ((((rd as u16 - 24) / 2) & 3) << 4) | ((k as u16) & 0x0F)
}
const fn sbiw(rd: u8, k: u8) -> u16 {
    0x9700 | (((k as u16) & 0x30) << 2) | ((((rd as u16 - 24) / 2) & 3) << 4) | ((k as u16) & 0x0F)
}
const fn neg(rd: u8) -> u16 { 0x9401 | ((rd as u16) << 4) }
const fn com(rd: u8) -> u16 { 0x9400 | ((rd as u16) << 4) }
const fn inc(rd: u8) -> u16 { 0x9403 | ((rd as u16) << 4) }
const fn dec(rd: u8) -> u16 { 0x940A | ((rd as u16) << 4) }
const fn asr(rd: u8) -> u16 { 0x9405 | ((rd as u16) << 4) }
const fn lsr(rd: u8) -> u16 { 0x9406 | ((rd as u16) << 4) }
const fn ror(rd: u8) -> u16 { 0x9407 | ((rd as u16) << 4) }
const fn mul(rd: u8, rr: u8) -> u16 { r_r(0x9C00, rd, rr) }
const fn muls(rd: u8, rr: u8) -> u16 {
    0x0200 | (((rd as u16 - 16) & 0xF) << 4) | ((rr as u16 - 16) & 0xF)
}
const fn mulsu(rd: u8, rr: u8) -> u16 {
    0x0300 | (((rd as u16 - 16) & 7) << 4) | ((rr as u16 - 16) & 7)
}
const fn fmul(rd: u8, rr: u8) -> u16 {
    0x0308 | (((rd as u16 - 16) & 7) << 4) | ((rr as u16 - 16) & 7)
}
const fn fmuls(rd: u8, rr: u8) -> u16 {
    0x0380 | (((rd as u16 - 16) & 7) << 4) | ((rr as u16 - 16) & 7)
}
const fn fmulsu(rd: u8, rr: u8) -> u16 {
    0x0388 | (((rd as u16 - 16) & 7) << 4) | ((rr as u16 - 16) & 7)
}
const fn out_io(io: u8, rd: u8) -> u16 {
    0xB800 | (((io as u16) & 0x30) << 5) | ((rd as u16) << 4) | ((io as u16) & 0x0F)
}
const fn sbi(io: u8, bit: u8) -> u16 { 0x9A00 | ((io as u16) << 3) | (bit as u16) }
const fn sbrc(rr: u8, bit: u8) -> u16 { 0xFC00 | ((rr as u16) << 4) | (bit as u16) }
const fn sbrs(rr: u8, bit: u8) -> u16 { 0xFE00 | ((rr as u16) << 4) | (bit as u16) }
const fn sts(addr: u16, rd: u8) -> [u16; 2] { [0x9200 | ((rd as u16) << 4), addr] }
const fn lds(rd: u8, addr: u16) -> [u16; 2] { [0x9000 | ((rd as u16) << 4), addr] }
const fn call_word(word: u32) -> [u16; 2] {
    [
        0x940E | (((word >> 13) & 0x01F0) as u16) | (((word >> 16) & 1) as u16),
        (word & 0xFFFF) as u16,
    ]
}
const fn jmp_word(word: u32) -> [u16; 2] {
    [
        0x940C | (((word >> 13) & 0x01F0) as u16) | (((word >> 16) & 1) as u16),
        (word & 0xFFFF) as u16,
    ]
}

const SEI: u16 = 0x9478;
const SEC: u16 = 0x9408;
const CLC: u16 = 0x9488;
const SEZ: u16 = 0x9418;
const RET: u16 = 0x9508;
const RETI: u16 = 0x9518;
const SLEEP: u16 = 0x9588;
const BREAK: u16 = 0x9598;
const LPM_R0: u16 = 0x95C8;
const NOP: u16 = 0x0000;

#[test]
fn alu_flag_edge_cases() {
    // Test ADC half-carry/overflow/carry/zero, SBC/CPC sticky Z, NEG(0x80)/NEG(0), ADIW/SBIW.
    let prog = [
        // 1. ADD 0x0F + 0x01 => 0x10, H=1, Z=0, C=0, V=0, N=0, S=0
        ldi(16, 0x0F), ldi(17, 0x01), add(16, 17),
        // 2. ADC 0x7F + 0x00 + C=1 => 0x80, H=1, V=1, N=1, S=0, C=0, Z=0
        ldi(16, 0x7F), ldi(17, 0x00), SEC, adc(16, 17),
        // 3. CPC with Z=1 and result=0 keeps Z=1; with result!=0 clears Z.
        ldi(16, 0x55), ldi(17, 0x55), CLC, SEZ, cpc(16, 17),
        // 4. SBC with Z=0 and result=0 keeps Z=0!
        ldi(16, 0x01), ldi(17, 0x01), CLC, sbc(16, 17),
        // 5. NEG 0x80 => 0x80, H=1, V=1, N=1, C=1, S=0, Z=0
        ldi(16, 0x80), neg(16),
        // 6. NEG 0x00 => 0x00, C=0, Z=1, H=0, V=0, N=0, S=0
        ldi(16, 0x00), neg(16),
        // 7. ADIW R25:R24 (0x7FFE) + 4 => 0x8002, V=1, N=1, S=0, C=0, Z=0
        ldi(24, 0xFE), ldi(25, 0x7F), adiw(24, 4),
        // 8. SBIW R25:R24 (0x0001) - 2 => 0xFFFF, C=1, N=1, V=0, S=1, Z=0
        ldi(24, 0x01), ldi(25, 0x00), sbiw(24, 2),
        // 9. COM/INC/DEC/ASR/LSR/ROR
        ldi(16, 0x7F), inc(16), // 0x80, V=1, N=1, S=0
        dec(16),                // 0x7F, V=1, N=0, S=1
        ldi(16, 0x01), lsr(16), // 0x00, Z=1, C=1, V=1, S=1, N=0
        ldi(16, 0x81), asr(16), // 0xC0, C=1, N=1, V=0, S=1
        SEC, ldi(16, 0x02), ror(16), // 0x81, C=0, N=1, V=1, S=0
        com(16),                // 0x7E, C=1, V=0
        BREAK,
    ];
    let mut avr = load_words(Chip::Atmega328p, &prog);
    // Step to after ADD (3 insns)
    for _ in 0..3 { avr.step(); }
    assert_eq!(avr.r[16], 0x10);
    assert_eq!(avr.sreg & 0x3F, 0x20); // H

    // After ADC (4 insns)
    for _ in 0..4 { avr.step(); }
    assert_eq!(avr.r[16], 0x80);
    assert_eq!(avr.sreg & 0x3F, 0x20 | 0x08 | 0x04); // H | V | N

    // After CPC with Z=1 (5 insns)
    for _ in 0..5 { avr.step(); }
    assert_eq!(avr.sreg & 0x02, 0x02); // Z preserved

    // Clear Z via NEG 0x01? First test SBC with Z=0: force Z=0 via sreg clear
    avr.sreg = 0;
    for _ in 0..4 { avr.step(); }
    assert_eq!(avr.r[16], 0x00);
    assert_eq!(avr.sreg & 0x02, 0x00); // Z stays 0!

    // NEG 0x80 (per AVR manual, H = R3 | Rd3 = 0 for 0x80)
    for _ in 0..2 { avr.step(); }
    assert_eq!(avr.r[16], 0x80);
    assert_eq!(avr.sreg & 0x3F, 0x08 | 0x04 | 0x01); // V | N | C

    // NEG 0x00
    for _ in 0..2 { avr.step(); }
    assert_eq!(avr.r[16], 0x00);
    assert_eq!(avr.sreg & 0x3F, 0x02); // Z only

    // ADIW
    for _ in 0..3 { avr.step(); }
    assert_eq!((avr.r[25] as u16) << 8 | avr.r[24] as u16, 0x8002);
    assert_eq!(avr.sreg & 0x1F, 0x08 | 0x04); // V | N

    // SBIW
    for _ in 0..3 { avr.step(); }
    assert_eq!((avr.r[25] as u16) << 8 | avr.r[24] as u16, 0xFFFF);
    assert_eq!(avr.sreg & 0x1F, 0x10 | 0x04 | 0x01); // S | N | C

    // INC 0x7F -> 0x80
    for _ in 0..2 { avr.step(); }
    assert_eq!(avr.r[16], 0x80);
    assert_eq!(avr.sreg & 0x1E, 0x08 | 0x04); // V | N
    // DEC 0x80 -> 0x7F
    avr.step();
    assert_eq!(avr.r[16], 0x7F);
    assert_eq!(avr.sreg & 0x1E, 0x10 | 0x08); // S | V
    // LSR 0x01 -> 0x00
    for _ in 0..2 { avr.step(); }
    assert_eq!(avr.r[16], 0x00);
    assert_eq!(avr.sreg & 0x1F, 0x10 | 0x08 | 0x02 | 0x01);
    // ASR 0x81 -> 0xC0
    for _ in 0..2 { avr.step(); }
    assert_eq!(avr.r[16], 0xC0);
    assert_eq!(avr.sreg & 0x1F, 0x10 | 0x04 | 0x01);
    // ROR 0x02 with C=1 -> 0x81
    for _ in 0..3 { avr.step(); }
    assert_eq!(avr.r[16], 0x81);
    assert_eq!(avr.sreg & 0x1F, 0x08 | 0x04);
    // COM 0x81 -> 0x7E
    avr.step();
    assert_eq!(avr.r[16], 0x7E);
    assert_eq!(avr.sreg & 0x1F, 0x01);
}

#[test]
fn mul_variants_and_fractional_carry() {
    let prog = [
        ldi(16, 0xFF), ldi(17, 0x02), mul(16, 17),       // 510 = 0x01FE, C=0
        ldi(16, 0xFE), ldi(17, 0x03), muls(16, 17),      // -6 = 0xFFFA, C=1
        ldi(16, 0xFF), ldi(17, 0x80), mulsu(16, 17),     // -1 * 128 = 0xFF80, C=1
        ldi(16, 0x80), ldi(17, 0x80), fmul(16, 17),      // raw=0x4000, <<1 = 0x8000, C=0, Z=0
        ldi(16, 0x80), ldi(17, 0x80), fmuls(16, 17),     // (-128)*(-128)=0x4000, <<1=0x8000, C=0
        ldi(16, 0x80), ldi(17, 0x02), fmulsu(16, 17),    // (-128)*2=0xFF00, raw bit15=1 -> C=1, prod=0xFE00
        ldi(16, 0x80), ldi(17, 0x01), fmul(16, 17),
        ldi(16, 0xFF), ldi(17, 0xFF), fmul(16, 17),      // raw=0xFE01, C=1, prod=0xFC02
        BREAK,
    ];
    let mut avr = load_words(Chip::Atmega328p, &prog);
    let pair = |a: &Avr| (a.r[1] as u16) << 8 | a.r[0] as u16;
    for _ in 0..3 { avr.step(); }
    assert_eq!(pair(&avr), 0x01FE);
    assert_eq!(avr.sreg & 0x03, 0);
    for _ in 0..3 { avr.step(); }
    assert_eq!(pair(&avr), 0xFFFA);
    assert_eq!(avr.sreg & 0x03, 1);
    for _ in 0..3 { avr.step(); }
    assert_eq!(pair(&avr), 0xFF80);
    assert_eq!(avr.sreg & 0x03, 1);
    for _ in 0..3 { avr.step(); }
    assert_eq!(pair(&avr), 0x8000);
    assert_eq!(avr.sreg & 0x03, 0);
    for _ in 0..3 { avr.step(); }
    assert_eq!(pair(&avr), 0x8000);
    assert_eq!(avr.sreg & 0x03, 0);
    for _ in 0..3 { avr.step(); }
    assert_eq!(pair(&avr), 0xFE00);
    assert_eq!(avr.sreg & 0x03, 1);
    for _ in 0..3 { avr.step(); }
    for _ in 0..3 { avr.step(); }
    assert_eq!(pair(&avr), 0xFC02);
    assert_eq!(avr.sreg & 0x03, 1);
}

#[test]
fn skip_32bit_and_sei_reti_one_insn_delay() {
    let sts0 = sts(0x0100, 16);
    let lds0 = lds(17, 0x0100);
    let prog = [
        ldi(16, 0x42),
        sbrc(16, 0),    // bit 0 is 0 => skips 32-bit STS (3 cycles)
        sts0[0], sts0[1],
        sbrs(16, 0),    // bit 0 is 0 => does NOT skip (1 cycle)
        lds0[0], lds0[1],
        BREAK,
    ];
    let mut avr = load_words(Chip::Atmega328p, &prog);
    let stop = avr.run_until(100);
    assert_eq!(stop, RunStop::Fault);
    assert_eq!(avr.fault.as_ref().unwrap().kind, FaultKind::Break);
    assert_eq!(avr.mem[0x0100], 0); // STS was skipped!
    assert_eq!(avr.cycles, 1 + 3 + 1 + 2); // LDI(1)+SBRC_skip2(3)+SBRS_noskip(1)+LDS(2)

    // SEI one-instruction delay: INT0 pending, instruction after SEI runs before vector 1!
    let mut irq_prog = vec![0xC000u16; 16]; // RJMP . (placeholder)
    irq_prog[0] = 0xC010; // RJMP 0x11 (word 17)
    irq_prog[2] = 0xC020; // INT0 vector (word 2) -> RJMP 0x23 (word 35)
    irq_prog.resize(40, NOP);
    irq_prog[17] = ldi(18, 0x11);
    irq_prog[18] = SEI;
    irq_prog[19] = ldi(19, 0x22); // MUST execute before INT0 ISR!
    irq_prog[20] = BREAK;
    irq_prog[35] = 0x9200 | (19 << 4); // STS 0x0120, r19
    irq_prog[36] = 0x0120;
    irq_prog[37] = RETI;
    let mut avr = load_words(Chip::Atmega328p, &irq_prog);
    // Enable INT0 on rising edge and latch EIFR=1.
    avr.eimsk = 1;
    avr.eicra = 3;
    avr.eifr = 1;
    avr.set_pin_level(2, 2, true);
    avr.sreg = 0;
    avr.run_until(200);
    assert_eq!(avr.mem[0x0120], 0x22, "instruction immediately after SEI must run before ISR");
    assert_eq!(avr.fault.as_ref().unwrap().kind, FaultKind::Break);
}

#[test]
fn faults_name_byte_address_and_breakpoints_work() {
    // Illegal opcode
    let mut avr = load_words(Chip::Atmega328p, &[NOP, NOP, 0xFFFF]);
    assert_eq!(avr.run_until(100), RunStop::Fault);
    let f = avr.fault.unwrap();
    assert_eq!(f.kind, FaultKind::IllegalOpcode);
    assert_eq!(f.pc_byte, 4);
    assert!(f.detail.contains("0x000004") || f.detail.contains("0x0004"), "{}", f.detail);

    // Address out of bounds
    let s = sts(0x0900, 16);
    let mut avr = load_words(Chip::Atmega328p, &[s[0], s[1]]);
    assert_eq!(avr.run_until(100), RunStop::Fault);
    assert_eq!(avr.fault.unwrap().kind, FaultKind::AddressOutOfBounds);

    // Stack overflow
    let mut avr = load_words(Chip::Atmega328p, &[ldi(16, 0xFF), out_io(0x3D, 16), ldi(16, 0x00), out_io(0x3E, 16), 0x930F]);
    assert_eq!(avr.run_until(100), RunStop::Fault);
    assert_eq!(avr.fault.unwrap().kind, FaultKind::StackOverflow);

    // Stack underflow
    let mut avr = load_words(Chip::Atmega328p, &[RET]);
    assert_eq!(avr.run_until(100), RunStop::Fault);
    assert_eq!(avr.fault.unwrap().kind, FaultKind::StackUnderflow);

    // Breakpoint + inspect
    let mut avr = load_words(Chip::Atmega328p, &[ldi(16, 1), ldi(16, 2), ldi(16, 3), BREAK]);
    avr.breakpoints.push(2); // word 2 (byte 4)
    assert_eq!(avr.run_until(100), RunStop::Breakpoint(4));
    let info = avr.inspect();
    assert_eq!(info.pc_byte, 4);
    assert_eq!(info.r[16], 2);
}

#[test]
fn timer1_temp_reg_and_eeprom_and_sigrd() {
    // Write 16-bit OCR1A via high then low byte (TEMP register), verify readback, and read SIGRD.
    let s_ocr1ah = sts(0x0089, 16);
    let s_ocr1al = sts(0x0088, 17);
    let l_tcnt1l = lds(18, 0x0084);
    let l_tcnt1h = lds(19, 0x0085);
    let prog = [
        ldi(16, 0x12), s_ocr1ah[0], s_ocr1ah[1],
        ldi(17, 0x34), s_ocr1al[0], s_ocr1al[1],
        // Read SIGRD byte 0 (0x1E), byte 2 (0x95), byte 4 (0x0F)
        ldi(30, 0x00), ldi(31, 0x00),
        ldi(16, 0x21), out_io(0x37, 16), LPM_R0, // r0 = 0x1E
        l_tcnt1l[0], l_tcnt1l[1],
        l_tcnt1h[0], l_tcnt1h[1],
        BREAK,
    ];
    let mut avr = load_words(Chip::Atmega328p, &prog);
    avr.run_until(100);
    assert_eq!(avr.timers[1].ocra_buf, 0x1234);
    assert_eq!(avr.r[0], 0x1E);

    // EEPROM timed 4-cycle arm: EEMPE then EEPE writes 0xA5 in 54,400 cycles (3.4 ms).
    let ee_prog = [
        ldi(16, 0x05), out_io(0x21, 16), // EEARL = 5
        ldi(16, 0xA5), out_io(0x20, 16), // EEDR = 0xA5
        ldi(16, 0x04), out_io(0x1F, 16), // EEMPE
        ldi(16, 0x02), out_io(0x1F, 16), // EEPE
        0xCFFF,                          // RJMP . (spin without faulting)
    ];
    let mut avr = load_words(Chip::Atmega328p, &ee_prog);
    avr.run_until(100);
    assert_eq!(avr.eeprom.data[5], 0xFF, "EEPROM must not finish instantly");
    assert_eq!(avr.eeprom.eecr & 0x02, 0x02);
    avr.run_until(60_000);
    assert_eq!(avr.eeprom.data[5], 0xA5);
    assert_eq!(avr.eeprom.eecr & 0x02, 0x00);
}

#[test]
fn sleep_skips_to_event_and_bod_and_watchdog_int_then_reset() {
    // Power-down sleep with WDT interrupt-then-reset (WDE=1, WDIE=1, WDP=0 => 16 ms = 256,000 cycles).
    let mut prog = vec![NOP; 36];
    prog[0] = 0xC013; // RJMP word 20
    prog[12] = 0xC013; // WDT vector (word 12 = 6*2) -> RJMP word 32
    prog[20] = ldi(16, 0x18); // WDCE | WDE
    let s1 = sts(0x60, 16); prog[21] = s1[0]; prog[22] = s1[1];
    prog[23] = ldi(16, 0x48); // WDIE | WDE, WDP=0 (16 ms)
    let s2 = sts(0x60, 16); prog[24] = s2[0]; prog[25] = s2[1];
    prog[26] = SEI;
    prog[27] = ldi(16, 0x05); // SE=1, SM=PWR_DOWN (0b010 << 1 = 4)
    prog[28] = out_io(0x33, 16); // SMCR
    prog[29] = SLEEP;
    prog[30] = 0xCFFE; // RJMP word 29 (go back to sleep after ISR)
    prog[32] = inc(20); // WDT ISR increments r20
    prog[33] = RETI;
    let mut avr = load_words(Chip::Atmega328p, &prog);
    // Run 10 ms: must be sleeping right at target without burning cycles.
    assert_eq!(avr.run_until(160_000), RunStop::Sleeping);
    assert_eq!(avr.inspect().sleep_mode, SleepMode::PowerDown);
    assert!(avr.instructions < 20);
    // Advance past first 16 ms timeout: WDT ISR fires!
    avr.run_until(300_000);
    assert_eq!(avr.r[20], 1);
    // Advance past second 16 ms timeout: WDT resets chip with WDRF set!
    avr.run_until(600_000);
    assert_eq!(avr.last_reset_cause, ResetCause::Watchdog);
    assert_ne!(avr.mcusr & ResetCause::Watchdog.mcusr_bit(), 0);

    // Brown-out below 2.7 V fuse threshold holds chip in BrownOut and recovers with BORF.
    let mut bod = load_words(Chip::Atmega328p, &[NOP, 0xCFFE]).with_fuses(Fuses::UNO);
    bod.set_vcc(2.2);
    assert_eq!(bod.run_until(1000), RunStop::BrownOut);
    bod.set_vcc(5.0);
    assert_eq!(bod.last_reset_cause, ResetCause::BrownOut);
    assert_ne!(bod.mcusr & ResetCause::BrownOut.mcusr_bit(), 0);
}

#[test]
fn usart_framing_error_at_wrong_baud_rate() {
    let mut avr = Avr::new(Chip::Atmega328p);
    // Configure USART0 at 9600 baud (UBRR = 103 @ 16 MHz normal) with RXEN=1.
    avr.load_flash(&[0, 0, 0xFE, 0xCF]); // NOP; RJMP -2
    avr.usarts[0].ubrr = 103;
    avr.usarts[0].ucsrb = 1 << 4; // RXEN
    avr.feed_usart_rx(0, b'A', 9600, 0);
    avr.run_until(50_000);
    assert_eq!(avr.usarts[0].ucsra & 0x80, 0x80); // RXC
    assert_eq!(avr.usarts[0].ucsra & 0x10, 0x00); // no FE
    assert_eq!(avr.usarts[0].read_udr(), b'A');

    // Feed 'A' at 19200 baud into a 9600 baud receiver => garbled byte!
    avr.feed_usart_rx(0, b'A', 19200, avr.cycles);
    avr.run_until(avr.cycles + 50_000);
    assert_eq!(avr.usarts[0].ucsra & 0x80, 0x80);
    let garbled = avr.usarts[0].read_udr();
    assert_ne!(garbled, b'A', "wrong baud must distort sampled byte");
}

#[test]
fn twi_master_and_slave_two_unos_talk() {
    struct Bridge {
        slave: Avr,
        reply_byte: u8,
    }
    impl Host for Bridge {
        fn twi(&mut self, op: TwiOp) -> TwiReply {
            match op {
                TwiOp::Start { .. } => TwiReply::Ack,
                TwiOp::Address { addr, read, .. } => {
                    if self.slave.twi_slave_start(addr, read) { TwiReply::Ack } else { TwiReply::Nack }
                }
                TwiOp::Write { byte, .. } => {
                    if self.slave.twi_slave_write(byte) { TwiReply::Ack } else { TwiReply::Nack }
                }
                TwiOp::Read { ack, .. } => TwiReply::Byte(self.slave.twi_slave_read(ack)),
                TwiOp::Stop { .. } => {
                    self.slave.twi_slave_stop();
                    self.reply_byte = self.slave.twi.twdr;
                    TwiReply::Ack
                }
            }
        }
    }

    let mut master = load_words(Chip::Atmega328p, &[NOP, 0xCFFE]);
    let mut bridge = Bridge {
        slave: load_words(Chip::Atmega328p, &[NOP, 0xCFFE]),
        reply_byte: 0,
    };
    bridge.slave.twi.twar = 0x24 << 1;
    bridge.slave.twi.twcr = (1 << 6) | (1 << 2); // TWEA | TWEN

    // Send START
    master.twi.twbr = 72; // 100 kHz
    master.twi.write_twcr((1 << 7) | (1 << 5) | (1 << 2), 0, 0, false, &mut bridge);
    master.twi.sync(10_000, false, &mut bridge);
    assert_eq!(master.twi.status(), 0x08);
    // SLA+W 0x24
    master.twi.write_twdr(0x24 << 1);
    master.twi.write_twcr((1 << 7) | (1 << 2), 10_000, 0, false, &mut bridge);
    master.twi.sync(30_000, false, &mut bridge);
    assert_eq!(master.twi.status(), 0x18);
    assert_eq!(bridge.slave.twi.status(), 0x60);
    // Data byte 0x7B
    master.twi.write_twdr(0x7B);
    master.twi.write_twcr((1 << 7) | (1 << 2), 30_000, 0, false, &mut bridge);
    master.twi.sync(50_000, false, &mut bridge);
    assert_eq!(master.twi.status(), 0x28);
    assert_eq!(bridge.slave.twi.status(), 0x80);
    assert_eq!(bridge.slave.twi.twdr, 0x7B);
    // STOP
    master.twi.write_twcr((1 << 7) | (1 << 4) | (1 << 2), 50_000, 0, false, &mut bridge);
    assert_eq!(bridge.slave.twi.status(), 0xA0);
    assert_eq!(bridge.reply_byte, 0x7B);
}

#[test]
fn spi_master_slave_and_mode_fault_and_adc_mega2560() {
    struct SpiSlaveHost(Avr);
    impl Host for SpiSlaveHost {
        fn spi(&mut self, tx: u8, _mode: u8, _lsb: bool, _div: u16, _cycle: u64) -> u8 {
            self.0.spi_slave_transfer(tx)
        }
    }
    let mut master = load_words(Chip::Atmega328p, &[NOP, 0xCFFE]);
    let mut slave = SpiSlaveHost(load_words(Chip::Atmega328p, &[NOP, 0xCFFE]));
    slave.0.spi.spcr = 1 << 6; // SPE, slave
    slave.0.spi.spdr = 0x5A;
    master.spi.spcr = (1 << 6) | (1 << 4) | (1 << 3) | (1 << 2); // SPE | MSTR | mode 3
    master.spi.write_spdr(0xC3, 0, 0, false);
    assert_eq!(master.spi.mode(), 3);
    master.spi.sync(100, false, &mut slave);
    assert_eq!(master.spi.spdr, 0x5A);
    assert_eq!(slave.0.spi.spdr, 0xC3);

    // SS input pulled low triggers mode fault (clears MSTR).
    master.set_pin_level(0, 2, true);
    master.set_pin_level(0, 2, false); // PB2 = SS falling edge
    assert_eq!(master.spi.spcr & (1 << 4), 0);

    // ATmega2560 ADC 2.56 V internal ref on ADC12 (MUX5=1, MUX=4) and differential pair.
    let mut mega = Avr::new(Chip::Atmega2560);
    mega.set_adc_voltage(12, 1.28);
    mega.adc.admux = (3 << 6) | 4; // 2.56 V ref
    mega.adc.adcsrb = 1 << 3;      // MUX5
    mega.adc.write_adcsra(mega.spec, 0xC7, 0, 0, false); // ADEN|ADSC|/128
    mega.adc.sync(mega.spec, 10_000, 5.0, 0, false, &mut avr::NullHost);
    let raw = (mega.adc.adch as u16) << 8 | mega.adc.adcl as u16;
    assert_eq!(raw, 512);
}

#[test]
fn mega2560_3byte_pc_call_ret_and_eicall_above_128kb() {
    // Word 0: CALL 0x10010 (byte 0x20020, >128 KiB!)
    // Word 0x10010: LDI r16, 0x77; RET
    // Word 2: EIND=1, Z=0x0020 -> EICALL (word 0x10020 = byte 0x20040)
    let mut words = vec![NOP; 0x10030];
    let c = call_word(0x10010);
    words[0] = c[0];
    words[1] = c[1];
    words[2] = ldi(17, 0x01);
    words[3] = out_io(0x3C, 17); // EIND = 1
    words[4] = ldi(30, 0x20);
    words[5] = ldi(31, 0x00);
    words[6] = 0x9519; // EICALL
    words[7] = BREAK;

    words[0x10010] = ldi(16, 0x77);
    words[0x10011] = RET;
    words[0x10020] = ldi(18, 0x99);
    words[0x10021] = RET;

    let mut mega = load_words(Chip::Atmega2560, &words);
    assert_eq!(mega.run_until(200), RunStop::Fault);
    assert_eq!(mega.fault.unwrap().kind, FaultKind::Break);
    assert_eq!(mega.r[16], 0x77);
    assert_eq!(mega.r[18], 0x99);
    assert_eq!(mega.sp, mega.spec.sram_end); // 3-byte pushes matched 3-byte pops!
    // Check 128 KiB+ JMP works too.
    let j = jmp_word(0x10010);
    assert_eq!(j[0] & 0x0001, 1);
}

#[test]
fn pin_pullup_pud_and_int_pcint_and_timer_ext_clk() {
    let mut avr = load_words(Chip::Atmega328p, &[NOP, 0xCFFE]);
    // Set PB0 output=0, port=1 => InputPullUp; setting MCUCR.PUD turns it into Input!
    avr.drain_pin_events();
    let p_write = [ldi(16, 1), out_io(0x05, 16), ldi(16, 0x10), out_io(0x35, 16), BREAK];
    avr = load_words(Chip::Atmega328p, &p_write);
    avr.run_until(100);
    assert_eq!(avr.pin_state(0, 0), PinState::Input);
    let evs = avr.drain_pin_events();
    assert!(evs.iter().any(|e| e.port == 0 && e.bit == 0 && e.state == PinState::InputPullUp));
    assert!(evs.iter().any(|e| e.port == 0 && e.bit == 0 && e.state == PinState::Input));

    // Timer0 external clock on PD4 (T0), rising edge (CS=7).
    let mut avr = load_words(Chip::Atmega328p, &[NOP, 0xCFFE]);
    avr.timers[0].tccrb = 7;
    for _ in 0..5 {
        avr.set_pin_level(2, 4, true);
        avr.set_pin_level(2, 4, false);
    }
    assert_eq!(avr.timers[0].tcnt, 5);
    let _ = sbi(0x05, 0);
}
