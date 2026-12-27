#![recursion_limit = "256"]

use std::collections::BTreeMap;
use std::path::PathBuf;

use std::collections::BTreeSet;

use lifter_core::{
    eh_frame,
    elf::Elf32,
    ir::{AtomicData, Block, Op, Term},
    lift::{self, LiftCtx},
    link::{self, LinkInput, LinkRoot, LinkedImage},
    reloc::{LoadedImage, Target, TlsModuleLayout},
    wasm::{DataInitMode, EmitConfig, ExternRange, emit_module_with_config},
};

#[derive(Default)]
struct AtomicStats {
    sites: usize,
    by_kind: BTreeMap<String, usize>,
    by_width: BTreeMap<String, usize>,
    by_class: BTreeMap<String, usize>,
    statically_aligned: usize,
    runtime_alignment_checked: usize,
}

impl AtomicStats {
    fn add_op(&mut self, a: &AtomicData) {
        self.sites += 1;
        *self.by_kind.entry(format!("{:?}", a.kind)).or_insert(0) += 1;
        *self.by_width.entry(format!("{}", a.width * 8)).or_insert(0) += 1;
        *self.by_class.entry(a.class().to_string()).or_insert(0) += 1;
        if a.statically_aligned() {
            self.statically_aligned += 1;
        } else {
            self.runtime_alignment_checked += 1;
        }
    }
    fn add_blocks(&mut self, blocks: &[Block]) {
        for b in blocks {
            for op in &b.ops {
                if let Op::Atomic(a) = op {
                    self.add_op(a);
                }
            }
        }
    }
    fn to_json(&self, unsupported_traps: usize) -> serde_json::Value {
        let cas_fallback: usize = self
            .by_class
            .iter()
            .filter(|(k, _)| k.starts_with("cas_loop"))
            .map(|(_, v)| *v)
            .sum();
        let unaligned = self.runtime_alignment_checked;
        serde_json::json!({
            "total_sites": self.sites,
            "sites": self.sites,
            "by_kind": self.by_kind,
            "by_width_bits": self.by_width,
            "by_class": self.by_class,
            "statically_aligned": self.statically_aligned,
            "runtime_alignment_checked": self.runtime_alignment_checked,
            "unaligned": unaligned,
            "cas_fallback": cas_fallback,
            "direct_atomic": self.sites.saturating_sub(cas_fallback),
            "unaligned_fallback": "env.__atomic_unaligned_rmw runtime helper (alignment guard on every dynamic site)",
            "unsupported": unsupported_traps,
        })
    }
}

fn is_atomic_trap(t: &lifter_core::ir::TrapInfo) -> bool {
    t.reason.starts_with("atomic:")
}

#[derive(Default)]
struct CliOpts {
    shared_memory: bool,
    memory_min_pages: Option<u32>,
    max_memory_pages: Option<u32>,
    data_init: Option<String>,
    memory_image_out: Option<PathBuf>,
    init_flag_addr: Option<u32>,
    atomics: bool,
    strict_atomics: bool,
    tso_fences: bool,
    tls_layout: bool,
    tls_module_id: Option<u32>,
    tls_tp_offset: Option<i32>,
    tls_symbols: Vec<(String, u32, u32)>,
    load_base: u32,
    load_base_set: bool,
    extern_base: Option<u32>,
    extern_size: Option<u32>,
    link_elfs: Vec<PathBuf>,
    link_bases: Vec<(String, u32)>,
    link_tls_module_ids: Vec<(String, u32)>,
    roots: Vec<String>,
}

fn parse_u32(s: &str) -> Result<u32, String> {
    if let Some(h) = s.strip_prefix("0x") {
        u32::from_str_radix(h, 16).map_err(|e| format!("bad number {s}: {e}"))
    } else {
        s.parse::<u32>().map_err(|e| format!("bad number {s}: {e}"))
    }
}
fn parse_i32(s: &str) -> Result<i32, String> {
    if let Some(h) = s.strip_prefix("0x") {
        u32::from_str_radix(h, 16)
            .map(|v| v as i32)
            .map_err(|e| format!("bad number {s}: {e}"))
    } else {
        s.parse::<i32>().map_err(|e| format!("bad number {s}: {e}"))
    }
}

fn parse_cli(args: &[String]) -> Result<(Vec<String>, CliOpts), String> {
    let mut pos = Vec::new();
    let mut opt = CliOpts {
        atomics: true,
        ..Default::default()
    };
    let mut i = 0usize;
    let take_val = |args: &[String], i: &mut usize, name: &str| -> Result<String, String> {
        if *i + 1 >= args.len() {
            return Err(format!("missing value for {name}"));
        }
        *i += 1;
        Ok(args[*i].clone())
    };
    while i < args.len() {
        let a = args[i].as_str();
        let (name, inline) = match a.split_once('=') {
            Some((n, v)) => (n, Some(v.to_string())),
            None => (a, None),
        };
        let val = |i: &mut usize| -> Result<String, String> {
            match &inline {
                Some(v) => Ok(v.clone()),
                None => take_val(args, i, name),
            }
        };
        match name {
            "--shared-memory" => opt.shared_memory = true,
            "--atomics" => opt.atomics = true,
            "--no-atomics" => opt.atomics = false,
            "--strict-atomics" => opt.strict_atomics = true,
            "--tso-fences" => opt.tso_fences = true,
            "--tls-layout" => opt.tls_layout = true,
            "--memory-pages" | "--min-memory-pages" => {
                opt.memory_min_pages = Some(parse_u32(&val(&mut i)?)?)
            }
            "--max-memory-pages" => opt.max_memory_pages = Some(parse_u32(&val(&mut i)?)?),
            "--data-init" => opt.data_init = Some(val(&mut i)?),
            "--memory-image-out" => opt.memory_image_out = Some(PathBuf::from(val(&mut i)?)),
            "--init-flag-addr" => opt.init_flag_addr = Some(parse_u32(&val(&mut i)?)?),
            "--tls-module-id" => opt.tls_module_id = Some(parse_u32(&val(&mut i)?)?),
            "--tls-tp-offset" => opt.tls_tp_offset = Some(parse_i32(&val(&mut i)?)?),
            "--load-base" => {
                opt.load_base = parse_u32(&val(&mut i)?)?;
                opt.load_base_set = true;
            }
            "--extern-base" => opt.extern_base = Some(parse_u32(&val(&mut i)?)?),
            "--extern-size" => opt.extern_size = Some(parse_u32(&val(&mut i)?)?),
            "--link-elf" => opt.link_elfs.push(PathBuf::from(val(&mut i)?)),
            "--link-base" => {
                let v = val(&mut i)?;
                let (p, a) = v
                    .split_once('=')
                    .ok_or_else(|| format!("bad --link-base {v} (expected PATH=ADDR)"))?;
                opt.link_bases.push((p.to_string(), parse_u32(a)?));
            }
            "--link-tls-module-id" => {
                let v = val(&mut i)?;
                let (p, n) = v
                    .split_once('=')
                    .ok_or_else(|| format!("bad --link-tls-module-id {v} (expected PATH=N)"))?;
                opt.link_tls_module_ids.push((p.to_string(), parse_u32(n)?));
            }
            "--root" => opt.roots.push(val(&mut i)?),
            "--tls-symbol" => {
                let v = val(&mut i)?;
                let (name, rest) = v
                    .split_once('=')
                    .ok_or_else(|| format!("bad --tls-symbol {v}"))?;
                let (m, o) = rest
                    .split_once(':')
                    .ok_or_else(|| format!("bad --tls-symbol {v}"))?;
                opt.tls_symbols
                    .push((name.to_string(), parse_u32(m)?, parse_u32(o)?));
            }
            _ if name.starts_with("--") => return Err(format!("unknown option {name}")),
            _ => pos.push(a.to_string()),
        }
        i += 1;
    }
    Ok((pos, opt))
}

