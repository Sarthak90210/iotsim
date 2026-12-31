//! Static hardware descriptions for ATmega328P and ATmega2560.
//! Register addresses, bit positions, and vector numbers come directly from
//! avr-gcc's `iom328p.h`, `iomxx0_1.h`, and `iom2560.h`.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Chip {
    Atmega328p,
    Atmega2560,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Fuses {
    pub low: u8,
    pub high: u8,
    pub ext: u8,
}

impl Fuses {
    /// Arduino Uno: lfuse=0xFF, hfuse=0xDE, efuse=0xFD (BOD 2.7 V, no CKDIV8).
    pub const UNO: Self = Self { low: 0xFF, high: 0xDE, ext: 0xFD };
    /// Arduino Nano / Pro Mini: lfuse=0xFF, hfuse=0xDA, efuse=0xFD.
    pub const NANO: Self = Self { low: 0xFF, high: 0xDA, ext: 0xFD };
    /// Arduino Mega 2560: lfuse=0xFF, hfuse=0xD8, efuse=0xFD.
    pub const MEGA2560: Self = Self { low: 0xFF, high: 0xD8, ext: 0xFD };

    /// Typical BOD trigger voltage from EFUSE BODLEVEL[2:0] (datasheet Tables 29-17 / 31-18).
    pub fn bod_volts(self) -> Option<f64> {
        match self.ext & 0x07 {
            0b110 => Some(1.8),
            0b101 => Some(2.7),
            0b100 => Some(4.3),
            _ => None,
        }
    }

    pub fn ckdiv8(self) -> bool { self.low & 0x80 == 0 }
    pub fn wdton(self) -> bool { self.high & 0x10 == 0 }
    pub fn boot_sz(self) -> u8 { (self.high >> 1) & 0x03 }
    pub fn bootrst(self) -> bool { self.high & 0x01 == 0 }
}

/// Port index constants (ATmega328P uses B/C/D = 0..3; ATmega2560 uses A..L skipping I = 0..11).
pub const MAX_PORTS: usize = 11;
pub const MAX_TIMERS: usize = 6;
pub const MAX_USARTS: usize = 4;
pub const NO_PIN: (u8, u8) = (0xFF, 0xFF);

#[derive(Clone, Copy, Debug)]
pub struct PortSpec {
    pub name: char,
    pub pin_addr: u16,
    pub ddr_addr: u16,
    pub port_addr: u16,
    pub valid_mask: u8,
}

#[derive(Clone, Copy, Debug)]
pub struct TimerSpec {
    pub id: u8,
    pub is_16bit: bool,
    pub has_c: bool,
    pub is_async: bool,
    pub tccra: u16,
    pub tccrb: u16,
    pub tccrc: u16, // 0 for 8-bit
    pub tcnt: u16,
    pub icr: u16,   // 0 for 8-bit
    pub ocra: u16,
    pub ocrb: u16,
    pub ocrc: u16,  // 0 if !has_c
    pub timsk: u16,
    pub tifr: u16,
    pub prr_idx: u8,
    pub prr_bit: u8,
    pub vec_ovf: u8,
    pub vec_compa: u8,
    pub vec_compb: u8,
    pub vec_compc: u8,
    pub vec_capt: u8,
    pub oc_a: (u8, u8),
    pub oc_b: (u8, u8),
    pub oc_c: (u8, u8),
    pub ext_clk: (u8, u8),
    pub icp: (u8, u8),
}

#[derive(Clone, Copy, Debug)]
pub struct UsartSpec {
    pub id: u8,
    pub ucsra: u16,
    pub ucsrb: u16,
    pub ucsrc: u16,
    pub ubrrl: u16,
    pub ubrrh: u16,
    pub udr: u16,
    pub prr_idx: u8,
    pub prr_bit: u8,
    pub vec_rx: u8,
    pub vec_udre: u8,
    pub vec_tx: u8,
    pub rx_pin: (u8, u8),
    pub tx_pin: (u8, u8),
}

