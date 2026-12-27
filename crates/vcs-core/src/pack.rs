use crate::bytecode::{Profile, Stage};
use crate::container::parse_vcs;
use crate::error::{Result, VcsError};
use crate::sha256::{sha256, sha256_hex};
use crate::wgsl::convert_shader;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

pub const PACK_INDEX_MAGIC: [u8; 8] = *b"P2WVCIDX";
pub const PACK_INDEX_VERSION: u32 = 1;
pub const PACK_INDEX_HEADER_BYTES: usize = 64;
pub const PACK_INDEX_ENTRY_BYTES: usize = 52;
pub const DEFAULT_LOGICAL_PREFIX: &str = "p2w/shaders/vcs";
pub const DEFAULT_MAX_PACK_BYTES: usize = 4 * 1024 * 1024;
pub const PACK_INDEX_FILENAME: &str = "index.vcsidx";
pub const FLAG_UNSUPPORTED_OPCODES: u16 = 0x0001;
pub const FLAG_WARNINGS: u16 = 0x0002;

const STAGES: [Stage; 2] = [Stage::Vertex, Stage::Pixel];
const PROFILES: [Profile; 7] = [
    Profile::Vs11,
    Profile::Ps11,
    Profile::Vs20,
    Profile::Ps20,
    Profile::Ps20b,
    Profile::Vs30,
    Profile::Ps30,
];

