use std::fs;
use std::path::Path;

use lifter_core::elf::Elf32;
use serde_json::{Value, json};

use crate::util::{Ctx, lift_one};

fn compile_multi_module(ctx: &Ctx, dir: &Path, name: &str) -> Result<std::path::PathBuf, String> {
    let src = dir.join(name);
    let stem = name.trim_end_matches(".c");
    let so = ctx.work.join(format!("multi_{stem}.so"));
    ctx.run(
        "gcc",
        &[
            "-m32".into(),
            "-shared".into(),
            "-fPIC".into(),
            "-O1".into(),
            "-nostdlib".into(),
            "-fno-stack-protector".into(),
            "-ftls-model=global-dynamic".into(),
            src.display().to_string(),
            "-o".into(),
            so.display().to_string(),
        ],
        None,
    )?;
    Ok(so)
}

fn elf_symbol_value(elf: &Elf32, name: &str) -> Result<u32, String> {
    elf.symbols
        .iter()
        .find(|s| s.name == name && s.shndx != 0)
        .map(|s| s.value)
        .ok_or_else(|| format!("symbol {name} missing"))
}

fn parse_hex(v: &Value) -> Option<u32> {
    let s = v.as_str()?;
    u32::from_str_radix(s.trim().trim_start_matches("0x"), 16).ok()
}

fn read_image_u32(image: &[u8], image_offset: u32, addr: u32) -> Option<u32> {
    if addr < image_offset {
        return None;
    }
    let off = (addr - image_offset) as usize;
    image
        .get(off..off + 4)
        .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
}

