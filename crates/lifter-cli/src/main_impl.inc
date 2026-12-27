use lifter_core::{
    eh_frame,
    elf::Elf32,
    ir::{AtomicData, Block, Op, Program, Term, TrapInfo},
    lift::{self, LiftCtx},
    link::{self, LinkInput, LinkRoot, LinkedImage},
    reloc::{LoadedImage, Target, TlsModuleLayout},
    wasm::{DataInitMode, EmitConfig, ExternRange, emit_module_with_config},
};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

#[derive(Default)]
struct AtomicStats {
    sites: usize,
    statically_aligned: usize,
    runtime_alignment_checked: usize,
    by_kind: BTreeMap<String, usize>,
    by_width: BTreeMap<String, usize>,
    by_class: BTreeMap<String, usize>,
}

impl AtomicStats {
    fn add_op(&mut self, a: &AtomicData) {
        self.sites += 1;
        let bump = |m: &mut BTreeMap<String, usize>, k: String| {
            *m.entry(k).or_insert(0) += 1;
        };
        bump(&mut self.by_kind, format!("{:?}", a.kind));
        bump(&mut self.by_width, format!("{}", a.width * 8));
        bump(&mut self.by_class, a.class().to_string());
        let al = a.statically_aligned();
        self.statically_aligned += usize::from(al);
        self.runtime_alignment_checked += usize::from(!al);
    }
    fn add_blocks(&mut self, blocks: &[Block]) {
        for op in blocks.iter().flat_map(|b| &b.ops) {
            if let Op::Atomic(a) = op {
                self.add_op(a);
            }
        }
    }
    fn to_json(&self, unsupported: usize) -> Value {
        let cas: usize = self
            .by_class
            .iter()
            .filter(|(k, _)| k.starts_with("cas_loop"))
            .map(|(_, v)| *v)
            .sum();
        let (st, al) =
            (self.statically_aligned, self.runtime_alignment_checked);
        let direct = self.sites.saturating_sub(cas);
        json!({
            "total_sites": self.sites, "sites": self.sites,
            "by_kind": self.by_kind, "by_width_bits": self.by_width,
            "by_class": self.by_class, "statically_aligned": st,
            "runtime_alignment_checked": al, "unaligned": al,
            "cas_fallback": cas, "direct_atomic": direct,
            "unaligned_fallback": concat!(
                "env.__atomic_unaligned_rmw runtime helper ",
                "(alignment guard on every dynamic site)"),
            "unsupported": unsupported,
        })
    }
}

fn is_atomic_trap(t: &TrapInfo) -> bool {
    t.reason.starts_with("atomic:")
}

