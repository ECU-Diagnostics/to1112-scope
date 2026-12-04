//! Software rendering: surfaces (16 or 32 bpp), fill, 8x16 bitmap text, 7-segment digits.

use super::fontcyr::EXT;
use super::fonthex::FONTHEX;

pub enum Mem {
    Own(Vec<u8>),
    /// mmap'ed framebuffer (never freed; lives as long as the process)
    Raw(*mut u8, usize),
}

pub struct Surface {
    mem: Mem,
    pub w: i32,
    pub h: i32,
    pub st: usize,
    pub bpp: usize,
    /// reused row buffer for fillrect/text (no per-call allocation)
    scratch: Vec<u8>,
}
unsafe impl Send for Surface {}

impl Surface {
    pub fn own(w: i32, h: i32, bpp: usize) -> Surface {
        Surface { mem: Mem::Own(vec![0u8; w as usize * h as usize * bpp]), w, h, st: w as usize * bpp, bpp, scratch: Vec::new() }
    }
    /// # Safety: `p` must be valid for `len` bytes for the lifetime of the surface
    pub unsafe fn raw(p: *mut u8, len: usize, w: i32, h: i32, st: usize, bpp: usize) -> Surface {
        Surface { mem: Mem::Raw(p, len), w, h, st, bpp, scratch: Vec::new() }
    }
    pub fn bytes(&self) -> &[u8] {
        match &self.mem {
            Mem::Own(v) => v,
            Mem::Raw(p, n) => unsafe { std::slice::from_raw_parts(*p, *n) },
        }
    }
    pub fn bytes_mut(&mut self) -> &mut [u8] {
        match &mut self.mem {
            Mem::Own(v) => v,
            Mem::Raw(p, n) => unsafe { std::slice::from_raw_parts_mut(*p, *n) },
        }
    }
    #[inline]
    pub fn put(&mut self, x: i32, y: i32, c: u32) {
        if x < 0 || y < 0 || x >= self.w || y >= self.h {
            return;
        }
        let o = y as usize * self.st + x as usize * self.bpp;
        let bpp = self.bpp;
        let b = self.bytes_mut();
        if bpp == 2 {
            b[o..o + 2].copy_from_slice(&(c as u16).to_ne_bytes());
        } else {
            b[o..o + 4].copy_from_slice(&c.to_ne_bytes());
        }
    }
    pub fn get(&self, x: i32, y: i32) -> u32 {
        let o = y as usize * self.st + x as usize * self.bpp;
        let b = self.bytes();
        if self.bpp == 2 {
            u16::from_ne_bytes([b[o], b[o + 1]]) as u32
        } else {
            u32::from_ne_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]])
        }
    }
    fn pix(&self, c: u32, out: &mut Vec<u8>) {
        if self.bpp == 2 {
            out.extend_from_slice(&(c as u16).to_ne_bytes());
        } else {
            out.extend_from_slice(&c.to_ne_bytes());
        }
    }

    pub fn fillrect(&mut self, x: i32, y: i32, w: i32, h: i32, c: u32) {
        let (mut x, mut y, mut w, mut h) = (x, y, w, h);
        if x < 0 {
            w += x;
            x = 0;
        }
        if y < 0 {
            h += y;
            y = 0;
        }
        if x + w > self.w {
            w = self.w - x;
        }
        if y + h > self.h {
            h = self.h - y;
        }
        if w <= 0 || h <= 0 {
            return;
        }
        let bpp = self.bpp;
        let st = self.st;
        let n = w as usize * bpp;
        let mut row = std::mem::take(&mut self.scratch);
        row.clear();
        row.reserve(n);
        for _ in 0..w {
            self.pix(c, &mut row);
        }
        let b = self.bytes_mut();
        for r in 0..h as usize {
            let o = (y as usize + r) * st + x as usize * bpp;
            b[o..o + n].copy_from_slice(&row);
        }
        self.scratch = row;
    }

    /// vertical line x, y0..=y1 (clipped like `put`); one bounds check for the whole span
    pub fn vline(&mut self, x: i32, y0: i32, y1: i32, c: u32) {
        if x < 0 || x >= self.w {
            return;
        }
        let (y0, y1) = (y0.max(0), y1.min(self.h - 1));
        if y0 > y1 {
            return;
        }
        let (st, bpp) = (self.st, self.bpp);
        let n = (y1 - y0 + 1) as usize;
        let o = y0 as usize * st + x as usize * bpp;
        let b = &mut self.bytes_mut()[o..o + (n - 1) * st + bpp];
        if bpp == 2 {
            let p = (c as u16).to_ne_bytes();
            for r in 0..n {
                b[r * st..r * st + 2].copy_from_slice(&p);
            }
        } else {
            let p = c.to_ne_bytes();
            for r in 0..n {
                b[r * st..r * st + 4].copy_from_slice(&p);
            }
        }
    }

    /// Copy only what differs from `prev` (the previous contents of the same area, `src` layout) into
    /// rows [0, h) at (dx, dy) of this surface, the caller then swaps src/prev. Returns bytes written.
    /// Writes to the (uncached) framebuffer are what costs; comparing against ordinary RAM is cheap.
    pub fn blit_diff(&mut self, src: &Surface, prev: &Surface, dx: i32, dy: i32) -> usize {
        let n = src.w as usize * src.bpp;
        let bpp = src.bpp;
        let mut wrote = 0;
        for r in 0..src.h {
            let yy = dy + r;
            if yy < 0 || yy >= self.h {
                continue;
            }
            let so = r as usize * src.st;
            let d = yy as usize * self.st + dx as usize * self.bpp;
            if d + n > self.bytes().len() {
                continue;
            }
            let sr = &src.bytes()[so..so + n];
            let pr = &prev.bytes()[so..so + n];
            if sr == pr {
                continue;
            }
            // trim equal pixels at both ends
            let mut a = 0;
            while a + bpp <= n && sr[a..a + bpp] == pr[a..a + bpp] {
                a += bpp;
            }
            let mut z = n;
            while z > a + bpp && sr[z - bpp..z] == pr[z - bpp..z] {
                z -= bpp;
            }
            self.bytes_mut()[d + a..d + z].copy_from_slice(&sr[a..z]);
            wrote += z - a;
        }
        wrote
    }

    /// copy whole rows [r0, r1) of `src` (same bpp, width) to this surface at (dx, dy+r)
    pub fn blit_rows(&mut self, src: &Surface, r0: i32, r1: i32, dx: i32, dy: i32) {
        let n = src.w as usize * src.bpp;
        for r in r0..r1 {
            let yy = dy + r;
            if yy < 0 || yy >= self.h {
                continue;
            }
            let so = r as usize * src.st;
            let d = yy as usize * self.st + dx as usize * self.bpp;
            if d + n > self.bytes().len() {
                continue;
            }
            let sb = &src.bytes()[so..so + n];
            self.bytes_mut()[d..d + n].copy_from_slice(sb);
        }
    }
}

