use std::fs;
use std::path::Path;

use lifter_core::elf::Elf32;
use serde_json::{Value, json};

use crate::util::{Ctx, lift_one, sha256_bytes};

fn compile_asm(ctx: &Ctx, src: &Path, stem: &str) -> Result<std::path::PathBuf, String> {
    let obj = ctx.work.join(format!("{stem}.o"));
    let so = ctx.work.join(format!("{stem}.so"));
    ctx.run(
        "as",
        &[
            "--32".into(),
            src.display().to_string(),
            "-o".into(),
            obj.display().to_string(),
        ],
        None,
    )?;
    ctx.run(
        "ld",
        &[
            "-m".into(),
            "elf_i386".into(),
            "-shared".into(),
            "-z".into(),
            "notext".into(),
            obj.display().to_string(),
            "-o".into(),
            so.display().to_string(),
        ],
        None,
    )?;
    Ok(so)
}

fn parse_last_json(s: &str) -> Result<Value, String> {
    let line = s
        .lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .ok_or("empty output")?;
    serde_json::from_str(line).map_err(|e| format!("json parse: {e}: {line}"))
}

pub fn shared_memory_smoke(ctx: &Ctx, suite: &toml::Value) -> Result<Value, String> {
    let fixture = ctx.path(
        suite
            .get("fixture")
            .and_then(|v| v.as_str())
            .unwrap_or("lifter/verify/fixtures/shared_memory_smoke.s"),
    );
    let so = compile_asm(ctx, &fixture, "shared_smoke")?;
    let runner = ctx.path("lifter/verify/shared_memory_smoke.mjs");
    let max_pages = suite
        .get("max_pages")
        .and_then(|v| v.as_integer())
        .unwrap_or(256);
    let mut results = serde_json::Map::new();
    let mut both_ok = true;
    for (mode, extra) in [
        (
            "passive",
            vec![
                "--shared-memory".to_string(),
                "--max-memory-pages".into(),
                max_pages.to_string(),
            ],
        ),
        (
            "host",
            vec![
                "--shared-memory".into(),
                "--max-memory-pages".into(),
                max_pages.to_string(),
                "--data-init".into(),
                "host".into(),
                "--memory-image-out".into(),
                ctx.work.join("shared_image.bin").display().to_string(),
            ],
        ),
    ] {
        let base = ctx.work.join(format!("shared_{mode}"));
        let (meta, wasm) = lift_one(ctx, &so, "smoke_inc", &base, 64, &extra)?;
        let workers = if mode == "passive" { 2 } else { 1 };
        let args = vec![
            runner.display().to_string(),
            wasm.display().to_string(),
            mode.to_string(),
            if mode == "host" {
                ctx.work.join("shared_image.bin").display().to_string()
            } else {
                String::new()
            },
            "64".into(),
            max_pages.to_string(),
            workers.to_string(),
        ];
        let stdout = ctx.run_str("node", &args, None)?;
        let smoke = parse_last_json(&stdout)?;
        let workers_ok = smoke["workers"]
            .as_array()
            .map(|arr| {
                arr.iter().all(|r| {
                    let eax = r["eax"].as_u64().unwrap_or(0);
                    let target = r["target"].as_u64().unwrap_or(0);
                    eax >= 42 && eax <= 41 + workers as u64 && target >= eax
                })
            })
            .unwrap_or(false);
        let mut ok = workers_ok
            && smoke["finalTarget"].as_u64() == Some(41 + workers as u64)
            && smoke["imports"]
                .as_array()
                .and_then(|a| a.first())
                .map(|x| x["module"] == "env" && x["name"] == "memory" && x["kind"] == "memory")
                .unwrap_or(false);
        if mode == "host" {
            let img =
                fs::read(ctx.work.join("shared_image.bin")).map_err(|e| format!("image: {e}"))?;
            let host_target = if img.len() >= 0x3004 {
                Some(u32::from_le_bytes(img[0x3000..0x3004].try_into().unwrap()))
            } else {
                None
            };
            ok = ok && host_target == Some(41);
        } else {
            ok = ok
                && smoke["finalInitFlag"].as_u64() == Some(2)
                && meta["exports"]
                    .as_array()
                    .map(|a| a.iter().any(|x| x == "__init_memory_once"))
                    .unwrap_or(false);
        }
        both_ok &= ok;
        results.insert(
            mode.to_string(),
            json!({
                "meta_shared_memory": meta["shared_memory"],
                "meta_data_init": meta["data_init"],
                "meta_memory_max_pages": meta["memory_max_pages"],
                "meta_exports": meta["exports"],
                "imports": smoke["imports"],
                "memoryShared": smoke["memoryShared"],
                "workers": smoke["workers"],
                "finalTarget": smoke["finalTarget"],
                "finalInitFlag": smoke["finalInitFlag"],
                "ok": ok,
            }),
        );
    }
    Ok(
        json!({"shared_memory_import": true, "both_ok": both_ok, "results": results, "pass": both_ok}),
    )
}

