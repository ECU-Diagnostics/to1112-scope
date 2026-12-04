//! Python-compatible number formatting (%g, round, %.Nf).

/// C / Python `"%.{prec}g" % x`.
pub fn fmt_g(x: f64, prec: usize) -> String {
    if x.is_nan() {
        return "nan".into();
    }
    if x.is_infinite() {
        return if x < 0.0 { "-inf".into() } else { "inf".into() };
    }
    let p = if prec == 0 { 1 } else { prec };
    if x == 0.0 {
        return if x.is_sign_negative() { "-0".into() } else { "0".into() };
    }
    let s = format!("{:.*e}", p - 1, x);
    let (mant, exp) = s.split_once('e').unwrap();
    let exp: i32 = exp.parse().unwrap();
    if exp < -4 || exp >= p as i32 {
        let m = strip_zeros(mant);
        format!("{}e{}{:02}", m, if exp < 0 { '-' } else { '+' }, exp.abs())
    } else {
        let dec = (p as i32 - 1 - exp).max(0) as usize;
        strip_zeros(&format!("{:.*}", dec, x))
    }
}

/// `"%g" % x`
pub fn fmt_g6(x: f64) -> String {
    fmt_g(x, 6)
}

fn strip_zeros(s: &str) -> String {
    if s.contains('.') {
        s.trim_end_matches('0').trim_end_matches('.').to_string()
    } else {
        s.to_string()
    }
}

/// Python `float("%.6g" % x)`.
pub fn g6(x: f64) -> f64 {
    fmt_g(x, 6).parse().unwrap_or(x)
}

/// Python `float("%.3g" % x)`.
pub fn g3(x: f64) -> f64 {
    fmt_g(x, 3).parse().unwrap_or(x)
}

/// Python `round(x, nd)` (correct decimal rounding).
pub fn py_round(x: f64, nd: usize) -> f64 {
    if !x.is_finite() {
        return x;
    }
    format!("{:.*}", nd, x).parse().unwrap_or(x)
}

/// Python `round(x)` -> integer (banker's rounding).
pub fn round_i(x: f64) -> i64 {
    x.round_ties_even() as i64
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn g() {
        assert_eq!(fmt_g(0.0001234567, 5), "0.00012346");
        assert_eq!(fmt_g(0.00001234567, 5), "1.2346e-05");
        assert_eq!(fmt_g(123456.0, 5), "1.2346e+05");
        assert_eq!(fmt_g(100.0, 5), "100");
        assert_eq!(fmt_g(1.5, 6), "1.5");
        assert_eq!(fmt_g(-0.0, 5), "-0");
        assert_eq!(fmt_g(99999.5, 5), "1e+05");
        assert_eq!(fmt_g(8000.0, 6), "8000");
        assert_eq!(fmt_g(1e-9, 9), "1e-09");
    }
}
