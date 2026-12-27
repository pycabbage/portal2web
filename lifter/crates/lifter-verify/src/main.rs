mod diff;
mod harness;
mod multi;
mod scan;
mod tls;
mod util;

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::json;
use util::Ctx;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../..")
        .canonicalize()
        .unwrap_or_else(|_| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../.."));
    let mut lifter = repo.join("lifter/target/release/lift-poc");
    let mut work = repo.join("dist/verify/work");
    let mut out = repo.join("dist/verify");
    let mut suites: Vec<String> = Vec::new();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--lifter" => {
                i += 1;
                lifter = PathBuf::from(&args[i]);
            }
            "--work" => {
                i += 1;
                work = PathBuf::from(&args[i]);
            }
            "--out" => {
                i += 1;
                out = PathBuf::from(&args[i]);
            }
            "--suite" => {
                i += 1;
                suites.push(args[i].clone());
            }
            "--list" => {
                for p in suite_files(&repo) {
                    println!("{}", p.file_stem().unwrap().to_string_lossy());
                }
                return;
            }
            "--help" | "-h" => {
                println!(
                    "usage: lifter-verify [--suite NAME]... [--lifter PATH] [--work DIR] [--out DIR]"
                );
                println!("Suites live in lifter/verify/suites/*.toml; default runs all suites.");
                return;
            }
            other => {
                eprintln!("unknown argument {other}");
                std::process::exit(2);
            }
        }
        i += 1;
    }
    if fs::create_dir_all(&work).is_err() || fs::create_dir_all(&out).is_err() {
        eprintln!("failed to create work/out dirs");
        std::process::exit(2);
    }
    let ctx = Ctx {
        repo: repo.clone(),
        lifter,
        work,
        out,
    };
    let files = if suites.is_empty() {
        suite_files(&repo)
    } else {
        suites
            .iter()
            .map(|n| repo.join("lifter/verify/suites").join(format!("{n}.toml")))
            .collect()
    };
    let mut failed = 0usize;
    let mut summary = Vec::new();
    for path in files {
        let name = path.file_stem().unwrap().to_string_lossy().to_string();
        let result = run_suite(&ctx, &path);
        match result {
            Ok(report) => {
                let pass = report
                    .get("pass")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let out_path = ctx.out.join(format!("{name}.json"));
                let _ = fs::write(&out_path, serde_json::to_string_pretty(&report).unwrap());
                println!(
                    "{}: {} -> {}",
                    name,
                    if pass { "PASS" } else { "FAIL" },
                    out_path.display()
                );
                if !pass {
                    failed += 1;
                }
                summary.push((name, pass));
            }
            Err(e) => {
                eprintln!("{name}: ERROR: {e}");
                failed += 1;
                summary.push((name, false));
            }
        }
    }
    let _ = fs::write(
        ctx.out.join("summary.json"),
        serde_json::to_string_pretty(&json!({
            "pass": failed == 0,
            "suites": summary.iter().map(|(n,p)| json!({"name": n, "pass": p})).collect::<Vec<_>>(),
        }))
        .unwrap(),
    );
    if failed > 0 {
        std::process::exit(1);
    }
}

fn suite_files(repo: &Path) -> Vec<PathBuf> {
    let dir = repo.join("lifter/verify/suites");
    let mut v: Vec<_> = fs::read_dir(&dir)
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|x| x.to_str()) == Some("toml"))
        .collect();
    v.sort();
    v
}

fn run_suite(ctx: &Ctx, path: &Path) -> Result<serde_json::Value, String> {
    let text = fs::read_to_string(path).map_err(|e| format!("read {}: {e}", path.display()))?;
    let val: toml::Value =
        toml::from_str(&text).map_err(|e| format!("toml {}: {e}", path.display()))?;
    let kind = val
        .get("kind")
        .and_then(|v| v.as_str())
        .ok_or("suite missing kind")?;
    match kind {
        "lock_scan" => scan::lock_scan(ctx, &val),
        "register_atomic_scan" => scan::register_atomic_scan(ctx, &val),
        "pthread_self_scan" => scan::pthread_self_scan(ctx, &val),
        "tso_analysis" => scan::tso_analysis(ctx, &val),
        "tls_reloc_real" => tls::tls_reloc_real(ctx, &val),
        "shared_memory_smoke" => harness::shared_memory_smoke(ctx, &val),
        "cp0_cp1_smoke" => harness::cp0_cp1_smoke(ctx, &val),
        "cp2_large_image" => harness::cp2_large_image(ctx, &val),
        "diff_generic" => diff::diff_generic(ctx, &val),
        "diff_atomics_tls" => diff::diff_atomics_tls(ctx, &val),
        "diff_load_base" => diff::diff_load_base(ctx, &val),
        "extern_trampoline" => harness::extern_trampoline(ctx, &val),
        "invoke_addr" => harness::invoke_addr(ctx, &val),
        "multi_elf_link" => multi::multi_elf_link(ctx, &val),
        other => Err(format!("unknown suite kind {other}")),
    }
}