#[derive(Clone, Copy, Debug)]
pub struct ChipSpec {
    pub chip: Chip,
    pub name: &'static str,
    pub flash_bytes: usize,
    pub page_bytes: usize,
    pub sram_start: u16,
    pub sram_end: u16,
    pub eeprom_bytes: usize,
    pub eeprom_page: usize,
    pub pc_bytes: u8, // 2 (ATmega328P) or 3 (ATmega2560)
    pub signature: [u8; 3],
    pub default_fuses: Fuses,
    pub has_rampz: bool,
    pub has_eind: bool,
    pub has_prr1: bool,
    pub has_eicrb: bool,
    pub has_mux5: bool,
    pub has_didr2: bool,
    pub vec_count: u8,
    pub vec_wdt: u8,
    pub vec_spi: u8,
    pub vec_ac: u8,
    pub vec_adc: u8,
    pub vec_ee: u8,
    pub vec_twi: u8,
    pub vec_spm: u8,
    pub vec_int0: u8,
    pub vec_pcint0: u8,
    pub ports: &'static [PortSpec],
    pub timers: &'static [TimerSpec],
    pub usarts: &'static [UsartSpec],
    pub int_pins: &'static [(u8, u8)],
    pub pcint_pins: &'static [(u8, u8)], // index 0..23
    pub spi_ss: (u8, u8),
    pub spi_mosi: (u8, u8),
    pub spi_miso: (u8, u8),
    pub spi_sck: (u8, u8),
    pub twi_sda: (u8, u8),
    pub twi_scl: (u8, u8),
    pub ain0: (u8, u8),
    pub ain1: (u8, u8),
    /// Port/bit for ADC0..7 (and ADC8..15 on ATmega2560). NO_PIN for analog-only pins (328P ADC6/7).
    pub adc_pins: &'static [(u8, u8)],
    pub eear_mask: u16,
    pub int_mask: u8,
}

impl ChipSpec {
    pub fn flash_words(&self) -> usize { self.flash_bytes / 2 }

    /// Bootloader start word address from BOOTSZ[1:0] (ATmega328P/2560 datasheets).
    pub fn boot_word_addr(&self, boot_sz: u8) -> u32 {
        let boot_words = match self.chip {
            Chip::Atmega328p => match boot_sz & 3 {
                0 => 2048,
                1 => 1024,
                2 => 512,
                _ => 256,
            },
            Chip::Atmega2560 => match boot_sz & 3 {
                0 => 4096,
                1 => 2048,
                2 => 1024,
                _ => 512,
            },
        };
        (self.flash_words() - boot_words) as u32
    }

    pub fn rww_end_byte(&self) -> usize {
        self.boot_word_addr(0) as usize * 2
    }
}

// Common IO data-space addresses (SFR_IO8(x) = x + 0x20, SFR_MEM8(x) = x).
pub mod reg {
    pub const TIFR0: u16 = 0x35;
    pub const PCIFR: u16 = 0x3B;
    pub const EIFR: u16 = 0x3C;
    pub const EIMSK: u16 = 0x3D;
    pub const GPIOR0: u16 = 0x3E;
    pub const EECR: u16 = 0x3F;
    pub const EEDR: u16 = 0x40;
    pub const EEARL: u16 = 0x41;
    pub const EEARH: u16 = 0x42;
    pub const GTCCR: u16 = 0x43;
    pub const GPIOR1: u16 = 0x4A;
    pub const GPIOR2: u16 = 0x4B;
    pub const SPCR: u16 = 0x4C;
    pub const SPSR: u16 = 0x4D;
    pub const SPDR: u16 = 0x4E;
    pub const ACSR: u16 = 0x50;
    pub const SMCR: u16 = 0x53;
    pub const MCUSR: u16 = 0x54;
    pub const MCUCR: u16 = 0x55;
    pub const SPMCSR: u16 = 0x57;
    pub const RAMPZ: u16 = 0x5B;
    pub const EIND: u16 = 0x5C;
    pub const SPL: u16 = 0x5D;
    pub const SPH: u16 = 0x5E;
    pub const SREG: u16 = 0x5F;