pub struct Font {
    pub g: Vec<u8>,
}

impl Font {
    pub fn new() -> Font {
        let mut g = Vec::with_capacity(96 * 16);
        for s in FONTHEX.iter() {
            let b = s.as_bytes();
            for i in (0..b.len()).step_by(2) {
                g.push(u8::from_str_radix(std::str::from_utf8(&b[i..i + 2]).unwrap(), 16).unwrap());
            }
        }
        g.resize(96 * 16, 0);
        Font { g }
    }
    #[inline]
    pub fn rows(&self, ch: u8) -> &[u8] {
        let ch = if !(32..=126).contains(&ch) { 63 } else { ch };
        let o = (ch as usize - 32) * 16;
        &self.g[o..o + 16]
    }

    /// glyph of a Unicode char: ASCII straight from the table, Cyrillic and a few symbols by binary search
    /// in fontcyr::EXT, anything else '?'
    #[inline]
    pub fn glyph(&self, c: char) -> &[u8] {
        let u = c as u32;
        if (32..=126).contains(&u) {
            let o = (u as usize - 32) * 16;
            return &self.g[o..o + 16];
        }
        match EXT.binary_search_by_key(&u, |e| e.0) {
            Ok(i) => &EXT[i].1,
            Err(_) => self.rows(b'?'),
        }
    }

