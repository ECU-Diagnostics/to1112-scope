//! Virtual probe: a battery ESP32 on Wi-Fi stamps pulses with its own timer and sends them over UDP, galvanically
//! apart from the car.  Two clocks are brought together here and the browser only ever sees sample indices:
//! ESP timer -> PC time from NTP-style pings, PC time -> stream sample from the arrival of the chunks.
//! Both keep the fastest exchange of each second (queues only add delay) and fit offset + drift through those.
//!
//! All packets start "TP" + type, little endian:
//!   1 hello  ESP->PC  u8 0, u32 uptime_s, u16 batt_mv, i16 rssi_dbm
//!   2 ping   PC->ESP  u8 0, u32 seq, f64 t1 (PC seconds)
//!   3 pong   ESP->PC  u8 0, u32 seq, f64 t1, u64 t2_us (received), u64 t3_us (sent)
//!   4 events ESP->PC  u8 n, u32 first event number, n * {u64 t_us, u8 ch, u8 0, u16 val}: the last few again, UDP may lose them
//!   5 track  ESP->PC  u8 ch, u16 n, u32 dt_us, u64 t0_us, n * u16 (slow signal: throttle, MAP, volts)
use std::collections::VecDeque;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};

use crate::hub::Shared;
use crate::stream::wall_time;

const SPAN: usize = 60;                  // buckets of 1 s in the fit
const SOLID: f64 = 15.0;                 // points that make a slope worth keeping: a crystal outlives a restart of the stream
const CLOCK_KEEP: f64 = 0.5;              // the seconds with the fastest round trips: in a slow one the two ways differ more
const NOMINAL: f64 = 3e-4;                // a stream this close to its nominal rate needs no slope of its own until SOLID
const STEP: f64 = 5e-3;                  // a whole second of chunks this late: the line moved, not the chunks
const STALE: f64 = 3.0;                  // s without a packet: the probe is gone
const MAX_RTT: f64 = 0.2;

fn u16_at(b: &[u8], p: usize) -> Option<u16> { Some(u16::from_le_bytes(b.get(p..p + 2)?.try_into().ok()?)) }
fn i16_at(b: &[u8], p: usize) -> Option<i16> { Some(i16::from_le_bytes(b.get(p..p + 2)?.try_into().ok()?)) }
fn u32_at(b: &[u8], p: usize) -> Option<u32> { Some(u32::from_le_bytes(b.get(p..p + 4)?.try_into().ok()?)) }
fn u64_at(b: &[u8], p: usize) -> Option<u64> { Some(u64::from_le_bytes(b.get(p..p + 8)?.try_into().ok()?)) }
fn f64_at(b: &[u8], p: usize) -> Option<f64> { Some(f64::from_le_bytes(b.get(p..p + 8)?.try_into().ok()?)) }

/// y = a + b*(x - x0) through the cheapest sample of each second of x
#[derive(Default)]
pub struct LineFit {
    pts: VecDeque<(i64, f64, f64, f64)>,      // bucket, x, y, cost
    keep: f64,                                // share of the cheapest points that count
    learn: bool,                              // x is in the units of a foreign clock: its slope is worth remembering
    x0: f64,
    a: f64,
    b: f64,
    rate: f64,                                // slope of the last solid fit, kept through clear()
    rms: f64,
}

