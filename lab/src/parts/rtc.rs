//! DS3231 real-time clock on I2C (0x68): BCD calendar with leap years, two alarms,
//! chip temperature register, backup battery retention, and open-drain SQW output.
use super::*;
use serde_json::json;
use std::time::{SystemTime, UNIX_EPOCH};

const REG_COUNT: usize = 0x13;
const UNIX_2000_01_01: i64 = 946_684_800;

fn to_bcd(v: u8) -> u8 { ((v / 10) << 4) | (v % 10) }
fn from_bcd(v: u8) -> u8 { (v >> 4) * 10 + (v & 0x0f) }

/// Howard Hinnant's civil-from-days (days since 1970-01-01 -> (year, month 1..12, day 1..31)).
fn civil_from_days(z: i64) -> (i32, u8, u8) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = y + i64::from(m <= 2);
    (y as i32, m as u8, d as u8)
}

/// Days since 1970-01-01 from Gregorian calendar date.
fn days_from_civil(y: i32, m: u8, d: u8) -> i64 {
    let y = i64::from(y) - i64::from(m <= 2);
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let m = i64::from(m);
    let d = i64::from(d);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// ISO day of week 1..=7 (1 = Sunday..7 = Saturday matches common DS3231 convention).
fn dow_from_days(days: i64) -> u8 { ((days + 4).rem_euclid(7) + 1) as u8 }

fn days_in_month(y: i32, m: u8) -> u8 {
    match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            let leap = (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0);
            if leap { 29 } else { 28 }
        }
        _ => 30,
    }
}

/// Parses `"YYYY-MM-DD HH:MM:SS"` or `"YYYY-MM-DDTHH:MM:SS[Z]"` into Unix seconds.
fn parse_start_time(s: &str) -> Option<i64> {
    let s = s.trim().trim_end_matches('Z');
    if s.is_empty() { return None; }
    let (date, time) = s.split_once('T').or_else(|| s.split_once(' '))?;
    let mut dp = date.split('-');
    let y: i32 = dp.next()?.parse().ok()?;
    let m: u8 = dp.next()?.parse().ok()?;
    let d: u8 = dp.next()?.parse().ok()?;
    if dp.next().is_some() || !(1970..=2199).contains(&y) || !(1..=12).contains(&m) || d < 1 || d > days_in_month(y, m) {
        return None;
    }
    let mut tp = time.split(':');
    let hh: u8 = tp.next()?.parse().ok()?;
    let mm: u8 = tp.next()?.parse().ok()?;
    let ss: u8 = tp.next().unwrap_or("0").parse().ok()?;
    if tp.next().is_some() || hh > 23 || mm > 59 || ss > 59 { return None; }
    Some(days_from_civil(y, m, d) * 86_400 + i64::from(hh) * 3600 + i64::from(mm) * 60 + i64::from(ss))
}

fn tz_offset_secs() -> i64 {
    std::env::var("LAB_TZ_OFFSET_SECS")
        .ok()
        .and_then(|s| s.trim().parse::<i64>().ok())
        .map(|s| s.clamp(-14 * 3600, 14 * 3600))
        .unwrap_or(0)
}

fn default_unix_now() -> i64 {
    let utc = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(UNIX_2000_01_01);
    utc + tz_offset_secs()
}

struct RtcChip {
    regs: [u8; REG_COUNT],
    at: u8,
    first: bool,
    frac_s: f64,
    century: i32,
}

impl RtcChip {
    fn new(unix_s: i64, osf: bool, celsius: f64) -> RtcChip {
        let mut chip = RtcChip { regs: [0; REG_COUNT], at: 0, first: true, frac_s: 0.0, century: 2000 };
        chip.regs[0x0e] = 0x1c; // INTCN=1, RS2=1, RS1=1
        chip.regs[0x0f] = 0x08 | if osf { 0x80 } else { 0x00 }; // EN32kHz=1, optional OSF
        chip.set_unix(unix_s);
        chip.set_temp(celsius);
        chip
    }

    fn reset_lost_power(&mut self, celsius: f64) {
        *self = RtcChip::new(UNIX_2000_01_01, true, celsius);
    }

    fn set_temp(&mut self, celsius: f64) {
        let quarters = (celsius.clamp(-128.0, 127.75) * 4.0).round() as i16;
        self.regs[0x11] = (quarters >> 2) as u8;
        self.regs[0x12] = ((quarters & 3) as u8) << 6;
    }

