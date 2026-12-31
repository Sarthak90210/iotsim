//! Nodal analysis for the bench. Every source has a series resistance, so each one is a
//! conductance and a current, and the whole circuit is one linear system.
//! Diodes and transistors are piecewise linear: each is in one of a few states, and linear in it.

/// Leak from every node to the reference. It keeps circuits that share no ground solvable, and
/// leaves them floating against each other as real ones do.
const LEAK: f64 = 1e-9;

/// An element whose behaviour depends on the voltages around it.
#[derive(Clone, Copy, PartialEq)]
pub enum Element {
    /// Open below `vf`, `ohms` above it.
    Diode { a: usize, k: usize, vf: f64, ohms: f64 },
    /// Carries `gain` amps for every volt of `g` above `vth` over `s`, from `d` to `s`, as far as
    /// `drop` and `ohms` let it. `both` ways once it is on, as a MOSFET does and a bipolar one not.
    Transistor { g: usize, d: usize, s: usize, vth: f64, gain: f64, drop: f64, ohms: f64, both: bool },
    /// One output of an H bridge: with `en` above `vth` it joins `out` to `vs` or `gnd`, as `inp` says.
    HalfBridge { inp: usize, en: usize, vs: usize, gnd: usize, out: usize, vth: f64, drop: f64, ohms: f64 },
    /// `volts` from `minus` to `plus` behind `ohms`, up to `max` amps. From there on it gives that
    /// current, at whatever voltage the load makes of it.
    Limited { plus: usize, minus: usize, volts: f64, ohms: f64, max: f64 },
}
use Element::*;
/// States of the elements. A diode is off or on.
const OFF: u8 = 0;
const ON: u8 = 1;
/// A transistor or a supply that limits the current; an H bridge that joins its output to ground.
const LIMITS: u8 = 2;
const LOW: u8 = 2;

impl Element {
    /// The state these voltages put it in.
    fn state(&self, v: &[f64], now: u8) -> u8 {
        match *self {
            Diode { a, k, vf, .. } => u8::from(v[a] - v[k] > vf),
            Transistor { g, d, s, vth, gain, drop, ohms, both } => {
                let over = v[g] - v[s] - vth;
                let room = v[d] - v[s] - drop;
                // One that limited too much current drove its own voltage below zero, and is simply
                // on. The slack keeps one at the corner from flipping on rounding.
                if over <= 0.0 || room < 0.0 && !both && now != LIMITS { OFF } else if room > gain * over * ohms * if now == LIMITS { 0.999_999 } else { 1.000_001 } { LIMITS } else { ON }
            }
            HalfBridge { inp, en, vs, gnd, out, vth, drop, .. } => {
                if v[en] - v[gnd] <= vth { OFF }
                else if v[inp] - v[gnd] > vth { if v[vs] - v[out] > drop { ON } else { OFF } }
                else if v[out] - v[gnd] > drop { LOW } else { OFF }
            }
            // the slack keeps one at the corner from flipping on rounding
            Limited { plus, minus, volts, ohms, max } => if (volts - v[plus] + v[minus]) / ohms > max * if now == LIMITS { 0.999_999 } else { 1.000_001 } { LIMITS } else { ON },
        }
    }
    /// The two nodes joined in this state, with the drop and resistance between them.
    fn path(&self, state: u8) -> Option<(usize, usize, f64, f64)> {
        match (*self, state) {
            (_, OFF) => None,
            (Diode { a, k, vf, ohms }, _) => Some((a, k, vf, ohms)),
            (Transistor { d, s, drop, ohms, .. }, _) => Some((d, s, drop, ohms)),
            (HalfBridge { vs, out, drop, ohms, .. }, ON) => Some((vs, out, drop, ohms)),
            (HalfBridge { gnd, out, drop, ohms, .. }, _) => Some((out, gnd, drop, ohms)),
            (Limited { plus, minus, volts, ohms, .. }, _) => Some((plus, minus, volts, ohms)),
        }
    }
    fn amps(&self, v: &[f64], state: u8) -> f64 {
        match (*self, state) {
            (Transistor { g, s, vth, gain, .. }, LIMITS) => return gain * (v[g] - v[s] - vth),
            (Limited { max, .. }, LIMITS) => return max,
            // what a supply gives leaves it at plus
            (Limited { plus, minus, volts, ohms, .. }, _) => return (volts - v[plus] + v[minus]) / ohms,
            _ => {}
        }
        self.path(state).map_or(0.0, |(a, b, drop, ohms)| (v[a] - v[b] - drop) / ohms)
    }
    fn nodes(&self) -> ([usize; 5], usize) {
        match *self { Diode { a, k, .. } => ([a, k, 0, 0, 0], 2), Transistor { g, d, s, .. } => ([g, d, s, 0, 0], 3), Limited { plus, minus, .. } => ([plus, minus, 0, 0, 0], 2), HalfBridge { inp, en, vs, gnd, out, .. } => ([inp, en, vs, gnd, out], 5) }
    }
}