pub fn cp0_cp1_smoke(ctx: &Ctx, suite: &toml::Value) -> Result<Value, String> {
    let fx_c = ctx.path(
        suite
            .get("fx_c")
            .and_then(|v| v.as_str())
            .unwrap_or("lifter/verify/fixtures/cp0_fx.c"),
    );
    let ua_s = ctx.path(
        suite
            .get("ua_s")
            .and_then(|v| v.as_str())
            .unwrap_or("lifter/verify/fixtures/cp0_ua8.s"),
    );
    let fx_o = ctx.work.join("cp0_fx.o");
    let ua_o = ctx.work.join("cp0_ua8.o");
    let fx_so = ctx.work.join("cp0_fx.so");
    ctx.run(
        "gcc",
        &[
            "-m32".into(),
            "-fPIC".into(),
            "-O2".into(),
            "-ffreestanding".into(),
            "-nostdlib".into(),
            "-fno-stack-protector".into(),
            "-ftls-model=global-dynamic".into(),
            "-c".into(),
            fx_c.display().to_string(),
            "-o".into(),
            fx_o.display().to_string(),
        ],
        None,
    )?;
    ctx.run(
        "as",
        &[
            "--32".into(),
            ua_s.display().to_string(),
            "-o".into(),
            ua_o.display().to_string(),
        ],
        None,
    )?;
    ctx.run(
        "ld",
        &[
            "-m".into(),
            "elf_i386".into(),
            "-shared".into(),
            "-z".into(),
            "notext".into(),
            fx_o.display().to_string(),
            ua_o.display().to_string(),
            "-o".into(),
            fx_so.display().to_string(),
        ],
        None,
    )?;
    let common = vec![
        "--shared-memory".to_string(),
        "--max-memory-pages".into(),
        "32768".into(),
        "--data-init".into(),
        "passive-once".into(),
    ];
    let mut fx_lift = common.clone();
    fx_lift.extend(
        [
            "--init-flag-addr",
            "0x3d0000",
            "--tls-layout",
            "--tls-module-id",
            "0",
            "--tls-tp-offset",
            "-16",
        ]
        .iter()
        .map(|s| s.to_string()),
    );
    let fx_names = [
        "gs0",
        "gs14",
        "gd_get",
        "gd_set",
        "gd_get_bss",
        "gd_set_bss",
        "read_magic",
        "ua_add4",
        "ua_cmpxchg8b",
        "key_create",
        "key_set",
    ];
    let mut fx_modules = serde_json::Map::new();
    let mut gd_meta = Value::Null;
    for name in fx_names {
        let base = ctx.work.join(format!("cp0fx_{name}"));
        let (m, w) = lift_one(ctx, &fx_so, name, &base, 16, &fx_lift)?;
        if m["traps"]
            .as_array()
            .map(|a| !a.is_empty())
            .unwrap_or(false)
        {
            return Err(format!("lift traps in {name}: {}", m["traps"]));
        }
        if name == "gd_get" {
            gd_meta = m.clone();
        }
        fx_modules.insert(
            name.to_string(),
            json!({
                "wasm": w.display().to_string(),
                "meta": w.with_extension("json").display().to_string(),
                "runtime_imports": m["runtime_imports"],
                "used_imports": m["used_imports"],
            }),
        );
    }
    let tdata_hex = gd_meta["tls"]["tdata_hex"].as_str().unwrap_or("");
    let mut tdata_bytes = Vec::new();
    for i in (0..tdata_hex.len()).step_by(2) {
        tdata_bytes.push(u8::from_str_radix(&tdata_hex[i..i + 2], 16).unwrap_or(0));
    }
    let tls_spec = json!({
        "tdata": tdata_bytes,
        "tdataSize": tdata_bytes.len(),
        "tbssSize": gd_meta["tls"]["tbss_size"],
        "align": 16,
    });
    let tier = ctx.path("vendor/depots/661/27196539/bin/linux32/libtier0.so");
    let mut tier_lift = common.clone();
    tier_lift.extend(
        [
            "--init-flag-addr",
            "0x3e0000",
            "--tls-module-id",
            "0",
            "--tls-tp-offset",
            "-16",
        ]
        .iter()
        .map(|s| s.to_string()),
    );
    let mut tier_modules = serde_json::Map::new();
    for (name, sym) in [
        ("thread_get_id", "0x16e10"),
        ("thread_in_main", "0x16e70"),
        ("declare_main", "0x16e90"),
    ] {
        let base = ctx.work.join(format!("cp0tier_{name}"));
        let (m, w) = lift_one(ctx, &tier, sym, &base, 16, &tier_lift)?;
        if m["traps"]
            .as_array()
            .map(|a| !a.is_empty())
            .unwrap_or(false)
        {
            return Err(format!("lift traps in tier {name}"));
        }
        tier_modules.insert(name.to_string(), json!({
            "wasm": w.display().to_string(), "meta": w.with_extension("json").display().to_string(),
            "runtime_imports": m["runtime_imports"], "used_imports": m["used_imports"],
        }));
    }
    let mi = ctx.path("vendor/depots/661/27196539/bin/linux32/libmimalloc.so");
    let mut mi_lift = common.clone();
    mi_lift.extend(
        [
            "--init-flag-addr",
            "0x3e0000",
            "--tls-layout",
            "--tls-module-id",
            "0",
            "--tls-tp-offset",
            "-16",
        ]
        .iter()
        .map(|s| s.to_string()),
    );
    let (mi_m, mi_w) = lift_one(
        ctx,
        &mi,
        "0x90c0",
        &ctx.work.join("cp0mi_gs_self"),
        16,
        &mi_lift,
    )?;
    if mi_m["traps"]
        .as_array()
        .map(|a| !a.is_empty())
        .unwrap_or(false)
    {
        return Err("lift traps in mimalloc gs_self".into());
    }
    let runtime_wasm = ctx.path(
        suite
            .get("runtime_wasm")
            .and_then(|v| v.as_str())
            .unwrap_or("runtime/threads/build/runtime-threads.wasm"),
    );
    if !runtime_wasm.exists() {
        return Err(format!(
            "missing {} (build runtime/threads first)",
            runtime_wasm.display()
        ));
    }
    let cfg = json!({
        "runtime_wasm": runtime_wasm.display().to_string(),
        "fx": {"modules": fx_modules, "init_flag": "0x3d0000", "magic": "0x51a7c0de", "tls": tls_spec, "tdata_hex": tdata_hex, "tbss_size": gd_meta["tls"]["tbss_size"]},
        "tier": {"modules": tier_modules, "init_flag": "0x3e0000", "global_main_id": "0x5db00"},
        "mimalloc": {"modules": {"gs_self": {"wasm": mi_w.display().to_string(), "meta": mi_w.with_extension("json").display().to_string(),
            "runtime_imports": mi_m["runtime_imports"], "used_imports": mi_m["used_imports"]}}, "init_flag": "0x3e0000", "global_self": "0x31630"},
    });
    let cfg_path = ctx.work.join("cp0_cp1_config.json");
    fs::write(&cfg_path, serde_json::to_string_pretty(&cfg).unwrap())
        .map_err(|e| format!("write cfg: {e}"))?;
    let out_path = ctx.out.join("cp0_cp1_node.json");
    let _ = fs::remove_file(&out_path);
    ctx.run(
        "node",
        &[
            ctx.path("lifter/verify/cp0_cp1_smoke.mjs")
                .display()
                .to_string(),
            cfg_path.display().to_string(),
            out_path.display().to_string(),
        ],
        None,
    )?;
    let text = fs::read_to_string(&out_path).map_err(|e| format!("read node report: {e}"))?;
    let report: Value = serde_json::from_str(&text).map_err(|e| format!("report json: {e}"))?;
    let pass = report
        .get("pass")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    Ok(
        json!({"pass": pass, "phases": report.get("phases").cloned().unwrap_or(Value::Null), "node_report": report}),
    )
}

