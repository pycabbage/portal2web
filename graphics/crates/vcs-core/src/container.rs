//! VCS container parser (v6 with LZMA blocks, v4 raw SM1.1 slices).

use crate::error::{Result, VcsError};
use std::io::Cursor;

const HEADER_LEN: usize = 0x1c;

#[derive(Debug, Clone)]
pub struct VcsHeader {
    pub version: u32,
    pub total_combos: u32,
    pub dynamic_combos: u32,
    pub flags: u32,
    pub hash: u32,
    pub seek_entry_count: u32,
    pub file_size: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Remap {
    pub static_combo_id: u32,
    pub canonical_static_combo_id: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubBlob {
    /// For v6 this is the dynamic combo id stored in the stream framing.
    /// For v4 this is the slice index in the header table.
    pub dynamic_combo_id: u32,
    pub bytecode: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct Stream {
    pub static_combo_id: u32,
    pub blobs: Vec<SubBlob>,
}

#[derive(Debug, Clone)]
pub struct VcsFile {
    pub header: VcsHeader,
    pub streams: Vec<Stream>,
    pub remaps: Vec<Remap>,
    pub lzma_blocks: u64,
    pub decompressed_bytes: u64,
}

fn read_u32(data: &[u8], off: usize) -> Result<u32> {
    data.get(off..off + 4)
        .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
        .ok_or_else(|| VcsError::new(format!("truncated u32 at offset {off:#x}")))
}

fn check_range(data: &[u8], off: usize, len: usize, what: &str) -> Result<()> {
    let end = off
        .checked_add(len)
        .ok_or_else(|| VcsError::new(format!("{what}: offset overflow")))?;
    if end > data.len() {
        return Err(VcsError::new(format!(
            "{what}: range {off:#x}..{end:#x} exceeds file size {:#x}",
            data.len()
        )));
    }
    Ok(())
}

/// Parse a VCS v6 or v4 file and decode all sub-blobs.
pub fn parse_vcs(data: &[u8]) -> Result<VcsFile> {
    if data.len() < HEADER_LEN {
        return Err(VcsError::new("file shorter than VCS header"));
    }
    let version = read_u32(data, 0)?;
    match version {
        6 => parse_v6(data),
        4 => parse_v4(data),
        v => Err(VcsError::new(format!("unsupported VCS version {v}"))),
    }
}

fn parse_header(data: &[u8]) -> Result<[u32; 7]> {
    let mut h = [0u32; 7];
    for (i, slot) in h.iter_mut().enumerate() {
        *slot = read_u32(data, i * 4)?;
    }
    Ok(h)
}

fn parse_v6(data: &[u8]) -> Result<VcsFile> {
    let w = parse_header(data)?;
    let header = VcsHeader {
        version: w[0],
        total_combos: w[1],
        dynamic_combos: w[2],
        flags: w[4],
        hash: w[6],
        seek_entry_count: w[5],
        file_size: data.len(),
    };
    if w[3] != 0 {
        return Err(VcsError::new(format!(
            "v6 reserved header word 3 is {:#x}, expected 0",
            w[3]
        )));
    }
    let seek_count = w[5] as usize;
    if seek_count == 0 {
        return Err(VcsError::new("v6 seek table is empty (no sentinel)"));
    }
    let seek_off = HEADER_LEN;
    check_range(data, seek_off, seek_count * 8, "v6 seek table")?;
    let mut seeks = Vec::with_capacity(seek_count);
    for i in 0..seek_count {
        let id = read_u32(data, seek_off + i * 8)?;
        let off = read_u32(data, seek_off + i * 8 + 4)?;
        seeks.push((id, off));
    }
    let sentinel = seeks[seek_count - 1];
    if sentinel.0 != 0xffff_ffff {
        return Err(VcsError::new(format!(
            "v6 seek table does not end with sentinel id (got {:#x})",
            sentinel.0
        )));
    }
    if sentinel.1 as usize != data.len() {
        return Err(VcsError::new(format!(
            "v6 seek sentinel offset {:#x} != file size {:#x}",
            sentinel.1,
            data.len()
        )));
    }
    for i in 0..seek_count - 1 {
        if seeks[i].0 == 0xffff_ffff {
            return Err(VcsError::new("v6 seek sentinel appears before last entry"));
        }
        if i > 0 && seeks[i].0 <= seeks[i - 1].0 {
            return Err(VcsError::new(format!(
                "v6 seek ids not strictly ascending at entry {i}"
            )));
        }
        if seeks[i].1 as usize >= data.len() {
            return Err(VcsError::new(format!(
                "v6 stream offset {:#x} out of bounds",
                seeks[i].1
            )));
        }
    }
    let remap_count_off = seek_off + seek_count * 8;
    check_range(data, remap_count_off, 4, "v6 remap count")?;
    let remap_count = read_u32(data, remap_count_off)? as usize;
    let remap_off = remap_count_off + 4;
    check_range(data, remap_off, remap_count * 8, "v6 remap table")?;
    let mut remaps: Vec<Remap> = Vec::with_capacity(remap_count);
    for i in 0..remap_count {
        let key = read_u32(data, remap_off + i * 8)?;
        let val = read_u32(data, remap_off + i * 8 + 4)?;
        if i > 0 && key <= remaps[i - 1].static_combo_id {
            return Err(VcsError::new(format!(
                "v6 remap keys not strictly ascending at entry {i}"
            )));
        }
        if !seeks[..seek_count - 1].iter().any(|&(id, _)| id == val) {
            return Err(VcsError::new(format!(
                "v6 remap target {val} is not a seek table id"
            )));
        }
        remaps.push(Remap {
            static_combo_id: key,
            canonical_static_combo_id: val,
        });
    }
    let header_end = remap_off + remap_count * 8;
    if seeks[0].1 as usize != header_end {
        return Err(VcsError::new(format!(
            "v6 first stream offset {:#x} != header end {header_end:#x}",
            seeks[0].1
        )));
    }

    let mut streams = Vec::with_capacity(seek_count - 1);
    let mut lzma_blocks = 0u64;
    let mut decompressed_bytes = 0u64;
    for &(static_id, off) in &seeks[..seek_count - 1] {
        let mut out = Vec::new();
        let mut p = off as usize;
        loop {
            check_range(data, p, 4, "v6 block header")?;
            let desc = read_u32(data, p)?;
            p += 4;
            if desc == 0xffff_ffff {
                break;
            }
            let kind = desc & 0xc000_0000;
            let len = (desc & 0x3fff_ffff) as usize;
            check_range(data, p, len, "v6 block payload")?;
            let payload = &data[p..p + len];
            p += len;
            match kind {
                0x4000_0000 => {
                    let before = out.len();
                    decompress_lzma_block(payload, len, &mut out)?;
                    lzma_blocks += 1;
                    decompressed_bytes += (out.len() - before) as u64;
                }
                other => {
                    return Err(VcsError::new(format!(
                        "v6 stream static={static_id}: unsupported block type {other:#x}"
                    )));
                }
            }
        }
        let blobs = parse_subblob_stream(&out, &header, static_id)?;
        streams.push(Stream {
            static_combo_id: static_id,
            blobs,
        });
    }

    Ok(VcsFile {
        header,
        streams,
        remaps,
        lzma_blocks,
        decompressed_bytes,
    })
}

fn decompress_lzma_block(payload: &[u8], block_len: usize, out: &mut Vec<u8>) -> Result<()> {
    if payload.len() < 17 || &payload[0..4] != b"LZMA" {
        return Err(VcsError::new("v6 LZMA block: missing LZMA magic/header"));
    }
    let usize_unpacked = read_u32(payload, 4)?;
    let csize = read_u32(payload, 8)? as usize;
    if block_len != 17 + csize {
        return Err(VcsError::new(format!(
            "v6 LZMA block length mismatch: block={block_len}, csize={csize}"
        )));
    }
    let prop = payload[12];
    let dict_size = read_u32(payload, 13)?;
    if prop >= 225 {
        return Err(VcsError::new(format!("v6 LZMA invalid props byte {prop}")));
    }
    let lc = (prop % 9) as u32;
    let rem = prop / 9;
    let lp = (rem % 5) as u32;
    let pb = (rem / 5) as u32;
    let props = lzma_rs::decompress::raw::LzmaProperties { lc, lp, pb };
    let params = lzma_rs::decompress::raw::LzmaParams::new(
        props,
        dict_size,
        Some(usize_unpacked as u64),
    );
    let mut decoder = lzma_rs::decompress::raw::LzmaDecoder::new(params, None)
        .map_err(|e| VcsError::new(format!("v6 LZMA init: {e}")))?;
    let compressed = &payload[17..17 + csize];
    let mut reader = Cursor::new(compressed);
    let start = out.len();
    decoder
        .decompress(&mut reader, out)
        .map_err(|e| VcsError::new(format!("v6 LZMA decompress: {e}")))?;
    let produced = out.len() - start;
    if produced != usize_unpacked as usize {
        return Err(VcsError::new(format!(
            "v6 LZMA decompressed size mismatch: expected {usize_unpacked}, got {produced}"
        )));
    }
    Ok(())
}

fn parse_subblob_stream(out: &[u8], header: &VcsHeader, static_id: u32) -> Result<Vec<SubBlob>> {
    let mut blobs = Vec::new();
    let mut pos = 0usize;
    let mut last_dyn: Option<u32> = None;
    while pos < out.len() {
        if pos + 8 > out.len() {
            return Err(VcsError::new(format!(
                "v6 stream static={static_id}: truncated subblob framing at {pos}"
            )));
        }
        let did = read_u32(out, pos)?;
        let blen = read_u32(out, pos + 4)? as usize;
        pos += 8;
        check_range(out, pos, blen, "v6 subblob bytecode")?;
        if header.dynamic_combos != 0 && did >= header.dynamic_combos {
            return Err(VcsError::new(format!(
                "v6 stream static={static_id}: dynamic combo {did} >= dynamicCount {}",
                header.dynamic_combos
            )));
        }
        if let Some(prev) = last_dyn {
            if did <= prev {
                return Err(VcsError::new(format!(
                    "v6 stream static={static_id}: dynamic combo ids not ascending ({prev} -> {did})"
                )));
            }
        }
        last_dyn = Some(did);
        blobs.push(SubBlob {
            dynamic_combo_id: did,
            bytecode: out[pos..pos + blen].to_vec(),
        });
        pos += blen;
    }
    Ok(blobs)
}

fn parse_v4(data: &[u8]) -> Result<VcsFile> {
    let w = parse_header(data)?;
    let header = VcsHeader {
        version: w[0],
        total_combos: w[1],
        dynamic_combos: w[2],
        flags: w[5],
        hash: w[6],
        seek_entry_count: w[1],
        file_size: data.len(),
    };
    if w[3] != 0 || w[4] != 0 || w[5] != 0 {
        return Err(VcsError::new(format!(
            "v4 reserved header words non-zero: {:#x} {:#x} {:#x}",
            w[3], w[4], w[5]
        )));
    }
    let count = w[1] as usize;
    let table_off = HEADER_LEN;
    check_range(data, table_off, count * 8, "v4 slice table")?;
    let expected_first = table_off + count * 8;
    let mut streams = Vec::with_capacity(count);
    for i in 0..count {
        let off = read_u32(data, table_off + i * 8)? as usize;
        let size = read_u32(data, table_off + i * 8 + 4)? as usize;
        if i == 0 && off != expected_first {
            return Err(VcsError::new(format!(
                "v4 first slice offset {off:#x} != table end {expected_first:#x}"
            )));
        }
        if i > 0 {
            let prev_off = read_u32(data, table_off + (i - 1) * 8)? as usize;
            let prev_size = read_u32(data, table_off + (i - 1) * 8 + 4)? as usize;
            if off != prev_off + prev_size {
                return Err(VcsError::new(format!(
                    "v4 slice {i} offset {off:#x} not contiguous with previous end {:#x}",
                    prev_off + prev_size
                )));
            }
        }
        check_range(data, off, size, "v4 slice")?;
        let bytecode = data[off..off + size].to_vec();
        if bytecode.len() < 8 {
            return Err(VcsError::new(format!("v4 slice {i} too short")));
        }
        let ver = read_u32(&bytecode, 0)?;
        if ver != 0xffff_0101 && ver != 0xfffe_0101 {
            return Err(VcsError::new(format!(
                "v4 slice {i} has unexpected version token {ver:#x}"
            )));
        }
        streams.push(Stream {
            static_combo_id: i as u32,
            blobs: vec![SubBlob {
                dynamic_combo_id: i as u32,
                bytecode,
            }],
        });
    }
    if count > 0 {
        let last_off = read_u32(data, table_off + (count - 1) * 8)? as usize;
        let last_size = read_u32(data, table_off + (count - 1) * 8 + 4)? as usize;
        if last_off + last_size != data.len() {
            return Err(VcsError::new(format!(
                "v4 last slice ends at {:#x}, file size {:#x}",
                last_off + last_size,
                data.len()
            )));
        }
    }
    Ok(VcsFile {
        header,
        streams,
        remaps: Vec::new(),
        lzma_blocks: 0,
        decompressed_bytes: 0,
    })
}
