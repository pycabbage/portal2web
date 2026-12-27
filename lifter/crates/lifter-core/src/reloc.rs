//! Relocation application, PLT/GOT and external import resolution.

use std::collections::BTreeMap;

use crate::elf::{Elf32, Reloc};

pub const R_386_NONE: u32 = 0;
pub const R_386_32: u32 = 1;
pub const R_386_PC32: u32 = 2;
pub const R_386_COPY: u32 = 5;
pub const R_386_GLOB_DAT: u32 = 6;
pub const R_386_JMP_SLOT: u32 = 7;
pub const R_386_RELATIVE: u32 = 8;
pub const R_386_TLS_TPOFF: u32 = 14;
pub const R_386_TLS_IE: u32 = 15;
pub const R_386_TLS_GOTIE: u32 = 16;
pub const R_386_TLS_LE: u32 = 17;
pub const R_386_TLS_GD: u32 = 18;
pub const R_386_TLS_LDM: u32 = 19;
pub const R_386_TLS_GD_32: u32 = 20;
pub const R_386_TLS_GD_PUSH: u32 = 21;
pub const R_386_TLS_GD_CALL: u32 = 22;
pub const R_386_TLS_GD_POP: u32 = 23;
pub const R_386_TLS_LDM_32: u32 = 24;
pub const R_386_TLS_LDM_PUSH: u32 = 25;
pub const R_386_TLS_LDM_CALL: u32 = 26;
pub const R_386_TLS_LDM_POP: u32 = 27;
pub const R_386_TLS_LDO_32: u32 = 28;
pub const R_386_TLS_IE_32: u32 = 29;
pub const R_386_TLS_LE_32: u32 = 30;
pub const R_386_TLS_DTPMOD32: u32 = 35;
pub const R_386_TLS_DTPOFF32: u32 = 36;
pub const R_386_TLS_TPOFF32: u32 = 37;

/// Per-module TLS layout used for synthetic static TLS (TP-relative, negative
/// offsets in the i386 variant-II convention: TP sits after the module block).
#[derive(Debug, Clone)]
pub struct TlsModuleLayout {
    pub module_id: u32,
    pub tp_offset: i32,
    pub tdata_ptr: u32,
    pub tdata_size: u32,
    pub tbss_size: u32,
    pub tls_align: u32,
    pub tdata: Vec<u8>,
    /// Cross-module TLS symbol bindings: name -> (module_id, block_offset).
    /// Used for undefined STT_TLS symbols such as g_nThreadID.
    pub symbol_bindings: BTreeMap<String, (u32, u32)>,
    /// Optional per-symbol TP offsets for cross-module TLS bindings. When a
    /// bound symbol lives in another TLS module its TPOFF/LE/IE displacement
    /// must use that module's tp_offset rather than this module's. Missing
    /// entries fall back to this layout's tp_offset (legacy single-ELF).
    pub symbol_tp_offsets: BTreeMap<String, i32>,
}

impl TlsModuleLayout {
    pub fn from_elf(
        elf: &Elf32,
        base: u32,
        module_id: Option<u32>,
        tp_offset: Option<i32>,
    ) -> Option<Self> {
        let t = elf.tls.as_ref()?;
        let align = t.align.max(4);
        let aligned_size = (t.memsz + align - 1) & !(align - 1);
        let tp_offset = tp_offset.unwrap_or(-(aligned_size as i32));
        Some(Self {
            module_id: module_id.unwrap_or(1),
            tp_offset,
            tdata_ptr: base.wrapping_add(t.vaddr),
            tdata_size: t.filesz,
            tbss_size: t.memsz.saturating_sub(t.filesz),
            tls_align: t.align.max(1),
            tdata: t.tdata.clone(),
            symbol_bindings: BTreeMap::new(),
            symbol_tp_offsets: BTreeMap::new(),
        })
    }
    pub fn is_tls_reloc(r_type: u32) -> bool {
        matches!(
            r_type,
            R_386_TLS_TPOFF
                | R_386_TLS_IE
                | R_386_TLS_GOTIE
                | R_386_TLS_LE
                | R_386_TLS_GD
                | R_386_TLS_LDM
                | R_386_TLS_GD_32
                | R_386_TLS_GD_PUSH
                | R_386_TLS_GD_CALL
                | R_386_TLS_GD_POP
                | R_386_TLS_LDM_32
                | R_386_TLS_LDM_PUSH
                | R_386_TLS_LDM_CALL
                | R_386_TLS_LDM_POP
                | R_386_TLS_LDO_32
                | R_386_TLS_IE_32
                | R_386_TLS_LE_32
                | R_386_TLS_DTPMOD32
                | R_386_TLS_DTPOFF32
                | R_386_TLS_TPOFF32
        )
    }
}

