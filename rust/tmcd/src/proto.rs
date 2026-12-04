//! Command-line parsing helpers. Byte-for-byte the same rules as the Lua patterns in
//! daemon/tmcd3.lua (`words`, `hexarg`, `decarg`, `parse_item`).

pub fn is_ws(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | 0x0b | 0x0c | b'\r')
}

pub fn trim(s: &[u8]) -> &[u8] {
    let mut a = 0;
    let mut b = s.len();
    while a < b && is_ws(s[a]) {
        a += 1;
    }
    while b > a && is_ws(s[b - 1]) {
        b -= 1;
    }
    &s[a..b]
}

/// Lua: `s:match("^%s*(%S+)%s*(%S*)%s*(%S*)")` -> (first, second, third)
pub fn words(s: &[u8]) -> (Option<&[u8]>, &[u8], &[u8]) {
    fn take(s: &[u8]) -> (&[u8], &[u8]) {
        let mut i = 0;
        while i < s.len() && is_ws(s[i]) {
            i += 1;
        }
        let s = &s[i..];
        let mut j = 0;
        while j < s.len() && !is_ws(s[j]) {
            j += 1;
        }
        (&s[..j], &s[j..])
    }
    let (a, r) = take(s);
    if a.is_empty() {
        return (None, &[], &[]);
    }
    let (b, r) = take(r);
    let (c, _) = take(r);
    (Some(a), b, c)
}

pub fn upper(s: &[u8]) -> Vec<u8> {
    s.iter().map(|c| c.to_ascii_uppercase()).collect()
}

/// `hexarg`: 1..8 hex digits, value <= maxv.
pub fn hexarg(s: &[u8], maxv: u64, what: &str) -> Result<u32, String> {
    if s.is_empty() {
        return Err(format!("missing {}", what));
    }
    if s.len() > 8 || !s.iter().all(|c| c.is_ascii_hexdigit()) {
        return Err(format!("bad hex {}", what));
    }
    let mut v: u64 = 0;
    for &c in s {
        v = v * 16 + (c as char).to_digit(16).unwrap() as u64;
    }
    if v > maxv {
        return Err(format!("range {}", what));
    }
    Ok(v as u32)
}