/// The elements between `n` nodes, ready to solve.
#[derive(Clone, Default, PartialEq)]
pub struct Circuit {
    n: usize,
    g: Vec<f64>,
    i: Vec<f64>,
    pub elements: Vec<Element>,
    /// node pairs joined by something that conducts
    links: Vec<(usize, usize)>,
    /// node pairs joined by near-zero-ohm alias/pass-through jumpers (<= 0.05 ohm)
    jumpers: Vec<(usize, usize)>,
    /// nodes held by a source
    held: Vec<usize>,
}

#[derive(Clone, Default)]
pub struct Solution {
    pub v: Vec<f64>,
    /// the state of every element
    pub on: Vec<u8>,
    /// whether anything but a weak pull decides a node's voltage
    pub anchored: Vec<bool>,
    /// nodes with the same number belong to one connected circuit
    island: Vec<usize>,
}
impl Solution {
    pub fn joined(&self, a: usize, b: usize) -> bool { self.island[a] == self.island[b] }
    pub fn across(&self, a: usize, b: usize) -> f64 { self.v[a] - self.v[b] }
    pub fn amps(&self, c: &Circuit, e: usize) -> f64 { c.elements[e].amps(&self.v, self.on[e]) }
    /// Heat in an element.
    pub fn watts(&self, c: &Circuit, e: usize) -> f64 {
        self.amps(c, e) * match (c.elements[e], self.on[e]) { (el, s) => el.path(s).map_or(0.0, |(a, b, ..)| self.across(a, b)) }
    }
}

