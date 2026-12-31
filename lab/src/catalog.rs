//! The parts catalogue: every part's pins, electrical values and controls, read from
//! `web/catalog.json`. The page builds its tray and its property fields from the same file.
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::rc::Rc;

#[derive(Clone, Debug, Default, Deserialize)]
pub struct Param { pub default: Value }
/// What the mouse sets on a part, as a position from 0 to 1 between `min` and `max`.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct Control { pub min: f64, pub max: f64, #[serde(default)] pub log: bool, #[serde(default)] pub start: f64 }
#[derive(Clone, Debug, Default, Deserialize)]
pub struct Kind {
    #[serde(default)] pub pins: Vec<String>,
    #[serde(default)] pub params: HashMap<String, Param>,
    #[serde(default)] pub control: Option<Control>,
}
pub struct Catalog(HashMap<String, Rc<Kind>>);

impl Catalog {
    pub fn parse(json: &[u8]) -> Result<Catalog, String> {
        let kinds: HashMap<String, Kind> = serde_json::from_slice(json).map_err(|e| format!("catalog.json: {e}"))?;
        Ok(Catalog(kinds.into_iter().map(|(k, v)| (k, Rc::new(v))).collect()))
    }
    pub fn kind(&self, name: &str) -> Option<Rc<Kind>> { self.0.get(name).cloned() }
    pub fn names(&self) -> impl Iterator<Item = &String> { self.0.keys() }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct PartSpec {
    pub id: String,
    pub kind: String,
    #[serde(default)] pub props: Map<String, Value>,
    /// position and rotation on the table; the radio uses the distance between boards
    #[serde(default)] pub pose: Value,
}

impl Kind {
    fn value<'a>(&'a self, spec: &'a PartSpec, key: &str) -> &'a Value {
        spec.props.get(key).unwrap_or_else(|| &self.params.get(key).unwrap_or_else(|| panic!("catalog.json has no \"{key}\" for {}", spec.kind)).default)
    }
    pub fn num(&self, spec: &PartSpec, key: &str) -> f64 {
        let fallback = || self.params.get(key).and_then(|p| p.default.as_f64()).unwrap_or(0.0);
        self.value(spec, key).as_f64().unwrap_or_else(fallback)
    }
    pub fn flag(&self, spec: &PartSpec, key: &str) -> bool { self.value(spec, key).as_bool().unwrap_or(false) }
    pub fn text<'a>(&'a self, spec: &'a PartSpec, key: &str) -> Option<&'a str> { self.value(spec, key).as_str() }
    /// The control position from 0 to 1 for a real quantity.
    pub fn position(&self, setting: f64) -> f64 {
        let c = self.control.as_ref().expect("this part has no control in catalog.json");
        (if c.log { (setting / c.min).ln() / (c.max / c.min).ln() } else { (setting - c.min) / (c.max - c.min) }).clamp(0.0, 1.0)
    }
    /// The real quantity for a control position from 0 to 1.
    pub fn setting(&self, position: f64) -> f64 {
        let c = self.control.as_ref().expect("this part has no control in catalog.json");
        if c.log { c.min * (c.max / c.min).powf(position) } else { c.min + (c.max - c.min) * position }
    }
}
