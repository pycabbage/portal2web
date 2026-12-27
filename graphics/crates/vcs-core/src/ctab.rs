//! D3DX9 CTAB (D3DXSHADER_CONSTANTTABLE) parser.

use crate::error::{Result, VcsError};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CtabConstant {
    pub name: String,
    pub register_set: u16,
    pub register_index: u16,
    pub register_count: u16,
    pub type_info: u32,
    pub default_value: u32,
}

impl CtabConstant {
    /// Human readable register-set name.
    pub fn register_set_name(&self) -> &'static str {
        match self.register_set {
            0 => "bool",
            1 => "int4",
            2 => "float4",
            3 => "sampler",
            _ => "unknown",
        }
    }

    pub fn register_end(&self) -> u32 {
        if self.register_count == 0 {
            self.register_index as u32
        } else {
            self.register_index as u32 + self.register_count as u32 - 1
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ctab {
    pub size: u32,
    pub creator: String,
    pub version: u32,
    pub flags: u32,
    pub target: String,
    pub constants: Vec<CtabConstant>,
}

fn u32_at(data: &[u8], off: usize, what: &str) -> Result<u32> {
    data.get(off..off + 4)
        .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
        .ok_or_else(|| VcsError::new(format!("CTAB: truncated {what} at {off:#x}")))
}

fn read_cstr(data: &[u8], off: usize, what: &str) -> Result<String> {
    if off >= data.len() {
        return Err(VcsError::new(format!(
            "CTAB: {what} string offset {off:#x} out of bounds ({:#x})",
            data.len()
        )));
    }
    let tail = &data[off..];
    let end = tail.iter().position(|&b| b == 0).unwrap_or(tail.len());
    Ok(String::from_utf8_lossy(&tail[..end]).into_owned())
}

impl Ctab {
    /// Parse a comment payload that starts with the fourcc "CTAB".
    pub fn parse(payload: &[u8]) -> Result<Ctab> {
        if payload.len() < 4 + 28 || &payload[0..4] != b"CTAB" {
            return Err(VcsError::new("CTAB comment: bad header"));
        }
        let base = &payload[4..];
        let size = u32_at(base, 0, "size")?;
        let creator_off = u32_at(base, 4, "creator offset")? as usize;
        let version = u32_at(base, 8, "version")?;
        let constant_count = u32_at(base, 12, "constant count")? as usize;
        let constant_info_off = u32_at(base, 16, "constant info offset")? as usize;
        let flags = u32_at(base, 20, "flags")?;
        let target_off = u32_at(base, 24, "target offset")? as usize;
        let creator = read_cstr(base, creator_off, "creator")?;
        let target = read_cstr(base, target_off, "target")?;
        let mut constants = Vec::with_capacity(constant_count.min(4096));
        for i in 0..constant_count {
            let off = constant_info_off
                .checked_add(i.checked_mul(20).ok_or_else(|| VcsError::new("CTAB: info offset overflow"))?)
                .ok_or_else(|| VcsError::new("CTAB: info offset overflow"))?;
            if off + 20 > base.len() {
                return Err(VcsError::new(format!(
                    "CTAB: constant {i} out of bounds at {off:#x} (len {:#x})",
                    base.len()
                )));
            }
            let name_off = u32_at(base, off, "constant name")? as usize;
            let register_set = u16::from_le_bytes([base[off + 4], base[off + 5]]);
            let register_index = u16::from_le_bytes([base[off + 6], base[off + 7]]);
            let register_count = u16::from_le_bytes([base[off + 8], base[off + 9]]);
            let type_info = u32_at(base, off + 12, "constant type info")?;
            let default_value = u32_at(base, off + 16, "constant default value")?;
            let name = read_cstr(base, name_off, "constant name")?;
            constants.push(CtabConstant {
                name,
                register_set,
                register_index,
                register_count,
                type_info,
                default_value,
            });
        }
        Ok(Ctab {
            size,
            creator,
            version,
            flags,
            target,
            constants,
        })
    }
}