#[derive(Debug, Clone)]
pub struct ImportFn {
    pub name: String,
    pub stub_addr: u32,
}

#[derive(Debug, Clone)]
pub struct ImportData {
    pub name: String,
    pub addr: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Target {
    Internal(u32),
    ImportFn(usize),
    ImportData(usize),
}

#[derive(Debug, Clone)]
pub struct ModuleMeta {
    pub path: String,
    pub name: String,
    pub load_base: u32,
    /// Offset of this module's load base within the emitted memory image slice.
    pub image_offset: u32,
    pub image_size: u32,
    pub image_end: u32,
    pub tls_module_id: Option<u32>,
    /// Loaded absolute addresses from this module's .init_array.
    pub ctors: Vec<u32>,
}

#[derive(Debug, Clone)]
pub struct CtorEntry {
    pub module: usize,
    pub module_name: String,
    /// Loaded absolute constructor address.
    pub addr: u32,
    /// Module-local constructor offset.
    pub local_addr: u32,
}

#[derive(Debug, Clone)]
pub struct LoadedImage {
    pub base: u32,
    /// Base added to IR function/block address values to form a loaded
    /// address. Single-ELF has addr_base == base (IR addresses are local);
    /// multi-ELF linked images use addr_base == 0 with absolute IR addresses.
    pub addr_base: u32,
    pub memory_image: Vec<u8>,
    pub image_end: u32,
    pub synth_base: u32,
    pub data_base: u32,
    pub imports: Vec<ImportFn>,
    pub import_data: Vec<ImportData>,
    pub plt_targets: BTreeMap<u32, Target>,
    pub got_slots: BTreeMap<u32, Target>,
    pub applied: BTreeMap<u32, usize>,
    pub textrel_count: usize,
    pub unresolved: Vec<String>,
    pub tls: Option<TlsModuleLayout>,
    pub modules: Vec<ModuleMeta>,
    pub ctors: Vec<CtorEntry>,
}

fn rd32_at(b: &[u8], off: usize) -> Option<u32> {
    b.get(off..off + 4)
        .map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}
fn wr32_at(b: &mut [u8], off: usize, v: u32) {
    if let Some(s) = b.get_mut(off..off + 4) {
        s.copy_from_slice(&v.to_le_bytes());
    }
}
fn align_up(v: u32, a: u32) -> u32 {
    (v + a - 1) & !(a - 1)
}

impl LoadedImage {
    /// Applies SHT_REL/RELA relocations for a load base and allocates synthetic
    /// import addresses for undefined function/data symbols.
    /// TEXTREL policy: R_386_RELATIVE/R_386_32 words in executable sections are
    /// rewritten statically in the lifted image (no runtime mprotect needed).
    pub fn load(elf: &Elf32, base: u32) -> Result<Self, String> {
        let tls = TlsModuleLayout::from_elf(elf, base, None, None);
        Self::load_with_tls(elf, base, tls)
    }

