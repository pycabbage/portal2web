//! Aggregate inventory over the VCS corpus.

use crate::bytecode::{decode_bytecode, opcode_name, Profile};
use crate::container::parse_vcs;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Default, Serialize)]
pub struct ProfileInventory {
    pub files: u32,
    pub subblobs: u64,
    pub instructions: u64,
    pub max_instructions: usize,
    pub flow_subblobs: u64,
    pub relative_operands: u64,
    pub ctabs: u64,
    pub max_ctab_constants: usize,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct OpcodeInventory {
    pub opcode: u16,
    pub name: String,
    pub total: u64,
    pub by_profile: BTreeMap<String, u64>,
    pub supported: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct CtabInventory {
    pub total_ctabs: u64,
    pub total_constants: u64,
    pub regset_counts: BTreeMap<String, u64>,
    pub max_register_index: BTreeMap<String, u32>,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct Inventory {
    pub root: String,
    pub files: u64,
    pub v6_files: u64,
    pub v4_files: u64,
    pub subblobs: u64,
    pub v6_subblobs: u64,
    pub v4_subblobs: u64,
    pub instructions: u64,
    pub v6_instructions: u64,
    pub v4_instructions: u64,
    pub lzma_blocks: u64,
    pub lzma_decompressed_bytes: u64,
    pub profiles: BTreeMap<String, ProfileInventory>,
    pub opcodes: BTreeMap<String, OpcodeInventory>,
    pub supported_opcode_kinds: Vec<String>,
    pub unsupported_known_opcodes: Vec<UnsupportedKnownOpcode>,
    pub ctab: CtabInventory,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct UnsupportedKnownOpcode {
    pub opcode: u16,
    pub name: String,
}

fn collect_vcs_files(dir: &Path, out: &mut Vec<PathBuf>) -> Result<(), String> {
    let entries = fs::read_dir(dir).map_err(|e| format!("read_dir {}: {e}", dir.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("read_dir entry {}: {e}", dir.display()))?;
        let path = entry.path();
        if path.is_dir() {
            collect_vcs_files(&path, out)?;
        } else if path.extension().and_then(|s| s.to_str()) == Some("vcs") {
            out.push(path);
        }
    }
    Ok(())
}

/// Parse and decode all VCS files below `root` (typically platform/shaders).
pub fn analyze_directory(root: &Path) -> Result<Inventory, String> {
    let mut files = Vec::new();
    collect_vcs_files(root, &mut files)?;
    files.sort();
    let mut inv = Inventory {
        root: root.display().to_string(),
        supported_opcode_kinds: crate::wgsl::SUPPORTED_OPCODES
            .iter()
            .map(|(_, n)| (*n).to_string())
            .collect(),
        unsupported_known_opcodes: crate::wgsl::unsupported_opcode_list()
            .into_iter()
            .map(|(opcode, name)| UnsupportedKnownOpcode {
                opcode,
                name: name.to_string(),
            })
            .collect(),
        ..Default::default()
    };
    for path in files {
        analyze_file(&path, &mut inv);
    }
    Ok(inv)
}

fn analyze_file(path: &Path, inv: &mut Inventory) {
    let rel = path
        .strip_prefix(&inv.root)
        .unwrap_or(path)
        .display()
        .to_string();
    let data = match fs::read(path) {
        Ok(d) => d,
        Err(e) => {
            inv.errors.push(format!("{rel}: read error: {e}"));
            return;
        }
    };
    let vcs = match parse_vcs(&data) {
        Ok(v) => v,
        Err(e) => {
            inv.errors.push(format!("{rel}: container: {e}"));
            return;
        }
    };
    inv.files += 1;
    let is_v6 = vcs.header.version == 6;
    if is_v6 {
        inv.v6_files += 1;
    } else if vcs.header.version == 4 {
        inv.v4_files += 1;
    }
    inv.lzma_blocks += vcs.lzma_blocks;
    inv.lzma_decompressed_bytes += vcs.decompressed_bytes;
    let mut seen_profiles: BTreeSet<Profile> = BTreeSet::new();
    for stream in &vcs.streams {
        for blob in &stream.blobs {
            let shader = match decode_bytecode(&blob.bytecode) {
                Ok(s) => s,
                Err(e) => {
                    inv.errors.push(format!(
                        "{rel} static={} dynamic={}: decode: {e}",
                        stream.static_combo_id, blob.dynamic_combo_id
                    ));
                    continue;
                }
            };
            inv.subblobs += 1;
            if is_v6 {
                inv.v6_subblobs += 1;
            } else {
                inv.v4_subblobs += 1;
            }
            inv.instructions += shader.instructions.len() as u64;
            if is_v6 {
                inv.v6_instructions += shader.instructions.len() as u64;
            } else {
                inv.v4_instructions += shader.instructions.len() as u64;
            }
            let prof = shader.profile;
            let prof_name = prof.name().to_string();
            if seen_profiles.insert(prof) {
                inv.profiles.entry(prof_name.clone()).or_default().files += 1;
            }
            let p = inv.profiles.entry(prof_name.clone()).or_default();
            p.subblobs += 1;
            p.instructions += shader.instructions.len() as u64;
            p.max_instructions = p.max_instructions.max(shader.instructions.len());
            let has_flow = shader.instructions.iter().any(|i| {
                matches!(
                    i.opcode,
                    27 | 28 | 38 | 39 | 40 | 41 | 42 | 43 | 44 | 45 | 96
                )
            });
            if has_flow {
                p.flow_subblobs += 1;
            }
            for inst in &shader.instructions {
                if inst.operands.iter().any(|o| o.is_relative()) {
                    p.relative_operands += 1;
                }
                let name = opcode_name(inst.opcode);
                let entry = inv.opcodes.entry(name.to_string()).or_insert_with(|| OpcodeInventory {
                    opcode: inst.opcode,
                    name: name.to_string(),
                    supported: crate::wgsl::opcode_supported(inst.opcode),
                    ..Default::default()
                });
                entry.total += 1;
                *entry.by_profile.entry(prof_name.clone()).or_default() += 1;
            }
            if is_v6 && shader.ctabs.is_empty() {
                inv.errors.push(format!(
                    "{rel} static={} dynamic={}: missing CTAB",
                    stream.static_combo_id, blob.dynamic_combo_id
                ));
            }
            for ctab in &shader.ctabs {
                p.ctabs += 1;
                p.max_ctab_constants = p.max_ctab_constants.max(ctab.constants.len());
                inv.ctab.total_ctabs += 1;
                inv.ctab.total_constants += ctab.constants.len() as u64;
                for c in &ctab.constants {
                    let set_name = c.register_set_name().to_string();
                    *inv.ctab.regset_counts.entry(set_name.clone()).or_default() += 1;
                    let e = inv.ctab.max_register_index.entry(set_name).or_default();
                    *e = (*e).max(c.register_end());
                }
            }
        }
    }
}
