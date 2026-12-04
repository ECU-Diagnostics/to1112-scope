//! Daemon frames (TO12) and outgoing WebSocket packets.
use crate::fmt::{fmt_g, py_round};
use crate::hwmap;
use crate::state::{Cfg, HdrCh, NCH};
use serde_json::json;
use std::sync::Arc;

pub const FLAG_TRIG: u8 = 1;
pub const FLAG_AUTO: u8 = 2;
pub const HDR_LEN: usize = 16;

pub struct Frame {
    pub seq: u32,
    pub npts: usize,
    pub nch: usize,
    pub flags: u8,
    pub data: Vec<u8>,
    pub t_acq: f64,
    pub cfg: Arc<Cfg>,
    pub sr: f64,
}

impl Frame {
    pub fn triggered(&self) -> bool {
        self.flags & FLAG_TRIG != 0
    }
    pub fn chan(&self, k: usize) -> &[u8] {
        &self.data[k * self.npts..(k + 1) * self.npts]
    }
}

pub fn now_unix() -> f64 {
    crate::stream::wall_time()
}

/// Header byte 11 -> (lane count, channel mask). The high nibble is the mask of a daemon told `C m`;
/// without it 2 lanes = CH1+CH2 and 1 lane = CH1 (old daemons).
pub fn lanes(b: u8) -> (usize, u8) {
    let nl = (b & 0x0F) as usize;
    let m = b >> 4;
    let m = if m != 0 { m & 3 } else if nl >= 2 { 3 } else { 1 };
    (nl, m)
}

/// Spread `nl` packed lanes of `n` samples into one Vec per channel; absent channels get `fill`.
pub fn unpack(payload: &[u8], n: usize, b11: u8, fill: [u8; 2]) -> Option<[Vec<u8>; 2]> {
    let (nl, m) = lanes(b11);
    if nl < 1 || nl > NCH || payload.len() < nl * n || (m.count_ones() as usize) < nl.min(2) {
        return None;
    }
    let mut lane = 0;
    let mut out = [Vec::new(), Vec::new()];
    for k in 0..NCH {
        out[k] = if m & (1 << k) != 0 && lane < nl {
            lane += 1;
            payload[(lane - 1) * n..lane * n].to_vec()
        } else {
            vec![fill[k]; n]
        };
    }
    Some(out)
}

/// zero-line code per channel (fill for channels the daemon did not send)
pub fn zero_fill(m: &crate::state::Meta) -> [u8; 2] {
    [0, 1].map(|k| ((m.ch[k].zero + 0.5) as i64).clamp(0, 255) as u8)
}

/// Parse a daemon F? reply: (frame, is_legacy)
pub fn parse_frame(r: &[u8], cfg: &Arc<Cfg>, legacy_seq: u32) -> (Option<Frame>, bool) {
    let t = now_unix();
    if r.len() >= HDR_LEN && &r[..4] == b"TO12" {
        let seq = u32::from_le_bytes([r[4], r[5], r[6], r[7]]);
        let npts = u16::from_le_bytes([r[8], r[9]]) as usize;
        let flags = r[10];
        if let Some(c) = &cfg.meta.ch1x2 {
            // 1ch 250 MS/s: lane 0 is the CH1 trace (daemon told `C 3`); a reply from before that (1 lane) is dropped
            let (nl, m) = lanes(r[11]);
            if nl != 2 || m != 3 {
                return (None, false);
            }
            let Some([l0, l1]) = unpack(&r[HDR_LEN..], npts, r[11], [0, 0]) else { return (None, false) };
            let mut data = crate::ch1x2::merge(c, &l0, &l1);
            let n2 = data.len();
            data.extend(std::iter::repeat(zero_fill(&cfg.meta)[1]).take(n2));
            return (Some(Frame { seq, npts: n2, nch: NCH, flags, data, t_acq: t, sr: cfg.meta.sr, cfg: cfg.clone() }), false);
        }
        let Some([c1, c2]) = unpack(&r[HDR_LEN..], npts, r[11], zero_fill(&cfg.meta)) else {
            return (None, false);
        };
        let mut data = c1;
        data.extend_from_slice(&c2);
        return (Some(Frame { seq, npts, nch: NCH, flags, data, t_acq: t, sr: cfg.meta.sr, cfg: cfg.clone() }), false);
    }
    if r.len() == 2 * hwmap::NPTS {
        return (Some(Frame { seq: legacy_seq, npts: hwmap::NPTS, nch: 2, flags: FLAG_TRIG, data: r.to_vec(), t_acq: t,
            sr: cfg.meta.sr, cfg: cfg.clone() }), true);
    }
    (None, false)
}

pub struct PktHdr {
    pub seq: u32,
    pub tdiv: f64,
    pub ch: [HdrCh; 2],
    pub npts: usize,
    pub sr: f64,
    pub triggered: bool,
    pub trig_pos: f64,
}

/// One outgoing frame: JSON header (minus per-send t/age_ms) + samples.
pub struct Packet {
    pub n: u64,
    pub hdr: PktHdr,
    /// compact JSON object text without the closing brace
    pub prefix: String,
    pub body: Vec<u8>,
    /// body is u16 LE fixed point (code * 256) instead of u8 codes
    pub fp: bool,
    pub t_acq: f64,
}

impl Packet {
    pub fn new(n: u64, hdr: PktHdr, acq: &str, flags: u8, body: Vec<u8>, fp: bool, t_acq: f64) -> Packet {
        let j = json!({"seq": hdr.seq, "nch": NCH, "tdiv": hdr.tdiv,
                       "ch": [hdr.ch[0].to_json(), hdr.ch[1].to_json()], "acq": acq, "flags": flags,
                       "npts": hdr.npts, "sr": hdr.sr, "triggered": hdr.triggered,
                       "trig_pos": hdr.trig_pos, "roll": false});
        let mut j = j;
        if fp {
            j["bits"] = json!(16);
        }
        let mut prefix = j.to_string();
        prefix.pop(); // '}'
        Packet { n, hdr, prefix, body, fp, t_acq }
    }

