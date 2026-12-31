//! Persistent writable flash data for ESP boards: partition table parsing,
//! layout identity, trimmed sector diffs, and strict validation for both
//! tagged ESP snapshots and legacy plain LX106 sector maps.
use crate::builder::safe_name;
use crate::parts::displays::{base64, unbase64};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;

pub const SECTOR: usize = 4096;
pub const PART_TABLE_OFFSET: usize = 0x8000;
pub const PART_TABLE_SIZE: usize = 0x0c00;
pub const PART_ENTRY_SIZE: usize = 32;
/// Bootloader and partition table sit below 0x9000 and are never writable data.
pub const MIN_DATA_OFFSET: usize = 0x9000;

/// Most decoded writable flash kept per board in a project file.
pub const MAX_FLASH_BYTES_IN_PROJECT: usize = 512 * 1024;
/// Most decoded writable flash kept across all boards in one project file.
pub const MAX_TOTAL_FLASH_BYTES: usize = 2 * 1024 * 1024;
/// Both ESP8266 boards carry a 4 MB chip (1024 sectors of 4096 bytes).
pub const LX106_SECTORS: usize = 1024;
/// Matches the project code/flash board cap in web/agent-projects.js.
pub const MAX_FLASH_BOARDS: usize = 32;

const PART_TYPE_APP: u8 = 0x00;
const PART_TYPE_DATA: u8 = 0x01;
const PART_SUB_NVS: u8 = 0x02;
const PART_SUB_FAT: u8 = 0x81;
const PART_SUB_SPIFFS: u8 = 0x82;
const PART_SUB_LITTLEFS: u8 = 0x83;
const PART_FLAG_ENCRYPTED: u32 = 0x01;

/// Flash capacity for each ESP board kind that uses a partition table.
pub fn esp_flash_size(kind: &str) -> Option<usize> {
    match kind {
        "esp32" | "esp32c3" => Some(4 << 20),
        "esp32s3" => Some(8 << 20),
        _ => None,
    }
}

/// Detects shipped MicroPython 1.29.0 ESP32/S3/C3 images (whose app sits at 0x10000..0x200000).
pub fn is_micropython_image(flash: &[u8]) -> bool {
    let Some(app) = flash.get(0x10000..0x200000) else { return false };
    app.windows(b"MicroPython".len()).any(|w| w == b"MicroPython")
        && app.windows(b"flashbdev.py".len()).any(|w| w == b"flashbdev.py")
}

pub fn is_esp_kind(kind: &str) -> bool {
    esp_flash_size(kind).is_some()
}

pub fn is_lx106_kind(kind: &str) -> bool {
    matches!(kind, "nodemcu" | "d1mini")
}

/// EEPROM size and flash page geometry for AVR boards.
pub fn avr_eeprom_size(kind: &str) -> Option<usize> {
    match kind {
        "uno" | "nano" | "promini" => Some(1024),
        "mega" => Some(4096),
        _ => None,
    }
}

pub fn avr_flash_geom(kind: &str) -> Option<(usize, usize)> {
    match kind {
        "uno" | "nano" | "promini" => Some((32_768, 128)),
        "mega" => Some((262_144, 256)),
        _ => None,
    }
}

pub fn is_avr_kind(kind: &str) -> bool {
    avr_eeprom_size(kind).is_some()
}

/// Persistent EEPROM (and optional SPM-modified flash pages) for an AVR board.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AvrSnapshot {
    pub kind: String,
    /// Trimmed trailing-0xff EEPROM contents (`len <= avr_eeprom_size`).
    pub eeprom: Vec<u8>,
    /// Optional SPM-modified flash pages (`page_idx -> raw page bytes`, `len == page_bytes`).
    pub flash: BTreeMap<u16, Vec<u8>>,
    /// The program that wrote those pages (`image_id`). Older projects do not say.
    pub image: Option<String>,
}

/// Names a program by its contents.
pub fn image_id(image: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(image);
    hex(&h.finish())
}

impl AvrSnapshot {
    pub fn is_empty(&self) -> bool {
        self.eeprom.is_empty() && self.flash.is_empty()
    }

    pub fn decoded_bytes(&self) -> usize {
        self.eeprom.len() + self.flash.values().map(Vec::len).sum::<usize>()
    }

    pub fn to_json(&self) -> Value {
        let mut obj = Map::new();
        obj.insert("kind".into(), json!(self.kind));
        obj.insert("eeprom".into(), json!(base64(&self.eeprom)));
        if !self.flash.is_empty() {
            let pages: Map<String, Value> = self
                .flash
                .iter()
                .map(|(p, bytes)| (p.to_string(), json!(base64(bytes))))
                .collect();
            obj.insert("flash".into(), Value::Object(pages));
            if let Some(image) = &self.image { obj.insert("image".into(), json!(image)); }
        }
        Value::Object(obj)
    }

    pub fn from_live(kind: &str, eeprom: &[u8], flash_diff: BTreeMap<u16, Vec<u8>>, image: &str) -> Self {
        Self {
            kind: kind.into(),
            eeprom: trim_erased(eeprom),
            image: (!flash_diff.is_empty() && !image.is_empty()).then(|| image.into()),
            flash: flash_diff,
        }
    }
}

