//! Bench BLE bridge: routes board-to-board Bluetooth LE over the shared `esp_soc::ble::peer::air::Air`
//! using the bench distance/loss model (`Transmission::heard`), and exposes each board's local
//! `Session` to the laptop panel. Does not touch OS Bluetooth hardware.
use crate::fabric::Fabric;
use crate::lan::laptop::Laptop;
use crate::parts::Noise;
use crate::world::{board_mac, Board, Transmission};
use esp_soc::ble::peer::air::Air;
use serde_json::{json, Value};
use std::collections::HashMap;

#[derive(Default)]
struct PeerView {
    name: String,
    services: Vec<String>,
    advertising: bool,
    connected: bool,
}

#[derive(Default)]
pub struct Registry {
    views: HashMap<String, PeerView>,
    air: Air,
}

fn parse_adv_line(view: &mut PeerView, line: &str) {
    // Format from `esp_soc::ble::peer::Peer::advertisement`:
    // `advertising name="bench" service=180f data=...`
    if let Some(rest) = line.strip_prefix("advertising ") {
        let mut services = Vec::new();
        if let Some(pos) = rest.find("name=\"") {
            let after = &rest[pos + 6..];
            if let Some(end) = after.find('"') {
                view.name = after[..end].to_string();
            }
        }
        for tok in rest.split_whitespace() {
            if let Some(uuid) = tok.strip_prefix("service=") {
                services.push(uuid.to_string());
            }
        }
        view.services = services;
    }
}

fn board_bd_addr(b: &Board) -> [u8; 6] {
    let mac = board_mac(&b.id, b.kind.mac_prefix());
    // ESP32 Bluetooth MAC is base_mac + 2 (board_mac clears the low 2 bits); HCI order is LSB first.
    [mac[5].wrapping_add(2), mac[4], mac[3], mac[2], mac[1], mac[0]]
}

impl Registry {
    pub fn poll(
        &mut self,
        boards: &mut [Board],
        laptops: &[(Laptop, Value)],
        fabric: &Fabric,
        noise: &mut Noise,
        now_us: u64,
        news: &mut Vec<Value>,
    ) {
        if self.views.is_empty() && self.air.is_empty() && !boards.iter().any(|b| !b.m.ble().hooks.is_empty()) {
            return;
        }
        self.views.retain(|id, _| boards.iter().any(|b| &b.id == id && !b.m.ble().hooks.is_empty()));
        let mut live = Vec::new();
        let mut radio: HashMap<String, (Value, f64, f64, f64, f64)> = HashMap::new();
        for b in boards.iter_mut() {
            if b.m.ble().hooks.is_empty() {
                continue;
            }
            if !b.m.ble().session.has_air() {
                let addr = board_bd_addr(b);
                let ep = b.m.ble_mut().session.attach_air(addr);
                self.air.register(b.id.clone(), ep);
            }
            let chip = fabric.chip(&b.id);
            let powered = chip.is_none_or(|c| fabric.powered(c));
            let on = powered && b.fault.is_none() && b.m.sleep() != 2 && b.m.ble().status == 2;
            live.push((b.id.clone(), on));
            if let Some(c) = chip {
                radio.insert(
                    b.id.clone(),
                    (
                        fabric.pose(c).clone(),
                        fabric.chip_num(c, "tx_dbm"),
                        fabric.chip_num(c, "antenna_loss_db"),
                        fabric.chip_num(c, "sensitivity_dbm"),
                        fabric.chip_num(c, "radio_loss_percent"),
                    ),
                );
            }
        }
        let mut hear = |from: &str, to: &str| -> Option<i8> {
            let (src_pose, tx_dbm, ant_loss, _, _) = radio.get(from)?;
            let (dst_pose, _, _, sens, loss) = radio.get(to)?;
            let tx = Transmission {
                source: from.to_string(),
                port: None,
                air: true,
                channel: None,
                ht_center: None,
                pose: src_pose.clone(),
                power: *tx_dbm,
                loss: *ant_loss,
                frame: Vec::new(),
                arrives: 0,
            };
            tx.heard(dst_pose, *sens, *loss, noise)
        };
        self.air.step(now_us, &live, &mut hear);

        let now_ms = now_us / 1000;
        for b in boards.iter_mut() {
            if b.m.ble().hooks.is_empty() {
                continue;
            }
            let cycles = b.cycles();
            b.m.ble_mut().session.advance_to(cycles);
            let view = self.views.entry(b.id.clone()).or_default();
            let mut lines = Vec::new();
            while let Some(raw) = b.m.ble_mut().lines.take() {
                let clean = raw
                    .strip_prefix("t=")
                    .and_then(|s| s.split_once("s "))
                    .map_or(raw.as_str(), |(_, rest)| rest);
                lines.push(clean.to_string());
            }
            lines.extend(b.m.ble_mut().session.drain_log());
            for line in lines {
                parse_adv_line(view, &line);
                for (l, _) in laptops {
                    news.push(json!({
                        "t": "lan",
                        "id": l.id,
                        "k": "ble",
                        "board": b.id,
                        "text": line,
                        "at": now_ms,
                    }));
                }
            }
            view.advertising = b.m.ble().session.is_advertising();
            view.connected = b.m.ble().session.is_connected();
        }
    }

    pub fn command(&mut self, boards: &mut [Board], board_id: &str, cmd: &str) -> Result<(), String> {
        let b = boards
            .iter_mut()
            .find(|b| b.id == board_id)
            .ok_or_else(|| format!("No ESP32 board named {board_id}."))?;
        if b.m.ble().hooks.is_empty() {
            return Err(format!("{board_id} has no BLE firmware loaded."));
        }
        let peers = self.air.busy_peers(board_id);
        if !peers.is_empty() {
            return Err(format!(
                "{board_id} is connected to another board ({}) and busy for the laptop.",
                peers.join(", ")
            ));
        }
        b.m.ble_mut().session.command(cmd)
    }

    pub fn list(&self, boards: &[Board]) -> Value {
        let items: Vec<Value> = boards
            .iter()
            .filter(|b| !b.m.ble().hooks.is_empty())
            .map(|b| {
                let v = self.views.get(&b.id);
                let peers = self.air.busy_peers(&b.id);
                let busy = !peers.is_empty();
                json!({
                    "id": b.id,
                    "name": v.map_or("", |v| v.name.as_str()),
                    "services": v.map_or(&[][..], |v| v.services.as_slice()),
                    "advertising": b.m.ble().session.is_advertising(),
                    "connected": b.m.ble().session.is_connected(),
                    "busy": busy,
                    "peers": peers,
                })
            })
            .collect();
        Value::Array(items)
    }
}
