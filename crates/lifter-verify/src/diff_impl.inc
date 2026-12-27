use crate::util::{
    Ctx, Tv, align_up, av, compile_asm, em, gcc, hv, lift_one, link_so,
    parse_u32_str, ps, rd, rj, scan_elf, traps_ok, wj,
};
use lifter_core::elf::Elf32;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use unicorn_engine::Unicorn;
use unicorn_engine::unicorn_const::{Arch, HookType, Mode, Prot};
use unicorn_engine_sys::RegisterX86;

const FLAG_MASK: u32 = 0x8d5;
const AF: &str = include_str!("../atomic_fixture.s");
const REG_NAMES: [&str; 7] = ["eax", "ecx", "edx", "ebx", "ebp", "esi", "edi"];
const XMM: [RegisterX86; 8] = [
    RegisterX86::XMM0,
    RegisterX86::XMM1,
    RegisterX86::XMM2,
    RegisterX86::XMM3,
    RegisterX86::XMM4,
    RegisterX86::XMM5,
    RegisterX86::XMM6,
    RegisterX86::XMM7,
];
const GPR: [RegisterX86; 7] = [
    RegisterX86::EAX,
    RegisterX86::ECX,
    RegisterX86::EDX,
    RegisterX86::EBX,
    RegisterX86::EBP,
    RegisterX86::ESI,
    RegisterX86::EDI,
];

