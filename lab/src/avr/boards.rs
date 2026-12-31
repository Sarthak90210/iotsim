//! Static pin and peripheral mapping for supported AVR boards (Uno, Nano, Pro Mini, Mega 2560).
//! ATmega2560 pin mappings match Arduino's `variants/mega/pins_arduino.h`.
use avr::{Chip, Fuses};

pub const NO_PORT: u8 = 0xFF;

#[derive(Clone, Copy, Debug)]
pub struct PinMap {
    pub name: &'static str,
    pub port: u8,
    pub bit: u8,
    pub adc: Option<u8>,
}

/// The board's own 5 V regulator, behind the pin for an outside supply.
#[derive(Clone, Copy, Debug)]
pub struct Regulator {
    pub pin: &'static str,
    /// volts lost in it
    pub drop: f64,
    pub max_ma: f64,
    /// what the maker allows on the pin
    pub low: f64,
    pub high: f64,
}
/// NCP1117 on the Uno R3 and Mega 2560 R3, 78M05 on the Nano, MIC5205 on the Pro Mini.
const NCP1117: Regulator = Regulator { pin: "VIN", drop: 1.1, max_ma: 800.0, low: 7.0, high: 12.0 };
const UA78M05: Regulator = Regulator { pin: "VIN", drop: 1.7, max_ma: 500.0, low: 7.0, high: 12.0 };
const MIC5205: Regulator = Regulator { pin: "RAW", drop: 0.25, max_ma: 150.0, low: 5.0, high: 12.0 };

#[derive(Clone, Copy, Debug)]
pub struct AvrBoardSpec {
    pub kind: &'static str,
    pub chip: Chip,
    pub fuses: Fuses,
    pub clock_hz: u32,
    pub supply_max_ma: f64,
    pub v33_max_ma: f64,
    pub regulator: Regulator,
    pub has_3v3: bool,
    pub pins: &'static [PinMap],
    /// `(catalog_alias, canonical_pin)` for board-specific duplicate headers.
    pub aliases: &'static [(&'static str, &'static str)],
    pub twi_sda: &'static str,
    pub twi_scl: &'static str,
    pub spi_sck: &'static str,
    pub spi_mosi: &'static str,
    pub spi_miso: &'static str,
    pub spi_ss: &'static str,
    /// `(rx_pin_name, tx_pin_name)` for each hardware USART index 0..N.
    pub usarts: &'static [(&'static str, &'static str)],
}

impl AvrBoardSpec {
    pub fn chip_spec(&self) -> &'static avr::ChipSpec {
        avr::chip_spec(self.chip)
    }

    pub fn pin_index(&self, name: &str) -> Option<usize> {
        self.pins.iter().position(|p| p.name == name)
    }

    pub fn pin_by_port(&self, port: u8, bit: u8) -> Option<usize> {
        self.pins.iter().position(|p| p.port == port && p.bit == bit)
    }

    pub fn usart_rx_for_pin(&self, pin_name: &str) -> Option<usize> {
        self.usarts.iter().position(|(rx, _)| *rx == pin_name)
    }

    pub fn adc_pin(&self, ch: u8) -> Option<usize> {
        self.pins.iter().position(|p| p.adc == Some(ch))
    }

    pub fn canonical_pin<'a>(&self, name: &'a str) -> &'a str {
        self.aliases
            .iter()
            .find_map(|(a, b)| (*a == name).then_some(*b))
            .unwrap_or(name)
    }
}

// ATmega328P port indices in engine/avr/src/spec.rs: 0=B, 1=C, 2=D.
const UNO_PINS: &[PinMap] = &[
    PinMap { name: "D0", port: 2, bit: 0, adc: None },
    PinMap { name: "D1", port: 2, bit: 1, adc: None },
    PinMap { name: "D2", port: 2, bit: 2, adc: None },
    PinMap { name: "D3", port: 2, bit: 3, adc: None },
    PinMap { name: "D4", port: 2, bit: 4, adc: None },
    PinMap { name: "D5", port: 2, bit: 5, adc: None },
    PinMap { name: "D6", port: 2, bit: 6, adc: None },
    PinMap { name: "D7", port: 2, bit: 7, adc: None },
    PinMap { name: "D8", port: 0, bit: 0, adc: None },
    PinMap { name: "D9", port: 0, bit: 1, adc: None },
    PinMap { name: "D10", port: 0, bit: 2, adc: None },
    PinMap { name: "D11", port: 0, bit: 3, adc: None },
    PinMap { name: "D12", port: 0, bit: 4, adc: None },
    PinMap { name: "D13", port: 0, bit: 5, adc: None },
    PinMap { name: "A0", port: 1, bit: 0, adc: Some(0) },
    PinMap { name: "A1", port: 1, bit: 1, adc: Some(1) },
    PinMap { name: "A2", port: 1, bit: 2, adc: Some(2) },
    PinMap { name: "A3", port: 1, bit: 3, adc: Some(3) },
    PinMap { name: "A4", port: 1, bit: 4, adc: Some(4) },
    PinMap { name: "A5", port: 1, bit: 5, adc: Some(5) },
];