    /// width of `txt` in glyph cells (chars, not bytes)
    #[inline]
    pub fn cw(txt: &str) -> i32 {
        if txt.is_ascii() {
            txt.len() as i32
        } else {
            txt.chars().count() as i32
        }
    }

    /// opaque text, returns x after the last char. Drawn only when completely inside the surface.
    pub fn text(&self, s: &mut Surface, x: i32, y: i32, txt: &str, fg: u32, bg: u32, sc: i32) -> i32 {
        let n = Font::cw(txt);
        if n == 0 {
            return x;
        }
        let gw = 8 * sc;
        let gh = 16 * sc;
        let lw = n * gw;
        if x < 0 || y < 0 || x + lw > s.w || y + gh > s.h {
            return x + lw;
        }
        let bpp = s.bpp;
        let mut line = std::mem::take(&mut s.scratch);
        line.reserve(lw as usize * bpp);
        let st = s.st;
        for r in 0..16usize {
            line.clear();
            for ch in txt.chars() {
                let bits = self.glyph(ch)[r];
                for cx in 0..8 {
                    let c = if bits & (128 >> cx) != 0 { fg } else { bg };
                    for _ in 0..sc {
                        s.pix(c, &mut line);
                    }
                }
            }
            let nb = line.len();
            for dy in 0..sc as usize {
                let o = (y as usize + r * sc as usize + dy) * st + x as usize * bpp;
                s.bytes_mut()[o..o + nb].copy_from_slice(&line);
            }
        }
        s.scratch = line;
        x + lw
    }

    pub fn textc(&self, s: &mut Surface, x: i32, y: i32, w: i32, h: i32, txt: &str, fg: u32, bg: u32, sc: i32) {
        let mut sc = sc;
        let n = Font::cw(txt);
        if n * 8 * sc > w - 2 {
            sc = 1;
        }
        let tw = n * 8 * sc;
        self.text(s, x + (w - tw).div_euclid(2), y + (h - 16 * sc).div_euclid(2), txt, fg, bg, sc);
    }

    /// transparent text (pixel writes)
    pub fn ptext(&self, s: &mut Surface, x: i32, y: i32, txt: &str, fg: u32) {
        self.ptext_s(s, x, y, txt, fg, 1);
    }

    /// ptext with every glyph pixel drawn as a `sc` x `sc` block
    pub fn ptext_s(&self, s: &mut Surface, x: i32, y: i32, txt: &str, fg: u32, sc: i32) {
        for (i, ch) in txt.chars().enumerate() {
            if ch == ' ' {
                continue;
            }
            let rows = self.glyph(ch);
            for r in 0..16 {
                let bits = rows[r];
                if bits == 0 {
                    continue;
                }
                for cx in 0..8 {
                    if bits & (128 >> cx) != 0 {
                        let (px, py) = (x + (i as i32 * 8 + cx) * sc, y + r as i32 * sc);
                        if sc == 1 {
                            s.put(px, py, fg);
                        } else {
                            s.fillrect(px, py, sc, sc, fg);
                        }
                    }
                }
            }
        }
    }
}

fn seg_mask(ch: char) -> u32 {
    match ch {
        '0' | 'O' => 0x3F,
        '1' => 0x06,
        '2' => 0x5B,
        '3' => 0x4F,
        '4' => 0x66,
        '5' => 0x6D,
        '6' => 0x7D,
        '7' => 0x07,
        '8' => 0x7F,
        '9' => 0x6F,
        '-' => 0x40,
        'L' => 0x38,
        'o' => 0x5C,
        'E' => 0x79,
        'r' => 0x50,
        'n' => 0x54,
        'F' => 0x71,
        'A' => 0x77,
        'd' => 0x5E,
        'c' => 0x58,
        't' => 0x78,
        '_' => 0x08,
        'P' => 0x73,
        'H' => 0x76,
        _ => 0,
    }
}