#[derive(Default)]
struct CliOpts {
    shared_memory: bool,
    atomics: bool,
    strict_atomics: bool,
    tso_fences: bool,
    tls_layout: bool,
    min_pages: Option<u32>,
    max_pages: Option<u32>,
    data_init: Option<String>,
    memory_image_out: Option<PathBuf>,
    init_flag_addr: Option<u32>,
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

type Res<T> = Result<T, String>;
type CliRes<T> = Result<T, Box<dyn std::error::Error>>;

fn parse_u32(s: &str) -> Res<u32> {
    match s.strip_prefix("0x") {
        Some(h) => u32::from_str_radix(h, 16),
        None => s.parse(),
    }
    .map_err(|e| format!("bad number {s}: {e}"))
}

fn parse_i32(s: &str) -> Res<i32> {
    match s.strip_prefix("0x") {
        Some(h) => u32::from_str_radix(h, 16).map(|v| v as i32),
        None => s.parse::<i32>(),
    }
    .map_err(|e| format!("bad number {s}: {e}"))
}

fn parse_cli(args: &[String]) -> Res<(Vec<String>, CliOpts)> {
    let mut pos = Vec::new();
    let mut opt = CliOpts {
        atomics: true,
        ..Default::default()
    };
    let mut i = 0usize;
    let pair = |v: &str, flag: &str, what: &str| -> Res<(String, u32)> {
        let (p, a) = v
            .split_once('=')
            .ok_or_else(|| format!("bad {flag} {v} (expected {what})"))?;
        Ok((p.to_string(), parse_u32(a)?))
    };
    while i < args.len() {
        let a = args[i].as_str();
        let (name, inline) = match a.split_once('=') {
            Some((n, v)) => (n, Some(v)),
            None => (a, None),
        };
        let take = |i: &mut usize| -> Res<String> {
            if let Some(v) = inline {
                return Ok(v.to_string());
            }
            let v = args.get(*i + 1).cloned();
            *i += usize::from(v.is_some());
            v.ok_or_else(|| format!("missing value for {name}"))
        };
        macro_rules! nopt {
            ($f:ident, $p:ident) => {
                opt.$f = Some($p(&take(&mut i)?)?)
            };
        }
        match name {
            "--shared-memory" => opt.shared_memory = true,
            "--atomics" => opt.atomics = true,
            "--no-atomics" => opt.atomics = false,
            "--strict-atomics" => opt.strict_atomics = true,
            "--tso-fences" => opt.tso_fences = true,
            "--tls-layout" => opt.tls_layout = true,
            "--memory-pages" | "--min-memory-pages" => {
                nopt!(min_pages, parse_u32)
            }
            "--max-memory-pages" => nopt!(max_pages, parse_u32),
            "--data-init" => opt.data_init = Some(take(&mut i)?),
            "--memory-image-out" => {
                opt.memory_image_out = Some(PathBuf::from(take(&mut i)?))
            }
            "--init-flag-addr" => nopt!(init_flag_addr, parse_u32),
            "--tls-module-id" => nopt!(tls_module_id, parse_u32),
            "--tls-tp-offset" => nopt!(tls_tp_offset, parse_i32),
            "--load-base" => {
                opt.load_base = parse_u32(&take(&mut i)?)?;
                opt.load_base_set = true;
            }
            "--extern-base" => nopt!(extern_base, parse_u32),
            "--extern-size" => nopt!(extern_size, parse_u32),
            "--link-elf" => opt.link_elfs.push(PathBuf::from(take(&mut i)?)),
            "--link-base" => opt.link_bases.push(pair(
                &take(&mut i)?,
                "--link-base",
                "PATH=ADDR",
            )?),
            "--link-tls-module-id" => opt.link_tls_module_ids.push(pair(
                &take(&mut i)?,
                "--link-tls-module-id",
                "PATH=N",
            )?),
            "--root" => opt.roots.push(take(&mut i)?),
            "--tls-symbol" => {
                let v = take(&mut i)?;
                let bad = || format!("bad --tls-symbol {v}");
                let (name, rest) = v.split_once('=').ok_or_else(|| bad())?;
                let (m, o) = rest.split_once(':').ok_or_else(|| bad())?;
                opt.tls_symbols.push((
                    name.to_string(),
                    parse_u32(m)?,
                    parse_u32(o)?,
                ));
            }
            _ if name.starts_with("--") => {
                return Err(format!("unknown option {name}"));
            }
            _ => pos.push(a.to_string()),
        }
        i += 1;
    }
    Ok((pos, opt))
}

fn hex<T: std::fmt::LowerHex>(v: T) -> String {
    format!("{v:#x}")
}

fn hex_bytes(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn tls_value(t: &TlsModuleLayout) -> Value {
    let tp = hex(t.tp_offset as u32);
    json!({"module_id": t.module_id, "tp_offset": t.tp_offset,
        "tp_offset_hex": tp, "tdata_ptr": hex(t.tdata_ptr),
        "tdata_size": t.tdata_size, "tbss_size": t.tbss_size,
        "tls_align": t.tls_align, "tdata_hex": hex_bytes(&t.tdata)})
}

fn tls_json(loaded: &LoadedImage) -> Value {
    loaded.tls.as_ref().map(tls_value).unwrap_or(Value::Null)
}

fn tls_modules_json(linked: &LinkedImage) -> Vec<Value> {
    linked
        .modules
        .iter()
        .enumerate()
        .filter_map(|(i, m)| {
            let t = m.tls.as_ref()?;
            let mut v = tls_value(t);
            let o = v.as_object_mut()?;
            o.remove("tp_offset_hex");
            o.insert("module".into(), json!(i));
            o.insert("module_name".into(), json!(m.name));
            Some(v)
        })
        .collect()
}

fn parse_target(elf: &Elf32, s: &str, base: u32) -> Res<(u32, String)> {
    if let Some(sym) = elf.find_func(s) {
        return Ok((sym.value, sym.name.clone()));
    }
    let Some(rest) = s.strip_prefix("0x") else {
        return Err(format!("symbol not found: {s}"));
    };
    let raw = u32::from_str_radix(rest, 16)
        .map_err(|e| format!("bad address {s}: {e}"))?;
    let addr = if base != 0 && raw >= base && raw - base < elf.image_end {
        raw - base
    } else {
        raw
    };
    Ok((addr, hex(addr)))
}

struct LiftedSummary {
    astats: AtomicStats,
    atomic_unsupported: usize,
    ir_ops: usize,
    indirect_ops: usize,
    used_imports: BTreeSet<String>,
    funcs: Vec<Value>,
    traps: Vec<Value>,
    imports: Vec<Value>,
    import_data: Vec<Value>,
}

fn vals<T>(xs: &[T], f: impl Fn(&T) -> Value) -> Vec<Value> {
    xs.iter().map(f).collect()
}

fn summarize(
    loaded: &LoadedImage,
    prog: &Program,
    tail_stub: bool,
) -> LiftedSummary {
    let mut astats = AtomicStats::default();
    let mut used = BTreeSet::new();
    let (mut ir_ops, mut indirect_ops) = (0usize, 0usize);
    let rec = |target: u32, stub: bool, used: &mut BTreeSet<String>| {
        let idx = match loaded.plt_targets.get(&target).copied() {
            Some(Target::ImportFn(i)) => Some(i),
            _ if stub => loaded.find_import_stub(target),
            _ => None,
        };
        if let Some(im) = idx.and_then(|i| loaded.imports.get(i)) {
            used.insert(im.name.clone());
        }
    };
    for f in &prog.funcs {
        astats.add_blocks(&f.blocks);
        for b in &f.blocks {
            ir_ops += b.ops.len() + 1;
            indirect_ops +=
                usize::from(matches!(b.term, Term::IndirectJump(_)));
            for op in &b.ops {
                match op {
                    Op::CallIndirect { .. } => indirect_ops += 1,
                    Op::Call { target, .. } => rec(*target, true, &mut used),
                    _ => {}
                }
            }
            if let Term::CondTail { target, .. } | Term::TailCall(target) =
                b.term
            {
                rec(target, tail_stub, &mut used);
            }
        }
    }
    LiftedSummary {
        astats,
        atomic_unsupported: prog
            .traps
            .iter()
            .filter(|t| is_atomic_trap(t))
            .count(),
        ir_ops,
        indirect_ops,
        used_imports: used,
        funcs: vals(&prog.funcs, |f| {
            json!({"addr": hex(f.addr),
            "size": f.size, "blocks": f.blocks.len(), "insns": f.insn_count})
        }),
        traps: vals(&prog.traps, |t| {
            json!({"func": hex(t.func),
            "addr": hex(t.addr), "len": t.len, "text": t.text,
            "reason": t.reason})
        }),
        imports: vals(
            &loaded.imports,
            |i| json!({"name": i.name, "stub": hex(i.stub_addr)}),
        ),
        import_data: vals(
            &loaded.import_data,
            |d| json!({"name": d.name, "addr": hex(d.addr)}),
        ),
    }
}

fn exports(cfg: &EmitConfig, ctors: usize) -> Vec<&'static str> {
    let mut e = vec![
        "run",
        "eax..edi",
        "cf..af",
        "xmm0..xmm7",
        "fs_base",
        "gs_base",
    ];
    if !cfg.shared_memory {
        e.insert(0, "memory");
    }
    if matches!(cfg.data_init, DataInitMode::PassiveOnce { .. }) {
        e.push("__init_memory_once");
    }
    e.extend(["p2w_has_addr", "p2w_invoke"]);
    if ctors > 0 {
        e.push("__wasm_call_ctors");
    }
    e
}

fn runtime_imports(cfg: &EmitConfig, atomics: bool) -> Vec<&'static str> {
    let mut v = Vec::new();
    if atomics && cfg.atomics {
        v.push("__atomic_unaligned_rmw");
    }
    if cfg.extern_range.is_some() {
        v.push("__p2w_external_call");
    }
    v
}

