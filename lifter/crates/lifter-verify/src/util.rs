use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::Value;
use sha2::{Digest, Sha256};

pub struct Ctx {
    pub repo: PathBuf,
    pub lifter: PathBuf,
    pub work: PathBuf,
    pub out: PathBuf,
}

impl Ctx {
    pub fn path(&self, rel: &str) -> PathBuf {
        if Path::new(rel).is_absolute() {
            PathBuf::from(rel)
        } else {
            self.repo.join(rel)
        }
    }
    pub fn run(
        &self,
        program: &str,
        args: &[String],
        cwd: Option<&Path>,
    ) -> Result<std::process::Output, String> {
        let mut cmd = Command::new(program);
        cmd.args(args);
        if let Some(c) = cwd {
            cmd.current_dir(c);
        }
        let out = cmd.output().map_err(|e| format!("spawn {program}: {e}"))?;
        if !out.status.success() {
            return Err(format!(
                "{program} failed ({}): {}\n{}",
                out.status,
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            ));
        }
        Ok(out)
    }
    pub fn run_str(
        &self,
        program: &str,
        args: &[String],
        cwd: Option<&Path>,
    ) -> Result<String, String> {
        let out = self.run(program, args, cwd)?;
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    }
}

pub fn sha256_bytes(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

pub fn sha256_file(path: &Path) -> Result<String, String> {
    let bytes = fs::read(path).map_err(|e| format!("read {}: {e}", path.display()))?;
    Ok(sha256_bytes(&bytes))
}

pub fn walk_so(root: &Path) -> Result<Vec<PathBuf>, String> {
    let mut out = Vec::new();
    fn rec(dir: &Path, out: &mut Vec<PathBuf>) -> Result<(), String> {
        let mut entries: Vec<_> = fs::read_dir(dir)
            .map_err(|e| format!("read_dir {}: {e}", dir.display()))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("read_dir entry {}: {e}", dir.display()))?;
        entries.sort_by_key(|e| e.path());
        for e in entries {
            let p = e.path();
            if p.is_dir() {
                rec(&p, out)?;
            } else if p
                .file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.ends_with(".so"))
                .unwrap_or(false)
            {
                out.push(p);
            }
        }
        Ok(())
    }
    rec(root, &mut out)?;
    out.sort();
    Ok(out)
}

pub fn unique_so(root: &Path) -> Result<Vec<PathBuf>, String> {
    let mut seen = std::collections::BTreeSet::new();
    let mut out = Vec::new();
    for p in walk_so(root)? {
        let h = sha256_file(&p)?;
        if seen.insert(h) {
            out.push(p);
        }
    }
    out.sort();
    Ok(out)
}

pub fn align_up(v: u32, a: u32) -> u32 {
    v.saturating_add(a - 1) & !(a - 1)
}

pub fn parse_u32_str(s: &str) -> Result<u32, String> {
    let t = s.trim();
    if let Some(rest) = t.strip_prefix("0x") {
        u32::from_str_radix(rest, 16).map_err(|e| format!("bad hex {s}: {e}"))
    } else {
        t.parse::<u32>().map_err(|e| format!("bad number {s}: {e}"))
    }
}

pub fn lift_one(
    ctx: &Ctx,
    elf: &Path,
    target: &str,
    out_base: &Path,
    max_funcs: usize,
    extra: &[String],
) -> Result<(Value, PathBuf), String> {
    let wasm = out_base.with_extension("wasm");
    let meta = out_base.with_extension("json");
    if let Some(p) = wasm.parent() {
        fs::create_dir_all(p).map_err(|e| format!("mkdir {}: {e}", p.display()))?;
    }
    let mut args = vec![
        elf.display().to_string(),
        target.to_string(),
        wasm.display().to_string(),
        meta.display().to_string(),
        max_funcs.to_string(),
    ];
    args.extend(extra.iter().cloned());
    fs::remove_file(&meta).ok();
    ctx.run(&ctx.lifter.display().to_string(), &args, None)?;
    let text = fs::read_to_string(&meta).map_err(|e| format!("meta {}: {e}", meta.display()))?;
    let v: Value = serde_json::from_str(&text).map_err(|e| format!("meta json: {e}"))?;
    Ok((v, wasm))
}

pub fn scan_elf(ctx: &Ctx, elf: &Path) -> Result<(Value, PathBuf), String> {
    let hash = sha256_file(elf)?;
    let dir = ctx.work.join("scan_cache");
    fs::create_dir_all(&dir).map_err(|e| format!("mkdir: {e}"))?;
    let out = dir.join(format!("{hash}.json"));
    if !out.exists() {
        let tmp = dir.join(format!("{hash}.tmp.json"));
        let args = vec![
            "scan".to_string(),
            elf.display().to_string(),
            tmp.display().to_string(),
        ];
        ctx.run(&ctx.lifter.display().to_string(), &args, None)?;
        fs::rename(&tmp, &out).map_err(|e| format!("rename scan: {e}"))?;
    }
    let text = fs::read_to_string(&out).map_err(|e| format!("scan read: {e}"))?;
    let v: Value = serde_json::from_str(&text).map_err(|e| format!("scan json: {e}"))?;
    Ok((v, out))
}

pub fn merge_counts(dst: &mut BTreeMap<String, u64>, v: &Value) {
    if let Some(m) = v.as_object() {
        for (k, val) in m {
            if let Some(n) = val.as_u64() {
                *dst.entry(k.clone()).or_insert(0) += n;
            }
        }
    }
}

pub fn count_map(v: Option<&Value>) -> BTreeMap<String, u64> {
    let mut out = BTreeMap::new();
    if let Some(x) = v {
        merge_counts(&mut out, x);
    }
    out
}

pub fn check_expected(expect: &toml::Value, actual: &BTreeMap<String, Value>) -> Vec<String> {
    let mut errs = Vec::new();
    if let Some(tbl) = expect.as_table() {
        for (k, ev) in tbl {
            let Some(av) = actual.get(k) else {
                errs.push(format!("missing report field {k}"));
                continue;
            };
            let equal = match ev {
                toml::Value::Integer(n) => {
                    av.as_i64() == Some(*n) || av.as_u64() == Some(*n as u64)
                }
                toml::Value::String(s) => av.as_str() == Some(s.as_str()),
                toml::Value::Boolean(b) => av.as_bool() == Some(*b),
                _ => false,
            };
            if !equal {
                errs.push(format!("{k}: expected {ev:?}, got {av}"));
            }
        }
    }
    errs
}
