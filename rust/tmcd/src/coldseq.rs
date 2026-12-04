//! Cold-start FPGA register sequence.
//!
//! The vendor's boot-time register sequence is NOT shipped in this repository. To use `--cold`
//! you must capture it from your own, unmodified device with `tools/ioshim` and generate this
//! file with `tools/coldinit/gen.py` (see docs/design/daemon.md). With this empty table the
//! daemon builds and runs, but cold start is a no-op.

pub enum Op {
    /// raw transfer, then sleep ms
    W(&'static [u8], u16),
    /// 2-byte header + n copies of a 2-byte pattern, then sleep ms
    Fill([u8; 2], [u8; 2], u16, u16),
}

pub static SEQ: [Op; 0] = [];