fn reloc_pairs(m: &BTreeMap<u32, usize>) -> Vec<(String, usize)> {
    m.iter().map(|(k, v)| (format!("R_386_{k}"), *v)).collect()
}

fn write_outputs(
    loaded: &LoadedImage,
    prog: &Program,
    cfg: &EmitConfig,
    opts: &CliOpts,
    wasm_out: &PathBuf,
) -> CliRes<(usize, Option<String>)> {
    let (wasm, _wat) = emit_module_with_config(loaded, prog, cfg)?;
    if let Some(d) = wasm_out.parent() { std::fs::create_dir_all(d)?; }
    std::fs::write(wasm_out, &wasm)?;
    let mut image_file = None;
    if matches!(cfg.data_init, DataInitMode::HostImageOnce) {
        let mem = format!("{}.mem", wasm_out.display());
        let p = opts.memory_image_out.clone().unwrap_or_else(|| mem.into());
        let image = &loaded.memory_image[loaded.base as usize..];
        std::fs::write(&p, image)?;
        image_file = Some(p.display().to_string());
    }
    Ok((wasm.len(), image_file))
}

fn print_details(prog: &Program) {
    if prog.traps.is_empty() {
        for i in &prog.insns {
            println!("  {:#06x}  {}", i.addr, i.text);
        }
        return;
    }
    for t in prog.traps.iter().take(20) {
        println!(
            "  TRAP func={:#x} addr={:#x} '{}': {}",
            t.func, t.addr, t.text, t.reason
        );
    }
}

fn ctors_json(loaded: &LoadedImage) -> Vec<Value> {
    vals(&loaded.ctors, |c| {
        json!({"module": c.module,
        "module_name": c.module_name, "addr": hex(c.addr),
        "local": hex(c.local_addr)})
    })
}

fn modules_json(loaded: &LoadedImage) -> Vec<Value> {
    vals(&loaded.modules, |m| {
        json!({"name": m.name, "path": m.path,
        "loadBase": m.load_base, "loadBaseHex": hex(m.load_base),
        "imageOffset": m.image_offset, "imageSize": m.image_size,
        "imageEnd": hex(m.image_end), "tlsModuleId": m.tls_module_id,
        "ctors": m.ctors.iter().map(|c| hex(*c)).collect::<Vec<_>>()})
    })
}

fn linked_modules_json(linked: &LinkedImage) -> Vec<Value> {
    let mut v = modules_json(&linked.loaded);
    for (i, x) in v.iter_mut().enumerate() {
        let tls = linked
            .modules
            .get(i)
            .and_then(|l| l.tls.as_ref())
            .map(tls_value)
            .unwrap_or(Value::Null);
        if let Some(o) = x.as_object_mut() {
            o.insert("tls".into(), tls);
        }
    }
    v
}

fn symbol_details(linked: &LinkedImage) -> Map<String, Value> {
    linked
        .symbols
        .iter()
        .map(|(name, d)| {
            (
                name.clone(),
                json!({"module": d.module,
            "module_name": d.module_name, "address": hex(d.addr),
            "local": hex(d.local_addr), "size": d.size,
            "type": match d.sym_type { 0 => "NOTYPE", 1 => "OBJECT",
                2 => "FUNC", 6 => "TLS", 10 => "IFUNC", _ => "OTHER" },
            "binding": match d.bind {
                1 => "GLOBAL", 2 => "WEAK", _ => "LOCAL" },
            "tlsModuleId": d.tls_module_id, "tlsOffset": d.tls_offset}),
            )
        })
        .collect()
}

fn data_init_json(mode: &DataInitMode) -> Value {
    match mode {
        DataInitMode::Active => json!("active"),
        DataInitMode::HostImageOnce => json!("host-once"),
        DataInitMode::PassiveOnce { init_flag_addr } => json!({
            "mode": "passive-once", "init_flag_addr": hex(*init_flag_addr) }),
    }
}

