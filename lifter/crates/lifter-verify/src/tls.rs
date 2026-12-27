use lifter_core::eh_frame;
use lifter_core::elf::Elf32;
use lifter_core::reloc::*;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;

use crate::util::{Ctx, lift_one, unique_so};

fn section_word(elf: &Elf32, off: u32, delta: u32) -> Option<u32> {
    let a = off.checked_add(delta)?;
    for s in &elf.sections {
        if s.sh_type != 8 && a >= s.addr && a < s.addr.saturating_add(s.size) {
            let idx = a as usize;
            return elf
                .image
                .get(idx..idx + 4)
                .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]));
        }
    }
    None
}

pub fn tls_reloc_real(ctx: &Ctx, suite: &toml::Value) -> Result<Value, String> {
    let root = ctx.path(
        suite
            .get("root")
            .and_then(|v| v.as_str())
            .unwrap_or("vendor/depots/661/27196539"),
    );
    let files = unique_so(&root)?;
    let consts: BTreeMap<&str, u32> = [
        ("R_386_TLS_TPOFF", R_386_TLS_TPOFF),
        ("R_386_TLS_IE", R_386_TLS_IE),
        ("R_386_TLS_GOTIE", R_386_TLS_GOTIE),
        ("R_386_TLS_LE", R_386_TLS_LE),
        ("R_386_TLS_GD", R_386_TLS_GD),
        ("R_386_TLS_LDM", R_386_TLS_LDM),
        ("R_386_TLS_DTPMOD32", R_386_TLS_DTPMOD32),
        ("R_386_TLS_DTPOFF32", R_386_TLS_DTPOFF32),
        ("R_386_TLS_TPOFF32", R_386_TLS_TPOFF32),
    ]
    .into_iter()
    .collect();
    let mut const_ok = true;
    if let Some(exp) = suite.get("constants").and_then(|v| v.as_table()) {
        for (k, v) in exp {
            if consts.get(k.as_str()).copied().map(|x| x as i64) != v.as_integer() {
                const_ok = false;
            }
        }
    }
    let module_id = suite
        .get("module_id")
        .and_then(|v| v.as_integer())
        .unwrap_or(7) as u32;
    let tp_offset = suite
        .get("tp_offset")
        .and_then(|v| v.as_integer())
        .unwrap_or(-16) as i32;
    let sym_mod = suite
        .get("symbol_module")
        .and_then(|v| v.as_integer())
        .unwrap_or(3) as u32;
    let sym_off = suite
        .get("symbol_offset")
        .and_then(|v| v.as_integer())
        .unwrap_or(8) as u32;
    let thread_sym = suite
        .get("thread_symbol")
        .and_then(|v| v.as_str())
        .unwrap_or("g_nThreadID");
    let expected_dtpmod = suite
        .get("expected_dtpmod32")
        .and_then(|v| v.as_integer())
        .unwrap_or(51) as u64;
    let expected_dtpoff = suite
        .get("expected_dtpoff32")
        .and_then(|v| v.as_integer())
        .unwrap_or(5) as u64;
    let mut total_dtpmod = 0u64;
    let mut total_dtpoff = 0u64;
    let mut pairs = 0u64;
    let mut single_preserved = 0u64;
    let mut failures = Vec::new();
    let mut per_file = Vec::new();
    let mut wi = 0usize;
    for p in &files {
        let bytes = fs::read(p).map_err(|e| format!("read {}: {e}", p.display()))?;
        let elf = Elf32::parse(&bytes).map_err(|e| format!("elf {}: {e}", p.display()))?;
        let dtpmods: Vec<_> = elf.relocs.iter().filter(|r| r.r_type == 35).collect();
        let dtpoffs: Vec<_> = elf.relocs.iter().filter(|r| r.r_type == 36).collect();
        if dtpmods.is_empty() && dtpoffs.is_empty() {
            continue;
        }
        let dtpoff_offs: BTreeSet<u32> = dtpoffs.iter().map(|r| r.offset).collect();
        let fdes = eh_frame::parse_fdes(&elf).map_err(|e| format!("fdes: {e}"))?;
        let target_addr = fdes
            .iter()
            .filter(|f| f.end > f.start)
            .min_by_key(|f| f.end - f.start)
            .map(|f| f.start)
            .ok_or("no fde")?;
        let target = format!("{target_addr:#x}");
        wi += 1;
        let base = ctx.work.join(format!("tls/{wi}"));
        let img = base.with_extension("mem");
        let extra = vec![
            "--data-init".into(),
            "host".into(),
            "--memory-image-out".into(),
            img.display().to_string(),
            "--tls-layout".into(),
            "--tls-module-id".into(),
            module_id.to_string(),
            "--tls-tp-offset".into(),
            tp_offset.to_string(),
            "--tls-symbol".into(),
            format!("{thread_sym}={sym_mod}:{sym_off}"),
        ];
        let (meta, _) = lift_one(ctx, p, &target, &base, 1, &extra)?;
        let data = fs::read(&img).map_err(|e| format!("image {}: {e}", img.display()))?;
        let mut f_fail: Vec<String> = Vec::new();
        if meta.get("loadBase").and_then(|v| v.as_u64()) != Some(0) {
            f_fail.push(format!("meta loadBase {:?}", meta.get("loadBase")));
        }
        if !meta
            .get("unresolved")
            .and_then(|v| v.as_array())
            .map(|a| a.is_empty())
            .unwrap_or(false)
        {
            f_fail.push(format!("meta unresolved {:?}", meta.get("unresolved")));
        }
        for r in &dtpmods {
            total_dtpmod += 1;
            let off = r.offset as usize;
            if off + 8 > data.len() {
                f_fail.push(format!("DTPMOD off {off:#x} past image"));
                continue;
            }
            let w0 = u32::from_le_bytes(data[off..off + 4].try_into().unwrap());
            let w1 = u32::from_le_bytes(data[off + 4..off + 8].try_into().unwrap());
            let is_threadid = r.sym_name == thread_sym;
            let exp_mod = if is_threadid { sym_mod } else { module_id };
            if w0 != exp_mod {
                f_fail.push(format!("DTPMOD {off:#x} module={w0} expected {exp_mod}"));
            }
            if dtpoff_offs.contains(&r.offset.wrapping_add(4)) {
                pairs += 1;
                if w1 != sym_off {
                    f_fail.push(format!(
                        "DTPOFF pair {off:#x} offset={w1} expected {sym_off}"
                    ));
                }
            } else {
                single_preserved += 1;
                if let Some(prev) = section_word(&elf, r.offset, 4) {
                    if prev != w1 {
                        f_fail.push(format!(
                            "DTPMOD-only {off:#x} word2 changed {prev:#x}->{w1:#x}"
                        ));
                    }
                }
            }
        }
        for r in &dtpoffs {
            total_dtpoff += 1;
            let off = r.offset as usize;
            if off + 4 > data.len() {
                f_fail.push(format!("DTPOFF off {off:#x} past image"));
                continue;
            }
            let w = u32::from_le_bytes(data[off..off + 4].try_into().unwrap());
            if w != sym_off {
                f_fail.push(format!("DTPOFF {off:#x} offset={w} expected {sym_off}"));
            }
        }
        if p.file_name().and_then(|x| x.to_str()) == Some("libtier0.so") {
            let base2 = ctx.work.join(format!("tls/{wi}_local"));
            let img2 = base2.with_extension("mem");
            let extra2 = vec![
                "--data-init".into(),
                "host".into(),
                "--memory-image-out".into(),
                img2.display().to_string(),
                "--tls-layout".into(),
                "--tls-module-id".into(),
                module_id.to_string(),
                "--tls-tp-offset".into(),
                tp_offset.to_string(),
            ];
            lift_one(ctx, p, &target, &base2, 1, &extra2)?;
            let data2 = fs::read(&img2).map_err(|e| format!("image: {e}"))?;
            for r in &dtpmods {
                if r.sym_name == thread_sym {
                    let off = r.offset as usize;
                    if off + 8 <= data2.len() {
                        let w0 = u32::from_le_bytes(data2[off..off + 4].try_into().unwrap());
                        let w1 = u32::from_le_bytes(data2[off + 4..off + 8].try_into().unwrap());
                        if w0 != module_id || w1 != sym_off {
                            f_fail.push(format!("libtier0 local {thread_sym} {w0}:{w1} expected {module_id}:{sym_off}"));
                        }
                    }
                }
            }
        }
        let rel = p.strip_prefix(&root).unwrap_or(p).display().to_string();
        if !f_fail.is_empty() {
            for f in &f_fail {
                failures.push(format!("{rel}: {f}"));
            }
        }
        per_file.push(json!({"file": rel, "dtpmod32": dtpmods.len(), "dtpoff32": dtpoffs.len(), "failures": f_fail}));
    }
    let consts_json: Value = Value::Object(
        consts
            .iter()
            .map(|(k, v)| (k.to_string(), json!(*v)))
            .collect(),
    );
    let pass = const_ok
        && failures.is_empty()
        && total_dtpmod == expected_dtpmod
        && total_dtpoff == expected_dtpoff;
    let report = json!({
        "elf_files": files.len(),
        "modules_with_tls_relocs": per_file.len(),
        "dtpmod32": total_dtpmod,
        "dtpoff32": total_dtpoff,
        "dtpmod_only_word2_preserved": single_preserved,
        "dtpmod_dtpoff_pairs": pairs,
        "constants_standard": const_ok,
        "constants_seen": consts_json,
        "failures": failures,
        "per_file": per_file,
        "pass": pass,
    });
    Ok(report)
}