const NANO_PINS: &[PinMap] = &[
    PinMap { name: "D0", port: 2, bit: 0, adc: None },
    PinMap { name: "D1", port: 2, bit: 1, adc: None },
    PinMap { name: "D2", port: 2, bit: 2, adc: None },
    PinMap { name: "D3", port: 2, bit: 3, adc: None },
    PinMap { name: "D4", port: 2, bit: 4, adc: None },
    PinMap { name: "D5", port: 2, bit: 5, adc: None },
    PinMap { name: "D6", port: 2, bit: 6, adc: None },
    PinMap { name: "D7", port: 2, bit: 7, adc: None },
    PinMap { name: "D8", port: 0, bit: 0, adc: None },
    PinMap { name: "D9", port: 0, bit: 1, adc: None },
    PinMap { name: "D10", port: 0, bit: 2, adc: None },
    PinMap { name: "D11", port: 0, bit: 3, adc: None },
    PinMap { name: "D12", port: 0, bit: 4, adc: None },
    PinMap { name: "D13", port: 0, bit: 5, adc: None },
    PinMap { name: "A0", port: 1, bit: 0, adc: Some(0) },
    PinMap { name: "A1", port: 1, bit: 1, adc: Some(1) },
    PinMap { name: "A2", port: 1, bit: 2, adc: Some(2) },
    PinMap { name: "A3", port: 1, bit: 3, adc: Some(3) },
    PinMap { name: "A4", port: 1, bit: 4, adc: Some(4) },
    PinMap { name: "A5", port: 1, bit: 5, adc: Some(5) },
    PinMap { name: "A6", port: NO_PORT, bit: 0, adc: Some(6) },
    PinMap { name: "A7", port: NO_PORT, bit: 0, adc: Some(7) },
];