    pub const WDTCSR: u16 = 0x60;
    pub const CLKPR: u16 = 0x61;
    pub const PRR0: u16 = 0x64;
    pub const PRR1: u16 = 0x65;
    pub const OSCCAL: u16 = 0x66;
    pub const PCICR: u16 = 0x68;
    pub const EICRA: u16 = 0x69;
    pub const EICRB: u16 = 0x6A;
    pub const PCMSK0: u16 = 0x6B;
    pub const PCMSK1: u16 = 0x6C;
    pub const PCMSK2: u16 = 0x6D;
    pub const ADCL: u16 = 0x78;
    pub const ADCH: u16 = 0x79;
    pub const ADCSRA: u16 = 0x7A;
    pub const ADCSRB: u16 = 0x7B;
    pub const ADMUX: u16 = 0x7C;
    pub const DIDR2: u16 = 0x7D;
    pub const DIDR0: u16 = 0x7E;
    pub const DIDR1: u16 = 0x7F;
    pub const ASSR: u16 = 0xB6;
    pub const TWBR: u16 = 0xB8;
    pub const TWSR: u16 = 0xB9;
    pub const TWAR: u16 = 0xBA;
    pub const TWDR: u16 = 0xBB;
    pub const TWCR: u16 = 0xBC;
    pub const TWAMR: u16 = 0xBD;
}

// ---------- ATmega328P ----------
// Port indices: 0=B, 1=C, 2=D.
const M328P_PORTS: &[PortSpec] = &[
    PortSpec { name: 'B', pin_addr: 0x23, ddr_addr: 0x24, port_addr: 0x25, valid_mask: 0xFF },
    PortSpec { name: 'C', pin_addr: 0x26, ddr_addr: 0x27, port_addr: 0x28, valid_mask: 0x7F },
    PortSpec { name: 'D', pin_addr: 0x29, ddr_addr: 0x2A, port_addr: 0x2B, valid_mask: 0xFF },
];

const M328P_TIMERS: &[TimerSpec] = &[
    TimerSpec {
        id: 0, is_16bit: false, has_c: false, is_async: false,
        tccra: 0x44, tccrb: 0x45, tccrc: 0, tcnt: 0x46, icr: 0, ocra: 0x47, ocrb: 0x48, ocrc: 0,
        timsk: 0x6E, tifr: 0x35, prr_idx: 0, prr_bit: 5,
        vec_ovf: 16, vec_compa: 14, vec_compb: 15, vec_compc: 0, vec_capt: 0,
        oc_a: (2, 6), oc_b: (2, 5), oc_c: NO_PIN, ext_clk: (2, 4), icp: NO_PIN,
    },
    TimerSpec {
        id: 1, is_16bit: true, has_c: false, is_async: false,
        tccra: 0x80, tccrb: 0x81, tccrc: 0x82, tcnt: 0x84, icr: 0x86, ocra: 0x88, ocrb: 0x8A, ocrc: 0,
        timsk: 0x6F, tifr: 0x36, prr_idx: 0, prr_bit: 3,
        vec_ovf: 13, vec_compa: 11, vec_compb: 12, vec_compc: 0, vec_capt: 10,
        oc_a: (0, 1), oc_b: (0, 2), oc_c: NO_PIN, ext_clk: (2, 5), icp: (0, 0),
    },
    TimerSpec {
        id: 2, is_16bit: false, has_c: false, is_async: true,
        tccra: 0xB0, tccrb: 0xB1, tccrc: 0, tcnt: 0xB2, icr: 0, ocra: 0xB3, ocrb: 0xB4, ocrc: 0,
        timsk: 0x70, tifr: 0x37, prr_idx: 0, prr_bit: 6,
        vec_ovf: 9, vec_compa: 7, vec_compb: 8, vec_compc: 0, vec_capt: 0,
        oc_a: (0, 3), oc_b: (2, 3), oc_c: NO_PIN, ext_clk: NO_PIN, icp: NO_PIN,
    },
];

const M328P_USARTS: &[UsartSpec] = &[
    UsartSpec {
        id: 0,
        ucsra: 0xC0, ucsrb: 0xC1, ucsrc: 0xC2, ubrrl: 0xC4, ubrrh: 0xC5, udr: 0xC6,
        prr_idx: 0, prr_bit: 1,
        vec_rx: 18, vec_udre: 19, vec_tx: 20,
        rx_pin: (2, 0), tx_pin: (2, 1),
    },
];

const M328P_INT_PINS: &[(u8, u8)] = &[(2, 2), (2, 3)]; // INT0=PD2, INT1=PD3

const M328P_PCINT_PINS: &[(u8, u8)] = &[
    (0, 0), (0, 1), (0, 2), (0, 3), (0, 4), (0, 5), (0, 6), (0, 7), // PCINT0..7  = PB0..7
    (1, 0), (1, 1), (1, 2), (1, 3), (1, 4), (1, 5), (1, 6), NO_PIN, // PCINT8..14 = PC0..6
    (2, 0), (2, 1), (2, 2), (2, 3), (2, 4), (2, 5), (2, 6), (2, 7), // PCINT16..23= PD0..7
];

