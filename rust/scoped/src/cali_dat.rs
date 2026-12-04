//! Parser for the factory calibration file cali.dat (port of server/cali_dat.py).

pub const MAGIC_HEAD: u32 = 0x12345678;
pub const MAGIC_TAIL: u32 = 0x89ABCDEF;
pub const VERSION: u32 = 0x101;
pub const FILE_SIZE: usize = 0x141C;
pub const BLOB_OFF: usize = 8;
pub const MODE_SIZE: usize = 0x6A0;
pub const NMODES: usize = 3;
pub const NCH: usize = 4;
pub const NVB: usize = 14;
pub const FLAG_BIAS: u32 = 1;
pub const FLAG_AMP: u32 = 2;
pub const BIAS_SPAN: i64 = 69;
const F_UP: usize = 0x400;
const F_ZERO: usize = 0x470;
const F_DN: usize = 0x4E0;
const F_AMP: usize = 0x5C0;

pub const DEF_ZERO: i64 = 0x7FFF;
pub const DEF_UP: i64 = 0x83B8;
pub const DEF_DN: i64 = 0x7CEC;
pub const DEF_AMP: i64 = 0x400;

#[derive(Clone, Debug)]
pub struct Cali {
    /// tables[mode][kind] kind: 0 up, 1 zero, 2 dn, 3 amp; each NCH*NVB entries
    pub tables: Option<Vec<[Vec<i64>; 4]>>,
    pub flags: u32,
    pub version: u32,
}

impl Default for Cali {
    fn default() -> Self {
        Cali { tables: None, flags: 0, version: VERSION }
    }
}

impl Cali {
    pub fn bias_valid(&self) -> bool {
        self.flags & FLAG_BIAS != 0
    }
    pub fn amp_valid(&self) -> bool {
        self.flags & FLAG_AMP != 0 && self.version == VERSION
    }
    fn get(&self, kind: usize, default: i64, mode: usize, ch: usize, vb: usize) -> i64 {
        assert!(ch < NCH && vb < NVB, "ch/vb out of range");
        match &self.tables {
            Some(t) if mode < t.len() => t[mode][kind][ch * NVB + vb],
            _ => default,
        }
    }
    pub fn zero(&self, ch: usize, vb: usize, mode: usize) -> i64 {
        if self.bias_valid() { self.get(1, DEF_ZERO, mode, ch, vb) } else { DEF_ZERO }
    }
    pub fn up(&self, ch: usize, vb: usize, mode: usize) -> i64 {
        if self.bias_valid() { self.get(0, DEF_UP, mode, ch, vb) } else { DEF_UP }
    }
    pub fn dn(&self, ch: usize, vb: usize, mode: usize) -> i64 {
        if self.bias_valid() { self.get(2, DEF_DN, mode, ch, vb) } else { DEF_DN }
    }
    pub fn amp(&self, ch: usize, vb: usize, mode: usize) -> i64 {
        if !self.amp_valid() {
            return DEF_AMP;
        }
        let v = self.get(3, DEF_AMP, mode, ch, vb);
        if v == 0 { DEF_AMP } else { v }
    }
    /// DAC code putting the zero line at raw 128+bias (C truncating division).
    pub fn dac_code(&self, ch: usize, vb: usize, bias: i64, mode: usize) -> i64 {
        let z = self.zero(ch, vb, mode);
        let u = self.up(ch, vb, mode);
        let d = self.dn(ch, vb, mode);
        let code = if bias > 0 {
            z + bias * (u - z) / BIAS_SPAN
        } else if bias < 0 {
            z + bias * (z - d) / BIAS_SPAN
        } else {
            z
        };
        if code <= 0 {
            0
        } else if code > 0xFFFE {
            0xFFFF
        } else {
            code
        }
    }
}

fn u32le(d: &[u8], o: usize) -> u32 {
    u32::from_le_bytes([d[o], d[o + 1], d[o + 2], d[o + 3]])
}
fn u16le(d: &[u8], o: usize) -> u16 {
    u16::from_le_bytes([d[o], d[o + 1]])
}

pub fn parse(data: &[u8]) -> Result<Cali, String> {
    if data.len() < FILE_SIZE {
        return Err(format!("cali.dat too short: {} < {}", data.len(), FILE_SIZE));
    }
    let magic = u32le(data, 0);
    let version = u32le(data, 4);
    if magic != MAGIC_HEAD {
        return Err(format!("bad head magic 0x{:08x}", magic));
    }
    if u32le(data, 0x13E8) != MAGIC_TAIL {
        return Err("bad tail magic".into());
    }
    let flags = u32le(data, 0x1418);
    let n = NCH * NVB;
    let mut tables = Vec::new();
    for mode in 0..NMODES {
        let base = BLOB_OFF + mode * MODE_SIZE;
        let rd16 = |off: usize| -> Vec<i64> { (0..n).map(|i| u16le(data, base + off + 2 * i) as i64).collect() };
        let amp: Vec<i64> = (0..n).map(|i| u32le(data, base + F_AMP + 4 * i) as i64).collect();
        tables.push([rd16(F_UP), rd16(F_ZERO), rd16(F_DN), amp]);
    }
    Ok(Cali { tables: Some(tables), flags, version })
}

pub fn load(path: &str) -> Result<Cali, String> {
    let d = std::fs::read(path).map_err(|e| format!("{}: {}", path, e))?;
    parse(&d)
}