fn tls_json(loaded: &LoadedImage) -> serde_json::Value {
    match &loaded.tls {
        Some(t) => serde_json::json!({
            "module_id": t.module_id,
            "tp_offset": t.tp_offset,
            "tp_offset_hex": format!("{:#x}", t.tp_offset as u32),
            "tdata_ptr": format!("{:#x}", t.tdata_ptr),
            "tdata_size": t.tdata_size,
            "tbss_size": t.tbss_size,
            "tls_align": t.tls_align,
            "tdata_hex": t.tdata.iter().map(|b| format!("{b:02x}")).collect::<String>(),
        }),
        None => serde_json::Value::Null,
    }
}

fn parse_target(elf: &Elf32, s: &str, load_base: u32) -> Result<(u32, String), String> {
    if let Some(sym) = elf.find_func(s) {
        return Ok((sym.value, sym.name.clone()));
    }
    if let Some(rest) = s.strip_prefix("0x") {
        let raw = u32::from_str_radix(rest, 16).map_err(|e| format!("bad address {s}: {e}"))?;
        let addr = if load_base != 0 && raw >= load_base && raw - load_base < elf.image_end {
            raw - load_base
        } else {
            raw
        };
        return Ok((addr, format!("0x{addr:x}")));
    }
    Err(format!("symbol not found: {s}"))
}