// ATmega2560 port indices in engine/avr/src/spec.rs:
// 0=A, 1=B, 2=C, 3=D, 4=E, 5=F, 6=G, 7=H, 8=J, 9=K, 10=L.
const MEGA_PINS: &[PinMap] = &[
    PinMap { name: "D0", port: 4, bit: 0, adc: None },   // PE0 (RX0)
    PinMap { name: "D1", port: 4, bit: 1, adc: None },   // PE1 (TX0)
    PinMap { name: "D2", port: 4, bit: 4, adc: None },   // PE4
    PinMap { name: "D3", port: 4, bit: 5, adc: None },   // PE5
    PinMap { name: "D4", port: 6, bit: 5, adc: None },   // PG5
    PinMap { name: "D5", port: 4, bit: 3, adc: None },   // PE3
    PinMap { name: "D6", port: 7, bit: 3, adc: None },   // PH3
    PinMap { name: "D7", port: 7, bit: 4, adc: None },   // PH4
    PinMap { name: "D8", port: 7, bit: 5, adc: None },   // PH5
    PinMap { name: "D9", port: 7, bit: 6, adc: None },   // PH6
    PinMap { name: "D10", port: 1, bit: 4, adc: None },  // PB4
    PinMap { name: "D11", port: 1, bit: 5, adc: None },  // PB5
    PinMap { name: "D12", port: 1, bit: 6, adc: None },  // PB6
    PinMap { name: "D13", port: 1, bit: 7, adc: None },  // PB7
    PinMap { name: "D14", port: 8, bit: 1, adc: None },  // PJ1 (TX3)
    PinMap { name: "D15", port: 8, bit: 0, adc: None },  // PJ0 (RX3)
    PinMap { name: "D16", port: 7, bit: 1, adc: None },  // PH1 (TX2)
    PinMap { name: "D17", port: 7, bit: 0, adc: None },  // PH0 (RX2)
    PinMap { name: "D18", port: 3, bit: 3, adc: None },  // PD3 (TX1)
    PinMap { name: "D19", port: 3, bit: 2, adc: None },  // PD2 (RX1)
    PinMap { name: "D20", port: 3, bit: 1, adc: None },  // PD1 (SDA)
    PinMap { name: "D21", port: 3, bit: 0, adc: None },  // PD0 (SCL)
    PinMap { name: "D22", port: 0, bit: 0, adc: None },  // PA0
    PinMap { name: "D23", port: 0, bit: 1, adc: None },  // PA1
    PinMap { name: "D24", port: 0, bit: 2, adc: None },  // PA2
    PinMap { name: "D25", port: 0, bit: 3, adc: None },  // PA3
    PinMap { name: "D26", port: 0, bit: 4, adc: None },  // PA4
    PinMap { name: "D27", port: 0, bit: 5, adc: None },  // PA5
    PinMap { name: "D28", port: 0, bit: 6, adc: None },  // PA6
    PinMap { name: "D29", port: 0, bit: 7, adc: None },  // PA7
    PinMap { name: "D30", port: 2, bit: 7, adc: None },  // PC7
    PinMap { name: "D31", port: 2, bit: 6, adc: None },  // PC6
    PinMap { name: "D32", port: 2, bit: 5, adc: None },  // PC5
    PinMap { name: "D33", port: 2, bit: 4, adc: None },  // PC4
    PinMap { name: "D34", port: 2, bit: 3, adc: None },  // PC3
    PinMap { name: "D35", port: 2, bit: 2, adc: None },  // PC2
    PinMap { name: "D36", port: 2, bit: 1, adc: None },  // PC1
    PinMap { name: "D37", port: 2, bit: 0, adc: None },  // PC0
    PinMap { name: "D38", port: 3, bit: 7, adc: None },  // PD7
    PinMap { name: "D39", port: 6, bit: 2, adc: None },  // PG2
    PinMap { name: "D40", port: 6, bit: 1, adc: None },  // PG1
    PinMap { name: "D41", port: 6, bit: 0, adc: None },  // PG0
    PinMap { name: "D42", port: 10, bit: 7, adc: None }, // PL7
    PinMap { name: "D43", port: 10, bit: 6, adc: None }, // PL6
    PinMap { name: "D44", port: 10, bit: 5, adc: None }, // PL5
    PinMap { name: "D45", port: 10, bit: 4, adc: None }, // PL4
    PinMap { name: "D46", port: 10, bit: 3, adc: None }, // PL3
    PinMap { name: "D47", port: 10, bit: 2, adc: None }, // PL2
    PinMap { name: "D48", port: 10, bit: 1, adc: None }, // PL1
    PinMap { name: "D49", port: 10, bit: 0, adc: None }, // PL0
    PinMap { name: "D50", port: 1, bit: 3, adc: None },  // PB3 (MISO)
    PinMap { name: "D51", port: 1, bit: 2, adc: None },  // PB2 (MOSI)
    PinMap { name: "D52", port: 1, bit: 1, adc: None },  // PB1 (SCK)
    PinMap { name: "D53", port: 1, bit: 0, adc: None },  // PB0 (SS)
    PinMap { name: "A0", port: 5, bit: 0, adc: Some(0) },   // PF0
    PinMap { name: "A1", port: 5, bit: 1, adc: Some(1) },   // PF1
    PinMap { name: "A2", port: 5, bit: 2, adc: Some(2) },   // PF2
    PinMap { name: "A3", port: 5, bit: 3, adc: Some(3) },   // PF3
    PinMap { name: "A4", port: 5, bit: 4, adc: Some(4) },   // PF4
    PinMap { name: "A5", port: 5, bit: 5, adc: Some(5) },   // PF5
    PinMap { name: "A6", port: 5, bit: 6, adc: Some(6) },   // PF6
    PinMap { name: "A7", port: 5, bit: 7, adc: Some(7) },   // PF7
    PinMap { name: "A8", port: 9, bit: 0, adc: Some(8) },   // PK0
    PinMap { name: "A9", port: 9, bit: 1, adc: Some(9) },   // PK1
    PinMap { name: "A10", port: 9, bit: 2, adc: Some(10) }, // PK2
    PinMap { name: "A11", port: 9, bit: 3, adc: Some(11) }, // PK3
    PinMap { name: "A12", port: 9, bit: 4, adc: Some(12) }, // PK4
    PinMap { name: "A13", port: 9, bit: 5, adc: Some(13) }, // PK5
    PinMap { name: "A14", port: 9, bit: 6, adc: Some(14) }, // PK6
    PinMap { name: "A15", port: 9, bit: 7, adc: Some(15) }, // PK7
];

const UNO_ALIASES: &[(&str, &str)] = &[
    ("GND2", "GND"),
    ("GND3", "GND"),
    ("IOREF", "5V"),
    ("SDA", "A4"),
    ("SCL", "A5"),
];
const NANO_ALIASES: &[(&str, &str)] = &[("GND2", "GND"), ("RESET2", "RESET")];
const PROMINI_ALIASES: &[(&str, &str)] = &[("GND2", "GND"), ("RESET2", "RESET")];
const MEGA_ALIASES: &[(&str, &str)] = &[
    ("GND2", "GND"),
    ("GND3", "GND"),
    ("GND4", "GND"),
    ("GND5", "GND"),
    ("5V2", "5V"),
    ("5V3", "5V"),
    ("IOREF", "5V"),
    ("SDA", "D20"),
    ("SCL", "D21"),
];