/// `decarg`: 1..9 decimal digits, minv <= value <= maxv.
pub fn decarg(s: &[u8], minv: u64, maxv: u64, what: &str) -> Result<u32, String> {
    if s.is_empty() || s.len() > 9 || !s.iter().all(|c| c.is_ascii_digit()) {
        return Err(format!("bad {}", what));
    }
    let mut v: u64 = 0;
    for &c in s {
        v = v * 10 + (c - b'0') as u64;
    }
    if v < minv || v > maxv {
        return Err(format!("range {}", what));
    }
    Ok(v as u32)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Item {
    W(u8, u16),
    A(u8, u16),
    S(u32),
}

/// One W/S/A item (single command or batch element).
pub fn parse_item(s: &[u8]) -> Result<Item, String> {
    let (op, x, y) = words(s);
    let op = match op {
        None => return Err("empty item".into()),
        Some(o) => upper(o),
    };
    match op.as_slice() {
        b"W" | b"A" => {
            let r = hexarg(x, 0xFF, "reg")?;
            let v = hexarg(y, 0xFFFF, "val")?;
            Ok(if op == b"W" { Item::W(r as u8, v as u16) } else { Item::A(r as u8, v as u16) })
        }
        b"S" => Ok(Item::S(hexarg(x, 0xFFFF_FFFF, "word")?)),
        _ => Err("bad item op".into()),
    }
}

/// `B item;item;...` -> items, or the full "ERR ..." reply text. `body` is the request
/// without its first character (Lua: `ssub(s, 2)`).
pub fn parse_batch(body: &[u8]) -> Result<Vec<Item>, String> {
    if body.is_empty() || !is_ws(body[0]) {
        return Err("ERR batch syntax".into());
    }
    let mut items = Vec::new();
    for piece in body.split(|&c| c == b';') {
        if piece.is_empty() || piece.iter().all(|&c| is_ws(c)) {
            continue;
        }
        match parse_item(piece) {
            Err(e) => return Err(format!("ERR batch item {}: {}", items.len() + 1, e)),
            Ok(it) => {
                items.push(it);
                if items.len() > 256 {
                    return Err("ERR batch too long".into());
                }
            }
        }
    }
    if items.is_empty() {
        return Err("ERR empty batch".into());
    }
    Ok(items)
}

/// `D path hexoff hexlen` (request already trimmed): Lua `^%S+%s+(%S+)%s+(%x+)%s+(%x+)%s*$`
pub fn parse_dump(s: &[u8]) -> Option<(String, u64, u64)> {
    let (_, r) = split_word(s)?;
    let (path, r) = split_word(r)?;
    let (xo, r) = split_word(r)?;
    let (xl, r) = split_word(r)?;
    if !r.iter().all(|&c| is_ws(c)) {
        return None;
    }
    fn hex(s: &[u8]) -> Option<u64> {
        if s.is_empty() || !s.iter().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        let mut v: u64 = 0;
        for &c in s {
            v = v.saturating_mul(16).saturating_add((c as char).to_digit(16).unwrap() as u64);
        }
        Some(v)
    }
    Some((String::from_utf8_lossy(path).into_owned(), hex(xo)?, hex(xl)?))
}

/// leading non-space word and the remainder (which starts with whitespace; must exist)
fn split_word(s: &[u8]) -> Option<(&[u8], &[u8])> {
    let mut i = 0;
    while i < s.len() && is_ws(s[i]) {
        i += 1;
    }
    let s = &s[i..];
    let mut j = 0;
    while j < s.len() && !is_ws(s[j]) {
        j += 1;
    }
    if j == 0 {
        return None;
    }
    Some((&s[..j], &s[j..]))
}

/// `X cmd`: Lua `^%S+%s+(.+)$` on the trimmed request.
pub fn parse_exec(s: &[u8]) -> Option<&[u8]> {
    let mut j = 0;
    while j < s.len() && !is_ws(s[j]) {
        j += 1;
    }
    if j == 0 {
        return None;
    }
    let mut k = j;
    while k < s.len() && is_ws(s[k]) {
        k += 1;
    }
    if k == j || k >= s.len() {
        return None;
    }
    Some(&s[k..])
}

/// `GS [minN [ms]]`: Lua `^%S+%s+(%d+)%s*(%d*)` -> (a1, a2) digit strings
pub fn parse_gs(s: &[u8]) -> (Option<u64>, Option<u64>) {
    let mut j = 0;
    while j < s.len() && !is_ws(s[j]) {
        j += 1;
    }
    let mut k = j;
    while k < s.len() && is_ws(s[k]) {
        k += 1;
    }
    if k == j {
        return (None, None);
    }
    let mut e = k;
    while e < s.len() && s[e].is_ascii_digit() {
        e += 1;
    }
    if e == k {
        return (None, None);
    }
    fn num(d: &[u8]) -> u64 {
        d.iter().fold(0u64, |a, &c| a.saturating_mul(10).saturating_add((c - b'0') as u64))
    }
    let a1 = num(&s[k..e]);
    let mut f = e;
    while f < s.len() && is_ws(s[f]) {
        f += 1;
    }
    let mut g = f;
    while g < s.len() && s[g].is_ascii_digit() {
        g += 1;
    }
    let a2 = if g > f { Some(num(&s[f..g])) } else { None };
    (Some(a1), a2)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn words_basic() {
        let (a, b, c) = words(b"  W 01  0002 x");
        assert_eq!(a.unwrap(), b"W");
        assert_eq!(b, b"01");
        assert_eq!(c, b"0002");
        assert!(words(b"   ").0.is_none());
    }

    #[test]
    fn items() {
        assert_eq!(parse_item(b"w 2c 0001"), Ok(Item::W(0x2c, 1)));
        assert_eq!(parse_item(b"S 0000B6B6"), Ok(Item::S(0xB6B6)));
        assert_eq!(parse_item(b"A 2b 11"), Ok(Item::A(0x2b, 0x11)));
        assert_eq!(parse_item(b"W"), Err("missing reg".into()));
        assert_eq!(parse_item(b"W zz 1"), Err("bad hex reg".into()));
        assert_eq!(parse_item(b"W 100 1"), Err("range reg".into()));
        assert_eq!(parse_item(b"W 1 10000"), Err("range val".into()));
        assert_eq!(parse_item(b"Q 1 1"), Err("bad item op".into()));
    }

    #[test]
    fn batch() {
        assert_eq!(parse_batch(b" W 01 0002; S 0000B6B6 ;A 2b 0011;").unwrap().len(), 3);
        assert_eq!(parse_batch(b""), Err("ERR batch syntax".into()));
        assert_eq!(parse_batch(b" ;;"), Err("ERR empty batch".into()));
        assert_eq!(parse_batch(b" W 5 2;S zz"), Err("ERR batch item 2: bad hex word".into()));
        let mut long = String::from(" W 1 9;");
        for _ in 0..300 {
            long.push_str("W 1 9;");
        }
        assert_eq!(parse_batch(long.as_bytes()), Err("ERR batch too long".into()));
    }

    #[test]
    fn dec() {
        assert_eq!(decarg(b"5000", 1, 5000, "npts"), Ok(5000));
        assert_eq!(decarg(b"0", 1, 5000, "npts"), Err("range npts".into()));
        assert_eq!(decarg(b"-1", 0, 60000, "ms"), Err("bad ms".into()));
        assert_eq!(decarg(b"", 0, 1, "n"), Err("bad n".into()));
    }

    #[test]
    fn dump_exec_gs() {
        assert_eq!(parse_dump(b"D /dev/mtd0 0 2000"), Some(("/dev/mtd0".into(), 0, 0x2000)));
        assert_eq!(parse_dump(b"D /dev/mtd0 0"), None);
        assert_eq!(parse_exec(b"X echo hi  there"), Some(&b"echo hi  there"[..]));
        assert_eq!(parse_exec(b"X"), None);
        assert_eq!(parse_gs(b"GS 100 5"), (Some(100), Some(5)));
        assert_eq!(parse_gs(b"GS 100"), (Some(100), None));
        assert_eq!(parse_gs(b"GS"), (None, None));
        assert_eq!(parse_gs(b"GS x"), (None, None));
    }
}
