//! Multi-ELF32 linked load model (M3a): disjoint load bases, cross-module
//! symbol/relocation resolution, TLS module bindings, .init_array discovery
//! and linked-program lifting.
use crate::eh_frame::{self, Fde};
use crate::elf::{Elf32, Symbol};
use crate::ir::{FunctionIR, Op, Program, Term};
use crate::lift::{LiftCtx, LiftOne, max_funcs_trap};
use crate::reloc::*;
use crate::wasm::ExternRange;
use std::collections::{BTreeMap, VecDeque};
const SHN_ABS: u16 = 0xfff1;
const STT_FUNC: u8 = 2;
const STT_TLS: u8 = 6;
const STB_WEAK: u8 = 2;
const STB_GLOBAL: u8 = 1;

macro_rules! rec { (pub struct $n:ident { $($f:ident:$t:ty),* $(,)? }) => {
        #[derive(Debug, Clone)] pub struct $n { $(pub $f:$t),* } }; }
rec!(
    pub struct LinkInput {
        path: String,
        name: String,
        elf: Elf32,
        base: Option<u32>,
        tls_module_id: Option<u32>,
        tls_tp_offset: Option<i32>,
        tls_symbols: Vec<(String, u32, u32)>,
    }
);
impl LinkInput {
    pub fn new(
        path: impl Into<String>,
        name: impl Into<String>,
        elf: Elf32,
    ) -> Self {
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
rec!(
    pub struct SymbolDef {
        name: String,
        module: usize,
        module_name: String,
        local_addr: u32,
        addr: u32,
        size: u32,
        sym_type: u8,
        bind: u8,
        tls_module_id: Option<u32>,
        tls_offset: Option<u32>,
        tls_tp_offset: Option<i32>,
    }
);
impl SymbolDef {
    pub fn is_func(&self) -> bool {
        self.sym_type == STT_FUNC || self.sym_type == 10
    }
    pub fn is_tls(&self) -> bool {
        self.sym_type == STT_TLS
    }
}
rec!(
    pub struct LinkedModule {
        path: String,
        name: String,
        elf: Elf32,
        base: u32,
        image_offset: u32,
        image_size: u32,
        image_end: u32,
        tls: Option<TlsModuleLayout>,
        tls_module_id: Option<u32>,
        ctors: Vec<u32>,
        applied: BTreeMap<u32, usize>,
        textrel_count: usize,
        unresolved: Vec<String>,
    }
);
rec!(
    pub struct LinkedImage {
        loaded: LoadedImage,
        modules: Vec<LinkedModule>,
        symbols: BTreeMap<String, SymbolDef>,
        image_base: u32,
        image_end: u32,
        primary_base: u32,
    }
);
rec!(
    pub struct LinkRoot {
        module: usize,
        module_name: String,
        local_addr: u32,
        loaded_addr: u32,
        name: String,
    }
);
rec!(
    pub struct LinkedLiftInfo {
        func_starts: BTreeMap<u32, (usize, u32)>,
        plt_targets: BTreeMap<u32, Target>,
        import_stubs: BTreeMap<u32, usize>,
    }
);

fn parse_linked_bases(inputs: &[LinkInput]) -> Result<Vec<u32>, String> {
    let (mut bases, mut used) =
        (vec![0u32; inputs.len()], Vec::<(u32, u32)>::new());
    for (i, inp) in inputs.iter().enumerate() {
        if let Some(b) = inp.base {
            let end = b
                .checked_add(inp.elf.image_end)
                .ok_or_else(|| format!("module {} base overflow", inp.name))?;
            if let Some(j) = used.iter().position(|r| r.0 < end && b < r.1) {
                return Err(format!(
                    "module {} base {b:#x} overlaps module {} load range",
                    inp.name, inputs[j].name
                ));
            }
            bases[i] = b;
            used.push((b, end));
        }
    }
    let mut next_auto: u32 = 0x0100_0000;
    for (i, inp) in inputs.iter().enumerate() {
        if inp.base.is_some() {
            continue;
        }
        loop {
            let b = align_up(next_auto, 0x10000);
            let end = b.checked_add(inp.elf.image_end).ok_or_else(|| {
                format!("module {} auto base overflow", inp.name)
            })?;
            let next = align_up(end.max(b.wrapping_add(0x10000)), 0x10000);
            if used.iter().any(|r| r.0 < end && b < r.1) {
                next_auto = next;
                continue;
            }
            bases[i] = b;
            used.push((b, end));
            next_auto = next;
            break;
        }
    }
    Ok(bases)
}
fn tls_layouts_for(
    inputs: &[LinkInput],
    bases: &[u32],
) -> Vec<Option<TlsModuleLayout>> {
    let mut layouts: Vec<Option<TlsModuleLayout>> = inputs
        .iter()
        .enumerate()
        .map(|(i, inp)| {
            let mut tls = TlsModuleLayout::from_elf(
                &inp.elf,
                bases[i],
                Some(inp.tls_module_id.unwrap_or((i + 1) as u32)),
                inp.tls_tp_offset,
            )?;
            for (name, m, o) in &inp.tls_symbols {
                tls.symbol_bindings.insert(name.clone(), (*m, *o));
            }
            Some(tls)
        })
        .collect();
    let id_to_tp: BTreeMap<u32, i32> = layouts
        .iter()
        .flatten()
        .map(|t| (t.module_id, t.tp_offset))
        .collect();
    for tls in layouts.iter_mut().flatten() {
        let binds: Vec<(String, u32)> = tls
            .symbol_bindings
            .iter()
            .map(|(n, (m, _))| (n.clone(), *m))
            .collect();
        for (name, m) in binds {
            if let Some(&tp) = id_to_tp.get(&m) {
                tls.symbol_tp_offsets.insert(name, tp);
            }
        }
    }
    layouts
}
fn make_def(
    inp: &LinkInput,
    mi: usize,
    s: &Symbol,
    base: u32,
    tls: Option<&TlsModuleLayout>,
    tls_off: Option<u32>,
) -> SymbolDef {
    let addr = if s.shndx == SHN_ABS {
        s.value
    } else {
        base.wrapping_add(s.value)
    };
    SymbolDef {
        name: norm_name(&s.name).to_string(),
        module: mi,
        module_name: inp.name.clone(),
        local_addr: s.value,
        addr,
        size: s.size,
        sym_type: s.st_type,
        bind: s.bind,
        tls_module_id: tls.map(|t| t.module_id),
        tls_offset: tls_off,
        tls_tp_offset: tls.map(|t| t.tp_offset),
    }
}
fn build_symbols(
    inputs: &[LinkInput],
    bases: &[u32],
    tls_layouts: &[Option<TlsModuleLayout>],
) -> BTreeMap<String, SymbolDef> {
    let mut symbols: BTreeMap<String, SymbolDef> = BTreeMap::new();
    for (mi, inp) in inputs.iter().enumerate() {
        for s in &inp.elf.symbols {
            if s.shndx == 0
                || s.name.is_empty()
                || (s.bind != STB_GLOBAL && s.bind != STB_WEAK)
                || matches!(s.st_type, 3 | 4)
            {
                continue;
            }
            let name = norm_name(&s.name).to_string();
            if name.is_empty() {
                continue;
            }
            let tls = if s.st_type == STT_TLS {
                tls_layouts[mi].as_ref()
            } else {
                None
            };
            let off = (s.st_type == STT_TLS).then_some(s.value);
            let def = make_def(inp, mi, s, bases[mi], tls, off);
            if symbols
                .get(&name)
                .map_or(true, |e| e.bind == STB_WEAK && def.bind == STB_GLOBAL)
            {
                symbols.insert(name, def);
            }
        }
    }
    symbols
}
fn find_copy_def(
    inputs: &[LinkInput],
    bases: &[u32],
    symbols: &BTreeMap<String, SymbolDef>,
    name: &str,
    skip: usize,
) -> Option<SymbolDef> {
    if let Some(d) = symbols.get(name).filter(|d| d.module != skip) {
        return Some(d.clone());
    }
    for (j, other) in inputs.iter().enumerate() {
        if j == skip {
            continue;
        }
        if let Some(s) = other.elf.symbols.iter().find(|s| {
            s.shndx != 0
                && !s.name.is_empty()
                && norm_name(&s.name) == name
                && (s.bind == STB_GLOBAL || s.bind == STB_WEAK)
        }) {
            return Some(make_def(other, j, s, bases[j], None, None));
        }
    }
    None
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
            return Err(format!(
                "module {} image exceeds combined image",
                inp.name
            ));
        }
        memory_image[start..end].copy_from_slice(&inp.elf.image);
    }
    let (mut global_imports, mut global_data) = (Vec::new(), Vec::new());
    let (mut fn_idx, mut data_idx) = (BTreeMap::new(), BTreeMap::new());
    let mut combined_got: BTreeMap<u32, Target> = BTreeMap::new();
    let mut combined_plt: BTreeMap<u32, Target> = BTreeMap::new();
    let mut combined_applied: BTreeMap<u32, usize> = BTreeMap::new();
    let (mut combined_unresolved, mut combined_textrel) = (Vec::new(), 0usize);
    let (mut linked_modules, mut module_metas, mut ctor_entries) =
        (Vec::new(), Vec::new(), Vec::new());
    for (mi, inp) in inputs.iter().enumerate() {
        let (elf, base) = (&inp.elf, bases[mi]);
        let self_tls = tls_layouts[mi].as_ref();
        let self_tls_mod =
            self_tls.map(|t| t.module_id).unwrap_or((mi + 1) as u32);
        let self_tls_tp = self_tls.map(|t| t.tp_offset).unwrap_or(0);
        let (mut applied, mut unresolved) = (BTreeMap::new(), Vec::new());
        let textrel_count;
        {
            let mut sink = RelocSink {
                memory: &mut memory_image,
                imports: &mut global_imports,
                import_data: &mut global_data,
                fn_idx: &mut fn_idx,
                data_idx: &mut data_idx,
                got: &mut combined_got,
                applied: &mut applied,
                unresolved: &mut unresolved,
                synth_base,
                data_base,
                got_key_base: base,
                textrel_count: 0,
            };
            apply_relocs(elf, base, &mut sink, |r, addend, sink| {
                let name = norm_name(&r.sym_name).to_string();
                if r.r_type == R_386_COPY {
                    let size = if r.sym_size > 0 {
                        r.sym_size as usize
                    } else {
                        4
                    };
                    return match find_copy_def(
                        inputs, &bases, &symbols, &name, mi,
                    ) {
                        Some(d) => RelocOut::Copy(d.addr, size),
                        None => RelocOut::CopyUnresolved,
                    };
                }
                let off0 = if r.sym_type == STT_TLS {
                    r.sym_value
                } else {
                    0
                };
                if r.r_type == R_386_RELATIVE {
                    return RelocOut::Apply {
                        s: 0,
                        got: Some(Target::Internal(base.wrapping_add(addend))),
                        tls: (self_tls_mod, off0, self_tls_tp),
                    };
                }
                if r.r_type == R_386_NONE {
                    return RelocOut::None;
                }
                let own = r.sym_shndx != 0 && !name.is_empty();
                let ug = if name.is_empty() {
                    None
                } else if own {
                    symbols
                        .get(&name)
                        .filter(|d| d.module != mi && d.bind == STB_GLOBAL)
                } else {
                    symbols.get(&name)
                };
                let (mut s, mut got) = (0u32, None);
                let (mut tm, mut to, mut tp) =
                    (self_tls_mod, off0, self_tls_tp);
                let bind = if name.is_empty() {
                    None
                } else {
                    self_tls.and_then(|t| t.symbol_bindings.get(&name).copied())
                };
                if let Some(d) = ug {
                    s = d.addr;
                    if d.is_func() || r.r_type == R_386_JMP_SLOT {
                        got = Some(Target::Internal(d.addr));
                    }
                    if d.is_tls() {
                        tm = d.tls_module_id.unwrap_or(self_tls_mod);
                        to = d.tls_offset.unwrap_or(r.sym_value);
                        tp = d.tls_tp_offset.unwrap_or(self_tls_tp);
                    }
                } else if own {
                    s = if r.sym_shndx == SHN_ABS {
                        r.sym_value
                    } else {
                        base.wrapping_add(r.sym_value)
                    };
                    if r.sym_type == STT_FUNC || r.r_type == R_386_JMP_SLOT {
                        got = Some(Target::Internal(s));
                    }
                    if r.sym_type == STT_TLS {
                        tm = self_tls
                            .map(|t| t.module_id)
                            .unwrap_or(self_tls_mod);
                        to = r.sym_value;
                        tp = self_tls
                            .map(|t| t.tp_offset)
                            .unwrap_or(self_tls_tp);
                    }
                } else if r.sym_type == STT_TLS
                    || TlsModuleLayout::is_tls_reloc(r.r_type)
                    || bind.is_some()
                {
                    if let Some((m, o)) = bind {
                        tm = m;
                        to = o;
                        tp = self_tls
                            .and_then(|t| {
                                t.symbol_tp_offsets.get(&name).copied()
                            })
                            .unwrap_or(self_tls_tp);
                    } else if name == "g_nThreadID" {
                        tm = self_tls_mod;
                        to = 8;
                        tp = self_tls_tp;
                    }
                } else if r.sym_bind == STB_WEAK {
                    s = 0;
                } else if !name.is_empty() && r.is_undefined_func() {
                    let sb = sink.synth_base;
                    let i = alloc_fn_import(
                        &mut sink.imports,
                        &mut sink.fn_idx,
                        sb,
                        &name,
                    );
                    s = sink.imports[i].stub_addr;
                    got = Some(Target::ImportFn(i));
                } else if !name.is_empty() && r.is_undefined_data() {
                    let db = sink.data_base;
                    let i = alloc_data_import(
                        &mut sink.import_data,
                        &mut sink.data_idx,
                        db,
                        &name,
                    );
                    s = sink.import_data[i].addr;
                    got = Some(Target::ImportData(i));
                }
                RelocOut::Apply {
                    s,
                    got,
                    tls: (tm, to, tp),
                }
            });
            textrel_count = sink.textrel_count;
        }
        combined_plt.extend(scan_plt(elf, base, |got_abs| {
            combined_got.get(&got_abs).copied()
        }));
        let mut ctor_loaded = Vec::new();
        for (local, loaded) in read_init_array(elf, base, &memory_image) {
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
        let image_offset = base.wrapping_sub(image_base);
        let image_end = base.wrapping_add(inp.elf.image_end);
        let tls_module_id = tls_layouts[mi].as_ref().map(|t| t.module_id);
        module_metas.push(ModuleMeta {
            path: inp.path.clone(),
            name: inp.name.clone(),
            load_base: base,
            image_offset,
            image_size: inp.elf.image_end,
            image_end,
            tls_module_id,
            ctors: ctor_loaded.clone(),
        });
        linked_modules.push(LinkedModule {
            path: inp.path.clone(),
            name: inp.name.clone(),
            elf: inp.elf.clone(),
            base,
            image_offset,
            image_size: inp.elf.image_end,
            image_end,
            tls: tls_layouts[mi].clone(),
            tls_module_id,
            ctors: ctor_loaded,
            applied,
            textrel_count,
            unresolved,
        });
    }
    ctor_entries.sort_by_key(|c| c.module == 0);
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
        self.modules
            .iter()
            .position(|m| {
                addr >= m.base && addr.wrapping_sub(m.base) < m.elf.image_end
            })
            .map(|i| (i, addr.wrapping_sub(self.modules[i].base)))
    }
    fn root_for(&self, mi: usize, local: u32, name: String) -> LinkRoot {
        let m = &self.modules[mi];
        LinkRoot {
            module: mi,
            module_name: m.name.clone(),
            local_addr: local,
            loaded_addr: m.base.wrapping_add(local),
            name,
        }
    }
    fn symbol_root(
        &self,
        module: Option<usize>,
        spec: &str,
    ) -> Result<LinkRoot, String> {
        let lookup_in = |mi: usize| -> Option<(u32, String)> {
            let syms = &self.modules[mi].elf.symbols;
            if let Some(s) = syms
                .iter()
                .find(|s| s.shndx != 0 && !s.name.is_empty() && s.name == spec)
            {
                if s.is_func() || s.st_type == 0 {
                    return Some((s.value, s.name.clone()));
                }
            }
            if let Some(s) = syms.iter().find(|s| {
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
            return Ok(self.root_for(mi, local, name));
        }
        if let Some(mi) =
            (0..self.modules.len()).find(|&mi| lookup_in(mi).is_some())
        {
            let (local, name) = lookup_in(mi).unwrap();
            return Ok(self.root_for(mi, local, name));
        }
        Err(format!("symbol not found: {spec}"))
    }
    fn address_root(
        &self,
        module: Option<usize>,
        raw: u32,
    ) -> Result<LinkRoot, String> {
        let name = format!("0x{raw:x}");
        if let Some(mi) = module {
            let base = self.modules[mi].base;
            let local = if raw >= base
                && raw.wrapping_sub(base) < self.modules[mi].elf.image_end
            {
                raw.wrapping_sub(base)
            } else {
                raw
            };
            return Ok(self.root_for(mi, local, name));
        }
        if let Some((mi, local)) = self.find_module_local(raw) {
            return Ok(self.root_for(mi, local, name));
        }
        if raw < self.modules[0].elf.image_end {
            return Ok(self.root_for(0, raw, name));
        }
        Err(format!("address {raw:#x} is not inside any loaded module"))
    }
    /// Resolve the positional CLI target (always rooted in the primary module).
    pub fn resolve_primary_root(
        &self,
        target: &str,
    ) -> Result<LinkRoot, String> {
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
                let mi = self.module_index_by_spec(m).ok_or_else(|| {
                    format!("unknown module spec {m} in root {spec}")
                })?;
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
    let sh = |v: &mut u32| *v = v.wrapping_add(base);
    sh(&mut out.func.addr);
    for b in &mut out.func.blocks {
        sh(&mut b.start);
        for op in &mut b.ops {
            match op {
                Op::Call { target, ret } => {
                    sh(target);
                    sh(ret);
                }
                Op::CallIndirect { ret, .. } | Op::CallLocal { ret } => sh(ret),
                _ => {}
            }
        }
        match &mut b.term {
            Term::Goto(t) | Term::TailCall(t) => sh(t),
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
                sh(target);
                sh(fallthrough);
            }
            _ => {}
        }
    }
    for t in &mut out.traps {
        sh(&mut t.func);
        sh(&mut t.addr);
    }
    for i in &mut out.insns {
        sh(&mut i.addr);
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
    let first = &roots[0];
    let size = ctxs[first.module]
        .internal_fn_size(first.local_addr)
        .unwrap_or(0);
    if size == 0 {
        return Err(format!(
            "no FDE/sized function at {:#x} (module {})",
            first.loaded_addr, first.module_name
        ));
    }
    let (mut queue, mut seen) =
        (VecDeque::<u32>::new(), BTreeMap::<u32, ()>::new());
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
    let (mut funcs, mut traps, mut root_insns) =
        (Vec::<FunctionIR>::new(), Vec::new(), Vec::new());
    while let Some(addr) = queue.pop_front() {
        let Some((mi, local)) = linked.find_module_local(addr) else {
            continue;
        };
        if funcs.len() >= max_funcs {
            traps.push(max_funcs_trap(addr, max_funcs));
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
        func_size: size,
        root: 0,
        funcs,
        traps,
        insns: root_insns,
    })
}
/// Constructor addresses for a single ELF image at `base`.
pub fn parse_ctors_at(elf: &Elf32, base: u32, memory: &[u8]) -> Vec<u32> {
    read_init_array(elf, base, memory)
        .into_iter()
        .map(|(_, loaded)| loaded)
        .collect()
}