fn do_lift(
    elf: &Elf32,
    loaded: &LoadedImage,
    cfg: &EmitConfig,
    opts: &CliOpts,
    target: &str,
    wasm_out: &PathBuf,
    meta_out: &PathBuf,
    max_funcs: usize,
) -> Result<(), Box<dyn std::error::Error>> {
    let (addr, name) = parse_target(elf, target, loaded.base)?;
    let fdes = eh_frame::parse_fdes(elf).map_err(|e| format!("eh_frame: {e}"))?;
    let prog =
        lift::lift_program_with_extern(elf, loaded, addr, &name, max_funcs, cfg.extern_range)?;
    let (wasm, _wat) = emit_module_with_config(loaded, &prog, cfg)?;
    std::fs::write(wasm_out, &wasm)?;
    let mut memory_image_file: Option<String> = None;
    if matches!(cfg.data_init, DataInitMode::HostImageOnce) {
        let p = opts
            .memory_image_out
            .clone()
            .unwrap_or_else(|| PathBuf::from(format!("{}.mem", wasm_out.display())));
        let image = &loaded.memory_image[loaded.base as usize..];
        std::fs::write(&p, image)?;
        memory_image_file = Some(p.display().to_string());
    }
    let mut astats = AtomicStats::default();
    for f in &prog.funcs {
        astats.add_blocks(&f.blocks);
    }
    let atomic_unsupported = prog.traps.iter().filter(|t| is_atomic_trap(t)).count();
    let has_atomics = astats.sites > 0;
    let mut exports: Vec<&str> = if cfg.shared_memory {
        vec![
            "run",
            "eax..edi",
            "cf..af",
            "xmm0..xmm7",
            "fs_base",
            "gs_base",
        ]
    } else {
        vec![
            "memory",
            "run",
            "eax..edi",
            "cf..af",
            "xmm0..xmm7",
            "fs_base",
            "gs_base",
        ]
    };
    if matches!(cfg.data_init, DataInitMode::PassiveOnce { .. }) {
        exports.push("__init_memory_once");
    }
    exports.push("p2w_has_addr");
    exports.push("p2w_invoke");
    let (all_funcs, sized_funcs) = elf.symbol_count_funcs();
    let reloc: Vec<(String, usize)> = elf
        .reloc_counts
        .iter()
        .map(|(k, v)| (format!("R_386_{k}"), *v))
        .collect();
    let applied: Vec<(String, usize)> = loaded
        .applied
        .iter()
        .map(|(k, v)| (format!("R_386_{k}"), *v))
        .collect();
    let lifted_funcs: Vec<_> = prog.funcs.iter().map(|f| serde_json::json!({
        "addr": format!("{:#x}", f.addr), "size": f.size, "blocks": f.blocks.len(), "insns": f.insn_count,
    })).collect();
    let traps: Vec<_> = prog
        .traps
        .iter()
        .map(|t| {
            serde_json::json!({
                "func": format!("{:#x}", t.func), "addr": format!("{:#x}", t.addr), "len": t.len,
                "text": t.text, "reason": t.reason,
            })
        })
        .collect();
    let imports: Vec<_> = loaded
        .imports
        .iter()
        .map(|i| serde_json::json!({"name": i.name, "stub": format!("{:#x}", i.stub_addr)}))
        .collect();
    let import_data: Vec<_> = loaded
        .import_data
        .iter()
        .map(|d| serde_json::json!({"name": d.name, "addr": format!("{:#x}", d.addr)}))
        .collect();
    let ir_ops: usize = prog
        .funcs
        .iter()
        .flat_map(|f| f.blocks.iter())
        .map(|b| b.ops.len() + 1)
        .sum();
    let mut used_imports: BTreeSet<String> = BTreeSet::new();
    let mut indirect_ops = 0usize;
    for f in &prog.funcs {
        for b in &f.blocks {
            if matches!(b.term, Term::IndirectJump(_)) {
                indirect_ops += 1;
            }
            for op in &b.ops {
                if matches!(op, Op::CallIndirect { .. }) {
                    indirect_ops += 1;
                }
                if let Op::Call { target, .. } = op {
                    if let Some(Target::ImportFn(i)) = loaded.plt_targets.get(target).copied() {
                        used_imports.insert(loaded.imports[i].name.clone());
                    } else if let Some(i) = loaded.find_import_stub(*target) {
                        used_imports.insert(loaded.imports[i].name.clone());
                    }
                }
            }
            if let Term::CondTail { target, .. } | Term::TailCall(target) = b.term {
                if let Some(Target::ImportFn(i)) = loaded.plt_targets.get(&target).copied() {
                    used_imports.insert(loaded.imports[i].name.clone());
                }
            }
        }
    }
    let mut runtime_imports: Vec<&str> = Vec::new();
    if has_atomics && cfg.atomics {
        runtime_imports.push("__atomic_unaligned_rmw");
    }
    if cfg.extern_range.is_some() {
        runtime_imports.push("__p2w_external_call");
    }
    let mut meta = serde_json::json!({
        "input": "elf32",
        "elf_class": "ELF32", "machine": "EM_386",
        "image_end": format!("{:#x}", elf.image_end),
        "loadBase": loaded.base,
        "load_base_hex": format!("{:#x}", loaded.base),
        "image_bytes": elf.image.len(),
        "eh_frame_fdes": fdes.len(),
        "needed": elf.needed,
        "reloc_counts": reloc,
        "reloc_applied": applied,
        "textrel_count": loaded.textrel_count,
        "unresolved": loaded.unresolved,
        "symtab_funcs_total": all_funcs,
        "symtab_funcs_with_size": sized_funcs,
        "symbol": name,
        "func_addr": format!("{:#x}", prog.func_addr),
        "func_addr_loaded": format!("{:#x}", loaded.base.wrapping_add(prog.func_addr)),
        "memory_image_offset": loaded.base,
        "memory_image_size": loaded.memory_image.len().saturating_sub(loaded.base as usize),
        "func_size": prog.func_size,
        "x86_instructions": prog.insns.len(),
        "ir_ops": ir_ops,
        "lifted_functions": lifted_funcs,
        "traps": traps,
        "indirect_ops": indirect_ops,
        "imports": imports,
        "used_imports": used_imports,
        "external_data": import_data,
        "wasm_bytes": wasm.len(),
        "memory_pages": loaded.memory_pages(),
        "memory_min_pages": cfg.memory_min_pages,
        "memory_max_pages": cfg.memory_max_pages,
        "shared_memory": cfg.shared_memory,
        "tso_fences": cfg.tso_fences,
        "data_init": match &cfg.data_init {
            DataInitMode::Active => serde_json::json!("active"),
            DataInitMode::HostImageOnce => serde_json::json!("host-once"),
            DataInitMode::PassiveOnce { init_flag_addr } => serde_json::json!({"mode":"passive-once","init_flag_addr":format!("{init_flag_addr:#x}")}),
        },
        "memory_image_file": memory_image_file,
        "tls": tls_json(loaded),
        "atomics": astats.to_json(atomic_unsupported),
        "atomic_classification": astats.to_json(atomic_unsupported),
        "runtime_imports": runtime_imports,
        "exports": exports,
        "unsupported_policy": "trap stub (wasm unreachable) + meta record; lifting continues",
        "coverage": "eh_frame FDE boundaries, integer 8/16/32 ops+flags, Jcc/Jmp/Call/Ret/Loop, stack/frame, SSE2 core, PLT/GOT imports, relocations/TEXTREL, TLS relocs/fs/gs, lock atomics/cmpxchg8b/fences, shared memory/passive-once init",
        "unimplemented": ["x87 (trap stub)", "C++ exceptions/LSDA unwinding", "some SSE4/VEX/shuffle/packed-shift-by-xmm", "indirect jump tables only heuristically dispatched", "unaligned runtime fallback requires runtime-threads env.__atomic_unaligned_rmw (CP1)"],
    });
    if let Some(r) = cfg.extern_range {
        meta["extern_range"] = serde_json::json!({
            "base": format!("{:#x}", r.base),
            "base_u32": r.base,
            "size": r.size,
            "size_hex": format!("{:#x}", r.size),
            "end": format!("{:#x}", r.end_exclusive()),
            "import": "__p2w_external_call",
        });
    }
    std::fs::write(meta_out, serde_json::to_string_pretty(&meta)?)?;
    println!(
        "lifted {name} @ {:#x} size={} funcs={} insns={} ir_ops={} traps={} imports={} -> {} bytes wasm",
        prog.func_addr,
        prog.func_size,
        prog.funcs.len(),
        prog.insns.len(),
        ir_ops,
        prog.traps.len(),
        loaded.imports.len(),
        wasm.len()
    );
    if prog.traps.is_empty() {
        for i in &prog.insns {
            println!("  {:#06x}  {}", i.addr, i.text);
        }
    } else {
        for t in prog.traps.iter().take(20) {
            println!(
                "  TRAP func={:#x} addr={:#x} '{}': {}",
                t.func, t.addr, t.text, t.reason
            );
        }
    }
    Ok(())
}

fn paths_match(a: &str, b: &str) -> bool {
    if a == b {
        return true;
    }
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(x), Ok(y)) => x == y,
        _ => false,
    }
}

fn lookup_path_addr(list: &[(String, u32)], path: &str) -> Option<u32> {
    list.iter()
        .find(|(p, _)| paths_match(p, path))
        .map(|(_, v)| *v)
}

fn module_name_for_path(p: &PathBuf, idx: usize) -> String {
    p.file_stem()
        .or_else(|| p.file_name())
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| format!("module{idx}"))
}

fn sym_type_name(t: u8) -> &'static str {
    match t {
        0 => "NOTYPE",
        1 => "OBJECT",
        2 => "FUNC",
        6 => "TLS",
        10 => "IFUNC",
        _ => "OTHER",
    }
}

fn bind_name(b: u8) -> &'static str {
    match b {
        1 => "GLOBAL",
        2 => "WEAK",
        _ => "LOCAL",
    }
}

