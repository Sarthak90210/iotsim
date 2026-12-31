//! Course sensors from the first wave: capacitive soil moisture probe (SEN0193-style)
//! and resistive 40 mm water-level trace strip.
use super::*;
use serde_json::json;

fn warn_rail(cx: &Cx, say: &mut Say, volts: f64, min_v: f64, max_v: f64) {
    if volts < -0.5 {
        say.warn("power is the wrong way round.".into());
    } else if volts > max_v {
        say.warn(format!("{volts:.1} V is above the {max_v} V limit."));
    } else if volts > 0.5 && volts < min_v {
        say.warn(format!("{volts:.1} V is too little. Needs at least {min_v} V."));
    }
    let _ = cx;
}

/// SEN0193-style capacitive soil moisture probe: outputs higher voltage when dry and lower
/// voltage when wet (relative wetness, not calibrated volumetric moisture).
pub struct Soil {
    target: f64,
    moisture: f64,
}
impl Soil {
    pub fn new(cx: &Cx) -> Soil {
        let start = cx.start().clamp(0.0, 1.0);
        Soil { target: start, moisture: start }
    }
}
impl Part for Soil {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        c.resistor(cx.net("V+"), cx.net("GND"), 5.0 / (cx.num("supply_ma") / 1000.0));
        let volts = cx.volts("V+", "GND");
        if volts >= cx.num("min_volts") {
            let dry = cx.num("dry_volts").clamp(0.0, volts);
            let wet = cx.num("wet_volts").clamp(0.0, volts);
            let out = (dry + (wet - dry) * self.moisture).clamp(0.0, volts);
            c.source(cx.net("AO"), cx.net("GND"), out, cx.num("out_ohms"));
        }
    }
    fn tick(&mut self, cx: &Cx, dt: f64, say: &mut Say) {
        let tau = cx.num("response_s").max(0.001);
        self.moisture += (self.target - self.moisture) * (dt / tau).min(1.0);
        let volts = cx.volts("V+", "GND");
        warn_rail(cx, say, volts, cx.num("min_volts"), cx.num("max_volts"));
        if cx.num("dry_volts") <= cx.num("wet_volts") {
            say.warn("dry output should be higher than wet output for a capacitive probe.".into());
        }
    }
    fn touch(&mut self, _: &Cx, value: &Value) {
        if let Some(v) = value.as_f64() {
            self.target = v.clamp(0.0, 1.0);
        }
    }
    fn show(&self, cx: &Cx, out: &mut Map<String, Value>) {
        let powered = cx.volts("V+", "GND") >= cx.num("min_volts");
        out.insert("value".into(), json!(round(self.target, 4)));
        out.insert("moisture".into(), json!(round(self.target * 100.0, 1)));
        out.insert("volts".into(), json!(round(cx.volts("AO", "GND"), 3)));
        out.insert("powered".into(), json!(powered));
    }
}

/// Resistive 40 mm water-level strip: output rises monotonically with immersion depth
/// (steepest near first contact, like exposed interdigitated PCB traces).
pub struct WaterLevel {
    target: f64,
    level: f64,
}
impl WaterLevel {
    pub fn new(cx: &Cx) -> WaterLevel {
        let start = cx.start().clamp(0.0, 1.0);
        WaterLevel { target: start, level: start }
    }
}
impl Part for WaterLevel {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        let max_ma = cx.num("supply_ma");
        let idle_ma = (max_ma * 0.05).min(1.0);
        let ma = idle_ma + self.level * (max_ma - idle_ma);
        c.resistor(cx.net("V+"), cx.net("GND"), 5.0 / (ma.max(0.01) / 1000.0));
        let volts = cx.volts("V+", "GND");
        if volts >= cx.num("min_volts") {
            let frac = self.level.clamp(0.0, 1.0).powf(cx.num("curve"));
            let out = (volts * cx.num("full_ratio") * frac).clamp(0.0, volts);
            c.source(cx.net("AO"), cx.net("GND"), out, cx.num("out_ohms"));
        }
    }
    fn tick(&mut self, cx: &Cx, dt: f64, say: &mut Say) {
        let tau = cx.num("response_s").max(0.001);
        self.level += (self.target - self.level) * (dt / tau).min(1.0);
        let volts = cx.volts("V+", "GND");
        warn_rail(cx, say, volts, cx.num("min_volts"), cx.num("max_volts"));
    }
    fn touch(&mut self, _: &Cx, value: &Value) {
        if let Some(v) = value.as_f64() {
            self.target = v.clamp(0.0, 1.0);
        }
    }
    fn show(&self, cx: &Cx, out: &mut Map<String, Value>) {
        let powered = cx.volts("V+", "GND") >= cx.num("min_volts");
        out.insert("value".into(), json!(round(self.target, 4)));
        out.insert("depth_mm".into(), json!(round(self.target * 40.0, 1)));
        out.insert("volts".into(), json!(round(cx.volts("AO", "GND"), 3)));
        out.insert("powered".into(), json!(powered));
    }
}