fn stage_code(s: Stage) -> u8 {
    STAGES.iter().position(|&x| x == s).unwrap() as u8
}
fn stage_from_code(c: u8) -> Result<Stage> {
    STAGES.get(c as usize).copied()
        .ok_or_else(|| VcsError::new("invalid shader stage code"))
}
fn profile_code(p: Profile) -> u8 {
    PROFILES.iter().position(|&x| x == p).unwrap() as u8
}
fn profile_from_code(c: u8) -> Result<Profile> {
    PROFILES.get(c as usize).copied()
        .ok_or_else(|| VcsError::new("invalid shader profile code"))
}
fn push_u16(o: &mut Vec<u8>, v: u16) { o.extend_from_slice(&v.to_le_bytes()); }
fn push_u32(o: &mut Vec<u8>, v: u32) { o.extend_from_slice(&v.to_le_bytes()); }
fn read_u16(data: &[u8], off: usize) -> Result<u16> {
    data.get(off..off + 2).map(|b| u16::from_le_bytes(b.try_into().unwrap()))
        .ok_or_else(|| VcsError::new(format!("index truncated at {off:#x}")))
}
fn read_u32(data: &[u8], off: usize) -> Result<u32> {
    data.get(off..off + 4).map(|b| u32::from_le_bytes(b.try_into().unwrap()))
        .ok_or_else(|| VcsError::new(format!("index truncated at {off:#x}")))
}
fn read_str(data: &[u8], pos: &mut usize, what: &str) -> Result<String> {
    let len = read_u16(data, *pos)? as usize;
    *pos += 2;
    let end = pos.checked_add(len)
        .ok_or_else(|| VcsError::new("string length overflow"))?;
    let bytes = data.get(*pos..end)
        .ok_or_else(|| VcsError::new(format!("{what}: truncated string")))?;
    *pos = end;
    String::from_utf8(bytes.to_vec())
        .map_err(|e| VcsError::new(format!("{what}: invalid UTF-8: {e}")))
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct AddStats {
    pub subblobs: usize, pub unique_new: usize, pub duplicates: usize,
    pub unsupported_entries: usize, pub warning_entries: usize,
}
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct PackStats {
    pub files: usize, pub v6_files: usize, pub v4_files: usize,
    pub subblobs: usize, pub unique_entries: usize, pub duplicates: usize,
    pub unsupported_entries: usize, pub warning_entries: usize,
    pub wgsl_bytes: usize,
}
#[derive(Debug, Clone)]
pub struct IndexEntry {
    pub sha256: [u8; 32],
    pub offset: u32, pub length: u32, pub pack_id: u32, pub source_id: u32,
    pub stage: Stage, pub profile: Profile, pub flags: u16,
}
impl IndexEntry {
    pub fn sha256_hex(&self) -> String {
        self.sha256.iter().map(|b| format!("{b:02x}")).collect()
    }
}
#[derive(Debug, Clone)]
pub struct PackRef { pub logical_path: String, pub size: u32 }
#[derive(Debug, Clone)]
pub struct ParsedIndex {
    pub version: u32, pub flags: u32, pub sources: Vec<String>,
    pub packs: Vec<PackRef>, pub entries: Vec<IndexEntry>,
}
#[derive(Debug, Clone)]
pub struct WrittenPack {
    pub index_path: PathBuf, pub index_logical_path: String,
    pub index_bytes: usize, pub packs: Vec<(String, PathBuf, usize)>,
    pub stats: PackStats,
}

const LZ4_MIN_MATCH: usize = 4;
const LZ4_LAST_LITERALS: usize = 5;
const LZ4_MF_LIMIT: usize = 12;
const LZ4_HASH_BITS: u32 = 12;
const LZ4_HASH_SIZE: usize = 1 << LZ4_HASH_BITS;

#[rustfmt::skip]
fn lz4_compress(src: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(src.len() / 2 + 16);
    if src.is_empty() { out.push(0); return out; }
    let mut table = vec![u32::MAX; LZ4_HASH_SIZE];
    let (mut anchor, mut pos) = (0usize, 0usize);
    let limit = src.len().saturating_sub(LZ4_LAST_LITERALS);
    fn ext(o: &mut Vec<u8>, mut n: usize) {
        while n >= 255 { o.push(255); n -= 255; }
        o.push(n as u8);
    }
    while pos + LZ4_MF_LIMIT <= src.len() {
        let seq = u32::from_le_bytes(src[pos..pos + 4].try_into().unwrap());
        let slot = (seq.wrapping_mul(2654435761) >> 20) as usize;
        let cand = table[slot];
        table[slot] = pos as u32;
        let ok = cand != u32::MAX && (cand as usize) < pos
            && pos - cand as usize <= 0xffff
            && src[cand as usize..cand as usize + 4] == src[pos..pos + 4];
        if !ok { pos += 1; continue; }
        let cand = cand as usize;
        let mut ml = LZ4_MIN_MATCH;
        while pos + ml < limit && src[cand + ml] == src[pos + ml] { ml += 1; }
        let (lit, extra) = (pos - anchor, ml - LZ4_MIN_MATCH);
        out.push((lit.min(15) as u8) << 4 | extra.min(15) as u8);
        if lit >= 15 { ext(&mut out, lit - 15); }
        out.extend_from_slice(&src[anchor..pos]);
        out.extend_from_slice(&((pos - cand) as u16).to_le_bytes());
        if extra >= 15 { ext(&mut out, extra - 15); }
        pos += ml;
        anchor = pos;
    }
    let lit = src.len() - anchor;
    out.push((lit.min(15) as u8) << 4);
    if lit >= 15 { ext(&mut out, lit - 15); }
    out.extend_from_slice(&src[anchor..]);
    out
}

#[rustfmt::skip]
pub fn decode_wgsl_blob(bytes: &[u8]) -> Result<Vec<u8>> {
    if bytes.len() < 4 {
        return Err(VcsError::new("WGSL entry too short"));
    }
    let raw = u32::from_le_bytes(bytes[..4].try_into().unwrap()) as usize;
    let block = &bytes[4..];
    if raw > 64 * 1024 * 1024 || block.is_empty() {
        return Err(VcsError::new("bad WGSL entry block"));
    }
    let mut out = Vec::with_capacity(raw);
    let mut pos = 0usize;
    let ext = |p: &mut usize, mut n: usize| -> Result<usize> {
        if n < 15 { return Ok(n); }
        loop {
            let e = *block.get(*p).ok_or_else(||
                VcsError::new("LZ4 length truncated"))? as usize;
            *p += 1;
            n += e;
            if e != 255 { return Ok(n); }
        }
    };
    while pos < block.len() {
        let token = block[pos];
        pos += 1;
        let lit = ext(&mut pos, (token >> 4) as usize)?;
        let end = pos + lit;
        let lits = block.get(pos..end)
            .ok_or_else(|| VcsError::new("LZ4 literal truncated"))?;
        out.extend_from_slice(lits);
        pos = end;
        if pos == block.len() { break; }
        if pos + 2 > block.len() {
            return Err(VcsError::new("LZ4 offset truncated"));
        }
        let off = u16::from_le_bytes(
            block[pos..pos + 2].try_into().unwrap()) as usize;
        pos += 2;
        if off == 0 || off > out.len() {
            return Err(VcsError::new("LZ4 invalid offset"));
        }
        let mlen = ext(&mut pos, (token & 0x0f) as usize)? + 4;
        if out.len() + mlen > raw {
            return Err(VcsError::new("LZ4 match overrun"));
        }
        let start = out.len() - off;
        for i in 0..mlen { let x = out[start + i]; out.push(x); }
    }
    if out.len() != raw {
        return Err(VcsError::new("LZ4 raw length mismatch"));
    }
    Ok(out)
}

fn encode_wgsl_blob(wgsl: &[u8]) -> Vec<u8> {
    let c = lz4_compress(wgsl);
    let mut out = Vec::with_capacity(4 + c.len());
    out.extend_from_slice(&(wgsl.len() as u32).to_le_bytes());
    out.extend_from_slice(&c);
    out
}

struct StoredEntry {
    digest: [u8; 32],
    stage: Stage,
    profile: Profile,
    flags: u16,
    source: String,
    wgsl: Vec<u8>,
}

#[derive(Default)]
pub struct PackBuilder {
    entries: BTreeMap<[u8; 32], StoredEntry>,
    stats: PackStats,
}

#[rustfmt::skip]
impl PackBuilder {
    pub fn new() -> Self { Self::default() }
    pub fn stats(&self) -> PackStats {
        PackStats {
            unique_entries: self.entries.len(),
            wgsl_bytes: self.entries.values().map(|e| e.wgsl.len()).sum(),
            ..self.stats
        }
    }
    pub fn add_vcs_file(&mut self, source: &str, path: &Path)
        -> Result<AddStats> {
        let data = fs::read(path).map_err(|e| VcsError::new(format!(
            "{}: {e}", path.display())))?;
        self.add_vcs_bytes(source, &data)
    }
    pub fn add_vcs_bytes(&mut self, source: &str, data: &[u8])
        -> Result<AddStats> {
        let vcs = parse_vcs(data).map_err(|e| VcsError::new(format!(
            "{source}: {e}")))?;
        self.stats.files += 1;
        if vcs.header.version == 6 { self.stats.v6_files += 1; }
        else if vcs.header.version == 4 { self.stats.v4_files += 1; }
        let mut added = AddStats::default();
        for stream in &vcs.streams {
            for blob in &stream.blobs {
                added.subblobs += 1;
                self.stats.subblobs += 1;
                let digest = sha256(&blob.bytecode);
                if let Some(e) = self.entries.get_mut(&digest) {
                    added.duplicates += 1;
                    self.stats.duplicates += 1;
                    if source < e.source.as_str() {
                        e.source = source.to_string();
                    }
                    continue;
                }
                let shader = crate::decode_bytecode(&blob.bytecode)
                    .map_err(|e| VcsError::new(format!("{source}: {e}")))?;
                let profile = shader.profile;
                let hex = sha256_hex(&blob.bytecode);
                let meta = format!("{}:{}", profile.name(), &hex[..12]);
                let conv = convert_shader(&shader, Some(&meta));
                let flags = if conv.unsupported_opcodes.is_empty() { 0 }
                    else { FLAG_UNSUPPORTED_OPCODES }
                    | if conv.warnings.is_empty() { 0 } else { FLAG_WARNINGS };
                if flags & FLAG_UNSUPPORTED_OPCODES != 0 {
                    added.unsupported_entries += 1;
                    self.stats.unsupported_entries += 1;
                }
                if flags & FLAG_WARNINGS != 0 {
                    added.warning_entries += 1;
                    self.stats.warning_entries += 1;
                }
                added.unique_new += 1;
                self.entries.insert(digest, StoredEntry {
                    digest, stage: profile.stage(), profile, flags,
                    source: source.to_string(),
                    wgsl: conv.wgsl.into_bytes(),
                });
            }
        }
        Ok(added)
    }
    pub fn write(&self, out_dir: &Path, logical_prefix: &str,
        max_pack_bytes: usize) -> Result<WrittenPack> {
        let prefix = logical_prefix.trim_matches('/');
        if prefix.is_empty() || max_pack_bytes == 0 {
            return Err(VcsError::new("bad prefix or pack size"));
        }
        let sources: Vec<String> = self.entries.values()
            .map(|e| e.source.clone()).collect::<BTreeSet<_>>()
            .into_iter().collect();
        let source_ids: BTreeMap<&str, u32> = sources.iter().enumerate()
            .map(|(i, n)| (n.as_str(), i as u32)).collect();
        struct Planned<'a> {
            e: &'a StoredEntry, pack_id: u32, offset: u32,
            length: u32, source_id: u32,
        }
        let (mut packs, mut cur): (Vec<Vec<u8>>, Vec<u8>) = (vec![], vec![]);
        let mut planned = Vec::with_capacity(self.entries.len());
        for e in self.entries.values() {
            let blob = encode_wgsl_blob(&e.wgsl);
            let length = u32::try_from(blob.len()).map_err(|_|
                VcsError::new("blob too large"))?;
            if !cur.is_empty()
                && cur.len().saturating_add(blob.len()) > max_pack_bytes {
                packs.push(std::mem::take(&mut cur));
            }
            let pack_id = packs.len() as u32;
            let offset = cur.len() as u32;
            cur.extend_from_slice(&blob);
            let source_id = *source_ids.get(e.source.as_str())
                .ok_or_else(|| VcsError::new("source id missing"))?;
            planned.push(Planned { e, pack_id, offset, length, source_id });
        }
        if !cur.is_empty() { packs.push(cur); }
        let paths: Vec<String> = (0..packs.len())
            .map(|i| format!("{prefix}/packs/pack-{i:06}.vcspack"))
            .collect();
        let refs: Vec<PackRef> = packs.iter().zip(paths.iter())
            .map(|(b, p)| Ok(PackRef { logical_path: p.clone(),
                size: u32::try_from(b.len()).map_err(|_|
                    VcsError::new("pack too large"))? }))
            .collect::<Result<_>>()?;
        let mut ssec = Vec::new();
        for s in &sources {
            let l = u16::try_from(s.len()).map_err(|_|
                VcsError::new("source path too long"))?;
            push_u16(&mut ssec, l);
            ssec.extend_from_slice(s.as_bytes());
        }
        let mut psec = Vec::new();
        for p in &refs {
            let l = u16::try_from(p.logical_path.len())
                .map_err(|_| VcsError::new("pack path too long"))?;
            push_u16(&mut psec, l);
            psec.extend_from_slice(p.logical_path.as_bytes());
            push_u32(&mut psec, p.size);
        }
        let mut esec = Vec::with_capacity(
            planned.len() * PACK_INDEX_ENTRY_BYTES);
        for it in &planned {
            esec.extend_from_slice(&it.e.digest);
            push_u32(&mut esec, it.offset);
            push_u32(&mut esec, it.length);
            push_u32(&mut esec, it.pack_id);
            push_u32(&mut esec, it.source_id);
            esec.push(stage_code(it.e.stage));
            esec.push(profile_code(it.e.profile));
            push_u16(&mut esec, it.e.flags);
        }
        let (so, po) = (PACK_INDEX_HEADER_BYTES, PACK_INDEX_HEADER_BYTES +
            ssec.len());
        let eo = po + psec.len();
        let total = eo + esec.len();
        let u = |v: usize| u32::try_from(v).map_err(|_|
            VcsError::new("index value exceeds u32"));
        let (ec, pc, sc) = (u(planned.len())?, u(packs.len())?,
                            u(sources.len())?);
        let mut index = Vec::with_capacity(total);
        index.extend_from_slice(&PACK_INDEX_MAGIC);
        for x in [PACK_INDEX_VERSION, PACK_INDEX_HEADER_BYTES as u32, 0,
            ec, pc, sc, u(so)?, u(po)?, u(eo)?, u(total)?] {
            push_u32(&mut index, x);
        }
        index.resize(PACK_INDEX_HEADER_BYTES, 0);
        index.extend_from_slice(&ssec);
        index.extend_from_slice(&psec);
        index.extend_from_slice(&esec);
        fs::create_dir_all(out_dir)?;
        let packs_dir = out_dir.join("packs");
        fs::create_dir_all(&packs_dir)?;
        let mut written = Vec::with_capacity(packs.len());
        for (i, (bytes, lp)) in packs.iter().zip(paths.iter()).enumerate() {
            let pp = packs_dir.join(format!("pack-{i:06}.vcspack"));
            fs::write(&pp, bytes)?;
            written.push((lp.clone(), pp, bytes.len()));
        }
        let index_path = out_dir.join(PACK_INDEX_FILENAME);
        fs::write(&index_path, &index)?;
        Ok(WrittenPack {
            index_path,
            index_logical_path: format!("{prefix}/{PACK_INDEX_FILENAME}"),
            index_bytes: index.len(), packs: written, stats: self.stats(),
        })
    }
}