/// Validates a tagged AVR snapshot `{ kind, eeprom, flash? }`.
pub fn validate_avr_snapshot(value: &Value, expected_kind: Option<&str>) -> Result<AvrSnapshot, String> {
    let obj = value
        .as_object()
        .ok_or_else(|| "AVR saved data entry must be an object.".to_string())?;
    for key in obj.keys() {
        if !matches!(key.as_str(), "kind" | "eeprom" | "flash" | "image") {
            return Err(format!("Unexpected key '{key}' in AVR saved data entry."));
        }
    }
    let kind = obj
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| "AVR saved data entry is missing 'kind'.".to_string())?;
    let ee_size = avr_eeprom_size(kind)
        .ok_or_else(|| format!("Unsupported AVR kind '{kind}'."))?;
    let (flash_bytes, page_bytes) = avr_flash_geom(kind).unwrap();
    if let Some(want) = expected_kind {
        if kind != want {
            return Err(format!("Saved data is for '{kind}', not '{want}'."));
        }
    }
    let ee_text = obj
        .get("eeprom")
        .and_then(Value::as_str)
        .ok_or_else(|| "AVR saved data entry is missing 'eeprom'.".to_string())?;
    let eeprom = unbase64(ee_text).ok_or_else(|| "AVR EEPROM data is not valid base64.".to_string())?;
    if eeprom.len() > ee_size {
        return Err(format!("AVR EEPROM data exceeds {ee_size} bytes."));
    }
    let mut flash = BTreeMap::new();
    let max_pages = flash_bytes / page_bytes;
    if let Some(pages_val) = obj.get("flash") {
        let pages_obj = pages_val
            .as_object()
            .ok_or_else(|| "AVR saved flash pages must be an object.".to_string())?;
        for (k, v) in pages_obj {
            let page = parse_sector_key(k, max_pages)?;
            let text = v
                .as_str()
                .ok_or_else(|| format!("AVR flash page {page} must be a base64 string."))?;
            let raw = unbase64(text)
                .ok_or_else(|| format!("AVR flash page {page} is not valid base64."))?;
            if raw.len() != page_bytes {
                return Err(format!("AVR flash page {page} must be {page_bytes} bytes."));
            }
            flash.insert(page, raw);
        }
    }
    let image = match obj.get("image") {
        None => None,
        Some(v) => Some(v.as_str().filter(|s| s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
            .ok_or("AVR saved data has an invalid 'image'.")?.to_string()),
    };
    let snap = AvrSnapshot {
        kind: kind.into(),
        eeprom: trim_erased(&eeprom),
        flash,
        image,
    };
    if snap.decoded_bytes() > MAX_FLASH_BYTES_IN_PROJECT {
        return Err(format!(
            "Saved AVR data exceeds {} KB per board.",
            MAX_FLASH_BYTES_IN_PROJECT / 1024
        ));
    }
    Ok(snap)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Partition {
    pub typ: u8,
    pub subtype: u8,
    pub offset: usize,
    pub size: usize,
    pub label: String,
    pub flags: u32,
}

impl Partition {
    pub fn end(&self) -> usize {
        self.offset + self.size
    }

    pub fn is_allowed_data(&self) -> bool {
        self.typ == PART_TYPE_DATA
            && (self.flags & PART_FLAG_ENCRYPTED) == 0
            && matches!(
                self.subtype,
                PART_SUB_NVS | PART_SUB_FAT | PART_SUB_SPIFFS | PART_SUB_LITTLEFS
            )
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PartitionTable {
    pub kind: String,
    pub flash_len: usize,
    pub all: Vec<Partition>,
    pub allowed: Vec<Partition>,
    pub layout: String,
}

impl PartitionTable {
    /// Parses and bounds-checks the ESP-IDF partition table at 0x8000.
    /// Rejects truncated images, bad entries, overlapping partitions, bad MD5
    /// checksums, and tables with no application partition.
    pub fn parse(kind: &str, flash: &[u8]) -> Result<PartitionTable, String> {
        let flash_len = flash.len();
        if flash_len < PART_TABLE_OFFSET + PART_TABLE_SIZE || flash_len % SECTOR != 0 {
            return Err(format!("Invalid flash image size ({flash_len} bytes)."));
        }
        let table = &flash[PART_TABLE_OFFSET..PART_TABLE_OFFSET + PART_TABLE_SIZE];
        let mut all = Vec::new();
        for pos in (0..PART_TABLE_SIZE).step_by(PART_ENTRY_SIZE) {
            let entry = &table[pos..pos + PART_ENTRY_SIZE];
            if entry.iter().all(|&b| b == 0xff) {
                break;
            }
            let magic = u16::from_le_bytes([entry[0], entry[1]]);
            if magic == 0xebeb {
                if !entry[2..16].iter().all(|&b| b == 0xff) {
                    return Err("Malformed partition table MD5 entry.".into());
                }
                let expected = &entry[16..32];
                let got = md5(&table[..pos]);
                if got.as_slice() != expected {
                    return Err("Partition table MD5 checksum mismatch.".into());
                }
                break;
            }
            if magic != 0x50aa {
                return Err(format!("Invalid partition table magic 0x{magic:04x} at offset 0x{pos:x}."));
            }
            let typ = entry[2];
            let subtype = entry[3];
            let offset = u32::from_le_bytes([entry[4], entry[5], entry[6], entry[7]]) as usize;
            let size = u32::from_le_bytes([entry[8], entry[9], entry[10], entry[11]]) as usize;
            let flags = u32::from_le_bytes([entry[28], entry[29], entry[30], entry[31]]);
            let raw_label = &entry[12..28];
            let end_label = raw_label.iter().position(|&b| b == 0).unwrap_or(raw_label.len());
            if raw_label[..end_label].iter().any(|&b| !(0x20..=0x7e).contains(&b))
                || raw_label[end_label..].iter().any(|&b| b != 0)
            {
                return Err(format!("Invalid label in partition entry at offset 0x{pos:x}."));
            }
            let label = String::from_utf8_lossy(&raw_label[..end_label]).into_owned();
            if size == 0 {
                return Err(format!("Partition '{label}' has zero size."));
            }
            if offset < MIN_DATA_OFFSET {
                return Err(format!("Partition '{label}' overlaps the bootloader or partition table."));
            }
            if offset % SECTOR != 0 || size % SECTOR != 0 {
                return Err(format!("Partition '{label}' is not 4 KB sector aligned."));
            }
            let Some(end) = offset.checked_add(size) else {
                return Err(format!("Partition '{label}' overflows flash bounds."));
            };
            if end > flash_len {
                return Err(format!("Partition '{label}' extends past the {flash_len}-byte flash image."));
            }
            if let Some(other) = all.iter().find(|p: &&Partition| offset < p.end() && p.offset < end) {
                return Err(format!("Partition '{label}' overlaps '{}'.", other.label));
            }
            all.push(Partition { typ, subtype, offset, size, label, flags });
        }
        if all.is_empty() {
            return Err("Partition table is empty.".into());
        }
        if !all.iter().any(|p| p.typ == PART_TYPE_APP) {
            return Err("Partition table contains no application partition.".into());
        }
        let mut allowed: Vec<Partition> = all.iter().filter(|p| p.is_allowed_data()).cloned().collect();
        // MicroPython 1.29.0's ESP32_GENERIC image uses a 3-entry table at 0x8000
        // (nvs, phy_init, factory ending at 0x200000) and registers its FAT `vfs`
        // partition dynamically at 0x200000. Only enable that clamped region for
        // that exact image layout with blank upper flash; never allow unpartitioned
        // space on arbitrary firmware.
        if let Some(vfs) = micropython_vfs_partition(flash, &all) {
            allowed.push(vfs);
        }
        allowed.sort_by_key(|p| p.offset);
        let layout = compute_layout_id(kind, flash_len, &allowed);
        Ok(PartitionTable { kind: kind.into(), flash_len, all, allowed, layout })
    }

    pub fn contains_sector(&self, sector: u16) -> bool {
        let start = usize::from(sector) * SECTOR;
        let Some(end) = start.checked_add(SECTOR) else { return false };
        if end > self.flash_len {
            return false;
        }
        self.allowed.iter().any(|p| start >= p.offset && end <= p.end())
    }

    pub fn contains_all_sectors(&self, sectors: &BTreeMap<u16, Vec<u8>>) -> bool {
        sectors.keys().all(|&s| self.contains_sector(s))
    }

    /// Reads only the allowed data partitions from the running machine and
    /// collects 4 KB sectors that differ from the immutable firmware baseline.
    /// Trailing 0xff bytes are trimmed so erased sectors encode as empty bytes.
    pub fn diff<'a>(
        &self,
        baseline: &[u8],
        read_slice: impl Fn(usize, usize) -> Option<&'a [u8]>,
    ) -> Result<Snapshot, String> {
        let mut sectors = BTreeMap::new();
        for p in &self.allowed {
            let live = read_slice(p.offset, p.size)
                .ok_or_else(|| format!("Could not read flash partition '{}'.", p.label))?;
            let base = baseline
                .get(p.offset..p.end())
                .ok_or_else(|| format!("Baseline firmware missing partition '{}'.", p.label))?;
            for (i, (live_sec, base_sec)) in live.chunks_exact(SECTOR).zip(base.chunks_exact(SECTOR)).enumerate() {
                if live_sec == base_sec {
                    continue;
                }
                let sector_num = ((p.offset / SECTOR) + i) as u16;
                sectors.insert(sector_num, trim_erased(live_sec));
            }
        }
        Ok(Snapshot {
            kind: self.kind.clone(),
            layout: self.layout.clone(),
            sectors,
        })
    }

    /// Produces a boot flash image by overlaying validated data sectors onto
    /// a copy of the baseline firmware. Never modifies `baseline` and refuses
    /// any sector outside the allowed data partitions.
    pub fn apply_to_image(&self, baseline: &[u8], snap: &Snapshot) -> Result<Vec<u8>, String> {
        if snap.kind != self.kind {
            return Err(format!("Saved data is for board kind '{}', not '{}'.", snap.kind, self.kind));
        }
        if snap.layout != self.layout {
            return Err("Saved data uses a different partition layout.".into());
        }
        if !self.contains_all_sectors(&snap.sectors) {
            return Err("Saved data contains a sector outside the allowed data partitions.".into());
        }
        let mut image = baseline.to_vec();
        for (&sector, bytes) in &snap.sectors {
            if bytes.len() > SECTOR {
                return Err(format!("Sector {sector} exceeds {SECTOR} bytes."));
            }
            let start = usize::from(sector) * SECTOR;
            let dst = image
                .get_mut(start..start + SECTOR)
                .ok_or_else(|| format!("Sector {sector} is outside flash bounds."))?;
            dst[..bytes.len()].copy_from_slice(bytes);
            dst[bytes.len()..].fill(0xff);
        }
        Ok(image)
    }
}

fn micropython_vfs_partition(flash: &[u8], all: &[Partition]) -> Option<Partition> {
    if all.len() != 3 || flash.len() <= 0x200000 {
        return None;
    }
    let matches_layout = all[0].typ == PART_TYPE_DATA
        && all[0].subtype == PART_SUB_NVS
        && all[0].offset == 0x9000
        && all[0].size == 0x6000
        && all[0].label == "nvs"
        && all[0].flags == 0
        && all[1].typ == PART_TYPE_DATA
        && all[1].subtype == 0x01
        && all[1].offset == 0xf000
        && all[1].size == 0x1000
        && all[1].label == "phy_init"
        && all[1].flags == 0
        && all[2].typ == PART_TYPE_APP
        && all[2].subtype == 0x00
        && all[2].offset == 0x10000
        && all[2].size == 0x1f0000
        && all[2].label == "factory"
        && all[2].flags == 0;
    if !matches_layout {
        return None;
    }
    let app = &flash[0x10000..0x200000];
    let has_sig = app.windows(b"MicroPython".len()).any(|w| w == b"MicroPython")
        && app.windows(b"flashbdev.py".len()).any(|w| w == b"flashbdev.py");
    if !has_sig || flash[0x200000..].iter().any(|&b| b != 0xff) {
        return None;
    }
    Some(Partition {
        typ: PART_TYPE_DATA,
        subtype: PART_SUB_FAT,
        offset: 0x200000,
        size: flash.len() - 0x200000,
        label: "vfs".into(),
        flags: 0,
    })
}

fn trim_erased(sector: &[u8]) -> Vec<u8> {
    match sector.iter().rposition(|&b| b != 0xff) {
        Some(last) => sector[..=last].to_vec(),
        None => Vec::new(),
    }
}

fn compute_layout_id(kind: &str, flash_len: usize, allowed: &[Partition]) -> String {
    let mut h = Sha256::new();
    h.update(b"esp-partitions-v1\0");
    h.update(&(kind.len() as u32).to_le_bytes());
    h.update(kind.as_bytes());
    h.update(&(flash_len as u64).to_le_bytes());
    h.update(&(allowed.len() as u32).to_le_bytes());
    for p in allowed {
        h.update(&[p.typ, p.subtype]);
        h.update(&(p.offset as u32).to_le_bytes());
        h.update(&(p.size as u32).to_le_bytes());
        h.update(&(p.flags).to_le_bytes());
        h.update(&(p.label.len() as u32).to_le_bytes());
        h.update(p.label.as_bytes());
    }
    hex(&h.finish())
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Snapshot {
    pub kind: String,
    pub layout: String,
    /// Trimmed sector contents (`len <= SECTOR`). Empty vec means all 0xff.
    pub sectors: BTreeMap<u16, Vec<u8>>,
}

impl Snapshot {
    pub fn decoded_bytes(&self) -> usize {
        self.sectors.values().map(Vec::len).sum()
    }

    pub fn to_json(&self) -> Value {
        let mut map = Map::with_capacity(self.sectors.len());
        for (&sector, bytes) in &self.sectors {
            map.insert(sector.to_string(), json!(base64(bytes)));
        }
        json!({
            "kind": self.kind,
            "layout": self.layout,
            "sectors": map,
        })
    }
}

/// Per-board persistent state held separately from immutable baseline firmware.
#[derive(Clone, Debug)]
pub struct BoardData {
    pub kind: String,
    pub table: Option<PartitionTable>,
    /// Live snapshot for the currently loaded firmware layout (may exceed project
    /// cap in memory so in-session resets/power cycles never truncate silently).
    pub snapshot: Option<Snapshot>,
    /// Saved project data waiting for firmware, or retained untouched while an
    /// incompatible firmware layout is loaded.
    pub staged: Option<Snapshot>,
    /// Present when loaded firmware cannot safely use `staged` (or has no valid
    /// partition table). While set, new-layout writes never overwrite `staged`.
    pub incompatible: Option<String>,
    pub version: u64,
    /// Incremented on explicit restore or erase so stale messages are ignored.
    pub gen: u64,
}

impl BoardData {
    pub fn new(kind: &str) -> BoardData {
        BoardData {
            kind: kind.into(),
            table: None,
            snapshot: None,
            staged: None,
            incompatible: None,
            version: 0,
            gen: 0,
        }
    }
}

/// Parses a canonical decimal sector index (`"0"` or `[1-9][0-9]*`, `< max_sectors`).
pub fn parse_sector_key(key: &str, max_sectors: usize) -> Result<u16, String> {
    if key.is_empty()
        || !key.bytes().all(|b| b.is_ascii_digit())
        || (key.len() > 1 && key.starts_with('0'))
    {
        return Err(format!("Invalid sector key '{key}'."));
    }
    let n: usize = key.parse().map_err(|_| format!("Invalid sector key '{key}'."))?;
    if n >= max_sectors || n > usize::from(u16::MAX) {
        return Err(format!("Sector {n} is out of range (max {}).", max_sectors.saturating_sub(1)));
    }
    Ok(n as u16)
}

fn is_lower_hex_64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn decode_sectors(obj: &Map<String, Value>, max_sectors: usize) -> Result<BTreeMap<u16, Vec<u8>>, String> {
    let mut out = BTreeMap::new();
    let mut total = 0usize;
    for (key, value) in obj {
        let sector = parse_sector_key(key, max_sectors)?;
        let text = value
            .as_str()
            .ok_or_else(|| format!("Sector {sector} must be a base64 string."))?;
        let raw = unbase64(text)
            .ok_or_else(|| format!("Sector {sector} is not valid base64."))?;
        if raw.len() > SECTOR {
            return Err(format!("Sector {sector} exceeds {SECTOR} bytes."));
        }
        total = total
            .checked_add(raw.len())
            .ok_or_else(|| "Saved flash data size overflow.".to_string())?;
        if total > MAX_FLASH_BYTES_IN_PROJECT {
            return Err(format!(
                "Saved flash data exceeds {} KB per board.",
                MAX_FLASH_BYTES_IN_PROJECT / 1024
            ));
        }
        out.insert(sector, trim_erased(&raw));
    }
    Ok(out)
}

/// Validates a tagged ESP snapshot `{kind, layout, sectors}`.
pub fn validate_esp_snapshot(value: &Value, expected_kind: Option<&str>) -> Result<Snapshot, String> {
    let obj = value
        .as_object()
        .ok_or_else(|| "ESP saved flash entry must be an object.".to_string())?;
    for key in obj.keys() {
        if !matches!(key.as_str(), "kind" | "layout" | "sectors") {
            return Err(format!("Unexpected key '{key}' in ESP saved flash entry."));
        }
    }
    let kind = obj
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| "ESP saved flash entry is missing 'kind'.".to_string())?;
    let flash_size = esp_flash_size(kind)
        .ok_or_else(|| format!("Unsupported ESP flash kind '{kind}'."))?;
    if let Some(want) = expected_kind {
        if kind != want {
            return Err(format!("Saved data is for '{kind}', not '{want}'."));
        }
    }
    let layout = obj
        .get("layout")
        .and_then(Value::as_str)
        .filter(|s| is_lower_hex_64(s))
        .ok_or_else(|| "ESP saved flash entry has an invalid 'layout' hash.".to_string())?;
    let sectors_obj = obj
        .get("sectors")
        .and_then(Value::as_object)
        .ok_or_else(|| "ESP saved flash entry is missing a 'sectors' object.".to_string())?;
    let sectors = decode_sectors(sectors_obj, flash_size / SECTOR)?;
    Ok(Snapshot {
        kind: kind.into(),
        layout: layout.into(),
        sectors,
    })
}

/// Validates a legacy plain LX106 sector map `{ "<sector>": "<base64>" }`.
pub fn validate_lx106_map(value: &Value) -> Result<Vec<(u16, Vec<u8>)>, String> {
    let obj = value
        .as_object()
        .ok_or_else(|| "ESP8266 saved flash entry must be a sector map.".to_string())?;
    if obj.contains_key("kind") {
        return Err("Expected an ESP8266 sector map, not a tagged ESP flash object.".into());
    }
    let sectors = decode_sectors(obj, LX106_SECTORS)?;
    Ok(sectors.into_iter().collect())
}

/// Validates the entire `data.flash` object before saving a project file.
pub fn validate_project_flash(value: &Value) -> Result<(), String> {
    let obj = value
        .as_object()
        .ok_or_else(|| "flash must be an object.".to_string())?;
    if obj.len() > MAX_FLASH_BOARDS {
        return Err(format!("flash exceeds {MAX_FLASH_BOARDS} boards."));
    }
    let mut aggregate = 0usize;
    for (id, entry) in obj {
        if !safe_name(id) {
            return Err(format!("Invalid board id '{id}' in flash."));
        }
        let bytes = if let Some(kind) = entry.as_object().and_then(|m| m.get("kind")).and_then(Value::as_str) {
            if is_avr_kind(kind) {
                validate_avr_snapshot(entry, None)?.decoded_bytes()
            } else {
                validate_esp_snapshot(entry, None)?.decoded_bytes()
            }
        } else {
            validate_lx106_map(entry)?.iter().map(|(_, s)| s.len()).sum()
        };
        aggregate = aggregate
            .checked_add(bytes)
            .ok_or_else(|| "Total flash size overflow.".to_string())?;
        if aggregate > MAX_TOTAL_FLASH_BYTES {
            return Err(format!(
                "Combined saved flash data exceeds {} KB.",
                MAX_TOTAL_FLASH_BYTES / 1024
            ));
        }
    }
    Ok(())
}

/// Minimal RFC 1321 MD5 solely for verifying the ESP-IDF partition table checksum.
pub(crate) fn md5(data: &[u8]) -> [u8; 16] {
    const S: [u32; 64] = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
        5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
        4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
        6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ];
    const K: [u32; 64] = [
        0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
        0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
        0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
        0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
        0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
        0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
        0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
        0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
    ];
    let mut a0 = 0x6745_2301u32;
    let mut b0 = 0xefcd_ab89u32;
    let mut c0 = 0x98ba_dcfeu32;
    let mut d0 = 0x1032_5476u32;

    let bit_len = (data.len() as u64) * 8;
    let mut msg = Vec::with_capacity((data.len() + 9).div_ceil(64) * 64);
    msg.extend_from_slice(data);
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_le_bytes());

    for chunk in msg.chunks_exact(64) {
        let mut m = [0u32; 16];
        for (i, w) in m.iter_mut().enumerate() {
            *w = u32::from_le_bytes([chunk[i * 4], chunk[i * 4 + 1], chunk[i * 4 + 2], chunk[i * 4 + 3]]);
        }
        let (mut a, mut b, mut c, mut d) = (a0, b0, c0, d0);
        for i in 0..64 {
            let (f, g) = match i {
                0..=15 => ((b & c) | (!b & d), i),
                16..=31 => ((d & b) | (!d & c), (5 * i + 1) % 16),
                32..=47 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | !d), (7 * i) % 16),
            };
            let f = f.wrapping_add(a).wrapping_add(K[i]).wrapping_add(m[g]);
            a = d;
            d = c;
            c = b;
            b = b.wrapping_add(f.rotate_left(S[i]));
        }
        a0 = a0.wrapping_add(a);
        b0 = b0.wrapping_add(b);
        c0 = c0.wrapping_add(c);
        d0 = d0.wrapping_add(d);
    }
    let mut out = [0u8; 16];
    out[0..4].copy_from_slice(&a0.to_le_bytes());
    out[4..8].copy_from_slice(&b0.to_le_bytes());
    out[8..12].copy_from_slice(&c0.to_le_bytes());
    out[12..16].copy_from_slice(&d0.to_le_bytes());
    out
}