impl Circuit {
    pub fn new(n: usize) -> Circuit {
        let mut c = Circuit { n, g: vec![0.0; n * n], i: vec![0.0; n], ..Default::default() };
        for k in 0..n { c.g[k * n + k] = LEAK; }
        c
    }
    fn conduct(&mut self, a: usize, b: usize, ohms: f64) {
        let (g, n) = (1.0 / ohms.max(1e-3), self.n);
        self.g[a * n + a] += g; self.g[b * n + b] += g;
        self.g[a * n + b] -= g; self.g[b * n + a] -= g;
    }
    pub fn resistor(&mut self, a: usize, b: usize, ohms: f64) {
        if a == b { return; }
        self.conduct(a, b, ohms);
        self.links.push((a, b));
        if ohms <= 0.05 { self.jumpers.push((a, b)); }
    }
    /// Near-zero-ohm alias and pass-through jumpers for exact copper-net checks.
    pub fn jumpers(&self) -> &[(usize, usize)] { &self.jumpers }
    /// `volts` from `minus` to `plus` behind `ohms`.
    pub fn source(&mut self, plus: usize, minus: usize, volts: f64, ohms: f64) {
        if plus == minus { return; }
        self.pull(plus, minus, volts, ohms);
        self.links.push((plus, minus));
        self.held.push(plus);
    }
    /// A source that gives no more than `max` amps. Returns the element's number, for its current.
    pub fn limited(&mut self, plus: usize, minus: usize, volts: f64, ohms: f64, max: f64) -> usize {
        if plus != minus { self.links.push((plus, minus)); self.held.push(plus); }
        self.add(Limited { plus, minus, volts, ohms: ohms.max(1e-3), max })
    }
    /// A source too weak to count as driving the node: a chip's internal pull resistor.
    pub fn pull(&mut self, plus: usize, minus: usize, volts: f64, ohms: f64) {
        if plus == minus { return; }
        self.conduct(plus, minus, ohms);
        let amps = volts / ohms.max(1e-3);
        self.i[plus] += amps; self.i[minus] -= amps;
    }
    /// Returns the element's number, for its current and heat in a `Solution`.
    pub fn add(&mut self, e: Element) -> usize { self.elements.push(e); self.elements.len() - 1 }
    pub fn diode(&mut self, a: usize, k: usize, vf: f64, ohms: f64) -> usize { self.add(Diode { a, k, vf, ohms: ohms.max(1e-3) }) }
    /// Nodes that something other than an input is attached to.
    pub fn loaded(&self) -> Vec<bool> {
        let mut l = vec![false; self.n];
        for &(a, b) in &self.links { l[a] = true; l[b] = true; }
        for e in &self.elements { let (nodes, n) = e.nodes(); for k in &nodes[..n] { l[*k] = true; } }
        l
    }

    /// Solves for the node voltages, moving one element at a time to another state until all of
    /// them are consistent. `hint` is the states of last time, usually right already.
    pub fn solve(&self, hint: &[u8]) -> Solution {
        let n = self.n;
        let mut on: Vec<u8> = (0..self.elements.len()).map(|e| hint.get(e).copied().unwrap_or(OFF)).collect();
        let mut v = Vec::new();
        for _ in 0..=3 * self.elements.len() + 1 {
            let (mut g, mut x) = (self.g.clone(), self.i.clone());
            for (e, on) in self.elements.iter().zip(&on) {
                if let (Transistor { g: b, d, s, vth, gain, .. }, LIMITS) = (*e, *on) {
                    g[d * n + b] += gain; g[d * n + s] -= gain; g[s * n + b] -= gain; g[s * n + s] += gain;
                    x[d] += gain * vth; x[s] -= gain * vth;
                } else if let (Limited { plus, minus, max, .. }, LIMITS) = (*e, *on) {
                    x[plus] += max; x[minus] -= max;
                } else if let Some((a, b, drop, ohms)) = e.path(*on).filter(|p| p.0 != p.1) {
                    let c = 1.0 / ohms;
                    g[a * n + a] += c; g[b * n + b] += c; g[a * n + b] -= c; g[b * n + a] -= c;
                    x[a] += drop * c; x[b] -= drop * c;
                }
            }
            eliminate(&mut g, &mut x, n);
            v = x;
            let wrong = self.elements.iter().zip(&on).enumerate().find_map(|(k, (e, on))| Some((k, e.state(&v, *on))).filter(|s| s.1 != *on));
            match wrong { Some((k, state)) => on[k] = state, None => break }
        }
        // what passes no more than the leak does not hold anything
        let joins: Vec<(usize, usize)> = self.elements.iter().zip(&on).filter(|(e, on)| e.amps(&v, **on).abs() > 100.0 * LEAK || matches!((e, **on), (Transistor { .. }, ON) | (HalfBridge { .. }, ON | LOW))).filter_map(|(e, on)| e.path(*on).map(|p| (p.0, p.1))).collect();
        let island = self.islands(&joins);
        let mut held = vec![false; self.n];
        for &h in &self.held { held[island[h]] = true; }
        let anchored = island.iter().map(|i| held[*i]).collect();
        Solution { v, on, anchored, island }
    }

