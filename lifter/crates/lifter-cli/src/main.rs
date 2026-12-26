use std::collections::BTreeMap;
use std::path::PathBuf;

use std::collections::BTreeSet;

use lifter_core::{
    eh_frame,
    elf::Elf32,
    ir::{Op, Term},
    lift::{self, LiftCtx},
    reloc::{LoadedImage, Target},
    wasm::emit_module,
};

fn parse_target(elf: &Elf32, s: &str) -> Result<(u32, String), String> {
    if let Some(sym) = elf.find_func(s) {
        return Ok((sym.value, sym.name.clone()));
    }
    if let Some(rest) = s.strip_prefix("0x") {
        let addr = u32::from_str_radix(rest, 16).map_err(|e| format!("bad address {s}: {e}"))?;
        return Ok((addr, format!("0x{addr:x}")));
    }
    Err(format!("symbol not found: {s}"))
}

fn do_lift(elf: &Elf32, loaded: &LoadedImage, target: &str, wasm_out: &PathBuf, meta_out: &PathBuf, max_funcs: usize) -> Result<(), Box<dyn std::error::Error>> {
    let (addr, name) = parse_target(elf, target)?;
    let fdes = eh_frame::parse_fdes(elf).map_err(|e| format!("eh_frame: {e}"))?;
    let prog = lift::lift_program(elf, loaded, addr, &name, max_funcs)?;
    let (wasm, _wat) = emit_module(loaded, &prog)?;
    std::fs::write(wasm_out, &wasm)?;
    let (all_funcs, sized_funcs) = elf.symbol_count_funcs();
    let reloc: Vec<(String, usize)> = elf.reloc_counts.iter().map(|(k, v)| (format!("R_386_{k}"), *v)).collect();
    let applied: Vec<(String, usize)> = loaded.applied.iter().map(|(k, v)| (format!("R_386_{k}"), *v)).collect();
    let lifted_funcs: Vec<_> = prog.funcs.iter().map(|f| serde_json::json!({
        "addr": format!("{:#x}", f.addr), "size": f.size, "blocks": f.blocks.len(), "insns": f.insn_count,
    })).collect();
    let traps: Vec<_> = prog.traps.iter().map(|t| serde_json::json!({
        "func": format!("{:#x}", t.func), "addr": format!("{:#x}", t.addr), "len": t.len,
        "text": t.text, "reason": t.reason,
    })).collect();
    let imports: Vec<_> = loaded.imports.iter().map(|i| serde_json::json!({"name": i.name, "stub": format!("{:#x}", i.stub_addr)})).collect();
    let import_data: Vec<_> = loaded.import_data.iter().map(|d| serde_json::json!({"name": d.name, "addr": format!("{:#x}", d.addr)})).collect();
    let ir_ops: usize = prog.funcs.iter().flat_map(|f| f.blocks.iter()).map(|b| b.ops.len() + 1).sum();
    let mut used_imports: BTreeSet<String> = BTreeSet::new();
    let mut indirect_ops = 0usize;
    for f in &prog.funcs {
        for b in &f.blocks {
            if matches!(b.term, Term::IndirectJump(_)) { indirect_ops += 1; }
            for op in &b.ops {
                if matches!(op, Op::CallIndirect { .. }) { indirect_ops += 1; }
                if let Op::Call { target, .. } = op {
                    if let Some(Target::ImportFn(i)) = loaded.plt_targets.get(target).copied() {
                        used_imports.insert(loaded.imports[i].name.clone());
                    } else if let Some(i) = loaded.imports.iter().position(|im| im.stub_addr == *target) {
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
    let meta = serde_json::json!({
        "input": "elf32",
        "elf_class": "ELF32", "machine": "EM_386",
        "image_end": format!("{:#x}", elf.image_end),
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
        "exports": ["memory", "run", "eax..edi", "cf,zf,sf,of,pf,af", "xmm0..xmm7"],
        "unsupported_policy": "trap stub (wasm unreachable) + meta record; lifting continues",
        "coverage": "eh_frame FDE boundaries, integer 8/16/32 ops+flags, Jcc/Jmp/Call/Ret/Loop, stack/frame, SSE2 core, PLT/GOT imports, relocations/TEXTREL",
        "unimplemented": ["x87 (trap stub)", "TLS/fs/gs (trap stub)", "C++ exceptions/LSDA unwinding", "some SSE4/VEX/shuffle/packed-shift-by-xmm", "indirect jump tables only heuristically dispatched"],
    });
    std::fs::write(meta_out, serde_json::to_string_pretty(&meta)?)?;
    println!("lifted {name} @ {:#x} size={} funcs={} insns={} ir_ops={} traps={} imports={} -> {} bytes wasm",
        prog.func_addr, prog.func_size, prog.funcs.len(), prog.insns.len(), ir_ops, prog.traps.len(), loaded.imports.len(), wasm.len());
    if prog.traps.is_empty() {
        for i in &prog.insns { println!("  {:#06x}  {}", i.addr, i.text); }
    } else {
        for t in prog.traps.iter().take(20) {
            println!("  TRAP func={:#x} addr={:#x} '{}': {}", t.func, t.addr, t.text, t.reason);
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
        let sym_by_addr: BTreeMap<u32, String> = elf.symbols.iter()
            .filter(|s| s.from_symtab && s.is_func() && !s.name.is_empty())
            .map(|s| (s.value, s.name.clone())).collect();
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
        if let Some(p) = out { std::fs::write(p, &text)?; } else { println!("{text}"); }
        println!("eh_frame FDEs: {}", fdes.len());
        return Ok(());
    }
    if args.len() >= 3 && args[1] == "scan" {
        let bytes = std::fs::read(&args[2])?;
        let elf = Elf32::parse(&bytes).map_err(|e| format!("ELF parse: {e}"))?;
        let loaded = LoadedImage::load(&elf, 0).map_err(|e| format!("reloc: {e}"))?;
        let fdes = eh_frame::parse_fdes(&elf).map_err(|e| format!("eh_frame: {e}"))?;
        let ctx = LiftCtx::new(&elf, &loaded, &fdes);
        fn is_sse(t: &str) -> bool {
            let p = t.split(' ').next().unwrap_or("");
            matches!(p,
                "movaps"|"movups"|"movapd"|"movupd"|"movdqa"|"movdqu"|"movss"|"movsd"|"movd"|"movq"|
                "addps"|"addpd"|"addss"|"addsd"|"subps"|"subpd"|"subss"|"subsd"|"mulps"|"mulpd"|"mulss"|"mulsd"|
                "divps"|"divpd"|"divss"|"divsd"|"sqrtps"|"sqrtpd"|"sqrtss"|"sqrtsd"|"cmpps"|"cmppd"|"cmpss"|"cmpsd"|
                "cvtsi2ss"|"cvtsi2sd"|"cvttss2si"|"cvttsd2si"|"cvtss2si"|"cvtsd2si"|"cvtss2sd"|"cvtsd2ss"|
                "cvtdq2ps"|"cvtdq2pd"|"cvttps2dq"|"ucomiss"|"ucomisd"|"comiss"|"comisd"|"movmskps"|"movmskpd"|
                "andps"|"andpd"|"andnps"|"andnpd"|"orps"|"orpd"|"xorps"|"xorpd"|"pand"|"pandn"|"por"|"pxor"|
                "paddb"|"paddw"|"paddd"|"paddq"|"psubb"|"psubw"|"psubd"|"psubq"|"pmullw"|"pmulld"|"pcmpeqb"|"pcmpeqw"|"pcmpeqd"|
                "pcmpgtb"|"pcmpgtw"|"pcmpgtd"|"psllw"|"pslld"|"psllq"|"psrlw"|"psrld"|"psrlq"|"psraw"|"psrad"|
                "punpcklbw"|"punpckhbw"|"punpcklwd"|"punpckhwd"|"punpckldq"|"punpckhdq"|"punpcklqdq"|"punpckhqdq"|
                "unpcklps"|"unpckhps"|"unpcklpd"|"unpckhpd"|"shufps"|"shufpd"|"pshufd"|"movlhps"|"movhlps"|
                "movlps"|"movhps"|"movlpd"|"movhpd"|"pslldq"|"psrldq")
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
            total_insns += out.func.insn_count;
            let has_calls = !out.calls.is_empty();
            let sse = out.insns.iter().filter(|i| is_sse(&i.text)).count();
            let jcc = out.insns.iter().filter(|i| { let p = i.text.split(' ').next().unwrap_or(""); p.starts_with('j') && p != "jmp" && !p.starts_with("jmp") }).count();
            let stack = out.insns.iter().filter(|i| { let p = i.text.split(' ').next().unwrap_or(""); matches!(p, "push"|"pop"|"leave"|"sub"|"add") }).count();
            let indirect = out.insns.iter().filter(|i| {
                let p = i.text.split(' ').next().unwrap_or("");
                (p == "call" || p == "jmp") && !i.text.split(' ').nth(1).map(|x| x.starts_with("0x")).unwrap_or(false)
            }).count();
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
            "funcs": funcs,
        });
        let text = serde_json::to_string_pretty(&meta)?;
        if let Some(p) = args.get(3) { std::fs::write(p, &text)?; } else { println!("{text}"); }
        println!("FDEs={} supported={} with_traps={} trap_reasons={}", fdes.len(), supported, with_traps, trap_reasons.len());
        return Ok(());
    }
    if args.len() < 5 {
        eprintln!("usage: lift-poc <elf32.so> <symbol|0xaddr> <out.wasm> <out.json> [max_funcs]");
        eprintln!("       lift-poc list <elf32.so> [out.json]");
        eprintln!("       lift-poc scan <elf32.so> [out.json]");
        std::process::exit(2);
    }
    let elf_path = PathBuf::from(&args[1]);
    let target = &args[2];
    let wasm_out = PathBuf::from(&args[3]);
    let meta_out = PathBuf::from(&args[4]);
    let max_funcs: usize = args.get(5).and_then(|s| s.parse().ok()).unwrap_or(64);
    let bytes = std::fs::read(&elf_path)?;
    let elf = Elf32::parse(&bytes).map_err(|e| format!("ELF parse: {e}"))?;
    let loaded = LoadedImage::load(&elf, 0).map_err(|e| format!("reloc: {e}"))?;
    do_lift(&elf, &loaded, target, &wasm_out, &meta_out, max_funcs)?;
    Ok(())
}
