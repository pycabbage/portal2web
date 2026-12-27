//! Multi-ELF32 linked load model (M3a): disjoint load bases, cross-module
//! symbol/relocation resolution, TLS module bindings, .init_array discovery
//! and linked-program lifting.

use std::collections::{BTreeMap, VecDeque};

use crate::eh_frame::{self, Fde};
use crate::elf::Elf32;
use crate::ir::{DecodedInsn, FunctionIR, Op, Program, Term, TrapInfo};
use crate::lift::{LiftCtx, LiftOne};
use crate::reloc::*;
use crate::wasm::ExternRange;

const SHN_ABS: u16 = 0xfff1;
const STT_FUNC: u8 = 2;
const STT_TLS: u8 = 6;
const STB_WEAK: u8 = 2;
const STB_GLOBAL: u8 = 1;

/// One ELF module input for the multi-ELF linker.
#[derive(Debug, Clone)]
pub struct LinkInput {
    pub path: String,
    pub name: String,
    pub elf: Elf32,
    /// Explicit load base; when None the linker auto-assigns a disjoint
    /// 64KiB-aligned base >= 0x01000000.
    pub base: Option<u32>,
    pub tls_module_id: Option<u32>,
    pub tls_tp_offset: Option<i32>,
    /// Explicit TLS symbol bindings (name -> module_id, block offset).
    pub tls_symbols: Vec<(String, u32, u32)>,
}