const USART_328P: &[(&str, &str)] = &[("D0", "D1")];
const USART_MEGA: &[(&str, &str)] = &[
    ("D0", "D1"),
    ("D19", "D18"),
    ("D17", "D16"),
    ("D15", "D14"),
];

pub static AVR_BOARDS: &[AvrBoardSpec] = &[
    AvrBoardSpec {
        kind: "uno",
        chip: Chip::Atmega328p,
        fuses: Fuses::UNO,
        clock_hz: 16_000_000,
        supply_max_ma: 500.0,
        v33_max_ma: 50.0,
        regulator: NCP1117,
        has_3v3: true,
        pins: UNO_PINS,
        aliases: UNO_ALIASES,
        twi_sda: "A4",
        twi_scl: "A5",
        spi_sck: "D13",
        spi_mosi: "D11",
        spi_miso: "D12",
        spi_ss: "D10",
        usarts: USART_328P,
    },
    AvrBoardSpec {
        kind: "nano",
        chip: Chip::Atmega328p,
        fuses: Fuses::NANO,
        clock_hz: 16_000_000,
        supply_max_ma: 500.0,
        v33_max_ma: 50.0,
        regulator: UA78M05,
        has_3v3: true,
        pins: NANO_PINS,
        aliases: NANO_ALIASES,
        twi_sda: "A4",
        twi_scl: "A5",
        spi_sck: "D13",
        spi_mosi: "D11",
        spi_miso: "D12",
        spi_ss: "D10",
        usarts: USART_328P,
    },
    AvrBoardSpec {
        kind: "promini",
        chip: Chip::Atmega328p,
        fuses: Fuses::NANO,
        clock_hz: 16_000_000,
        supply_max_ma: 500.0,
        v33_max_ma: 0.0,
        regulator: MIC5205,
        has_3v3: false,
        pins: NANO_PINS,
        aliases: PROMINI_ALIASES,
        twi_sda: "A4",
        twi_scl: "A5",
        spi_sck: "D13",
        spi_mosi: "D11",
        spi_miso: "D12",
        spi_ss: "D10",
        usarts: USART_328P,
    },
    AvrBoardSpec {
        kind: "mega",
        chip: Chip::Atmega2560,
        fuses: Fuses::MEGA2560,
        clock_hz: 16_000_000,
        supply_max_ma: 500.0,
        v33_max_ma: 50.0,
        regulator: NCP1117,
        has_3v3: true,
        pins: MEGA_PINS,
        aliases: MEGA_ALIASES,
        twi_sda: "D20",
        twi_scl: "D21",
        spi_sck: "D52",
        spi_mosi: "D51",
        spi_miso: "D50",
        spi_ss: "D53",
        usarts: USART_MEGA,
    },
];

pub fn avr_board(kind: &str) -> Option<&'static AvrBoardSpec> {
    AVR_BOARDS.iter().find(|b| b.kind == kind)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn board_table_pins_match_catalog() {
        let raw = std::fs::read(concat!(env!("CARGO_MANIFEST_DIR"), "/../web/catalog.json")).unwrap();
        let cat = crate::catalog::Catalog::parse(&raw).unwrap();
        for spec in AVR_BOARDS {
            let k = cat.kind(spec.kind).expect(spec.kind);
            for p in spec.pins {
                assert!(k.pins.iter().any(|kp| kp == p.name), "{} missing {} in catalog", spec.kind, p.name);
            }
            for &(alias, target) in spec.aliases {
                assert!(k.pins.iter().any(|kp| kp == alias), "{} missing alias {alias}", spec.kind);
                assert!(k.pins.iter().any(|kp| kp == target), "{} missing target {target}", spec.kind);
            }
            assert!(spec.pin_index(spec.twi_sda).is_some());
            assert!(spec.pin_index(spec.twi_scl).is_some());
            assert!(spec.pin_index(spec.spi_sck).is_some());
            assert!(spec.pin_index(spec.spi_mosi).is_some());
            assert!(spec.pin_index(spec.spi_miso).is_some());
            assert!(spec.pin_index(spec.spi_ss).is_some());
            for &(rx, tx) in spec.usarts {
                assert!(spec.pin_index(rx).is_some());
                assert!(spec.pin_index(tx).is_some());
            }
        }
        assert_eq!(cat.kind("mega").unwrap().pins.len(), 86);
    }
}