const M328P_ADC_PINS: &[(u8, u8)] = &[
    (1, 0), (1, 1), (1, 2), (1, 3), (1, 4), (1, 5), NO_PIN, NO_PIN,
];

pub static ATMEGA328P: ChipSpec = ChipSpec {
    chip: Chip::Atmega328p,
    name: "ATmega328P",
    flash_bytes: 32_768,
    page_bytes: 128,
    sram_start: 0x0100,
    sram_end: 0x08FF,
    eeprom_bytes: 1024,
    eeprom_page: 4,
    pc_bytes: 2,
    signature: [0x1E, 0x95, 0x0F],
    default_fuses: Fuses::UNO,
    has_rampz: false,
    has_eind: false,
    has_prr1: false,
    has_eicrb: false,
    has_mux5: false,
    has_didr2: false,
    vec_count: 26,
    vec_wdt: 6,
    vec_spi: 17,
    vec_ac: 23,
    vec_adc: 21,
    vec_ee: 22,
    vec_twi: 24,
    vec_spm: 25,
    vec_int0: 1,
    vec_pcint0: 3,
    ports: M328P_PORTS,
    timers: M328P_TIMERS,
    usarts: M328P_USARTS,
    int_pins: M328P_INT_PINS,
    pcint_pins: M328P_PCINT_PINS,
    spi_ss: (0, 2),
    spi_mosi: (0, 3),
    spi_miso: (0, 4),
    spi_sck: (0, 5),
    twi_sda: (1, 4),
    twi_scl: (1, 5),
    ain0: (2, 6),
    ain1: (2, 7),
    adc_pins: M328P_ADC_PINS,
    eear_mask: 0x03FF,
    int_mask: 0x03,
};

// ---------- ATmega2560 ----------
// Port indices: 0=A, 1=B, 2=C, 3=D, 4=E, 5=F, 6=G, 7=H, 8=J, 9=K, 10=L.
const M2560_PORTS: &[PortSpec] = &[
    PortSpec { name: 'A', pin_addr: 0x20, ddr_addr: 0x21, port_addr: 0x22, valid_mask: 0xFF },
    PortSpec { name: 'B', pin_addr: 0x23, ddr_addr: 0x24, port_addr: 0x25, valid_mask: 0xFF },
    PortSpec { name: 'C', pin_addr: 0x26, ddr_addr: 0x27, port_addr: 0x28, valid_mask: 0xFF },
    PortSpec { name: 'D', pin_addr: 0x29, ddr_addr: 0x2A, port_addr: 0x2B, valid_mask: 0xFF },
    PortSpec { name: 'E', pin_addr: 0x2C, ddr_addr: 0x2D, port_addr: 0x2E, valid_mask: 0xFF },
    PortSpec { name: 'F', pin_addr: 0x2F, ddr_addr: 0x30, port_addr: 0x31, valid_mask: 0xFF },
    PortSpec { name: 'G', pin_addr: 0x32, ddr_addr: 0x33, port_addr: 0x34, valid_mask: 0x3F },
    PortSpec { name: 'H', pin_addr: 0x100, ddr_addr: 0x101, port_addr: 0x102, valid_mask: 0xFF },
    PortSpec { name: 'J', pin_addr: 0x103, ddr_addr: 0x104, port_addr: 0x105, valid_mask: 0xFF },
    PortSpec { name: 'K', pin_addr: 0x106, ddr_addr: 0x107, port_addr: 0x108, valid_mask: 0xFF },
    PortSpec { name: 'L', pin_addr: 0x109, ddr_addr: 0x10A, port_addr: 0x10B, valid_mask: 0xFF },
];