pub fn cp2_large_image(ctx: &Ctx, suite: &toml::Value) -> Result<Value, String> {
    let fixture = ctx.path(
        suite
            .get("fixture")
            .and_then(|v| v.as_str())
            .unwrap_or("lifter/verify/fixtures/cp2_big.s"),
    );
    let so = compile_asm(ctx, &fixture, "cp2_big")?;
    let load_base = suite
        .get("load_base")
        .and_then(|v| v.as_integer())
        .unwrap_or(0x01000000) as u32;
    let pages = suite
        .get("pages")
        .and_then(|v| v.as_integer())
        .unwrap_or(1024);
    let max_pages = suite
        .get("max_pages")
        .and_then(|v| v.as_integer())
        .unwrap_or(2048);
    let image = ctx.work.join("cp2_big.mem");
    let extra = vec![
        "--shared-memory".into(),
        "--memory-pages".into(),
        pages.to_string(),
        "--max-memory-pages".into(),
        max_pages.to_string(),
        "--load-base".into(),
        format!("{load_base:#x}"),
        "--data-init".into(),
        "host".into(),
        "--memory-image-out".into(),
        image.display().to_string(),
    ];
    let (meta, wasm) = lift_one(ctx, &so, "big_read", &ctx.work.join("cp2_big"), 4, &extra)?;
    if meta["traps"]
        .as_array()
        .map(|a| !a.is_empty())
        .unwrap_or(false)
    {
        return Err(format!("traps: {}", meta["traps"]));
    }
    let bytes = fs::read(&so).map_err(|e| format!("elf: {e}"))?;
    let elf = Elf32::parse(&bytes).map_err(|e| format!("elf: {e}"))?;
    let magic_addr = elf
        .symbols
        .iter()
        .find(|s| s.name == "big_magic")
        .map(|s| s.value)
        .ok_or("big_magic symbol missing")?;
    let rt = ctx.path(
        suite
            .get("runtime_wasm")
            .and_then(|v| v.as_str())
            .unwrap_or("runtime/threads/build/runtime-threads.wasm"),
    );
    if !rt.exists() {
        return Err(format!("missing {}", rt.display()));
    }
    let rt_bytes = fs::read(&rt).map_err(|e| format!("rt: {e}"))?;
    let tgt_bytes = fs::read(&wasm).map_err(|e| format!("wasm: {e}"))?;
    let img_bytes = fs::read(&image).map_err(|e| format!("image: {e}"))?;
    let manifest = json!({
        "schemaVersion": 1, "release": "cp2-large-image",
        "wasm": [
            {"id":"runtime-threads","role":"runtime","key":"wasm/runtime-threads.wasm","size":rt_bytes.len(),
             "sha256":sha256_bytes(&rt_bytes),"priority":"critical","abi":"wasm32"},
            {"id":"big","role":"lifted","key":"wasm/big.wasm","size":tgt_bytes.len(),"sha256":sha256_bytes(&tgt_bytes),
             "priority":"critical","abi":"wasm32","initialPages":pages,"maxPages":max_pages,"dataInit":"host-image-once",
             "memoryImage":{"key":"wasm/big.mem","size":img_bytes.len(),"sha256":sha256_bytes(&img_bytes),
               "priority":"critical","offset":load_base}},
        ],
        "assets": []
    });
    let out_path = ctx.out.join("cp2_large_image_node.json");
    let _ = fs::remove_file(&out_path);
    let cfg = json!({
        "work": ctx.work.display().to_string(), "manifest": manifest,
        "runtimeWasm": rt.display().to_string(), "targetWasm": wasm.display().to_string(), "image": image.display().to_string(),
        "workerScript": ctx.path("runtime/threads/test/worker.mts").display().to_string(),
        "out": out_path.display().to_string(), "magicAddr": load_base + magic_addr, "loadBase": load_base,
        "meta": {"loadBase": meta["loadBase"], "imageBytes": meta["image_bytes"], "memoryImageSize": meta["memory_image_size"],
                 "funcAddr": meta["func_addr"], "imageBytesMeta": meta["memory_image_offset"], "imageSlice": img_bytes.len()},
    });
    let cfg_path = ctx.work.join("cp2_boot_config.json");
    fs::write(&cfg_path, serde_json::to_string_pretty(&cfg).unwrap())
        .map_err(|e| format!("cfg: {e}"))?;
    ctx.run(
        "node",
        &[
            ctx.path("lifter/verify/cp2_large_image_boot.mts")
                .display()
                .to_string(),
            cfg_path.display().to_string(),
        ],
        Some(&ctx.repo),
    )?;
    let text = fs::read_to_string(&out_path).map_err(|e| format!("node report: {e}"))?;
    let rep: Value = serde_json::from_str(&text).map_err(|e| format!("report json: {e}"))?;
    let pass = rep.get("pass").and_then(|v| v.as_bool()).unwrap_or(false);
    Ok(json!({"pass": pass, "report": rep}))
}