    fn set_unix(&mut self, unix_s: i64) {
        let days = unix_s.div_euclid(86_400);
        let sod = unix_s.rem_euclid(86_400);
        let (y, m, d) = civil_from_days(days);
        let hh = (sod / 3600) as u8;
        let mm = ((sod % 3600) / 60) as u8;
        let ss = (sod % 60) as u8;
        self.century = if y >= 2100 { 2100 } else { 2000 };
        self.regs[0x00] = to_bcd(ss);
        self.regs[0x01] = to_bcd(mm);
        // Preserve 12/24h format bit on hour write only when set via register; default 24h.
        self.regs[0x02] = to_bcd(hh);
        self.regs[0x03] = dow_from_days(days);
        self.regs[0x04] = to_bcd(d);
        self.regs[0x05] = to_bcd(m) | if y >= 2100 { 0x80 } else { 0 };
        self.regs[0x06] = to_bcd((y - self.century).clamp(0, 99) as u8);
    }

    fn hours_24(&self) -> u8 {
        let r = self.regs[0x02];
        if r & 0x40 != 0 {
            let h = from_bcd(r & 0x1f).clamp(1, 12);
            let pm = r & 0x20 != 0;
            match (h, pm) { (12, false) => 0, (12, true) => 12, (x, true) => x + 12, (x, false) => x }
        } else {
            from_bcd(r & 0x3f).min(23)
        }
    }

    fn time_fields(&self) -> (i32, u8, u8, u8, u8, u8, u8) {
        let y = if self.regs[0x05] & 0x80 != 0 { 2100 } else { 2000 } + i32::from(from_bcd(self.regs[0x06]).min(99));
        let m = from_bcd(self.regs[0x05] & 0x1f).clamp(1, 12);
        let d = from_bcd(self.regs[0x04] & 0x3f).clamp(1, days_in_month(y, m));
        let dow = (self.regs[0x03] & 0x07).clamp(1, 7);
        let hh = self.hours_24();
        let mm = from_bcd(self.regs[0x01] & 0x7f).min(59);
        let ss = from_bcd(self.regs[0x00] & 0x7f).min(59);
        (y, m, d, dow, hh, mm, ss)
    }

    fn format_time(&self) -> String {
        let (y, m, d, _, hh, mm, ss) = self.time_fields();
        format!("{y:04}-{m:02}-{d:02} {hh:02}:{mm:02}:{ss:02}")
    }

    fn step_one_second(&mut self) {
        if self.regs[0x0e] & 0x80 != 0 { return; } // EOSC=1 stops oscillator
        let (mut y, mut m, mut d, mut dow, mut hh, mut mm, mut ss) = self.time_fields();
        let is_12h = self.regs[0x02] & 0x40 != 0;
        ss += 1;
        if ss >= 60 {
            ss = 0; mm += 1;
            if mm >= 60 {
                mm = 0; hh += 1;
                if hh >= 24 {
                    hh = 0;
                    dow = if dow >= 7 { 1 } else { dow + 1 };
                    d += 1;
                    if d > days_in_month(y, m) {
                        d = 1; m += 1;
                        if m > 12 { m = 1; y += 1; }
                    }
                }
            }
        }
        self.regs[0x00] = to_bcd(ss);
        self.regs[0x01] = to_bcd(mm);
        self.regs[0x02] = if is_12h {
            let pm = hh >= 12;
            let h12 = match hh % 12 { 0 => 12, x => x };
            0x40 | if pm { 0x20 } else { 0 } | to_bcd(h12)
        } else {
            to_bcd(hh)
        };
        self.regs[0x03] = dow;
        self.regs[0x04] = to_bcd(d);
        self.regs[0x05] = to_bcd(m) | if y >= 2100 { 0x80 } else { 0 };
        self.regs[0x06] = to_bcd((y % 100) as u8);
        self.check_alarms(dow, d, hh, mm, ss);
    }

    fn hour_match(reg: u8, hh24: u8) -> bool {
        let target = if reg & 0x40 != 0 {
            let h = from_bcd(reg & 0x1f).clamp(1, 12);
            let pm = reg & 0x20 != 0;
            match (h, pm) { (12, false) => 0, (12, true) => 12, (x, true) => x + 12, (x, false) => x }
        } else {
            from_bcd(reg & 0x3f)
        };
        target == hh24
    }

