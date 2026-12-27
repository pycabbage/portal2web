use crate::error::{Result, VcsError};
use std::io::Cursor;

const HEADER_LEN: usize = 0x1c;

#[derive(Debug, Clone)]
pub struct VcsHeader {
    pub version: u32, pub total_combos: u32, pub dynamic_combos: u32,
    pub flags: u32, pub hash: u32, pub seek_entry_count: u32,
    pub file_size: usize,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Remap{pub static_combo_id:u32,pub canonical_static_combo_id:u32}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubBlob { pub dynamic_combo_id: u32, pub bytecode: Vec<u8> }
#[derive(Debug, Clone)]
pub struct Stream { pub static_combo_id: u32, pub blobs: Vec<SubBlob> }
#[derive(Debug, Clone)]
pub struct VcsFile {
    pub header: VcsHeader, pub streams: Vec<Stream>, pub remaps: Vec<Remap>,
    pub lzma_blocks: u64, pub decompressed_bytes: u64,
}

fn read_u32(d: &[u8], o: usize) -> Result<u32> {
    d.get(o..o + 4)
        .map(|b| u32::from_le_bytes(b.try_into().unwrap()))
        .ok_or_else(|| VcsError::new(format!("truncated u32 at {o:#x}")))
}
fn check(d: &[u8], o: usize, n: usize, what: &str) -> Result<()> {
    if o.checked_add(n).is_none_or(|e| e > d.len()) {
        return Err(VcsError::new(format!("{what}: range out of bounds")));
    }
    Ok(())
}
pub fn parse_vcs(d: &[u8]) -> Result<VcsFile> {
    if d.len() < HEADER_LEN {
        return Err(VcsError::new("file shorter than VCS header"));
    }
    match read_u32(d, 0)? {
        6 => parse_v6(d),
        4 => parse_v4(d),
        v => Err(VcsError::new(format!("unsupported VCS version {v}"))),
    }
}
fn parse_header(d: &[u8]) -> Result<[u32; 7]> {
    let mut h = [0u32; 7];
    for (i, s) in h.iter_mut().enumerate() {
        *s = read_u32(d, i * 4)?;
    }
    Ok(h)
}

#[rustfmt::skip]
fn parse_v6(d: &[u8]) -> Result<VcsFile> {
    let w = parse_header(d)?;
    let header = VcsHeader { version: w[0], total_combos: w[1],
        dynamic_combos: w[2], flags: w[4], hash: w[6],
        seek_entry_count: w[5], file_size: d.len() };
    if w[3] != 0 {
        return Err(VcsError::new(format!("v6 bad reserved word {:#x}", w[3])));
    }
    let count = w[5] as usize;
    if count == 0 { return Err(VcsError::new("v6 seek table is empty")); }
    let so = HEADER_LEN;
    check(d, so, count * 8, "v6 seek table")?;
    let mut seeks: Vec<(u32, u32)> = Vec::with_capacity(count);
    for i in 0..count {
        seeks.push((read_u32(d, so + i * 8)?, read_u32(d, so + i * 8 + 4)?));
    }
    let sent = seeks[count - 1];
    if sent.0 != 0xffff_ffff || sent.1 as usize != d.len() {
        return Err(VcsError::new("v6 seek sentinel mismatch"));
    }
    let ro = so + count * 8;
    check(d, ro, 4, "v6 remap count")?;
    let rc = read_u32(d, ro)? as usize;
    let to = ro + 4;
    check(d, to, rc * 8, "v6 remap table")?;
    let remaps: Vec<Remap> = (0..rc).map(|i| Ok(Remap {
        static_combo_id: read_u32(d, to + i * 8)?,
        canonical_static_combo_id: read_u32(d, to + i * 8 + 4)?,
    })).collect::<Result<_>>()?;
    let mut streams = Vec::with_capacity(count - 1);
    let (mut lzma_blocks, mut decompressed_bytes) = (0u64, 0u64);
    for &(static_id, off) in &seeks[..count - 1] {
        let mut out = Vec::new();
        let mut p = off as usize;
        loop {
            check(d, p, 4, "v6 block header")?;
            let desc = read_u32(d, p)?;
            p += 4;
            if desc == 0xffff_ffff { break; }
            let kind = desc & 0xc000_0000;
            let len = (desc & 0x3fff_ffff) as usize;
            check(d, p, len, "v6 block payload")?;
            if kind != 0x4000_0000 {
                return Err(VcsError::new(format!(
                    "v6 static={static_id}: block type {kind:#x}")));
            }
            let before = out.len();
            lzma(&d[p..p + len], len, &mut out)?;
            lzma_blocks += 1;
            decompressed_bytes += (out.len() - before) as u64;
            p += len;
        }
        streams.push(Stream { static_combo_id: static_id,
            blobs: parse_subblobs(&out, &header, static_id)? });
    }
    Ok(VcsFile { header, streams, remaps, lzma_blocks, decompressed_bytes })
}

#[rustfmt::skip]
fn lzma(payload: &[u8], block_len: usize, out: &mut Vec<u8>) -> Result<()> {
    if payload.len() < 17 || &payload[..4] != b"LZMA" {
        return Err(VcsError::new("v6 LZMA magic/header missing"));
    }
    let raw = read_u32(payload, 4)?;
    let csize = read_u32(payload, 8)? as usize;
    if block_len != 17 + csize {
        return Err(VcsError::new("v6 LZMA length mismatch"));
    }
    let prop = payload[12];
    let props = lzma_rs::decompress::raw::LzmaProperties {
        lc: (prop % 9) as u32, lp: ((prop / 9) % 5) as u32,
        pb: (prop / 45) as u32,
    };
    let params = lzma_rs::decompress::raw::LzmaParams::new(
        props, read_u32(payload, 13)?, Some(raw as u64));
    let mut dec = lzma_rs::decompress::raw::LzmaDecoder::new(params, None)
        .map_err(|e| VcsError::new(format!("v6 LZMA init: {e}")))?;
    dec.decompress(&mut Cursor::new(&payload[17..17 + csize]), out)
        .map_err(|e| VcsError::new(format!("v6 LZMA: {e}")))?;
    let _ = raw;
    Ok(())
}

#[rustfmt::skip]
fn parse_subblobs(out: &[u8], h: &VcsHeader, static_id: u32)
    -> Result<Vec<SubBlob>> {
    let mut blobs = Vec::new();
    let mut pos = 0usize;
    let mut last: Option<u32> = None;
    while pos < out.len() {
        if pos + 8 > out.len() {
            return Err(VcsError::new("v6 truncated subblob framing"));
        }
        let did = read_u32(out, pos)?;
        let len = read_u32(out, pos + 4)? as usize;
        pos += 8;
        check(out, pos, len, "v6 subblob bytecode")?;
        if h.dynamic_combos != 0 && did >= h.dynamic_combos {
            return Err(VcsError::new(format!(
                "v6 static={static_id}: dynamic combo {did} out of range")));
        }
        if last.is_some_and(|p| did <= p) {
            return Err(VcsError::new("v6 dynamic combo ids not ascending"));
        }
        last = Some(did);
        blobs.push(SubBlob { dynamic_combo_id: did,
            bytecode: out[pos..pos + len].to_vec() });
        pos += len;
    }
    Ok(blobs)
}

#[rustfmt::skip]
fn parse_v4(d: &[u8]) -> Result<VcsFile> {
    let w = parse_header(d)?;
    let header = VcsHeader { version: w[0], total_combos: w[1],
        dynamic_combos: w[2], flags: w[5], hash: w[6],
        seek_entry_count: w[1], file_size: d.len() };
    if w[3] != 0 || w[4] != 0 || w[5] != 0 {
        return Err(VcsError::new("v4 reserved header words non-zero"));
    }
    let count = w[1] as usize;
    let to = HEADER_LEN;
    check(d, to, count * 8, "v4 slice table")?;
    let mut streams = Vec::with_capacity(count);
    let mut prev_end = to + count * 8;
    for i in 0..count {
        let off = read_u32(d, to + i * 8)? as usize;
        let size = read_u32(d, to + i * 8 + 4)? as usize;
        if off != prev_end {
            return Err(VcsError::new(format!("v4 slice {i} not contiguous")));
        }
        check(d, off, size, "v4 slice")?;
        let bytecode = d[off..off + size].to_vec();
        if bytecode.len() < 8 {
            return Err(VcsError::new(format!("v4 slice {i} too short")));
        }
        let ver = read_u32(&bytecode, 0)?;
        let _ = ver;
        streams.push(Stream { static_combo_id: i as u32,
            blobs: vec![SubBlob { dynamic_combo_id: i as u32, bytecode }] });
        prev_end = off + size;
    }
    if count > 0 && prev_end != d.len() {
        return Err(VcsError::new("v4 last slice end mismatch"));
    }
    Ok(VcsFile { header, streams, remaps: Vec::new(), lzma_blocks: 0,
        decompressed_bytes: 0 })
}
