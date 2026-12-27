pub mod bsp;
pub mod vpk;
pub mod vtf;

use sha2::{Digest, Sha256};

pub fn le16(b: &[u8], o: usize) -> Result<u16, String> {
    b.get(o..o + 2)
        .map(|s| u16::from_le_bytes([s[0], s[1]]))
        .ok_or_else(|| format!("truncated u16 at {o}"))
}

pub fn le32(b: &[u8], o: usize) -> Result<u32, String> {
    b.get(o..o + 4)
        .map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
        .ok_or_else(|| format!("truncated u32 at {o}"))
}

pub fn le_i32(b: &[u8], o: usize) -> Result<i32, String> {
    Ok(le32(b, o)? as i32)
}

pub fn f32_at(b: &[u8], o: usize) -> Result<f32, String> {
    b.get(o..o + 4)
        .map(|s| f32::from_le_bytes([s[0], s[1], s[2], s[3]]))
        .ok_or_else(|| format!("truncated f32 at {o}"))
}

pub fn ioe<T>(r: std::io::Result<T>) -> Result<T, String> {
    r.map_err(|e| e.to_string())
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}