pub fn multi_elf_link(ctx: &Ctx, suite: &toml::Value) -> Result<Value, String> {
    let dir = ctx.path(
        suite
            .get("fixture_dir")
            .and_then(|v| v.as_str())
            .unwrap_or("lifter/verify/fixtures/multi"),
    );
    let a_so = compile_multi_module(ctx, &dir, "mod_a.c")?;
    let b_so = compile_multi_module(ctx, &dir, "mod_b.c")?;
    let c_so = compile_multi_module(ctx, &dir, "mod_c.c")?;
    let a_bytes = fs::read(&a_so).map_err(|e| format!("read mod_a: {e}"))?;
    let b_bytes = fs::read(&b_so).map_err(|e| format!("read mod_b: {e}"))?;
    let c_bytes = fs::read(&c_so).map_err(|e| format!("read mod_c: {e}"))?;
    let a_elf = Elf32::parse(&a_bytes).map_err(|e| format!("mod_a elf: {e}"))?;
    let b_elf = Elf32::parse(&b_bytes).map_err(|e| format!("mod_b elf: {e}"))?;
    let c_elf = Elf32::parse(&c_bytes).map_err(|e| format!("mod_c elf: {e}"))?;

    let b_add_local = elf_symbol_value(&b_elf, "b_add")?;
    let b_mul_local = elf_symbol_value(&b_elf, "b_mul")?;
    let b_pure_local = elf_symbol_value(&b_elf, "b_pure")?;
    let b_global_local = elf_symbol_value(&b_elf, "b_global")?;
    let b_counter_local = elf_symbol_value(&b_elf, "b_counter")?;
    let b_ctor_ran_local = elf_symbol_value(&b_elf, "b_ctor_ran")?;
    let b_tls_local = elf_symbol_value(&b_elf, "b_tls")?;
    let b_vtable_local = elf_symbol_value(&b_elf, "b_vtable")?;
    let b_ctor_local = elf_symbol_value(&b_elf, "b_ctor")?;
    let c_bonus_local = elf_symbol_value(&c_elf, "c_bonus")?;
    let a_run_local = elf_symbol_value(&a_elf, "run")?;
    let a_run_ext_local = elf_symbol_value(&a_elf, "run_ext")?;
    let a_tls_probe_local = elf_symbol_value(&a_elf, "tls_probe")?;
    let a_ext_fn_local = elf_symbol_value(&a_elf, "a_ext_fn")?;
    let tls_dtpmod = a_elf
        .relocs
        .iter()
        .find(|r| r.r_type == 35 && r.sym_name == "b_tls")
        .ok_or("mod_a missing DTPMOD32 for b_tls")?;
    let tls_dtpoff = a_elf
        .relocs
        .iter()
        .find(|r| r.r_type == 36 && r.sym_name == "b_tls")
        .ok_or("mod_a missing DTPOFF32 for b_tls")?;
    if tls_dtpmod.offset.wrapping_add(4) != tls_dtpoff.offset {
        return Err("mod_a DTPMOD/DTPOFF pair offsets are not adjacent".into());
    }

    let load_a_cfg = suite
        .get("load_base_a")
        .and_then(|v| v.as_integer())
        .unwrap_or(0x01000000) as u32;
    let load_b_cfg = suite
        .get("load_base_b")
        .and_then(|v| v.as_integer())
        .unwrap_or(0x01100000) as u32;
    let load_c_cfg = suite
        .get("load_base_c")
        .and_then(|v| v.as_integer())
        .unwrap_or(0x01200000) as u32;
    let extern_base = suite
        .get("extern_base")
        .and_then(|v| v.as_integer())
        .unwrap_or(0x6d000000) as u32;
    let extern_size = suite
        .get("extern_size")
        .and_then(|v| v.as_integer())
        .unwrap_or(0x10000) as u32;
    let entry_esp = suite
        .get("entry_esp")
        .and_then(|v| v.as_integer())
        .unwrap_or(0x02000000) as u32;
    let mut results = serde_json::Map::new();
    let mut all_ok = true;
    for (mode, explicit) in [("explicit", true), ("auto", false)] {
        let base_dir = ctx.work.join(format!("multi_link_{mode}"));
        let image = base_dir.with_extension("mem");
        let mut extra = vec![
            "--link-elf".into(),
            b_so.display().to_string(),
            "--link-elf".into(),
            c_so.display().to_string(),
            "--root".into(),
            "0:run_ext".into(),
            "--root".into(),
            "0:tls_probe".into(),
            "--data-init".into(),
            "host".into(),
            "--memory-image-out".into(),
            image.display().to_string(),
            "--memory-pages".into(),
            "1024".into(),
            "--extern-base".into(),
            format!("{extern_base:#x}"),
            "--extern-size".into(),
            format!("{extern_size:#x}"),
        ];
        if explicit {
            extra.extend([
                "--link-base".into(),
                format!("{}={load_a_cfg:#x}", a_so.display()),
                "--link-base".into(),
                format!("{}={load_b_cfg:#x}", b_so.display()),
                "--link-base".into(),
                format!("{}={load_c_cfg:#x}", c_so.display()),
            ]);
        }
        let (meta, wasm) = match lift_one(ctx, &a_so, "run", &base_dir, 64, &extra) {
            Ok(x) => x,
            Err(e) => return Err(format!("{mode} lift: {e}")),
        };
        let traps_empty = meta["traps"]
            .as_array()
            .map(|a| a.is_empty())
            .unwrap_or(false);
        let mods = meta["modules"].as_array().cloned().unwrap_or_default();
        let modules_len_ok = mods.len() == 3;
        let bases: Vec<u32> = mods
            .iter()
            .map(|m| m["loadBase"].as_u64().unwrap_or(0) as u32)
            .collect();
        let bases_ok = if explicit {
            bases.as_slice() == [load_a_cfg, load_b_cfg, load_c_cfg]
        } else {
            let align_up = |v: u32, a: u32| v.saturating_add(a - 1) & !(a - 1);
            let sizes: Vec<u32> = mods
                .iter()
                .map(|m| m["imageSize"].as_u64().unwrap_or(0) as u32)
                .collect();
            bases.len() == 3
                && sizes.len() == 3
                && bases[0] == 0x01000000
                && bases.iter().all(|b| *b >= 0x01000000 && b % 0x10000 == 0)
                && bases.iter().zip(sizes.iter()).all(|(b, s)| *b < b.wrapping_add(*s))
                && bases[0].wrapping_add(sizes[0]) <= bases[1]
                && bases[1].wrapping_add(sizes[1]) <= bases[2]
                && bases[1] == align_up(bases[0].wrapping_add(sizes[0]), 0x10000)
        };
        if bases.len() != 3 {
            return Err(format!("{mode}: expected 3 modules, got {}", bases.len()));
        }
        let (load_a, load_b, load_c) = (bases[0], bases[1], bases[2]);
        let mod_meta_ok = modules_len_ok
            && mods[0]["imageOffset"].as_u64() == Some(0)
            && mods[1]["imageOffset"].as_u64() == Some((load_b - load_a) as u64)
            && mods[2]["imageOffset"].as_u64() == Some((load_c - load_a) as u64)
            && mods[0]["imageSize"].as_u64() == Some(a_elf.image_end as u64)
            && mods[1]["imageSize"].as_u64() == Some(b_elf.image_end as u64)
            && mods[2]["imageSize"].as_u64() == Some(c_elf.image_end as u64)
            && mods[1]["tlsModuleId"].as_u64() == Some(2)
            && mods[0]["tlsModuleId"].is_null()
            && mods[2]["tlsModuleId"].is_null();
        let b_tls_align = b_elf.tls.as_ref().map(|t| t.align.max(4)).unwrap_or(4);
        let b_tls_memsz = b_elf.tls.as_ref().map(|t| t.memsz).unwrap_or(0);
        let b_tls_tp = -(((b_tls_memsz + b_tls_align - 1) & !(b_tls_align - 1)) as i32);
        let tls_meta_ok = mods[1]["tls"]["module_id"].as_u64() == Some(2)
            && mods[1]["tls"]["tp_offset"].as_i64() == Some(b_tls_tp as i64)
            && mods[1]["tls"]["tdata_size"].as_u64()
                == Some(
                    b_elf
                        .tls
                        .as_ref()
                        .map(|t| t.filesz as u64)
                        .unwrap_or(0),
                )
            && meta["tls_modules"]
                .as_array()
                .map(|a| a.len() == 1)
                .unwrap_or(false);
        let sym_ok = |name: &str, expected: u32| -> bool {
            parse_hex(&meta["symbols"][name]) == Some(expected)
        };
        let symbols_ok = sym_ok("b_add", load_b + b_add_local)
            && sym_ok("b_mul", load_b + b_mul_local)
            && sym_ok("b_pure", load_b + b_pure_local)
            && sym_ok("b_global", load_b + b_global_local)
            && sym_ok("b_counter", load_b + b_counter_local)
            && sym_ok("b_ctor_ran", load_b + b_ctor_ran_local)
            && sym_ok("b_tls", load_b + b_tls_local)
            && sym_ok("b_vtable", load_b + b_vtable_local)
            && sym_ok("c_bonus", load_c + c_bonus_local)
            && sym_ok("run", load_a + a_run_local)
            && sym_ok("run_ext", load_a + a_run_ext_local)
            && sym_ok("tls_probe", load_a + a_tls_probe_local)
            && sym_ok("a_ext_fn", load_a + a_ext_fn_local);
        let ctor_addr = load_b + b_ctor_local;
        let ctors = meta["ctors"].as_array().cloned().unwrap_or_default();
        let ctors_ok = ctors.len() == 1
            && ctors[0]["module"].as_u64() == Some(1)
            && parse_hex(&ctors[0]["addr"]) == Some(ctor_addr)
            && mods[1]["ctors"]
                .as_array()
                .map(|a| a.len() == 1 && parse_hex(&a[0]) == Some(ctor_addr))
                .unwrap_or(false);
        let exports_ok = meta["exports"]
            .as_array()
            .map(|a| {
                a.iter().any(|x| x == "__wasm_call_ctors")
                    && a.iter().any(|x| x == "p2w_has_addr")
                    && a.iter().any(|x| x == "p2w_invoke")
            })
            .unwrap_or(false);
        let imp_names: Vec<String> = meta["imports"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .iter()
            .filter_map(|i| i["name"].as_str().map(|s| s.to_string()))
            .collect();
        let host_count = imp_names.iter().filter(|n| *n == "host_add").count();
        let tls_imp_count = imp_names.iter().filter(|n| *n == "___tls_get_addr").count();
        let imports_ok = host_count == 1
            && tls_imp_count == 1
            && !imp_names.iter().any(|n| {
                matches!(
                    n.as_str(),
                    "b_add"
                        | "b_global"
                        | "b_counter"
                        | "b_vtable"
                        | "b_tls"
                        | "b_mul"
                        | "b_pure"
                        | "c_bonus"
                )
            });
        let used_imports_ok = meta["used_imports"]
            .as_array()
            .map(|a| {
                a.iter().any(|x| x == "host_add") && a.iter().any(|x| x == "___tls_get_addr")
            })
            .unwrap_or(false);
        let unresolved_ok = meta["unresolved"]
            .as_array()
            .map(|a| a.is_empty())
            .unwrap_or(false);
        let roots_ok = meta["roots"]
            .as_array()
            .map(|a| {
                a.len() == 3
                    && parse_hex(&a[0]["addr"]) == Some(load_a + a_run_local)
                    && parse_hex(&a[1]["addr"]) == Some(load_a + a_run_ext_local)
                    && parse_hex(&a[2]["addr"]) == Some(load_a + a_tls_probe_local)
            })
            .unwrap_or(false);
        let extern_meta_ok =
            meta["extern_range"]["base_u32"].as_u64() == Some(extern_base as u64)
                && meta["extern_range"]["size"].as_u64() == Some(extern_size as u64);
        let image_offset = meta["memory_image_offset"].as_u64().unwrap_or(0) as u32;
        let image_bytes = fs::read(&image).map_err(|e| format!("{mode} read image: {e}"))?;
        let image_size_ok =
            image_bytes.len() as u64 == meta["memory_image_size"].as_u64().unwrap_or(u64::MAX);
        let b_global_addr = load_b + b_global_local;
        let b_vtable_addr = load_b + b_vtable_local;
        let b_tls_tdata_ptr = meta["modules"][1]["tls"]["tdata_ptr"]
            .as_str()
            .and_then(|s| u32::from_str_radix(s.trim_start_matches("0x"), 16).ok())
            .unwrap_or(0);
        let image_checks_ok = image_size_ok
            && read_image_u32(&image_bytes, image_offset, b_global_addr) == Some(0x100)
            && read_image_u32(&image_bytes, image_offset, b_vtable_addr)
                == Some(load_b + b_mul_local)
            && read_image_u32(&image_bytes, image_offset, b_vtable_addr + 4)
                == Some(load_b + b_pure_local)
            && read_image_u32(&image_bytes, image_offset, b_tls_tdata_ptr) == Some(0x11111111)
            && read_image_u32(&image_bytes, image_offset, b_tls_tdata_ptr + 4) == Some(0x12345678)
            && read_image_u32(&image_bytes, image_offset, load_a + tls_dtpmod.offset) == Some(2)
            && read_image_u32(&image_bytes, image_offset, load_a + tls_dtpoff.offset)
                == Some(b_tls_local);
        let tls_index_addr = load_a + tls_dtpmod.offset;
        let cfg = json!({
            "entry_esp": entry_esp,
            "ret_sentinel": 0x12345678u32,
            "root_arg": 10,
            "host_add_bias": 0x500,
            "tls_ptr": 0x03000000u32,
            "b_tls_value": 0x12345678u32,
            "tls_index_addr": tls_index_addr,
            "expected_tls_mod": 2,
            "expected_tls_off": b_tls_local,
            "extern_target": extern_base.wrapping_add(0x10),
            "extern_arg": 0x40,
            "extern_bias": 0x55,
            "memoryPages": 1024,
        });
        let cfg_path = base_dir.with_extension("cfg.json");
        let out_path = base_dir.with_extension("node.json");
        let _ = fs::remove_file(&out_path);
        fs::write(&cfg_path, serde_json::to_string_pretty(&cfg).unwrap())
            .map_err(|e| format!("{mode} cfg write: {e}"))?;
        ctx.run(
            "node",
            &[
                ctx.path("lifter/verify/multi_elf_link.mjs")
                    .display()
                    .to_string(),
                wasm.display().to_string(),
                base_dir.with_extension("json").display().to_string(),
                image.display().to_string(),
                cfg_path.display().to_string(),
                out_path.display().to_string(),
            ],
            None,
        )?;
        let node_text =
            fs::read_to_string(&out_path).map_err(|e| format!("{mode} node read: {e}"))?;
        let node_report: Value =
            serde_json::from_str(&node_text).map_err(|e| format!("{mode} node json: {e}"))?;
        let node_pass = node_report["pass"].as_bool().unwrap_or(false);
        let mode_pass = traps_empty
            && bases_ok
            && mod_meta_ok
            && tls_meta_ok
            && symbols_ok
            && ctors_ok
            && exports_ok
            && imports_ok
            && used_imports_ok
            && unresolved_ok
            && roots_ok
            && extern_meta_ok
            && image_checks_ok
            && node_pass;
        all_ok &= mode_pass;
        results.insert(
            mode.to_string(),
            json!({
                "ok": mode_pass,
                "bases": bases.iter().map(|b| format!("{b:#x}")).collect::<Vec<_>>(),
                "modules": mods.len(),
                "lifted_functions": meta["lifted_functions"].as_array().map(|a| a.len()).unwrap_or(0),
                "traps": meta["traps"].as_array().map(|a| a.len()).unwrap_or(0),
                "imports": imp_names,
                "ctors": ctors.len(),
                "checks": {
                    "traps_empty": traps_empty,
                    "bases_ok": bases_ok,
                    "mod_meta_ok": mod_meta_ok,
                    "tls_meta_ok": tls_meta_ok,
                    "symbols_ok": symbols_ok,
                    "ctors_ok": ctors_ok,
                    "exports_ok": exports_ok,
                    "imports_ok": imports_ok,
                    "used_imports_ok": used_imports_ok,
                    "unresolved_ok": unresolved_ok,
                    "roots_ok": roots_ok,
                    "extern_meta_ok": extern_meta_ok,
                    "image_checks_ok": image_checks_ok,
                },
                "node_pass": node_pass,
                "node": {
                    "valid": node_report["valid"],
                    "ctorOk": node_report["ctorOk"],
                    "has_addr_ok": node_report["has_addr_ok"],
                    "invoke": node_report["invoke"],
                    "tls_ok": node_report["tls"]["ok"],
                    "extern_ok": node_report["extern_range"]["ok"],
                    "root": node_report["root"],
                    "rootOk": node_report["rootOk"],
                },
                "image_file": image.display().to_string(),
            }),
        );
    }
    Ok(json!({
        "pass": all_ok,
        "modules": 3,
        "results": results,
    }))
}