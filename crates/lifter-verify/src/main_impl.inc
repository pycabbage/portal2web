mod diff;
mod harness;
mod multi;
mod scan;
mod tls;
mod util;

use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use util::{Ctx, em, rfile};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let base = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
    let repo = base.canonicalize().unwrap_or(base);
    let (mut lifter, mut work, mut out) = (
        repo.join("target/release/lift-poc"),
        repo.join("dist/verify/work"),
        repo.join("dist/verify"),
    );
    let mut suites: Vec<String> = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "--lifter" || a == "--work" || a == "--out" || a == "--suite" {
            i += 1;
            match a {
                "--lifter" => lifter = PathBuf::from(&args[i]),
                "--work" => work = PathBuf::from(&args[i]),
                "--out" => out = PathBuf::from(&args[i]),
                _ => suites.push(args[i].clone()),
            }
        } else if a == "--list" {
            for p in suite_files(&repo) {
                println!("{}", p.file_stem().unwrap().to_string_lossy());
            }
            return;
        } else if a == "--help" || a == "-h" {
            println!(
                "{}",
                concat!(
                    "usage: lifter-verify [--suite NAME]... [--lifter PATH] ",
                    "[--work DIR] [--out DIR]"
                )
            );
            println!(
                "{}",
                concat!(
                    "Suites live in lifter/verify/suites/*.toml; ",
                    "default runs all suites."
                )
            );
            return;
        } else {
            eprintln!("unknown argument {a}");
            std::process::exit(2);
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
            .map(|n| {
                repo.join("lifter/verify/suites").join(format!("{n}.toml"))
            })
            .collect()
    };
    let mut failed = 0usize;
    let mut summary = Vec::new();
    for path in files {
        let name = path.file_stem().unwrap().to_string_lossy().to_string();
        let pass = match run_suite(&ctx, &path) {
            Ok(report) => {
                let p = report["pass"].as_bool().unwrap_or(false);
                let op = ctx.out.join(format!("{name}.json"));
                let txt = serde_json::to_string_pretty(&report).unwrap();
                let _ = fs::write(&op, txt);
                let st = if p { "PASS" } else { "FAIL" };
                println!("{}: {} -> {}", name, st, op.display());
                if !p {
                    failed += 1;
                }
                summary.push(json!({"name": name, "pass": p}));
                p
            }
            Err(e) => {
                eprintln!("{name}: ERROR: {e}");
                failed += 1;
                summary.push(json!({"name": name, "pass": false}));
                false
            }
        };
        let _ = pass;
    }
    let s = json!({"pass": failed == 0, "suites": summary});
    let txt = serde_json::to_string_pretty(&s).unwrap();
    let _ = fs::write(ctx.out.join("summary.json"), txt);
    if failed > 0 {
        std::process::exit(1);
    }
}
fn suite_files(repo: &Path) -> Vec<PathBuf> {
    let mut v: Vec<_> = em(fs::read_dir(repo.join("lifter/verify/suites")))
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
fn run_suite(ctx: &Ctx, path: &Path) -> Result<Value, String> {
    let val: toml::Value = em(toml::from_str(&rfile(path)?))?;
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