impl LineFit {
    pub fn new(keep: f64, learn: bool) -> Self { LineFit { keep, learn, ..Default::default() } }
    pub fn clear(&mut self) { self.pts.clear(); self.a = 0.0; self.b = 0.0; self.rms = 0.0; }
    pub fn ready(&self) -> bool { !self.pts.is_empty() }
    pub fn at(&self, x: f64) -> f64 { self.a + self.b * (x - self.x0) }
    pub fn slope(&self) -> f64 { self.b }
    pub fn rms(&self) -> f64 { self.rms }
    /// x for which x + at(x) = t
    pub fn unshift(&self, t: f64) -> f64 { self.x0 + (t - self.x0 - self.a) / (1.0 + self.b) }
    pub fn add(&mut self, x: f64, y: f64, cost: f64) {
        let k = x.floor() as i64;
        match self.pts.back_mut() {
            Some(p) if p.0 == k => {
                if cost >= p.3 { return; }
                *p = (k, x, y, cost);
            }
            Some(p) if p.0 > k => return,
            _ => self.pts.push_back((k, x, y, cost)),
        }
        while self.pts.len() > SPAN { self.pts.pop_front(); }
        self.solve();
    }
    fn solve(&mut self) {
        let mut c: Vec<f64> = self.pts.iter().map(|p| p.3).collect();
        c.sort_by(f64::total_cmp);
        let top = c[((c.len() as f64 * self.keep).ceil() as usize).clamp(1, c.len()) - 1];
        let use_p = |p: &&(i64, f64, f64, f64)| p.3 <= top;
        let (mut n, mut sx, mut sy) = (0.0, 0.0, 0.0);
        for p in self.pts.iter().filter(use_p) { n += 1.0; sx += p.1; sy += p.2; }
        let (mx, my) = (sx / n, sy / n);
        let (mut xx, mut xy) = (0.0, 0.0);
        for p in self.pts.iter().filter(use_p) { xx += (p.1 - mx) * (p.1 - mx); xy += (p.1 - mx) * (p.2 - my); }
        let fit = if xx > 1.0 { xy / xx } else { 0.0 };
        if self.learn && n >= SOLID && xx > 1.0 { self.rate = fit; }
        let b = if n >= SOLID && xx > 1.0 { fit }
                else if self.learn && self.rate != 0.0 { self.rate }
                else if n >= 3.0 && (self.learn || fit.abs() > NOMINAL) { fit } else { 0.0 };
        let mut e = 0.0;
        for p in self.pts.iter().filter(use_p) { let r = p.2 - my - b * (p.1 - mx); e += r * r; }
        self.x0 = mx; self.a = my; self.b = b; self.rms = (e / n).sqrt();
    }
}

pub struct Probe {
    clock: LineFit,          // x = ESP s, y = PC - ESP
    samples: LineFit,        // x = stream s, y = PC - stream
    seg: u32,
    next: u64,
    sr: f64,                 // the nominal rate: only a scale for x, a fixed one or the slope would be the error of an estimate
    sec: i64,
    above: f64,              // how far the earliest chunk of this second is over the line
    peer: Option<SocketAddr>,
    seen: f64,
    esp_last: f64,
    rtt: f64,
    next_ev: Option<u32>,
    lost: u64,
    n_ev: u64,
    batt_mv: u16,
    rssi: i16,
    seq: u32,
}

impl Probe {
    pub fn new() -> Self {
        Probe { clock: LineFit::new(CLOCK_KEEP, true), samples: LineFit::new(1.0, false), seg: 0, next: 0, sr: 0.0, sec: 0, above: 0.0, peer: None, seen: 0.0,
            esp_last: 0.0, rtt: 0.0, next_ev: None, lost: 0, n_ev: 0, batt_mv: 0, rssi: 0, seq: 0 }
    }

    /// a chunk arrived: its last sample left the scope no later than t_end
    pub fn on_chunk(&mut self, seg: u32, index: u64, n: usize, sr: f64, t_end: f64, rearm: bool) {
        if !(sr > 0.0) { return; }
        if rearm || seg != self.seg || index != self.next || sr != self.sr {   // a pause or a new segment: the old line no longer holds
            self.samples.clear();
            self.seg = seg;
            self.sr = sr;
        }
        let end = index + n as u64;
        self.next = end;
        let x = end as f64 / self.sr;
        let y = t_end - x;
        let k = x.floor() as i64;
        if k != self.sec {
            if self.above > STEP { self.samples.clear(); }   // samples went by uncounted and nobody said so
            self.sec = k;
            self.above = f64::INFINITY;
        }
        if self.samples.ready() {
            let d = y - self.samples.at(x);
            if d < -0.02 { self.samples.clear(); }           // the wall clock was stepped
            self.above = self.above.min(d);
        }
        self.samples.add(x, y, y);
    }

