//! Zero-dependency, event-driven ATmega328P and ATmega2560 emulator for ESP32 Bench.

mod avr;
mod bus;
mod decode;
mod hex;
mod op;
mod spec;
mod timer;
mod types;
mod usart;

pub use avr::Avr;
pub use usart::RXEN;
pub use hex::parse_intel_hex;
pub use spec::{chip_spec, Chip, ChipSpec, Fuses, ATMEGA2560, ATMEGA328P};
pub use types::{
    Fault, FaultKind, Host, Inspect, NullHost, PinEvent, PinState, ResetCause, RunStop, SleepMode,
    SpiEvent, TimerInspect, TwiOp, TwiReply, UsartInspect, UsartTx,
};

const _: () = {
    fn assert_send<T: Send>() {}
    let _ = assert_send::<Avr>;
};
