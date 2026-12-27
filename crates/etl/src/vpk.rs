use crate::{hex, ioe, le16, le32};
use regex::Regex;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

const SIG: u32 = 0x55aa1234;

#[derive(Debug, Clone)]
pub struct VpkEntry {
    pub path: String,
    pub crc32: u32,
    pub preload: Vec<u8>,
    pub archive_index: u16,
    pub offset: u32,
    pub length: u32,
}

#[derive(Debug)]
pub struct VpkDir {
    pub version: u32,
    pub tree_size: u32,
    pub file_data_offset: usize,
    pub file_data_size: usize,
    pub dir_vpk: PathBuf,
    pub archive_prefix: String,
    pub entries: Vec<VpkEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetEntry {
    pub logical_path: String,
    pub key: String,
    pub size: u64,
    pub sha256: String,
    pub priority: String,
}

pub struct ExtractOptions {
    pub out_dir: PathBuf,
    pub filters: Vec<Regex>,
    pub critical: Vec<Regex>,
}

fn valid_path(p: &str) -> bool {
    !p.is_empty()
        && !p.starts_with('/')
        && !p.contains(['\\', '\0'])
        && p.split('/').all(|s| s != "" && s != "." && s != "..")
}

fn cstr(tree: &[u8], pos: &mut usize) -> Result<String, String> {
    let rest = tree.get(*pos..).ok_or("tree cursor past end")?;
    let end = rest.iter().position(|&b| b == 0);
    let end = end.ok_or("unterminated tree string")?;
    let s = std::str::from_utf8(&rest[..end]);
    let s = s.map_err(|e| format!("non-UTF8 tree string: {e}"))?;
    *pos += end + 1;
    Ok(s.to_string())
}

fn parse_dir(bytes: &[u8], p: &Path, prefix: &str) -> Result<VpkDir, String> {
    if bytes.len() < 12 || le32(bytes, 0)? != SIG {
        return Err("bad VPK signature".into());
    }
    let version = le32(bytes, 4)?;
    let (hlen, tree_size, data_size) = match version {
        1 => (12usize, le32(bytes, 8)?, 0usize),
        2 if bytes.len() >= 28 => {
            (28usize, le32(bytes, 8)?, le32(bytes, 12)? as usize)
        }
        2 => return Err("truncated VPK v2 header".into()),
        _ => return Err(format!("unsupported VPK version {version}")),
    };
    let tree_end = hlen.checked_add(tree_size as usize);
    let tree_end = tree_end.ok_or("tree size overflow")?;
    let tree = bytes.get(hlen..tree_end).ok_or("VPK tree past EOF")?;
    let file_data_offset = tree_end;
    let data_end = file_data_offset.checked_add(data_size);
    if data_end.ok_or("data overflow")? > bytes.len() {
        return Err("VPK file data past EOF".into());
    }
    let (mut pos, mut entries) = (0usize, Vec::new());
    let mut seen: HashSet<String> = HashSet::new();
    loop {
        let ext = cstr(tree, &mut pos)?;
        if ext.is_empty() {
            break;
        }
        loop {
            let dir = cstr(tree, &mut pos)?;
            if dir.is_empty() {
                break;
            }
            loop {
                let name = cstr(tree, &mut pos)?;
                if name.is_empty() {
                    break;
                }
                if pos + 18 > tree.len() {
                    return Err("truncated VPK entry".into());
                }
                let crc32 = le32(tree, pos)?;
                let preload_len = le16(tree, pos + 4)? as usize;
                let archive_index = le16(tree, pos + 6)?;
                let offset = le32(tree, pos + 8)?;
                let length = le32(tree, pos + 12)?;
                let term = le16(tree, pos + 16)?;
                if term != 0xffff {
                    return Err(format!("bad VPK terminator 0x{term:04x}"));
                }
                pos += 18;
                let end = pos + preload_len;
                let preload = tree.get(pos..end).ok_or("preload past tree")?;
                let preload = preload.to_vec();
                pos = end;
                let path = format!("{dir}/{name}.{ext}");
                if !valid_path(&path) {
                    return Err(format!("unsafe VPK path {path:?}"));
                }
                if !seen.insert(path.to_ascii_lowercase()) {
                    return Err(format!("duplicate VPK path {path}"));
                }
                entries.push(VpkEntry {
                    path,
                    crc32,
                    preload,
                    archive_index,
                    offset,
                    length,
                });
            }
        }
    }
    if pos != tree.len() {
        return Err(format!("VPK tree trailing bytes {}", tree.len() - pos));
    }
    Ok(VpkDir {
        version,
        tree_size,
        file_data_offset,
        file_data_size: data_size,
        dir_vpk: p.to_path_buf(),
        archive_prefix: prefix.to_string(),
        entries,
    })
}

impl VpkDir {
    pub fn open(input: &Path) -> Result<Self, String> {
        let dir_vpk = if input.is_dir() {
            let p = input.join("pak01_dir.vpk");
            if !p.is_file() {
                return Err(format!("no pak01_dir.vpk in {}", input.display()));
            }
            p
        } else {
            input.to_path_buf()
        };
        let fname = dir_vpk.file_name().and_then(|s| s.to_str());
        let fname = fname.ok_or("bad VPK file name")?;
        let prefix = fname.strip_suffix("_dir.vpk");
        let prefix = prefix.ok_or("input must be *_dir.vpk")?;
        let bytes = ioe(fs::read(&dir_vpk))?;
        parse_dir(&bytes, &dir_vpk, prefix)
    }