fn hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

struct Sha256 {
    state: [u32; 8],
    buf: [u8; 64],
    buf_len: usize,
    total_len: u64,
}

impl Sha256 {
    fn new() -> Sha256 {
        Sha256 {
            state: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
                0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
            ],
            buf: [0; 64],
            buf_len: 0,
            total_len: 0,
        }
    }

    fn update(&mut self, mut data: &[u8]) {
        self.total_len += data.len() as u64;
        while !data.is_empty() {
            let take = (64 - self.buf_len).min(data.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            data = &data[take..];
            if self.buf_len == 64 {
                let block = self.buf;
                self.compress(&block);
                self.buf_len = 0;
            }
        }
    }

    fn finish(mut self) -> [u8; 32] {
        let bits = self.total_len * 8;
        self.buf[self.buf_len] = 0x80;
        self.buf_len += 1;
        if self.buf_len > 56 {
            self.buf[self.buf_len..].fill(0);
            let block = self.buf;
            self.compress(&block);
            self.buf_len = 0;
        }
        self.buf[self.buf_len..56].fill(0);
        self.buf[56..64].copy_from_slice(&bits.to_be_bytes());
        let block = self.buf;
        self.compress(&block);
        let mut out = [0u8; 32];
        for (chunk, word) in out.chunks_exact_mut(4).zip(self.state) {
            chunk.copy_from_slice(&word.to_be_bytes());
        }
        out
    }

    fn compress(&mut self, block: &[u8; 64]) {
        const K: [u32; 64] = [
            0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
            0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
            0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
            0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
            0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
            0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
            0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
            0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
        ];
        let mut w = [0u32; 64];
        for (i, c) in block.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes(c.try_into().unwrap());
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = self.state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = h.wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        for (dst, add) in self.state.iter_mut().zip([a, b, c, d, e, f, g, h]) {
            *dst = dst.wrapping_add(add);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn put_entry(buf: &mut [u8], idx: usize, typ: u8, sub: u8, off: u32, size: u32, label: &str, flags: u32) {
        let pos = idx * PART_ENTRY_SIZE;
        buf[pos..pos + 2].copy_from_slice(&0x50aau16.to_le_bytes());
        buf[pos + 2] = typ;
        buf[pos + 3] = sub;
        buf[pos + 4..pos + 8].copy_from_slice(&off.to_le_bytes());
        buf[pos + 8..pos + 12].copy_from_slice(&size.to_le_bytes());
        let name = label.as_bytes();
        buf[pos + 12..pos + 28].fill(0);
        buf[pos + 12..pos + 12 + name.len()].copy_from_slice(name);
        buf[pos + 28..pos + 32].copy_from_slice(&flags.to_le_bytes());
    }

    fn write_md5(buf: &mut [u8], count: usize) {
        let pos = count * PART_ENTRY_SIZE;
        buf[pos..pos + 2].copy_from_slice(&0xebebu16.to_le_bytes());
        let digest = md5(&buf[..pos]);
        buf[pos + 16..pos + 32].copy_from_slice(&digest);
    }

    fn sample_image() -> Vec<u8> {
        let mut img = vec![0xff; 4 << 20];
        let pt = &mut img[PART_TABLE_OFFSET..PART_TABLE_OFFSET + PART_TABLE_SIZE];
        put_entry(pt, 0, PART_TYPE_DATA, PART_SUB_NVS, 0x9000, 0x5000, "nvs", 0);
        put_entry(pt, 1, PART_TYPE_DATA, 0x00, 0xe000, 0x2000, "otadata", 0);
        put_entry(pt, 2, PART_TYPE_APP, 0x10, 0x10000, 0x140000, "app0", 0);
        put_entry(pt, 3, PART_TYPE_DATA, PART_SUB_SPIFFS, 0x290000, 0x160000, "spiffs", 0);
        put_entry(pt, 4, PART_TYPE_DATA, 0x03, 0x3f0000, 0x10000, "coredump", 0);
        put_entry(pt, 5, PART_TYPE_DATA, PART_SUB_FAT, 0x150000, 0x10000, "encfat", PART_FLAG_ENCRYPTED);
        write_md5(pt, 6);
        img
    }

    #[test]
    fn md5_matches_rfc1321_vectors() {
        assert_eq!(hex(&md5(b"")), "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(hex(&md5(b"abc")), "900150983cd24fb0d6963f7d28e17f72");
        assert_eq!(hex(&md5(b"message digest")), "f96b697d7cb7938d525a2f31aaf161d0");
    }

    #[test]
    fn partition_table_allows_only_unencrypted_nvs_and_filesystems() {
        let img = sample_image();
        let pt = PartitionTable::parse("esp32", &img).unwrap();
        let names: Vec<&str> = pt.allowed.iter().map(|p| p.label.as_str()).collect();
        assert_eq!(names, ["nvs", "spiffs"]);
        // Bootloader, partition table, otadata, app0, encrypted fat, and coredump are rejected.
        for sector in [0u16, 1, 8, 14, 15, 16, 0x150, 0x3f0, 1024] {
            assert!(!pt.contains_sector(sector), "sector {sector} must not be allowed");
        }
        assert!(pt.contains_sector(9) && pt.contains_sector(13));
        assert!(pt.contains_sector(0x290) && pt.contains_sector(0x3ef));

        // Bad MD5, overlapping partition, and bootloader overlap are rejected.
        let mut bad_md5 = img.clone();
        bad_md5[PART_TABLE_OFFSET + 6 * PART_ENTRY_SIZE + 16] ^= 1;
        assert!(PartitionTable::parse("esp32", &bad_md5).unwrap_err().contains("MD5"));

        let mut overlap = vec![0xff; 4 << 20];
        let pto = &mut overlap[PART_TABLE_OFFSET..PART_TABLE_OFFSET + PART_TABLE_SIZE];
        put_entry(pto, 0, PART_TYPE_APP, 0x00, 0x10000, 0x20000, "factory", 0);
        put_entry(pto, 1, PART_TYPE_DATA, PART_SUB_NVS, 0x20000, 0x5000, "nvs", 0);
        write_md5(pto, 2);
        assert!(PartitionTable::parse("esp32", &overlap).unwrap_err().contains("overlaps"));

        let mut low = vec![0xff; 4 << 20];
        let ptl = &mut low[PART_TABLE_OFFSET..PART_TABLE_OFFSET + PART_TABLE_SIZE];
        put_entry(ptl, 0, PART_TYPE_APP, 0x00, 0x10000, 0x20000, "factory", 0);
        put_entry(ptl, 1, PART_TYPE_DATA, PART_SUB_NVS, 0x8000, 0x5000, "nvs", 0);
        write_md5(ptl, 2);
        assert!(PartitionTable::parse("esp32", &low).unwrap_err().contains("bootloader"));

        // Arbitrary firmware with the same 3-entry table but without MicroPython signatures
        // must never expose unpartitioned flash above 0x200000.
        let mut generic = vec![0xff; 4 << 20];
        let ptg = &mut generic[PART_TABLE_OFFSET..PART_TABLE_OFFSET + PART_TABLE_SIZE];
        put_entry(ptg, 0, PART_TYPE_DATA, PART_SUB_NVS, 0x9000, 0x6000, "nvs", 0);
        put_entry(ptg, 1, PART_TYPE_DATA, 0x01, 0xf000, 0x1000, "phy_init", 0);
        put_entry(ptg, 2, PART_TYPE_APP, 0x00, 0x10000, 0x1f0000, "factory", 0);
        write_md5(ptg, 3);
        let parsed_generic = PartitionTable::parse("esp32", &generic).unwrap();
        assert_eq!(parsed_generic.allowed.iter().map(|p| p.label.as_str()).collect::<Vec<_>>(), ["nvs"]);
        assert!(!parsed_generic.contains_sector(512));
    }

    #[test]
    fn diff_preserves_erased_sectors_and_rejects_code_or_layout_mismatch() {
        let mut base = sample_image();
        // Seed non-0xff bytes in sector 9 so erasing it back to 0xff stays recorded.
        base[9 * SECTOR] = 0x42;
        let pt = PartitionTable::parse("esp32", &base).unwrap();
        let mut live = base.clone();
        live[9 * SECTOR..10 * SECTOR].fill(0xff);
        live[0x290 * SECTOR..0x290 * SECTOR + 5].copy_from_slice(b"hello");
        // Changes outside allowed partitions (app0, otadata) are never exported.
        live[0x10 * SECTOR] = 0x99;
        live[0xe * SECTOR] = 0x77;
        let snap = pt.diff(&base, |off, len| live.get(off..off + len)).unwrap();
        assert_eq!(snap.sectors.keys().copied().collect::<Vec<_>>(), [9, 0x290]);
        assert!(snap.sectors[&9].is_empty());
        assert_eq!(snap.sectors[&0x290], b"hello");

        let restored = pt.apply_to_image(&base, &snap).unwrap();
        assert_eq!(restored[9 * SECTOR], 0xff);
        assert_eq!(&restored[0x290 * SECTOR..0x290 * SECTOR + 5], b"hello");
        assert_eq!(restored[0x10 * SECTOR], 0xff);
        assert_eq!(restored[0xe * SECTOR], 0xff);

        // Code sector injected directly into a snapshot is rejected.
        let mut forged = snap.clone();
        forged.sectors.insert(0x10, vec![0xaa]);
        assert!(pt.apply_to_image(&base, &forged).is_err());

        // Different layout hash is rejected.
        let mut other = snap.clone();
        other.layout = "0".repeat(64);
        assert!(pt.apply_to_image(&base, &other).is_err());
    }

    #[test]
    fn validators_reject_bad_formats_wrong_kinds_and_oversize_payloads() {
        let layout = "a".repeat(64);
        let good_esp = json!({
            "kind": "esp32",
            "layout": layout,
            "sectors": { "9": base64(&[1, 2, 3, 4]) }
        });
        assert!(validate_esp_snapshot(&good_esp, Some("esp32")).is_ok());
        assert!(validate_esp_snapshot(&good_esp, Some("esp32s3")).is_err());
        assert!(validate_lx106_map(&good_esp).is_err());

        let good_lx = json!({ "100": base64(&[5, 6, 7, 8]) });
        assert!(validate_lx106_map(&good_lx).is_ok());
        assert!(validate_esp_snapshot(&good_lx, Some("esp32")).is_err());

        // Non-canonical sector key, extra property, and oversize sector.
        let bad_key = json!({ "kind": "esp32", "layout": layout, "sectors": { "09": "" } });
        assert!(validate_esp_snapshot(&bad_key, Some("esp32")).is_err());
        let extra = json!({ "kind": "esp32", "layout": layout, "sectors": {}, "exe": "x" });
        assert!(validate_esp_snapshot(&extra, Some("esp32")).is_err());
        let too_big_sector = json!({ "kind": "esp32", "layout": layout, "sectors": { "9": base64(&vec![1; SECTOR + 1]) } });
        assert!(validate_esp_snapshot(&too_big_sector, Some("esp32")).is_err());

        // Aggregate and per-board overflow are rejected, never truncated.
        let mut big = Map::new();
        for i in 0..129 {
            big.insert((0x290 + i).to_string(), json!(base64(&vec![1; SECTOR])));
        }
        let overflow = json!({ "kind": "esp32", "layout": layout, "sectors": big });
        assert!(validate_esp_snapshot(&overflow, Some("esp32")).unwrap_err().contains("512 KB"));

        let mut full_one = Map::new();
        for i in 0..128 {
            full_one.insert((0x290 + i).to_string(), json!(base64(&vec![1; SECTOR])));
        }
        let five = json!({
            "b1": { "kind": "esp32", "layout": layout, "sectors": full_one },
            "b2": { "kind": "esp32", "layout": layout, "sectors": full_one },
            "b3": { "kind": "esp32", "layout": layout, "sectors": full_one },
            "b4": { "kind": "esp32", "layout": layout, "sectors": full_one },
            "b5": { "kind": "esp32", "layout": layout, "sectors": { "9": base64(&[1]) } }
        });
        assert!(validate_project_flash(&five).unwrap_err().contains("Combined"));
    }

    #[test]
    fn esp32s3_8mb_and_esp32c3_4mb_snapshots_validate() {
        let mut s3_img = vec![0xff; 8 << 20];
        let pt = &mut s3_img[PART_TABLE_OFFSET..PART_TABLE_OFFSET + PART_TABLE_SIZE];
        put_entry(pt, 0, PART_TYPE_DATA, PART_SUB_NVS, 0x9000, 0x5000, "nvs", 0);
        put_entry(pt, 1, PART_TYPE_APP, 0x10, 0x10000, 0x330000, "app0", 0);
        put_entry(pt, 2, PART_TYPE_DATA, PART_SUB_SPIFFS, 0x670000, 0x180000, "spiffs", 0);
        write_md5(pt, 3);
        let parsed = PartitionTable::parse("esp32s3", &s3_img).unwrap();
        assert!(parsed.contains_sector(0x670)); // sector 1648 (> 1024)
        let mut live = s3_img.clone();
        live[0x670 * SECTOR..0x670 * SECTOR + 4].copy_from_slice(b"S3OK");
        let snap = parsed.diff(&s3_img, |off, len| live.get(off..off + len)).unwrap();
        assert!(validate_esp_snapshot(&snap.to_json(), Some("esp32s3")).is_ok());
        assert!(validate_esp_snapshot(&snap.to_json(), Some("esp32c3")).is_err());

        let c3_img = sample_image();
        let c3_pt = PartitionTable::parse("esp32c3", &c3_img).unwrap();
        assert_eq!(c3_pt.flash_len, 4 << 20);
        let c3_bad = json!({ "kind": "esp32c3", "layout": "b".repeat(64), "sectors": { "1024": base64(&[1]) } });
        assert!(validate_esp_snapshot(&c3_bad, Some("esp32c3")).is_err());
    }
}