    pub fn load_with_tls(
        elf: &Elf32,
        base: u32,
        tls: Option<TlsModuleLayout>,
    ) -> Result<Self, String> {
        let image_end = elf.image_end;
        let (tls_module_id, tp_offset) = tls
            .as_ref()
            .map(|t| (t.module_id, t.tp_offset))
            .unwrap_or((1, 0));
        let synth_base = align_up(base.saturating_add(image_end), 0x1000);
        let data_base = synth_base + 0x10000;
        let mut imports: Vec<ImportFn> = Vec::new();
        let mut import_data: Vec<ImportData> = Vec::new();
        let mut fn_idx: BTreeMap<String, usize> = BTreeMap::new();
        let mut data_idx: BTreeMap<String, usize> = BTreeMap::new();

        // Pass 1: assign synthetic addresses for undefined symbols.
        for r in &elf.relocs {
            if r.sym_shndx == 0 && !r.sym_name.is_empty() {
                if r.is_undefined_func() {
                    if !fn_idx.contains_key(&r.sym_name) {
                        let idx = imports.len();
                        let stub_addr = synth_base + (idx as u32) * 64;
                        fn_idx.insert(r.sym_name.clone(), idx);
                        imports.push(ImportFn {
                            name: r.sym_name.clone(),
                            stub_addr,
                        });
                    }
                } else if r.is_undefined_data() && !data_idx.contains_key(&r.sym_name) {
                    let idx = import_data.len();
                    let addr = data_base + (idx as u32) * 4;
                    data_idx.insert(r.sym_name.clone(), idx);
                    import_data.push(ImportData {
                        name: r.sym_name.clone(),
                        addr,
                    });
                }
            }
        }

        let mut memory_image = vec![0u8; base as usize + image_end as usize];
        memory_image[base as usize..].copy_from_slice(&elf.image);

        let mut applied: BTreeMap<u32, usize> = BTreeMap::new();
        let mut got_slots = BTreeMap::new();
        let mut textrel_count = 0usize;
        let mut unresolved = Vec::new();

        let resolve = |r: &Reloc| -> Option<u32> {
            if r.r_type == R_386_RELATIVE {
                return Some(0);
            }
            if r.sym_name.is_empty() {
                return Some(0);
            }
            if r.sym_shndx != 0 {
                return Some(r.sym_value.wrapping_add(base));
            }
            if r.is_undefined_func() {
                return fn_idx.get(&r.sym_name).map(|i| imports[*i].stub_addr);
            }
            if r.is_undefined_data() {
                return data_idx.get(&r.sym_name).map(|i| import_data[*i].addr);
            }
            None
        };

        for r in &elf.relocs {
            let off = base.wrapping_add(r.offset) as usize;
            let in_image = off + 4 <= memory_image.len();
            let addend = match r.addend {
                Some(a) => a as u32,
                None => rd32_at(&memory_image, off).unwrap_or(0),
            };
            let s_opt = resolve(r);
            let p = r.offset.wrapping_add(base);
            let s = s_opt.unwrap_or(0);
            let tls_sym_off = if r.sym_type == 6 { r.sym_value } else { 0 };
            // Resolve undefined STT_TLS symbols via explicit bindings; g_nThreadID
            // is defined by libtier0 at TLS offset 8 (measured in all 39 .so).
            let binding = if r.sym_name.is_empty() {
                None
            } else {
                tls.as_ref()
                    .and_then(|t| t.symbol_bindings.get(&r.sym_name).copied())
            };
            let binding_tp = if r.sym_name.is_empty() {
                tp_offset
            } else {
                tls.as_ref()
                    .and_then(|t| t.symbol_tp_offsets.get(&r.sym_name).copied())
                    .unwrap_or(tp_offset)
            };
            let (tls_mod, tls_off) = if let Some(b) = binding {
                b
            } else if r.sym_type == 6 && r.sym_shndx != 0 {
                (tls_module_id, tls_sym_off)
            } else if r.sym_type == 6 && r.sym_name == "g_nThreadID" {
                (tls_module_id, 8)
            } else {
                (tls_module_id, tls_sym_off)
            };
            let tls_marker = matches!(
                r.r_type,
                R_386_TLS_GD
                    | R_386_TLS_LDM
                    | R_386_TLS_GD_PUSH
                    | R_386_TLS_GD_CALL
                    | R_386_TLS_GD_POP
                    | R_386_TLS_LDM_PUSH
                    | R_386_TLS_LDM_CALL
                    | R_386_TLS_LDM_POP
            );
            let val = match r.r_type {
                R_386_32 => Some(s.wrapping_add(addend)),
                R_386_PC32 => Some(s.wrapping_add(addend).wrapping_sub(p)),
                R_386_GLOB_DAT | R_386_JMP_SLOT => Some(s),
                R_386_RELATIVE => Some(addend.wrapping_add(base)),
                R_386_TLS_TPOFF | R_386_TLS_TPOFF32 | R_386_TLS_LE | R_386_TLS_LE_32
                | R_386_TLS_IE | R_386_TLS_GOTIE | R_386_TLS_IE_32 => Some(
                    (binding_tp as u32)
                        .wrapping_add(tls_off)
                        .wrapping_add(addend),
                ),
                R_386_TLS_DTPMOD32 => Some(tls_mod),
                R_386_TLS_DTPOFF32 | R_386_TLS_LDO_32 | R_386_TLS_GD_32 | R_386_TLS_LDM_32 => {
                    Some(tls_off.wrapping_add(addend))
                }
                R_386_TLS_GD | R_386_TLS_LDM | R_386_TLS_GD_PUSH | R_386_TLS_GD_CALL
                | R_386_TLS_GD_POP | R_386_TLS_LDM_PUSH | R_386_TLS_LDM_CALL
                | R_386_TLS_LDM_POP => Some(0),
                _ => None,
            };
            if let Some(v) = val {
                if in_image && !tls_marker {
                    wr32_at(&mut memory_image, off, v);
                }
                *applied.entry(r.r_type).or_insert(0) += 1;
            } else if tls_marker {
                *applied.entry(r.r_type).or_insert(0) += 1;
            } else if TlsModuleLayout::is_tls_reloc(r.r_type) {
                unresolved.push(format!(
                    "TLS reloc {} at {:#x} ({})",
                    r.r_type, r.offset, r.target_name
                ));
            }
            // Dynamic relocation sections use sh_info=0; determine the
            // relocated section by address to count TEXTREL (executable) words.
            let in_exec = elf.sections.iter().any(|s| {
                s.addr != 0
                    && (s.flags & 4) != 0
                    && r.offset >= s.addr
                    && r.offset < s.addr.saturating_add(s.size)
            });
            if in_exec {
                textrel_count += 1;
            }
            // Remember GOT-like slots for lifting call [got] / function pointers.
            if matches!(
                r.r_type,
                R_386_GLOB_DAT | R_386_JMP_SLOT | R_386_RELATIVE | R_386_32
            ) {
                let target = if !r.sym_name.is_empty() && r.sym_shndx != 0 && r.sym_type == 2 {
                    Some(Target::Internal(r.sym_value))
                } else if r.is_undefined_func() {
                    fn_idx.get(&r.sym_name).map(|i| Target::ImportFn(*i))
                } else if r.is_undefined_data() {
                    data_idx.get(&r.sym_name).map(|i| Target::ImportData(*i))
                } else if r.r_type == R_386_RELATIVE {
                    Some(Target::Internal(addend))
                } else {
                    None
                };
                if let Some(t) = target {
                    got_slots.insert(r.offset, t);
                }
            }
        }

        let mut plt_targets = BTreeMap::new();
        let got_plt_base = elf
            .section(".got.plt")
            .or_else(|| elf.section(".got"))
            .map(|s| s.addr)
            .unwrap_or(0);
        for sec in &elf.sections {
            if !sec.name.starts_with(".plt") {
                continue;
            }
            let start = sec.addr as usize;
            let end = start + sec.size as usize;
            let Some(bytes) = elf.image.get(start..end) else {
                continue;
            };
            for i in 0..bytes.len().saturating_sub(5) {
                // ff 25 disp32: jmp *disp32 (absolute GOT slot)
                // ff a3 disp32: jmp *disp32(%ebx) (PIC .got.plt-relative, ebx = GOT base)
                let got = if bytes[i] == 0xff && bytes[i + 1] == 0x25 {
                    Some(u32::from_le_bytes([
                        bytes[i + 2],
                        bytes[i + 3],
                        bytes[i + 4],
                        bytes[i + 5],
                    ]))
                } else if bytes[i] == 0xff && bytes[i + 1] == 0xa3 {
                    let disp = i32::from_le_bytes([
                        bytes[i + 2],
                        bytes[i + 3],
                        bytes[i + 4],
                        bytes[i + 5],
                    ]);
                    Some(got_plt_base.wrapping_add(disp as u32))
                } else {
                    None
                };
                if let Some(got) = got {
                    if let Some(t) = got_slots.get(&got) {
                        plt_targets.insert(sec.addr + i as u32, *t);
                    }
                }
            }
        }

        let synth_end = {
            let a = synth_base + (imports.len() as u32) * 64;
            let b = data_base + (import_data.len() as u32) * 4;
            a.max(b).max(data_base + 4)
        };
        let _ = synth_end;
        let modules = vec![ModuleMeta {
            path: String::new(),
            name: "primary".into(),
            load_base: base,
            image_offset: 0,
            image_size: image_end,
            image_end,
            tls_module_id: tls.as_ref().map(|t| t.module_id),
            ctors: Vec::new(),
        }];
        Ok(LoadedImage {
            base,
            addr_base: base,
            memory_image,
            image_end,
            synth_base,
            data_base,
            imports,
            import_data,
            plt_targets,
            got_slots,
            applied,
            textrel_count,
            unresolved,
            tls,
            modules,
            ctors: Vec::new(),
        })
    }

