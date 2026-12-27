use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::Instant;
use vcs_core::pack::{
    DEFAULT_LOGICAL_PREFIX, DEFAULT_MAX_PACK_BYTES, PackBuilder,
};

const USAGE: &str = concat!(
    "usage: vcs pack <file-or-dir>... --out <dir> ",
    "[--logical-prefix p] [--pack-size bytes] [--max-files N] [--strict]"
);
fn fail(msg: impl std::fmt::Display) -> ExitCode {
    eprintln!("{msg}");
    ExitCode::from(1)
}
fn main() -> ExitCode {
    let a: Vec<String> = env::args().skip(1).collect();
    if a.first().map(String::as_str) != Some("pack") {
        eprintln!("{USAGE}");
        return ExitCode::from(2);
    }
    cmd_pack(&a[1..])
}
#[rustfmt::skip]
fn collect(input: &Path) -> Result<Vec<(String, PathBuf)>, String> {
    if input.is_file() {
        let name = input.file_name().map(|n| n.to_string_lossy().to_string())
            .ok_or_else(|| format!("{}: missing file name", input.display()))?;
        let source = match input.parent().and_then(|p| p.file_name()) {
            Some(p) => format!("{}/{}", p.to_string_lossy(), name),
            None => name,
        };
        return Ok(vec![(source, input.to_path_buf())]);
    }
    if !input.is_dir() {
        return Err(format!("{}: no such file or directory", input.display()));
    }
    fn walk(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>)
        -> Result<(), String> {
        let mut es: Vec<_> = fs::read_dir(dir)
            .map_err(|e| format!("{e}"))?
            .collect::<Result<Vec<_>, _>>().map_err(|e| format!("{e}"))?;
        es.sort_by_key(|e| e.file_name());
        for e in es {
            let p = e.path();
            if p.is_dir() { walk(root, &p, out)?; }
            else if p.is_file() && p.extension().and_then(|x| x.to_str())
                .is_some_and(|x| x.eq_ignore_ascii_case("vcs")) {
                let rel = p.strip_prefix(root).map_err(|e| format!("{e}"))?;
                let name = rel.components()
                    .map(|c| c.as_os_str().to_string_lossy())
                    .collect::<Vec<_>>().join("/");
                out.push((name, p));
            }
        }
        Ok(())
    }
    let mut out = Vec::new();
    walk(input, input, &mut out)?;
    Ok(out)
}
#[rustfmt::skip]
fn cmd_pack(args: &[String]) -> ExitCode {
    let mut inputs: Vec<PathBuf> = Vec::new();
    let mut out: Option<PathBuf> = None;
    let mut prefix = DEFAULT_LOGICAL_PREFIX.to_string();
    let mut max_pack = DEFAULT_MAX_PACK_BYTES;
    let mut max_files: Option<usize> = None;
    let mut strict = false;
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        match a {
            "--out" if i + 1 < args.len() => {
                out = Some(PathBuf::from(&args[i + 1])); i += 2;
            }
            "--logical-prefix" if i + 1 < args.len() => {
                prefix = args[i + 1].clone(); i += 2;
            }
            "--pack-size" if i + 1 < args.len() => {
                match args[i + 1].parse::<usize>() {
                    Ok(v) if v > 0 => max_pack = v,
                    _ => { eprintln!("invalid --pack-size");
                           return ExitCode::from(2); }
                }
                i += 2;
            }
            "--max-files" if i + 1 < args.len() => {
                match args[i + 1].parse::<usize>() {
                    Ok(v) if v > 0 => max_files = Some(v),
                    _ => { eprintln!("invalid --max-files");
                           return ExitCode::from(2); }
                }
                i += 2;
            }
            "--strict" => { strict = true; i += 1; }
            a if a.starts_with("--") => {
                eprintln!("unknown option {a}"); return ExitCode::from(2);
            }
            a => { inputs.push(PathBuf::from(a)); i += 1; }
        }
    }
    let Some(out_dir) = out else {
        eprintln!("{USAGE}"); return ExitCode::from(2);
    };
    if inputs.is_empty() { eprintln!("{USAGE}"); return ExitCode::from(2); }
    let started = Instant::now();
    let mut files: Vec<(String, PathBuf)> = Vec::new();
    for input in &inputs {
        match collect(input) {
            Ok(mut f) => files.append(&mut f),
            Err(e) => return fail(e),
        }
    }
    files.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    if let Some(limit) = max_files { files.truncate(limit); }
    if files.is_empty() { return fail("no .vcs files found"); }
    let mut builder = PackBuilder::new();
    for (source, path) in &files {
        if let Err(e) = builder.add_vcs_file(source, path) { return fail(e); }
    }
    let ps = Instant::now();
    let w = match builder.write(&out_dir, &prefix, max_pack) {
        Ok(w) => w,
        Err(e) => return fail(format!("pack write failed: {e}")),
    };
    let (pe, te) = (ps.elapsed(), started.elapsed());
    let pb: usize = w.packs.iter().map(|(_, _, n)| *n).sum();
    let s = &w.stats;
    println!("files: {} (v6 {} / v4 {})", s.files, s.v6_files, s.v4_files);
    println!("subblobs: {} / unique entries: {} / duplicates: {}",
        s.subblobs, s.unique_entries, s.duplicates);
    println!("wgsl bytes: {} / packs: {} / pack bytes: {}",
        s.wgsl_bytes, w.packs.len(), pb);
    println!("index: {} ({} bytes) logical={}",
        w.index_path.display(), w.index_bytes, w.index_logical_path);
    println!("flags: unsupported={} warnings={}",
        s.unsupported_entries, s.warning_entries);
    println!("time: total={:.2}s pack_write={:.2}s",
        te.as_secs_f64(), pe.as_secs_f64());
    if strict && s.unsupported_entries > 0 {
        eprintln!("strict: {} entry(ies) contain unsupported opcodes",
            s.unsupported_entries);
        return ExitCode::from(1);
    }
    ExitCode::SUCCESS
}
