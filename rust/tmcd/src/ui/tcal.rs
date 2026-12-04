//! Touch calibration: affine raw->pixel map (x' = a*x+b*y+c, y' = d*x+e*y+f), least-squares solver,
//! file load/save (/cache/touch_cal, atomic; never /data: that FAT volume went read-only).
use std::io::Write;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Cal {
    pub k: [f64; 6],
}

pub const MAGIC: &str = "tcal1";

impl Cal {
    pub fn apply(&self, rx: f64, ry: f64) -> (f64, f64) {
        let k = &self.k;
        (k[0] * rx + k[1] * ry + k[2], k[3] * rx + k[4] * ry + k[5])
    }

    /// sane = finite and invertible (a degenerate map would send every touch to one point)
    pub fn valid(&self) -> bool {
        let k = &self.k;
        k.iter().all(|v| v.is_finite() && v.abs() < 1e6) && (k[0] * k[4] - k[1] * k[3]).abs() > 1e-9
    }

    /// least squares over (raw, target) pairs; None if < 3 points or collinear
    pub fn solve(raw: &[(f64, f64)], tgt: &[(f64, f64)]) -> Option<Cal> {
        let n = raw.len();
        if n < 3 || tgt.len() != n {
            return None;
        }
        // normal equations of [x y 1] * k = target, shared 3x3 matrix, two right-hand sides
        let mut m = [[0.0f64; 3]; 3];
        let mut bx = [0.0f64; 3];
        let mut by = [0.0f64; 3];
        for i in 0..n {
            let r = [raw[i].0, raw[i].1, 1.0];
            for p in 0..3 {
                for q in 0..3 {
                    m[p][q] += r[p] * r[q];
                }
                bx[p] += r[p] * tgt[i].0;
                by[p] += r[p] * tgt[i].1;
            }
        }
        let det = |m: &[[f64; 3]; 3]| {
            m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
                + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0])
        };
        let d = det(&m);
        // scale-aware singularity test (collinear points)
        let sc = m[0][0].abs().max(m[1][1].abs()).max(1.0);
        if !d.is_finite() || d.abs() < 1e-9 * sc * sc * sc {
            return None;
        }
        let cramer = |b: &[f64; 3]| {
            let mut o = [0.0; 3];
            for j in 0..3 {
                let mut t = m;
                for r in 0..3 {
                    t[r][j] = b[r];
                }
                o[j] = det(&t) / d;
            }
            o
        };
        let (kx, ky) = (cramer(&bx), cramer(&by));
        let c = Cal { k: [kx[0], kx[1], kx[2], ky[0], ky[1], ky[2]] };
        if c.valid() {
            Some(c)
        } else {
            None
        }
    }

    pub fn max_err(&self, raw: &[(f64, f64)], tgt: &[(f64, f64)]) -> f64 {
        raw.iter()
            .zip(tgt)
            .map(|(r, t)| {
                let p = self.apply(r.0, r.1);
                ((p.0 - t.0).powi(2) + (p.1 - t.1).powi(2)).sqrt()
            })
            .fold(0.0, f64::max)
    }

    pub fn serialize(&self) -> String {
        let k = &self.k;
        format!("{} {} {} {} {} {} {}\n", MAGIC, k[0], k[1], k[2], k[3], k[4], k[5])
    }

    pub fn parse(s: &str) -> Option<Cal> {
        let mut it = s.split_whitespace();
        if it.next()? != MAGIC {
            return None;
        }
        let mut k = [0.0; 6];
        for v in k.iter_mut() {
            *v = it.next()?.parse::<f64>().ok()?;
        }
        if it.next().is_some() {
            return None;
        }
        let c = Cal { k };
        if c.valid() {
            Some(c)
        } else {
            None
        }
    }
}

/// missing / garbage file -> None (caller keeps the plain scale map)
pub fn load(path: &str) -> Option<Cal> {
    Cal::parse(&std::fs::read_to_string(path).ok()?)
}

/// tmp file in the same dir + fsync + rename (+ fsync of the dir), as store.rs
pub fn save(c: &Cal, path: &str) -> std::io::Result<()> {
    let tmp = format!("{}.tmp", path);
    let r = (|| {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(c.serialize().as_bytes())?;
        f.sync_all()?;
        drop(f);
        std::fs::rename(&tmp, path)
    })();
    if r.is_err() {
        let _ = std::fs::remove_file(&tmp);
        return r;
    }
    if let Some(d) = std::path::Path::new(path).parent().filter(|d| !d.as_os_str().is_empty()) {
        if let Ok(d) = std::fs::File::open(d) {
            let _ = d.sync_all();
        }
    }
    Ok(())
}