fn do_lift_linked(
    linked: &LinkedImage,
    roots: &[LinkRoot],
    cfg: &EmitConfig,
    opts: &CliOpts,
    wasm_out: &PathBuf,
    meta_out: &PathBuf,
    max_funcs: usize,
) -> Result<(), Box<dyn std::error::Error>> {
    let prog = link::lift_linked_program(linked, roots, max_funcs, cfg.extern_range)?;
    let (wasm, _wat) = emit_module_with_config(&linked.loaded, &prog, cfg)?;
    std::fs::write(wasm_out, &wasm)?;
    let mut memory_image_file: Option<String> = None;
    if matches!(cfg.data_init, DataInitMode::HostImageOnce) {
        let p = opts
            .memory_image_out
            .clone()
            .unwrap_or_else(|| PathBuf::from(format!("{}.mem", wasm_out.display())));
        let image = &linked.loaded.memory_image[linked.loaded.base as usize..];
        std::fs::write(&p, image)?;
        memory_image_file = Some(p.display().to_string());
    }
    let mut astats = AtomicStats::default();
    for f in &prog.funcs {
        astats.add_blocks(&f.blocks);
    }
    let atomic_unsupported = prog.traps.iter().filter(|t| is_atomic_trap(t)).count();
    let has_atomics = astats.sites > 0;
    let func_addrs: BTreeSet<u32> = prog.funcs.iter().map(|f| f.addr).collect();
    let emitted_ctors = linked
        .loaded
        .ctors
        .iter()
        .filter(|c| func_addrs.contains(&c.addr.wrapping_sub(linked.loaded.addr_base)))
        .count();
    let mut exports: Vec<&str> = if cfg.shared_memory {
        vec![
            "run",
            "eax..edi",
            "cf..af",
            "xmm0..xmm7",
            "fs_base",
            "gs_base",
        ]
    } else {
        vec![
            "memory",
            "run",
            "eax..edi",
            "cf..af",
            "xmm0..xmm7",
            "fs_base",
            "gs_base",
        ]
    };
    if matches!(cfg.data_init, DataInitMode::PassiveOnce { .. }) {
        exports.push("__init_memory_once");
    }
    exports.push("p2w_has_addr");
    exports.push("p2w_invoke");
    if emitted_ctors > 0 {
        exports.push("__wasm_call_ctors");
    }

    let mut reloc_counts: BTreeMap<u32, usize> = BTreeMap::new();
    let mut all_funcs = 0usize;
    let mut sized_funcs = 0usize;
    let mut needed: BTreeSet<String> = BTreeSet::new();
    let mut fdes_total = 0usize;
    for m in &linked.modules {
        for (k, v) in &m.elf.reloc_counts {
            *reloc_counts.entry(*k).or_insert(0) += *v;
        }
        let (af, sf) = m.elf.symbol_count_funcs();
        all_funcs += af;
        sized_funcs += sf;
        for n in &m.elf.needed {
            needed.insert(n.clone());
        }
        if let Ok(fdes) = eh_frame::parse_fdes(&m.elf) {
            fdes_total += fdes.len();
        }
    }
    let reloc: Vec<(String, usize)> = reloc_counts
        .iter()
        .map(|(k, v)| (format!("R_386_{k}"), *v))
        .collect();
    let applied: Vec<(String, usize)> = linked
        .loaded
        .applied
        .iter()
        .map(|(k, v)| (format!("R_386_{k}"), *v))
        .collect();
    let lifted_funcs: Vec<_> = prog
        .funcs
        .iter()
        .map(|f| {
            serde_json::json!({
                "addr": format!("{:#x}", f.addr), "size": f.size, "blocks": f.blocks.len(), "insns": f.insn_count,
            })
        })
        .collect();
    let traps: Vec<_> = prog
        .traps
        .iter()
        .map(|t| {
            serde_json::json!({
                "func": format!("{:#x}", t.func), "addr": format!("{:#x}", t.addr), "len": t.len,
                "text": t.text, "reason": t.reason,
            })
        })
        .collect();
    let imports: Vec<_> = linked
        .loaded
        .imports
        .iter()
        .map(|i| serde_json::json!({"name": i.name, "stub": format!("{:#x}", i.stub_addr)}))
        .collect();
    let import_data: Vec<_> = linked
        .loaded
        .import_data
        .iter()
        .map(|d| serde_json::json!({"name": d.name, "addr": format!("{:#x}", d.addr)}))
        .collect();
    let ir_ops: usize = prog
        .funcs
        .iter()
        .flat_map(|f| f.blocks.iter())
        .map(|b| b.ops.len() + 1)
        .sum();
    let mut used_imports: BTreeSet<String> = BTreeSet::new();
    let mut indirect_ops = 0usize;
    for f in &prog.funcs {
        for b in &f.blocks {
            if matches!(b.term, Term::IndirectJump(_)) {
                indirect_ops += 1;
            }
            for op in &b.ops {
                if matches!(op, Op::CallIndirect { .. }) {
                    indirect_ops += 1;
                }
                if let Op::Call { target, .. } = op {
                    if let Some(Target::ImportFn(i)) = linked.loaded.plt_targets.get(target).copied()
                    {
                        if let Some(im) = linked.loaded.imports.get(i) {
                            used_imports.insert(im.name.clone());
                        }
                    } else if let Some(i) = linked.loaded.find_import_stub(*target) {
                        if let Some(im) = linked.loaded.imports.get(i) {
                            used_imports.insert(im.name.clone());
                        }
                    }
                }
            }
            if let Term::CondTail { target, .. } | Term::TailCall(target) = b.term {
                if let Some(Target::ImportFn(i)) = linked.loaded.plt_targets.get(&target).copied() {
                    if let Some(im) = linked.loaded.imports.get(i) {
                        used_imports.insert(im.name.clone());
                    }
                } else if let Some(i) = linked.loaded.find_import_stub(target) {
                    if let Some(im) = linked.loaded.imports.get(i) {
                        used_imports.insert(im.name.clone());
                    }
                }
            }
        }
    }
    let mut runtime_imports: Vec<&str> = Vec::new();
    if has_atomics && cfg.atomics {
        runtime_imports.push("__atomic_unaligned_rmw");
    }
    if cfg.extern_range.is_some() {
        runtime_imports.push("__p2w_external_call");
    }
    let modules_json: Vec<_> = linked
        .loaded
        .modules
        .iter()
        .enumerate()
        .map(|(i, m)| {
            let tls_mod = linked.modules.get(i).and_then(|lm| lm.tls.as_ref());
            let tls_val = match tls_mod {
                Some(t) => serde_json::json!({
                    "module_id": t.module_id,
                    "tp_offset": t.tp_offset,
                    "tp_offset_hex": format!("{:#x}", t.tp_offset as u32),
                    "tdata_ptr": format!("{:#x}", t.tdata_ptr),
                    "tdata_size": t.tdata_size,
                    "tbss_size": t.tbss_size,
                    "tls_align": t.tls_align,
                    "tdata_hex": t.tdata.iter().map(|b| format!("{b:02x}")).collect::<String>(),
                }),
                None => serde_json::Value::Null,
            };
            serde_json::json!({
                "name": m.name,
                "path": m.path,
                "loadBase": m.load_base,
                "loadBaseHex": format!("{:#x}", m.load_base),
                "imageOffset": m.image_offset,
                "imageSize": m.image_size,
                "imageEnd": format!("{:#x}", m.image_end),
                "tlsModuleId": m.tls_module_id,
                "ctors": m.ctors.iter().map(|c| format!("{c:#x}")).collect::<Vec<_>>(),
                "tls": tls_val,
            })
        })
        .collect();
    let symbols_json: serde_json::Map<String, serde_json::Value> = linked
        .symbols
        .iter()
        .map(|(name, d)| (name.clone(), serde_json::json!(format!("{:#x}", d.addr))))
        .collect();
    let symbol_info: serde_json::Map<String, serde_json::Value> = linked
        .symbols
        .iter()
        .map(|(name, d)| {
            (
                name.clone(),
                serde_json::json!({
                    "module": d.module,
                    "module_name": d.module_name,
                    "address": format!("{:#x}", d.addr),
                    "local": format!("{:#x}", d.local_addr),
                    "size": d.size,
                    "type": sym_type_name(d.sym_type),
                    "binding": bind_name(d.bind),
                    "tlsModuleId": d.tls_module_id,
                    "tlsOffset": d.tls_offset,
                }),
            )
        })
        .collect();
    let ctors_json: Vec<_> = linked
        .loaded
        .ctors
        .iter()
        .map(|c| {
            serde_json::json!({
                "module": c.module,
                "module_name": c.module_name,
                "addr": format!("{:#x}", c.addr),
                "local": format!("{:#x}", c.local_addr),
            })
        })
        .collect();
    let roots_json: Vec<_> = roots
        .iter()
        .map(|r| {
            serde_json::json!({
                "module": r.module,
                "module_name": r.module_name,
                "name": r.name,
                "addr": format!("{:#x}", r.loaded_addr),
                "local": format!("{:#x}", r.local_addr),
            })
        })
        .collect();
    let tls_modules_json: Vec<_> = linked
        .modules
        .iter()
        .enumerate()
        .filter_map(|(i, m)| {
            m.tls.as_ref().map(|t| {
                serde_json::json!({
                    "module": i,
                    "module_name": m.name,
                    "module_id": t.module_id,
                    "tp_offset": t.tp_offset,
                    "tdata_ptr": format!("{:#x}", t.tdata_ptr),
                    "tdata_size": t.tdata_size,
                    "tbss_size": t.tbss_size,
                    "tls_align": t.tls_align,
                    "tdata_hex": t.tdata.iter().map(|b| format!("{b:02x}")).collect::<String>(),
                })
            })
        })
        .collect();
    let root0 = &roots[0];
    let mut meta = serde_json::json!({
        "input": "elf32-multi",
        "link_mode": "multi-elf",
        "elf_class": "ELF32", "machine": "EM_386",
        "image_end": format!("{:#x}", linked.image_end),
        "loadBase": linked.loaded.base,
        "load_base_hex": format!("{:#x}", linked.loaded.base),
        "primaryLoadBase": linked.primary_base,
        "primary_load_base_hex": format!("{:#x}", linked.primary_base),
        "image_bytes": linked.loaded.memory_image.len().saturating_sub(linked.loaded.base as usize),
        "eh_frame_fdes": fdes_total,
        "needed": needed,
        "reloc_counts": reloc,
        "reloc_applied": applied,
        "textrel_count": linked.loaded.textrel_count,
        "unresolved": linked.loaded.unresolved,
        "symtab_funcs_total": all_funcs,
        "symtab_funcs_with_size": sized_funcs,
        "symbol": root0.name,
        "func_addr": format!("{:#x}", prog.func_addr),
        "func_addr_loaded": format!("{:#x}", prog.func_addr),
        "func_addr_local": format!("{:#x}", root0.local_addr),
        "root_module": root0.module,
        "memory_image_offset": linked.loaded.base,
        "memory_image_size": linked.loaded.memory_image.len().saturating_sub(linked.loaded.base as usize),
        "func_size": prog.func_size,
        "x86_instructions": prog.insns.len(),
        "ir_ops": ir_ops,
        "lifted_functions": lifted_funcs,
        "traps": traps,
        "indirect_ops": indirect_ops,
        "imports": imports,
        "used_imports": used_imports,
        "external_data": import_data,
        "wasm_bytes": wasm.len(),
        "memory_pages": linked.loaded.memory_pages(),
        "memory_min_pages": cfg.memory_min_pages,
        "memory_max_pages": cfg.memory_max_pages,
        "shared_memory": cfg.shared_memory,
        "tso_fences": cfg.tso_fences,
        "data_init": match &cfg.data_init {
            DataInitMode::Active => serde_json::json!("active"),
            DataInitMode::HostImageOnce => serde_json::json!("host-once"),
            DataInitMode::PassiveOnce { init_flag_addr } => serde_json::json!({"mode":"passive-once","init_flag_addr":format!("{init_flag_addr:#x}")}),
        },
        "memory_image_file": memory_image_file,
        "tls": tls_json(&linked.loaded),
        "tls_modules": tls_modules_json,
        "modules": modules_json,
        "symbols": symbols_json,
        "symbol_details": symbol_info,
        "ctors": ctors_json,
        "roots": roots_json,
        "atomics": astats.to_json(atomic_unsupported),
        "atomic_classification": astats.to_json(atomic_unsupported),
        "runtime_imports": runtime_imports,
        "exports": exports,
        "unsupported_policy": "trap stub (wasm unreachable) + meta record; lifting continues",
        "coverage": "multi-ELF disjoint bases, cross-module symbol/reloc resolution, PLT/GOT/JUMP_SLOT/GLOB_DAT/PC32/R_386_32/RELATIVE/TEXTREL/COPY, weak/versioned lookup, per-module TLS ids/cross-module TLS bindings, .init_array ctor dispatch (__wasm_call_ctors), combined host memory image",
        "unimplemented": ["x87 (trap stub)", "C++ exceptions/LSDA unwinding", "symbol visibility (STV_HIDDEN/PROTECTED) is ignored; first strong definition wins", "GNU symbol version matching uses base names only", "COPY relocs copy st_size bytes from strong definition but lazy PLT resolution is not modeled"],
    });
    if let Some(r) = cfg.extern_range {
        meta["extern_range"] = serde_json::json!({
            "base": format!("{:#x}", r.base),
            "base_u32": r.base,
            "size": r.size,
            "size_hex": format!("{:#x}", r.size),
            "end": format!("{:#x}", r.end_exclusive()),
            "import": "__p2w_external_call",
        });
    }
    std::fs::write(meta_out, serde_json::to_string_pretty(&meta)?)?;
    println!(
        "linked {} modules: lifted {} @ {:#x} size={} funcs={} insns={} ir_ops={} traps={} imports={} ctors={} -> {} bytes wasm",
        linked.modules.len(),
        root0.name,
        prog.func_addr,
        prog.func_size,
        prog.funcs.len(),
        prog.insns.len(),
        ir_ops,
        prog.traps.len(),
        linked.loaded.imports.len(),
        linked.loaded.ctors.len(),
        wasm.len()
    );
    if prog.traps.is_empty() {
        for i in &prog.insns {
            println!("  {:#06x}  {}", i.addr, i.text);
        }
    } else {
        for t in prog.traps.iter().take(20) {
            println!(
                "  TRAP func={:#x} addr={:#x} '{}': {}",
                t.func, t.addr, t.text, t.reason
            );
        }
    }
    Ok(())
}
fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    if args.len() >= 3 && args[1] == "list" {
        let bytes = std::fs::read(&args[2])?;
        let elf = Elf32::parse(&bytes).map_err(|e| format!("ELF parse: {e}"))?;
        let fdes = eh_frame::parse_fdes(&elf).map_err(|e| format!("eh_frame: {e}"))?;
        let sym_by_addr: BTreeMap<u32, String> = elf
            .symbols
            .iter()
            .filter(|s| s.from_symtab && s.is_func() && !s.name.is_empty())
            .map(|s| (s.value, s.name.clone()))
            .collect();
        let funcs: Vec<_> = fdes.iter().map(|f| serde_json::json!({
            "start": format!("{:#x}", f.start), "end": format!("{:#x}", f.end), "size": f.end - f.start,
            "sym": sym_by_addr.get(&f.start),
        })).collect();
        let (all_funcs, sized_funcs) = elf.symbol_count_funcs();
        let meta = serde_json::json!({
            "input": args[2], "fde_count": fdes.len(), "funcs": funcs,
            "symtab_funcs_total": all_funcs, "symtab_funcs_with_size": sized_funcs,
            "note": ".eh_frame FDE is the primary boundary source; .symtab is only used for names",
        });
        let out = args.get(3).cloned();
        let text = serde_json::to_string_pretty(&meta)?;
        if let Some(p) = out {
            std::fs::write(p, &text)?;
        } else {
            println!("{text}");
        }
        println!("eh_frame FDEs: {}", fdes.len());
        return Ok(());
    }
    if args.len() >= 3 && args[1] == "scan" {
        let bytes = std::fs::read(&args[2])?;
        let elf = Elf32::parse(&bytes).map_err(|e| format!("ELF parse: {e}"))?;
        let loaded = LoadedImage::load(&elf, 0).map_err(|e| format!("reloc: {e}"))?;
        let fdes = eh_frame::parse_fdes(&elf).map_err(|e| format!("eh_frame: {e}"))?;
        let ctx = LiftCtx::new(&elf, &loaded, &fdes);
        let mut astats = AtomicStats::default();
        let mut atomic_traps = 0usize;
        let mut lock_prefix_sites = 0usize;
        let mut lock_addrs: BTreeSet<u32> = BTreeSet::new();
        let lock_scan = lift::scan_lock_sites(&elf, &loaded);
        fn is_sse(t: &str) -> bool {
            let p = t.split(' ').next().unwrap_or("");
            matches!(
                p,
                "movaps"
                    | "movups"
                    | "movapd"
                    | "movupd"
                    | "movdqa"
                    | "movdqu"
                    | "movss"
                    | "movsd"
                    | "movd"
                    | "movq"
                    | "addps"
                    | "addpd"
                    | "addss"
                    | "addsd"
                    | "subps"
                    | "subpd"
                    | "subss"
                    | "subsd"
                    | "mulps"
                    | "mulpd"
                    | "mulss"
                    | "mulsd"
                    | "divps"
                    | "divpd"
                    | "divss"
                    | "divsd"
                    | "sqrtps"
                    | "sqrtpd"
                    | "sqrtss"
                    | "sqrtsd"
                    | "cmpps"
                    | "cmppd"
                    | "cmpss"
                    | "cmpsd"
                    | "cvtsi2ss"
                    | "cvtsi2sd"
                    | "cvttss2si"
                    | "cvttsd2si"
                    | "cvtss2si"
                    | "cvtsd2si"
                    | "cvtss2sd"
                    | "cvtsd2ss"
                    | "cvtdq2ps"
                    | "cvtdq2pd"
                    | "cvttps2dq"
                    | "ucomiss"
                    | "ucomisd"
                    | "comiss"
                    | "comisd"
                    | "movmskps"
                    | "movmskpd"
                    | "andps"
                    | "andpd"
                    | "andnps"
                    | "andnpd"
                    | "orps"
                    | "orpd"
                    | "xorps"
                    | "xorpd"
                    | "pand"
                    | "pandn"
                    | "por"
                    | "pxor"
                    | "paddb"
                    | "paddw"
                    | "paddd"
                    | "paddq"
                    | "psubb"
                    | "psubw"
                    | "psubd"
                    | "psubq"
                    | "pmullw"
                    | "pmulld"
                    | "pcmpeqb"
                    | "pcmpeqw"
                    | "pcmpeqd"
                    | "pcmpgtb"
                    | "pcmpgtw"
                    | "pcmpgtd"
                    | "psllw"
                    | "pslld"
                    | "psllq"
                    | "psrlw"
                    | "psrld"
                    | "psrlq"
                    | "psraw"
                    | "psrad"
                    | "punpcklbw"
                    | "punpckhbw"
                    | "punpcklwd"
                    | "punpckhwd"
                    | "punpckldq"
                    | "punpckhdq"
                    | "punpcklqdq"
                    | "punpckhqdq"
                    | "unpcklps"
                    | "unpckhps"
                    | "unpcklpd"
                    | "unpckhpd"
                    | "shufps"
                    | "shufpd"
                    | "pshufd"
                    | "movlhps"
                    | "movhlps"
                    | "movlps"
                    | "movhps"
                    | "movlpd"
                    | "movhpd"
                    | "pslldq"
                    | "psrldq"
            )
        }
        let mut supported = 0usize;
        let mut with_traps = 0usize;
        let mut trap_reasons: BTreeMap<String, usize> = BTreeMap::new();
        let mut total_insns = 0usize;
        let mut funcs = Vec::new();
        let mut supported_sizes = Vec::new();
        for f in &fdes {
            let size = f.end - f.start;
            let out = ctx.lift_one(f.start, size);
            astats.add_blocks(&out.func.blocks);
            atomic_traps += out.traps.iter().filter(|t| is_atomic_trap(t)).count();
            lock_prefix_sites += out.insns.iter().filter(|i| i.lock_prefix).count();
            for i in &out.insns {
                if i.lock_prefix {
                    lock_addrs.insert(i.addr);
                }
            }
            total_insns += out.func.insn_count;
            let has_calls = !out.calls.is_empty();
            let sse = out.insns.iter().filter(|i| is_sse(&i.text)).count();
            let jcc = out
                .insns
                .iter()
                .filter(|i| {
                    let p = i.text.split(' ').next().unwrap_or("");
                    p.starts_with('j') && p != "jmp" && !p.starts_with("jmp")
                })
                .count();
            let stack = out
                .insns
                .iter()
                .filter(|i| {
                    let p = i.text.split(' ').next().unwrap_or("");
                    matches!(p, "push" | "pop" | "leave" | "sub" | "add")
                })
                .count();
            let indirect = out
                .insns
                .iter()
                .filter(|i| {
                    let p = i.text.split(' ').next().unwrap_or("");
                    (p == "call" || p == "jmp")
                        && !i
                            .text
                            .split(' ')
                            .nth(1)
                            .map(|x| x.starts_with("0x"))
                            .unwrap_or(false)
                })
                .count();
            if out.traps.is_empty() {
                supported += 1;
                supported_sizes.push(size);
            } else {
                with_traps += 1;
            }
            for t in &out.traps {
                let key = t.text.split(' ').next().unwrap_or("?").to_string();
                *trap_reasons.entry(key).or_insert(0) += 1;
            }
            funcs.push(serde_json::json!({
                "start": format!("{:#x}", f.start), "size": size, "insns": out.func.insn_count,
                "blocks": out.func.blocks.len(), "calls": out.calls.len(), "has_calls": has_calls,
                "sse": sse, "jcc": jcc, "stack": stack, "indirect": indirect,
                "traps": out.traps.len(),
                "first_trap": out.traps.first().map(|t| format!("{} @ {:#x}: {}", t.text, t.addr, t.reason)),
            }));
        }
        supported_sizes.sort_unstable();
        let meta = serde_json::json!({
            "input": args[2], "fde_count": fdes.len(),
            "supported_functions": supported, "functions_with_traps": with_traps,
            "total_pinsns": total_insns,
            "supported_size_median": supported_sizes.get(supported_sizes.len() / 2),
            "trap_reason_counts": trap_reasons,
            "unresolved": loaded.unresolved,
            "atomic_classification": astats.to_json(atomic_traps),
            "lock_prefix_sites": lock_scan.lock_sites,
            "lock_prefix_sites_lifted_cfg": lock_addrs.len(),
            "lock_prefix_occurrences": lock_prefix_sites,
            "lock_scan": {
                "lock_sites": lock_scan.lock_sites,
                "supported": lock_scan.supported,
                "unsupported": lock_scan.unsupported,
                "by_class": lock_scan.by_class,
                "by_width_bits": lock_scan.by_width,
                "unsupported_reasons": lock_scan.unsupported_reasons,
            },
            "atomic_unsupported_traps": atomic_traps,
            "funcs": funcs,
        });
        let text = serde_json::to_string_pretty(&meta)?;
        if let Some(p) = args.get(3) {
            std::fs::write(p, &text)?;
        } else {
            println!("{text}");
        }
        println!(
            "FDEs={} supported={} with_traps={} trap_reasons={}",
            fdes.len(),
            supported,
            with_traps,
            trap_reasons.len()
        );
        return Ok(());
    }
    if args.len() < 5 {
        eprintln!(
            "usage: lift-poc <elf32.so> <symbol|0xaddr> <out.wasm> <out.json> [max_funcs] [options]"
        );
        eprintln!("       lift-poc list <elf32.so> [out.json]");
        eprintln!("       lift-poc scan <elf32.so> [out.json]");
        eprintln!(
            "options: --shared-memory --max-memory-pages N --memory-pages N --data-init active|host|passive-once"
        );
        eprintln!(
            "         --memory-image-out PATH --init-flag-addr ADDR --atomics --no-atomics --strict-atomics"
        );
        eprintln!(
            "         --tso-fences --tls-layout --tls-module-id N --tls-tp-offset N --tls-symbol NAME=MOD:OFF --load-base ADDR"
        );
        eprintln!(
            "         --extern-base ADDR --extern-size SIZE (both required together; size=0 disables)"
        );
        eprintln!(
            "         multi-ELF: --link-elf PATH (repeatable) --link-base PATH=ADDR --link-tls-module-id PATH=N --root [MODULE:]SYM|0xADDR (repeatable)"
        );
        eprintln!(
            "         (with --link-elf, bases default to 64KiB-aligned >= 0x01000000; positional target is rooted in the primary ELF)"
        );
        std::process::exit(2);
    }
    let (pos, opts) = parse_cli(&args[1..])?;
    let extern_range = match (opts.extern_base, opts.extern_size) {
        (None, None) => None,
        (Some(_), Some(0)) => None,
        (Some(base), Some(size)) => Some(ExternRange { base, size }),
        _ => return Err("--extern-base and --extern-size must be specified together".into()),
    };
    if pos.len() < 4 {
        return Err("expected <elf32.so> <symbol|0xaddr> <out.wasm> <out.json> [max_funcs]".into());
    }
    let elf_path = PathBuf::from(&pos[0]);
    let target = &pos[1];
    let wasm_out = PathBuf::from(&pos[2]);
    let meta_out = PathBuf::from(&pos[3]);
    let max_funcs: usize = pos.get(4).and_then(|s| s.parse().ok()).unwrap_or(64);
    if !opts.link_elfs.is_empty() {
        let primary_path = pos[0].clone();
        let mut all_paths: Vec<String> = vec![primary_path.clone()];
        for p in &opts.link_elfs {
            all_paths.push(p.display().to_string());
        }
        for (p, _) in opts.link_bases.iter().chain(opts.link_tls_module_ids.iter()) {
            if !all_paths.iter().any(|q| paths_match(p, q)) {
                return Err(format!("--link-base/--link-tls-module-id path {p} not among supplied ELFs").into());
            }
        }
        let primary_base = if opts.load_base_set {
            if let Some(b) = lookup_path_addr(&opts.link_bases, &primary_path) {
                if b != opts.load_base {
                    return Err(format!(
                        "--load-base {:#x} conflicts with --link-base {primary_path}={b:#x}",
                        opts.load_base
                    )
                    .into());
                }
            }
            Some(opts.load_base)
        } else {
            lookup_path_addr(&opts.link_bases, &primary_path)
        };
        let bytes = std::fs::read(&elf_path)?;
        let elf = Elf32::parse(&bytes).map_err(|e| format!("ELF parse: {e}"))?;
        let mut inputs = Vec::new();
        let mut primary_input = LinkInput::new(
            primary_path.clone(),
            module_name_for_path(&elf_path, 0),
            elf,
        );
        primary_input.base = primary_base;
        primary_input.tls_module_id = opts
            .tls_module_id
            .or_else(|| lookup_path_addr(&opts.link_tls_module_ids, &primary_path));
        primary_input.tls_tp_offset = opts.tls_tp_offset;
        primary_input.tls_symbols = opts.tls_symbols.clone();
        inputs.push(primary_input);
        for (li, lp) in opts.link_elfs.iter().enumerate() {
            let lp_str = lp.display().to_string();
            let lb = std::fs::read(lp)?;
            let lelf = Elf32::parse(&lb)
                .map_err(|e| format!("ELF parse {}: {e}", lp.display()))?;
            let mut inp = LinkInput::new(lp_str.clone(), module_name_for_path(lp, li + 1), lelf);
            inp.base = lookup_path_addr(&opts.link_bases, &lp_str);
            inp.tls_module_id = lookup_path_addr(&opts.link_tls_module_ids, &lp_str);
            inputs.push(inp);
        }
        let linked = link::load_linked(&inputs).map_err(|e| format!("link: {e}"))?;
        let mut roots = vec![linked
            .resolve_primary_root(target)
            .map_err(|e| format!("root: {e}"))?];
        for spec in &opts.roots {
            roots.push(
                linked
                    .resolve_root_spec(spec)
                    .map_err(|e| format!("--root {spec}: {e}"))?,
            );
        }
        let loaded = &linked.loaded;
        let min_pages = opts
            .memory_min_pages
            .unwrap_or(loaded.memory_pages() as u32);
        let data_init = match opts.data_init.as_deref() {
            Some("active") => DataInitMode::Active,
            Some("host") | Some("host-once") => DataInitMode::HostImageOnce,
            Some("passive-once") | Some("passive") => DataInitMode::PassiveOnce {
                init_flag_addr: opts
                    .init_flag_addr
                    .unwrap_or_else(|| loaded.default_init_flag_addr()),
            },
            None if opts.shared_memory => DataInitMode::PassiveOnce {
                init_flag_addr: opts
                    .init_flag_addr
                    .unwrap_or_else(|| loaded.default_init_flag_addr()),
            },
            None => DataInitMode::Active,
            Some(other) => return Err(format!("unknown --data-init {other}").into()),
        };
        let max_pages = opts.max_memory_pages.or_else(|| {
            if opts.shared_memory {
                Some(min_pages.max(32768))
            } else {
                None
            }
        });
        let cfg = EmitConfig {
            shared_memory: opts.shared_memory,
            memory_min_pages: min_pages,
            memory_max_pages: max_pages,
            data_init,
            atomics: opts.atomics,
            strict_atomics: opts.strict_atomics,
            tso_fences: opts.tso_fences,
            tls: loaded.tls.clone(),
            extern_range,
        };
        do_lift_linked(
            &linked, &roots, &cfg, &opts, &wasm_out, &meta_out, max_funcs,
        )?;
        return Ok(());
    }
    let bytes = std::fs::read(&elf_path)?;
    let elf = Elf32::parse(&bytes).map_err(|e| format!("ELF parse: {e}"))?;
    let load_base = opts.load_base;
    let mut tls =
        TlsModuleLayout::from_elf(&elf, load_base, opts.tls_module_id, opts.tls_tp_offset);
    if let Some(t) = tls.as_mut() {
        for (name, m, o) in &opts.tls_symbols {
            t.symbol_bindings.insert(name.clone(), (*m, *o));
        }
    }
    let loaded =
        LoadedImage::load_with_tls(&elf, load_base, tls).map_err(|e| format!("reloc: {e}"))?;
    let min_pages = opts
        .memory_min_pages
        .unwrap_or(loaded.memory_pages() as u32);
    let data_init = match opts.data_init.as_deref() {
        Some("active") => DataInitMode::Active,
        Some("host") | Some("host-once") => DataInitMode::HostImageOnce,
        Some("passive-once") | Some("passive") => DataInitMode::PassiveOnce {
            init_flag_addr: opts
                .init_flag_addr
                .unwrap_or_else(|| loaded.default_init_flag_addr()),
        },
        None if opts.shared_memory => DataInitMode::PassiveOnce {
            init_flag_addr: opts
                .init_flag_addr
                .unwrap_or_else(|| loaded.default_init_flag_addr()),
        },
        None => DataInitMode::Active,
        Some(other) => return Err(format!("unknown --data-init {other}").into()),
    };
    let max_pages = opts.max_memory_pages.or_else(|| {
        if opts.shared_memory {
            Some(min_pages.max(32768))
        } else {
            None
        }
    });
    let cfg = EmitConfig {
        shared_memory: opts.shared_memory,
        memory_min_pages: min_pages,
        memory_max_pages: max_pages,
        data_init,
        atomics: opts.atomics,
        strict_atomics: opts.strict_atomics,
        tso_fences: opts.tso_fences,
        tls: loaded.tls.clone(),
        extern_range,
    };
    do_lift(
        &elf, &loaded, &cfg, &opts, target, &wasm_out, &meta_out, max_funcs,
    )?;
    Ok(())
}