    pub fn entry(&self, path: &str) -> Option<&VpkEntry> {
        self.entries.iter().find(|e| e.path == path)
    }

    fn archive_path(&self, index: u16) -> PathBuf {
        let name = format!("{}_{:03}.vpk", self.archive_prefix, index);
        self.dir_vpk.with_file_name(name)
    }
}

fn stream_file<F: FnMut(&[u8]) -> Result<(), String>>(
    f: &mut File,
    mut left: u64,
    buf: &mut [u8],
    sink: &mut F,
) -> Result<(), String> {
    while left > 0 {
        let n = left.min(buf.len() as u64) as usize;
        ioe(f.read_exact(&mut buf[..n]))?;
        sink(&buf[..n])?;
        left -= n as u64;
    }
    Ok(())
}

pub fn copy_entry<F>(
    dir: &VpkDir,
    entry: &VpkEntry,
    mut sink: F,
) -> Result<u64, String>
where
    F: FnMut(&[u8]) -> Result<(), String>,
{
    let mut crc = crc32fast::Hasher::new();
    let mut total = 0u64;
    let mut emit = |b: &[u8]| -> Result<(), String> {
        crc.update(b);
        sink(b)?;
        total += b.len() as u64;
        Ok(())
    };
    if !entry.preload.is_empty() {
        emit(&entry.preload)?;
    }
    if entry.length > 0 {
        let (len, off) = (entry.length as u64, entry.offset as u64);
        let mut buf = vec![0u8; 64 * 1024];
        if entry.archive_index == 0x7fff {
            let start = dir.file_data_offset as u64 + off;
            if off + len > dir.file_data_size as u64 {
                return Err(format!("{}: internal data OOB", entry.path));
            }
            let mut f = ioe(File::open(&dir.dir_vpk))?;
            ioe(f.seek(SeekFrom::Start(start)))?;
            stream_file(&mut f, len, &mut buf, &mut emit)?;
        } else {
            let path = dir.archive_path(entry.archive_index);
            let mut f = ioe(File::open(&path))?;
            ioe(f.seek(SeekFrom::Start(off)))?;
            stream_file(&mut f, len, &mut buf, &mut emit)?;
        }
    }
    let got = crc.finalize();
    if got != entry.crc32 {
        let exp = entry.crc32;
        return Err(format!("{}: CRC {got:08x}!={exp:08x}", entry.path));
    }
    Ok(total)
}

pub fn extract_vpk(
    dir: &VpkDir,
    opts: &ExtractOptions,
) -> Result<Vec<AssetEntry>, String> {
    let mut selected: Vec<&VpkEntry> = dir
        .entries
        .iter()
        .filter(|e| {
            opts.filters.is_empty()
                || opts.filters.iter().any(|r| r.is_match(&e.path))
        })
        .collect();
    selected.sort_by(|a, b| a.path.cmp(&b.path));
    ioe(fs::create_dir_all(&opts.out_dir))?;
    let mut assets = Vec::with_capacity(selected.len());
    for entry in selected {
        let dst = opts.out_dir.join(&entry.path);
        if let Some(parent) = dst.parent() {
            ioe(fs::create_dir_all(parent))?;
        }
        let base = dst.file_name().and_then(|s| s.to_str()).unwrap_or("asset");
        let tmp = dst.with_file_name(format!(".{base}.etl-tmp"));
        let mut sha = Sha256::new();
        let file = File::create(&tmp).map_err(|e| e.to_string())?;
        let mut writer = BufWriter::new(file);
        let size = copy_entry(dir, entry, |buf| {
            sha.update(buf);
            ioe(writer.write_all(buf))
        })?;
        ioe(writer.flush())?;
        drop(writer);
        ioe(fs::rename(&tmp, &dst))?;
        let sha256 = hex(&sha.finalize());
        let critical = opts.critical.iter().any(|r| r.is_match(&entry.path));
        let priority = if critical { "critical" } else { "background" };
        assets.push(AssetEntry {
            logical_path: entry.path.clone(),
            key: format!("assets/{sha256}"),
            size,
            sha256,
            priority: priority.to_string(),
        });
    }
    Ok(assets)
}

pub fn write_manifest(
    out_dir: &Path,
    release: &str,
    assets: Vec<AssetEntry>,
) -> Result<PathBuf, String> {
    let path = out_dir.join("etl-manifest.json");
    let m = serde_json::json!({
        "schemaVersion": 1,
        "release": release,
        "wasm": [],
        "assets": assets,
    });
    let file = File::create(&path).map_err(|e| e.to_string())?;
    serde_json::to_writer_pretty(BufWriter::new(file), &m)
        .map_err(|e| e.to_string())?;
    Ok(path)
}