/// target crosses: 4 corners inset by `m` px, then the centre (check point)
pub fn targets(w: i32, h: i32, m: i32) -> [(f64, f64); 5] {
    let (w, h, m) = (w as f64, h as f64, m as f64);
    [(m, m), (w - 1.0 - m, m), (w - 1.0 - m, h - 1.0 - m), (m, h - 1.0 - m), ((w - 1.0) / 2.0, (h - 1.0) / 2.0)]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synth(f: impl Fn(f64, f64) -> (f64, f64)) -> (Vec<(f64, f64)>, Vec<(f64, f64)>) {
        let t = targets(800, 480, 40).to_vec();
        // inverse via the known forward map is awkward: build raw by brute force from the forward map's inverse below
        let raw: Vec<(f64, f64)> = t.iter().map(|&(x, y)| f(x, y)).collect();
        (raw, t)
    }

    #[test]
    fn offset_scale() {
        // raw = screen*0.9 + (446-ish offset)
        let (raw, tgt) = synth(|x, y| (x * 0.6 + 450.0, y * 0.9 + 30.0));
        let c = Cal::solve(&raw, &tgt).unwrap();
        for (r, t) in raw.iter().zip(&tgt) {
            let p = c.apply(r.0, r.1);
            assert!((p.0 - t.0).abs() < 1e-6 && (p.1 - t.1).abs() < 1e-6);
        }
    }

    #[test]
    fn swapped_axes_and_mirror() {
        // raw x runs along screen y (mirrored), raw y along screen x
        let (raw, tgt) = synth(|x, y| (470.0 - y * 0.8, 20.0 + x * 0.55));
        let c = Cal::solve(&raw, &tgt).unwrap();
        assert!(c.max_err(&raw, &tgt) < 1e-6);
        let p = c.apply(470.0 - 100.0 * 0.8, 20.0 + 700.0 * 0.55);
        assert!((p.0 - 700.0).abs() < 1e-6 && (p.1 - 100.0).abs() < 1e-6);
    }

    #[test]
    fn noisy_still_close_and_error_detects_bad_tap() {
        let (mut raw, tgt) = synth(|x, y| (x * 0.9 + 10.0, y * 0.9 + 5.0));
        for (i, r) in raw.iter_mut().enumerate() {
            r.0 += [2.0, -2.0, 1.0, -1.0, 0.0][i];
        }
        let c = Cal::solve(&raw[..4], &tgt[..4]).unwrap();
        assert!(c.max_err(&raw[4..], &tgt[4..]) < 5.0);
        raw[2].1 += 150.0; // mis-tapped corner: centre check must fail
        let c = Cal::solve(&raw[..4], &tgt[..4]).unwrap();
        assert!(c.max_err(&raw[4..], &tgt[4..]) > 20.0);
    }

    #[test]
    fn degenerate_rejected() {
        let tgt = targets(800, 480, 40).to_vec();
        let same = vec![(100.0, 100.0); 5];
        assert!(Cal::solve(&same, &tgt).is_none());
        let line: Vec<(f64, f64)> = (0..5).map(|i| (i as f64 * 10.0, i as f64 * 10.0)).collect();
        assert!(Cal::solve(&line, &tgt).is_none());
        assert!(Cal::solve(&line[..2], &tgt[..2]).is_none());
    }

    #[test]
    fn file_roundtrip_and_garbage() {
        let p = std::env::temp_dir().join(format!("tcal-unit-{}", std::process::id())).to_string_lossy().into_owned();
        let c = Cal { k: [1.5, 0.01, -20.25, 0.0, 0.9, 3.0] };
        save(&c, &p).unwrap();
        assert_eq!(load(&p), Some(c));
        for bad in ["", "tcal1 1 2 3", "tcal1 a b c d e f", "tcal2 1 0 0 0 1 0", "tcal1 1 0 0 0 1 0 9", "tcal1 0 0 0 0 0 0", "tcal1 nan 0 0 0 1 0", "\u{0}\u{1}"] {
            assert!(Cal::parse(bad).is_none(), "{:?}", bad);
        }
        std::fs::write(&p, "garbage").unwrap();
        assert!(load(&p).is_none());
        let _ = std::fs::remove_file(&p);
        assert!(load(&p).is_none());
    }
}
