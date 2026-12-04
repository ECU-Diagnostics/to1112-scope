//! Device side: USB-TMC transport (rusb, port of server/tmc.py), a built-in fake TMC for the
//! unplug/replug test, the USB reader loop and the mock generator loop.

use crate::frame::{parse_frame, Frame, FLAG_AUTO, FLAG_TRIG};
use crate::hub::Shared;
use crate::hwmap;
use crate::mock::{self, MockRing, Rng};
use crate::state::{groups_eq, Cfg, NCH};
use crate::stream::{mono_clock, Clock, StreamErr, StreamSession, READ_ONLY};
use serde_json::json;
use std::sync::Arc;
use std::time::{Duration, Instant};

pub trait Tmc: Send {
    fn write(&mut self, cmd: &str) -> Result<(), String>;
    fn read(&mut self, maxlen: usize, timeout_ms: u64) -> Result<Vec<u8>, String>;
}

fn ask(t: &mut dyn Tmc, cmd: &str, maxlen: usize, timeout_ms: u64) -> Result<Vec<u8>, String> {
    t.write(cmd)?;
    t.read(maxlen, timeout_ms)
}

/// `ask` for the stream session: READ_ONLY reads the next pushed reply (GS) without writing a command.
fn stream_ask(t: &mut dyn Tmc, cmd: &str) -> Result<Vec<u8>, String> {
    let t0 = std::time::Instant::now();
    let r = stream_ask_inner(t, cmd);
    let ms = t0.elapsed().as_millis();
    if ms >= 300 {
        crate::warn_!("slow stream reply: {:?} took {} ms ({})", cmd, ms,
            match &r { Ok(v) => format!("{} bytes", v.len()), Err(e) => e.clone() });
    }
    r
}

fn stream_ask_inner(t: &mut dyn Tmc, cmd: &str) -> Result<Vec<u8>, String> {
    let mut r = if cmd == READ_ONLY {
        t.read(crate::stream::G_READ_MAX, 1000)?
    } else {
        ask(t, cmd, crate::stream::G_READ_MAX, 5000)?
    };
    // a GB Z reply (up to 32016 bytes) arrives as several 10240-byte TMC messages: read the rest of it, or the
    // tail would be taken as the answer to the next command (every reply one behind -> "no GB", "no working G")
    if let Some(want) = crate::stream::g_total_len(&r) {
        while r.len() < want.min(crate::stream::G_READ_MAX) {
            let more = t.read(crate::stream::G_READ_MAX - r.len(), 1000)?;
            if more.is_empty() {
                break;
            }
            r.extend_from_slice(&more);
        }
    }
    Ok(r)
}

/// Trigger-path delay of the FPGA (measured 28.10 on a 1 kHz square wave), compensated with the daemon's O shift.
const TRIG_LAG_S: f64 = 170e-9;
/// most values per channel of one mirror_view picture: "MV chm k <hex>" must stay under the daemon's 4096-byte request
pub const MV_MAX: usize = 2000;

// ---------------------------------------------------------------- real USB (rusb)
pub struct UsbTmc {
    h: rusb::DeviceHandle<rusb::Context>,
    ifnum: u8,
    ep_out: u8,
    ep_in: u8,
    tag: u8,
}

impl UsbTmc {
    pub fn open() -> Result<UsbTmc, String> {
        use rusb::UsbContext;
        let ctx = rusb::Context::new().map_err(|e| e.to_string())?;
        let mut hh = None;
        for d in ctx.devices().map_err(|e| e.to_string())?.iter() {
            if let Ok(dd) = d.device_descriptor() {
                if dd.vendor_id() == 0x101f && dd.product_id() == 0x101e {
                    hh = Some(d.open().map_err(|e| e.to_string())?);
                    break;
                }
            }
        }
        let h = hh.ok_or_else(|| "device 101f:101e not found".to_string())?;
        let dev = h.device();
        let cfg = dev.active_config_descriptor().map_err(|e| e.to_string())?;
        let mut found = None;
        'o: for i in cfg.interfaces() {
            for d in i.descriptors() {
                if d.class_code() == 0xFE && d.sub_class_code() == 0x03 {
                    let mut o = None;
                    let mut inn = None;
                    for e in d.endpoint_descriptors() {
                        if e.transfer_type() == rusb::TransferType::Bulk {
                            match e.direction() {
                                rusb::Direction::Out if o.is_none() => o = Some(e.address()),
                                rusb::Direction::In if inn.is_none() => inn = Some(e.address()),
                                _ => {}
                            }
                        }
                    }
                    found = Some((d.interface_number(), o, inn));
                    break 'o;
                }
            }
        }
        let (ifnum, o, i) = found.ok_or_else(|| "TMC-интерфейс (0xFE/0x03) не найден".to_string())?;
        let (ep_out, ep_in) = match (o, i) {
            (Some(o), Some(i)) => (o, i),
            _ => return Err("TMC bulk endpoints not found".into()),
        };
        let mut h = h;
        if h.kernel_driver_active(ifnum).unwrap_or(false) {
            if let Err(e) = h.detach_kernel_driver(ifnum) {
                crate::warn_!("detach: {}", e);
            }
        }
        h.claim_interface(ifnum).map_err(|e| e.to_string())?;
        std::thread::sleep(Duration::from_millis(100));
        Ok(UsbTmc { h, ifnum, ep_out, ep_in, tag: 1 })
    }

    fn nt(&mut self) -> u8 {
        let t = self.tag;
        self.tag = (self.tag % 254) + 1;
        t
    }

    fn clear(&mut self) {
        let _ = self.h.clear_halt(self.ep_out);
        let _ = self.h.clear_halt(self.ep_in);
    }

    fn out(&mut self, msg: &[u8]) -> Result<(), String> {
        let to = Duration::from_millis(2000);
        for _ in 0..2 {
            if self.h.write_bulk(self.ep_out, msg, to).is_ok() {
                return Ok(());
            }
            self.clear();
            std::thread::sleep(Duration::from_millis(50));
        }
        self.h.write_bulk(self.ep_out, msg, to).map(|_| ()).map_err(|e| e.to_string())
    }
}

impl Drop for UsbTmc {
    fn drop(&mut self) {
        let _ = self.h.release_interface(self.ifnum);
    }
}

impl Tmc for UsbTmc {
    fn write(&mut self, cmd: &str) -> Result<(), String> {
        let data = format!("{}\n", cmd).into_bytes();
        let t = self.nt();
        let mut msg = vec![1, t, 0xFF ^ t, 0];
        msg.extend_from_slice(&(data.len() as u32).to_le_bytes());
        msg.extend_from_slice(&[1, 0, 0, 0]);
        msg.extend_from_slice(&data);
        while msg.len() % 4 != 0 {
            msg.push(0);
        }
        self.out(&msg)
    }