    fn check_alarms(&mut self, dow: u8, d: u8, hh: u8, mm: u8, ss: u8) {
        // Alarm 1 (0x07..=0x0A)
        let (a1s, a1m, a1h, a1d) = (self.regs[0x07], self.regs[0x08], self.regs[0x09], self.regs[0x0a]);
        let s_ok = a1s & 0x80 != 0 || from_bcd(a1s & 0x7f) == ss;
        let m_ok = a1m & 0x80 != 0 || from_bcd(a1m & 0x7f) == mm;
        let h_ok = a1h & 0x80 != 0 || Self::hour_match(a1h, hh);
        let d_ok = a1d & 0x80 != 0 || if a1d & 0x40 != 0 { (a1d & 0x0f) == dow } else { from_bcd(a1d & 0x3f) == d };
        if s_ok && m_ok && h_ok && d_ok { self.regs[0x0f] |= 0x01; }

        // Alarm 2 (0x0B..=0x0D) triggers when seconds == 00
        if ss == 0 {
            let (a2m, a2h, a2d) = (self.regs[0x0b], self.regs[0x0c], self.regs[0x0d]);
            let m_ok = a2m & 0x80 != 0 || from_bcd(a2m & 0x7f) == mm;
            let h_ok = a2h & 0x80 != 0 || Self::hour_match(a2h, hh);
            let d_ok = a2d & 0x80 != 0 || if a2d & 0x40 != 0 { (a2d & 0x0f) == dow } else { from_bcd(a2d & 0x3f) == d };
            if m_ok && h_ok && d_ok { self.regs[0x0f] |= 0x02; }
        }
    }

    fn sqw_low_for_alarm(&self) -> bool {
        let ctrl = self.regs[0x0e];
        let stat = self.regs[0x0f];
        (ctrl & 0x04 != 0) && (((ctrl & 0x01 != 0) && (stat & 0x01 != 0)) || ((ctrl & 0x02 != 0) && (stat & 0x02 != 0)))
    }

    fn sqw_hz(&self) -> Option<f64> {
        let ctrl = self.regs[0x0e];
        if ctrl & 0x04 != 0 || ctrl & 0x80 != 0 { return None; }
        Some([1.0, 1024.0, 4096.0, 8192.0][usize::from((ctrl >> 3) & 3)])
    }
}

impl I2cDevice for RtcChip {
    fn start(&mut self, read: bool) -> bool { if !read { self.first = true; } true }
    fn write(&mut self, b: u8) -> bool {
        if std::mem::take(&mut self.first) {
            self.at = b % REG_COUNT as u8;
            return true;
        }
        let r = self.at as usize;
        match r {
            0x00..=0x0d | 0x10 => self.regs[r] = b,
            0x0e => self.regs[r] = b & !0x20, // CONV clears immediately after conversion
            // OSF (bit 7), A2F (bit 1), A1F (bit 0) can only be cleared to 0 by software; BSY is read-only.
            0x0f => {
                let keep = self.regs[0x0f] & 0x83 & b;
                self.regs[0x0f] = keep | (b & 0x08); // EN32kHz writable
            }
            _ => {} // temperature registers are read-only
        }
        self.at = (self.at + 1) % REG_COUNT as u8;
        true
    }
    fn read(&mut self) -> u8 {
        let v = self.regs[self.at as usize];
        self.at = (self.at + 1) % REG_COUNT as u8;
        v
    }
}

/// DS3231 RTC module breakout (ZS-042 style).
pub struct Rtc {
    chip: Rc<RefCell<RtcChip>>,
    was_on: bool,
    start_cfg: String,
    sqw_low: bool,
    next_sqw: Option<u64>,
    last_hz: Option<f64>,
}

impl Rtc {
    pub fn new(cx: &Cx) -> Rtc {
        let start_cfg = cx.text("start_time").unwrap_or("").to_string();
        let unix = parse_start_time(&start_cfg).unwrap_or_else(default_unix_now);
        let osf = !cx.flag("battery");
        Rtc {
            chip: Rc::new(RefCell::new(RtcChip::new(unix, osf, cx.num("celsius")))),
            was_on: false,
            start_cfg,
            sqw_low: false,
            next_sqw: None,
            last_hz: None,
        }
    }

    fn reschedule_sqw(&mut self, now: u64) {
        let hz = self.chip.borrow().sqw_hz();
        if hz != self.last_hz {
            self.last_hz = hz;
            if let Some(f) = hz {
                let half = ((HZ as f64) / (2.0 * f)).max(1.0) as u64;
                self.next_sqw = Some(now + half);
            } else {
                self.next_sqw = None;
                self.sqw_low = false;
            }
        }
    }
}

