use crate::util::{
    Ctx, Tv, align_up, av, em, gcc, hv, ka, le32, lift_one, ps, rd, rj,
    traps_ok, wj,
};
use lifter_core::elf::Elf32;
use serde_json::{Value, json};
use std::fs;

fn compile_mod(
    ctx: &Ctx,
    dir: &std::path::Path,
    name: &str,
) -> Result<std::path::PathBuf, String> {
    let so = ctx
        .work
        .join(format!("multi_{}.so", name.trim_end_matches(".c")));
    let flags = [
        "-m32",
        "-shared",
        "-fPIC",
        "-O1",
        "-nostdlib",
        "-fno-stack-protector",
        "-ftls-model=global-dynamic",
    ];
    gcc(ctx, &flags, &dir.join(name), &so)?;
    Ok(so)
}
fn symval(elf: &Elf32, name: &str) -> Result<u32, String> {
    elf.symbols
        .iter()
        .find(|s| s.name == name && s.shndx != 0)
        .map(|s| s.value)
        .ok_or_else(|| format!("symbol {name} missing"))
}
fn img_u32(img: &[u8], io: u32, addr: u32) -> Option<u32> {
    if addr < io {
        return None;
    }
    le32(img, (addr - io) as usize)
}
pub fn multi_elf_link(ctx: &Ctx, suite: &toml::Value) -> Result<Value, String> {
    let dir = ctx.path(suite.s("fixture_dir", "lifter/verify/fixtures/multi"));
    let (a_so, b_so, c_so) = (
        compile_mod(ctx, &dir, "mod_a.c")?,
        compile_mod(ctx, &dir, "mod_b.c")?,
        compile_mod(ctx, &dir, "mod_c.c")?,
    );
    let a_elf = em(Elf32::parse(&rd(&a_so)?))?;
    let b_elf = em(Elf32::parse(&rd(&b_so)?))?;
    let c_elf = em(Elf32::parse(&rd(&c_so)?))?;
    let bn = [
        "b_add",
        "b_mul",
        "b_pure",
        "b_global",
        "b_counter",
        "b_ctor_ran",
        "b_tls",
        "b_vtable",
        "b_ctor",
    ];
    let bv: Vec<u32> = bn
        .iter()
        .map(|n| symval(&b_elf, n))
        .collect::<Result<_, _>>()?;
    let c_bonus = symval(&c_elf, "c_bonus")?;
    let an = ["run", "run_ext", "tls_probe", "a_ext_fn"];
    let avs: Vec<u32> = an
        .iter()
        .map(|n| symval(&a_elf, n))
        .collect::<Result<_, _>>()?;
    let (b_add, b_mul, b_pure) = (bv[0], bv[1], bv[2]);
    let (b_global, b_counter, b_ctor_ran) = (bv[3], bv[4], bv[5]);
    let (b_tls, b_vtable, b_ctor) = (bv[6], bv[7], bv[8]);
    let (a_run, a_run_ext, a_tls_probe, a_ext_fn) =
        (avs[0], avs[1], avs[2], avs[3]);
    let dtpmod = a_elf
        .relocs
        .iter()
        .find(|r| r.r_type == 35 && r.sym_name == "b_tls")
        .ok_or("no DTPMOD")?;
    let dtpoff = a_elf
        .relocs
        .iter()
        .find(|r| r.r_type == 36 && r.sym_name == "b_tls")
        .ok_or("no DTPOFF")?;
    if dtpmod.offset.wrapping_add(4) != dtpoff.offset {
        return Err("TLS not adjacent".into());
    }
    let (la, lb, lc) = (
        suite.u("load_base_a", 0x01000000),
        suite.u("load_base_b", 0x01100000),
        suite.u("load_base_c", 0x01200000),
    );
    let (eb, es, entry_esp) = (
        suite.u("extern_base", 0x6d000000),
        suite.u("extern_size", 0x10000),
        suite.u("entry_esp", 0x02000000),
    );
    let mut results = serde_json::Map::new();
    let mut all_ok = true;
    for (mode, explicit) in [("explicit", true), ("auto", false)] {
        let bd = ctx.work.join(format!("multi_link_{mode}"));
        let image = bd.with_extension("mem");
        let mut extra = av![
            "--link-elf",
            b_so.display(),
            "--link-elf",
            c_so.display(),
            "--root",
            "0:run_ext",
            "--root",
            "0:tls_probe",
            "--data-init",
            "host",
            "--memory-image-out",
            image.display(),
            "--memory-pages",
            1024,
            "--extern-base",
            format!("{eb:#x}"),
            "--extern-size",
            format!("{es:#x}")
        ];
        if explicit {
            extra.extend(av![
                "--link-base",
                format!("{}={la:#x}", a_so.display()),
                "--link-base",
                format!("{}={lb:#x}", b_so.display()),
                "--link-base",
                format!("{}={lc:#x}", c_so.display())
            ]);
        }
        let (meta, wasm) = lift_one(ctx, &a_so, "run", &bd, 64, &extra)
            .map_err(|e| format!("{mode}: {e}"))?;
        let traps_empty = traps_ok(&meta);
        let mods = ka(&meta, "modules");
        let bases: Vec<u32> = mods
            .iter()
            .map(|m| m["loadBase"].as_u64().unwrap_or(0) as u32)
            .collect();
        let bases_ok = if explicit {
            bases.as_slice() == [la, lb, lc]
        } else {
            let sizes: Vec<u32> = mods
                .iter()
                .map(|m| m["imageSize"].as_u64().unwrap_or(0) as u32)
                .collect();
            bases.len() == 3
                && sizes.len() == 3
                && bases[0] == 0x01000000
                && bases.iter().all(|b| *b >= 0x01000000 && b % 0x10000 == 0)
                && bases
                    .iter()
                    .zip(sizes.iter())
                    .all(|(b, s)| *b < b.wrapping_add(*s))
                && bases[0].wrapping_add(sizes[0]) <= bases[1]
                && bases[1].wrapping_add(sizes[1]) <= bases[2]
                && bases[1]
                    == align_up(bases[0].wrapping_add(sizes[0]), 0x10000)
        };
        if bases.len() != 3 {
            return Err(format!("{mode}: {} modules", bases.len()));
        }
        let (xa, xb, xc) = (bases[0], bases[1], bases[2]);
        let mod_meta_ok = mods[0]["imageOffset"].as_u64() == Some(0)
            && mods[1]["imageOffset"].as_u64() == Some((xb - xa) as u64)
            && mods[2]["imageOffset"].as_u64() == Some((xc - xa) as u64)
            && mods[0]["imageSize"].as_u64() == Some(a_elf.image_end as u64)
            && mods[1]["imageSize"].as_u64() == Some(b_elf.image_end as u64)
            && mods[2]["imageSize"].as_u64() == Some(c_elf.image_end as u64)
            && mods[1]["tlsModuleId"].as_u64() == Some(2)
            && mods[0]["tlsModuleId"].is_null()
            && mods[2]["tlsModuleId"].is_null();
        let ba = b_elf.tls.as_ref().map(|t| t.align.max(4)).unwrap_or(4);
        let bm = b_elf.tls.as_ref().map(|t| t.memsz).unwrap_or(0);
        let btp = -(((bm + ba - 1) & !(ba - 1)) as i32);
        let tls_meta_ok = mods[1]["tls"]["module_id"].as_u64() == Some(2)
            && mods[1]["tls"]["tp_offset"].as_i64() == Some(btp as i64)
            && mods[1]["tls"]["tdata_size"].as_u64()
                == Some(
                    b_elf.tls.as_ref().map(|t| t.filesz as u64).unwrap_or(0),
                )
            && meta["tls_modules"]
                .as_array()
                .map(|a| a.len() == 1)
                .unwrap_or(false);
        let specs = [
            ("b_add", xb + b_add),
            ("b_mul", xb + b_mul),
            ("b_pure", xb + b_pure),
            ("b_global", xb + b_global),
            ("b_counter", xb + b_counter),
            ("b_ctor_ran", xb + b_ctor_ran),
            ("b_tls", xb + b_tls),
            ("b_vtable", xb + b_vtable),
            ("c_bonus", xc + c_bonus),
            ("run", xa + a_run),
            ("run_ext", xa + a_run_ext),
            ("tls_probe", xa + a_tls_probe),
            ("a_ext_fn", xa + a_ext_fn),
        ];
        let symbols_ok = specs
            .iter()
            .all(|(n, v)| hv(&meta["symbols"][*n]) == Some(*v));
        let ctor_addr = xb + b_ctor;
        let ctors = ka(&meta, "ctors");
        let ctors_ok = ctors.len() == 1
            && ctors[0]["module"].as_u64() == Some(1)
            && hv(&ctors[0]["addr"]) == Some(ctor_addr)
            && mods[1]["ctors"]
                .as_array()
                .map(|a| a.len() == 1 && hv(&a[0]) == Some(ctor_addr))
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
            .filter_map(|i| i["name"].as_str().map(String::from))
            .collect();
        let cnt = |n: &str| imp_names.iter().filter(|x| *x == n).count();
        let imports_ok = cnt("host_add") == 1
            && cnt("___tls_get_addr") == 1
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
        let used_ok = meta["used_imports"]
            .as_array()
            .map(|a| {
                a.iter().any(|x| x == "host_add")
                    && a.iter().any(|x| x == "___tls_get_addr")
            })
            .unwrap_or(false);
        let unres_ok = meta["unresolved"]
            .as_array()
            .map(|a| a.is_empty())
            .unwrap_or(false);
        let roots_ok = meta["roots"]
            .as_array()
            .map(|a| {
                a.len() == 3
                    && hv(&a[0]["addr"]) == Some(xa + a_run)
                    && hv(&a[1]["addr"]) == Some(xa + a_run_ext)
                    && hv(&a[2]["addr"]) == Some(xa + a_tls_probe)
            })
            .unwrap_or(false);
        let ext_ok = meta["extern_range"]["base_u32"].as_u64()
            == Some(eb as u64)
            && meta["extern_range"]["size"].as_u64() == Some(es as u64);
        let io = meta["memory_image_offset"].as_u64().unwrap_or(0) as u32;
        let ib = rd(&image)?;
        let isz_ok = ib.len() as u64
            == meta["memory_image_size"].as_u64().unwrap_or(u64::MAX);
        let bg = xb + b_global;
        let bvaddr = xb + b_vtable;
        let bptr = hv(&meta["modules"][1]["tls"]["tdata_ptr"]).unwrap_or(0);
        let toff = (bptr - io) as usize;
        let tw = [le32(&ib, toff), le32(&ib, toff + 4)];
        let tdata_ok =
            tw.contains(&Some(0x12345678)) && tw.contains(&Some(0x11111111));
        let img_ok = isz_ok
            && img_u32(&ib, io, bg) == Some(0x100)
            && img_u32(&ib, io, bvaddr) == Some(xb + b_mul)
            && img_u32(&ib, io, bvaddr + 4) == Some(xb + b_pure)
            && tdata_ok
            && img_u32(&ib, io, xa + dtpmod.offset) == Some(2)
            && img_u32(&ib, io, xa + dtpoff.offset) == Some(b_tls);
        let cfg = json!({"entry_esp": entry_esp, "ret_sentinel": 0x12345678u32,
            "root_arg": 10,
            "host_add_bias": 0x500, "tls_ptr": 0x03000000u32, "b_tls_value":
                0x12345678u32,
            "tls_index_addr": xa + dtpmod.offset, "expected_tls_mod": 2,
                "expected_tls_off": b_tls,
            "extern_target": eb.wrapping_add(0x10), "extern_arg": 0x40,
                "extern_bias": 0x55, "memoryPages": 1024});
        let cp = bd.with_extension("cfg.json");
        let op = bd.with_extension("node.json");
        let _ = fs::remove_file(&op);
        wj(&cp, &cfg)?;
        ctx.run(
            "node",
            &av![
                ps(&ctx.path("lifter/verify/multi_elf_link.mjs")),
                wasm.display(),
                bd.with_extension("json").display(),
                image.display(),
                cp.display(),
                op.display()
            ],
            None,
        )?;
        let nr = rj(&op)?;
        let node_pass = nr["pass"].as_bool().unwrap_or(false);
        let mode_pass = traps_empty
            && bases_ok
            && mod_meta_ok
            && tls_meta_ok
            && symbols_ok
            && ctors_ok
            && exports_ok
            && imports_ok
            && used_ok
            && unres_ok
            && roots_ok
            && ext_ok
            && img_ok
            && node_pass;
        all_ok &= mode_pass;
        results.insert(
            mode.to_string(),
            json!({"ok": mode_pass,
            "bases": bases.iter().map(|b|
                format!("{b:#x}")).collect::<Vec<_>>(),
            "modules": mods.len(), "imports": imp_names, "ctors": ctors.len(),
                "node_pass": node_pass}),
        );
    }
    Ok(json!({"pass": all_ok, "modules": 3, "results": results}))
}