    fn read(&mut self, maxlen: usize, timeout_ms: u64) -> Result<Vec<u8>, String> {
        let mut out = Vec::new();
        loop {
            let t = self.nt();
            let mut req = vec![2, t, 0xFF ^ t, 0];
            req.extend_from_slice(&(maxlen as u32).to_le_bytes());
            req.extend_from_slice(&[0, 0, 0, 0]);
            self.out(&req)?;
            // The gadget pads a message to 4 bytes and sends no zero-length packet, so a message whose padded
            // length is a multiple of 512 never ends with a short packet: a larger host buffer then waits for the
            // timeout ("G took 5000 ms", 1522/4594-byte replies). Read one packet, then exactly the rest.
            let mut buf = vec![0u8; (maxlen + 12 + 3) & !3];
            let to = Duration::from_millis(timeout_ms);
            let first = buf.len().min(512);
            let mut n = self.h.read_bulk(self.ep_in, &mut buf[..first], to).map_err(|e| e.to_string())?;
            if n == 0 {
                // a stray zero-length packet left from an earlier message
                n = self.h.read_bulk(self.ep_in, &mut buf[..first], to).map_err(|e| e.to_string())?;
            }
            if n < 12 {
                return Err("short TMC reply".into());
            }
            let size = u32::from_le_bytes([buf[4], buf[5], buf[6], buf[7]]) as usize;
            let attrs = buf[8];
            let full = ((12 + size + 3) & !3).min(buf.len());
            while n < (12 + size).min(full) && n % 512 == 0 {
                let k = self.h.read_bulk(self.ep_in, &mut buf[n..full], to).map_err(|e| e.to_string())?;
                if k == 0 {
                    break;
                }
                n += k;
            }
            let end = (12 + size).min(n);
            out.extend_from_slice(&buf[12..end]);
            if attrs & 1 != 0 || size < maxlen {
                break;
            }
        }
        Ok(out)
    }
}

// ---------------------------------------------------------------- fake TMC (tests: --tmc-module != tmc + FAKE_TMC_CTL)
pub struct FakeTmc {
    ctl: String,
    seq: u32,
    rep: Vec<u8>,
}

impl FakeTmc {
    fn mode(ctl: &str) -> String {
        std::fs::read_to_string(ctl).map(|s| s.trim().to_string()).unwrap_or_else(|_| "up".into())
    }
    pub fn open(ctl: &str) -> Result<FakeTmc, String> {
        if Self::mode(ctl) == "gone" {
            return Err("device 101f:101e not found".into());
        }
        Ok(FakeTmc { ctl: ctl.to_string(), seq: 0, rep: Vec::new() })
    }
}

impl Tmc for FakeTmc {
    fn write(&mut self, cmd: &str) -> Result<(), String> {
        if Self::mode(&self.ctl) != "up" {
            return Err("unplugged".into());
        }
        {
            use std::io::Write;
            if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(format!("{}.log", self.ctl)) {
                let _ = writeln!(f, "{}", cmd);
            }
        }
        if cmd == "F?" {
            self.seq += 1;
            let d: Vec<u8> = (0..4000usize).map(|i| ((i * 7) & 255) as u8).collect();
            let mut r = b"TO12".to_vec();
            r.extend_from_slice(&self.seq.to_le_bytes());
            r.extend_from_slice(&4000u16.to_le_bytes());
            r.extend_from_slice(&[1, 2, 0, 0, 0, 0]);
            r.extend_from_slice(&d);
            r.extend_from_slice(&d);
            self.rep = r;
        } else if cmd == "I" {
            self.rep = b"TMCD3 fake".to_vec();
        } else if cmd.starts_with("R ") {
            self.rep = b"0003".to_vec();
        } else {
            self.rep = b"OK".to_vec();
        }
        Ok(())
    }
    fn read(&mut self, _maxlen: usize, _timeout_ms: u64) -> Result<Vec<u8>, String> {
        if Self::mode(&self.ctl) != "up" {
            return Err("unplugged".into());
        }
        if self.rep.starts_with(b"TO12") {
            std::thread::sleep(Duration::from_millis(10));
        }
        Ok(self.rep.clone())
    }
}

fn is_timeout(e: &str) -> bool {
    let e = e.to_lowercase();
    e.contains("timed out") || e.contains("timeout")
}

fn load_tmc(module: &str) -> Result<Box<dyn Tmc>, String> {
    if module != "tmc" {
        if let Ok(ctl) = std::env::var("FAKE_TMC_CTL") {
            return Ok(Box::new(FakeTmc::open(&ctl)?));
        }
    }
    Ok(Box::new(UsbTmc::open()?))
}

