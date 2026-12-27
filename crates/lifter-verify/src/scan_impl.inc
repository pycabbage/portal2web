use crate::util::{
    Ctx, Tv, av, count_map, em, expect_ok, gcc, lift_one, rd, scan_elf,
    unique_so,
};
use iced_x86::{
    Decoder, DecoderOptions, Instruction, Mnemonic, OpKind, Register,
};
use lifter_core::elf::Elf32;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;

fn root_of(ctx: &Ctx, suite: &toml::Value) -> std::path::PathBuf {
    ctx.path(suite.s("root", "vendor/depots/661/27196539"))
}
pub fn lock_scan(ctx: &Ctx, suite: &toml::Value) -> Result<Value, String> {
    let root = root_of(ctx, suite);
    let files = unique_so(&root)?;
    let (mut lock, mut unsup, mut lunsup, mut unres) = (0u64, 0u64, 0u64, 0u64);
    for p in &files {
        let (d, _) = scan_elf(ctx, p)?;
        let a = &d["atomic_classification"];
        let ls = &d["lock_scan"];
        lock += ls["lock_sites"].as_u64().unwrap_or(0);
        unsup += a["unsupported"].as_u64().unwrap_or(0);
        lunsup += ls["unsupported"].as_u64().unwrap_or(0);
        unres += d["unresolved"]
            .as_array()
            .map(|x| x.len() as u64)
            .unwrap_or(0);
    }
    let pass = unsup == 0 && lunsup == 0 && unres == 0;
    Ok(expect_ok(
        suite,
        json!({
            "elf_files": files.len(), "lock_prefix_sites": lock,
            "unsupported": unsup, "lock_unsupported": lunsup,
            "unresolved": unres, "pass": pass,
        }),
    ))
}
const MNEMONICS: &[&str] = &[
    "cmpxchg",
    "cmpxchg8b",
    "xadd",
    "xchg",
    "bt",
    "bts",
    "btr",
    "btc",
];
pub fn register_atomic_scan(
    ctx: &Ctx,
    suite: &toml::Value,
) -> Result<Value, String> {
    let root = root_of(ctx, suite);
    let files = unique_so(&root)?;
    let mut reasons = BTreeMap::new();
    for p in &files {
        let (d, _) = scan_elf(ctx, p)?;
        for (k, v) in count_map(d.get("trap_reason_counts")) {
            if MNEMONICS.contains(&k.as_str()) {
                *reasons.entry(k).or_insert(0) += v;
            }
        }
    }
    let pass = reasons.values().all(|v| *v == 0);
    Ok(expect_ok(
        suite,
        json!({
            "elf_files": files.len(), "lift_traps_after_fix": reasons,
            "pass": pass,
        }),
    ))
}
fn hit(t: &BTreeSet<&'static str>, x: Register) -> bool {
    rn(x).map(|r| t.contains(r)).unwrap_or(false)
}
fn rn(r: Register) -> Option<&'static str> {
    match format!("{r:?}").to_lowercase().as_str() {
        "eax" | "ax" | "al" | "ah" => Some("eax"),
        "ecx" | "cx" | "cl" | "ch" => Some("ecx"),
        "edx" | "dx" | "dl" | "dh" => Some("edx"),
        "ebx" | "bx" | "bl" | "bh" => Some("ebx"),
        "esi" | "si" => Some("esi"),
        "edi" | "di" => Some("edi"),
        "ebp" | "bp" => Some("ebp"),
        _ => None,
    }
}
pub fn pthread_self_scan(
    ctx: &Ctx,
    suite: &toml::Value,
) -> Result<Value, String> {
    let root = root_of(ctx, suite);
    let files = unique_so(&root)?;
    let symbols = suite.sl("symbols").unwrap_or_else(|| {
        vec!["pthread_self".into(), "ThreadGetCurrentId".into()]
    });
    let (mut sites, mut deref) = (0u64, 0u64);
    for p in &files {
        let bytes = em(fs::read(p))?;
        let elf = em(Elf32::parse(&bytes))?;
        let Some(text) = elf.section(".text") else {
            continue;
        };
        let data = elf.section_data(".text").unwrap_or(&[]);
        let (tbase, tend) =
            (text.addr, text.addr.saturating_add(data.len() as u32));
        for r in &elf.relocs {
            if !symbols.contains(&r.sym_name)
                || r.offset < tbase
                || r.offset >= tend
            {
                continue;
            }
            let off = r.offset;
            let mut call = None;
            for d in 1..=5u32 {
                let Some(ca) = off.checked_sub(d) else {
                    continue;
                };
                if ca < tbase || ca + 5 > tend {
                    continue;
                }
                let s = &data[(ca - tbase) as usize..(ca - tbase + 5) as usize];
                let mut dec =
                    Decoder::with_ip(32, s, ca as u64, DecoderOptions::NONE);
                let mut ins = Instruction::default();
                if dec.can_decode() {
                    dec.decode_out(&mut ins);
                    if ins.mnemonic() == Mnemonic::Call
                        && (ins.ip().wrapping_add(ins.len() as u64) as u32)
                            .abs_diff(off + 4)
                            <= 2
                    {
                        call = Some((ca, ins.len() as u32));
                        break;
                    }
                }
            }
            let Some((ca, clen)) = call else { continue };
            sites += 1;
            let mut taint: BTreeSet<&'static str> =
                ["eax"].into_iter().collect();
            let mut flagged = false;
            let after = ca + clen;
            let end = (after + 64).min(tend);
            if after < end {
                let s = &data[(after - tbase) as usize..(end - tbase) as usize];
                let mut dec =
                    Decoder::with_ip(32, s, after as u64, DecoderOptions::NONE);
                let mut ins = Instruction::default();
                let mut n = 0;
                while dec.can_decode() && n < 12 {
                    n += 1;
                    dec.decode_out(&mut ins);
                    let mn = format!("{:?}", ins.mnemonic()).to_lowercase();
                    if hit(&taint, ins.memory_base())
                        || hit(&taint, ins.memory_index())
                    {
                        flagged = true;
                    }
                    if mn == "ret"
                        || mn == "jmp"
                        || (mn.starts_with('j') && mn != "jmp")
                    {
                        break;
                    }
                    if mn == "call" {
                        taint.clear();
                    } else if ins.op_count() > 0
                        && ins.op_kind(0) == OpKind::Register
                    {
                        if let Some(par) = rn(ins.op_register(0)) {
                            let mut src_t = false;
                            for i in 1..ins.op_count() {
                                if ins.op_kind(i) == OpKind::Register {
                                    if let Some(src) = rn(ins.op_register(i)) {
                                        src_t |= taint.contains(src);
                                    }
                                }
                            }
                            match ins.mnemonic() {
                                Mnemonic::Mov
                                | Mnemonic::Lea
                                | Mnemonic::Movzx
                                | Mnemonic::Movsx => {
                                    if src_t {
                                        taint.insert(par);
                                    } else {
                                        taint.remove(par);
                                    }
                                }
                                Mnemonic::Xor => {
                                    if ins.op_count() >= 2
                                        && ins.op_kind(0) == OpKind::Register
                                        && ins.op_kind(1) == OpKind::Register
                                        && ins.op_register(0)
                                            == ins.op_register(1)
                                    {
                                        taint.remove(par);
                                    } else if taint.contains(par) || src_t {
                                        taint.insert(par);
                                    }
                                }
                                Mnemonic::Cmp
                                | Mnemonic::Test
                                | Mnemonic::Push
                                | Mnemonic::Cmovb
                                | Mnemonic::Cmovne => {}
                                Mnemonic::Add
                                | Mnemonic::Sub
                                | Mnemonic::And
                                | Mnemonic::Or
                                | Mnemonic::Shl
                                | Mnemonic::Shr
                                | Mnemonic::Sar
                                | Mnemonic::Inc
                                | Mnemonic::Dec => {
                                    if taint.contains(par) || src_t {
                                        taint.insert(par);
                                    }
                                }
                                _ => {
                                    taint.remove(par);
                                }
                            }
                        }
                    }
                    if taint.is_empty() {
                        break;
                    }
                }
            }
            if flagged {
                deref += 1;
            }
        }
    }
    Ok(expect_ok(
        suite,
        json!({
            "elf_files": files.len(), "symbols": symbols,
            "pc32_call_sites": sites,
            "pointer_dereference_sites": deref, "pass": deref == 0,
        }),
    ))
}
pub fn tso_analysis(ctx: &Ctx, suite: &toml::Value) -> Result<Value, String> {
    let fixture =
        ctx.path(suite.s("fixture", "lifter/verify/fixtures/tso_fx.c"));
    let so = ctx.work.join("tso_fx.so");
    let flags = [
        "-m32",
        "-fPIC",
        "-O1",
        "-ffreestanding",
        "-nostdlib",
        "-fno-stack-protector",
        "-shared",
    ];
    gcc(ctx, &flags, &fixture, &so)?;
    let target = suite.s("target", "tso_store_load");
    let (m0, w0) =
        lift_one(ctx, &so, target, &ctx.work.join("tso_no_fence"), 8, &[])?;
    let extra = av!["--tso-fences"];
    let (m1, w1) = lift_one(
        ctx,
        &so,
        target,
        &ctx.work.join("tso_with_fence"),
        8,
        &extra,
    )?;
    let (b0, b1) = (rd(&w0)?, rd(&w1)?);
    let pat = [0xfeu8, 0x03, 0x00];
    let (c0, c1) = (
        b0.windows(3).filter(|w| *w == pat).count(),
        b1.windows(3).filter(|w| *w == pat).count(),
    );
    let script = concat!(
        "const fs=require('fs');const b=fs.readFileSync(process.argv[1]);",
        "new WebAssembly.Module(b);console.log(WebAssembly.validate(b));"
    );
    let valid = |p: &std::path::Path| {
        ctx.rs("node", &av!["-e", script, p.display()], None)
            .map(|s| s.trim() == "true")
            .unwrap_or(false)
    };
    let (v0, v1) = (valid(&w0), valid(&w1));
    let pass = v0
        && v1
        && c1 > c0
        && kb_opt(&m1, "tso_fences") == Some(true)
        && kb_opt(&m0, "tso_fences") == Some(false);
    Ok(json!({
        "tso_fences_implementation": {
            "flag": "--tso-fences", "fence_byte_pattern_before": c0,
            "fence_byte_pattern_after": c1, "wasm_bytes_before": b0.len(),
            "wasm_bytes_after": b1.len(), "nodes_valid_before": v0,
            "nodes_valid_after": v1, "pass": pass,
        }, "pass": pass,
    }))
}
fn kb_opt(v: &Value, k: &str) -> Option<bool> {
    v.get(k).and_then(|x| x.as_bool())
}
