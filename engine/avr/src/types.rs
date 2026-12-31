//! Public types and host callback trait for synchronous bench integration.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum PinState {
    Low = 0,
    High = 1,
    Input = 2,
    InputPullUp = 3,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PinEvent {
    pub cycle: u64,
    pub port: u8,
    pub bit: u8,
    pub state: PinState,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ResetCause {
    PowerOn,
    External,
    BrownOut,
    Watchdog,
    Software,
}

impl ResetCause {
    pub fn mcusr_bit(self) -> u8 {
        match self {
            Self::PowerOn => 1 << 0,
            Self::External => 1 << 1,
            Self::BrownOut => 1 << 2,
            Self::Watchdog => 1 << 3,
            Self::Software => 0,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SleepMode {
    Idle = 0,
    AdcNoiseReduction = 1,
    PowerDown = 2,
    PowerSave = 3,
    Standby = 6,
    ExtStandby = 7,
}

impl SleepMode {
    pub fn from_smcr(smcr: u8) -> Self {
        match (smcr >> 1) & 0x07 {
            0 => Self::Idle,
            1 => Self::AdcNoiseReduction,
            2 => Self::PowerDown,
            3 => Self::PowerSave,
            6 => Self::Standby,
            7 => Self::ExtStandby,
            _ => Self::Idle,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FaultKind {
    IllegalOpcode,
    PcOutOfBounds,
    StackOverflow,
    StackUnderflow,
    AddressOutOfBounds,
    Break,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Fault {
    pub kind: FaultKind,
    pub pc_byte: u32,
    pub detail: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RunStop {
    Target,
    Breakpoint(u32),
    Fault,
    Sleeping,
    BrownOut,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct UsartTx {
    pub usart: u8,
    pub byte: u8,
    pub cycle: u64,
    pub baud: u32,
    pub data_bits: u8,
    pub parity: u8, // 0=none, 2=even, 3=odd
    pub stop_bits: u8,
    pub bit_cycles: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TwiOp {
    Start { repeated: bool, cycle: u64 },
    Address { addr: u8, read: bool, cycle: u64 },
    Write { byte: u8, cycle: u64 },
    Read { ack: bool, cycle: u64 },
    Stop { cycle: u64 },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TwiReply {
    Ack,
    Nack,
    ArbLost,
    Byte(u8),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SpiEvent {
    pub cycle: u64,
    pub tx: u8,
    pub rx: u8,
    pub mode: u8,
    pub lsb_first: bool,
    pub divider: u16,
}

#[derive(Clone, Debug)]
pub struct TimerInspect {
    pub id: u8,
    pub tcnt: u16,
    pub ocra: u16,
    pub ocrb: u16,
    pub ocrc: u16,
    pub icr: u16,
    pub tccra: u8,
    pub tccrb: u8,
    pub timsk: u8,
    pub tifr: u8,
}

#[derive(Clone, Debug)]
pub struct UsartInspect {
    pub id: u8,
    pub ucsra: u8,
    pub ucsrb: u8,
    pub ucsrc: u8,
    pub ubrr: u16,
    pub baud: u32,
}

#[derive(Clone, Debug)]
pub struct Inspect {
    pub chip: &'static str,
    pub pc_byte: u32,
    pub sreg: u8,
    pub sp: u16,
    pub r: [u8; 32],
    pub rampz: u8,
    pub eind: u8,
    pub cycles: u64,
    pub instructions: u64,
    pub sleep_mode: SleepMode,
    pub sleeping: bool,
    pub mcusr: u8,
    pub last_reset_cause: ResetCause,
    pub fault: Option<Fault>,
    pub timers: Vec<TimerInspect>,
    pub usarts: Vec<UsartInspect>,
}

/// Optional synchronous bench callbacks (zero-cost via generics, no `dyn` or allocation).
pub trait Host {
    /// Return voltage (V) at `channel` at exact system `cycle`. `None` uses stored voltage.
    #[inline(always)]
    fn read_adc(&mut self, _channel: u8, _cycle: u64) -> Option<f64> { None }
    /// Return voltage (V) on a pin `(port, bit)` for Analog Comparator. `None` uses stored voltage.
    #[inline(always)]
    fn read_pin_voltage(&mut self, _port: u8, _bit: u8, _cycle: u64) -> Option<f64> { None }
    /// Handle a bus-level TWI master operation at exact `cycle`.
    #[inline(always)]
    fn twi(&mut self, _op: TwiOp) -> TwiReply { TwiReply::Nack }
    /// Handle a bus-level SPI master transfer at exact `cycle`. Return sampled MISO byte.
    #[inline(always)]
    fn spi(&mut self, _tx: u8, _mode: u8, _lsb_first: bool, _divider: u16, _cycle: u64) -> u8 { 0xFF }
    /// Called immediately when a USART frame finishes transmitting.
    #[inline(always)]
    fn usart_tx(&mut self, _ev: UsartTx) {}
}

/// Default no-op host used by `run_until`.
#[derive(Default)]
pub struct NullHost;
impl Host for NullHost {}