// ---------------------------------------------------------------- helpers
fn b64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut s = String::with_capacity((data.len() + 2) / 3 * 4);
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        s.push(T[(n >> 18) as usize & 63] as char);
        s.push(T[(n >> 12) as usize & 63] as char);
        s.push(if c.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        s.push(if c.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    s
}

/// Picture for the scope's own screen, built by tools/gen_label.py.
const LABEL: &[u8] = include_bytes!("label.fb.gz");
const LABEL_LINE: usize = 76;
const LABEL_LINES: usize = 38; // 38*79 + shell < the 3500 bytes of a daemon command

/// X commands that put `gz` on /dev/fb0. The first one answers DRAW only when the daemon runs without its
/// own UI and this picture is not up yet: the marker in the scope's /tmp lives as long as the screen contents.
fn label_cmds(gz: &[u8]) -> Vec<String> {
    let mark = format!("/tmp/label.{}", gz.len());
    let b = b64(gz);
    let lines: Vec<&str> = b.as_bytes().chunks(LABEL_LINE).map(|l| std::str::from_utf8(l).unwrap()).collect();
    let mut v = vec![
        format!("X [ -e /tmp/tmcd3_noui ] && [ ! -e {} ] && echo DRAW", mark),
        "X printf 'begin-base64 644 label.gz\\n' > /tmp/label.b64".to_string(),
    ];
    for c in lines.chunks(LABEL_LINES) {
        v.push(format!("X printf '%s\\n' '{}' >> /tmp/label.b64", c.join("' '")));
    }
    v.push("X printf '====\\n' >> /tmp/label.b64".to_string());
    v.push(format!("X cd /tmp && uudecode -o label.gz label.b64 && gunzip -c label.gz > /dev/fb0 && : > {}; rm -f label.b64 label.gz", mark));
    v
}

fn hex16(r: &[u8]) -> String {
    r.iter().take(16).map(|b| format!("{:02x}", b)).collect()
}

fn decode_raw(r: &[u8]) -> String {
    let printable = !r.is_empty() && r.iter().take(256).all(|&x| (32..127).contains(&x) || x == 9 || x == 10 || x == 13);
    if printable && r.len() < 8192 {
        String::from_utf8_lossy(r).trim().to_string()
    } else if matches!(r.first(), Some(b'D') | Some(b'X')) || r.starts_with(b"TO1G") {
        format!("B64 {}", b64(r))
    } else {
        format!("<{} bytes binary: {}...>", r.len(), hex16(r))
    }
}

// ---------------------------------------------------------------- USB reader
pub struct UsbReader {
    sh: Arc<Shared>,
    tmc: Option<Box<dyn Tmc>>,
    applied: Vec<(&'static str, Vec<String>)>,
    batch_ok: bool,
    legacy: Option<bool>,
    legacy_seq: u32,
    sess: StreamSession,
    /// channel mask last sent with `C` (0 = unknown) and whether the daemon knows `C` (older daemon builds do not)
    chm: u8,
    chm_ok: bool,
    /// frame window shift last sent with `O` (ring units; None = unknown, resent after a reconnect)
    toff: Option<i32>,
    /// ring units per lane sample last sent with `U` (None = unknown; Some(0) = the daemon has no U)
    fstep: Option<u32>,
    /// last `HV` line (the host's scale for the scope's own screen; None = unknown, Some("") = the daemon has no HV)
    hv: Option<String>,
    /// the daemon answers `UR` (T-/T+ pressed on its screen); last poll
    ur_ok: bool,
    ur_t: Instant,
    mv_ok: bool,
    /// the last G R got no G reply
    g_bad: bool,
    /// stream transport last reported in /status.json: "G" or "GS"
    mode: &'static str,
    /// the ADC may be in the 1ch 250 MS/s mode (set before the enter ops go out, cleared after the revert
    /// went through); survives reconnects so the next apply reverts it
    adc1ch: bool,
}

impl UsbReader {
    pub fn new(sh: Arc<Shared>) -> UsbReader {
        UsbReader { sh, tmc: None, applied: vec![], batch_ok: true, legacy: None, legacy_seq: 0,
            sess: StreamSession::new(mono_clock()), chm: 0, chm_ok: true, toff: None, fstep: None, hv: None, ur_ok: true, ur_t: Instant::now(), mv_ok: true, g_bad: false, mode: "", adc1ch: false }
    }

    /// Leave GS push (GX + drain) before anything else talks to the daemon; drained chunks are
    /// posted as stream data while the stream is live.
    fn quiesce(&mut self) -> Result<(), String> {
        if !self.sess.pushing() {
            return Ok(());
        }
        let post = self.sess.active && self.sess.paused_at.is_none();
        let sh = self.sh.clone();
        let tmc = self.tmc.as_mut().ok_or("usb disconnected")?;
        let mut askf = |c: &str| stream_ask(tmc.as_mut(), c);
        let mut sink = sh.sink();
        self.sess.stop_push(&mut askf, &mut sink, post).map_err(|e| e.to_string())
    }

    fn ask(&mut self, cmd: &str, maxlen: usize, timeout: u64) -> Result<Vec<u8>, String> {
        self.quiesce()?;
        match self.tmc.as_mut() {
            Some(t) => ask(t.as_mut(), cmd, maxlen, timeout),
            None => Err("usb disconnected".into()),
        }
    }

    fn apply(&mut self, cfg: &Cfg) -> Result<(), String> {
        let want1 = cfg.groups.iter().any(|(n, _)| *n == "ch1x2");
        let mut ops: Vec<String> = vec![];
        if self.adc1ch && !want1 {
            ops.extend(hwmap::ch1x2_revert());
        }
        for (name, g) in &cfg.groups {
            let same = self.applied.iter().any(|(n, g2)| n == name && g2 == g);
            if !same {
                ops.extend(g.iter().cloned());
            }
        }
        if !ops.is_empty() {
            if want1 {
                self.adc1ch = true;
            }
            // W 2c is the acq-mode bit alone (phoenix writes only 0000/0001). No read-merge: R 2c returns a live
            // status word (0F18..0F1C, changes every read), and writing it back broke the trigger on >=10 MS/s
            // (random edge position, foreign tail after ~2706) until a daemon restart re-ran the cold init.
            crate::debug_!("apply cfg {}: {:?}", cfg.id, ops);
            self.send_ops(&ops)?;
        }
        if !want1 {
            self.adc1ch = false;
        }
        self.applied = cfg.groups.clone();
        Ok(())
    }

    /// Send ops; a `@sleep N` pseudo-op flushes what came before and pauses N ms.
    fn send_ops(&mut self, ops: &[String]) -> Result<(), String> {
        let mut seg: Vec<String> = vec![];
        for o in ops {
            if let Some(ms) = o.strip_prefix(hwmap::SLEEP_OP) {
                if !seg.is_empty() {
                    self.send_seg(&std::mem::take(&mut seg))?;
                }
                std::thread::sleep(Duration::from_millis(ms.trim().parse().unwrap_or(150)));
            } else {
                seg.push(o.clone());
            }
        }
        if !seg.is_empty() {
            self.send_seg(&seg)?;
        }
        Ok(())
    }

    fn send_seg(&mut self, ops: &[String]) -> Result<(), String> {
        let mut done = false;
        if self.batch_ok {
            // daemon limits: REQMAX 4096 bytes, 256 items per B
            let mut chunks: Vec<String> = vec![];
            let mut cur = String::from("B ");
            let mut n = 0;
            for op in ops {
                if n > 0 && (n >= 256 || cur.len() + 1 + op.len() > 4000) {
                    chunks.push(std::mem::replace(&mut cur, String::from("B ")));
                    n = 0;
                }
                if n > 0 {
                    cur.push(';');
                }
                cur.push_str(op);
                n += 1;
            }
            chunks.push(cur);
            let mut ok = true;
            for c in &chunks {
                let r = self.ask(c, 64, 3000)?;
                if !r.starts_with(b"OK") {
                    let unknown = String::from_utf8_lossy(&r).to_lowercase().contains("unknown command");
                    crate::warn_!("daemon rejected batch ({:?})", &r[..r.len().min(24)]);
                    if unknown {
                        crate::warn_!("daemon has no B command: single ops from now on");
                        self.batch_ok = false;
                    } else {
                        self.resync()?; // not a refusal but somebody else's reply: the single ops below would all be one behind
                    }
                    ok = false;
                    break;
                }
            }
            done = ok;
        }
        if !done {
            // single ops are idempotent register writes, so replaying after a partial batch is fine
            for op in ops {
                let r = self.ask(op, 64, 3000)?;
                if !r.starts_with(b"OK") {
                    crate::warn_!("op {} -> {:?}", op, &r[..r.len().min(32)]);
                }
            }
        }
        Ok(())
    }

    /// Read only the shown channels plus the trigger source (the stream sweep searches it in software).
    fn sync_chm(&mut self, cfg: &Cfg) -> Result<(), String> {
        if !self.chm_ok {
            return Ok(());
        }
        let m = &cfg.meta;
        // 1ch 250 MS/s: one ring unit is one CH1 sample (not half of one); a daemon without U goes back n units from
        // the trigger and ends the window there, so shift it by n/2 units (measured 28.10: edge at 3954 of 4000)
        // the trigger path lags the edge by ~170 ns at every rate (28.10 square wave: 22 samples at 125 MS/s, 14 at 83,
        // 47 at 250): start the window that much earlier; 2ch ring = 2 units per sample
        let lag = (TRIG_LAG_S * m.sr).round() as i32;
        if self.toff.is_none() {
            // fresh link: daemon prefetch (P 1) reads frames right after the re-arm and puts fast-tdiv edges at random
            // places (28.10, 125 MS/s); off costs ~2% fps (367 vs 375)
            let r = self.ask("P 0", 64, 3000)?;
            if !r.starts_with(b"OK") {
                crate::info!("daemon has no P command ({:?})", &r[..r.len().min(24)]);
            }
        }
        // 1ch: tell the daemon a lane sample is one ring unit (U 1), so it centres the window itself and reads a frame
        // that crosses the ring end in one piece (with step 2 ~5% of frames came out split, edge 270..990 early)
        let step = if m.ch1x2.is_some() { 1 } else { 2 };
        if self.fstep != Some(0) && self.fstep != Some(step) {
            let r = self.ask(&format!("U {}", step), 64, 3000)?;
            if r.starts_with(b"OK") {
                self.fstep = Some(step);
            } else {
                crate::info!("daemon has no U command ({:?}): 1ch frames over the ring end come out split", &r[..r.len().min(24)]);
                self.fstep = Some(0);
            }
        }
        let off = match (m.ch1x2.is_some(), self.fstep) {
            (true, Some(1)) => -lag,
            (true, _) => (hwmap::NPTS / 2) as i32 - lag,
            _ => -2 * lag,
        };
        if self.toff != Some(off) {
            let r = self.ask(&format!("O {}", off), 64, 3000)?;
            if !r.starts_with(b"OK") {
                crate::info!("daemon has no O command ({:?}): 1ch frames keep the trigger at the end", &r[..r.len().min(24)]);
            }
            self.toff = Some(off);
        }
        // 1ch 250 MS/s: both ring lanes carry CH1
        let want = if m.ch1x2.is_some() { 3 } else { (0..NCH).filter(|&k| m.hdr_ch[k].on || k == m.source).fold(0u8, |a, k| a | 1 << k) };
        if want == self.chm {
            return Ok(());
        }
        let r = self.ask(&format!("C {}", want), 64, 3000)?;
        if r.starts_with(b"OK") {
            self.chm = want;
        } else {
            crate::info!("daemon has no C command ({:?}): reading both channels", &r[..r.len().min(24)]);
            self.chm_ok = false;
        }
        Ok(())
    }

    /// The scope's screen mirrors the frames sent here (it may not read the FPGA while we drive it): tell the daemon
    /// our sample rate, time/div and per-channel volts/div, codes/div and zero so its labels and voltmeter match ours.
    fn sync_hv(&mut self, cfg: &Cfg) -> Result<(), String> {
        if self.hv.as_deref() == Some("") || self.sh.args.no_mirror {
            return Ok(()); // hv stays None: poll_ur and send_mview stand down too
        }
        let m = &cfg.meta;
        let c = |k: usize| {
            let h = &m.hdr_ch[k];
            format!("{} {} {} {}", h.on as u8, h.vdiv, h.cpd, h.zero)
        };
        let line = format!("HV {} {} {} {}", m.sr, m.tdiv, c(0), c(1));
        if self.hv.as_deref() == Some(line.as_str()) {
            return Ok(());
        }
        let r = self.ask(&line, 64, 3000)?;
        if r.starts_with(b"OK") {
            self.hv = Some(line);
        } else {
            crate::info!("daemon has no HV command ({:?}): its screen keeps its own scale", &r[..r.len().min(24)]);
            self.hv = Some(String::new());
        }
        Ok(())
    }

    /// T-/T+ on the scope's screen while it mirrors us: the daemon counts the steps, we take them every 0.25 s and
    /// step our own time/div (the browser follows through push_state, the scope through the next HV)
    fn poll_ur(&mut self) -> Result<(), String> {
        if !self.ur_ok || self.hv.as_deref().map_or(true, |h| h.is_empty()) || self.ur_t.elapsed() < Duration::from_millis(250) {
            return Ok(());
        }
        self.ur_t = Instant::now();
        let r = self.ask("UR", 64, 3000)?;
        let t = String::from_utf8_lossy(&r);
        let Some(n) = t.strip_prefix("UR ").and_then(|v| v.trim().parse::<i32>().ok()) else {
            crate::info!("daemon has no UR command ({:?}): its time buttons only work standalone", &t[..t.len().min(24)]);
            self.ur_ok = false;
            return Ok(());
        };
        if n == 0 {
            return Ok(());
        }
        let mut h = self.sh.hub();
        if let Err(e) = h.rec_lock_check(0, "set") {
            crate::info!("scope time buttons ignored: {}", e);
            return Ok(());
        }
        let ts = hwmap::tdivs();
        let cur = hwmap::snap(h.state.tdiv, &ts);
        let i = ts.iter().position(|&v| v == cur).unwrap_or(0) as i32;
        let v = ts[(i + n).clamp(0, ts.len() as i32 - 1) as usize];
        if v != h.state.tdiv {
            crate::info!("scope screen: time/div {} -> {}", h.state.tdiv, v);
            crate::state::apply_set(&mut h.state, &json!("tdiv"), &json!(v))?;
            h.rebuild();
            h.push_state();
        }
        Ok(())
    }

    /// Stopped: nothing new reaches the scope's screen, so it shows the picture the browser draws (zoom/scroll of the
    /// stopped record). Divisions -> raw codes on the scale of our last HV (the scope draws code 128 at its centre).
    fn send_mview(&mut self, cfg: &Cfg) -> Result<(), String> {
        let Some(v) = self.sh.hub().mview.take() else { return Ok(()) };
        if !self.mv_ok || self.hv.as_deref().map_or(true, |h| h.is_empty()) {
            return Ok(());
        }
        let chm = (0..NCH).filter(|&k| v[k].is_some()).fold(0u8, |a, k| a | 1 << k);
        for k in 0..NCH {
            let Some(a) = &v[k] else { continue };
            let cpd = cfg.meta.hdr_ch[k].cpd;
            let hex: String = a.iter().map(|&d| format!("{:02x}", (128.0 + d as f64 * cpd).round().clamp(0.0, 255.0) as u8)).collect();
            let r = self.ask(&format!("MV {} {} {}", chm, k, hex), 64, 3000)?;
            if !r.starts_with(b"OK") {
                crate::info!("daemon has no MV command ({:?}): its screen keeps the last live picture when stopped", &r[..r.len().min(24)]);
                self.mv_ok = false;
                return Ok(());
            }
        }
        Ok(())
    }

    fn fail_raw(&self, text: &str) {
        while let Some((_, cb)) = self.sh.take_raw() {
            cb(text.to_string());
        }
    }

    fn drain_raw(&mut self) -> Result<(), String> {
        while let Some((c, cb)) = self.sh.take_raw() {
            match self.ask(&c, 16384, 32000) { // > the daemon's 25 s X limit: a late reply would desync every later ask
                Ok(r) => cb(decode_raw(&r)),
                Err(e) => {
                    cb(format!("ERROR {}", e));
                    return Err(e);
                }
            }
        }
        Ok(())
    }

    /// A reply that arrived after its ask timed out (e.g. a slow X) is still queued in the gadget and
    /// would be taken as the answer to the next command. Mark the stream with `I` and drop
    /// everything up to its `TMCD3 ...` reply.
    fn resync(&mut self) -> Result<(), String> {
        let Some(t) = self.tmc.as_mut() else { return Err("usb disconnected".into()) };
        t.write("I")?;
        for _ in 0..16 { // a link broken mid-stream leaves up to a whole G reply queued, in 10240-byte pieces
            match t.read(16384, 2000) {
                Ok(r) if r.starts_with(b"TMCD3") => return Ok(()),
                Ok(r) => crate::info!("resync: dropped stale reply ({} bytes: {:?})", r.len(), &r[..r.len().min(8)]),
                Err(e) => return Err(e),
            }
        }
        Err("resync: no TMCD3 reply".into())
    }

    /// Best effort: a screen without the picture is no reason to drop the link.
    fn draw_label(&mut self) {
        for (i, c) in label_cmds(LABEL).iter().enumerate() {
            match self.ask(c, 256, 5000) {
                Ok(r) if i == 0 && !r.starts_with(b"XDRAW") => return,
                Ok(_) => {}
                Err(e) => {
                    crate::warn_!("screen label: {}", e);
                    let _ = self.resync(); // the command got through, its reply may still be queued
                    return;
                }
            }
        }
        crate::info!("screen label drawn");
    }

    fn dispose(&mut self) {
        self.tmc = None;
    }

    pub fn run(mut self) {
        let sh = self.sh.clone();
        while !sh.stopping.is_set() {
            if self.tmc.is_none() {
                sh.post_status(&[("usb", json!("connecting")), ("msg", json!(""))]);
                match load_tmc(&sh.args.tmc_module) {
                    Ok(t) => self.tmc = Some(t),
                    Err(e) => {
                        self.dispose();
                        sh.post_status(&[("usb", json!("disconnected")), ("msg", json!(e))]);
                        self.fail_raw("ERROR usb disconnected");
                        sh.stopping.wait(1.0);
                        continue;
                    }
                }
                if let Err(e) = self.resync() {
                    crate::warn_!("resync at connect failed: {}", e);
                    // a timeout or no TMCD3 is an old daemon or a slow X; anything else is a link that does not work yet
                    if !is_timeout(&e) && !e.starts_with("resync:") {
                        sh.post_status(&[("usb", json!("disconnected")), ("msg", json!(e))]);
                        self.dispose();
                        self.fail_raw("ERROR usb disconnected");
                        sh.stopping.wait(1.0);
                        continue;
                    }
                }
                self.applied.clear();
                // the ADC mode is unknown after a (re)connect: a scoped killed in 1ch 250 MS/s leaves the ADC there,
                // so the first 2ch config sends the revert (coldseq values, harmless if already 2ch)
                self.adc1ch = true;
                self.batch_ok = true;
                self.legacy = None;
                self.chm = 0;
                self.chm_ok = true;
                self.toff = None;
                self.fstep = None;
                self.hv = None;
                self.ur_ok = true;
                self.mv_ok = true;
                self.sess.link_lost();
                self.draw_label();
                crate::info!("USB-TMC connected");
                sh.post_status(&[("usb", json!("connected")), ("msg", json!(""))]);
            }
            if let Err(e) = self.iterate() {
                // a late reply to a timed-out ask stays queued: drain it instead of a full reconnect
                if is_timeout(&e) {
                    crate::warn_!("USB timeout: {} -> resync", e);
                    match self.resync() {
                        Ok(()) => { self.applied.clear(); self.chm = 0; self.toff = None; self.fstep = None; self.hv = None; self.sess.link_lost(); continue; }
                        Err(e2) => crate::warn_!("resync after timeout failed: {}", e2),
                    }
                }
                crate::warn_!("USB error: {} -> reconnecting", e);
                sh.post_status(&[("usb", json!("disconnected")), ("msg", json!(e))]);
                self.dispose();
                self.fail_raw("ERROR usb disconnected");
                sh.stopping.wait(1.0);
            }
        }
        // server stop: never leave the ADC in the 1ch 250 MS/s mode (best effort, the link may be gone)
        if self.adc1ch && self.tmc.is_some() {
            match self.send_ops(&hwmap::ch1x2_revert()) {
                Ok(()) => crate::info!("ADC reverted to 2ch mode"),
                Err(e) => crate::warn_!("1ch revert at stop failed: {}", e),
            }
        }
        self.dispose();
    }

    /// G R got no G reply. Usually that is the reply of an earlier command after a broken read, and then every
    /// reply stays one behind for good, so line them up first; only a second refusal in a row means an old daemon.
    fn g_refused(&mut self, e: &str) -> Result<(), String> {
        crate::warn_!("G R refused ({}) -> resync", e);
        self.resync()?;
        if self.g_bad {
            crate::warn_!("daemon has no working G command ({}): streaming unavailable", e);
            self.sh.post_status(&[("daemon", json!("no G command: update tmcd for stream mode"))]);
            self.sh.wake.wait(2.0);
        }
        self.g_bad = true;
        Ok(())
    }

    fn iterate(&mut self) -> Result<(), String> {
        let sh = self.sh.clone();
        sh.wake.clear();
        self.drain_raw()?;
        let cfg = sh.cfg();
        if !groups_eq(&cfg.groups, &self.applied) {
            if cfg.run && cfg.meta.stream && self.sess.active && self.sess.paused_at.is_none() && self.sess.timebase_matches(&cfg)
                && !self.sess.pushing() { // pushing: apply's first ask() runs GX + drain + a G flush
                self.poll_g(&cfg)?;
            }
            self.apply(&cfg)?;
        }
        self.sync_chm(&cfg)?;
        self.sync_hv(&cfg)?;
        self.poll_ur()?;
        if !cfg.run {
            self.send_mview(&cfg)?;
            self.quiesce()?;
            self.sess.pause();
            sh.wake.wait(0.25);
            return Ok(());
        }
        if cfg.meta.stream {
            let r = {
                let tmc = self.tmc.as_mut().ok_or("usb disconnected")?;
                let mut askf = |c: &str| stream_ask(tmc.as_mut(), c);
                let mut sink = sh.sink();
                self.sess.step(&cfg, &mut askf, &mut sink)
            };
            match r {
                Ok(delay) => {
                    if self.g_bad {
                        self.g_bad = false;
                        sh.post_status(&[("daemon", json!("tmcd3"))]);
                    }
                    self.report_mode();
                    if delay > 0.0 {
                        sh.wake.wait(delay);
                    }
                }
                Err(StreamErr::Unsupported(e)) => {
                    self.g_refused(&e)?;
                    self.sess.link_lost(); // keep the segment: the browser history survives (audit 05 #1)
                }
                Err(StreamErr::Io(e)) => return Err(e),
            }
            return Ok(());
        }
        self.sess.deactivate();
        let tmo = (15000.0 + 2000.0 * hwmap::NPTS as f64 / cfg.meta.sr) as u64;
        let r = self.ask("F?", 16384, tmo)?;
        let (fr, legacy) = parse_frame(&r, &cfg, self.legacy_seq);
        let Some(fr) = fr else {
            crate::warn_!("bad frame reply ({} bytes: {:?})", r.len(), &r[..r.len().min(16)]);
            return Ok(());
        };
        if self.legacy != Some(legacy) {
            self.legacy = Some(legacy);
            sh.post_status(&[("daemon", json!(if legacy { "tmcd2 (legacy, no header)" } else { "tmcd3" }))]);
        }
        if legacy {
            self.legacy_seq = self.legacy_seq.wrapping_add(1);
        }
        sh.post_frame(fr);
        Ok(())
    }

    fn report_mode(&mut self) {
        let m = if self.sess.pushing() { "GS" } else { "G" };
        if self.mode != m {
            self.mode = m;
            self.sh.post_status(&[("stream_mode", json!(m))]);
        }
    }

    fn poll_g(&mut self, _cfg: &Cfg) -> Result<(), String> {
        let sh = self.sh.clone();
        let tmc = self.tmc.as_mut().ok_or("usb disconnected")?;
        let mut askf = |c: &str| stream_ask(tmc.as_mut(), c);
        let mut sink = sh.sink();
        match self.sess.poll(&mut askf, &mut sink) {
            Ok(_) => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}

// ---------------------------------------------------------------- mock reader
pub struct MockReader {
    sh: Arc<Shared>,
    seq: u32,
    mode: &'static str,
}

impl MockReader {
    pub fn new(sh: Arc<Shared>) -> MockReader {
        MockReader { sh, seq: 0, mode: "" }
    }

    pub fn run(mut self) {
        let sh = self.sh.clone();
        sh.post_status(&[("usb", json!("mock")), ("msg", json!("synthetic signals")), ("daemon", json!("mock"))]);
        let mono: Clock = mono_clock();
        let mut rng = Rng::new();
        let mut key: Option<String> = None;
        let mut variants: Vec<(Vec<u8>, bool)> = vec![];
        let mut nxt = Instant::now();
        let mut sess = StreamSession::new(mono.clone());
        let mut ring = MockRing::new();
        let mut last_groups: Option<Vec<(&'static str, Vec<String>)>> = None;
        while !sh.stopping.is_set() {
            sh.wake.clear();
            while let Some((c, cb)) = sh.take_raw() {
                cb(format!("MOCK (no hardware): {}", c));
            }
            let cfg = sh.cfg();
            if !cfg.run {
                sess.pause();
                sh.wake.wait(0.25);
                nxt = Instant::now();
                continue;
            }
            let m = &cfg.meta;
            if m.stream {
                let clk = mono.clone();
                let meta = m.clone();
                let shw = sh.clone();
                let mut ring_ask = |c: &str| {
                    if c == READ_ONLY {
                        let w = ring.wait_needed(&meta, clk());
                        if w > 0.0 {
                            shw.stopping.wait(w); // a blocking pushed read
                        }
                    }
                    Ok(ring.ask(c, &meta, clk()))
                };
                let mut sink = sh.sink();
                if last_groups.as_ref().map_or(true, |g| !groups_eq(g, &cfg.groups)) {
                    if sess.pushing() {
                        let _ = sess.stop_push(&mut ring_ask, &mut sink, true);
                    } else if sess.active && sess.paused_at.is_none() && sess.timebase_matches(&cfg) {
                        let _ = sess.poll(&mut ring_ask, &mut sink);
                    }
                    last_groups = Some(cfg.groups.clone());
                }
                let delay = match sess.step(&cfg, &mut ring_ask, &mut sink) {
                    Ok(d) => d,
                    Err(e) => {
                        crate::warn_!("mock stream: {}", e);
                        0.25
                    }
                };
                let mode = if sess.pushing() { "GS" } else { "G" };
                if mode != self.mode {
                    self.mode = mode;
                    sh.post_status(&[("stream_mode", json!(mode))]);
                }
                if delay > 0.0 {
                    sh.wake.wait(delay);
                }
                continue;
            }
            sess.hard_reset();
            last_groups = None;
            if key.as_deref() != Some(m.sig.as_str()) {
                key = Some(m.sig.clone());
                variants.clear();
            }
            if variants.len() < mock::NVAR {
                variants.push(mock::variant(&mut rng, m));
            } else if rng.random() < 0.12 {
                let i = rng.below(mock::NVAR);
                variants[i] = mock::variant(&mut rng, m);
            }
            let (data, trig) = variants[rng.below(variants.len())].clone();
            let flags = if trig { FLAG_TRIG } else { FLAG_AUTO };
            let npts = hwmap::NPTS;
            let fsr = m.sr;
            let period = (1.0f64 / 60.0).max(npts as f64 / fsr);
            nxt += Duration::from_secs_f64(period);
            let now = Instant::now();
            if nxt + Duration::from_millis(250) < now {
                nxt = now;
            }
            let wait = nxt.saturating_duration_since(now);
            if sh.stopping.wait(wait.as_secs_f64()) {
                break;
            }
            let cur = sh.cfg();
            if !Arc::ptr_eq(&cur, &cfg) && cur.meta.sig != m.sig {
                continue;
            }
            self.seq = self.seq.wrapping_add(1);
            if m.ch1x2.is_some() {
                let r = mock::ch1x2_reply(&mut rng, self.seq, m, 1);
                if let (Some(fr), _) = parse_frame(&r, &cfg, 0) {
                    sh.post_frame(fr);
                }
                continue;
            }
            sh.post_frame(Frame { seq: self.seq, npts, nch: NCH, flags, data, t_acq: crate::frame::now_unix(),
                cfg: cfg.clone(), sr: fsr });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{build_cfg, Calib, Caps, State};
    use std::sync::Mutex;

    /// records every command, answers OK
    struct Rec {
        log: Arc<Mutex<Vec<String>>>,
        rep: Vec<u8>,
    }

    impl Tmc for Rec {
        fn write(&mut self, cmd: &str) -> Result<(), String> {
            self.log.lock().unwrap().push(cmd.to_string());
            self.rep = b"OK".to_vec();
            Ok(())
        }
        fn read(&mut self, _maxlen: usize, _timeout_ms: u64) -> Result<Vec<u8>, String> {
            Ok(self.rep.clone())
        }
    }

    /// the usb_tmc gadget: one reply handed over as 10240-byte TMC messages
    struct Chunked {
        q: std::collections::VecDeque<Vec<u8>>,
    }

    impl Tmc for Chunked {
        fn write(&mut self, cmd: &str) -> Result<(), String> {
            let rep: Vec<u8> = match cmd {
                "G" => crate::stream::build_g(7, 0, &vec![5u8; 7724], &vec![6u8; 7724]),
                _ => b"GB 1".to_vec(),
            };
            for c in rep.chunks(10240) {
                self.q.push_back(c.to_vec());
            }
            Ok(())
        }
        fn read(&mut self, maxlen: usize, _timeout_ms: u64) -> Result<Vec<u8>, String> {
            let mut c = self.q.pop_front().ok_or("timeout")?;
            c.truncate(maxlen);
            Ok(c)
        }
    }

    #[test]
    fn label_goes_up_in_commands_the_daemon_takes() {
        let c = label_cmds(LABEL);
        assert_eq!(&LABEL[..2], &[0x1f, 0x8b]);
        assert!(c.iter().all(|x| x.len() < 3500 && x.starts_with("X ")), "{:?}", c.iter().map(|x| x.len()).max());
        assert!(c[0].contains("/tmp/tmcd3_noui"), "never over the on-scope UI");
        let sent: String = c[2..c.len() - 2].iter()
            .flat_map(|x| x.split('\'').skip(3).step_by(2).map(str::to_string).collect::<Vec<_>>()).collect();
        assert_eq!(sent, b64(LABEL));
        assert!(c[c.len() - 1].contains("> /dev/fb0"));
    }

    #[test]
    fn stream_ask_reads_a_large_g_reply_to_its_end() {
        let mut t = Chunked { q: Default::default() };
        let r = stream_ask(&mut t, "G").unwrap();
        assert_eq!(r.len(), 16 + 2 * 7724, "the whole 15464-byte reply, not the first 10240-byte piece");
        let g = crate::stream::parse_g(&r, [0, 0]).unwrap();
        assert_eq!((g.c1.len(), g.c2.len()), (7724, 7724));
        assert_eq!(stream_ask(&mut t, "GB 1").unwrap(), b"GB 1", "the next answer is not shifted by one");
    }

    fn reader() -> (UsbReader, Arc<Mutex<Vec<String>>>) {
        let args = crate::Args { port: 0, host: "127.0.0.1".into(), mock: false, tmc_module: "tmc".into(), cali: None,
            web: String::new(), calib: String::new(), record: None, rec_dir: None, verbose: false,
            allow_shell: false, no_mirror: false, allow_hosts: vec![], stop_file: None };
        let sh = Shared::new(args, None);
        let log = Arc::new(Mutex::new(vec![]));
        let mut r = UsbReader::new(sh);
        r.tmc = Some(Box::new(Rec { log: log.clone(), rep: vec![] }));
        (r, log)
    }

    fn cfg_of(on: bool) -> Cfg {
        let mut st = State::new();
        st.tdiv = 1e-6;
        st.ch[1].on = false;
        st.ch1x2 = on;
        build_cfg(1, &st, &Calib::new(None, [(128, 25), (128, 25)], false), &Caps::hw(false), None)
    }

    fn sent(log: &Arc<Mutex<Vec<String>>>) -> Vec<String> {
        std::mem::take(&mut *log.lock().unwrap())
    }

    #[test]
    fn enter_and_revert_on_leaving() {
        let (mut r, log) = reader();
        r.apply(&cfg_of(false)).unwrap();
        assert!(!r.adc1ch);
        assert!(!sent(&log).iter().any(|c| c.contains("A 31")));
        let t = Instant::now();
        r.apply(&cfg_of(true)).unwrap();
        assert!(r.adc1ch && t.elapsed() >= Duration::from_millis(150));
        let s = sent(&log);
        assert_eq!(s[0], "B A 31 0001"); // the 150 ms wait splits the batch
        assert!(s[1].starts_with("B A 3a 0010;A 3a 1010;A 3b 0010;A 3b 1010;W 00 0006;W 01 6c00;W 7d 0001;W 02 0000;W 03 0000;W 0d 03f8"), "{}", s[1]);
        // unchanged config: nothing goes out
        r.apply(&cfg_of(true)).unwrap();
        assert!(sent(&log).is_empty());
        // leaving the mode (CH2 on, tdiv change, switch off...): revert first, then the normal timebase
        r.apply(&cfg_of(false)).unwrap();
        assert!(!r.adc1ch);
        let s = sent(&log);
        assert_eq!(s[0], "B A 31 0102");
        assert!(s[1].starts_with("B A 3a 0010;A 3a 1010;A 3b 0008;A 3b 0808;W 00 000e;W 01 6d00;W 7d 0001;W 02 0002"), "{}", s[1]);
    }

    #[test]
    fn revert_survives_reconnect_and_stop() {
        let (mut r, log) = reader();
        r.apply(&cfg_of(true)).unwrap();
        sent(&log);
        // link lost: applied is cleared on reconnect but the ADC is still in 1ch
        r.applied.clear();
        assert!(r.adc1ch);
        r.apply(&cfg_of(false)).unwrap();
        assert!(sent(&log).iter().any(|c| c == "B A 31 0102"));
        // server stop while in the mode
        let (mut r, log) = reader();
        r.apply(&cfg_of(true)).unwrap();
        sent(&log);
        r.sh.stopping.set();
        r.run();
        assert!(sent(&log).iter().any(|c| c == "B A 31 0102"));
    }

    #[test]
    fn ch1x2_reads_both_lanes() {
        let (mut r, log) = reader();
        r.sync_chm(&cfg_of(true)).unwrap();
        assert_eq!(sent(&log), vec!["P 0", "U 1", "O -43", "C 3"]); // 43 samples = 170 ns at 250 MS/s
        r.sync_chm(&cfg_of(false)).unwrap();
        assert_eq!(sent(&log), vec!["U 2", "O -42", "C 1"]); // 2 units x 21 samples at 125 MS/s
        r.sync_chm(&cfg_of(false)).unwrap();
        assert!(sent(&log).is_empty());
    }

    #[test]
    fn host_scale_goes_to_the_scope_screen() {
        let (mut r, log) = reader();
        let cfg = cfg_of(false);
        r.sync_hv(&cfg).unwrap();
        let s = sent(&log);
        assert_eq!(s.len(), 1);
        let v: Vec<f64> = s[0].strip_prefix("HV ").unwrap().split(' ').map(|x| x.parse().unwrap()).collect();
        let h = &cfg.meta.hdr_ch;
        assert_eq!(v, vec![cfg.meta.sr, 1e-6, 1.0, h[0].vdiv, h[0].cpd, h[0].zero, 0.0, h[1].vdiv, h[1].cpd, h[1].zero]);
        assert!(v[4] > 0.0 && v[3] > 0.0);
        // unchanged: nothing goes out; a reconnect forgets it
        r.sync_hv(&cfg).unwrap();
        assert!(sent(&log).is_empty());
        r.hv = None;
        r.sync_hv(&cfg).unwrap();
        assert_eq!(sent(&log).len(), 1);
        // an old daemon refuses HV: asked once, then left alone
        r.hv = None;
        r.tmc = Some(Box::new(Refuse { log: log.clone() }));
        r.sync_hv(&cfg).unwrap();
        r.sync_hv(&cfg_of(true)).unwrap();
        assert_eq!(sent(&log).len(), 1);
    }

    #[test]
    fn no_mirror_sends_nothing_for_the_scope_screen() {
        let (r0, log) = reader();
        let mut args = r0.sh.args.clone();
        args.no_mirror = true;
        let mut r = UsbReader::new(Shared::new(args, None));
        r.tmc = Some(Box::new(Rec { log: log.clone(), rep: vec![] }));
        r.ur_t = Instant::now() - Duration::from_secs(1);
        r.sync_hv(&cfg_of(true)).unwrap();
        r.poll_ur().unwrap();
        assert!(sent(&log).is_empty(), "{:?}", sent(&log));
    }

    #[test]
    fn scope_time_buttons_step_our_time_base() {
        let (mut r, log) = reader();
        r.hv = Some("HV x".into());
        let t0 = r.sh.hub().state.tdiv;
        let ts = hwmap::tdivs();
        let i = ts.iter().position(|&v| v == hwmap::snap(t0, &ts)).unwrap();
        r.tmc = Some(Box::new(Answer { log: log.clone(), r: "UR 2".into() }));
        r.ur_t = Instant::now() - Duration::from_secs(1);
        r.poll_ur().unwrap();
        assert_eq!(sent(&log), vec!["UR".to_string()]);
        assert_eq!(r.sh.hub().state.tdiv, ts[(i + 2).min(ts.len() - 1)]);
        // polled at most every 0.25 s
        r.poll_ur().unwrap();
        assert!(sent(&log).is_empty());
        // a daemon without UR: asked once, then left alone; nor without HV
        r.tmc = Some(Box::new(Refuse { log: log.clone() }));
        r.ur_t = Instant::now() - Duration::from_secs(1);
        r.poll_ur().unwrap();
        r.ur_t = Instant::now() - Duration::from_secs(1);
        r.poll_ur().unwrap();
        assert_eq!(sent(&log).len(), 1);
        r.ur_ok = true;
        r.hv = Some(String::new());
        r.ur_t = Instant::now() - Duration::from_secs(1);
        r.poll_ur().unwrap();
        assert!(sent(&log).is_empty());
    }

    #[test]
    fn stopped_picture_goes_to_the_scope_screen() {
        let (mut r, log) = reader();
        let cfg = r.sh.cfg();
        let cpd = cfg.meta.hdr_ch[1].cpd;
        r.hv = Some("HV x".into());
        r.tmc = Some(Box::new(Answer { log: log.clone(), r: "OK".into() }));
        let mut a = vec![0.0f32; 16];
        a[0] = 1.0;
        a[1] = -9.0; // clipped to the code range
        r.sh.hub().mview = Some([None, Some(a)]);
        r.send_mview(&cfg).unwrap();
        let c1 = format!("{:02x}", (128.0 + cpd).round() as u8);
        assert_eq!(sent(&log), vec![format!("MV 2 1 {}00{}", c1, "80".repeat(14))]);
        assert!(r.sh.hub().mview.is_none(), "taken once");
        r.send_mview(&cfg).unwrap();
        assert!(sent(&log).is_empty());
        // an old daemon refuses MV: asked once, then left alone; nothing before our HV went out
        r.tmc = Some(Box::new(Refuse { log: log.clone() }));
        for _ in 0..2 {
            r.sh.hub().mview = Some([Some(vec![0.0; 16]), None]);
            r.send_mview(&cfg).unwrap();
        }
        assert_eq!(sent(&log).len(), 1);
        r.mv_ok = true;
        r.hv = None;
        r.sh.hub().mview = Some([Some(vec![0.0; 16]), None]);
        r.send_mview(&cfg).unwrap();
        assert!(sent(&log).is_empty());
    }

    struct Answer {
        log: Arc<Mutex<Vec<String>>>,
        r: String,
    }

    impl Tmc for Answer {
        fn write(&mut self, cmd: &str) -> Result<(), String> {
            self.log.lock().unwrap().push(cmd.to_string());
            Ok(())
        }
        fn read(&mut self, _maxlen: usize, _timeout_ms: u64) -> Result<Vec<u8>, String> {
            Ok(self.r.as_bytes().to_vec())
        }
    }

    /// the gadget's reply queue: `q` holds what a broken read left behind, every command adds its own reply
    struct Queued {
        q: std::collections::VecDeque<Vec<u8>>,
        fail_reads: usize,
    }

    impl Tmc for Queued {
        fn write(&mut self, cmd: &str) -> Result<(), String> {
            self.q.push_back(if cmd == "I" { b"TMCD3 x".to_vec() } else if cmd.starts_with('B') { b"OK".to_vec() } else { cmd.as_bytes().to_vec() });
            Ok(())
        }
        fn read(&mut self, _maxlen: usize, _timeout_ms: u64) -> Result<Vec<u8>, String> {
            if self.fail_reads > 0 {
                self.fail_reads -= 1;
                return Err("Input/Output Error".into());
            }
            self.q.pop_front().ok_or_else(|| "Operation timed out".to_string())
        }
    }

    fn queued(stale: &[&[u8]], fail_reads: usize) -> UsbReader {
        let (mut r, _) = reader();
        r.tmc = Some(Box::new(Queued { q: stale.iter().map(|s| s.to_vec()).collect(), fail_reads }));
        r
    }

    fn next_is_own(r: &mut UsbReader) {
        assert_eq!(r.tmc.as_mut().map(|t| ask(t.as_mut(), "G R", 64, 100).unwrap()).unwrap(), b"G R", "replies are lined up");
    }

    #[test]
    fn a_stale_reply_does_not_read_as_an_old_daemon() {
        let mut r = queued(&[b"X", b"OK", b"GB 1 fovf=0"], 0);
        r.g_refused("[71, 66]").unwrap();
        assert!(r.sh.hub().status.get("daemon").map_or(true, |d| d.is_null()), "one refusal says nothing about the daemon");
        next_is_own(&mut r);
    }

    #[test]
    fn two_refusals_in_a_row_are_an_old_daemon() {
        let mut r = queued(&[], 0);
        r.g_refused("a").unwrap();
        r.g_refused("b").unwrap();
        assert_eq!(r.sh.hub().status["daemon"], "no G command: update tmcd for stream mode");
    }

    #[test]
    fn a_read_broken_in_the_label_does_not_shift_the_replies() {
        let mut r = queued(&[], 1);
        r.draw_label();
        next_is_own(&mut r);
    }

    #[test]
    fn a_stale_reply_to_a_batch_does_not_shift_the_single_ops() {
        let mut r = queued(&[b"X"], 0);
        r.send_ops(&["A 31 0001".to_string()]).unwrap();
        next_is_own(&mut r);
    }

    #[test]
    fn resync_gets_through_a_whole_queued_g_reply() {
        let mut r = queued(&[&[0u8; 10240][..]; 8], 0);
        r.resync().unwrap();
        next_is_own(&mut r);
    }

    struct Refuse {
        log: Arc<Mutex<Vec<String>>>,
    }

    impl Tmc for Refuse {
        fn write(&mut self, cmd: &str) -> Result<(), String> {
            self.log.lock().unwrap().push(cmd.to_string());
            Ok(())
        }
        fn read(&mut self, _maxlen: usize, _timeout_ms: u64) -> Result<Vec<u8>, String> {
            Ok(b"ERR unknown".to_vec())
        }
    }
}