fn add_extern_range(meta: &mut Value, cfg: &EmitConfig) {
    if let Some(r) = cfg.extern_range {
        meta["extern_range"] = json!({
            "base": hex(r.base), "base_u32": r.base, "size": r.size,
            "size_hex": hex(r.size), "end": hex(r.end_exclusive()),
            "import": "__p2w_external_call" });
    }
}

const UNIMPL_SINGLE: &[&str] = &[
    "x87 (trap stub)",
    "C++ exceptions/LSDA unwinding",
    "some SSE4/VEX/shuffle/packed-shift-by-xmm",
    "indirect jump tables only heuristically dispatched",
    concat!(
        "unaligned runtime fallback requires runtime-threads ",
        "env.__atomic_unaligned_rmw (CP1)"
    ),
];

const UNIMPL_LINKED: &[&str] = &[
    "x87 (trap stub)",
    "C++ exceptions/LSDA unwinding",
    concat!(
        "symbol visibility (STV_HIDDEN/PROTECTED) is ignored; ",
        "first strong definition wins"
    ),
    "GNU symbol version matching uses base names only",
    concat!(
        "COPY relocs copy st_size bytes from strong definition ",
        "but lazy PLT resolution is not modeled"
    ),
];

const COVERAGE_SINGLE: &str = concat!(
    "eh_frame FDE boundaries, integer 8/16/32 ops+flags, ",
    "Jcc/Jmp/Call/Ret/Loop, stack/frame, SSE2 core, PLT/GOT imports, ",
    "relocations/TEXTREL, TLS relocs/fs/gs, lock atomics/cmpxchg8b/fences, ",
    "shared memory/passive-once init"
);

const COVERAGE_LINKED: &str = concat!(
    "multi-ELF disjoint bases, cross-module symbol/reloc resolution, ",
    "PLT/GOT/JUMP_SLOT/GLOB_DAT/PC32/R_386_32/RELATIVE/TEXTREL/COPY, ",
    "weak/versioned lookup, per-module TLS ids/cross-module TLS bindings, ",
    ".init_array ctor dispatch (__wasm_call_ctors), combined host memory ",
    "image"
);

struct CommonMeta<'a> {
    input: &'a str,
    loaded: &'a LoadedImage,
    cfg: &'a EmitConfig,
    prog: &'a Program,
    sum: &'a LiftedSummary,
    image_end: String,
    image_bytes: usize,
    fdes: usize,
    needed: Value,
    reloc: Vec<(String, usize)>,
    sym_counts: (usize, usize),
    symbol: String,
    func_addr_loaded: String,
    wasm_bytes: usize,
    image_file: Option<String>,
    emitted_ctors: usize,
    coverage: &'a str,
    unimpl: &'a [&'a str],
}

fn base_meta(c: CommonMeta) -> Map<String, Value> {
    let (l, sum) = (c.loaded, c.sum);
    let atomics = sum.astats.to_json(sum.atomic_unsupported);
    let isz = l.memory_image.len().saturating_sub(l.base as usize);
    let fields = json!({
        "input": c.input, "elf_class": "ELF32", "machine": "EM_386",
        "image_end": c.image_end, "loadBase": l.base,
        "load_base_hex": hex(l.base), "image_bytes": c.image_bytes,
        "eh_frame_fdes": c.fdes, "needed": c.needed,
        "reloc_counts": c.reloc, "reloc_applied": reloc_pairs(&l.applied),
        "textrel_count": l.textrel_count, "unresolved": l.unresolved,
        "symtab_funcs_total": c.sym_counts.0,
        "symtab_funcs_with_size": c.sym_counts.1, "symbol": c.symbol,
        "func_addr": hex(c.prog.func_addr), "func_addr_loaded":
            c.func_addr_loaded,
        "memory_image_offset": l.base, "memory_image_size": isz,
        "func_size": c.prog.func_size, "x86_instructions":
            c.prog.insns.len(), "ir_ops": sum.ir_ops,
        "lifted_functions": sum.funcs, "traps": sum.traps,
        "indirect_ops": sum.indirect_ops, "imports": sum.imports,
        "used_imports": sum.used_imports, "external_data": sum.import_data,
        "wasm_bytes": c.wasm_bytes, "memory_pages": l.memory_pages(),
        "memory_min_pages": c.cfg.memory_min_pages,
        "memory_max_pages": c.cfg.memory_max_pages, "shared_memory":
            c.cfg.shared_memory, "tso_fences": c.cfg.tso_fences,
        "data_init": data_init_json(&c.cfg.data_init),
        "memory_image_file": c.image_file, "tls": tls_json(l),
        "atomics": atomics, "atomic_classification": atomics.clone(),
        "runtime_imports": runtime_imports(c.cfg, sum.astats.sites > 0),
        "exports": exports(c.cfg, c.emitted_ctors), "coverage": c.coverage,
        "unimplemented": c.unimpl, "unsupported_policy": concat!(
            "trap stub (wasm unreachable) + meta record; ",
            "lifting continues") });
    match fields {
        Value::Object(m) => m,
        _ => Map::new(),
    }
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
) -> CliRes<()> {
    let (addr, name) = parse_target(elf, target, loaded.base)?;
    let fdes =
        eh_frame::parse_fdes(elf).map_err(|e| format!("eh_frame: {e}"))?;
    let prog = lift::lift_program_with_extern(
        elf,
        loaded,
        addr,
        &name,
        max_funcs,
        cfg.extern_range,
    )?;
    let (wasm_bytes, image_file) =
        write_outputs(loaded, &prog, cfg, opts, wasm_out)?;
    let sum = summarize(loaded, &prog, false);
    let emitted_ctors = loaded
        .ctors
        .iter()
        .filter(|c| {
            let ir = c.addr.wrapping_sub(loaded.addr_base);
            prog.funcs.iter().any(|f| f.addr == ir)
        })
        .count();
    let (all_funcs, sized_funcs) = elf.symbol_count_funcs();
    let mut m = base_meta(CommonMeta {
        input: "elf32",
        loaded,
        cfg,
        prog: &prog,
        sum: &sum,
        image_end: hex(elf.image_end),
        image_bytes: elf.image.len(),
        fdes: fdes.len(),
        needed: json!(&elf.needed),
        reloc: reloc_pairs(&elf.reloc_counts),
        sym_counts: (all_funcs, sized_funcs),
        symbol: name.clone(),
        func_addr_loaded: hex(loaded.base.wrapping_add(prog.func_addr)),
        wasm_bytes,
        image_file,
        emitted_ctors,
        coverage: COVERAGE_SINGLE,
        unimpl: UNIMPL_SINGLE,
    });
    m.insert("modules".into(), json!(modules_json(loaded)));
    m.insert("ctors".into(), json!(ctors_json(loaded)));
    m.insert(
        "roots".into(),
        json!([{"module": 0,
        "module_name": "primary", "name": name,
        "addr": hex(prog.func_addr), "local": hex(prog.func_addr)}]),
    );
    let mut meta = Value::Object(m);
    add_extern_range(&mut meta, cfg);
    if let Some(d) = meta_out.parent() { std::fs::create_dir_all(d)?; }
    std::fs::write(meta_out, serde_json::to_string_pretty(&meta)?)?;
    println!(
        concat!(
            "lifted {} @ {:#x} size={} funcs={} insns={} ir_ops={} ",
            "traps={} imports={} -> {} bytes wasm"
        ),
        name,
        prog.func_addr,
        prog.func_size,
        prog.funcs.len(),
        prog.insns.len(),
        sum.ir_ops,
        prog.traps.len(),
        loaded.imports.len(),
        wasm_bytes
    );
    print_details(&prog);
    Ok(())
}