#[rustfmt::skip]
pub fn parse_index(data: &[u8]) -> Result<ParsedIndex> {
    if data.len() < PACK_INDEX_HEADER_BYTES {
        return Err(VcsError::new("index shorter than header"));
    }
    if data[..8] != PACK_INDEX_MAGIC[..] {
        return Err(VcsError::new("index magic mismatch"));
    }
    let version = read_u32(data, 8)?;
    if version != PACK_INDEX_VERSION {
        return Err(VcsError::new("unsupported index version"));
    }
    if read_u32(data, 12)? as usize != PACK_INDEX_HEADER_BYTES {
        return Err(VcsError::new("unsupported index header size"));
    }
    let flags = read_u32(data, 16)?;
    let entries_n = read_u32(data, 20)? as usize;
    let packs_n = read_u32(data, 24)? as usize;
    let sources_n = read_u32(data, 28)? as usize;
    let (po, eo) = (read_u32(data, 36)? as usize,
                    read_u32(data, 40)? as usize);
    if read_u32(data, 44)? as usize != data.len() {
        return Err(VcsError::new("index size mismatch"));
    }
    let mut sources = Vec::new();
    let mut pos = read_u32(data, 32)? as usize;
    for _ in 0..sources_n {
        sources.push(read_str(data, &mut pos, "source table")?);
    }
    let mut packs = Vec::new();
    pos = po;
    for _ in 0..packs_n {
        let logical_path = read_str(data, &mut pos, "pack table")?;
        let size = read_u32(data, pos)?;
        pos += 4;
        packs.push(PackRef { logical_path, size });
    }
    let mut entries = Vec::with_capacity(entries_n.min(4096));
    let mut prev: Option<[u8; 32]> = None;
    for i in 0..entries_n {
        let off = eo + i * PACK_INDEX_ENTRY_BYTES;
        if off + PACK_INDEX_ENTRY_BYTES > data.len() {
            return Err(VcsError::new("entry table truncated"));
        }
        let r = &data[off..off + PACK_INDEX_ENTRY_BYTES];
        let mut sha256 = [0u8; 32];
        sha256.copy_from_slice(&r[..32]);
        if prev.is_some_and(|p| sha256 <= p) {
            return Err(VcsError::new("entry digests not ascending"));
        }
        prev = Some(sha256);
        let u = |o| read_u32(r, o);
        let (offset, length, pack_id, source_id) =
            (u(32)?, u(36)?, u(40)?, u(44)?);
        let stage = stage_from_code(r[48])?;
        let profile = profile_from_code(r[49])?;
        let flags = read_u16(r, 50)?;
        entries.push(IndexEntry {
            sha256, offset, length, pack_id, source_id, stage, profile, flags,
        });
    }
    Ok(ParsedIndex { version, flags, sources, packs, entries })
}
