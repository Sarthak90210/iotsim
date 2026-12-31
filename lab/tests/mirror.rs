//! The whole servo project without the page: the real leader and follower firmware on two boards,
//! servos, wires, a bench supply, and a hand that turns the leader's horns.
use lab::{bench::{Bench, Scene}, builder, catalog::Catalog};
use serde_json::{json, Value};

const ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/..");
fn read(p: &str) -> Vec<u8> { std::fs::read(format!("{ROOT}/{p}")).unwrap_or_else(|e| panic!("{p}: {e}")) }

#[test]
fn follower_mirrors_the_leader_over_esp_now() {
    let project: Value = serde_json::from_slice(&read("examples/servo-mirror/project.json")).unwrap();
    let scene: Scene = serde_json::from_value(project["scene"].clone()).unwrap();
    let mut bench = Bench::new(Catalog::parse(&read("web/catalog.json")).unwrap(), read("roms/esp32_rev300_rom.elf"));
    bench.set_scene(&scene).unwrap();
    for id in ["leader", "follower"] { 
        let image = builder::arduino(ROOT.as_ref(), project["code"][id]["source"].as_str().unwrap(), &mut |_| {}).unwrap();
        bench.load(id, image).unwrap();
    }
    let run = |bench: &mut Bench, ms: u64| for _ in 0..ms { bench.step_ms().unwrap(); };
    let t0 = std::time::Instant::now();
    run(&mut bench, 1500);
    for angles in [[0.0, 90.0, 180.0], [45.0, 135.0, 20.0], [170.0, 10.0, 95.0]] {
        for (i, a) in angles.iter().enumerate() { bench.touch(&format!("turn{}", i + 1), &json!(a)); }
        run(&mut bench, 900);
        let s = bench.state();
        let got: Vec<f64> = (1..=3).map(|i| s["parts"][format!("arm{i}")]["angle"].as_f64().unwrap()).collect();
        println!("leader {angles:?} -> follower {got:.1?} {}", s["warnings"]);
        for (g, a) in got.iter().zip(angles) { assert!((g - a).abs() < 4.0, "{got:?} should follow {angles:?}\n{s:#}"); }
    }
    println!("{} ms simulated in {} ms, {} frames on the air", bench.now_ms(), t0.elapsed().as_millis(), bench.frames);
    for b in &bench.boards { println!("--- {} {:?}\n{}", b.id, b.fault, String::from_utf8_lossy(&b.serial).lines().rev().take(4).collect::<Vec<_>>().join("\n")); }
}