fn paths_match(a: &str, b: &str) -> bool {
    a == b
        || match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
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

fn do_lift_linked(
    linked: &LinkedImage,
    roots: &[LinkRoot],
    cfg: &EmitConfig,
    opts: &CliOpts,
    wasm_out: &PathBuf,
    meta_out: &PathBuf,
    max_funcs: usize,
) -> CliRes<()> {
    let prog =
        link::lift_linked_program(linked, roots, max_funcs, cfg.extern_range)?;
    let (wasm_bytes, image_file) =
        write_outputs(&linked.loaded, &prog, cfg, opts, wasm_out)?;
    let sum = summarize(&linked.loaded, &prog, true);
    let func_addrs: BTreeSet<u32> = prog.funcs.iter().map(|f| f.addr).collect();
    let ctors = linked
        .loaded
        .ctors
        .iter()
        .filter(|c| {
            let ir = c.addr.wrapping_sub(linked.loaded.addr_base);
            func_addrs.contains(&ir)
        })
        .count();
    let mut reloc_counts: BTreeMap<u32, usize> = BTreeMap::new();
    let (mut all_funcs, mut sized_funcs, mut fdes_total) =
        (0usize, 0usize, 0usize);
    let mut needed = BTreeSet::new();
    for m in &linked.modules {
        for (k, v) in &m.elf.reloc_counts {
            *reloc_counts.entry(*k).or_insert(0) += *v;
        }
        let (af, sf) = m.elf.symbol_count_funcs();
        all_funcs += af;
        sized_funcs += sf;
        needed.extend(m.elf.needed.iter().cloned());
        if let Ok(fdes) = eh_frame::parse_fdes(&m.elf) {
            fdes_total += fdes.len();
        }
    }
    let root0 = &roots[0];
    let mut m = base_meta(CommonMeta {
        input: "elf32-multi",
        loaded: &linked.loaded,
        cfg,
        prog: &prog,
        sum: &sum,
        image_end: hex(linked.image_end),
        image_bytes: linked
            .loaded
            .memory_image
            .len()
            .saturating_sub(linked.loaded.base as usize),
        fdes: fdes_total,
        needed: json!(&needed),
        reloc: reloc_pairs(&reloc_counts),
        sym_counts: (all_funcs, sized_funcs),
        symbol: root0.name.clone(),
        func_addr_loaded: hex(prog.func_addr),
        wasm_bytes,
        image_file,
        emitted_ctors: ctors,
        coverage: COVERAGE_LINKED,
        unimpl: UNIMPL_LINKED,
    });
    m.extend([
        ("link_mode".into(), json!("multi-elf")),
        ("primaryLoadBase".into(), json!(linked.primary_base)),
        (
            "primary_load_base_hex".into(),
            json!(hex(linked.primary_base)),
        ),
        ("func_addr_local".into(), json!(hex(root0.local_addr))),
        ("root_module".into(), json!(root0.module)),
        ("tls_modules".into(), json!(tls_modules_json(linked))),
        ("modules".into(), json!(linked_modules_json(linked))),
        (
            "symbols".into(),
            json!(
                linked
                    .symbols
                    .iter()
                    .map(|(n, d)| (n.clone(), hex(d.addr)))
                    .collect::<BTreeMap<_, _>>()
            ),
        ),
        ("symbol_details".into(), json!(symbol_details(linked))),
        ("ctors".into(), json!(ctors_json(&linked.loaded))),
        (
            "roots".into(),
            json!(vals(roots, |r| json!({
            "module": r.module, "module_name": r.module_name,
            "name": r.name, "addr": hex(r.loaded_addr),
            "local": hex(r.local_addr) }))),
        ),
    ]);
    let mut meta = Value::Object(m);
    add_extern_range(&mut meta, cfg);
    if let Some(d) = meta_out.parent() { std::fs::create_dir_all(d)?; }
    std::fs::write(meta_out, serde_json::to_string_pretty(&meta)?)?;
    println!(
        concat!(
            "linked {} modules: lifted {} @ {:#x} size={} funcs={} ",
            "insns={} ir_ops={} traps={} imports={} ctors={} -> {} bytes wasm"
        ),
        linked.modules.len(),
        root0.name,
        prog.func_addr,
        prog.func_size,
        prog.funcs.len(),
        prog.insns.len(),
        sum.ir_ops,
        prog.traps.len(),
        linked.loaded.imports.len(),
        linked.loaded.ctors.len(),
        wasm_bytes
    );
    print_details(&prog);
    Ok(())
}

const SSE_OPS: &str = concat!(
    "movaps movups movapd movupd movdqa movdqu movss movsd movd ",
    "movq addps addpd addss addsd subps subpd subss subsd mulps ",
    "mulpd mulss mulsd divps divpd divss divsd sqrtps sqrtpd ",
    "sqrtss sqrtsd cmpps cmppd cmpss cmpsd cvtsi2ss cvtsi2sd ",
    "cvttss2si cvttsd2si cvtss2si cvtsd2si cvtss2sd cvtsd2ss ",
    "cvtdq2ps cvtdq2pd cvttps2dq ucomiss ucomisd comiss comisd ",
    "movmskps movmskpd andps andpd andnps andnpd orps orpd xorps ",
    "xorpd pand pandn por pxor paddb paddw paddd paddq psubb ",
    "psubw psubd psubq pmullw pmulld pcmpeqb pcmpeqw pcmpeqd ",
    "pcmpgtb pcmpgtw pcmpgtd psllw pslld psllq psrlw psrld psrlq ",
    "psraw psrad punpcklbw punpckhbw punpcklwd punpckhwd ",
    "punpckldq punpckhdq punpcklqdq punpckhqdq unpcklps unpckhps ",
    "unpcklpd unpckhpd shufps shufpd pshufd movlhps movhlps ",
    "movlps movhps movlpd movhpd pslldq psrldq"
);

fn is_sse(t: &str) -> bool {
    let p = t.split(' ').next().unwrap_or("");
    SSE_OPS.split_whitespace().any(|op| op == p)
}

fn scan_counts(
    insns: &[lifter_core::ir::DecodedInsn],
) -> (usize, usize, usize, usize) {
    let (mut sse, mut jcc, mut stack, mut ind) = (0, 0, 0, 0);
    for i in insns {
        let p = i.text.split(' ').next().unwrap_or("");
        sse += usize::from(is_sse(&i.text));
        jcc += usize::from(
            p.starts_with('j') && p != "jmp" && !p.starts_with("jmp"),
        );
        stack +=
            usize::from(matches!(p, "push" | "pop" | "leave" | "sub" | "add"));
        ind += usize::from(
            (p == "call" || p == "jmp")
                && !i
                    .text
                    .split(' ')
                    .nth(1)
                    .map(|x| x.starts_with("0x"))
                    .unwrap_or(false),
        );
    }
    (sse, jcc, stack, ind)
}

fn read_elf(path: &str) -> CliRes<Elf32> {
    let bytes = std::fs::read(path)?;
    Elf32::parse(&bytes).map_err(|e| format!("ELF parse: {e}").into())
}

fn write_or_print(out: Option<&String>, v: &Value) -> CliRes<()> {
    let text = serde_json::to_string_pretty(v)?;
    match out {
        Some(p) => std::fs::write(p, &text)?,
        None => println!("{text}"),
    }
    Ok(())
}

fn cmd_list(args: &[String]) -> CliRes<()> {
    let elf = read_elf(&args[2])?;
    let fdes =
        eh_frame::parse_fdes(&elf).map_err(|e| format!("eh_frame: {e}"))?;
    let syms: BTreeMap<u32, String> = elf
        .symbols
        .iter()
        .filter(|s| s.from_symtab && s.is_func() && !s.name.is_empty())
        .map(|s| (s.value, s.name.clone()))
        .collect();
    let funcs = vals(&fdes, |f| {
        json!({"start": hex(f.start),
        "end": hex(f.end), "size": f.end - f.start,
        "sym": syms.get(&f.start)})
    });
    let (all_funcs, sized_funcs) = elf.symbol_count_funcs();
    let meta = json!({
        "input": args[2], "fde_count": fdes.len(), "funcs": funcs,
        "symtab_funcs_total": all_funcs,
        "symtab_funcs_with_size": sized_funcs,
        "note": concat!(".eh_frame FDE is the primary boundary source; ",
            ".symtab is only used for names") });
    write_or_print(args.get(3), &meta)?;
    println!("eh_frame FDEs: {}", fdes.len());
    Ok(())
}

fn cmd_scan(args: &[String]) -> CliRes<()> {
    let elf = read_elf(&args[2])?;
    let loaded =
        LoadedImage::load(&elf, 0).map_err(|e| format!("reloc: {e}"))?;
    let fdes =
        eh_frame::parse_fdes(&elf).map_err(|e| format!("eh_frame: {e}"))?;
    let ctx = LiftCtx::new(&elf, &loaded, &fdes);
    let (mut astats, mut atomic_traps, mut lock_prefix_sites) =
        (AtomicStats::default(), 0usize, 0usize);
    let mut lock_addrs = BTreeSet::new();
    let lock_scan = lift::scan_lock_sites(&elf, &loaded);
    let (mut supported, mut with_traps, mut total_insns) = (0, 0, 0);
    let mut trap_reasons: BTreeMap<String, usize> = BTreeMap::new();
    let (mut funcs, mut supported_sizes) = (Vec::new(), Vec::new());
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
        let (sse, jcc, stack, indirect) = scan_counts(&out.insns);
        if out.traps.is_empty() {
            supported += 1;
            supported_sizes.push(size);
        } else {
            with_traps += 1;
        }
        for t in &out.traps {
            let k = t.text.split(' ').next().unwrap_or("?").to_string();
            *trap_reasons.entry(k).or_insert(0) += 1;
        }
        funcs.push(json!({
            "start": hex(f.start), "size": size, "insns": out.func.insn_count,
            "blocks": out.func.blocks.len(), "calls": out.calls.len(),
            "has_calls": !out.calls.is_empty(),
            "sse": sse, "jcc": jcc, "stack": stack, "indirect": indirect,
            "traps": out.traps.len(),
            "first_trap": out.traps.first().map(|t| format!(
                "{} @ {:#x}: {}", t.text, t.addr, t.reason)) }));
    }
    supported_sizes.sort_unstable();
    let (ls, at, lc, lcfg) = (
        lock_scan.lock_sites,
        atomic_traps,
        lock_prefix_sites,
        lock_addrs.len(),
    );
    let (lsc, lsu, lsb, lsw, lsr) = (
        lock_scan.supported,
        lock_scan.unsupported,
        lock_scan.by_class,
        lock_scan.by_width,
        lock_scan.unsupported_reasons,
    );
    let meta = json!({
        "input": args[2], "fde_count": fdes.len(),
        "supported_functions": supported, "functions_with_traps": with_traps,
        "total_pinsns": total_insns,
        "supported_size_median": supported_sizes.get(supported_sizes.len() / 2),
        "trap_reason_counts": trap_reasons, "unresolved": loaded.unresolved,
        "atomic_classification": astats.to_json(at),
        "lock_prefix_sites": ls, "lock_prefix_sites_lifted_cfg": lcfg,
        "lock_prefix_occurrences": lc,
        "lock_scan": { "lock_sites": ls, "supported": lsc,
            "unsupported": lsu, "by_class": lsb, "by_width_bits": lsw,
            "unsupported_reasons": lsr }, "atomic_unsupported_traps": at,
        "funcs": funcs });
    write_or_print(args.get(3), &meta)?;
    println!(
        "FDEs={} supported={} with_traps={} trap_reasons={}",
        fdes.len(),
        supported,
        with_traps,
        trap_reasons.len()
    );
    Ok(())
}

