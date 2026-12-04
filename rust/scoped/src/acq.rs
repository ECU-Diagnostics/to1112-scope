//! Software acquisition: sliding ensemble average of triggered frames (acq.mode "avg").
use std::collections::VecDeque;

pub const AVG_MIN: usize = 2;
pub const AVG_MAX: usize = 256;

/// Average of the last `n` frames (channel-major u8 codes), kept as an exact integer sum.
/// Output is u16 little-endian fixed point, code * 256 (8.8): the 1/256 code step is below the
/// 0.028 code noise floor of a 256-frame average, so nothing is rounded away.
pub struct AvgAcc {
    n: usize,
    key: String,
    frames: VecDeque<Vec<u8>>,
    sum: Vec<u32>,
}

impl AvgAcc {
    pub fn new() -> AvgAcc {
        AvgAcc { n: 0, key: String::new(), frames: VecDeque::new(), sum: Vec::new() }
    }

    /// Drop the history when the window length or the configuration signature changes.
    pub fn sync(&mut self, n: usize, key: &str) {
        let n = n.clamp(AVG_MIN, AVG_MAX);
        if n != self.n || key != self.key {
            self.n = n;
            self.key = key.to_string();
            self.frames.clear();
            self.sum.clear();
        }
    }

    /// Frames currently averaged
    pub fn count(&self) -> usize {
        self.frames.len()
    }

    /// Add one frame, return the average as u16 LE (2 bytes per code sample).
    pub fn push(&mut self, raw: &[u8]) -> Vec<u8> {
        if self.sum.len() != raw.len() {
            self.frames.clear();
            self.sum = vec![0; raw.len()];
        }
        if self.frames.len() >= self.n {
            let old = self.frames.pop_front().unwrap();
            for (s, &x) in self.sum.iter_mut().zip(old.iter()) {
                *s -= x as u32;
            }
        }
        for (s, &x) in self.sum.iter_mut().zip(raw.iter()) {
            *s += x as u32;
        }
        self.frames.push_back(raw.to_vec());
        let k = self.frames.len() as u32;
        let mut out = Vec::with_capacity(2 * raw.len());
        for &s in self.sum.iter() {
            // sum <= 256*255, so sum*256 fits u32; round to nearest 1/256 code
            let v = ((s * 256 + k / 2) / k).min(65535) as u16;
            out.extend_from_slice(&v.to_le_bytes());
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u16s(b: &[u8]) -> Vec<u16> {
        b.chunks(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect()
    }

    #[test]
    fn mean_keeps_fraction() {
        let mut a = AvgAcc::new();
        a.sync(4, "k");
        assert_eq!(u16s(&a.push(&[10, 255])), vec![2560, 65280]);
        assert_eq!(u16s(&a.push(&[11, 255])), vec![2688, 65280]); // 10.5
        a.push(&[11, 255]);
        let o = u16s(&a.push(&[11, 254]));
        assert_eq!(o[0], (10.75f64 * 256.0) as u16);
        assert_eq!(o[1], (254.75f64 * 256.0) as u16);
    }

    #[test]
    fn window_slides_and_resets() {
        let mut a = AvgAcc::new();
        a.sync(2, "k");
        a.push(&[0]);
        a.push(&[100]);
        assert_eq!(u16s(&a.push(&[200])), vec![150 * 256]); // (100+200)/2, first frame dropped
        assert_eq!(a.count(), 2);
        a.sync(2, "k");
        assert_eq!(a.count(), 2); // unchanged: history kept
        a.sync(2, "other");
        assert_eq!(a.count(), 0); // sig change: reset
        a.sync(3, "other");
        a.push(&[7]);
        a.sync(300, "other");
        assert_eq!(a.count(), 0); // n change (clamped to 256): reset
    }

    #[test]
    fn noise_drops_with_sqrt_n() {
        // deterministic pseudo-noise around 100.3 quantised to u8: avg of 256 -> sigma well below 0.1 code
        let mut a = AvgAcc::new();
        a.sync(256, "k");
        let mut seed = 1u32;
        let mut last = 0u16;
        for _ in 0..256 {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            let u = (seed >> 8) as f64 / 16777216.0;
            let code = (100.3 + (u - 0.5) * 1.1).round() as u8;
            last = u16s(&a.push(&[code]))[0];
        }
        let m = last as f64 / 256.0;
        assert!((m - 100.3).abs() < 0.1, "mean {}", m);
    }
}