const M2560_TIMERS: &[TimerSpec] = &[
    TimerSpec {
        id: 0, is_16bit: false, has_c: false, is_async: false,
        tccra: 0x44, tccrb: 0x45, tccrc: 0, tcnt: 0x46, icr: 0, ocra: 0x47, ocrb: 0x48, ocrc: 0,
        timsk: 0x6E, tifr: 0x35, prr_idx: 0, prr_bit: 5,
        vec_ovf: 23, vec_compa: 21, vec_compb: 22, vec_compc: 0, vec_capt: 0,
        oc_a: (1, 7), oc_b: (6, 5), oc_c: NO_PIN, ext_clk: (3, 7), icp: NO_PIN, // PB7, PG5, PD7
    },
    TimerSpec {
        id: 1, is_16bit: true, has_c: true, is_async: false,
        tccra: 0x80, tccrb: 0x81, tccrc: 0x82, tcnt: 0x84, icr: 0x86, ocra: 0x88, ocrb: 0x8A, ocrc: 0x8C,
        timsk: 0x6F, tifr: 0x36, prr_idx: 0, prr_bit: 3,
        vec_ovf: 20, vec_compa: 17, vec_compb: 18, vec_compc: 19, vec_capt: 16,
        oc_a: (1, 5), oc_b: (1, 6), oc_c: (1, 7), ext_clk: (3, 6), icp: (3, 4), // PB5, PB6, PB7, PD6, PD4
    },
    TimerSpec {
        id: 2, is_16bit: false, has_c: false, is_async: true,
        tccra: 0xB0, tccrb: 0xB1, tccrc: 0, tcnt: 0xB2, icr: 0, ocra: 0xB3, ocrb: 0xB4, ocrc: 0,
        timsk: 0x70, tifr: 0x37, prr_idx: 0, prr_bit: 6,
        vec_ovf: 15, vec_compa: 13, vec_compb: 14, vec_compc: 0, vec_capt: 0,
        oc_a: (1, 4), oc_b: (7, 6), oc_c: NO_PIN, ext_clk: NO_PIN, icp: NO_PIN, // PB4, PH6
    },
    TimerSpec {
        id: 3, is_16bit: true, has_c: true, is_async: false,
        tccra: 0x90, tccrb: 0x91, tccrc: 0x92, tcnt: 0x94, icr: 0x96, ocra: 0x98, ocrb: 0x9A, ocrc: 0x9C,
        timsk: 0x71, tifr: 0x38, prr_idx: 1, prr_bit: 3,
        vec_ovf: 35, vec_compa: 32, vec_compb: 33, vec_compc: 34, vec_capt: 31,
        oc_a: (4, 3), oc_b: (4, 4), oc_c: (4, 5), ext_clk: (4, 6), icp: (4, 7), // PE3, PE4, PE5, PE6, PE7
    },
    TimerSpec {
        id: 4, is_16bit: true, has_c: true, is_async: false,
        tccra: 0xA0, tccrb: 0xA1, tccrc: 0xA2, tcnt: 0xA4, icr: 0xA6, ocra: 0xA8, ocrb: 0xAA, ocrc: 0xAC,
        timsk: 0x72, tifr: 0x39, prr_idx: 1, prr_bit: 4,
        vec_ovf: 45, vec_compa: 42, vec_compb: 43, vec_compc: 44, vec_capt: 41,
        oc_a: (7, 3), oc_b: (7, 4), oc_c: (7, 5), ext_clk: (7, 7), icp: (10, 0), // PH3, PH4, PH5, PH7, PL0
    },
    TimerSpec {
        id: 5, is_16bit: true, has_c: true, is_async: false,
        tccra: 0x120, tccrb: 0x121, tccrc: 0x122, tcnt: 0x124, icr: 0x126, ocra: 0x128, ocrb: 0x12A, ocrc: 0x12C,
        timsk: 0x73, tifr: 0x3A, prr_idx: 1, prr_bit: 5,
        vec_ovf: 50, vec_compa: 47, vec_compb: 48, vec_compc: 49, vec_capt: 46,
        oc_a: (10, 3), oc_b: (10, 4), oc_c: (10, 5), ext_clk: (10, 2), icp: (10, 1), // PL3, PL4, PL5, PL2, PL1
    },
];