    /// sample `i` of the body (channel-major index) as a fractional ADC code
    pub fn code(&self, i: usize) -> f64 {
        if self.fp {
            u16::from_le_bytes([self.body[2 * i], self.body[2 * i + 1]]) as f64 / 256.0
        } else {
            self.body[i] as f64
        }
    }

    /// volts text of sample `i` ("%.5g", same as volt_lut for integer codes)
    pub fn volt(&self, lut: &[String], c: &HdrCh, i: usize) -> String {
        if self.fp {
            fmt_g((self.code(i) - c.zero) / c.cpd * c.vdiv, 5)
        } else {
            lut[self.body[i] as usize].clone()
        }
    }

    pub fn encode(&self, now: f64) -> Vec<u8> {
        let j = format!("{},\"t\":{},\"age_ms\":{}}}", self.prefix,
            serde_json::Number::from_f64(py_round(now, 4)).map(|n| n.to_string()).unwrap_or_else(|| "0".into()),
            serde_json::Number::from_f64(py_round((now - self.t_acq) * 1000.0, 1)).map(|n| n.to_string()).unwrap_or_else(|| "0".into()));
        let mut out = Vec::with_capacity(4 + j.len() + self.body.len());
        out.extend_from_slice(&(j.len() as u32).to_le_bytes());
        out.extend_from_slice(j.as_bytes());
        out.extend_from_slice(&self.body);
        out
    }
}

/// code -> volts string lookup ("%.5g")
pub fn volt_lut(c: &HdrCh) -> Vec<String> {
    (0..256).map(|s| fmt_g((s as f64 - c.zero) / c.cpd * c.vdiv, 5)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fp_packet_header_and_codes() {
        let ch = || HdrCh { zero: 128.0, cpd: 32.0, vdiv: 1.0, on: true };
        let hdr = || PktHdr { seq: 1, tdiv: 1e-3, ch: [ch(), ch()], npts: 1, sr: 1e6, triggered: true, trig_pos: 0.5 };
        let p = Packet::new(1, hdr(), "avg", 1, vec![0x80, 0x0A, 0, 0, 0, 0, 0, 0], true, 0.0);
        assert!(p.prefix.contains("\"bits\":16"));
        assert_eq!(p.code(0), 10.5);
        let q = Packet::new(2, hdr(), "normal", 1, vec![7, 8], false, 0.0);
        assert!(!q.prefix.contains("bits"));
        assert_eq!(q.code(1), 8.0);
    }

    fn test_cfg(ch1x2: Option<crate::ch1x2::Ch1x2>) -> Arc<Cfg> {
        let mut st = crate::state::State::new();
        st.ch[1].on = false;
        let calib = crate::state::Calib::new(None, [(128, 25), (128, 25)], false);
        let mut cfg = crate::state::build_cfg(1, &st, &calib, &crate::state::Caps::all(), None);
        cfg.meta.ch1x2 = ch1x2;
        Arc::new(cfg)
    }

    fn to12(n: usize, b11: u8, lanes: &[&[u8]]) -> Vec<u8> {
        let mut r = b"TO12".to_vec();
        r.extend_from_slice(&5u32.to_le_bytes());
        r.extend_from_slice(&(n as u16).to_le_bytes());
        r.extend_from_slice(&[1, b11, 0, 0, 0, 0]);
        for l in lanes {
            r.extend_from_slice(l);
        }
        r
    }

    #[test]
    fn ch1x2_frame_uses_lane0() {
        let cfg = test_cfg(Some(crate::ch1x2::Ch1x2 { lane1_first: false, off: Some(0) }));
        let r = to12(3, 0x32, &[&[1, 3, 5], &[3, 5, 7]]);
        let (fr, legacy) = parse_frame(&r, &cfg, 0);
        let fr = fr.unwrap();
        assert!(!legacy);
        assert_eq!((fr.npts, fr.data.len()), (3, 6));
        assert_eq!(fr.chan(0), &[1, 3, 5]);
        // one lane (old mask) cannot be merged
        assert!(parse_frame(&to12(3, 0x11, &[&[1, 3, 5]]), &cfg, 0).0.is_none());
        // without the mode the same reply stays 2 channels of n
        let plain = test_cfg(None);
        let fr = parse_frame(&r, &plain, 0).0.unwrap();
        assert_eq!((fr.npts, fr.chan(1).to_vec()), (3, vec![3u8, 5, 7]));
    }

    #[test]
    fn lanes_unpack() {
        let p: Vec<u8> = (0..8).collect();
        assert_eq!(unpack(&p, 4, 2, [9, 9]).unwrap(), [vec![0, 1, 2, 3], vec![4, 5, 6, 7]]);
        assert_eq!(unpack(&p, 4, 1, [9, 7]).unwrap(), [vec![0, 1, 2, 3], vec![7; 4]]);
        assert_eq!(unpack(&p, 4, 0x11, [9, 7]).unwrap(), [vec![0, 1, 2, 3], vec![7; 4]]);
        assert_eq!(unpack(&p, 4, 0x21, [9, 7]).unwrap(), [vec![9; 4], vec![0, 1, 2, 3]]);
        assert!(unpack(&p[..3], 4, 0x11, [0, 0]).is_none());
        assert!(unpack(&p, 4, 0, [0, 0]).is_none());
        assert!(unpack(&p, 4, 3, [0, 0]).is_none());
    }
}