#[derive(Clone, Serialize, Deserialize)]
struct Case {
    regs: [u32; 7],
    esp: u32,
    eflags: u32,
    xmm: Vec<[u32; 4]>,
    patches: Vec<(u32, Vec<u32>)>,
    #[serde(default)]
    watch: Vec<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    gs_base: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    fs_base: Option<u32>,
}
struct NativeOut {
    regs: [u32; 7],
    esp: u32,
    eflags: u32,
    xmm: Vec<[u32; 4]>,
    watch: Vec<u32>,
    mem: Vec<Option<u32>>,
}
struct Rng {
    state: u64,
}
impl Rng {
    fn new(seed: u64) -> Self {
        Rng {
            state: seed.wrapping_mul(0x9e3779b97f4a7c15)
                ^ 0x1234_5678_9abc_def0,
        }
    }
    fn next_u32(&mut self) -> u32 {
        let mut z = self.state.wrapping_add(0x9e3779b97f4a7c15);
        self.state = z;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d049bb133111eb);
        ((z ^ (z >> 31)) >> 16) as u32
    }
    fn range(&mut self, n: u32) -> u32 {
        if n == 0 { 0 } else { self.next_u32() % n }
    }
    fn shuffle<T>(&mut self, v: &mut [T]) {
        for i in (1..v.len()).rev() {
            let j = self.range((i + 1) as u32) as usize;
            v.swap(i, j);
        }
    }
}
fn gdt_entry(base: u32, limit: u32, access: u8) -> u64 {
    (limit & 0xffff) as u64
        | ((base & 0xffff) as u64) << 16
        | (((base >> 16) & 0xff) as u64) << 32
        | (access as u64) << 40
        | 0xcfu64 << 48
        | (((base >> 24) & 0xff) as u64) << 56
}
fn words_bytes(w: &[u32]) -> Vec<u8> {
    w.iter().flat_map(|x| x.to_le_bytes()).collect()
}
fn em_u<T, E: std::fmt::Display>(r: Result<T, E>) -> Result<T, String> {
    r.map_err(|e| e.to_string())
}
fn native_run(
    initial: &[u8],
    map_base: u32,
    map_len: u32,
    func_addr: u32,
    sentinel: u32,
    case: &Case,
    stubs: &[(u32, Vec<u8>)],
) -> Result<NativeOut, String> {
    let mut uc = em_u(Unicorn::new(Arch::X86, Mode::MODE_32))?;
    em_u(uc.mem_map(map_base as u64, map_len as u64, Prot::ALL))?;
    em_u(uc.mem_write(map_base as u64, initial))?;
    for (a, b) in stubs {
        em_u(uc.mem_write(*a as u64, b))?;
    }
    for (a, w) in &case.patches {
        em_u(uc.mem_write(*a as u64, &words_bytes(w)))?;
    }
    for (i, r) in GPR.iter().enumerate() {
        em_u(uc.reg_write(*r, case.regs[i] as u64))?;
    }
    em_u(uc.reg_write(RegisterX86::ESP, case.esp as u64))?;
    em_u(uc.reg_write(
        RegisterX86::EFLAGS,
        ((case.eflags & FLAG_MASK) | 2) as u64,
    ))?;
    if let Some(gs) = case.gs_base {
        let fs = case.fs_base.unwrap_or(0);
        if gs != 0 || fs != 0 {
            let gdt_addr =
                map_base.wrapping_add(map_len).wrapping_sub(0x8000) & !7;
            let mut gdt = vec![0u8; 8];
            gdt.extend_from_slice(&gdt_entry(gs, 0xfffff, 0x92).to_le_bytes());
            gdt.extend_from_slice(&gdt_entry(fs, 0xfffff, 0x92).to_le_bytes());
            em_u(uc.mem_write(gdt_addr as u64, &gdt))?;
            let mut mmr = [0u8; 24];
            mmr[8..16].copy_from_slice(&(gdt_addr as u64).to_le_bytes());
            mmr[16..20].copy_from_slice(&0x40u32.to_le_bytes());
            em_u(uc.reg_write_long(RegisterX86::GDTR, &mmr))?;
            em_u(uc.reg_write(RegisterX86::GS, 8))?;
            em_u(uc.reg_write(RegisterX86::FS, 16))?;
        }
    }
    for (i, r) in XMM.iter().enumerate() {
        em_u(uc.reg_write_long(*r, &words_bytes(&case.xmm[i])))?;
    }
    let writes = Rc::new(RefCell::new(BTreeSet::<u32>::new()));
    let w2 = writes.clone();
    em_u(uc.add_mem_hook(
        HookType::MEM_WRITE,
        1,
        0,
        move |_uc, _access, address, size, _value| {
            let start = (address as u32) & !3;
            let end = (address as u32).wrapping_add(size as u32);
            let mut a = start;
            while a < end.wrapping_add(3) {
                w2.borrow_mut().insert(a);
                a = a.wrapping_add(4);
            }
            true
        },
    ))?;
    em_u(uc.emu_start(func_addr as u64, sentinel as u64, 2_000_000, 300_000))?;
    let eip = em_u(uc.reg_read(RegisterX86::EIP))? as u32;
    if eip != sentinel {
        return Err(format!("sentinel {eip:#x}"));
    }
    let mut regs = [0u32; 7];
    for (i, r) in GPR.iter().enumerate() {
        regs[i] = em_u(uc.reg_read(*r))? as u32;
    }
    let esp = em_u(uc.reg_read(RegisterX86::ESP))? as u32;
    let eflags = (em_u(uc.reg_read(RegisterX86::EFLAGS))? as u32) & FLAG_MASK;
    let mut xmm = Vec::new();
    for r in XMM {
        let b = em_u(uc.reg_read_long(r))?;
        let mut w = [0u32; 4];
        for k in 0..4 {
            if k * 4 + 4 <= b.len() {
                w[k] =
                    u32::from_le_bytes(b[k * 4..k * 4 + 4].try_into().unwrap());
            }
        }
        xmm.push(w);
    }
    let mut ws: BTreeSet<u32> = writes.borrow().clone();
    ws.extend(case.watch.iter().copied());
    let watch: Vec<u32> = ws.into_iter().collect();
    let mut mem = Vec::with_capacity(watch.len());
    for a in &watch {
        let mut b = [0u8; 4];
        mem.push(
            uc.mem_read(*a as u64, &mut b)
                .ok()
                .map(|_| u32::from_le_bytes(b)),
        );
    }
    Ok(NativeOut {
        regs,
        esp,
        eflags,
        xmm,
        watch,
        mem,
    })
}
fn vu_val(v: &Value) -> u64 {
    v.as_u64().unwrap_or(0)
}
fn compare_case(n: &NativeOut, w: &Value, cmp_xmm: bool) -> bool {
    if w.get("trap").is_some() {
        return false;
    }
    let wr = w["regs"].as_array();
    for i in 0..7 {
        let x = wr.and_then(|a| a.get(i)).map(vu_val).unwrap_or(0) as u32;
        if n.regs[i] != x {
            return false;
        }
    }
    if wr.is_none() {
        return false;
    }
    if n.esp as u64 != w.get("esp").map(vu_val).unwrap_or(0) {
        return false;
    }
    if n.eflags as u64 != w.get("eflags").map(vu_val).unwrap_or(0) {
        return false;
    }
    if cmp_xmm {
        if let Some(wa) = w["xmm"].as_array() {
            for i in 0..8 {
                let wv: Vec<u32> = wa
                    .get(i)
                    .and_then(|x| x.as_array())
                    .map(|a| a.iter().map(vu_val).map(|x| x as u32).collect())
                    .unwrap_or_default();
                if n.xmm[i].as_slice() != wv.as_slice() {
                    return false;
                }
            }
        }
    }
    if let Some(wm) = w["mem"].as_array() {
        for (i, e) in n.mem.iter().enumerate() {
            let x = wm.get(i).and_then(|v| v.as_u64()).map(|v| v as u32);
            if *e != x {
                return false;
            }
        }
    } else if !n.mem.is_empty() {
        return false;
    }
    let _ = REG_NAMES;
    true
}
fn run_wasm_cases(
    ctx: &Ctx,
    wasm: &Path,
    cases: &Path,
    out: &Path,
    extra: &[String],
) -> Result<Value, String> {
    let mut a = av![
        ctx.path("lifter/verify/run_wasm.mjs").display(),
        wasm.display(),
        cases.display(),
        out.display()
    ];
    a.extend(extra.iter().cloned());
    ctx.run("node", &a, None)?;
    rj(out)
}
fn dump_initial(
    ctx: &Ctx,
    wasm: &Path,
    dump: &Path,
    off: Option<u32>,
    len: u32,
) -> Result<Vec<u8>, String> {
    let empty = ctx.work.join("empty_cases.json");
    em(fs::write(&empty, "{\"cases\":[]}"))?;
    let out = ctx.work.join("empty_out.json");
    let mut e = av!["--dump-mem", dump.display(), len];
    if let Some(o) = off {
        e.extend(av!["--dump-mem-offset", o]);
    }
    run_wasm_cases(ctx, wasm, &empty, &out, &e)?;
    rd(dump)
}
fn make_stubs(meta: &Value) -> Vec<(u32, Vec<u8>)> {
    const MC: &[u8] = &[
        0x51, 0x56, 0x57, 0x8b, 0x7c, 0x24, 0x10, 0x8b, 0x74, 0x24, 0x14, 0x8b,
        0x4c, 0x24, 0x18, 0x89, 0xf8, 0xfc, 0xf3, 0xa4, 0x5f, 0x5e, 0x59, 0xc3,
    ];
    const MS: &[u8] = &[
        0x51, 0x57, 0x52, 0x8b, 0x7c, 0x24, 0x10, 0x0f, 0xb6, 0x44, 0x24, 0x14,
        0x8b, 0x4c, 0x24, 0x18, 0x89, 0xfa, 0xf3, 0xaa, 0x89, 0xd0, 0x5a, 0x5f,
        0x59, 0xc3,
    ];
    const DF: &[u8] = &[0xb8, 0, 0, 0, 0, 0xc3];
    let mut out = Vec::new();
    for im in meta["imports"].as_array().into_iter().flatten() {
        let a = im["stub"]
            .as_str()
            .and_then(|s| parse_u32_str(s).ok())
            .unwrap_or(0);
        let n = im["name"].as_str().unwrap_or("");
        let b = if n == "memcpy" || n == "memmove" {
            MC
        } else if n == "memset" {
            MS
        } else {
            DF
        };
        out.push((a, b.to_vec()));
    }
    out
}
fn val_special(rng: &mut Rng, safe: bool, scratch: u32) -> u32 {
    let sp = [
        0u32, 1, 2, 3, 4, 5, 7, 0x7f, 0x80, 0x81, 0xff, 0x100, 0x7fff, 0x8000,
        0xffff, 0x7fffffff, 0x80000000, 0xffffffff, 0xfffffffe,
    ];
    let r = rng.next_u32();
    if safe {
        if r % 100 < 50 {
            return scratch.wrapping_add(rng.range(0xe00));
        }
        if r % 100 < 94 {
            return rng.range(0x200);
        }
        return [0u32, 1, 2, 0xff, 0x100, 0x7fffffff, 0xffffffff]
            [(rng.next_u32() as usize) % 7];
    }
    if r % 100 < 35 {
        return scratch.wrapping_add(rng.range(0xe00));
    }
    if r % 100 < 80 {
        return rng.range(0x400000);
    }
    if r % 100 < 92 {
        return sp[(rng.next_u32() as usize) % sp.len()];
    }
    rng.next_u32()
}
fn rand_xmm(rng: &mut Rng) -> Vec<[u32; 4]> {
    (0..8)
        .map(|_| std::array::from_fn(|_| rng.next_u32()))
        .collect()
}
fn gen_generic(
    rng: &mut Rng,
    esp0: u32,
    scratch: u32,
    sentinel: u32,
    safe: bool,
) -> Case {
    let mut regs = [0u32; 7];
    for r in &mut regs {
        *r = val_special(rng, safe, scratch);
    }
    let args: Vec<u32> =
        (0..16).map(|_| val_special(rng, safe, scratch)).collect();
    let words: Vec<u32> =
        (0..1024).map(|_| val_special(rng, safe, scratch)).collect();
    let mut patches = vec![
        (esp0, vec![sentinel]),
        (esp0.wrapping_add(4), args),
        (scratch, words),
    ];
    for _ in 0..3 {
        let off = rng.range(0xe00) & !3;
        patches.push((
            esp0.wrapping_sub(0x100).wrapping_add(off),
            vec![
                val_special(rng, safe, scratch),
                val_special(rng, safe, scratch),
            ],
        ));
    }
    let mut watch = Vec::new();
    let mut a = esp0.wrapping_sub(0x200);
    while a < esp0.wrapping_add(0x200) {
        watch.push(a);
        a = a.wrapping_add(4);
    }
    a = scratch;
    while a < scratch.wrapping_add(0x1000) {
        watch.push(a);
        a = a.wrapping_add(4);
    }
    let xmm = rand_xmm(rng);
    Case {
        regs,
        esp: esp0,
        eflags: rng.next_u32() & FLAG_MASK,
        xmm,
        patches,
        watch,
        gs_base: None,
        fs_base: None,
    }
}
fn select_candidates(scan: &Value, rng: &mut Rng, limit: usize) -> Vec<Value> {
    let mut cats: BTreeMap<&str, Vec<Value>> = BTreeMap::new();
    for k in ["sse", "jcc", "calls", "int"] {
        cats.insert(k, Vec::new());
    }
    for f in scan["funcs"].as_array().into_iter().flatten() {
        let traps = f["traps"].as_u64().unwrap_or(1);
        let size = f["size"].as_u64().unwrap_or(0);
        if traps != 0
            || size < 12
            || size > 1600
            || f["indirect"].as_u64().unwrap_or(0) != 0
        {
            continue;
        }
        let cat = if f["sse"].as_u64().unwrap_or(0) > 0 {
            "sse"
        } else if f["jcc"].as_u64().unwrap_or(0) > 0 {
            "jcc"
        } else if f["has_calls"].as_bool().unwrap_or(false) {
            "calls"
        } else if size >= 16 {
            "int"
        } else {
            continue;
        };
        cats.get_mut(cat).unwrap().push(f.clone());
    }
    for v in cats.values_mut() {
        rng.shuffle(v);
    }
    let order = ["sse", "jcc", "calls", "int"];
    let mut out = Vec::new();
    while out.len() < limit && order.iter().any(|k| !cats[*k].is_empty()) {
        for k in order {
            if out.len() >= limit {
                break;
            }
            if let Some(f) = cats.get_mut(k).and_then(|v| v.pop()) {
                out.push(f);
            }
        }
    }
    out
}
fn collect_cases(
    rng: &mut Rng,
    cases_n: usize,
    max_tries: usize,
    mut make: impl FnMut(&mut Rng) -> Case,
    mut run: impl FnMut(&Case) -> Result<NativeOut, String>,
) -> (Vec<Case>, Vec<NativeOut>, usize) {
    let (mut cases, mut native, mut tries) = (Vec::new(), Vec::new(), 0);
    while cases.len() < cases_n && tries < max_tries {
        tries += 1;
        let mut c = make(rng);
        if let Ok(n) = run(&c) {
            c.watch = n.watch.clone();
            native.push(n);
            cases.push(c);
        }
    }
    (cases, native, tries)
}
fn run_batch(
    ctx: &Ctx,
    wasm: &Path,
    cp: &Path,
    op: &Path,
    cases: &[Case],
    native: &[NativeOut],
    cmp_xmm: bool,
) -> Result<(bool, u64, u64), String> {
    wj(cp, &json!({"cases": cases}))?;
    let actual = run_wasm_cases(ctx, wasm, cp, op, &[])?;
    if actual["valid"].as_bool() != Some(true) {
        return Ok((false, 0, 0));
    }
    let (mut mt, mut mm) = (0u64, 0u64);
    for (n, w) in native
        .iter()
        .zip(actual["cases"].as_array().into_iter().flatten())
    {
        if compare_case(n, w, cmp_xmm) {
            mt += 1;
        } else {
            mm += 1;
        }
    }
    Ok((true, mt, mm))
}
pub fn diff_generic(ctx: &Ctx, suite: &toml::Value) -> Result<Value, String> {
    let elf_path = ctx.path(
        suite
            .get("elf")
            .and_then(|v| v.as_str())
            .ok_or("elf missing")?,
    );
    let cases_n = suite.i("cases", 4) as usize;
    let (num_funcs, max_try) = (
        suite.i("num_funcs", 16) as usize,
        suite.i("max_try", 200) as usize,
    );
    let (allow_imports, safe_args) =
        (suite.b("allow_imports", false), suite.b("safe_args", false));
    let has_addrs = suite.get("addrs").is_some();
    let addrs = suite.sl("addrs");
    let elf = em(Elf32::parse(&rd(&elf_path)?))?;
    let (scan, _) = scan_elf(ctx, &elf_path)?;
    let mut rng = Rng::new(suite.i("seed", 1) as u64);
    let cands: Vec<Value> = if let Some(addrs) = addrs {
        let funcs = scan["funcs"].as_array().cloned().unwrap_or_default();
        addrs
            .into_iter()
            .filter_map(|a| {
                funcs
                    .iter()
                    .find(|f| f["start"].as_str() == Some(a.as_str()))
                    .cloned()
            })
            .collect()
    } else {
        select_candidates(&scan, &mut rng, max_try.min((num_funcs * 4).max(80)))
    };
    let image_end = align_up(elf.image_end, 0x1000);
    let (
        mut tested,
        mut all_match,
        mut total_cases,
        mut total_match,
        mut total_mm,
        mut total_skip,
        mut any_error,
    ) = (0u64, 0u64, 0u64, 0u64, 0u64, 0u64, false);
    let mut selected = Vec::new();
    for cand in cands {
        if selected.len() >= num_funcs {
            break;
        }
        let addr_str = cand["start"].as_str().unwrap_or("").to_string();
        let base = ctx
            .work
            .join(format!("gen_{}", addr_str.trim_start_matches("0x")));
        let Ok((meta, wasm)) =
            lift_one(ctx, &elf_path, &addr_str, &base, 64, &[])
        else {
            continue;
        };
        if !traps_ok(&meta) {
            continue;
        }
        if !allow_imports
            && meta["used_imports"]
                .as_array()
                .map(|a| !a.is_empty())
                .unwrap_or(false)
        {
            continue;
        }
        if !has_addrs && meta["indirect_ops"].as_u64().unwrap_or(0) != 0 {
            continue;
        }
        selected.push((cand, addr_str, wasm, meta));
    }
    for (cand, addr_str, wasm, meta) in selected {
        let mem_bytes =
            meta["memory_pages"].as_u64().unwrap_or(64) as u32 * 65536;
        let mut esp0 = mem_bytes.wrapping_sub(0x100000);
        let mut scratch = esp0.wrapping_sub(0x200000);
        if scratch <= image_end.wrapping_add(0x20000) {
            esp0 = mem_bytes.wrapping_sub(0x20000);
            scratch = image_end.wrapping_add(0x20000);
            if scratch.wrapping_add(0x1000) > esp0 {
                scratch = esp0.wrapping_sub(0x2000);
            }
        }
        let sentinel = mem_bytes.wrapping_sub(0x1000);
        let tag = addr_str.trim_start_matches("0x");
        let dump = ctx.work.join(format!("gen_{tag}.mem"));
        let dl = mem_bytes.min(image_end.wrapping_add(0x20000));
        let initial = dump_initial(ctx, &wasm, &dump, None, dl)?;
        let stubs = if allow_imports {
            make_stubs(&meta)
        } else {
            Vec::new()
        };
        let faddr = u32::from_str_radix(tag, 16).map_err(|e| e.to_string())?;
        let safe = safe_args || allow_imports;
        let (cases, native, tries) = collect_cases(
            &mut rng,
            cases_n,
            cases_n * 8,
            |r| gen_generic(r, esp0, scratch, sentinel, safe),
            |c| native_run(&initial, 0, mem_bytes, faddr, sentinel, c, &stubs),
        );
        if cases.is_empty() {
            continue;
        }
        let cp = ctx.work.join(format!("gen_{tag}_cases.json"));
        let op = ctx.work.join(format!("gen_{tag}_out.json"));
        let (valid, mt, mm) =
            run_batch(ctx, &wasm, &cp, &op, &cases, &native, true)?;
        if !valid {
            any_error = true;
            continue;
        }
        tested += 1;
        total_cases += mt + mm;
        total_match += mt;
        total_mm += mm;
        total_skip += (tries as u64).saturating_sub(cases.len() as u64);
        if mt > 0 && mm == 0 {
            all_match += 1;
        }
    }
    let pass = total_mm == 0
        && tested >= suite.i("min_functions", 1) as u64
        && all_match == tested
        && !any_error;
    Ok(json!({"elf": ps(&elf_path), "fde_count": scan["fde_count"],
        "scan_supported_functions": scan["supported_functions"],
            "functions_tested": tested,
        "functions_all_match": all_match, "cases": total_cases, "matches":
            total_match,
        "mismatches": total_mm, "skipped_native_error": total_skip, "pass":
            pass}))
}
fn build_atomic_fixture(
    ctx: &Ctx,
) -> Result<(PathBuf, Vec<(String, String)>, Elf32), String> {
    let asm = ctx.work.join("atomic_fixture.s");
    em(fs::write(&asm, AF))?;
    let so = compile_asm(ctx, &asm, "atomic_fixture")?;
    let elf = em(Elf32::parse(&rd(&so)?))?;
    let specs = AF
        .lines()
        .filter_map(|l| l.strip_prefix(".globl "))
        .map(|n| (n.to_string(), String::new()))
        .collect();
    Ok((so, specs, elf))
}
fn elf_syms(elf: &Elf32) -> BTreeMap<String, (u32, u32)> {
    let mut m = BTreeMap::new();
    for s in &elf.symbols {
        if !s.name.is_empty() {
            m.insert(s.name.clone(), (s.value, s.size));
        }
    }
    m
}
fn atomic_case(rng: &mut Rng, esp0: u32, sentinel: u32, base: u32) -> Case {
    let sp = [
        0u32, 1, 2, 3, 0x7f, 0x80, 0xff, 0xffff, 0x7fffffff, 0x80000000,
        0xffffffff,
    ];
    let mut regs = [0u32; 7];
    for r in &mut regs {
        *r = if rng.next_u32() % 4 == 0 {
            sp[(rng.next_u32() as usize) % sp.len()]
        } else {
            rng.next_u32()
        };
    }
    let words = (0..4).map(|_| rng.next_u32()).collect();
    let xmm = rand_xmm(rng);
    let watch = vec![base, base + 4, base + 8, base + 12];
    Case {
        regs,
        esp: esp0,
        eflags: rng.next_u32() & FLAG_MASK,
        xmm,
        patches: vec![(esp0, vec![sentinel]), (base, words)],
        watch,
        gs_base: None,
        fs_base: None,
    }
}
fn test_one(
    ctx: &Ctx,
    elf: &Elf32,
    so: &Path,
    func: &str,
    addr: &BTreeMap<String, (u32, u32)>,
    work: &Path,
    rng: &mut Rng,
    cases_n: usize,
    kind: &str,
    extra: &[String],
    tag_prefix: &str,
) -> Result<Option<(u64, u64)>, String> {
    let (func_addr, _) =
        *addr.get(func).ok_or_else(|| format!("symbol {func}"))?;
    let base = work.join(format!("{tag_prefix}_{func}"));
    let (meta, wasm) = lift_one(ctx, so, func, &base, 64, extra)?;
    if !traps_ok(&meta) {
        return Ok(None);
    }
    let mem_bytes = meta["memory_pages"].as_u64().unwrap_or(64) as u32 * 65536;
    let (esp0, sentinel) = if kind == "tls" {
        (0x8000u32, 0x9000u32)
    } else {
        (
            mem_bytes.wrapping_sub(0x2000) & !3,
            mem_bytes.wrapping_sub(0x1000),
        )
    };
    let tls_tp = if kind == "tls" {
        Some(0x200000u32)
    } else {
        None
    };
    let tp_off = meta
        .get("tls")
        .and_then(|t| t.get("tp_offset"))
        .and_then(|v| v.as_i64())
        .map(|x| x as i32);
    if kind == "tls" && tp_off.is_none() {
        return Ok(None);
    }
    let th = meta
        .get("tls")
        .and_then(|t| t.get("tdata_hex"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let td: Vec<u8> = (0..th.len())
        .step_by(2)
        .filter_map(|i| u8::from_str_radix(th.get(i..i + 2)?, 16).ok())
        .collect();
    let image_end = align_up(elf.image_end, 0x1000);
    let ilen = mem_bytes.min(image_end.wrapping_add(0x20000).max(0x4000));
    let dpath = work.join(format!("{tag_prefix}_{func}.mem"));
    let initial = dump_initial(ctx, &wasm, &dpath, None, ilen)?;
    let mut ninit = initial.clone();
    if func.starts_with("a_neg") {
        for i in func_addr as usize..ninit.len().min(func_addr as usize + 4) {
            if ninit[i] == 0xf0 {
                ninit[i] = 0x3e;
                break;
            }
        }
    }
    let tb0 = addr.get("t32").map(|x| x.0).unwrap_or(0);
    let (cases, native, _) = collect_cases(
        rng,
        cases_n,
        cases_n * 6,
        |rng| {
            if kind == "atomic" {
                let tb = if func.contains("cmpxchg8b") {
                    addr.get("t64").map(|x| x.0).unwrap_or(tb0)
                } else if func.contains("16") {
                    addr.get("t16").map(|x| x.0).unwrap_or(tb0)
                } else if func.contains("8") {
                    addr.get("t8").map(|x| x.0).unwrap_or(tb0)
                } else {
                    tb0
                };
                atomic_case(rng, esp0, sentinel, tb)
            } else {
                let tp = tls_tp.unwrap_or(0);
                let mut regs = [0u32; 7];
                for r in &mut regs {
                    *r = rng.next_u32();
                }
                let mut tdv = Vec::new();
                for i in 0..4 {
                    let o = i * 4;
                    tdv.push(if o + 4 <= td.len() {
                        u32::from_le_bytes(td[o..o + 4].try_into().unwrap())
                    } else {
                        0
                    });
                }
                let stack_arg = rng.next_u32();
                let tpb = tp.wrapping_add(tp_off.unwrap_or(-8) as u32);
                Case {
                    regs,
                    esp: esp0,
                    eflags: rng.next_u32() & FLAG_MASK,
                    xmm: vec![[0; 4]; 8],
                    patches: vec![
                        (esp0, vec![sentinel]),
                        (esp0 + 4, vec![stack_arg]),
                        (tpb, tdv),
                        (tp, vec![rng.next_u32()]),
                    ],
                    watch: vec![tpb, tpb + 4, tp],
                    gs_base: Some(tp),
                    fs_base: Some(tp),
                }
            }
        },
        |c| native_run(&ninit, 0, mem_bytes, func_addr, sentinel, c, &[]),
    );
    if cases.is_empty() {
        return Ok(None);
    }
    let cp = work.join(format!("{tag_prefix}_{func}_cases.json"));
    let op = work.join(format!("{tag_prefix}_{func}_out.json"));
    let (valid, mt, mm) =
        run_batch(ctx, &wasm, &cp, &op, &cases, &native, false)?;
    if !valid {
        return Ok(None);
    }
    Ok(Some((mt, mm)))
}
pub fn diff_atomics_tls(
    ctx: &Ctx,
    suite: &toml::Value,
) -> Result<Value, String> {
    let cases_n = suite.i("cases", 4) as usize;
    let mut rng = Rng::new(suite.i("seed", 20261227) as u64);
    let (atomic_so, specs, atomic_elf) = build_atomic_fixture(ctx)?;
    let syms = elf_syms(&atomic_elf);
    let work = ctx.work.join("atomics");
    let (mut tested, mut all_match, mut total_cases, mut total_mm, mut all_ok) =
        (0u64, 0u64, 0u64, 0u64, true);
    for (name, _) in &specs {
        tested += 1;
        let r = test_one(
            ctx,
            &atomic_elf,
            &atomic_so,
            name,
            &syms,
            &work,
            &mut rng,
            cases_n,
            "atomic",
            &[],
            "atomic",
        )?;
        if let Some((mt, mm)) = r {
            total_cases += mt + mm;
            total_mm += mm;
            if mt > 0 && mm == 0 {
                all_match += 1;
            }
        } else {
            all_ok = false;
        }
    }
    let tls_c = ctx
        .path(suite.s("tls_fixture", "lifter/verify/fixtures/tls_fixture.c"));
    let tls_so = ctx.work.join("tls_fixture.so");
    let flags = [
        "-m32",
        "-fPIC",
        "-ftls-model=initial-exec",
        "-O2",
        "-ffreestanding",
        "-nostdlib",
        "-shared",
    ];
    gcc(ctx, &flags, &tls_c, &tls_so)?;
    let tls_elf = em(Elf32::parse(&rd(&tls_so)?))?;
    let tsyms = elf_syms(&tls_elf);
    let textra = av!["--tls-layout"];
    let (tm, _) = lift_one(
        ctx,
        &tls_so,
        "test_le",
        &ctx.work.join("tls_meta"),
        64,
        &textra,
    )?;
    let tls_ok = tm
        .get("tls")
        .map(|t| {
            t["tdata_hex"].as_str() == Some("78563412")
                && t["tp_offset"].as_i64() == Some(-8)
                && t["tbss_size"].as_u64() == Some(4)
        })
        .unwrap_or(false);
    for f in ["test_le", "test_ie", "set_ie", "test_tcb", "test_fs"] {
        if !tsyms.contains_key(f) {
            continue;
        }
        tested += 1;
        let r = test_one(
            ctx, &tls_elf, &tls_so, f, &tsyms, &work, &mut rng, cases_n, "tls",
            &textra, "tls",
        )?;
        if let Some((mt, mm)) = r {
            total_cases += mt + mm;
            total_mm += mm;
            if mt > 0 && mm == 0 {
                all_match += 1;
            }
        } else {
            all_ok = false;
        }
    }
    let mut tls_reloc = Value::Null;
    let tier = ctx.path(suite.s(
        "real_elf",
        "vendor/depots/661/27196539/bin/linux32/libtier0.so",
    ));
    if tier.exists() {
        let (m, _) = lift_one(
            ctx,
            &tier,
            "0x1b9e0",
            &ctx.work.join("tier_tls_reloc"),
            64,
            &[],
        )?;
        let resolved = m["unresolved"]
            .as_array()
            .map(|a| a.is_empty())
            .unwrap_or(false)
            && m["tls"].is_object();
        tls_reloc = json!({"all_tls_resolved": resolved});
    }
    let pass = total_mm == 0
        && all_ok
        && all_match == tested
        && tls_ok
        && total_cases >= suite.i("min_cases", 1) as u64;
    Ok(
        json!({"functions_tested": tested, "functions_all_match": all_match,
        "cases": total_cases, "mismatches": total_mm, "tls_metadata_ok": tls_ok,
        "tls_reloc_libtier0": tls_reloc, "pass": pass}),
    )
}
pub fn diff_load_base(ctx: &Ctx, suite: &toml::Value) -> Result<Value, String> {
    let cases_n = suite.i("cases", 3) as usize;
    let base = suite.u("base", 0x10000000);
    let mut rng = Rng::new(suite.i("seed", 20261227) as u64);
    let lb_c =
        ctx.path(suite.s("fixture_c", "lifter/verify/fixtures/load_base.c"));
    let lb_s = ctx
        .path(suite.s("fixture_s", "lifter/verify/fixtures/load_base_abs.s"));
    let (c_o, s_o, so) = (
        ctx.work.join("load_base_c.o"),
        ctx.work.join("load_base_s.o"),
        ctx.work.join("load_base.so"),
    );
    let flags = [
        "-m32",
        "-fPIC",
        "-O2",
        "-ffreestanding",
        "-nostdlib",
        "-fno-stack-protector",
        "-c",
    ];
    gcc(ctx, &flags, &lb_c, &c_o)?;
    ctx.run(
        "as",
        &av!["--32", lb_s.display(), "-o", s_o.display()],
        None,
    )?;
    link_so(ctx, &[&c_o, &s_o], &so)?;
    let elf = em(Elf32::parse(&rd(&so)?))?;
    let syms = elf_syms(&elf);
    let (mut cases, mut mismatches, mut errors, mut all_match) =
        (0u64, 0u64, 0u64, 0u64);
    for spec in suite
        .get("fixture_functions")
        .and_then(|v| v.as_array())
        .into_iter()
        .flatten()
    {
        let name = spec.s("name", "");
        let psym = spec.get("patch_symbol").and_then(|v| v.as_str());
        let sargs = spec.ul("stack_args").unwrap_or_default();
        let addr = syms.get(name).map(|x| x.0).unwrap_or(0);
        let paddr = psym.and_then(|s| syms.get(s).map(|x| x.0));
        for b in [0u32, base] {
            let r = test_load_base(
                ctx, &so, &elf, name, addr, paddr, &sargs, b, cases_n,
                &mut rng, false,
            )?;
            match r {
                Some((mt, mm)) => {
                    cases += mt + mm;
                    mismatches += mm;
                    if mt > 0 && mm == 0 {
                        all_match += 1;
                    }
                }
                None => errors += 1,
            }
        }
    }
    let tier = ctx.path(suite.s(
        "real_elf",
        "vendor/depots/661/27196539/bin/linux32/libtier0.so",
    ));
    if tier.exists() {
        let telf = em(Elf32::parse(&rd(&tier)?))?;
        let tsyms = elf_syms(&telf);
        for spec in suite
            .get("tier_functions")
            .and_then(|v| v.as_array())
            .into_iter()
            .flatten()
        {
            let name = spec.s("name", "");
            let patch = spec
                .get("patch")
                .and_then(|v| v.as_integer())
                .map(|n| n as u32);
            let sargs = spec.ul("stack_args").unwrap_or_default();
            let addr = tsyms
                .get(name)
                .map(|x| x.0)
                .or_else(|| parse_u32_str(name).ok())
                .unwrap_or(0);
            for b in [0u32, base] {
                let r = test_load_base(
                    ctx, &tier, &telf, name, addr, patch, &sargs, b, cases_n,
                    &mut rng, true,
                )?;
                match r {
                    Some((mt, mm)) => {
                        cases += mt + mm;
                        mismatches += mm;
                        if mt > 0 && mm == 0 {
                            all_match += 1;
                        }
                    }
                    None => errors += 1,
                }
            }
        }
    }
    let pass = mismatches == 0 && errors == 0 && cases > 0;
    Ok(
        json!({"load_base_test": format!("{base:#x}"), "cases": cases,
        "mismatches": mismatches, "functions_all_match": all_match, "pass":
            pass}),
    )
}
fn test_load_base(
    ctx: &Ctx,
    so: &Path,
    elf: &Elf32,
    name: &str,
    addr: u32,
    patch_addr: Option<u32>,
    sargs: &[u32],
    base: u32,
    cases_n: usize,
    rng: &mut Rng,
    tier_imports: bool,
) -> Result<Option<(u64, u64)>, String> {
    let tag = format!("lb_{}_{:x}", name.replace("0x", "addr"), base);
    let base_path = ctx.work.join("load_base").join(&tag);
    let extra = av!["--load-base", format!("{base:#x}")];
    let Ok((meta, wasm)) = lift_one(ctx, so, name, &base_path, 64, &extra)
    else {
        return Ok(None);
    };
    if !traps_ok(&meta) || meta["loadBase"].as_u64() != Some(base as u64) {
        return Ok(None);
    }
    let mem_bytes = meta["memory_pages"].as_u64().unwrap_or(64) as u32 * 65536;
    let img_end = meta["image_end"]
        .as_str()
        .and_then(|s| parse_u32_str(s).ok())
        .unwrap_or(elf.image_end);
    let avail = mem_bytes.saturating_sub(base);
    let want = align_up(
        img_end.max(0x20000).wrapping_add(0x20000).max(0x20000),
        0x1000,
    );
    let dlen = avail.min(want) & !0xfff;
    let esp0 = (base.wrapping_add(dlen).wrapping_sub(0x4000)) & !3;
    let sentinel = base.wrapping_add(dlen).wrapping_sub(0x1000) & !3;
    if dlen <= 0x8000 || esp0 <= base + 0x2000 {
        return Ok(None);
    }
    let dump = ctx.work.join("load_base").join(format!("{tag}.mem"));
    let initial = dump_initial(ctx, &wasm, &dump, Some(base), dlen)?;
    let mut stubs = Vec::new();
    if tier_imports {
        for im in meta["imports"].as_array().into_iter().flatten() {
            let a = im["stub"]
                .as_str()
                .and_then(|s| parse_u32_str(s).ok())
                .unwrap_or(0);
            stubs.push((a, vec![0xb8, 0, 0, 0, 0, 0xc3]));
        }
    }
    let pool: Vec<u32> = if sargs.is_empty() {
        vec![0, 1, 2, 0x7ffffff0, 0xffffffff]
    } else {
        sargs.to_vec()
    };
    let (cases, native, _) = collect_cases(
        rng,
        cases_n,
        cases_n * 8,
        |rng| {
            let arg = pool[(rng.next_u32() as usize) % pool.len()];
            let mut regs = [0u32; 7];
            for r in &mut regs {
                *r = if rng.next_u32() % 4 == 0 {
                    [0u32, 1, 2, 0xffffffff][(rng.next_u32() as usize) % 4]
                } else {
                    rng.next_u32()
                };
            }
            let mut patches =
                vec![(esp0, vec![sentinel]), (esp0 + 4, vec![arg])];
            if tier_imports {
                let sw: Vec<u32> = (0..16)
                    .map(|i| base.wrapping_add(0x72000 + i * 0x100))
                    .collect();
                patches.push((esp0 + 4, sw));
            }
            let mut watch = Vec::new();
            if let Some(pa) = patch_addr {
                let paddr = base.wrapping_add(pa);
                patches.push((paddr, (0..4).map(|_| rng.next_u32()).collect()));
                watch.extend([paddr, paddr + 4, paddr + 8, paddr + 12]);
            }
            Case {
                regs,
                esp: esp0,
                eflags: rng.next_u32() & FLAG_MASK,
                xmm: vec![[0; 4]; 8],
                patches,
                watch,
                gs_base: None,
                fs_base: None,
            }
        },
        |c| {
            native_run(
                &initial,
                base,
                initial.len() as u32,
                base.wrapping_add(addr),
                sentinel,
                c,
                &stubs,
            )
        },
    );
    if cases.is_empty() {
        return Ok(None);
    }
    let cp = ctx.work.join("load_base").join(format!("{tag}_cases.json"));
    let op = ctx.work.join("load_base").join(format!("{tag}_out.json"));
    let (valid, mt, mm) =
        run_batch(ctx, &wasm, &cp, &op, &cases, &native, false)?;
    if !valid {
        return Ok(None);
    }
    Ok(Some((mt, mm)))
}