const M2560_USARTS: &[UsartSpec] = &[
    UsartSpec {
        id: 0,
        ucsra: 0xC0, ucsrb: 0xC1, ucsrc: 0xC2, ubrrl: 0xC4, ubrrh: 0xC5, udr: 0xC6,
        prr_idx: 0, prr_bit: 1,
        vec_rx: 25, vec_udre: 26, vec_tx: 27,
        rx_pin: (4, 0), tx_pin: (4, 1), // PE0, PE1
    },
    UsartSpec {
        id: 1,
        ucsra: 0xC8, ucsrb: 0xC9, ucsrc: 0xCA, ubrrl: 0xCC, ubrrh: 0xCD, udr: 0xCE,
        prr_idx: 1, prr_bit: 0,
        vec_rx: 36, vec_udre: 37, vec_tx: 38,
        rx_pin: (3, 2), tx_pin: (3, 3), // PD2, PD3
    },
    UsartSpec {
        id: 2,
        ucsra: 0xD0, ucsrb: 0xD1, ucsrc: 0xD2, ubrrl: 0xD4, ubrrh: 0xD5, udr: 0xD6,
        prr_idx: 1, prr_bit: 1,
        vec_rx: 51, vec_udre: 52, vec_tx: 53,
        rx_pin: (7, 0), tx_pin: (7, 1), // PH0, PH1
    },
    UsartSpec {
        id: 3,
        ucsra: 0x130, ucsrb: 0x131, ucsrc: 0x132, ubrrl: 0x134, ubrrh: 0x135, udr: 0x136,
        prr_idx: 1, prr_bit: 2,
        vec_rx: 54, vec_udre: 55, vec_tx: 56,
        rx_pin: (8, 0), tx_pin: (8, 1), // PJ0, PJ1
    },
];

// INT0..3 = PD0..3, INT4..7 = PE4..7.
const M2560_INT_PINS: &[(u8, u8)] = &[
    (3, 0), (3, 1), (3, 2), (3, 3), (4, 4), (4, 5), (4, 6), (4, 7),
];

// PCINT0..7 = PB0..7; PCINT8 = PE0, PCINT9..15 = PJ0..6; PCINT16..23 = PK0..7.
const M2560_PCINT_PINS: &[(u8, u8)] = &[
    (1, 0), (1, 1), (1, 2), (1, 3), (1, 4), (1, 5), (1, 6), (1, 7),
    (4, 0), (8, 0), (8, 1), (8, 2), (8, 3), (8, 4), (8, 5), (8, 6),
    (9, 0), (9, 1), (9, 2), (9, 3), (9, 4), (9, 5), (9, 6), (9, 7),
];

const M2560_ADC_PINS: &[(u8, u8)] = &[
    (5, 0), (5, 1), (5, 2), (5, 3), (5, 4), (5, 5), (5, 6), (5, 7), // PF0..7 (ADC0..7)
    (9, 0), (9, 1), (9, 2), (9, 3), (9, 4), (9, 5), (9, 6), (9, 7), // PK0..7 (ADC8..15)
];

pub static ATMEGA2560: ChipSpec = ChipSpec {
    chip: Chip::Atmega2560,
    name: "ATmega2560",
    flash_bytes: 262_144,
    page_bytes: 256,
    sram_start: 0x0200,
    sram_end: 0x21FF,
    eeprom_bytes: 4096,
    eeprom_page: 8,
    pc_bytes: 3,
    signature: [0x1E, 0x98, 0x01],
    default_fuses: Fuses::MEGA2560,
    has_rampz: true,
    has_eind: true,
    has_prr1: true,
    has_eicrb: true,
    has_mux5: true,
    has_didr2: true,
    vec_count: 57,
    vec_wdt: 12,
    vec_spi: 24,
    vec_ac: 28,
    vec_adc: 29,
    vec_ee: 30,
    vec_twi: 39,
    vec_spm: 40,
    vec_int0: 1,
    vec_pcint0: 9,
    ports: M2560_PORTS,
    timers: M2560_TIMERS,
    usarts: M2560_USARTS,
    int_pins: M2560_INT_PINS,
    pcint_pins: M2560_PCINT_PINS,
    spi_ss: (1, 0),   // PB0
    spi_mosi: (1, 2), // PB2
    spi_miso: (1, 3), // PB3
    spi_sck: (1, 1),  // PB1
    twi_sda: (3, 1),  // PD1
    twi_scl: (3, 0),  // PD0
    ain0: (4, 2),     // PE2
    ain1: (4, 3),     // PE3
    adc_pins: M2560_ADC_PINS,
    eear_mask: 0x0FFF,
    int_mask: 0xFF,
};

pub fn chip_spec(chip: Chip) -> &'static ChipSpec {
    match chip {
        Chip::Atmega328p => &ATMEGA328P,
        Chip::Atmega2560 => &ATMEGA2560,
    }
}
