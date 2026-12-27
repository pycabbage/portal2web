use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Display;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

pub struct Ctx {
    pub repo: PathBuf,
    pub lifter: PathBuf,
    pub work: PathBuf,
    pub out: PathBuf,
}

macro_rules! av { ($($e:expr),* $(,)?) => { vec![$(format!("{}", $e)),*] }; }
pub(crate) use av;

pub fn ps(p: &Path) -> String {
    p.display().to_string()
}
pub fn em<T, E: Display>(r: Result<T, E>) -> Result<T, String> {
    r.map_err(|e| e.to_string())
}
pub fn rd(p: &Path) -> Result<Vec<u8>, String> {
    em(fs::read(p))
}
pub fn rfile(p: &Path) -> Result<String, String> {
    em(fs::read_to_string(p))
}
pub fn wj(p: &Path, v: &Value) -> Result<(), String> {
    em(fs::write(p, serde_json::to_string(v).unwrap()))
}
pub fn rj(p: &Path) -> Result<Value, String> {
    em(serde_json::from_str(&rfile(p)?))
}
pub fn vu(v: &Value) -> u64 {
    v.as_u64().unwrap_or(0)
}
pub fn ki(v: &Value, k: &str) -> u64 {
    vu(&v[k])
}
pub fn kb(v: &Value, k: &str) -> bool {
    v[k].as_bool().unwrap_or(false)
}
pub fn ka(v: &Value, k: &str) -> Vec<Value> {
    v[k].as_array().cloned().unwrap_or_default()
}
pub fn hx(s: &str) -> Option<u32> {
    u32::from_str_radix(s.trim().trim_start_matches("0x"), 16).ok()
}
pub fn hv(v: &Value) -> Option<u32> {
    hx(v.as_str()?)
}

impl Ctx {
    pub fn path(&self, r: &str) -> PathBuf {
        if Path::new(r).is_absolute() {
            PathBuf::from(r)
        } else {
            self.repo.join(r)
        }
    }
    pub fn run(
        &self,
        p: &str,
        a: &[String],
        c: Option<&Path>,
    ) -> Result<Output, String> {
        let mut cmd = Command::new(p);
        cmd.args(a);
        if let Some(c) = c {
            cmd.current_dir(c);
        }
        let o = em(cmd.output())?;
        if !o.status.success() {
            let (so, se) = (String::from_utf8_lossy(&o.stdout),
                String::from_utf8_lossy(&o.stderr));
            return Err(format!("{p} failed: {so}{se}"));
        }
        Ok(o)
    }
    pub fn rs(
        &self,
        p: &str,
        a: &[String],
        c: Option<&Path>,
    ) -> Result<String, String> {
        Ok(String::from_utf8_lossy(&self.run(p, a, c)?.stdout).into_owned())
    }
}

pub trait Tv {
    fn s<'a>(&'a self, k: &str, d: &'a str) -> &'a str;
    fn i(&self, k: &str, d: i64) -> i64;
    fn b(&self, k: &str, d: bool) -> bool;
    fn u(&self, k: &str, d: u32) -> u32 {
        self.i(k, d as i64) as u32
    }
    fn sl(&self, k: &str) -> Option<Vec<String>>;
    fn ul(&self, k: &str) -> Option<Vec<u32>>;
}
impl Tv for toml::Value {
    fn s<'a>(&'a self, k: &str, d: &'a str) -> &'a str {
        self.get(k).and_then(|v| v.as_str()).unwrap_or(d)
    }
    fn i(&self, k: &str, d: i64) -> i64 {
        self.get(k).and_then(|v| v.as_integer()).unwrap_or(d)
    }
    fn b(&self, k: &str, d: bool) -> bool {
        self.get(k).and_then(|v| v.as_bool()).unwrap_or(d)
    }
    fn sl(&self, k: &str) -> Option<Vec<String>> {
        self.get(k)?.as_array().map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect()
        })
    }
    fn ul(&self, k: &str) -> Option<Vec<u32>> {
        self.get(k)?.as_array().map(|a| {
            a.iter()
                .filter_map(|x| x.as_integer().map(|n| n as u32))
                .collect()
        })
    }
}

