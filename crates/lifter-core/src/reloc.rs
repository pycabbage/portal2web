//! Relocation application, PLT/GOT and external import resolution.
use crate::elf::{Elf32, Reloc};
use std::collections::BTreeMap;

macro_rules! rec {
    (#[$($d:tt)*] pub struct $n:ident { $($f:ident:$t:ty),* $(,)? }) => {
        #[derive($($d)*)] pub struct $n { $(pub $f:$t),* } };
    (pub struct $n:ident { $($f:ident:$t:ty),* $(,)? }) => {
        #[derive(Debug, Clone)] pub struct $n { $(pub $f:$t),* } }; }
macro_rules! reloc_consts {
    ($($n:ident=$v:expr),* $(,)?) => { $(pub const $n: u32 = $v;)* }; }
reloc_consts! { R_386_NONE=0, R_386_32=1, R_386_PC32=2, R_386_COPY=5,
R_386_GLOB_DAT=6, R_386_JMP_SLOT=7, R_386_RELATIVE=8,
R_386_TLS_TPOFF=14, R_386_TLS_IE=15, R_386_TLS_GOTIE=16,
R_386_TLS_LE=17, R_386_TLS_GD=18, R_386_TLS_LDM=19,
R_386_TLS_GD_32=20, R_386_TLS_GD_PUSH=21, R_386_TLS_GD_CALL=22,
R_386_TLS_GD_POP=23, R_386_TLS_LDM_32=24, R_386_TLS_LDM_PUSH=25,
R_386_TLS_LDM_CALL=26, R_386_TLS_LDM_POP=27, R_386_TLS_LDO_32=28,
R_386_TLS_IE_32=29, R_386_TLS_LE_32=30, R_386_TLS_DTPMOD32=35,
R_386_TLS_DTPOFF32=36, R_386_TLS_TPOFF32=37, }
rec!(
    pub struct TlsModuleLayout {
        module_id: u32,
        tp_offset: i32,
        tdata_ptr: u32,
        tdata_size: u32,
        tbss_size: u32,
        tls_align: u32,
        tdata: Vec<u8>,
        symbol_bindings: BTreeMap<String, (u32, u32)>,
        symbol_tp_offsets: BTreeMap<String, i32>,
    }
);
impl TlsModuleLayout {
    pub fn from_elf(
        elf: &Elf32,
        base: u32,
        module_id: Option<u32>,
        tp_offset: Option<i32>,
    ) -> Option<Self> {
        let t = elf.tls.as_ref()?;
        let align = t.align.max(4);
        let aligned = (t.memsz + align - 1) & !(align - 1);
        Some(Self {
            module_id: module_id.unwrap_or(1),
            tp_offset: tp_offset.unwrap_or(-(aligned as i32)),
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
        matches!(r_type, 14..=30 | 35..=37)
    }
}
rec!(
    pub struct ImportFn {
        name: String,
        stub_addr: u32,
    }
);
rec!(
    pub struct ImportData {
        name: String,
        addr: u32,
    }
);
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Target {
    Internal(u32),
    ImportFn(usize),
    ImportData(usize),
}
rec!(
    pub struct ModuleMeta {
        path: String,
        name: String,
        load_base: u32,
        image_offset: u32,
        image_size: u32,
        image_end: u32,
        tls_module_id: Option<u32>,
        ctors: Vec<u32>,
    }
);
rec!(
    pub struct CtorEntry {
        module: usize,
        module_name: String,
        addr: u32,
        local_addr: u32,
    }
);
rec!(
    pub struct LoadedImage {
        base: u32,
        addr_base: u32,
        memory_image: Vec<u8>,
        image_end: u32,
        synth_base: u32,
        data_base: u32,
        imports: Vec<ImportFn>,
        import_data: Vec<ImportData>,
        plt_targets: BTreeMap<u32, Target>,
        got_slots: BTreeMap<u32, Target>,
        applied: BTreeMap<u32, usize>,
        textrel_count: usize,
        unresolved: Vec<String>,
        tls: Option<TlsModuleLayout>,
        modules: Vec<ModuleMeta>,
        ctors: Vec<CtorEntry>,
    }
);
pub(crate) fn align_up(v: u32, a: u32) -> u32 {
    v.saturating_add(a - 1) & !(a - 1)
}
pub(crate) fn rd32_at(b: &[u8], off: usize) -> Option<u32> {
    b.get(off..off + 4)
        .map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}
pub(crate) fn wr32_at(b: &mut [u8], off: usize, v: u32) {
    if let Some(s) = b.get_mut(off..off + 4) {
        s.copy_from_slice(&v.to_le_bytes());
    }
}
pub(crate) fn norm_name(name: &str) -> &str {
    name.split('@').next().unwrap_or(name)
}
macro_rules! alloc_import {
    ($fn:ident, $ty:ident, $fld:ident, $stride:expr) => {
        pub(crate) fn $fn(
            imports: &mut Vec<$ty>,
            idx: &mut BTreeMap<String, usize>,
            base: u32,
            name: &str,
        ) -> usize {
            if let Some(i) = idx.get(name) {
                return *i;
            }
            let i = imports.len();
            let addr = base.wrapping_add((i as u32) * $stride);
            imports.push($ty {
                name: name.to_string(),
                $fld: addr,
            });
            idx.insert(name.to_string(), i);
            i
        }
    };
}
alloc_import!(alloc_fn_import, ImportFn, stub_addr, 64);
alloc_import!(alloc_data_import, ImportData, addr, 4);
fn is_tls_marker(t: u32) -> bool {
    matches!(t, 18 | 19 | 21..=23 | 25..=27)
}
fn reloc_value(
    t: u32,
    s: u32,
    a: u32,
    p: u32,
    base: u32,
    tm: u32,
    to: u32,
    tp: i32,
) -> Option<u32> {
    Some(match t {
        R_386_32 => s.wrapping_add(a),
        R_386_PC32 => s.wrapping_add(a).wrapping_sub(p),
        R_386_GLOB_DAT | R_386_JMP_SLOT => s,
        R_386_RELATIVE => a.wrapping_add(base),
        R_386_TLS_TPOFF | R_386_TLS_TPOFF32 | R_386_TLS_LE
        | R_386_TLS_LE_32 | R_386_TLS_IE | R_386_TLS_GOTIE
        | R_386_TLS_IE_32 => (tp as u32).wrapping_add(to).wrapping_add(a),
        R_386_TLS_DTPMOD32 => tm,
        R_386_TLS_DTPOFF32 | R_386_TLS_LDO_32 | R_386_TLS_GD_32
        | R_386_TLS_LDM_32 => to.wrapping_add(a),
        R_386_TLS_GD | R_386_TLS_LDM | R_386_TLS_GD_PUSH
        | R_386_TLS_GD_CALL | R_386_TLS_GD_POP | R_386_TLS_LDM_PUSH
        | R_386_TLS_LDM_CALL | R_386_TLS_LDM_POP => 0,
        _ => return None,
    })
}
fn reloc_in_exec(elf: &Elf32, off: u32) -> bool {
    elf.sections.iter().any(|s| {
        s.addr != 0
            && (s.flags & 4) != 0
            && off >= s.addr
            && off < s.addr.saturating_add(s.size)
    })
}
pub(crate) fn read_init_array(
    elf: &Elf32,
    base: u32,
    memory: &[u8],
) -> Vec<(u32, u32)> {
    let mut out = Vec::new();
    for sec in &elf.sections {
        if sec.sh_type != 14 && sec.name != ".init_array" {
            continue;
        }
        let start = base.wrapping_add(sec.addr) as usize;
        for i in 0..sec.size as usize / 4 {
            let Some(word) = rd32_at(memory, start + i * 4) else {
                continue;
            };
            if word == 0 || word == u32::MAX {
                continue;
            }
            let sub = word.wrapping_sub(base);
            let local = if word >= base && sub < elf.image_end {
                sub
            } else if word < elf.image_end {
                word
            } else if sub < elf.image_end {
                sub
            } else {
                continue;
            };
            out.push((local, base.wrapping_add(local)));
        }
    }
    out
}
pub(crate) fn scan_plt(
    elf: &Elf32,
    base: u32,
    lookup: impl Fn(u32) -> Option<Target>,
) -> BTreeMap<u32, Target> {
    let got_base = elf
        .section(".got.plt")
        .or_else(|| elf.section(".got"))
        .map(|s| s.addr)
        .unwrap_or(0);
    let mut out = BTreeMap::new();
    for sec in elf.sections.iter().filter(|s| s.name.starts_with(".plt")) {
        let start = sec.addr as usize;
        let Some(bytes) = elf.image.get(start..start + sec.size as usize)
        else {
            continue;
        };
        for i in 0..bytes.len().saturating_sub(5) {
            let rd = |k: usize| {
                u32::from_le_bytes(bytes[k..k + 4].try_into().unwrap())
            };
            let got = match (bytes[i], bytes[i + 1]) {
                (0xff, 0x25) => Some(rd(i + 2)),
                (0xff, 0xa3) => Some(got_base.wrapping_add(rd(i + 2))),
                _ => None,
            };
            if let Some(t) = got.and_then(|g| lookup(base.wrapping_add(g))) {
                out.insert(base.wrapping_add(sec.addr + i as u32), t);
            }
        }
    }
    out
}
pub(crate) struct RelocSink<'a> {
    pub memory: &'a mut [u8],
    pub imports: &'a mut Vec<ImportFn>,
    pub import_data: &'a mut Vec<ImportData>,
    pub fn_idx: &'a mut BTreeMap<String, usize>,
    pub data_idx: &'a mut BTreeMap<String, usize>,
    pub got: &'a mut BTreeMap<u32, Target>,
    pub applied: &'a mut BTreeMap<u32, usize>,
    pub unresolved: &'a mut Vec<String>,
    pub synth_base: u32,
    pub data_base: u32,
    pub got_key_base: u32,
    pub textrel_count: usize,
}
pub(crate) enum RelocOut {
    Apply {
        s: u32,
        got: Option<Target>,
        tls: (u32, u32, i32),
    },
    Copy(u32, usize),
    CopyUnresolved,
    None,
}
pub(crate) fn apply_relocs(
    elf: &Elf32,
    base: u32,
    sink: &mut RelocSink,
    mut resolve: impl FnMut(&Reloc, u32, &mut RelocSink) -> RelocOut,
) {
    for r in &elf.relocs {
        let off = base.wrapping_add(r.offset) as usize;
        let in_image = off + 4 <= sink.memory.len();
        let addend = r
            .addend
            .map(|a| a as u32)
            .unwrap_or_else(|| rd32_at(sink.memory, off).unwrap_or(0));
        match resolve(r, addend, sink) {
            RelocOut::Apply { s, got, tls } => {
                let val = reloc_value(
                    r.r_type,
                    s,
                    addend,
                    r.offset.wrapping_add(base),
                    base,
                    tls.0,
                    tls.1,
                    tls.2,
                );
                if let Some(v) = val {
                    if in_image && !is_tls_marker(r.r_type) {
                        wr32_at(sink.memory, off, v);
                    }
                    *sink.applied.entry(r.r_type).or_insert(0) += 1;
                } else if is_tls_marker(r.r_type) {
                    *sink.applied.entry(r.r_type).or_insert(0) += 1;
                } else if TlsModuleLayout::is_tls_reloc(r.r_type) {
                    sink.unresolved.push(format!(
                        "TLS reloc {} at {:#x} ({})",
                        r.r_type, r.offset, r.target_name
                    ));
                }
                if matches!(
                    r.r_type,
                    R_386_GLOB_DAT | R_386_JMP_SLOT | R_386_RELATIVE | R_386_32
                ) {
                    if let Some(t) = got {
                        sink.got.insert(
                            sink.got_key_base.wrapping_add(r.offset),
                            t,
                        );
                    }
                }
            }
            RelocOut::Copy(src, size) => {
                let src = src as usize;
                if src + size <= sink.memory.len()
                    && off + size <= sink.memory.len()
                    && src != off
                {
                    let b = sink.memory[src..src + size].to_vec();
                    sink.memory[off..off + size].copy_from_slice(&b);
                }
                *sink.applied.entry(r.r_type).or_insert(0) += 1;
            }
            RelocOut::CopyUnresolved => sink.unresolved.push(format!(
                "COPY reloc at {:#x} for unresolved symbol {}",
                r.offset, r.sym_name
            )),
            RelocOut::None => *sink.applied.entry(r.r_type).or_insert(0) += 1,
        }
        if reloc_in_exec(elf, r.offset) {
            sink.textrel_count += 1;
        }
    }
}
fn single_tls(
    tls: Option<&TlsModuleLayout>,
    r: &Reloc,
    tm: u32,
    tp: i32,
) -> (u32, u32, i32) {
    let off = if r.sym_type == 6 { r.sym_value } else { 0 };
    let binding = if r.sym_name.is_empty() {
        None
    } else {
        tls.and_then(|t| t.symbol_bindings.get(&r.sym_name).copied())
    };
    let btp = if r.sym_name.is_empty() {
        tp
    } else {
        tls.and_then(|t| t.symbol_tp_offsets.get(&r.sym_name).copied())
            .unwrap_or(tp)
    };
    let (m, o) = match binding {
        Some(b) => (b.0, b.1),
        None if r.sym_type == 6 && r.sym_shndx != 0 => (tm, off),
        None if r.sym_type == 6 && r.sym_name == "g_nThreadID" => (tm, 8),
        None => (tm, off),
    };
    (m, o, btp)
}
impl LoadedImage {
    /// Applies SHT_REL/RELA relocations for a load base and allocates
    /// synthetic import addresses for undefined function/data symbols.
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
        let (tls_mod, tp) = tls
            .as_ref()
            .map(|t| (t.module_id, t.tp_offset))
            .unwrap_or((1, 0));
        let synth_base = align_up(base.saturating_add(image_end), 0x1000);
        let data_base = synth_base + 0x10000;
        let (mut imports, mut import_data) = (Vec::new(), Vec::new());
        let (mut fn_idx, mut data_idx) = (BTreeMap::new(), BTreeMap::new());
        for r in &elf.relocs {
            if r.sym_shndx != 0 || r.sym_name.is_empty() {
                continue;
            }
            if r.is_undefined_func() {
                alloc_fn_import(
                    &mut imports,
                    &mut fn_idx,
                    synth_base,
                    &r.sym_name,
                );
            } else if r.is_undefined_data() {
                alloc_data_import(
                    &mut import_data,
                    &mut data_idx,
                    data_base,
                    &r.sym_name,
                );
            }
        }
        let mut memory_image = vec![0u8; base as usize + image_end as usize];
        memory_image[base as usize..].copy_from_slice(&elf.image);
        let mut got_slots = BTreeMap::new();
        let mut applied = BTreeMap::new();
        let mut unresolved = Vec::new();
        let textrel_count;
        {
            let mut sink = RelocSink {
                memory: &mut memory_image,
                imports: &mut imports,
                import_data: &mut import_data,
                fn_idx: &mut fn_idx,
                data_idx: &mut data_idx,
                got: &mut got_slots,
                applied: &mut applied,
                unresolved: &mut unresolved,
                synth_base,
                data_base,
                got_key_base: 0,
                textrel_count: 0,
            };
            apply_relocs(elf, base, &mut sink, |r, addend, sink| {
                let name = &r.sym_name;
                let s = if r.r_type == R_386_RELATIVE || name.is_empty() {
                    0
                } else if r.sym_shndx != 0 {
                    r.sym_value.wrapping_add(base)
                } else if r.is_undefined_func() {
                    sink.fn_idx
                        .get(name)
                        .map_or(0, |i| sink.imports[*i].stub_addr)
                } else if r.is_undefined_data() {
                    sink.data_idx
                        .get(name)
                        .map_or(0, |i| sink.import_data[*i].addr)
                } else {
                    0
                };
                let got = if !name.is_empty()
                    && r.sym_shndx != 0
                    && r.sym_type == 2
                {
                    Some(Target::Internal(r.sym_value))
                } else if r.is_undefined_func() {
                    sink.fn_idx.get(name).map(|i| Target::ImportFn(*i))
                } else if r.is_undefined_data() {
                    sink.data_idx.get(name).map(|i| Target::ImportData(*i))
                } else if r.r_type == R_386_RELATIVE {
                    Some(Target::Internal(addend))
                } else {
                    None
                };
                RelocOut::Apply {
                    s,
                    got,
                    tls: single_tls(tls.as_ref(), r, tls_mod, tp),
                }
            });
            textrel_count = sink.textrel_count;
        }
        let plt_targets = scan_plt(elf, 0, |got| got_slots.get(&got).copied());
        let ctor_pairs = read_init_array(elf, base, &memory_image);
        let ctor_loaded: Vec<u32> = ctor_pairs.iter().map(|p| p.1).collect();
        let ctors: Vec<CtorEntry> = ctor_pairs
            .iter()
            .map(|&(local_addr, addr)| CtorEntry {
                module: 0,
                module_name: "primary".into(),
                addr,
                local_addr,
            })
            .collect();
        let modules = vec![ModuleMeta {
            path: String::new(),
            name: "primary".into(),
            load_base: base,
            image_offset: 0,
            image_size: image_end,
            image_end,
            tls_module_id: tls.as_ref().map(|t| t.module_id),
            ctors: ctor_loaded,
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
            ctors,
        })
    }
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
        ((used.max(0x40_0000) as u64 + 0xffff) / 0x10000).max(1)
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