fn run_extern_wasm(
    ctx: &Ctx,
    wasm: &Path,
    tag: &str,
    esp: u32,
    ret_sentinel: u32,
    args: &[u32],
    watch: &[u32],
) -> Result<Value, String> {
    let cfg_path = ctx.work.join(format!("extern_{tag}_cfg.json"));
    let out_path = ctx.work.join(format!("extern_{tag}_out.json"));
    let cfg = json!({
        "esp": esp,
        "ret_sentinel": ret_sentinel,
        "args": args,
        "watch": watch,
    });
    fs::write(
        &cfg_path,
        serde_json::to_string(&cfg).map_err(|e| format!("cfg json: {e}"))?,
    )
    .map_err(|e| format!("write cfg: {e}"))?;
    let runner = ctx.path("lifter/verify/extern_trampoline.mjs");
    ctx.run(
        "node",
        &[
            runner.display().to_string(),
            wasm.display().to_string(),
            cfg_path.display().to_string(),
            out_path.display().to_string(),
        ],
        None,
    )?;
    let text = fs::read_to_string(&out_path).map_err(|e| format!("read extern out: {e}"))?;
    serde_json::from_str(&text).map_err(|e| format!("extern out json: {e}"))
}

fn has_extern_import(report: &Value) -> bool {
    report["imports"]
        .as_array()
        .map(|a| {
            a.iter().any(|d| {
                d["module"] == "env"
                    && d["name"] == "__p2w_external_call"
                    && d["kind"] == "function"
            })
        })
        .unwrap_or(false)
}