pub fn node_out(
    ctx: &Ctx,
    script: &str,
    args: Vec<String>,
    out: &Path,
    cwd: Option<&Path>,
) -> Result<Value, String> {
    let mut a = av![ps(&ctx.path(script))];
    a.extend(args);
    ctx.run("node", &a, cwd)?;
    rj(out)
}
pub fn traps_ok(m: &Value) -> bool {
    m["traps"].as_array().map(|a| a.is_empty()).unwrap_or(false)
}
pub fn sha256_bytes(b: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(b);
    h.finalize().iter().map(|x| format!("{x:02x}")).collect()
}
pub fn sha256_file(p: &Path) -> Result<String, String> {
    Ok(sha256_bytes(&rd(p)?))
}
pub fn walk_so(root: &Path) -> Result<Vec<PathBuf>, String> {
    fn rec(d: &Path, out: &mut Vec<PathBuf>) -> Result<(), String> {
        let rd = em(fs::read_dir(d))?;
        let mut es: Vec<_> = em(rd.collect::<Result<Vec<_>, _>>())?;
        es.sort_by_key(|e| e.path());
        for e in es {
            let p = e.path();
            if p.is_dir() {
                rec(&p, out)?;
            } else if p.to_string_lossy().ends_with(".so") {
                out.push(p);
            }
        }
        Ok(())
    }
    let mut out = Vec::new();
    rec(root, &mut out)?;
    out.sort();
    Ok(out)
}
pub fn unique_so(root: &Path) -> Result<Vec<PathBuf>, String> {
    let mut s = BTreeSet::new();
    let mut o = Vec::new();
    for p in walk_so(root)? {
        if s.insert(sha256_file(&p)?) {
            o.push(p);
        }
    }
    o.sort();
    Ok(o)
}
pub fn align_up(v: u32, a: u32) -> u32 {
    v.saturating_add(a - 1) & !(a - 1)
}
pub fn parse_u32_str(s: &str) -> Result<u32, String> {
    let t = s.trim();
    if let Some(r) = t.strip_prefix("0x") {
        u32::from_str_radix(r, 16).map_err(|e| e.to_string())
    } else {
        t.parse::<u32>().map_err(|e| e.to_string())
    }
}
pub fn compile_asm(
    ctx: &Ctx,
    src: &Path,
    stem: &str,
) -> Result<PathBuf, String> {
    let obj = ctx.work.join(format!("{stem}.o"));
    let so = ctx.work.join(format!("{stem}.so"));
    ctx.run("as", &av!["--32", src.display(), "-o", obj.display()], None)?;
    link_so(ctx, &[&obj], &so)?;
    Ok(so)
}
pub fn link_so(ctx: &Ctx, objs: &[&Path], out: &Path) -> Result<(), String> {
    let mut a = av!["-m", "elf_i386", "-shared", "-z", "notext"];
    a.extend(objs.iter().map(|p| ps(p)));
    a.extend(av!["-o", out.display()]);
    ctx.run("ld", &a, None)?;
    Ok(())
}
pub fn gcc(
    ctx: &Ctx,
    flags: &[&str],
    src: &Path,
    out: &Path,
) -> Result<(), String> {
    let mut a: Vec<String> = flags.iter().map(|s| s.to_string()).collect();
    a.extend(av![src.display(), "-o", out.display()]);
    ctx.run("gcc", &a, None)?;
    Ok(())
}
pub fn lift_one(
    ctx: &Ctx,
    elf: &Path,
    target: &str,
    base: &Path,
    max: usize,
    extra: &[String],
) -> Result<(Value, PathBuf), String> {
    let wasm = base.with_extension("wasm");
    let meta = base.with_extension("json");
    if let Some(p) = wasm.parent() {
        em(fs::create_dir_all(p))?;
    }
    let mut a = av![elf.display(), target, wasm.display(), meta.display(), max];
    a.extend(extra.iter().cloned());
    fs::remove_file(&meta).ok();
    ctx.run(&ps(&ctx.lifter), &a, None)?;
    Ok((rj(&meta)?, wasm))
}
pub fn scan_elf(ctx: &Ctx, elf: &Path) -> Result<(Value, PathBuf), String> {
    let dir = ctx.work.join("scan_cache");
    em(fs::create_dir_all(&dir))?;
    let hash = sha256_file(elf)?;
    let out = dir.join(format!("{hash}.json"));
    if !out.exists() {
        let tmp = dir.join(format!("{hash}.tmp.json"));
        ctx.run(
            &ps(&ctx.lifter),
            &av!["scan", elf.display(), tmp.display()],
            None,
        )?;
        em(fs::rename(&tmp, &out))?;
    }
    Ok((rj(&out)?, out))
}
pub fn merge_counts(d: &mut BTreeMap<String, u64>, v: &Value) {
    for (k, x) in v.as_object().into_iter().flatten() {
        if let Some(n) = x.as_u64() {
            *d.entry(k.clone()).or_insert(0) += n;
        }
    }
}
pub fn count_map(v: Option<&Value>) -> BTreeMap<String, u64> {
    let mut m = BTreeMap::new();
    if let Some(v) = v {
        merge_counts(&mut m, v);
    }
    m
}
pub fn check_expected(exp: &toml::Value, act: &Value) -> Vec<String> {
    let mut errs = Vec::new();
    let Some(t) = exp.as_table() else { return errs };
    for (k, ev) in t {
        let Some(av) = act.get(k) else {
            errs.push(format!("missing {k}"));
            continue;
        };
        let ok = if let Some(et) = ev.as_table() {
            et.iter().all(|(mk, mv)| {
                av.get(mk).and_then(|x| x.as_u64())
                    == mv.as_integer().map(|n| n as u64)
            })
        } else {
            match ev {
                toml::Value::Integer(n) => {
                    av.as_i64() == Some(*n) || av.as_u64() == Some(*n as u64)
                }
                toml::Value::String(s) => av.as_str() == Some(s.as_str()),
                toml::Value::Boolean(b) => av.as_bool() == Some(*b),
                _ => false,
            }
        };
        if !ok {
            errs.push(format!("{k}: expected {ev:?}, got {av}"));
        }
    }
    errs
}
pub fn expect_ok(suite: &toml::Value, mut report: Value) -> Value {
    if let Some(exp) = suite.get("expect") {
        let errs = check_expected(exp, &report);
        report["expect_errors"] = json!(errs);
        if !errs.is_empty() {
            report["pass"] = json!(false);
        }
    }
    report
}
pub fn le32(b: &[u8], o: usize) -> Option<u32> {
    Some(u32::from_le_bytes(b.get(o..o + 4)?.try_into().ok()?))
}
