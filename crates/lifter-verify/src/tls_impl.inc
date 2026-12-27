use crate::util::{Ctx, Tv, av, em, expect_ok, le32, lift_one, unique_so};
use lifter_core::eh_frame;
use lifter_core::elf::Elf32;
use lifter_core::reloc::*;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;

fn section_word(elf: &Elf32, off: u32, delta: u32) -> Option<u32> {
    let a = off.checked_add(delta)?;
    elf.sections
        .iter()
        .find(|s| {
            s.sh_type != 8 && a >= s.addr && a < s.addr.saturating_add(s.size)
        })
        .and_then(|_| le32(&elf.image, a as usize))
}
pub fn tls_reloc_real(ctx: &Ctx, suite: &toml::Value) -> Result<Value, String> {
    let root = ctx.path(suite.s("root", "vendor/depots/661/27196539"));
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
            let got = consts.get(k.as_str()).copied().map(|x| x as i64);
            if got != v.as_integer() {
                const_ok = false;
            }
        }
    }
    let mid = suite.u("module_id", 7);
    let tpo = suite.i("tp_offset", -16) as i32;
    let smod = suite.u("symbol_module", 3);
    let soff = suite.u("symbol_offset", 8);
    let tsym = suite.s("thread_symbol", "g_nThreadID");
    let exp_mod = suite.i("expected_dtpmod32", 51) as u64;
    let exp_off = suite.i("expected_dtpoff32", 5) as u64;
    let (mut tm, mut to, mut pairs, mut single) = (0u64, 0u64, 0u64, 0u64);
    let mut failures = Vec::new();
    let mut wi = 0usize;
    for p in &files {
        let elf = em(Elf32::parse(&em(fs::read(p))?))?;
        let mods: Vec<_> =
            elf.relocs.iter().filter(|r| r.r_type == 35).collect();
        let offs: Vec<_> =
            elf.relocs.iter().filter(|r| r.r_type == 36).collect();
        if mods.is_empty() && offs.is_empty() {
            continue;
        }
        let off_set: BTreeSet<u32> = offs.iter().map(|r| r.offset).collect();
        let fdes = em(eh_frame::parse_fdes(&elf))?;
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
        let extra = av![
            "--data-init",
            "host",
            "--memory-image-out",
            img.display(),
            "--tls-layout",
            "--tls-module-id",
            mid,
            "--tls-tp-offset",
            tpo,
            "--tls-symbol",
            format!("{tsym}={smod}:{soff}")
        ];
        let (meta, _) = lift_one(ctx, p, &target, &base, 1, &extra)?;
        let data = em(fs::read(&img))?;
        let mut fail: Vec<String> = Vec::new();
        if meta.get("loadBase").and_then(|v| v.as_u64()) != Some(0) {
            fail.push("loadBase".into());
        }
        let uok = meta
            .get("unresolved")
            .and_then(|v| v.as_array())
            .map(|a| a.is_empty())
            .unwrap_or(false);
        if !uok {
            fail.push("unresolved".into());
        }
        for r in &mods {
            tm += 1;
            let off = r.offset as usize;
            let pair = (le32(&data, off), le32(&data, off + 4));
            let (Some(w0), Some(w1)) = pair else {
                fail.push(format!("DTPMOD {off:#x} past"));
                continue;
            };
            let emod = if r.sym_name == tsym { smod } else { mid };
            if w0 != emod {
                fail.push(format!("DTPMOD {off:#x} {w0}!={emod}"));
            }
            if off_set.contains(&r.offset.wrapping_add(4)) {
                pairs += 1;
                if w1 != soff {
                    fail.push(format!("pair {off:#x} {w1}!={soff}"));
                }
            } else {
                single += 1;
                if let Some(prev) = section_word(&elf, r.offset, 4) {
                    if prev != w1 {
                        fail.push(format!("word2 {off:#x} {prev:#x}->{w1:#x}"));
                    }
                }
            }
        }
        for r in &offs {
            to += 1;
            let off = r.offset as usize;
            let Some(w) = le32(&data, off) else {
                fail.push(format!("DTPOFF {off:#x} past"));
                continue;
            };
            if w != soff {
                fail.push(format!("DTPOFF {off:#x} {w}!={soff}"));
            }
        }
        if p.file_name().and_then(|x| x.to_str()) == Some("libtier0.so") {
            let base2 = ctx.work.join(format!("tls/{wi}_local"));
            let img2 = base2.with_extension("mem");
            let extra2 = av![
                "--data-init",
                "host",
                "--memory-image-out",
                img2.display(),
                "--tls-layout",
                "--tls-module-id",
                mid,
                "--tls-tp-offset",
                tpo
            ];
            lift_one(ctx, p, &target, &base2, 1, &extra2)?;
            let data2 = em(fs::read(&img2))?;
            for r in &mods {
                if r.sym_name == tsym {
                    let off = r.offset as usize;
                    let pair = (le32(&data2, off), le32(&data2, off + 4));
                    if let (Some(w0), Some(w1)) = pair {
                        if w0 != mid || w1 != soff {
                            fail.push(format!("local {tsym} {w0}:{w1}"));
                        }
                    }
                }
            }
        }
        let rel = p.strip_prefix(&root).unwrap_or(p).display().to_string();
        failures.extend(fail.into_iter().map(|f| format!("{rel}: {f}")));
    }
    let pass =
        const_ok && failures.is_empty() && tm == exp_mod && to == exp_off;
    Ok(expect_ok(
        suite,
        json!({
            "elf_files": files.len(), "dtpmod32": tm, "dtpoff32": to,
            "dtpmod_only_word2_preserved": single, "dtpmod_dtpoff_pairs": pairs,
            "constants_standard": const_ok, "constants_seen": consts,
            "failures": failures, "pass": pass,
        }),
    ))
}