pub fn extern_trampoline(ctx: &Ctx, suite: &toml::Value) -> Result<Value, String> {
    let fixture = ctx.path(
        suite
            .get("fixture")
            .and_then(|v| v.as_str())
            .unwrap_or("lifter/verify/fixtures/extern_trampoline.s"),
    );
    let so = compile_asm(ctx, &fixture, "extern_trampoline")?;
    let bytes = fs::read(&so).map_err(|e| format!("elf read: {e}"))?;
    let elf = Elf32::parse(&bytes).map_err(|e| format!("elf parse: {e}"))?;
    let sym = |name: &str| -> Result<u32, String> {
        elf.symbols
            .iter()
            .find(|s| s.name == name)
            .map(|s| s.value)
            .ok_or_else(|| format!("missing symbol {name}"))
    };
    let extern_base = suite
        .get("extern_base")
        .and_then(|v| v.as_integer())
        .unwrap_or(0x6d000000) as u32;
    let extern_size = suite
        .get("extern_size")
        .and_then(|v| v.as_integer())
        .unwrap_or(0x10000) as u32;
    let external_target = suite
        .get("external_target")
        .and_then(|v| v.as_integer())
        .unwrap_or(0x6d000010) as u32;
    let external_direct_target = suite
        .get("direct_target")
        .and_then(|v| v.as_integer())
        .unwrap_or(0x6d000020) as u32;
    let ext_after = sym("ext_after_call")?;
    let direct_after = sym("direct_after_call")?;
    let g_result = sym("g_result")?;
    let g_esp_after = sym("g_esp_after_call")?;
    let args: Vec<u32> = suite
        .get("args")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_integer().map(|n| n as u32))
                .collect()
        })
        .unwrap_or_else(|| vec![0x11223344, 0x55667788, 0x99aabbcc]);
    let internal_arg = suite
        .get("internal_arg")
        .and_then(|v| v.as_integer())
        .unwrap_or(0x12345670) as u32;
    let entry_esp = suite
        .get("entry_esp")
        .and_then(|v| v.as_integer())
        .unwrap_or(0x3e0000) as u32;
    let ret_sentinel = suite
        .get("ret_sentinel")
        .and_then(|v| v.as_integer())
        .unwrap_or(0x12345678) as u32;
    let range_args = vec![
        "--extern-base".to_string(),
        format!("{extern_base:#x}"),
        "--extern-size".to_string(),
        format!("{extern_size:#x}"),
    ];

    // 1. External target in range: host import observes ret/target/args and return propagates.
    let (ext_meta, ext_wasm) = lift_one(
        ctx,
        &so,
        "ext_call",
        &ctx.work.join("extern_ext"),
        64,
        &range_args,
    )?;
    let ext_traps_empty = ext_meta["traps"]
        .as_array()
        .map(|a| a.is_empty())
        .unwrap_or(false);
    let load_base = ext_meta["loadBase"].as_u64().unwrap_or(0) as u32;
    let range_ok = ext_meta["extern_range"]["base_u32"].as_u64() == Some(extern_base as u64)
        && ext_meta["extern_range"]["size"].as_u64() == Some(extern_size as u64)
        && ext_meta["extern_range"]["import"].as_str() == Some("__p2w_external_call")
        && ext_meta["runtime_imports"]
            .as_array()
            .map(|a| a.iter().any(|x| x == "__p2w_external_call"))
            .unwrap_or(false);
    let ext_report = run_extern_wasm(
        ctx,
        &ext_wasm,
        "ext",
        entry_esp,
        ret_sentinel,
        &args,
        &[g_result, g_esp_after],
    )?;
    let ext_calls = ext_report["importCalls"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let expected_ret = load_base.wrapping_add(ext_after);
    let expected_call_esp = entry_esp.wrapping_sub(28);
    let call_ok = ext_calls.len() == 1
        && ext_calls[0]["ret"].as_u64() == Some(expected_ret as u64)
        && ext_calls[0]["target"].as_u64() == Some(external_target as u64)
        && ext_calls[0]["arg0"].as_u64() == Some(args[0] as u64)
        && ext_calls[0]["arg1"].as_u64() == Some(args[1] as u64)
        && ext_calls[0]["arg2"].as_u64() == Some(args[2] as u64)
        && ext_calls[0]["esp"].as_u64() == Some(expected_call_esp as u64);
    let expected_ext_eax = external_target
        .wrapping_add(0x1000)
        .wrapping_add(args[0])
        .wrapping_add(args[1])
        .wrapping_add(args[2]);
    let mem = ext_report["memory"].as_array().cloned().unwrap_or_default();
    let stack_ok = ext_report["esp"].as_u64() == Some(entry_esp.wrapping_add(4) as u64)
        && ext_report["sentinel"].as_u64() == Some(ret_sentinel as u64)
        && mem.first().and_then(|v| v.as_u64()) == Some(expected_ext_eax as u64)
        && mem.get(1).and_then(|v| v.as_u64()) == Some(entry_esp.wrapping_sub(8) as u64);
    let result_ok = ext_report["eax"].as_u64() == Some(expected_ext_eax as u64);
    let imports_ok = has_extern_import(&ext_report);
    let ext_ok = ext_meta["traps"].is_array()
        && ext_traps_empty
        && range_ok
        && imports_ok
        && call_ok
        && stack_ok
        && result_ok
        && ext_report["trap"].is_null()
        && ext_report["valid"].as_bool() == Some(true);

    // 1b. Direct call rel32 target in the external range.
    let (dir_meta, dir_wasm) = lift_one(
        ctx,
        &so,
        "direct_ext_call",
        &ctx.work.join("extern_direct"),
        64,
        &range_args,
    )?;
    let dir_traps_empty = dir_meta["traps"]
        .as_array()
        .map(|a| a.is_empty())
        .unwrap_or(false);
    let dir_report = run_extern_wasm(
        ctx,
        &dir_wasm,
        "direct",
        entry_esp,
        ret_sentinel,
        &[args[0], args[1]],
        &[],
    )?;
    let dir_calls = dir_report["importCalls"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let dir_expected_ret = load_base.wrapping_add(direct_after);
    let dir_expected_call_esp = entry_esp.wrapping_sub(20);
    let dir_call_ok = dir_calls.len() == 1
        && dir_calls[0]["ret"].as_u64() == Some(dir_expected_ret as u64)
        && dir_calls[0]["target"].as_u64() == Some(external_direct_target as u64)
        && dir_calls[0]["arg0"].as_u64() == Some(args[0] as u64)
        && dir_calls[0]["arg1"].as_u64() == Some(args[1] as u64)
        && dir_calls[0]["esp"].as_u64() == Some(dir_expected_call_esp as u64);
    let dir_expected_eax = external_direct_target
        .wrapping_add(0x1000)
        .wrapping_add(args[0]);
    let dir_ok = dir_traps_empty
        && has_extern_import(&dir_report)
        && dir_call_ok
        && dir_report["eax"].as_u64() == Some(dir_expected_eax as u64)
        && dir_report["esp"].as_u64() == Some(entry_esp.wrapping_add(4) as u64)
        && dir_report["sentinel"].as_u64() == Some(ret_sentinel as u64)
        && dir_report["trap"].is_null()
        && dir_report["valid"].as_bool() == Some(true);

    // 2. Target outside the range still dispatches to lifted internal function.
    let (int_meta, int_wasm) = lift_one(
        ctx,
        &so,
        "internal_ptr_call",
        &ctx.work.join("extern_int"),
        64,
        &range_args,
    )?;
    let int_traps_empty = int_meta["traps"]
        .as_array()
        .map(|a| a.is_empty())
        .unwrap_or(false);
    let int_report = run_extern_wasm(
        ctx,
        &int_wasm,
        "int",
        entry_esp,
        ret_sentinel,
        &[internal_arg],
        &[],
    )?;
    let expected_int_eax = internal_arg.wrapping_add(0x55).wrapping_mul(2);
    let int_ok = int_traps_empty
        && has_extern_import(&int_report)
        && int_report["importCalls"]
            .as_array()
            .map(|a| a.is_empty())
            .unwrap_or(false)
        && int_report["eax"].as_u64() == Some(expected_int_eax as u64)
        && int_report["esp"].as_u64() == Some(entry_esp.wrapping_add(4) as u64)
        && int_report["trap"].is_null()
        && int_report["valid"].as_bool() == Some(true);

    // 3. No range and size=0: old behavior (no synthetic import, external target traps).
    let (off_meta, off_wasm) =
        lift_one(ctx, &so, "ext_call", &ctx.work.join("extern_off"), 64, &[])?;
    let off_report = run_extern_wasm(
        ctx,
        &off_wasm,
        "off",
        entry_esp,
        ret_sentinel,
        &args,
        &[g_result, g_esp_after],
    )?;
    let off_ok = off_meta.get("extern_range").is_none()
        && !has_extern_import(&off_report)
        && off_report["importCalls"]
            .as_array()
            .map(|a| a.is_empty())
            .unwrap_or(false)
        && off_report["trap"].is_string();
    let zero_args = vec![
        "--extern-base".to_string(),
        format!("{extern_base:#x}"),
        "--extern-size".to_string(),
        "0".to_string(),
    ];
    let (zero_meta, zero_wasm) = lift_one(
        ctx,
        &so,
        "ext_call",
        &ctx.work.join("extern_zero"),
        64,
        &zero_args,
    )?;
    let zero_report = run_extern_wasm(
        ctx,
        &zero_wasm,
        "zero",
        entry_esp,
        ret_sentinel,
        &args,
        &[g_result, g_esp_after],
    )?;
    let zero_ok = zero_meta.get("extern_range").is_none()
        && !has_extern_import(&zero_report)
        && zero_report["importCalls"]
            .as_array()
            .map(|a| a.is_empty())
            .unwrap_or(false)
        && zero_report["trap"].is_string();

    let pass = ext_ok && dir_ok && int_ok && off_ok && zero_ok;
    Ok(json!({
        "pass": pass,
        "extern_base": format!("{extern_base:#x}"),
        "extern_size": format!("{extern_size:#x}"),
        "external_target": format!("{external_target:#x}"),
        "direct_target": format!("{external_direct_target:#x}"),
        "ext": {
            "ok": ext_ok,
            "meta_range_ok": range_ok,
            "imports_ok": imports_ok,
            "call_ok": call_ok,
            "stack_ok": stack_ok,
            "result_ok": result_ok,
            "expected_ret": format!("{expected_ret:#x}"),
            "expected_call_esp": format!("{expected_call_esp:#x}"),
            "expected_eax": format!("{expected_ext_eax:#x}"),
            "import_calls": ext_calls,
            "wasm_imports": ext_report["imports"],
            "eax": ext_report["eax"],
            "esp": ext_report["esp"],
            "trap": ext_report["trap"],
        },
        "direct": {
            "ok": dir_ok,
            "call_ok": dir_call_ok,
            "expected_ret": format!("{dir_expected_ret:#x}"),
            "expected_call_esp": format!("{dir_expected_call_esp:#x}"),
            "expected_eax": format!("{dir_expected_eax:#x}"),
            "import_calls": dir_calls,
            "wasm_imports": dir_report["imports"],
            "eax": dir_report["eax"],
            "esp": dir_report["esp"],
            "trap": dir_report["trap"],
        },
        "internal": {
            "ok": int_ok,
            "expected_eax": format!("{expected_int_eax:#x}"),
            "eax": int_report["eax"],
            "esp": int_report["esp"],
            "import_calls": int_report["importCalls"],
            "wasm_imports": int_report["imports"],
            "trap": int_report["trap"],
        },
        "no_range": {
            "ok": off_ok,
            "has_extern_import": has_extern_import(&off_report),
            "meta_has_extern_range": off_meta.get("extern_range").is_some(),
            "import_calls": off_report["importCalls"],
            "trap": off_report["trap"],
        },
        "zero_size": {
            "ok": zero_ok,
            "has_extern_import": has_extern_import(&zero_report),
            "meta_has_extern_range": zero_meta.get("extern_range").is_some(),
            "import_calls": zero_report["importCalls"],
            "trap": zero_report["trap"],
        },
    }))
}

fn parse_hex_u32(v: &Value) -> Option<u32> {
    let s = v.as_str()?;
    let t = s.trim();
    let rest = t.strip_prefix("0x").unwrap_or(t);
    u32::from_str_radix(rest, 16).ok()
}

pub fn invoke_addr(ctx: &Ctx, suite: &toml::Value) -> Result<Value, String> {
    let fixture = ctx.path(
        suite
            .get("fixture")
            .and_then(|v| v.as_str())
            .unwrap_or("lifter/verify/fixtures/invoke_addr.s"),
    );
    let so = compile_asm(ctx, &fixture, "invoke_addr")?;
    let bytes = fs::read(&so).map_err(|e| format!("elf read: {e}"))?;
    let elf = Elf32::parse(&bytes).map_err(|e| format!("elf parse: {e}"))?;
    let sym = |name: &str| -> Result<u32, String> {
        elf.symbols
            .iter()
            .find(|s| s.name == name)
            .map(|s| s.value)
            .ok_or_else(|| format!("missing symbol {name}"))
    };
    let add_arg = sym("add_arg")?;
    let helper_add = sym("helper_add")?;
    let stack_calc = sym("stack_calc")?;
    let root = sym("root")?;
    let g_root_result = sym("g_root_result")?;
    let load_base = suite
        .get("load_base")
        .and_then(|v| v.as_integer())
        .unwrap_or(0x100000) as u32;
    let entry_esp = suite
        .get("entry_esp")
        .and_then(|v| v.as_integer())
        .unwrap_or(0x3e0000) as u32;
    let ret_sentinel = suite
        .get("ret_sentinel")
        .and_then(|v| v.as_integer())
        .unwrap_or(0x12345678) as u32;
    let root_arg = suite
        .get("root_arg")
        .and_then(|v| v.as_integer())
        .unwrap_or(0x100) as u32;
    let host_arg = suite
        .get("host_arg")
        .and_then(|v| v.as_integer())
        .unwrap_or(0x40) as u32;
    let reentrant_arg = suite
        .get("reentrant_arg")
        .and_then(|v| v.as_integer())
        .unwrap_or(0x55) as u32;
    let unknown_addr = suite
        .get("unknown_addr")
        .and_then(|v| v.as_integer())
        .unwrap_or(0xdeadbeef) as u32;
    let stub_arg_based = suite
        .get("stub_arg_based")
        .and_then(|v| v.as_integer())
        .unwrap_or(0x77) as u32;
    let stub_arg_unbased = suite
        .get("stub_arg_unbased")
        .and_then(|v| v.as_integer())
        .unwrap_or(0x88) as u32;
    let mut extra = Vec::new();
    if load_base != 0 {
        extra.push("--load-base".to_string());
        extra.push(format!("{load_base:#x}"));
    }
    let (meta, wasm) = lift_one(ctx, &so, "root", &ctx.work.join("invoke_addr"), 64, &extra)?;
    let traps_empty = meta["traps"]
        .as_array()
        .map(|a| a.is_empty())
        .unwrap_or(false);
    let meta_load_base = meta["loadBase"].as_u64().unwrap_or(0) as u32;
    let meta_exports_ok = meta["exports"]
        .as_array()
        .map(|a| a.iter().any(|x| x == "p2w_has_addr") && a.iter().any(|x| x == "p2w_invoke"))
        .unwrap_or(false);
    let import_stub = meta["imports"]
        .as_array()
        .and_then(|a| {
            a.iter()
                .find(|x| x["name"].as_str() == Some("call_host"))
                .and_then(|x| parse_hex_u32(&x["stub"]))
        })
        .ok_or("call_host import stub missing from meta")?;
    let import_stub_unbased = import_stub.wrapping_sub(load_base);
    let cfg = json!({
        "load_base": load_base,
        "entry_esp": entry_esp,
        "ret_sentinel": ret_sentinel,
        "root_arg": root_arg,
        "host_arg": host_arg,
        "reentrant_arg": reentrant_arg,
        "unknown_addr": unknown_addr,
        "stub_arg_based": stub_arg_based,
        "stub_arg_unbased": stub_arg_unbased,
        "add_arg": load_base.wrapping_add(add_arg),
        "add_arg_unbased": add_arg,
        "helper_add": load_base.wrapping_add(helper_add),
        "stack_calc": load_base.wrapping_add(stack_calc),
        "root": load_base.wrapping_add(root),
        "g_root_result": load_base.wrapping_add(g_root_result),
        "import_stub": import_stub,
        "import_stub_unbased": import_stub_unbased,
    });
    let cfg_path = ctx.work.join("invoke_addr_cfg.json");
    let out_path = ctx.work.join("invoke_addr_out.json");
    let _ = fs::remove_file(&out_path);
    fs::write(
        &cfg_path,
        serde_json::to_string_pretty(&cfg).map_err(|e| format!("cfg json: {e}"))?,
    )
    .map_err(|e| format!("write cfg: {e}"))?;
    ctx.run(
        "node",
        &[
            ctx.path("lifter/verify/invoke_addr.mjs")
                .display()
                .to_string(),
            wasm.display().to_string(),
            cfg_path.display().to_string(),
            out_path.display().to_string(),
        ],
        None,
    )?;
    let text = fs::read_to_string(&out_path).map_err(|e| format!("read invoke out: {e}"))?;
    let report: Value = serde_json::from_str(&text).map_err(|e| format!("invoke out json: {e}"))?;
    let node_pass = report
        .get("pass")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let pass = node_pass && traps_empty && meta_exports_ok && meta_load_base == load_base;
    Ok(json!({
        "pass": pass,
        "load_base": format!("{load_base:#x}"),
        "meta_traps_empty": traps_empty,
        "meta_exports_ok": meta_exports_ok,
        "meta_load_base_ok": meta_load_base == load_base,
        "meta_exports": meta["exports"],
        "import_stub": format!("{import_stub:#x}"),
        "import_stub_unbased": format!("{import_stub_unbased:#x}"),
        "report": report,
    }))
}