    fn islands(&self, joins: &[(usize, usize)]) -> Vec<usize> {
        fn find(p: &mut [usize], mut x: usize) -> usize { while p[x] != x { p[x] = p[p[x]]; x = p[x]; } x }
        let mut parent: Vec<usize> = (0..self.n).collect();
        for (a, b) in self.links.iter().chain(joins) { let (a, b) = (find(&mut parent, *a), find(&mut parent, *b)); parent[a] = b; }
        (0..self.n).map(|k| find(&mut parent, k)).collect()
    }
}

/// Gaussian elimination. Without a transistor in its active region the matrix is symmetric and
/// diagonally dominant and no row ever moves; with one, a weak pivot gives way to a stronger row.
fn eliminate(g: &mut [f64], x: &mut [f64], n: usize) {
    for k in 0..n {
        let (mut best, mut most) = (k, 0.0);
        for r in k..n { let a = g[r * n + k].abs(); if a > most { (best, most) = (r, a); } }
        if best != k && g[k * n + k].abs() < 0.1 * most { for c in k..n { g.swap(k * n + c, best * n + c); } x.swap(k, best); }
        let (top, rest) = g.split_at_mut((k + 1) * n);
        let pivot = &top[k * n..];
        for r in k + 1..n {
            let row = &mut rest[(r - k - 1) * n..(r - k) * n];
            if row[k] == 0.0 { continue; }
            let f = row[k] / pivot[k];
            for c in k..n { row[c] -= f * pivot[c]; }
            x[r] -= f * x[k];
        }
    }
    for k in (0..n).rev() {
        for c in k + 1..n { x[k] -= g[k * n + c] * x[c]; }
        x[k] /= g[k * n + k];
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn supply_holds_its_current_limit() {
        // volts, limit, load, and what an ideal supply gives
        for (volts, max, load, want_v, want_ma) in [(5.0, 0.01, 220.0, 2.2, 10.0), (5.0, 3.0, 220.0, 5.0, 22.727), (12.0, 0.5, 0.01, 0.005, 500.0), (5.0, 0.0, 220.0, 0.0, 0.0)] {
            let mut c = Circuit::new(3); // the supply floats: 0 is not part of it
            let e = c.limited(1, 2, volts, 0.02, max); c.resistor(1, 2, load);
            let s = c.solve(&[]);
            assert!((s.across(1, 2) - want_v).abs() < 0.002 && (s.amps(&c, e) * 1000.0 - want_ma).abs() < 0.01, "{volts} V, {max} A, {load} ohms: {} V {} mA", s.across(1, 2), s.amps(&c, e) * 1000.0);
            assert_eq!(s.on, c.solve(&s.on).on);
        }
        // into an LED it settles where the LED takes the limit, and nothing at all is no trouble
        let mut c = Circuit::new(2); let e = c.limited(1, 0, 5.0, 0.02, 0.01); let d = c.diode(1, 0, 1.9, 8.0);
        let s = c.solve(&[]);
        assert!((s.amps(&c, d) - 0.01).abs() < 1e-6 && (s.across(1, 0) - 1.98).abs() < 0.001 && (s.amps(&c, e) - 0.01).abs() < 1e-9);
        let mut c = Circuit::new(2); c.limited(1, 0, 5.0, 0.02, 0.01);
        assert!((c.solve(&[]).across(1, 0) - 5.0).abs() < 0.001);
    }
    #[test]
    fn divider_and_led() {
        let mut c = Circuit::new(4); // 0 gnd, 1 supply, 2 divider, 3 LED anode
        c.source(1, 0, 5.0, 0.01);
        c.resistor(1, 2, 10_000.0); c.resistor(2, 0, 20_000.0);
        c.resistor(1, 3, 220.0); let d = c.diode(3, 0, 1.9, 8.0);
        let s = c.solve(&[]);
        assert!((s.across(2, 0) - 3.333).abs() < 0.01);
        let ma = s.amps(&c, d) * 1000.0;
        assert!((ma - 13.6).abs() < 0.2, "{ma} mA");
    }
    #[test]
    fn reversed_led_is_dark() {
        let mut c = Circuit::new(3);
        c.source(1, 0, 5.0, 0.01); c.resistor(1, 2, 220.0); let d = c.diode(0, 2, 1.9, 8.0);
        assert_eq!(c.solve(&[]).amps(&c, d), 0.0);
        assert_eq!(c.solve(&[1]).amps(&c, d), 0.0, "a wrong hint is corrected");
    }
    #[test]
    fn only_real_sources_anchor_a_node() {
        let mut c = Circuit::new(5); // 0 gnd, 1 rail, 2 through a resistor, 3 pulled, 4 behind a dark LED
        c.source(1, 0, 3.3, 0.1); c.resistor(1, 2, 10_000.0); c.pull(3, 0, 3.3, 45_000.0); c.diode(4, 0, 1.9, 8.0);
        let s = c.solve(&[]);
        assert_eq!(s.anchored, [true, true, true, false, false]);
        assert!((s.across(3, 0) - 3.3).abs() < 0.01);
    }
    #[test]
    fn transistor_switches_and_limits() {
        // 0 gnd, 1 supply, 2 collector, 3 base, 4 drive: a small NPN with a 100 ohm load on 5 V
        let npn = |base_ohms: f64| {
            let mut c = Circuit::new(5);
            c.source(1, 0, 5.0, 0.01); c.source(4, 0, 3.3, 30.0); c.resistor(4, 3, base_ohms); c.resistor(1, 2, 100.0);
            let b = c.diode(3, 0, 0.7, 10.0);
            let t = c.add(Transistor { g: 3, d: 2, s: 0, vth: 0.7, gain: 160.0 / 10.0, drop: 0.05, ohms: 0.5, both: false });
            let s = c.solve(&[]);
            (s.amps(&c, b), s.amps(&c, t), s.across(2, 0), s.watts(&c, t))
        };
        let (_, amps, volts, _) = npn(1000.0);
        assert!((amps - 0.0493).abs() < 0.001 && volts < 0.1, "saturated: {amps} A, {volts} V");
        let (base, amps, volts, watts) = npn(20_000.0);
        assert!((amps / base - 160.0).abs() < 0.5 && (volts - (5.0 - 100.0 * amps)).abs() < 0.01, "active: {amps} A from {base} A, {volts} V");
        assert!((watts - volts * amps).abs() < 1e-6);
    }
    #[test]
    fn half_bridges_turn_a_motor_both_ways() {
        // 0 gnd, 1 12 V, 2 and 3 inputs, 4 enable, 5 and 6 outputs with 12 ohms between them
        let run = |a: f64, b: f64, en: f64| {
            let mut c = Circuit::new(7);
            c.source(1, 0, 12.0, 0.05); c.source(2, 0, a, 30.0); c.source(3, 0, b, 30.0); c.source(4, 0, en, 30.0); c.resistor(5, 6, 12.0);
            for (inp, out) in [(2, 5), (3, 6)] { c.add(HalfBridge { inp, en: 4, vs: 1, gnd: 0, out, vth: 1.5, drop: 0.9, ohms: 0.3 }); }
            let s = c.solve(&[]);
            (s.across(5, 6), s.joined(5, 0))
        };
        assert!((run(3.3, 0.0, 3.3).0 - 9.65).abs() < 0.1); assert!((run(0.0, 3.3, 3.3).0 + 9.65).abs() < 0.1);
        assert_eq!(run(3.3, 3.3, 3.3).0.abs() < 1e-3, true);
        assert_eq!((run(3.3, 0.0, 0.0).0.abs() < 1e-3, run(3.3, 0.0, 0.0).1), (true, false), "disabled outputs float");
    }
}