    /// sample index of ESP time t_us, if both clocks are known
    fn index_of(&self, t_us: u64) -> Option<f64> {
        if !self.clock.ready() || !self.samples.ready() { return None; }
        let esp = t_us as f64 * 1e-6;
        let pc = esp + self.clock.at(esp);
        Some((self.samples.unshift(pc) * self.sr * 10.0).round() / 10.0)
    }

    fn forget_esp(&mut self) {
        self.clock.clear();
        self.esp_last = 0.0;
        self.next_ev = None;
    }

    /// one datagram -> a message for the browsers, if it carried any
    pub fn on_packet(&mut self, b: &[u8], from: SocketAddr, now: f64) -> Option<String> {
        if b.len() < 4 || b[0] != b'T' || b[1] != b'P' { return None; }
        let m = match b[2] {
            1 => {
                if (u32_at(b, 4)? as f64) + 2.0 < self.esp_last { self.forget_esp(); }
                self.batt_mv = u16_at(b, 8)?;
                self.rssi = i16_at(b, 10)?;
                None
            }
            3 => { self.on_pong(b, now)?; None }
            4 => self.on_events(b),
            5 => self.on_track(b),
            _ => return None,
        };
        if self.peer != Some(from) {
            crate::info!("probe at {}", from);
            self.peer = Some(from);
        }
        self.seen = now;
        m
    }

    fn on_pong(&mut self, b: &[u8], t4: f64) -> Option<()> {
        let (t1, t2, t3) = (f64_at(b, 8)?, u64_at(b, 16)?, u64_at(b, 24)?);
        if !(t1 <= t4 && t4 - t1 < MAX_RTT && t3 >= t2) { return None; }
        let (e2, e3) = (t2 as f64 * 1e-6, t3 as f64 * 1e-6);
        if e3 < self.esp_last - 1.0 { self.forget_esp(); }   // the ESP rebooted; a little back is only a pong that overtook another
        self.esp_last = self.esp_last.max(e3);
        let rtt = (t4 - t1) - (e3 - e2);
        self.rtt = rtt;
        self.clock.add((e2 + e3) / 2.0, (t1 + t4) / 2.0 - (e2 + e3) / 2.0, rtt);
        Some(())
    }

    fn on_events(&mut self, b: &[u8]) -> Option<String> {
        let (n, first) = (b[3] as usize, u32_at(b, 4)?);
        if b.len() < 8 + 12 * n || n == 0 { return None; }
        let end = first.checked_add(n as u32)?;
        let next = match self.next_ev {
            Some(v) if v > end && v - end <= 4096 => return None,       // an old datagram
            Some(v) if v > end => first,                                // numbering restarted
            Some(v) => v.max(first),
            None => first,
        };
        if let Some(v) = self.next_ev { self.lost += next.saturating_sub(v) as u64; }
        let (mut ev, skip) = (vec![], (next - first) as usize);
        for i in skip..n {
            let p = 8 + 12 * i;
            if let Some(idx) = self.index_of(u64_at(b, p)?) { ev.push(json!([idx, b[p + 8], u16_at(b, p + 10)?])); }
            self.n_ev += 1;
        }
        self.next_ev = Some(end);
        if ev.is_empty() { return None; }
        Some(json!({"type": "probe", "seg": self.seg, "ev": ev}).to_string())
    }

    fn on_track(&mut self, b: &[u8]) -> Option<String> {
        let (n, dt, t0) = (u16_at(b, 4)? as usize, u32_at(b, 6)?, u64_at(b, 10)?);
        if n == 0 || b.len() < 18 + 2 * n { return None; }
        let i0 = self.index_of(t0)?;
        let di = dt as f64 * 1e-6 * self.sr;
        let v: Vec<u16> = (0..n).map(|i| u16_at(b, 18 + 2 * i).unwrap_or(0)).collect();
        Some(json!({"type": "probe", "seg": self.seg, "tr": [b[3], i0, di, v]}).to_string())
    }