    /// Resolve a direct call target (link address or based stub address) to an import.
    pub fn find_import_stub(&self, target: u32) -> Option<usize> {
        self.imports.iter().position(|i| {
            i.stub_addr == target
                || i.stub_addr.wrapping_sub(self.base) == target
                || i.stub_addr.wrapping_sub(self.addr_base) == target
        })
    }

    pub fn default_init_flag_addr(&self) -> u32 {
        align_up(
            self.data_base
                .saturating_add((self.import_data.len() as u32 + 16) * 4),
            16,
        )
    }

    pub fn memory_pages(&self) -> u64 {
        let used = self
            .data_base
            .saturating_add((self.import_data.len() as u32 + 16) * 4);
        // At least 4 MiB so tests can place a stack above the image.
        let min_bytes = used.max(0x40_0000);
        ((min_bytes as u64 + 0xffff) / 0x10000).max(1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tls_reloc_numbers_match_i386_abi() {
        assert_eq!(
            (R_386_TLS_TPOFF, R_386_TLS_IE, R_386_TLS_GOTIE),
            (14, 15, 16)
        );
        assert_eq!((R_386_TLS_LE, R_386_TLS_GD, R_386_TLS_LDM), (17, 18, 19));
        assert_eq!(
            (R_386_TLS_DTPMOD32, R_386_TLS_DTPOFF32, R_386_TLS_TPOFF32),
            (35, 36, 37)
        );
    }
}