#[allow(clippy::too_many_arguments)]
pub fn seg7(s: &mut Surface, x: i32, y: i32, sw: i32, sh: i32, th: i32, ch: char, fg: u32, gh: u32, bg: u32) {
    let m = seg_mask(ch);
    let ih = (sh - 3 * th).div_euclid(2);
    s.fillrect(x, y, sw, sh, bg);
    let mut sg = |bitn: u32, rx: i32, ry: i32, rw: i32, rh: i32| {
        s.fillrect(x + rx, y + ry, rw, rh, if m & (1 << bitn) != 0 { fg } else { gh });
    };
    sg(0, th, 0, sw - 2 * th, th);
    sg(1, sw - th, th, th, ih);
    sg(2, sw - th, 2 * th + ih, th, ih);
    sg(3, th, sh - th, sw - 2 * th, th);
    sg(4, 0, 2 * th + ih, th, ih);
    sg(5, 0, th, th, ih);
    sg(6, th, th + ih, sw - 2 * th, th);
}

/// number string like "-12.34" in 7-seg cells; `nmax` cells reserved, right aligned
#[allow(clippy::too_many_arguments)]
pub fn drawnum(s: &mut Surface, x: i32, y: i32, txt: &str, nmax: i32, sw: i32, sh: i32, th: i32, fg: u32, gh: u32, bg: u32) {
    let pitch = sw + 2 * th;
    let mut cells: Vec<char> = Vec::new();
    let mut dots: Vec<bool> = Vec::new();
    for ch in txt.chars() {
        if ch == '.' {
            if let Some(l) = dots.last_mut() {
                *l = true;
            }
        } else {
            cells.push(ch);
            dots.push(false);
        }
    }
    let x0 = x + (nmax - cells.len() as i32) * pitch;
    s.fillrect(x, y, nmax * pitch, sh, bg);
    for (i, &c) in cells.iter().enumerate() {
        let cx = x0 + i as i32 * pitch;
        seg7(s, cx, y, sw, sh, th, c, fg, gh, bg);
        if dots[i] {
            s.fillrect(cx + sw + 2, y + sh - th, th, th, fg);
        }
    }
}

#[cfg(test)]
mod font_tests {
    use super::*;

    #[test]
    fn utf8_maps_to_glyphs() {
        let f = Font::new();
        let q = f.glyph('?').to_vec();
        // every Russian letter has its own glyph, none is the '?' fallback
        let ru: Vec<char> = ('А'..='я').chain(['Ё', 'ё', '°', '±', 'µ']).collect();
        assert_eq!(ru.len(), 64 + 5);
        for c in &ru {
            let g = f.glyph(*c);
            assert!(g.iter().any(|&b| b != 0), "{} empty", c);
            assert_ne!(g, &q[..], "{} maps to '?'", c);
        }
        // unknown chars and out of range ASCII fall back to '?'
        assert_eq!(f.glyph('€'), &q[..]);
        assert_eq!(f.glyph('語'), &q[..]);
        assert_eq!(f.glyph('\u{7f}'), &q[..]);
        assert_eq!(f.glyph('\n'), &q[..]);
        // ASCII is untouched
        assert_eq!(f.glyph('A'), f.rows(b'A'));
        assert_eq!(f.glyph(' '), f.rows(b' '));
        // similar looking but distinct letters
        assert_ne!(f.glyph('Б'), f.glyph('В'));
        assert_ne!(f.glyph('е'), f.glyph('ё'));
    }

    #[test]
    fn table_is_sorted_and_width_counts_chars() {
        assert!(EXT.windows(2).all(|w| w[0].0 < w[1].0));
        assert_eq!(Font::cw("abc"), 3);
        assert_eq!(Font::cw("Авто"), 4);
        assert_eq!(Font::cw(""), 0);
    }

    #[test]
    fn cyrillic_text_is_drawn_and_wider_than_bytes() {
        let f = Font::new();
        let mut s = Surface::own(100, 20, 4);
        let x = f.text(&mut s, 2, 2, "Авто", 0xffffff, 0, 1);
        assert_eq!(x, 2 + 4 * 8);
        let lit = (0..100).flat_map(|x| (0..20).map(move |y| (x, y))).filter(|&(x, y)| s.get(x, y) != 0).count();
        assert!(lit > 20);
    }
}