    pub fn ping(&mut self, now: f64) -> Option<(Vec<u8>, SocketAddr)> {
        let to = self.peer?;
        if now - self.seen > STALE { return None; }
        self.seq = self.seq.wrapping_add(1);
        let mut v = vec![b'T', b'P', 2, 0];
        v.extend_from_slice(&self.seq.to_le_bytes());
        v.extend_from_slice(&now.to_le_bytes());
        Some((v, to))
    }

    pub fn info(&self, now: f64) -> Value {
        let on = self.peer.is_some() && now - self.seen <= STALE;
        json!({"type": "probe", "info": {"on": on, "synced": on && self.clock.ready() && self.samples.ready(),
            "ip": self.peer.map(|p| p.ip().to_string()), "age": now - self.seen, "rtt_ms": self.rtt * 1e3,
            "err_ms": (self.clock.rms() + self.samples.rms()) * 1e3, "ppm": self.clock.slope() * 1e6, "scale_ppm": self.samples.slope() * 1e6,
            "batt_mv": self.batt_mv, "rssi": self.rssi, "lost": self.lost, "n_ev": self.n_ev}})
    }
}

/// receives on port, pings the probe ten times a second, tells the browsers how it is doing once a second
pub async fn serve(sh: Arc<Shared>, port: u16) {
    let sock = match tokio::net::UdpSocket::bind((sh.args.host.as_str(), port)).await {
        Ok(s) => s,
        Err(e) => { crate::warn_!("probe: udp {}: {}", port, e); return; }
    };
    let mut buf = [0u8; 1500];
    let mut tick = tokio::time::interval(Duration::from_millis(40));
    let mut k = 0u32;
    loop {
        tokio::select! {
            r = sock.recv_from(&mut buf) => {
                let now = wall_time();
                if let Ok((n, from)) = r {
                    let mut h = sh.hub();
                    if let Some(m) = h.probe.on_packet(&buf[..n], from, now) { h.broadcast(m.into()); }
                }
            }
            _ = tick.tick() => {
                let now = wall_time();
                let p = sh.hub().probe.ping(now);
                if let Some((v, to)) = p { let _ = sock.send_to(&v, to).await; }
                k += 1;
                if k % 25 == 0 {
                    let mut h = sh.hub();
                    let s = h.probe.info(now).to_string();
                    h.broadcast(s.into());
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pkt_pong(seq: u32, t1: f64, t2: u64, t3: u64) -> Vec<u8> {
        let mut v = vec![b'T', b'P', 3, 0];
        v.extend_from_slice(&seq.to_le_bytes());
        v.extend_from_slice(&t1.to_le_bytes());
        v.extend_from_slice(&t2.to_le_bytes());
        v.extend_from_slice(&t3.to_le_bytes());
        v
    }
    fn pkt_ev(first: u32, ev: &[(u64, u8, u16)]) -> Vec<u8> {
        let mut v = vec![b'T', b'P', 4, ev.len() as u8];
        v.extend_from_slice(&first.to_le_bytes());
        for e in ev {
            v.extend_from_slice(&e.0.to_le_bytes());
            v.push(e.1);
            v.push(0);
            v.extend_from_slice(&e.2.to_le_bytes());
        }
        v
    }
    fn addr() -> SocketAddr { "10.0.0.2:5000".parse().unwrap() }
    /// deterministic 0..1
    fn rnd(s: &mut u64) -> f64 {
        *s = s.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (*s >> 33) as f64 / (1u64 << 31) as f64
    }
    fn esp_us(t: f64) -> u64 { ((t - 1.8e9 + 77.0) * (1.0 + 30e-6) * 1e6) as u64 }

    /// a scope whose quartz runs 7 ppm off and a Wi-Fi whose delay is 2 ms + up to 8 ms in each direction
    fn run_scene(p: &mut Probe, secs: f64) -> f64 {
        let (mut s, sr, start) = (5u64, 1.25e6, 1.8e9);
        let (mut t, mut idx) = (start, 0u64);
        let mut ping = 0.0;
        while t - start < secs {
            let n = 12500u64;
            idx += n;
            t = start + idx as f64 / sr * (1.0 + 7e-6);
            p.on_chunk(1, idx - n, n as usize, sr, t + 3e-3 + 2e-3 * rnd(&mut s) * rnd(&mut s), false);
            ping += 0.01;
            if ping >= 0.1 {
                ping = 0.0;
                let (up, down) = (2e-3 + 8e-3 * rnd(&mut s) * rnd(&mut s), 2e-3 + 8e-3 * rnd(&mut s) * rnd(&mut s));
                let (t2, t3) = (esp_us(t + up), esp_us(t + up + 3e-4));
                p.on_packet(&pkt_pong(1, t, t2, t3), addr(), t + up + 3e-4 + down);
            }
        }
        t
    }

    #[test]
    fn line_fit_takes_the_fastest_of_each_second() {
        let (mut f, mut s) = (LineFit::new(1.0, true), 1u64);
        for i in 0..4000 {
            let x = i as f64 * 0.005;
            let d = 5e-3 * rnd(&mut s);          // the delay shows in both the value and its cost
            f.add(x, 3.0 + 20e-6 * x + d, d);
        }
        assert!((f.slope() - 20e-6).abs() < 3e-6, "{}", f.slope());
    }

    #[test]
    fn event_lands_on_its_sample_through_both_clocks() {
        let mut p = Probe::new();
        let t = run_scene(&mut p, 30.0);
        // the event happened 50 ms before t; sample numbers in the scene have 3 ms of floor delay on top of the true time
        let want = (t - 1.8e9 - 0.05) / (1.0 + 7e-6) * 1.25e6 - 3e-3 * 1.25e6;
        let m = p.on_packet(&pkt_ev(0, &[(esp_us(t - 0.05), 0, 1500)]), addr(), t).unwrap();
        let j: Value = serde_json::from_str(&m).unwrap();
        let got = j["ev"][0][0].as_f64().unwrap();
        assert_eq!(j["ev"][0][2], 1500);
        assert!((got - want).abs() / 1.25e3 < 0.8, "off by {} ms", (got - want) / 1.25e3);
        assert!(p.info(t)["info"]["err_ms"].as_f64().unwrap() < 1.0);
        assert!((p.info(t)["info"]["ppm"].as_f64().unwrap() - 7.0 + 30.0).abs() < 8.0);
    }

    #[test]
    fn a_poor_wifi_does_not_saw_the_clock() {
        let (mut p, mut s, sr, start) = (Probe::new(), 9u64, 1.25e6, 1.8e9);
        let mut worst = 0f64;
        for k in 0..12_000u64 {
            let t = start + k as f64 * 0.01;
            p.on_chunk(1, k * 12_500, 12_500, sr, t + 0.01 + 3e-3, false);      // no delay on top, the stream is not on trial here
            if k % 4 == 0 && rnd(&mut s) > 0.2 {
                let mut way = || -5e-3 * (1.0 - rnd(&mut s)).ln();       // mean 5 ms each way, the shape of a busy channel
                let (up, down) = (way(), way());
                p.on_packet(&pkt_pong(1, t, esp_us(t + up), esp_us(t + up + 1e-4)), addr(), t + up + 1e-4 + down);
            }
            if k >= 3000 && k % 100 == 0 {
                let got = p.index_of(esp_us(t)).unwrap() / sr;
                worst = worst.max((got - (k as f64 * 0.01 - 3e-3)).abs());
            }
        }
        assert!(worst < 1e-3, "off by {} ms", worst * 1e3);
    }

    #[test]
    fn a_pong_that_overtook_another_is_no_reboot() {
        let mut p = Probe::new();
        let t = run_scene(&mut p, 30.0);
        let want = p.clock.at(esp_us(t) as f64 * 1e-6);
        let (a, b) = (esp_us(t + 0.001), esp_us(t - 0.03));
        p.on_packet(&pkt_pong(1, t, a, a + 100), addr(), t + 0.002);
        p.on_packet(&pkt_pong(2, t - 0.031, b, b + 100), addr(), t + 0.0025);
        assert!((p.clock.at(esp_us(t) as f64 * 1e-6) - want).abs() < 1e-3);
        assert!(p.clock.pts.len() > 20);
    }

    #[test]
    fn a_crystal_outlives_a_reboot_and_the_stream_needs_no_memory() {
        let mut p = Probe::new();
        let t = run_scene(&mut p, 45.0);
        let ppm = p.clock.slope();
        p.on_packet(&pkt_pong(9, t, 5_000, 5_100), addr(), t + 2e-3);
        assert_eq!(p.clock.pts.len(), 1);
        assert!((p.clock.slope() - ppm).abs() < 1e-9);
        p.on_chunk(2, 0, 12_500, 1.25e6, t, false);
        assert_eq!(p.samples.slope(), 0.0);
    }

    /// (index, t_end) of a stream from t0: rate as given, 3 ms of floor delay
    fn feed(p: &mut Probe, seg: u32, from: u64, chunks: u64, nominal: f64, real: f64, t0: f64) {
        for i in 0..chunks {
            let idx = from + i * 12_500;
            p.on_chunk(seg, idx, 12_500, nominal, t0 + 3e-3 + (i + 1) as f64 * 12_500.0 / real, false);
        }
    }
    fn off_ms(p: &Probe, idx: f64, t: f64) -> f64 { (p.samples.unshift(t) * p.sr - idx) / 1.25e3 }

    #[test]
    fn a_wrong_nominal_cannot_trap_the_line() {
        let (mut p, real) = (Probe::new(), 1.25e6 * (1.0 - 2000e-6));
        feed(&mut p, 1, 0, 800, 1.25e6, real, 1.8e9);    // 8 s
        let t = 1.8e9 + 800.0 * 12_500.0 / real;
        assert!(off_ms(&p, 800.0 * 12_500.0, t + 3e-3).abs() < 1.0, "{}", off_ms(&p, 800.0 * 12_500.0, t + 3e-3));
        assert!((p.samples.slope() - 2000e-6).abs() < 50e-6, "{}", p.samples.slope());
    }

    #[test]
    fn samples_lost_without_a_jump_of_the_index_move_the_line() {
        let mut p = Probe::new();
        feed(&mut p, 1, 0, 2000, 1.25e6, 1.25e6, 1.8e9);
        let t = 1.8e9 + 20.0 + 0.03;                     // a re-arm: 30 ms gone, the index goes on
        feed(&mut p, 1, 2000 * 12_500, 400, 1.25e6, 1.25e6, t);
        let idx = 2400.0 * 12_500.0;
        let e = off_ms(&p, idx, t + 4.0 + 3e-3);
        assert!(e.abs() < 0.5, "{}", e);
    }

    #[test]
    fn a_rearm_says_so_at_once() {
        let mut p = Probe::new();
        feed(&mut p, 1, 0, 2000, 1.25e6, 1.25e6, 1.8e9);
        let t = 1.8e9 + 20.0 + 0.08;
        p.on_chunk(1, 2000 * 12_500, 12_500, 1.25e6, t + 3e-3 + 0.01, true);     // the index goes on, the time does not
        assert_eq!(p.samples.pts.len(), 1);
        assert!(off_ms(&p, 2001.0 * 12_500.0, t + 3e-3 + 0.01).abs() < 0.1);
    }

    #[test]
    fn a_late_second_or_two_is_no_step() {
        let mut p = Probe::new();
        feed(&mut p, 1, 0, 2000, 1.25e6, 1.25e6, 1.8e9);
        let n = p.samples.pts.len();
        for i in 2000..2030u64 {                         // USB busy: a third of a second, every chunk 4 ms later
            p.on_chunk(1, i * 12_500, 12_500, 1.25e6, 1.8e9 + 3e-3 + (i + 1) as f64 * 0.01 + 4e-3, false);
        }
        feed(&mut p, 1, 2030 * 12_500, 300, 1.25e6, 1.25e6, 1.8e9 + 20.3);
        assert!(p.samples.pts.len() >= n + 2);
    }

    #[test]
    fn repeated_events_count_once_and_gaps_are_lost() {
        let mut p = Probe::new();
        let t = run_scene(&mut p, 3.0);
        let e = |k: u64| (esp_us(t - 0.5 + k as f64 * 0.01), 0u8, k as u16);
        let n = |m: Option<String>| m.map_or(0, |s| serde_json::from_str::<Value>(&s).unwrap()["ev"].as_array().unwrap().len());
        assert_eq!(n(p.on_packet(&pkt_ev(0, &[e(0), e(1)]), addr(), t)), 2);
        assert_eq!(n(p.on_packet(&pkt_ev(0, &[e(0), e(1), e(2)]), addr(), t)), 1);
        assert_eq!(n(p.on_packet(&pkt_ev(1, &[e(1), e(2)]), addr(), t)), 0);
        assert_eq!(n(p.on_packet(&pkt_ev(5, &[e(5)]), addr(), t)), 1);
        assert_eq!(p.lost, 2);
    }

    #[test]
    fn a_rebooted_esp_starts_over() {
        let mut p = Probe::new();
        let t = run_scene(&mut p, 3.0);
        p.on_packet(&pkt_ev(100, &[(esp_us(t), 0, 1)]), addr(), t);
        p.on_packet(&pkt_pong(9, t, 5_000, 5_100), addr(), t + 2e-3);
        assert!(p.next_ev.is_none());
        assert_eq!(p.clock.pts.len(), 1);
        p.on_packet(&pkt_pong(10, t + 1.0, 1_005_000, 1_005_100), addr(), t + 1.0 + 2e-3);
        assert_eq!(p.clock.pts.len(), 2);                // and the new run is not taken for one more reboot
    }

    #[test]
    fn a_hello_tells_of_a_reboot_before_any_pong() {
        let mut p = Probe::new();
        let t = run_scene(&mut p, 5.0);
        let mut v = vec![b'T', b'P', 1, 0];
        v.extend_from_slice(&((esp_us(t) / 1_000_000) as u32).to_le_bytes());
        v.extend_from_slice(&[0; 4]);
        p.on_packet(&v, addr(), t);
        assert!(p.clock.ready());
        v[4..8].copy_from_slice(&1u32.to_le_bytes());
        p.on_packet(&v, addr(), t);
        assert!(!p.clock.ready());
        assert!(p.on_packet(&pkt_ev(0, &[(1_000_000, 0, 1)]), addr(), t).is_none());
    }

    #[test]
    fn no_chunks_no_events_a_new_segment_restarts_the_line() {
        let mut p = Probe::new();
        p.on_packet(&pkt_pong(1, 100.0, 1_000_000, 1_000_100), addr(), 100.002);
        assert!(p.on_packet(&pkt_ev(0, &[(1_000_000, 0, 1)]), addr(), 100.0).is_none());
        p.on_chunk(1, 0, 1000, 1e6, 100.0, false);
        p.on_chunk(1, 1000, 1000, 1e6, 100.001, false);
        assert_eq!(p.samples.pts.len(), 1);
        p.on_chunk(1, 5000, 1000, 1e6, 200.0, false);
        assert_eq!(p.samples.pts.len(), 1);
        assert!((p.samples.at(0.006) - 199.994).abs() < 1e-9);
    }

    #[test]
    fn rubbish_never_panics_or_counts() {
        let (mut p, mut s) = (Probe::new(), 9u64);
        for len in 0..200usize {
            for _ in 0..200 {
                let mut b: Vec<u8> = (0..len).map(|_| (rnd(&mut s) * 256.0) as u8).collect();
                if len > 3 { b[0] = b'T'; b[1] = b'P'; b[2] = 1 + (rnd(&mut s) * 5.0) as u8; }
                p.on_packet(&b, addr(), 1.0);
                p.on_chunk(1, rnd(&mut s) as u64, 1, 1e6, rnd(&mut s), false);
            }
        }
        assert!(p.on_packet(b"XX\x03\x00", addr(), 1.0).is_none());
    }
}
