use iced_x86::{Decoder, DecoderOptions, Formatter, Instruction, Mnemonic, OpKind, Register};
use lifter_core::elf::Elf32;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;

use crate::util::{Ctx, check_expected, count_map, lift_one, merge_counts, scan_elf, unique_so};

fn root_of(ctx: &Ctx, suite: &toml::Value) -> std::path::PathBuf {
    ctx.path(
        suite
            .get("root")
            .and_then(|v| v.as_str())
            .unwrap_or("vendor/depots/661/27196539"),
    )
}

fn to_json_map(m: &BTreeMap<String, u64>) -> Value {
    Value::Object(m.iter().map(|(k, v)| (k.clone(), json!(*v))).collect())
}

fn decode_section(bytes: &[u8], addr: u32, mut f: impl FnMut(Instruction)) {
    let mut decoder = Decoder::with_ip(32, bytes, addr as u64, DecoderOptions::NONE);
    let mut ins = Instruction::default();
    while decoder.can_decode() {
        decoder.decode_out(&mut ins);
        f(ins);
    }
}

fn ins_text(ins: &Instruction) -> String {
    let mut fmt = iced_x86::IntelFormatter::new();
    let mut out = String::new();
    fmt.format(ins, &mut out);
    out
}

pub fn lock_scan(ctx: &Ctx, suite: &toml::Value) -> Result<Value, String> {
    let root = root_of(ctx, suite);
    let files = unique_so(&root)?;
    let mut total_sites = 0u64;
    let mut total_lock = 0u64;
    let mut total_unsupported = 0u64;
    let mut total_lock_unsupported = 0u64;
    let mut total_unresolved = 0u64;
    let mut kinds = BTreeMap::new();
    let mut classes = BTreeMap::new();
    let mut widths = BTreeMap::new();
    let mut lock_classes = BTreeMap::new();
    let mut lock_widths = BTreeMap::new();
    let mut lock_reasons = BTreeMap::new();
    let mut per_file = Vec::new();
    let mut unsupported_files = Vec::new();
    for p in &files {
        let (d, _) = scan_elf(ctx, p)?;
        let a = &d["atomic_classification"];
        let ls = &d["lock_scan"];
        let sites = a["sites"].as_u64().unwrap_or(0);
        let lock_sites = ls["lock_sites"].as_u64().unwrap_or(0);
        let unsupported = a["unsupported"].as_u64().unwrap_or(0);
        let lock_unsupported = ls["unsupported"].as_u64().unwrap_or(0);
        let unresolved = d["unresolved"]
            .as_array()
            .map(|x| x.len() as u64)
            .unwrap_or(0);
        total_sites += sites;
        total_lock += lock_sites;
        total_unsupported += unsupported;
        total_lock_unsupported += lock_unsupported;
        total_unresolved += unresolved;
        merge_counts(&mut kinds, &a["by_kind"]);
        merge_counts(&mut classes, &a["by_class"]);
        merge_counts(&mut widths, &a["by_width_bits"]);
        merge_counts(&mut lock_classes, &ls["by_class"]);
        merge_counts(&mut lock_widths, &ls["by_width_bits"]);
        merge_counts(&mut lock_reasons, &ls["unsupported_reasons"]);
        if sites != 0 || lock_sites != 0 {
            per_file.push(json!({
                "file": p.strip_prefix(&root).unwrap_or(p).display().to_string(),
                "lock_prefix_sites": lock_sites,
                "lock_supported": ls["supported"].as_u64().unwrap_or(0),
                "lock_unsupported": lock_unsupported,
                "atomic_sites": sites,
                "unsupported": unsupported,
            }));
        }
        if unsupported != 0 || lock_unsupported != 0 {
            unsupported_files.push(json!({"file": p.display().to_string(), "atomic_unsupported": unsupported, "lock_unsupported": lock_unsupported}));
        }
    }
    let report = json!({
        "elf_files": files.len(),
        "lock_prefix_sites": total_lock,
        "atomic_sites": total_sites,
        "unsupported": total_unsupported,
        "lock_supported": total_lock - total_lock_unsupported,
        "lock_unsupported": total_lock_unsupported,
        "unresolved": total_unresolved,
        "lock_by_class": to_json_map(&lock_classes),
        "lock_by_width_bits": to_json_map(&lock_widths),
        "lock_unsupported_reasons": to_json_map(&lock_reasons),
        "by_kind": to_json_map(&kinds),
        "by_class": to_json_map(&classes),
        "by_width_bits": to_json_map(&widths),
        "per_file": per_file,
        "unsupported_files": unsupported_files,
        "pass": total_unsupported == 0 && total_lock_unsupported == 0 && total_unresolved == 0,
    });
    let mut errs = Vec::new();
    if let Some(exp) = suite.get("expect") {
        let mut actual = BTreeMap::new();
        for k in [
            "elf_files",
            "lock_prefix_sites",
            "atomic_sites",
            "unsupported",
            "lock_unsupported",
            "unresolved",
            "lock_supported",
        ] {
            if let Some(v) = report.get(k) {
                actual.insert(k.to_string(), v.clone());
            }
        }
        actual.insert("by_kind".into(), report["by_kind"].clone());
        actual.insert("by_class".into(), report["by_class"].clone());
        actual.insert("by_width_bits".into(), report["by_width_bits"].clone());
        actual.insert("lock_by_class".into(), report["lock_by_class"].clone());
        actual.insert(
            "lock_by_width_bits".into(),
            report["lock_by_width_bits"].clone(),
        );
        // map expectations are compared separately below
        if let Some(tbl) = exp.as_table() {
            let mut scalar_exp = toml::Value::Table(tbl.clone());
            if let Some(t) = scalar_exp.as_table_mut() {
                for m in [
                    "by_kind",
                    "by_class",
                    "by_width_bits",
                    "lock_by_class",
                    "lock_by_width_bits",
                ] {
                    t.remove(m);
                }
            }
            errs.extend(check_expected(&scalar_exp, &actual));
            for m in [
                "by_kind",
                "by_class",
                "by_width_bits",
                "lock_by_class",
                "lock_by_width_bits",
            ] {
                if let Some(et) = exp.get(m).and_then(|v| v.as_table()) {
                    for (k, v) in et {
                        let got = actual
                            .get(m)
                            .and_then(|x| x.get(k))
                            .and_then(|x| x.as_u64());
                        let want = v.as_integer().map(|x| x as u64);
                        if got != want {
                            errs.push(format!("{m}.{k}: expected {want:?}, got {got:?}"));
                        }
                    }
                }
            }
        }
    }
    let mut out = report;
    out["expect_errors"] = json!(errs);
    if !errs.is_empty() {
        out["pass"] = json!(false);
    }
    Ok(out)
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

pub fn register_atomic_scan(ctx: &Ctx, suite: &toml::Value) -> Result<Value, String> {
    let root = root_of(ctx, suite);
    let files = unique_so(&root)?;
    let mut reg: BTreeMap<(String, bool), u64> = BTreeMap::new();
    let mut mem: BTreeMap<(String, bool), u64> = BTreeMap::new();
    let mut reg_by_ops: BTreeMap<String, u64> = BTreeMap::new();
    let mut reg_lock: BTreeMap<String, u64> = BTreeMap::new();
    for p in &files {
        let bytes = fs::read(p).map_err(|e| format!("read {}: {e}", p.display()))?;
        let elf = Elf32::parse(&bytes).map_err(|e| format!("elf {}: {e}", p.display()))?;
        for sec in &elf.sections {
            if sec.flags & 4 == 0 || sec.sh_type == 8 {
                continue;
            }
            let start = sec.addr as usize;
            let end = start.saturating_add(sec.size as usize);
            let Some(data) = elf.image.get(start..end) else {
                continue;
            };
            decode_section(data, sec.addr, |ins| {
                let mn = format!("{:?}", ins.mnemonic()).to_lowercase();
                if !MNEMONICS.contains(&mn.as_str()) {
                    return;
                }
                let locked = ins.has_lock_prefix();
                let has_mem = (0..ins.op_count()).any(|i| ins.op_kind(i) == OpKind::Memory);
                if has_mem {
                    *mem.entry((mn, locked)).or_insert(0) += 1;
                } else {
                    *reg.entry((mn.clone(), locked)).or_insert(0) += 1;
                    if locked {
                        *reg_lock.entry(mn.clone()).or_insert(0) += 1;
                    }
                    let mut ops = Vec::new();
                    for i in 0..ins.op_count() {
                        ops.push(match ins.op_kind(i) {
                            OpKind::Memory => "m",
                            OpKind::Register => "r",
                            _ => "i",
                        });
                    }
                    *reg_by_ops
                        .entry(format!("{mn}:{}", ops.join(",")))
                        .or_insert(0) += 1;
                }
            });
        }
    }
    let mut after_reasons = BTreeMap::new();
    for p in &files {
        let (d, _) = scan_elf(ctx, p)?;
        let counts = count_map(d.get("trap_reason_counts"));
        for (k, v) in counts {
            if MNEMONICS.contains(&k.as_str()) {
                *after_reasons.entry(k).or_insert(0) += v;
            }
        }
    }
    let static_reg: BTreeMap<String, u64> = MNEMONICS
        .iter()
        .map(|m| {
            (
                m.to_string(),
                reg.get(&(m.to_string(), false)).copied().unwrap_or(0)
                    + reg.get(&(m.to_string(), true)).copied().unwrap_or(0),
            )
        })
        .collect();
    let mem_json: Value = Value::Object(
        mem.iter()
            .map(|((m, l), v)| (format!("{m}{}", if *l { "_lock" } else { "" }), json!(*v)))
            .collect(),
    );
    let report = json!({
        "elf_files": files.len(),
        "static_register_only": static_reg,
        "static_register_only_locked": to_json_map(&reg_lock),
        "static_register_only_by_operands": Value::Object(reg_by_ops.iter().map(|(k,v)|(k.clone(),json!(*v))).collect()),
        "static_memory_forms": mem_json,
        "lift_traps_after_fix": to_json_map(&after_reasons),
        "pass": after_reasons.values().all(|v| *v == 0),
    });
    let mut out = report;
    if let Some(exp) = suite.get("expect") {
        let mut actual = BTreeMap::new();
        for k in ["elf_files", "pass"] {
            if let Some(v) = out.get(k) {
                actual.insert(k.to_string(), v.clone());
            }
        }
        actual.insert(
            "lift_traps_after_fix".into(),
            out["lift_traps_after_fix"].clone(),
        );
        actual.insert(
            "static_register_only".into(),
            out["static_register_only"].clone(),
        );
        let mut scalar = exp.clone();
        if let Some(t) = scalar.as_table_mut() {
            for m in [
                "lift_traps_after_fix",
                "static_register_only",
                "static_memory_forms",
            ] {
                t.remove(m);
            }
        }
        let mut errs = check_expected(&scalar, &actual);
        for m in ["lift_traps_after_fix", "static_register_only"] {
            if let Some(et) = exp.get(m).and_then(|v| v.as_table()) {
                for (k, v) in et {
                    let got = actual
                        .get(m)
                        .and_then(|x| x.get(k))
                        .and_then(|x| x.as_u64());
                    let want = v.as_integer().map(|x| x as u64);
                    if got != want {
                        errs.push(format!("{m}.{k}: expected {want:?}, got {got:?}"));
                    }
                }
            }
        }
        out["expect_errors"] = json!(errs);
        if !errs.is_empty() {
            out["pass"] = json!(false);
        }
    }
    Ok(out)
}

fn norm_reg(name: &str) -> Option<&'static str> {
    match name {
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
fn reg_name(r: Register) -> String {
    format!("{r:?}").to_lowercase()
}

pub fn pthread_self_scan(ctx: &Ctx, suite: &toml::Value) -> Result<Value, String> {
    let root = root_of(ctx, suite);
    let files = unique_so(&root)?;
    let symbols: Vec<String> = suite
        .get("symbols")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_else(|| vec!["pthread_self".into(), "ThreadGetCurrentId".into()]);
    let mut sites = 0u64;
    let mut no_call = 0u64;
    let mut deref = 0u64;
    let mut suspects = Vec::new();
    for p in &files {
        let bytes = fs::read(p).map_err(|e| format!("read {}: {e}", p.display()))?;
        let elf = Elf32::parse(&bytes).map_err(|e| format!("elf {}: {e}", p.display()))?;
        let Some(text) = elf.section(".text") else {
            continue;
        };
        let data = elf.section_data(".text").unwrap_or(&[]).to_vec();
        let tbase = text.addr;
        let tend = tbase.saturating_add(data.len() as u32);
        for r in &elf.relocs {
            if !symbols.contains(&r.sym_name) {
                continue;
            }
            if r.offset < tbase || r.offset >= tend {
                continue;
            }
            let off = r.offset;
            let mut call_addr = None;
            for d in 1..=5u32 {
                let Some(ca) = off.checked_sub(d) else {
                    continue;
                };
                if ca < tbase || ca + 5 > tend {
                    continue;
                }
                let slice = &data[(ca - tbase) as usize..(ca - tbase + 5) as usize];
                let mut dec = Decoder::with_ip(32, slice, ca as u64, DecoderOptions::NONE);
                let mut ins = Instruction::default();
                if dec.can_decode() {
                    dec.decode_out(&mut ins);
                    if ins.mnemonic() == Mnemonic::Call {
                        let end = ins.ip().wrapping_add(ins.len() as u64) as u32;
                        if end.abs_diff(off + 4) <= 2 {
                            call_addr = Some((ca, ins.len() as u32));
                            break;
                        }
                    }
                }
            }
            let Some((ca, clen)) = call_addr else {
                no_call += 1;
                continue;
            };
            sites += 1;
            let mut taint: std::collections::BTreeSet<&'static str> = ["eax"].into_iter().collect();
            let mut flagged = false;
            let mut seq = Vec::new();
            let after = ca + clen;
            let end = (after + 64).min(tend);
            if after < end {
                let slice = &data[(after - tbase) as usize..(end - tbase) as usize];
                let mut dec = Decoder::with_ip(32, slice, after as u64, DecoderOptions::NONE);
                let mut ins = Instruction::default();
                while dec.can_decode() && seq.len() < 12 {
                    dec.decode_out(&mut ins);
                    let m = format!("{:?}", ins.mnemonic()).to_lowercase();
                    seq.push(format!("{m} {}", ins_text(&ins)));
                    let b = ins.memory_base();
                    let x = ins.memory_index();
                    if norm_reg(&reg_name(b))
                        .map(|n| taint.contains(n))
                        .unwrap_or(false)
                        || norm_reg(&reg_name(x))
                            .map(|n| taint.contains(n))
                            .unwrap_or(false)
                    {
                        flagged = true;
                    }
                    if m == "ret" || m == "jmp" || (m.starts_with('j') && m != "jmp") {
                        break;
                    }
                    if m == "call" {
                        taint.clear();
                    } else if ins.op_count() > 0 && ins.op_kind(0) == OpKind::Register {
                        if let Some(par) = norm_reg(&reg_name(ins.op_register(0))) {
                            let mut src_t = false;
                            for i in 1..ins.op_count() {
                                if ins.op_kind(i) == OpKind::Register {
                                    if let Some(src) = norm_reg(&reg_name(ins.op_register(i))) {
                                        if taint.contains(src) {
                                            src_t = true;
                                        }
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
                                        && ins.op_register(0) == ins.op_register(1)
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
                if suspects.len() < 16 {
                    suspects.push(json!({"file": p.strip_prefix(&root).unwrap_or(p).display().to_string(), "call": format!("{ca:#x}"), "symbol": r.sym_name, "after": seq}));
                }
            }
        }
    }
    let report = json!({
        "elf_files": files.len(),
        "symbols": symbols,
        "pc32_call_sites": sites,
        "no_call_in_text": no_call,
        "pointer_dereference_sites": deref,
        "suspects": suspects,
        "pass": deref == 0,
    });
    let mut out = report;
    if let Some(exp) = suite.get("expect") {
        let mut actual = BTreeMap::new();
        for k in [
            "elf_files",
            "pc32_call_sites",
            "pointer_dereference_sites",
            "pass",
        ] {
            if let Some(v) = out.get(k) {
                actual.insert(k.to_string(), v.clone());
            }
        }
        let errs = check_expected(exp, &actual);
        out["expect_errors"] = json!(errs);
        if !errs.is_empty() {
            out["pass"] = json!(false);
        }
    }
    Ok(out)
}

pub fn tso_analysis(ctx: &Ctx, suite: &toml::Value) -> Result<Value, String> {
    let root = root_of(ctx, suite);
    let tier_rel = suite
        .get("tier")
        .and_then(|v| v.as_str())
        .unwrap_or("bin/linux32/libtier0.so");
    let shader_rel = suite
        .get("shader")
        .and_then(|v| v.as_str())
        .unwrap_or("bin/linux32/shaderapivk.so");
    let tier = root.join(tier_rel);
    let shader = root.join(shader_rel);
    let mut samples = serde_json::Map::new();
    if let Some(arr) = suite.get("samples").and_then(|v| v.as_array()) {
        for s in arr {
            let name = s.get("name").and_then(|v| v.as_str()).unwrap_or("sample");
            let file = s.get("file").and_then(|v| v.as_str()).unwrap_or("");
            let p = if file == "shader" { &shader } else { &tier };
            let start = s.get("start").and_then(|v| v.as_integer()).unwrap_or(0) as u32;
            let end = s.get("end").and_then(|v| v.as_integer()).unwrap_or(0) as u32;
            let bytes = fs::read(p).map_err(|e| format!("read {}: {e}", p.display()))?;
            let elf = Elf32::parse(&bytes).map_err(|e| format!("elf: {e}"))?;
            let text = elf.section(".text").ok_or("missing .text")?;
            let tb = text.addr;
            let data = elf.section_data(".text").unwrap_or(&[]);
            let a = start.saturating_sub(tb) as usize;
            let b = end.saturating_sub(tb) as usize;
            let slice = data.get(a..b.min(data.len())).unwrap_or(&[]);
            let mut list = Vec::new();
            decode_section(slice, start, |ins| {
                list.push(json!({
                    "addr": format!("{:#x}", ins.ip()),
                    "mnemonic": format!("{:?}", ins.mnemonic()).to_lowercase(),
                    "lock": ins.has_lock_prefix(),
                    "op": ins_text(&ins),
                }));
            });
            samples.insert(name.to_string(), json!(list));
        }
    }
    let focus_names: Vec<String> = suite
        .get("focus_files")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_else(|| {
            vec![
                "libtier0.so".into(),
                "shaderapivk.so".into(),
                "materialsystem.so".into(),
            ]
        });
    let mut lock_sites = 0u64;
    let mut implicit_xchg = 0u64;
    let mut plain_store_zero = 0u64;
    for name in &focus_names {
        let p = root.join("bin/linux32").join(name);
        if !p.exists() {
            continue;
        }
        let bytes = fs::read(&p).map_err(|e| format!("read {}: {e}", p.display()))?;
        let elf = Elf32::parse(&bytes).map_err(|e| format!("elf: {e}"))?;
        for sec in &elf.sections {
            if sec.flags & 4 == 0 || sec.sh_type == 8 {
                continue;
            }
            let a = sec.addr as usize;
            let b = a.saturating_add(sec.size as usize);
            let Some(data) = elf.image.get(a..b) else {
                continue;
            };
            decode_section(data, sec.addr, |ins| {
                if ins.has_lock_prefix() {
                    lock_sites += 1;
                } else if ins.mnemonic() == Mnemonic::Xchg
                    && (0..ins.op_count()).any(|i| ins.op_kind(i) == OpKind::Memory)
                {
                    implicit_xchg += 1;
                }
                if ins.mnemonic() == Mnemonic::Mov
                    && ins.op_count() >= 2
                    && ins.op_kind(0) == OpKind::Memory
                    && ins.op_kind(1) == OpKind::Immediate32
                    && ins.immediate(1) == 0
                    && ins.memory_displacement64() == 0x38
                {
                    plain_store_zero += 1;
                }
            });
        }
    }
    let fixture_rel = suite
        .get("fixture")
        .and_then(|v| v.as_str())
        .unwrap_or("lifter/verify/fixtures/tso_fx.c");
    let fixture = ctx.path(fixture_rel);
    let so = ctx.work.join("tso_fx.so");
    ctx.run(
        "gcc",
        &[
            "-m32".into(),
            "-fPIC".into(),
            "-O1".into(),
            "-ffreestanding".into(),
            "-nostdlib".into(),
            "-fno-stack-protector".into(),
            "-shared".into(),
            fixture.display().to_string(),
            "-o".into(),
            so.display().to_string(),
        ],
        None,
    )?;
    let target = suite
        .get("target")
        .and_then(|v| v.as_str())
        .unwrap_or("tso_store_load");
    let (m0, w0) = lift_one(ctx, &so, target, &ctx.work.join("tso_no_fence"), 8, &[])?;
    let (m1, w1) = lift_one(
        ctx,
        &so,
        target,
        &ctx.work.join("tso_with_fence"),
        8,
        &["--tso-fences".into()],
    )?;
    let b0 = fs::read(&w0).map_err(|e| format!("wasm read: {e}"))?;
    let b1 = fs::read(&w1).map_err(|e| format!("wasm read: {e}"))?;
    let pat = [0xfeu8, 0x03, 0x00];
    let count_pat = |b: &[u8]| b.windows(3).filter(|w| *w == pat).count();
    let c0 = count_pat(&b0);
    let c1 = count_pat(&b1);
    let validate = |p: &std::path::Path| -> bool {
        let script = "const fs=require('fs');const b=fs.readFileSync(process.argv[1]);const m=new WebAssembly.Module(b);console.log(WebAssembly.validate(b));";
        ctx.run_str(
            "node",
            &["-e".into(), script.into(), p.display().to_string()],
            None,
        )
        .map(|s| s.trim() == "true")
        .unwrap_or(false)
    };
    let v0 = validate(&w0);
    let v1 = validate(&w1);
    let pass = v0
        && v1
        && c1 > c0
        && m1.get("tso_fences").and_then(|v| v.as_bool()) == Some(true)
        && m0.get("tso_fences").and_then(|v| v.as_bool()) == Some(false);
    let report = json!({
        "tso_evidence": {
            "locked_atomic_sites_in_focus_modules": lock_sites,
            "implicit_memory_xchg_sites_in_focus_modules": implicit_xchg,
            "plain_mov_zero_to_0x38_lock_word_sites_in_focus_modules": plain_store_zero,
            "focus_modules": focus_names,
            "samples": samples,
        },
        "tso_fences_implementation": {
            "flag": "--tso-fences",
            "fence_byte_pattern_before": c0,
            "fence_byte_pattern_after": c1,
            "wasm_bytes_before": b0.len(),
            "wasm_bytes_after": b1.len(),
            "nodes_valid_before": v0,
            "nodes_valid_after": v1,
            "meta_tso_fences_flag_before": m0.get("tso_fences"),
            "meta_tso_fences_flag_after": m1.get("tso_fences"),
            "pass": pass,
        },
        "pass": pass,
    });
    Ok(report)
}