impl Part for Rtc {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        c.resistor(cx.net("V+"), cx.net("GND"), 5.0 / (cx.num("supply_ma").max(0.001) / 1000.0));
        let pull = cx.num("pull_ohms");
        for pin in ["SDA", "SCL", "SQW", "32K"] {
            c.resistor(cx.net(pin), cx.net("V+"), pull);
        }
    }
    fn drives(&self, cx: &Cx, out: &mut Vec<Drive>) {
        if cx.volts("V+", "GND") < cx.num("min_volts") { return; }
        let pull_low = {
            let m = self.chip.borrow();
            if m.regs[0x0e] & 0x04 != 0 { m.sqw_low_for_alarm() } else { self.sqw_low }
        };
        if pull_low {
            out.push(cx.joins("SQW", "GND", cx.num("out_ohms")));
        }
    }
    fn due(&self) -> Option<u64> { self.next_sqw }
    fn run(&mut self, cx: &Cx, t: u64) {
        if self.next_sqw.is_some_and(|at| at <= t) {
            if let Some(hz) = self.chip.borrow().sqw_hz() {
                self.sqw_low = !self.sqw_low;
                let half = ((HZ as f64) / (2.0 * hz)).max(1.0) as u64;
                self.next_sqw = Some(t + half);
            } else {
                self.next_sqw = None;
                self.sqw_low = false;
            }
        }
        let _ = cx;
    }
    fn tick(&mut self, cx: &Cx, dt: f64, say: &mut Say) {
        let volts = cx.volts("V+", "GND");
        let on = volts >= cx.num("min_volts");
        if volts < -0.5 { say.warn("power is the wrong way round.".into()); }
        else if volts > cx.num("max_volts") { say.warn(format!("{volts:.1} V is above the {} V limit for the DS3231.", cx.num("max_volts"))); }
        else if volts > 0.5 && !on { say.warn(format!("{volts:.1} V is too little. The DS3231 needs at least {} V.", cx.num("min_volts"))); }

        let cfg = cx.text("start_time").unwrap_or("");
        if cfg != self.start_cfg {
            self.start_cfg = cfg.to_string();
            let unix = parse_start_time(cfg).unwrap_or_else(default_unix_now);
            let mut m = self.chip.borrow_mut();
            m.set_unix(unix);
            m.frac_s = 0.0;
        }

        let mut m = self.chip.borrow_mut();
        m.set_temp(cx.num("celsius"));
        if !on {
            if self.was_on && !cx.flag("battery") {
                m.reset_lost_power(cx.num("celsius"));
            }
            drop(m);
            self.next_sqw = None;
            self.last_hz = None;
            self.sqw_low = false;
            self.was_on = false;
            if cx.flag("battery") {
                let mut m = self.chip.borrow_mut();
                m.frac_s += dt;
                while m.frac_s >= 1.0 { m.frac_s -= 1.0; m.step_one_second(); }
            }
            return;
        }
        self.was_on = true;
        m.frac_s += dt;
        while m.frac_s >= 1.0 {
            m.frac_s -= 1.0;
            m.step_one_second();
        }
        drop(m);
        self.reschedule_sqw(cx.now);
    }
    fn show(&self, cx: &Cx, out: &mut Map<String, Value>) {
        let lit = cx.volts("V+", "GND") >= cx.num("min_volts");
        out.insert("lit".into(), json!(lit));
        out.insert("time".into(), json!(self.chip.borrow().format_time()));
    }
    fn i2c(&self, cx: &Cx) -> Option<(u8, Rc<RefCell<dyn I2cDevice>>)> {
        if cx.volts("V+", "GND") < cx.num("min_volts") { return None; }
        Some((cx.hex("address"), self.chip.clone()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn calendar_leap_year_and_bcd() {
        let t = parse_start_time("2024-02-28 23:59:59").unwrap();
        let mut chip = RtcChip::new(t, false, 23.25);
        assert_eq!(chip.format_time(), "2024-02-28 23:59:59");
        assert_eq!(chip.regs[0x11], 23);
        assert_eq!(chip.regs[0x12], 0x40);
        chip.step_one_second();
        assert_eq!(chip.format_time(), "2024-02-29 00:00:00");
        assert_eq!(days_from_civil(2024, 2, 29), t / 86_400 + 1);
        assert_eq!(to_bcd(from_bcd(0x59)), 0x59);
    }

    #[test]
    fn default_unix_now_applies_tz_offset_env() {
        let prev = std::env::var_os("LAB_TZ_OFFSET_SECS");
        std::env::set_var("LAB_TZ_OFFSET_SECS", "0");
        let utc = default_unix_now();
        std::env::set_var("LAB_TZ_OFFSET_SECS", "19800");
        let ist = default_unix_now();
        std::env::set_var("LAB_TZ_OFFSET_SECS", "999999");
        let clamped = default_unix_now();
        match prev {
            Some(v) => std::env::set_var("LAB_TZ_OFFSET_SECS", v),
            None => std::env::remove_var("LAB_TZ_OFFSET_SECS"),
        }
        assert!((ist - utc - 19_800).abs() <= 1, "expected +19800 s offset, got {}", ist - utc);
        assert!((clamped - utc - 14 * 3600).abs() <= 1, "expected clamp to +14h, got {}", clamped - utc);
    }
}
