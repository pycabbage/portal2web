use crate::util::{
    Ctx, Tv, av, compile_asm, em, gcc, hv, ki, le32, lift_one, link_so,
    node_out, ps, rd, rj, sha256_bytes, traps_ok, wj,
};
use lifter_core::elf::Elf32;
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

fn parse_last_json(s: &str) -> Result<Value, String> {
    em(serde_json::from_str(
        s.lines()
            .rev()
            .find(|l| !l.trim().is_empty())
            .ok_or("empty")?,
    ))
}
fn mod_entry(m: &Value, w: &Path) -> Value {
    json!({"wasm": ps(w), "meta": ps(&w.with_extension("json")),
        "runtime_imports": m["runtime_imports"], "used_imports":
            m["used_imports"]})
}
fn lift_ok(
    ctx: &Ctx,
    elf: &Path,
    sym: &str,
    base: &Path,
    max: usize,
    extra: &[String],
) -> Result<(Value, PathBuf), String> {
    let (m, w) = lift_one(ctx, elf, sym, base, max, extra)?;
    if !traps_ok(&m) {
        return Err(format!("traps in {sym}"));
    }
    Ok((m, w))
}
pub fn shared_memory_smoke(
    ctx: &Ctx,
    suite: &toml::Value,
) -> Result<Value, String> {
    let fixture = ctx.path(
        suite.s("fixture", "lifter/verify/fixtures/shared_memory_smoke.s"),
    );
    let so = compile_asm(ctx, &fixture, "shared_smoke")?;
    let runner = ctx.path("lifter/verify/shared_memory_smoke.mjs");
    let max_pages = suite.i("max_pages", 256);
    let img_path = ctx.work.join("shared_image.bin");
    let mut results = serde_json::Map::new();
    let mut both_ok = true;
    for mode in ["passive", "host"] {
        let host = mode == "host";
        let mut extra = av!["--shared-memory", "--max-memory-pages", max_pages];
        if host {
            extra.extend(av![
                "--data-init",
                "host",
                "--memory-image-out",
                img_path.display()
            ]);
        }
        let base = ctx.work.join(format!("shared_{mode}"));
        let (meta, wasm) = lift_one(ctx, &so, "smoke_inc", &base, 64, &extra)?;
        let workers = if host { 1 } else { 2 };
        let img_arg = if host { ps(&img_path) } else { String::new() };
        let args = av![
            ps(&runner),
            wasm.display(),
            mode,
            img_arg,
            64,
            max_pages,
            workers
        ];
        let smoke = parse_last_json(&ctx.rs("node", &args, None)?)?;
        let workers_ok = smoke["workers"]
            .as_array()
            .map(|arr| {
                arr.iter().all(|r| {
                    let (eax, target) = (
                        r["eax"].as_u64().unwrap_or(0),
                        r["target"].as_u64().unwrap_or(0),
                    );
                    eax >= 42 && eax <= 41 + workers as u64 && target >= eax
                })
            })
            .unwrap_or(false);
        let imports_ok = smoke["imports"]
            .as_array()
            .and_then(|a| a.first())
            .map(|x| {
                x["module"] == "env"
                    && x["name"] == "memory"
                    && x["kind"] == "memory"
            })
            .unwrap_or(false);
        let mut ok = workers_ok
            && smoke["finalTarget"].as_u64() == Some(41 + workers as u64)
            && imports_ok;
        if host {
            ok = ok && le32(&rd(&img_path)?, 0x3000) == Some(41);
        } else {
            let ex = meta["exports"]
                .as_array()
                .map(|a| a.iter().any(|x| x == "__init_memory_once"))
                .unwrap_or(false);
            ok = ok && smoke["finalInitFlag"].as_u64() == Some(2) && ex;
        }
        both_ok &= ok;
        results.insert(mode.to_string(), json!({
            "meta_shared_memory": meta["shared_memory"], "meta_data_init":
                meta["data_init"],
            "meta_memory_max_pages": meta["memory_max_pages"], "meta_exports":
                meta["exports"],
            "imports": smoke["imports"], "memoryShared": smoke["memoryShared"],
            "workers": smoke["workers"], "finalTarget": smoke["finalTarget"],
            "finalInitFlag": smoke["finalInitFlag"], "ok": ok,
        }));
    }
    Ok(
        json!({"shared_memory_import": true, "both_ok": both_ok, "results":
            results, "pass": both_ok}),
    )
}
pub fn cp0_cp1_smoke(ctx: &Ctx, suite: &toml::Value) -> Result<Value, String> {
    let fx_c = ctx.path(suite.s("fx_c", "lifter/verify/fixtures/cp0_fx.c"));
    let ua_s = ctx.path(suite.s("ua_s", "lifter/verify/fixtures/cp0_ua8.s"));
    let fx_o = ctx.work.join("cp0_fx.o");
    let ua_o = ctx.work.join("cp0_ua8.o");
    let fx_so = ctx.work.join("cp0_fx.so");
    let cflags = [
        "-m32",
        "-fPIC",
        "-O2",
        "-ffreestanding",
        "-nostdlib",
        "-fno-stack-protector",
        "-ftls-model=global-dynamic",
        "-c",
    ];
    gcc(ctx, &cflags, &fx_c, &fx_o)?;
    ctx.run(
        "as",
        &av!["--32", ua_s.display(), "-o", ua_o.display()],
        None,
    )?;
    link_so(ctx, &[&fx_o, &ua_o], &fx_so)?;
    let common = av![
        "--shared-memory",
        "--max-memory-pages",
        32768,
        "--data-init",
        "passive-once"
    ];
    let mut fx_lift = common.clone();
    fx_lift.extend(av![
        "--init-flag-addr",
        "0x3d0000",
        "--tls-layout",
        "--tls-module-id",
        "0",
        "--tls-tp-offset",
        "-16"
    ]);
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
        let (m, w) = lift_ok(ctx, &fx_so, name, &base, 16, &fx_lift)?;
        if name == "gd_get" {
            gd_meta = m.clone();
        }
        fx_modules.insert(name.to_string(), mod_entry(&m, &w));
    }
    let tdata_hex = gd_meta["tls"]["tdata_hex"].as_str().unwrap_or("");
    let mut tdata = Vec::new();
    for i in (0..tdata_hex.len()).step_by(2) {
        tdata.push(u8::from_str_radix(&tdata_hex[i..i + 2], 16).unwrap_or(0));
    }
    let tls_spec = json!({"tdata": tdata, "tdataSize": tdata.len(),
        "tbssSize": gd_meta["tls"]["tbss_size"], "align": 16});
    let tier = ctx.path("vendor/depots/661/27196539/bin/linux32/libtier0.so");
    let mut tier_lift = common.clone();
    tier_lift.extend(av![
        "--init-flag-addr",
        "0x3e0000",
        "--tls-module-id",
        "0",
        "--tls-tp-offset",
        "-16"
    ]);
    let mut tier_modules = serde_json::Map::new();
    for (name, sym) in [
        ("thread_get_id", "0x16e10"),
        ("thread_in_main", "0x16e70"),
        ("declare_main", "0x16e90"),
    ] {
        let base = ctx.work.join(format!("cp0tier_{name}"));
        let (m, w) = lift_ok(ctx, &tier, sym, &base, 16, &tier_lift)?;
        tier_modules.insert(name.to_string(), mod_entry(&m, &w));
    }
    let mi = ctx.path("vendor/depots/661/27196539/bin/linux32/libmimalloc.so");
    let mut mi_lift = common.clone();
    mi_lift.extend(av![
        "--init-flag-addr",
        "0x3e0000",
        "--tls-layout",
        "--tls-module-id",
        "0",
        "--tls-tp-offset",
        "-16"
    ]);
    let (mi_m, mi_w) = lift_ok(
        ctx,
        &mi,
        "0x90c0",
        &ctx.work.join("cp0mi_gs_self"),
        16,
        &mi_lift,
    )?;
    let runtime_wasm = ctx.path(
        suite.s("runtime_wasm", "runtime/threads/build/runtime-threads.wasm"),
    );
    if !runtime_wasm.exists() {
        return Err(format!("missing {}", runtime_wasm.display()));
    }
    let cfg = json!({
        "runtime_wasm": ps(&runtime_wasm),
        "fx": {"modules": fx_modules, "init_flag": "0x3d0000", "magic":
            "0x51a7c0de",
            "tls": tls_spec, "tdata_hex": tdata_hex, "tbss_size":
                gd_meta["tls"]["tbss_size"]},
        "tier": {"modules": tier_modules, "init_flag": "0x3e0000",
            "global_main_id": "0x5db00"},
        "mimalloc": {"modules": {"gs_self": mod_entry(&mi_m, &mi_w)},
            "init_flag": "0x3e0000", "global_self": "0x31630"},
    });
    let cfg_path = ctx.work.join("cp0_cp1_config.json");
    wj(&cfg_path, &cfg)?;
    let out_path = ctx.out.join("cp0_cp1_node.json");
    let _ = fs::remove_file(&out_path);
    let report = node_out(
        ctx,
        "lifter/verify/cp0_cp1_smoke.mjs",
        av![cfg_path.display(), out_path.display()],
        &out_path,
        None,
    )?;
    let pass = report["pass"].as_bool().unwrap_or(false);
    let phases = report.get("phases").cloned().unwrap_or(Value::Null);
    Ok(json!({"pass": pass, "phases": phases, "node_report": report}))
}
pub fn cp2_large_image(
    ctx: &Ctx,
    suite: &toml::Value,
) -> Result<Value, String> {
    let fixture =
        ctx.path(suite.s("fixture", "lifter/verify/fixtures/cp2_big.s"));
    let so = compile_asm(ctx, &fixture, "cp2_big")?;
    let (load_base, pages, max_pages) = (
        suite.u("load_base", 0x01000000),
        suite.i("pages", 1024),
        suite.i("max_pages", 2048),
    );
    let image = ctx.work.join("cp2_big.mem");
    let extra = av![
        "--shared-memory",
        "--memory-pages",
        pages,
        "--max-memory-pages",
        max_pages,
        "--load-base",
        format!("{load_base:#x}"),
        "--data-init",
        "host",
        "--memory-image-out",
        image.display()
    ];
    let (meta, wasm) =
        lift_one(ctx, &so, "big_read", &ctx.work.join("cp2_big"), 4, &extra)?;
    if !traps_ok(&meta) {
        return Err(format!("traps: {}", meta["traps"]));
    }
    let elf = em(Elf32::parse(&rd(&so)?))?;
    let magic_addr = elf
        .symbols
        .iter()
        .find(|s| s.name == "big_magic")
        .map(|s| s.value)
        .ok_or("big_magic missing")?;
    let rt = ctx.path(
        suite.s("runtime_wasm", "runtime/threads/build/runtime-threads.wasm"),
    );
    if !rt.exists() {
        return Err(format!("missing {}", rt.display()));
    }
    let (rt_b, tgt_b, img_b) = (rd(&rt)?, rd(&wasm)?, rd(&image)?);
    let manifest = json!({
        "schemaVersion": 1, "release": "cp2-large-image",
        "wasm": [
            {"id": "runtime-threads", "role": "runtime", "key":
                "wasm/runtime-threads.wasm",
             "size": rt_b.len(), "sha256": sha256_bytes(&rt_b), "priority":
                 "critical", "abi": "wasm32"},
            {"id": "big", "role": "lifted", "key": "wasm/big.wasm", "size":
                tgt_b.len(),
             "sha256": sha256_bytes(&tgt_b), "priority": "critical", "abi":
                 "wasm32",
             "initialPages": pages, "maxPages": max_pages, "dataInit":
                 "host-image-once",
             "memoryImage": {"key": "wasm/big.mem", "size": img_b.len(),
                 "sha256": sha256_bytes(&img_b), "priority": "critical",
                     "offset": load_base}},
        ],
        "assets": [],
    });
    let out_path = ctx.out.join("cp2_large_image_node.json");
    let _ = fs::remove_file(&out_path);
    let cfg = json!({
        "work": ps(&ctx.work), "manifest": manifest, "runtimeWasm": ps(&rt),
        "targetWasm": ps(&wasm), "image": ps(&image),
        "workerScript": ps(&ctx.path("runtime/threads/test/worker.mts")),
        "out": ps(&out_path), "magicAddr": load_base + magic_addr, "loadBase":
            load_base,
        "meta": {"loadBase": meta["loadBase"], "imageBytes":
            meta["image_bytes"],
            "memoryImageSize": meta["memory_image_size"], "funcAddr":
                meta["func_addr"],
            "imageBytesMeta": meta["memory_image_offset"], "imageSlice":
                img_b.len()},
    });
    let cfg_path = ctx.work.join("cp2_boot_config.json");
    wj(&cfg_path, &cfg)?;
    let rep = node_out(
        ctx,
        "lifter/verify/cp2_large_image_boot.mts",
        av![cfg_path.display()],
        &out_path,
        Some(&ctx.repo),
    )?;
    Ok(json!({"pass": rep["pass"].as_bool().unwrap_or(false), "report": rep}))
}
fn run_extern_wasm(
    ctx: &Ctx,
    wasm: &Path,
    tag: &str,
    esp: u32,
    ret: u32,
    args: &[u32],
    watch: &[u32],
) -> Result<Value, String> {
    let cp = ctx.work.join(format!("extern_{tag}_cfg.json"));
    let op = ctx.work.join(format!("extern_{tag}_out.json"));
    wj(
        &cp,
        &json!({"esp": esp, "ret_sentinel": ret, "args": args, "watch": watch}),
    )?;
    let runner = ctx.path("lifter/verify/extern_trampoline.mjs");
    ctx.run(
        "node",
        &av![ps(&runner), wasm.display(), cp.display(), op.display()],
        None,
    )?;
    rj(&op)
}
fn has_ext(r: &Value) -> bool {
    r["imports"]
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
fn call_ok(r: &Value, ret: u32, target: u32, args: &[u32], esp: u32) -> bool {
    let Some(c) = r["importCalls"]
        .as_array()
        .filter(|a| a.len() == 1)
        .map(|a| &a[0])
    else {
        return false;
    };
    if c["ret"].as_u64() != Some(ret as u64)
        || c["target"].as_u64() != Some(target as u64)
        || c["esp"].as_u64() != Some(esp as u64)
    {
        return false;
    }
    let keys = ["arg0", "arg1", "arg2"];
    keys.iter()
        .zip(args)
        .all(|(k, a)| c[*k].as_u64() == Some(*a as u64))
}
fn no_calls(r: &Value) -> bool {
    r["importCalls"]
        .as_array()
        .map(|a| a.is_empty())
        .unwrap_or(false)
}
pub fn extern_trampoline(
    ctx: &Ctx,
    suite: &toml::Value,
) -> Result<Value, String> {
    let fixture = ctx
        .path(suite.s("fixture", "lifter/verify/fixtures/extern_trampoline.s"));
    let so = compile_asm(ctx, &fixture, "extern_trampoline")?;
    let elf = em(Elf32::parse(&rd(&so)?))?;
    let sym = |n: &str| {
        elf.symbols
            .iter()
            .find(|s| s.name == n)
            .map(|s| s.value)
            .ok_or_else(|| format!("missing {n}"))
    };
    let (eb, es, et, dtgt) = (
        suite.u("extern_base", 0x6d000000),
        suite.u("extern_size", 0x10000),
        suite.u("external_target", 0x6d000010),
        suite.u("direct_target", 0x6d000020),
    );
    let (ext_after, direct_after) =
        (sym("ext_after_call")?, sym("direct_after_call")?);
    let (g_result, g_esp) = (sym("g_result")?, sym("g_esp_after_call")?);
    let args: Vec<u32> = suite
        .get("args")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_integer().map(|n| n as u32))
                .collect()
        })
        .unwrap_or_else(|| vec![0x11223344, 0x55667788, 0x99aabbcc]);
    let (iarg, esp, ret) = (
        suite.u("internal_arg", 0x12345670),
        suite.u("entry_esp", 0x3e0000),
        suite.u("ret_sentinel", 0x12345678),
    );
    let range = av![
        "--extern-base",
        format!("{eb:#x}"),
        "--extern-size",
        format!("{es:#x}")
    ];
    let (em0, ew) = lift_one(
        ctx,
        &so,
        "ext_call",
        &ctx.work.join("extern_ext"),
        64,
        &range,
    )?;
    let lb = em0["loadBase"].as_u64().unwrap_or(0) as u32;
    let range_ok = em0["extern_range"]["base_u32"].as_u64() == Some(eb as u64)
        && em0["extern_range"]["size"].as_u64() == Some(es as u64)
        && em0["extern_range"]["import"].as_str()
            == Some("__p2w_external_call")
        && em0["runtime_imports"]
            .as_array()
            .map(|a| a.iter().any(|x| x == "__p2w_external_call"))
            .unwrap_or(false);
    let er =
        run_extern_wasm(ctx, &ew, "ext", esp, ret, &args, &[g_result, g_esp])?;
    let (expected_ret, c_esp) =
        (lb.wrapping_add(ext_after), esp.wrapping_sub(28));
    let ext_eax = et
        .wrapping_add(0x1000)
        .wrapping_add(args[0])
        .wrapping_add(args[1])
        .wrapping_add(args[2]);
    let mem = ka_arr(&er, "memory");
    let stack_ok = ki(&er, "esp") == esp.wrapping_add(4) as u64
        && ki(&er, "sentinel") == ret as u64
        && mem.first().and_then(|v| v.as_u64()) == Some(ext_eax as u64)
        && mem.get(1).and_then(|v| v.as_u64())
            == Some(esp.wrapping_sub(8) as u64);
    let (cok, iok) =
        (call_ok(&er, expected_ret, et, &args, c_esp), has_ext(&er));
    let ext_ok = traps_ok(&em0)
        && range_ok
        && iok
        && cok
        && stack_ok
        && ki(&er, "eax") == ext_eax as u64
        && er["trap"].is_null()
        && er["valid"].as_bool() == Some(true);
    let (dm0, dw) = lift_one(
        ctx,
        &so,
        "direct_ext_call",
        &ctx.work.join("extern_direct"),
        64,
        &range,
    )?;
    let dr = run_extern_wasm(
        ctx,
        &dw,
        "direct",
        esp,
        ret,
        &[args[0], args[1]],
        &[],
    )?;
    let (dret, desp) = (lb.wrapping_add(direct_after), esp.wrapping_sub(20));
    let deax = dtgt.wrapping_add(0x1000).wrapping_add(args[0]);
    let dir_ok = traps_ok(&dm0)
        && has_ext(&dr)
        && call_ok(&dr, dret, dtgt, &args[..2], desp)
        && ki(&dr, "eax") == deax as u64
        && ki(&dr, "esp") == esp.wrapping_add(4) as u64
        && ki(&dr, "sentinel") == ret as u64
        && dr["trap"].is_null()
        && dr["valid"].as_bool() == Some(true);
    let (im0, iw) = lift_one(
        ctx,
        &so,
        "internal_ptr_call",
        &ctx.work.join("extern_int"),
        64,
        &range,
    )?;
    let ir = run_extern_wasm(ctx, &iw, "int", esp, ret, &[iarg], &[])?;
    let ieax = iarg.wrapping_add(0x55).wrapping_mul(2);
    let int_ok = traps_ok(&im0)
        && has_ext(&ir)
        && no_calls(&ir)
        && ki(&ir, "eax") == ieax as u64
        && ki(&ir, "esp") == esp.wrapping_add(4) as u64
        && ir["trap"].is_null()
        && ir["valid"].as_bool() == Some(true);
    let (om0, ow) =
        lift_one(ctx, &so, "ext_call", &ctx.work.join("extern_off"), 64, &[])?;
    let orr =
        run_extern_wasm(ctx, &ow, "off", esp, ret, &args, &[g_result, g_esp])?;
    let off_ok = om0.get("extern_range").is_none()
        && !has_ext(&orr)
        && no_calls(&orr)
        && orr["trap"].is_string();
    let zargs = av!["--extern-base", format!("{eb:#x}"), "--extern-size", "0"];
    let (zm0, zw) = lift_one(
        ctx,
        &so,
        "ext_call",
        &ctx.work.join("extern_zero"),
        64,
        &zargs,
    )?;
    let zr =
        run_extern_wasm(ctx, &zw, "zero", esp, ret, &args, &[g_result, g_esp])?;
    let zero_ok = zm0.get("extern_range").is_none()
        && !has_ext(&zr)
        && no_calls(&zr)
        && zr["trap"].is_string();
    let pass = ext_ok && dir_ok && int_ok && off_ok && zero_ok;
    Ok(
        json!({"pass": pass, "extern_base": format!("{eb:#x}"), "extern_size":
            format!("{es:#x}"),
        "external_target": format!("{et:#x}"), "direct_target":
            format!("{dtgt:#x}"),
        "checks": {"ext_ok": ext_ok, "dir_ok": dir_ok, "int_ok": int_ok,
            "no_range_ok": off_ok, "zero_size_ok": zero_ok}}),
    )
}
fn ka_arr(v: &Value, k: &str) -> Vec<Value> {
    v[k].as_array().cloned().unwrap_or_default()
}
pub fn invoke_addr(ctx: &Ctx, suite: &toml::Value) -> Result<Value, String> {
    let fixture =
        ctx.path(suite.s("fixture", "lifter/verify/fixtures/invoke_addr.s"));
    let so = compile_asm(ctx, &fixture, "invoke_addr")?;
    let elf = em(Elf32::parse(&rd(&so)?))?;
    let sym = |n: &str| {
        elf.symbols
            .iter()
            .find(|s| s.name == n)
            .map(|s| s.value)
            .ok_or_else(|| format!("missing {n}"))
    };
    let (add, helper, stack, root, g_root) = (
        sym("add_arg")?,
        sym("helper_add")?,
        sym("stack_calc")?,
        sym("root")?,
        sym("g_root_result")?,
    );
    let (lb, esp, ret) = (
        suite.u("load_base", 0x100000),
        suite.u("entry_esp", 0x3e0000),
        suite.u("ret_sentinel", 0x12345678),
    );
    let mut extra = Vec::new();
    if lb != 0 {
        extra.extend(av!["--load-base", format!("{lb:#x}")]);
    }
    let (meta, wasm) =
        lift_one(ctx, &so, "root", &ctx.work.join("invoke_addr"), 64, &extra)?;
    let traps = traps_ok(&meta);
    let mlb = meta["loadBase"].as_u64().unwrap_or(0) as u32;
    let exok = meta["exports"]
        .as_array()
        .map(|a| {
            a.iter().any(|x| x == "p2w_has_addr")
                && a.iter().any(|x| x == "p2w_invoke")
        })
        .unwrap_or(false);
    let stub = meta["imports"]
        .as_array()
        .and_then(|a| {
            a.iter().find(|x| x["name"].as_str() == Some("call_host"))
        })
        .and_then(|x| hv(&x["stub"]))
        .ok_or("call_host stub missing")?;
    let stub_un = stub.wrapping_sub(lb);
    let cfg = json!({
        "load_base": lb, "entry_esp": esp, "ret_sentinel": ret,
        "root_arg": suite.u("root_arg", 0x100), "host_arg": suite.u("host_arg",
            0x40),
        "reentrant_arg": suite.u("reentrant_arg", 0x55), "unknown_addr":
            suite.u("unknown_addr", 0xdeadbeef),
        "stub_arg_based": suite.u("stub_arg_based", 0x77), "stub_arg_unbased":
            suite.u("stub_arg_unbased", 0x88),
        "add_arg": lb.wrapping_add(add), "add_arg_unbased": add, "helper_add":
            lb.wrapping_add(helper),
        "stack_calc": lb.wrapping_add(stack), "root": lb.wrapping_add(root),
            "g_root_result": lb.wrapping_add(g_root),
        "import_stub": stub, "import_stub_unbased": stub_un,
    });
    let cp = ctx.work.join("invoke_addr_cfg.json");
    let op = ctx.work.join("invoke_addr_out.json");
    let _ = fs::remove_file(&op);
    wj(&cp, &cfg)?;
    let report = node_out(
        ctx,
        "lifter/verify/invoke_addr.mjs",
        av![wasm.display(), cp.display(), op.display()],
        &op,
        None,
    )?;
    let pass =
        report["pass"].as_bool().unwrap_or(false) && traps && exok && mlb == lb;
    Ok(json!({"pass": pass, "load_base": format!("{lb:#x}"),
            "meta_traps_empty": traps,
        "meta_exports_ok": exok, "meta_load_base_ok": mlb == lb,
            "meta_exports": meta["exports"],
        "import_stub": format!("{stub:#x}"), "import_stub_unbased":
            format!("{stub_un:#x}"), "report": report}))
}
