//! Frame-mode "1 channel 250 MS/s": in the ADC's 1-channel mode the frame ring holds CH1 at 250 MS/s
//! from two time-interleaved ADC cores (even/odd samples alternate cores). Measured 28.10 on the scope
//! (battery on CH1, then AC-coupled noise at 5 mV/div): lane 0 of a `C 3` frame is n contiguous 250 MS/s
//! samples (cores alternate inside it, noise correlation at lag 2 = the 125 MS/s lag-1 value) and lane 1
//! is the same data shifted by one sample (corr(l1[i], l0[i+1]) = 1.000). So the trace is lane 0 alone;
//! interleaving the lanes gave duplicated samples (pattern A B B A) and a 2x stretched time axis.
//! The cores differ by about 1.5 LSB, corrected per frame (auto) or by a fixed value.

pub const OFF_MAX: i32 = 8;

#[derive(Clone, Debug, PartialEq)]
pub struct Ch1x2 {
    /// false: the correction goes to the odd samples, true: to the even samples ("ch1x2_order" "10")
    pub lane1_first: bool,
    /// codes added to the corrected samples; None = auto (rounded mean difference of the two cores in the frame)
    pub off: Option<i32>,
}

/// (reference, corrected) sample parity
fn parities(c: &Ch1x2) -> (usize, usize) {
    if c.lane1_first { (1, 0) } else { (0, 1) }
}

/// Correction (codes) added to the samples of the second core so that its mean matches the first.
pub fn core_offset(c: &Ch1x2, x: &[u8]) -> i32 {
    if let Some(o) = c.off {
        return o;
    }
    let (r, k) = parities(c);
    let n = x.len() / 2;
    if n == 0 {
        return 0;
    }
    let s = |p: usize| x[p..].iter().step_by(2).take(n).map(|&v| v as i64).sum::<i64>();
    let d = (s(r) - s(k)) as f64 / n as f64;
    (d.round() as i32).clamp(-OFF_MAX, OFF_MAX)
}

/// The CH1 trace of a 1ch frame: lane 0 with the core offset corrected (lane 1 = lane 0 shifted by one, unused).
pub fn merge(c: &Ch1x2, l0: &[u8], _l1: &[u8]) -> Vec<u8> {
    let d = core_offset(c, l0);
    let (_, k) = parities(c);
    l0.iter()
        .enumerate()
        .map(|(i, &v)| if i % 2 == k { (v as i32 + d).clamp(0, 255) as u8 } else { v })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(first: bool, off: Option<i32>) -> Ch1x2 {
        Ch1x2 { lane1_first: first, off }
    }

    #[test]
    fn lane0_is_the_trace() {
        // lane 1 = lane 0 shifted by one sample, as on the hardware
        let (a, b) = ([10u8, 12, 14, 16], [12u8, 14, 16, 18]);
        assert_eq!(merge(&cfg(false, Some(0)), &a, &b), vec![10, 12, 14, 16]);
        assert_eq!(merge(&cfg(false, Some(1)), &a, &b), vec![10, 13, 14, 17]);
        assert_eq!(merge(&cfg(true, Some(1)), &a, &b), vec![11, 12, 15, 16]);
    }

    #[test]
    fn auto_offset_matches_cores() {
        // odd samples (second core) read 2 LSB lower (205 vs 203, seen on CH1 with a battery)
        let a = [205u8, 203, 205, 203, 204, 202];
        assert_eq!(core_offset(&cfg(false, None), &a), 2);
        assert_eq!(merge(&cfg(false, None), &a, &[]), vec![205, 205, 205, 205, 204, 204]);
        assert_eq!(core_offset(&cfg(true, None), &a), -2);
        assert_eq!(merge(&cfg(false, Some(0)), &a, &[])[1], 203);
    }

    #[test]
    fn offset_clamped_and_saturating() {
        assert_eq!(core_offset(&cfg(false, None), &[0, 100, 0, 100]), -OFF_MAX);
        assert_eq!(merge(&cfg(false, Some(-5)), &[255, 3], &[]), vec![255, 0]);
        assert_eq!(merge(&cfg(false, Some(5)), &[0, 253], &[]), vec![0, 255]);
        assert!(merge(&cfg(false, None), &[], &[]).is_empty());
        assert_eq!(merge(&cfg(false, None), &[7], &[]), vec![7]);
    }
}