impl LinkInput {
    pub fn new(path: impl Into<String>, name: impl Into<String>, elf: Elf32) -> Self {
        Self {
            path: path.into(),
            name: name.into(),
            elf,
            base: None,
            tls_module_id: None,
            tls_tp_offset: None,
            tls_symbols: Vec::new(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct SymbolDef {
    pub name: String,
    pub module: usize,
    pub module_name: String,
    pub local_addr: u32,
    /// Loaded absolute address (base + st_value; SHN_ABS uses st_value).
    pub addr: u32,
    pub size: u32,
    pub sym_type: u8,
    pub bind: u8,
    pub tls_module_id: Option<u32>,
    pub tls_offset: Option<u32>,
    pub tls_tp_offset: Option<i32>,
}

impl SymbolDef {
    pub fn is_func(&self) -> bool {
        self.sym_type == STT_FUNC || self.sym_type == 10
    }
    pub fn is_tls(&self) -> bool {
        self.sym_type == STT_TLS
    }
}

#[derive(Debug, Clone)]
pub struct LinkedModule {
    pub path: String,
    pub name: String,
    pub elf: Elf32,
    pub base: u32,
    pub image_offset: u32,
    pub image_size: u32,
    pub image_end: u32,
    pub tls: Option<TlsModuleLayout>,
    pub tls_module_id: Option<u32>,
    /// Loaded absolute constructor addresses (module .init_array order).
    pub ctors: Vec<u32>,
    pub applied: BTreeMap<u32, usize>,
    pub textrel_count: usize,
    pub unresolved: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct LinkedImage {
    /// Combined image passed to the wasm emitter. base is the combined host
    /// memory image offset (lowest module base), addr_base is 0 because lifted
    /// IR addresses are loaded absolute addresses.
    pub loaded: LoadedImage,
    pub modules: Vec<LinkedModule>,
    pub symbols: BTreeMap<String, SymbolDef>,
    pub image_base: u32,
    pub image_end: u32,
    pub primary_base: u32,
}

#[derive(Debug, Clone)]
pub struct LinkRoot {
    pub module: usize,
    pub module_name: String,
    pub local_addr: u32,
    pub loaded_addr: u32,
    pub name: String,
}

/// Global context used by LiftCtx while lifting across linked modules.
#[derive(Debug, Clone)]
pub struct LinkedLiftInfo {
    /// Absolute function start -> (module index, module-local start).
    pub func_starts: BTreeMap<u32, (usize, u32)>,
    /// Absolute PLT address -> resolved target (Internal addresses are absolute).
    pub plt_targets: BTreeMap<u32, Target>,
    /// Absolute host import stub address -> global import index.
    pub import_stubs: BTreeMap<u32, usize>,
}

fn align_up(v: u32, a: u32) -> u32 {
    v.saturating_add(a - 1) & !(a - 1)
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

fn norm_name(name: &str) -> &str {
    name.split('@').next().unwrap_or(name)
}

fn ranges_overlap(a: (u32, u32), b: (u32, u32)) -> bool {
    a.0 < b.1 && b.0 < a.1
}

fn parse_linked_bases(inputs: &[LinkInput]) -> Result<Vec<u32>, String> {
    let mut bases = vec![0u32; inputs.len()];
    let mut used: Vec<(u32, u32)> = Vec::new();
    // Explicit bases first.
    for (i, inp) in inputs.iter().enumerate() {
        if let Some(b) = inp.base {
            let end = b
                .checked_add(inp.elf.image_end)
                .ok_or_else(|| format!("module {} base overflow", inp.name))?;
            let range = (b, end);
            if let Some((j, _)) = used
                .iter()
                .enumerate()
                .find(|(_, r)| ranges_overlap(**r, range))
            {
                return Err(format!(
                    "module {} base {b:#x} overlaps module {} load range",
                    inp.name, inputs[j].name
                ));
            }
            bases[i] = b;
            used.push(range);
        }
    }
    // Auto bases: 64KiB-aligned starting at 0x01000000, skipping explicit ranges.
    let mut next_auto: u32 = 0x0100_0000;
    for (i, inp) in inputs.iter().enumerate() {
        if inp.base.is_some() {
            continue;
        }
        loop {
            let b = align_up(next_auto, 0x10000);
            let end = b
                .checked_add(inp.elf.image_end)
                .ok_or_else(|| format!("module {} auto base overflow", inp.name))?;
            let range = (b, end);
            if used.iter().any(|r| ranges_overlap(*r, range)) {
                next_auto = align_up(end.max(b.wrapping_add(0x10000)), 0x10000);
                continue;
            }
            bases[i] = b;
            used.push(range);
            next_auto = align_up(end.max(b.wrapping_add(0x10000)), 0x10000);
            break;
        }
    }
    Ok(bases)
}

fn tls_layouts_for(inputs: &[LinkInput], bases: &[u32]) -> Vec<Option<TlsModuleLayout>> {
    let mut layouts: Vec<Option<TlsModuleLayout>> = inputs
        .iter()
        .enumerate()
        .map(|(i, inp)| {
            let mut tls = TlsModuleLayout::from_elf(
                &inp.elf,
                bases[i],
                Some(inp.tls_module_id.unwrap_or((i + 1) as u32)),
                inp.tls_tp_offset,
            );
            if let Some(t) = tls.as_mut() {
                for (name, m, o) in &inp.tls_symbols {
                    t.symbol_bindings.insert(name.clone(), (*m, *o));
                }
            }
            tls
        })
        .collect();
    // For multi-ELF explicit bindings whose module id matches a loaded module,
    // use that module's TP offset for TPOFF/LE/IE relocations.
    let id_to_tp: BTreeMap<u32, i32> = layouts
        .iter()
        .flatten()
        .map(|t| (t.module_id, t.tp_offset))
        .collect();
    for tls in layouts.iter_mut().flatten() {
        let bindings: Vec<(String, u32)> = tls
            .symbol_bindings
            .iter()
            .map(|(n, (m, _))| (n.clone(), *m))
            .collect();
        for (name, m) in bindings {
            if let Some(&tp) = id_to_tp.get(&m) {
                tls.symbol_tp_offsets.insert(name, tp);
            }
        }
    }
    layouts
}

fn build_symbols(
    inputs: &[LinkInput],
    bases: &[u32],
    tls_layouts: &[Option<TlsModuleLayout>],
) -> BTreeMap<String, SymbolDef> {
    let mut symbols: BTreeMap<String, SymbolDef> = BTreeMap::new();
    for (mi, inp) in inputs.iter().enumerate() {
        for s in &inp.elf.symbols {
            if s.shndx == 0 || s.name.is_empty() {
                continue;
            }
            if s.bind != STB_GLOBAL && s.bind != STB_WEAK {
                continue;
            }
            // Skip section/file symbols.
            if matches!(s.st_type, 3 | 4) {
                continue;
            }
            let name = norm_name(&s.name).to_string();
            if name.is_empty() {
                continue;
            }
            let is_abs = s.shndx == SHN_ABS;
            let addr = if is_abs {
                s.value
            } else {
                bases[mi].wrapping_add(s.value)
            };
            let tls = if s.st_type == STT_TLS {
                tls_layouts[mi].as_ref()
            } else {
                None
            };
            let def = SymbolDef {
                name: name.clone(),
                module: mi,
                module_name: inp.name.clone(),
                local_addr: s.value,
                addr,
                size: s.size,
                sym_type: s.st_type,
                bind: s.bind,
                tls_module_id: tls.map(|t| t.module_id),
                tls_offset: if s.st_type == STT_TLS {
                    Some(s.value)
                } else {
                    None
                },
                tls_tp_offset: tls.map(|t| t.tp_offset),
            };
            match symbols.get(&name) {
                None => {
                    symbols.insert(name, def);
                }
                Some(existing) => {
                    if existing.bind == STB_WEAK && def.bind == STB_GLOBAL {
                        symbols.insert(name, def);
                    }
                }
            }
        }
    }
    symbols
}

fn read_module_ctors(elf: &Elf32, base: u32, memory: &[u8]) -> Vec<(u32, u32)> {
    let mut out = Vec::new();
    for sec in &elf.sections {
        if sec.sh_type != 14 && sec.name != ".init_array" {
            continue;
        }
        let n = sec.size as usize / 4;
        let start = base.wrapping_add(sec.addr) as usize;
        for i in 0..n {
            let Some(word) = rd32_at(memory, start + i * 4) else {
                continue;
            };
            if word == 0 || word == u32::MAX {
                continue;
            }
            let local = if word >= base && word.wrapping_sub(base) < elf.image_end {
                word.wrapping_sub(base)
            } else if word < elf.image_end {
                word
            } else if word.wrapping_sub(base) < elf.image_end {
                word.wrapping_sub(base)
            } else {
                continue;
            };
            out.push((local, base.wrapping_add(local)));
        }
    }
    out
}

fn alloc_fn_import(
    imports: &mut Vec<ImportFn>,
    fn_idx: &mut BTreeMap<String, usize>,
    synth_base: u32,
    name: &str,
) -> usize {
    if let Some(i) = fn_idx.get(name) {
        return *i;
    }
    let idx = imports.len();
    imports.push(ImportFn {
        name: name.to_string(),
        stub_addr: synth_base.wrapping_add((idx as u32) * 64),
    });
    fn_idx.insert(name.to_string(), idx);
    idx
}

fn alloc_data_import(
    imports: &mut Vec<ImportData>,
    data_idx: &mut BTreeMap<String, usize>,
    data_base: u32,
    name: &str,
) -> usize {
    if let Some(i) = data_idx.get(name) {
        return *i;
    }
    let idx = imports.len();
    imports.push(ImportData {
        name: name.to_string(),
        addr: data_base.wrapping_add((idx as u32) * 4),
    });
    data_idx.insert(name.to_string(), idx);
    idx
}

pub fn load_linked(inputs: &[LinkInput]) -> Result<LinkedImage, String> {
    if inputs.is_empty() {
        return Err("no ELF modules supplied".into());
    }
    let bases = parse_linked_bases(inputs)?;
    let tls_layouts = tls_layouts_for(inputs, &bases);
    let symbols = build_symbols(inputs, &bases, &tls_layouts);
    let max_end = inputs
        .iter()
        .enumerate()
        .map(|(i, inp)| bases[i].wrapping_add(inp.elf.image_end))
        .max()
        .unwrap_or(0);
    let image_base = bases.iter().copied().min().unwrap_or(0);
    let synth_base = align_up(max_end, 0x1000);
    let data_base = synth_base.wrapping_add(0x10000);
    let mut memory_image = vec![0u8; max_end as usize];
    for (i, inp) in inputs.iter().enumerate() {
        let start = bases[i] as usize;
        let end = start + inp.elf.image.len();
        if end > memory_image.len() {
            return Err(format!("module {} image exceeds combined image", inp.name));
        }
        memory_image[start..end].copy_from_slice(&inp.elf.image);
    }

    let mut global_imports: Vec<ImportFn> = Vec::new();
    let mut global_data: Vec<ImportData> = Vec::new();
    let mut fn_idx: BTreeMap<String, usize> = BTreeMap::new();
    let mut data_idx: BTreeMap<String, usize> = BTreeMap::new();
    let mut combined_got: BTreeMap<u32, Target> = BTreeMap::new();
    let mut combined_plt: BTreeMap<u32, Target> = BTreeMap::new();
    let mut combined_applied: BTreeMap<u32, usize> = BTreeMap::new();
    let mut combined_unresolved: Vec<String> = Vec::new();
    let mut combined_textrel = 0usize;
    let mut linked_modules: Vec<LinkedModule> = Vec::new();
    let mut module_metas: Vec<ModuleMeta> = Vec::new();
    let mut ctor_entries: Vec<CtorEntry> = Vec::new();

    for (mi, inp) in inputs.iter().enumerate() {
        let elf = &inp.elf;
        let base = bases[mi];
        let self_tls = tls_layouts[mi].as_ref();
        let self_tls_mod = self_tls.map(|t| t.module_id).unwrap_or((mi + 1) as u32);
        let self_tls_tp = self_tls.map(|t| t.tp_offset).unwrap_or(0);
        let mut applied: BTreeMap<u32, usize> = BTreeMap::new();
        let mut textrel_count = 0usize;
        let mut unresolved: Vec<String> = Vec::new();

        for r in &elf.relocs {
            let off = base.wrapping_add(r.offset) as usize;
            let in_image = off + 4 <= memory_image.len();
            let addend = match r.addend {
                Some(a) => a as u32,
                None => rd32_at(&memory_image, off).unwrap_or(0),
            };
            let p = r.offset.wrapping_add(base);
            let name = norm_name(&r.sym_name).to_string();
            let own_defined = r.sym_shndx != 0 && !name.is_empty();
            let use_global = if name.is_empty() {
                None
            } else if own_defined {
                // A weak local definition can be interposed by a strong one elsewhere.
                symbols
                    .get(&name)
                    .filter(|d| d.module != mi && d.bind == STB_GLOBAL)
            } else {
                symbols.get(&name)
            };

            let mut s: u32 = 0;
            let mut got_target: Option<Target> = None;
            let is_tls_sym = r.sym_type == STT_TLS;
            let mut tls_mod = self_tls_mod;
            let mut tls_off = if r.sym_type == STT_TLS { r.sym_value } else { 0 };
            let mut tls_tp = self_tls_tp;
            let explicit_binding = if name.is_empty() {
                None
            } else {
                self_tls.and_then(|t| t.symbol_bindings.get(&name).copied())
            };

            if r.r_type == R_386_COPY {
                // COPY: copy the defining module's object bytes into this slot.
                let mut copy_def: Option<SymbolDef> =
                    symbols.get(&name).filter(|d| d.module != mi).cloned();
                if copy_def.is_none() {
                    for (j, other) in inputs.iter().enumerate() {
                        if j == mi {
                            continue;
                        }
                        if let Some(sym) = other.elf.symbols.iter().find(|sym| {
                            sym.shndx != 0
                                && !sym.name.is_empty()
                                && norm_name(&sym.name) == name
                                && (sym.bind == STB_GLOBAL || sym.bind == STB_WEAK)
                        }) {
                            let addr = if sym.shndx == SHN_ABS {
                                sym.value
                            } else {
                                bases[j].wrapping_add(sym.value)
                            };
                            copy_def = Some(SymbolDef {
                                name: name.clone(),
                                module: j,
                                module_name: other.name.clone(),
                                local_addr: sym.value,
                                addr,
                                size: sym.size,
                                sym_type: sym.st_type,
                                bind: sym.bind,
                                tls_module_id: None,
                                tls_offset: None,
                                tls_tp_offset: None,
                            });
                            break;
                        }
                    }
                }
                let size = if r.sym_size > 0 { r.sym_size as usize } else { 4 };
                if let Some(def) = copy_def {
                    let src = def.addr as usize;
                    let dst = off;
                    if src + size <= memory_image.len()
                        && dst + size <= memory_image.len()
                        && src != dst
                    {
                        let bytes = memory_image[src..src + size].to_vec();
                        memory_image[dst..dst + size].copy_from_slice(&bytes);
                    }
                    *applied.entry(r.r_type).or_insert(0) += 1;
                } else {
                    unresolved.push(format!(
                        "COPY reloc at {:#x} for unresolved symbol {}",
                        r.offset, r.sym_name
                    ));
                }
            } else if r.r_type == R_386_RELATIVE {
                // handled by val match below
            } else if r.r_type == R_386_NONE {
                *applied.entry(r.r_type).or_insert(0) += 1;
            } else if let Some(def) = use_global {
                s = def.addr;
                got_target = if def.is_func() || r.r_type == R_386_JMP_SLOT {
                    Some(Target::Internal(def.addr))
                } else {
                    None
                };
                if def.is_tls() {
                    tls_mod = def.tls_module_id.unwrap_or(self_tls_mod);
                    tls_off = def.tls_offset.unwrap_or(r.sym_value);
                    tls_tp = def.tls_tp_offset.unwrap_or(self_tls_tp);
                }
            } else if own_defined {
                let sh_abs = r.sym_shndx == SHN_ABS;
                s = if sh_abs {
                    r.sym_value
                } else {
                    base.wrapping_add(r.sym_value)
                };
                got_target = if r.sym_type == STT_FUNC || r.r_type == R_386_JMP_SLOT {
                    Some(Target::Internal(s))
                } else {
                    None
                };
                if r.sym_type == STT_TLS {
                    tls_mod = self_tls.map(|t| t.module_id).unwrap_or(self_tls_mod);
                    tls_off = r.sym_value;
                    tls_tp = self_tls.map(|t| t.tp_offset).unwrap_or(self_tls_tp);
                }
            } else if is_tls_sym
                || TlsModuleLayout::is_tls_reloc(r.r_type)
                || explicit_binding.is_some()
            {
                if let Some((m, o)) = explicit_binding {
                    tls_mod = m;
                    tls_off = o;
                    tls_tp = self_tls
                        .and_then(|t| t.symbol_tp_offsets.get(&name).copied())
                        .unwrap_or(self_tls_tp);
                } else if name == "g_nThreadID" {
                    tls_mod = self_tls_mod;
                    tls_off = 8;
                    tls_tp = self_tls_tp;
                }
            } else if r.sym_bind == STB_WEAK {
                s = 0;
            } else if !name.is_empty() && r.is_undefined_func() {
                let idx = alloc_fn_import(&mut global_imports, &mut fn_idx, synth_base, &name);
                s = global_imports[idx].stub_addr;
                got_target = Some(Target::ImportFn(idx));
            } else if !name.is_empty() && r.is_undefined_data() {
                let idx = alloc_data_import(&mut global_data, &mut data_idx, data_base, &name);
                s = global_data[idx].addr;
                got_target = Some(Target::ImportData(idx));
            } else if r.sym_name.is_empty() {
                s = 0;
            }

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
            if r.r_type != R_386_COPY && r.r_type != R_386_NONE {
                let val = match r.r_type {
                    R_386_32 => Some(s.wrapping_add(addend)),
                    R_386_PC32 => Some(s.wrapping_add(addend).wrapping_sub(p)),
                    R_386_GLOB_DAT | R_386_JMP_SLOT => Some(s),
                    R_386_RELATIVE => Some(addend.wrapping_add(base)),
                    R_386_TLS_TPOFF | R_386_TLS_TPOFF32 | R_386_TLS_LE | R_386_TLS_LE_32
                    | R_386_TLS_IE | R_386_TLS_GOTIE | R_386_TLS_IE_32 => {
                        Some((tls_tp as u32).wrapping_add(tls_off).wrapping_add(addend))
                    }
                    R_386_TLS_DTPMOD32 => Some(tls_mod),
                    R_386_TLS_DTPOFF32
                    | R_386_TLS_LDO_32
                    | R_386_TLS_GD_32
                    | R_386_TLS_LDM_32 => Some(tls_off.wrapping_add(addend)),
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
            }

            let in_exec = elf.sections.iter().any(|sec| {
                sec.addr != 0
                    && (sec.flags & 4) != 0
                    && r.offset >= sec.addr
                    && r.offset < sec.addr.saturating_add(sec.size)
            });
            if in_exec {
                textrel_count += 1;
            }

            if matches!(
                r.r_type,
                R_386_GLOB_DAT | R_386_JMP_SLOT | R_386_RELATIVE | R_386_32
            ) {
                let target = if r.r_type == R_386_RELATIVE {
                    Some(Target::Internal(base.wrapping_add(addend)))
                } else {
                    got_target
                };
                if let Some(t) = target {
                    combined_got.insert(base.wrapping_add(r.offset), t);
                }
            }
        }

        // Build PLT -> target map using the module's local .got.plt addressing.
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
                if let Some(got_local) = got {
                    let got_abs = base.wrapping_add(got_local);
                    if let Some(t) = combined_got.get(&got_abs) {
                        combined_plt.insert(base.wrapping_add(sec.addr + i as u32), *t);
                    }
                }
            }
        }

        // .init_array constructors from the fully relocated combined image.
        let ctor_locals = read_module_ctors(elf, base, &memory_image);
        let mut ctor_loaded = Vec::new();
        for (local, loaded) in ctor_locals {
            ctor_loaded.push(loaded);
            ctor_entries.push(CtorEntry {
                module: mi,
                module_name: inp.name.clone(),
                addr: loaded,
                local_addr: local,
            });
        }

        for (k, v) in &applied {
            *combined_applied.entry(*k).or_insert(0) += *v;
        }
        combined_textrel += textrel_count;
        for u in &unresolved {
            combined_unresolved.push(format!("{}: {u}", inp.name));
        }
        module_metas.push(ModuleMeta {
            path: inp.path.clone(),
            name: inp.name.clone(),
            load_base: base,
            image_offset: base.wrapping_sub(image_base),
            image_size: inp.elf.image_end,
            image_end: base.wrapping_add(inp.elf.image_end),
            tls_module_id: tls_layouts[mi].as_ref().map(|t| t.module_id),
            ctors: ctor_loaded.clone(),
        });
        linked_modules.push(LinkedModule {
            path: inp.path.clone(),
            name: inp.name.clone(),
            elf: inp.elf.clone(),
            base,
            image_offset: base.wrapping_sub(image_base),
            image_size: inp.elf.image_end,
            image_end: base.wrapping_add(inp.elf.image_end),
            tls: tls_layouts[mi].clone(),
            tls_module_id: tls_layouts[mi].as_ref().map(|t| t.module_id),
            ctors: ctor_loaded,
            applied,
            textrel_count,
            unresolved,
        });
    }

    let loaded = LoadedImage {
        base: image_base,
        addr_base: 0,
        memory_image,
        image_end: max_end,
        synth_base,
        data_base,
        imports: global_imports,
        import_data: global_data,
        plt_targets: combined_plt,
        got_slots: combined_got,
        applied: combined_applied,
        textrel_count: combined_textrel,
        unresolved: combined_unresolved,
        tls: tls_layouts.first().cloned().flatten(),
        modules: module_metas,
        ctors: ctor_entries,
    };
    Ok(LinkedImage {
        loaded,
        modules: linked_modules,
        symbols,
        image_base,
        image_end: max_end,
        primary_base: bases[0],
    })
}

impl LinkedImage {
    pub fn module_index_by_spec(&self, spec: &str) -> Option<usize> {
        if let Ok(i) = spec.parse::<usize>() {
            if i < self.modules.len() {
                return Some(i);
            }
        }
        for (i, m) in self.modules.iter().enumerate() {
            if m.name == spec || m.path == spec {
                return Some(i);
            }
            let p = std::path::Path::new(&m.path);
            if p.file_name().and_then(|s| s.to_str()) == Some(spec)
                || p.file_stem().and_then(|s| s.to_str()) == Some(spec)
            {
                return Some(i);
            }
        }
        None
    }

    fn find_module_local(&self, addr: u32) -> Option<(usize, u32)> {
        for (i, m) in self.modules.iter().enumerate() {
            if addr >= m.base && addr.wrapping_sub(m.base) < m.elf.image_end {
                return Some((i, addr.wrapping_sub(m.base)));
            }
        }
        None
    }

    fn symbol_root(&self, module: Option<usize>, spec: &str) -> Result<LinkRoot, String> {
        let lookup_in = |mi: usize| -> Option<(u32, String)> {
            let m = &self.modules[mi];
            if let Some(s) = m
                .elf
                .symbols
                .iter()
                .find(|s| s.shndx != 0 && !s.name.is_empty() && s.name == spec)
            {
                if s.is_func() || s.st_type == 0 {
                    return Some((s.value, s.name.clone()));
                }
            }
            if let Some(s) = m.elf.symbols.iter().find(|s| {
                s.shndx != 0
                    && !s.name.is_empty()
                    && norm_name(&s.name) == norm_name(spec)
                    && (s.is_func() || s.st_type == 0)
            }) {
                return Some((s.value, s.name.clone()));
            }
            self.symbols
                .get(norm_name(spec))
                .filter(|d| d.module == mi)
                .map(|d| (d.local_addr, d.name.clone()))
        };
        if let Some(mi) = module {
            let (local, name) = lookup_in(mi).ok_or_else(|| {
                format!(
                    "symbol {} not found in module {}",
                    spec, self.modules[mi].name
                )
            })?;
            let m = &self.modules[mi];
            return Ok(LinkRoot {
                module: mi,
                module_name: m.name.clone(),
                local_addr: local,
                loaded_addr: m.base.wrapping_add(local),
                name,
            });
        }
        if let Some(mi) = (0..self.modules.len()).find(|&mi| lookup_in(mi).is_some()) {
            let (local, name) = lookup_in(mi).unwrap();
            let m = &self.modules[mi];
            return Ok(LinkRoot {
                module: mi,
                module_name: m.name.clone(),
                local_addr: local,
                loaded_addr: m.base.wrapping_add(local),
                name,
            });
        }
        Err(format!("symbol not found: {spec}"))
    }

    fn address_root(&self, module: Option<usize>, raw: u32) -> Result<LinkRoot, String> {
        if let Some(mi) = module {
            let m = &self.modules[mi];
            let local = if raw >= m.base && raw.wrapping_sub(m.base) < m.elf.image_end {
                raw.wrapping_sub(m.base)
            } else {
                raw
            };
            return Ok(LinkRoot {
                module: mi,
                module_name: m.name.clone(),
                local_addr: local,
                loaded_addr: m.base.wrapping_add(local),
                name: format!("0x{raw:x}"),
            });
        }
        if let Some((mi, local)) = self.find_module_local(raw) {
            let m = &self.modules[mi];
            return Ok(LinkRoot {
                module: mi,
                module_name: m.name.clone(),
                local_addr: local,
                loaded_addr: raw,
                name: format!("0x{raw:x}"),
            });
        }
        let m = &self.modules[0];
        if raw < m.elf.image_end {
            return Ok(LinkRoot {
                module: 0,
                module_name: m.name.clone(),
                local_addr: raw,
                loaded_addr: m.base.wrapping_add(raw),
                name: format!("0x{raw:x}"),
            });
        }
        Err(format!("address {raw:#x} is not inside any loaded module"))
    }

    /// Resolve the positional CLI target (always rooted in the primary module).
    pub fn resolve_primary_root(&self, target: &str) -> Result<LinkRoot, String> {
        if let Some(rest) = target.strip_prefix("0x") {
            let raw = u32::from_str_radix(rest, 16)
                .map_err(|e| format!("bad address {target}: {e}"))?;
            return self.address_root(Some(0), raw);
        }
        self.symbol_root(Some(0), target)
    }

    /// Resolve a `--root [MODULE:]SYMBOL|0xADDR` spec.
    pub fn resolve_root_spec(&self, spec: &str) -> Result<LinkRoot, String> {
        let (module, body) = match spec.split_once(':') {
            Some((m, b)) => {
                let mi = self
                    .module_index_by_spec(m)
                    .ok_or_else(|| format!("unknown module spec {m} in root {spec}"))?;
                (Some(mi), b)
            }
            None => (None, spec),
        };
        if let Some(rest) = body.strip_prefix("0x") {
            let raw = u32::from_str_radix(rest, 16)
                .map_err(|e| format!("bad address {body}: {e}"))?;
            self.address_root(module, raw)
        } else {
            self.symbol_root(module, body)
        }
    }
}

fn shift_lift_one(base: u32, out: &mut LiftOne) {
    let shift = |v: &mut u32| *v = v.wrapping_add(base);
    shift(&mut out.func.addr);
    for b in &mut out.func.blocks {
        shift(&mut b.start);
        for op in &mut b.ops {
            match op {
                Op::Call { target, ret } => {
                    shift(target);
                    shift(ret);
                }
                Op::CallIndirect { ret, .. } => shift(ret),
                Op::CallLocal { ret } => shift(ret),
                _ => {}
            }
        }
        match &mut b.term {
            Term::Goto(t) => shift(t),
            Term::Branch {
                target,
                fallthrough,
                ..
            }
            | Term::CondTail {
                target,
                fallthrough,
                ..
            }
            | Term::Loop {
                target,
                fallthrough,
                ..
            }
            | Term::Jcxz {
                target,
                fallthrough,
            } => {
                shift(target);
                shift(fallthrough);
            }
            Term::TailCall(t) => shift(t),
            _ => {}
        }
    }
    for t in &mut out.traps {
        shift(&mut t.func);
        shift(&mut t.addr);
    }
    for i in &mut out.insns {
        shift(&mut i.addr);
    }
}

/// Lift one or more roots across all linked modules into a single combined
/// Program whose function/block/call addresses are loaded absolute addresses.
pub fn lift_linked_program(
    linked: &LinkedImage,
    roots: &[LinkRoot],
    max_funcs: usize,
    extern_range: Option<ExternRange>,
) -> Result<Program, String> {
    if roots.is_empty() {
        return Err("no roots supplied".into());
    }
    let fdes: Vec<Vec<Fde>> = linked
        .modules
        .iter()
        .map(|m| eh_frame::parse_fdes(&m.elf))
        .collect::<Result<_, _>>()?;
    let mut func_starts: BTreeMap<u32, (usize, u32)> = BTreeMap::new();
    for (mi, m) in linked.modules.iter().enumerate() {
        for f in &fdes[mi] {
            if f.end > f.start {
                func_starts
                    .entry(m.base.wrapping_add(f.start))
                    .or_insert((mi, f.start));
            }
        }
        for s in &m.elf.symbols {
            if s.shndx == 0 || s.shndx == SHN_ABS || s.name.is_empty() {
                continue;
            }
            if s.is_func() || (s.st_type == 0 && s.size > 0) {
                func_starts
                    .entry(m.base.wrapping_add(s.value))
                    .or_insert((mi, s.value));
            }
        }
    }
    for r in roots {
        func_starts
            .entry(r.loaded_addr)
            .or_insert((r.module, r.local_addr));
    }
    for c in &linked.loaded.ctors {
        func_starts
            .entry(c.addr)
            .or_insert((c.module, c.local_addr));
    }
    // Include functions whose addresses are stored in relocation slots
    // (vtable/function-pointer data) even if no direct call edge reaches them.
    let auto_targets: Vec<u32> = linked
        .loaded
        .got_slots
        .values()
        .filter_map(|t| match t {
            Target::Internal(a) if func_starts.contains_key(a) => Some(*a),
            _ => None,
        })
        .collect();
    let import_stubs: BTreeMap<u32, usize> = linked
        .loaded
        .imports
        .iter()
        .enumerate()
        .map(|(i, im)| (im.stub_addr, i))
        .collect();
    let lift_info = LinkedLiftInfo {
        func_starts,
        plt_targets: linked.loaded.plt_targets.clone(),
        import_stubs,
    };
    let ctxs: Vec<LiftCtx> = linked
        .modules
        .iter()
        .enumerate()
        .map(|(mi, m)| {
            LiftCtx::new_linked(
                &m.elf,
                &linked.loaded,
                &fdes[mi],
                extern_range,
                m.base,
                &linked.loaded.memory_image,
                &lift_info,
            )
        })
        .collect();

    let find_ml = |addr: u32| -> Option<(usize, u32)> {
        for (i, m) in linked.modules.iter().enumerate() {
            if addr >= m.base && addr.wrapping_sub(m.base) < m.elf.image_end {
                return Some((i, addr.wrapping_sub(m.base)));
            }
        }
        None
    };
    let first = &roots[0];
    let root_size = {
        let size = ctxs[first.module]
            .internal_fn_size(first.local_addr)
            .unwrap_or(0);
        if size == 0 {
            return Err(format!(
                "no FDE/sized function at {:#x} (module {})",
                first.loaded_addr, first.module_name
            ));
        }
        size
    };

    let mut queue: VecDeque<u32> = VecDeque::new();
    let mut seen: BTreeMap<u32, ()> = BTreeMap::new();
    for r in roots {
        if seen.insert(r.loaded_addr, ()).is_none() {
            queue.push_back(r.loaded_addr);
        }
    }
    for c in &linked.loaded.ctors {
        if seen.insert(c.addr, ()).is_none() {
            queue.push_back(c.addr);
        }
    }
    for t in auto_targets {
        if seen.insert(t, ()).is_none() {
            queue.push_back(t);
        }
    }
    let mut funcs: Vec<FunctionIR> = Vec::new();
    let mut traps: Vec<TrapInfo> = Vec::new();
    let mut root_insns: Vec<DecodedInsn> = Vec::new();
    while let Some(addr) = queue.pop_front() {
        let Some((mi, local)) = find_ml(addr) else {
            continue;
        };
        if funcs.len() >= max_funcs {
            traps.push(TrapInfo {
                func: addr,
                addr,
                len: 0,
                text: String::new(),
                reason: format!("max_funcs {max_funcs} reached"),
            });
            continue;
        }
        let size = ctxs[mi].internal_fn_size(local).unwrap_or(0);
        if size == 0 {
            continue;
        }
        let mut out = ctxs[mi].lift_one(local, size);
        for c in &out.calls {
            if let Some(Target::Internal(t)) = ctxs[mi].resolve_call(*c) {
                if !seen.contains_key(&t) {
                    seen.insert(t, ());
                    queue.push_back(t);
                }
            }
        }
        let idx = funcs.len();
        shift_lift_one(linked.modules[mi].base, &mut out);
        if idx == 0 {
            root_insns = out.insns.clone();
        }
        traps.extend(out.traps);
        funcs.push(out.func);
    }
    Ok(Program {
        func_name: first.name.clone(),
        func_addr: first.loaded_addr,
        func_size: root_size,
        root: 0,
        funcs,
        traps,
        insns: root_insns,
    })
}

/// Look up loaded constructor addresses for a single ELF image at `base` using
/// already-relocated bytes (useful for standalone tooling/tests).
pub fn parse_ctors_at(elf: &Elf32, base: u32, memory: &[u8]) -> Vec<u32> {
    read_module_ctors(elf, base, memory)
        .into_iter()
        .map(|(_, loaded)| loaded)
        .collect()
}

#[allow(dead_code)]
fn _silence_unused(i: &ImportFn) -> u32 {
    i.stub_addr
}