const USAGE: &str = concat!(
    "usage: lift-poc <elf32.so> <symbol|0xaddr> <out.wasm> <out.json> ",
    "[max_funcs] [options]\n",
    "       lift-poc list <elf32.so> [out.json]\n",
    "       lift-poc scan <elf32.so> [out.json]\n",
    "options: --shared-memory --max-memory-pages N --memory-pages N ",
    "--data-init active|host|passive-once\n",
    "         --memory-image-out PATH --init-flag-addr ADDR --atomics ",
    "--no-atomics --strict-atomics\n",
    "         --tso-fences --tls-layout --tls-module-id N ",
    "--tls-tp-offset N --tls-symbol NAME=MOD:OFF --load-base ADDR\n",
    "         --extern-base ADDR --extern-size SIZE ",
    "(both required together; size=0 disables)\n",
    "         multi-ELF: --link-elf PATH (repeatable) --link-base PATH=ADDR ",
    "--link-tls-module-id PATH=N --root [MODULE:]SYM|0xADDR (repeatable)\n",
    "         (with --link-elf, bases default to 64KiB-aligned >= ",
    "0x01000000; positional target is rooted in the primary ELF)"
);

fn build_cfg(
    opts: &CliOpts,
    loaded: &LoadedImage,
    extern_range: Option<ExternRange>,
) -> CliRes<EmitConfig> {
    let min_pages = opts.min_pages.unwrap_or(loaded.memory_pages() as u32);
    let flag = || {
        opts.init_flag_addr
            .unwrap_or_else(|| loaded.default_init_flag_addr())
    };
    let data_init = match (opts.data_init.as_deref(), opts.shared_memory) {
        (Some("active"), _) | (None, false) => DataInitMode::Active,
        (Some("host") | Some("host-once"), _) => DataInitMode::HostImageOnce,
        (Some("passive-once") | Some("passive"), _) | (None, true) => {
            DataInitMode::PassiveOnce {
                init_flag_addr: flag(),
            }
        }
        (Some(other), _) => {
            return Err(format!("unknown --data-init {other}").into());
        }
    };
    let max_pages = opts.max_pages.or_else(|| {
        if opts.shared_memory {
            Some(min_pages.max(32768))
        } else {
            None
        }
    });
    Ok(EmitConfig {
        shared_memory: opts.shared_memory,
        memory_min_pages: min_pages,
        memory_max_pages: max_pages,
        data_init,
        atomics: opts.atomics,
        strict_atomics: opts.strict_atomics,
        tso_fences: opts.tso_fences,
        tls: loaded.tls.clone(),
        extern_range,
    })
}

fn main() -> CliRes<()> {
    let args: Vec<String> = std::env::args().collect();
    if args.len() >= 3 && args[1] == "list" {
        return cmd_list(&args);
    }
    if args.len() >= 3 && args[1] == "scan" {
        return cmd_scan(&args);
    }
    if args.len() < 5 {
        eprintln!("{USAGE}");
        std::process::exit(2);
    }
    let (pos, opts) = parse_cli(&args[1..])?;
    let extern_range = match (opts.extern_base, opts.extern_size) {
        (None, None) | (Some(_), Some(0)) => None,
        (Some(base), Some(size)) => Some(ExternRange { base, size }),
        _ => {
            return Err(concat!(
                "--extern-base and --extern-size ",
                "must be specified together"
            )
            .into());
        }
    };
    if pos.len() < 4 {
        return Err(concat!(
            "expected <elf32.so> <symbol|0xaddr> ",
            "<out.wasm> <out.json> [max_funcs]"
        )
        .into());
    }
    let (elf_path, target) = (PathBuf::from(&pos[0]), &pos[1]);
    let (wasm_out, meta_out) = (PathBuf::from(&pos[2]), PathBuf::from(&pos[3]));
    let max_funcs: usize =
        pos.get(4).and_then(|s| s.parse().ok()).unwrap_or(64);
    if !opts.link_elfs.is_empty() {
        let primary_path = pos[0].clone();
        let mut all_paths = vec![primary_path.clone()];
        all_paths
            .extend(opts.link_elfs.iter().map(|p| p.display().to_string()));
        for (p, _) in opts.link_bases.iter().chain(&opts.link_tls_module_ids) {
            if !all_paths.iter().any(|q| paths_match(p, q)) {
                return Err(format!(
                    "--link-base/--link-tls-module-id \
path {} not among supplied ELFs",
                    p
                )
                .into());
            }
        }
        let primary_base = if opts.load_base_set {
            if let Some(b) = lookup_path_addr(&opts.link_bases, &primary_path) {
                if b != opts.load_base {
                    return Err(format!(
                        "--load-base {:#x} conflicts \
with --link-base {}={:#x}",
                        opts.load_base, primary_path, b
                    )
                    .into());
                }
            }
            Some(opts.load_base)
        } else {
            lookup_path_addr(&opts.link_bases, &primary_path)
        };
        let bytes = std::fs::read(&elf_path)?;
        let elf =
            Elf32::parse(&bytes).map_err(|e| format!("ELF parse: {e}"))?;
        let mut inputs = Vec::new();
        let pname = module_name_for_path(&elf_path, 0);
        let mut pi = LinkInput::new(primary_path.clone(), pname, elf);
        pi.base = primary_base;
        pi.tls_module_id = opts.tls_module_id.or_else(|| {
            lookup_path_addr(&opts.link_tls_module_ids, &primary_path)
        });
        pi.tls_tp_offset = opts.tls_tp_offset;
        pi.tls_symbols = opts.tls_symbols.clone();
        inputs.push(pi);
        for (li, lp) in opts.link_elfs.iter().enumerate() {
            let lp_str = lp.display().to_string();
            let lb = std::fs::read(lp)?;
            let lelf = Elf32::parse(&lb)
                .map_err(|e| format!("ELF parse {}: {e}", lp.display()))?;
            let mut inp = LinkInput::new(
                lp_str.clone(),
                module_name_for_path(lp, li + 1),
                lelf,
            );
            inp.base = lookup_path_addr(&opts.link_bases, &lp_str);
            inp.tls_module_id =
                lookup_path_addr(&opts.link_tls_module_ids, &lp_str);
            inputs.push(inp);
        }
        let linked =
            link::load_linked(&inputs).map_err(|e| format!("link: {e}"))?;
        let mut roots = vec![
            linked
                .resolve_primary_root(target)
                .map_err(|e| format!("root: {e}"))?,
        ];
        for spec in &opts.roots {
            roots.push(
                linked
                    .resolve_root_spec(spec)
                    .map_err(|e| format!("--root {spec}: {e}"))?,
            );
        }
        let cfg = build_cfg(&opts, &linked.loaded, extern_range)?;
        do_lift_linked(
            &linked, &roots, &cfg, &opts, &wasm_out, &meta_out, max_funcs,
        )?;
        return Ok(());
    }
    let bytes = std::fs::read(&elf_path)?;
    let elf = Elf32::parse(&bytes).map_err(|e| format!("ELF parse: {e}"))?;
    let load_base = opts.load_base;
    let mut tls = TlsModuleLayout::from_elf(
        &elf,
        load_base,
        opts.tls_module_id,
        opts.tls_tp_offset,
    );
    if let Some(t) = tls.as_mut() {
        for (name, m, o) in &opts.tls_symbols {
            t.symbol_bindings.insert(name.clone(), (*m, *o));
        }
    }
    let loaded = LoadedImage::load_with_tls(&elf, load_base, tls)
        .map_err(|e| format!("reloc: {e}"))?;
    let cfg = build_cfg(&opts, &loaded, extern_range)?;
    do_lift(
        &elf, &loaded, &cfg, &opts, target, &wasm_out, &meta_out, max_funcs,
    )?;
    Ok(())
}
