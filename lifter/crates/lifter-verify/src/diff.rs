use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::rc::Rc;

use lifter_core::elf::Elf32;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use unicorn_engine::Unicorn;
use unicorn_engine::unicorn_const::{Arch, HookType, Mode, Prot};
use unicorn_engine_sys::RegisterX86;

use crate::util::{Ctx, align_up, lift_one, parse_u32_str, scan_elf};

const FLAG_MASK: u32 = 0x8d5;
const REG_NAMES: [&str; 7] = ["eax", "ecx", "edx", "ebx", "ebp", "esi", "edi"];

#[derive(Clone, Serialize, Deserialize)]
struct Case {
    regs: [u32; 7],
    esp: u32,
    eflags: u32,
    xmm: Vec<[u32; 4]>,
    patches: Vec<(u32, Vec<u32>)>,
    #[serde(default)]
    watch: Vec<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    gs_base: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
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
            state: seed.wrapping_mul(0x9e3779b97f4a7c15) ^ 0x1234_5678_9abc_def0,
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

fn xmm_regs() -> [RegisterX86; 8] {
    [
        RegisterX86::XMM0,
        RegisterX86::XMM1,
        RegisterX86::XMM2,
        RegisterX86::XMM3,
        RegisterX86::XMM4,
        RegisterX86::XMM5,
        RegisterX86::XMM6,
        RegisterX86::XMM7,
    ]
}
fn gpr_regs() -> [RegisterX86; 7] {
    [
        RegisterX86::EAX,
        RegisterX86::ECX,
        RegisterX86::EDX,
        RegisterX86::EBX,
        RegisterX86::EBP,
        RegisterX86::ESI,
        RegisterX86::EDI,
    ]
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
    let mut uc =
        Unicorn::new(Arch::X86, Mode::MODE_32).map_err(|e| format!("unicorn init: {e}"))?;
    uc.mem_map(map_base as u64, map_len as u64, Prot::ALL)
        .map_err(|e| format!("mem_map {map_base:#x}/{map_len:#x}: {e}"))?;
    uc.mem_write(map_base as u64, initial)
        .map_err(|e| format!("mem_write image: {e}"))?;
    for (a, b) in stubs {
        uc.mem_write(*a as u64, b)
            .map_err(|e| format!("mem_write stub {a:#x}: {e}"))?;
    }
    for (addr, words) in &case.patches {
        let mut b = Vec::with_capacity(words.len() * 4);
        for w in words {
            b.extend_from_slice(&w.to_le_bytes());
        }
        uc.mem_write(*addr as u64, &b)
            .map_err(|e| format!("mem_write patch {addr:#x}: {e}"))?;
    }
    for (i, r) in gpr_regs().iter().enumerate() {
        uc.reg_write(*r, case.regs[i] as u64)
            .map_err(|e| format!("reg_write gpr: {e}"))?;
    }
    uc.reg_write(RegisterX86::ESP, case.esp as u64)
        .map_err(|e| format!("reg_write esp: {e}"))?;
    uc.reg_write(RegisterX86::EFLAGS, ((case.eflags & FLAG_MASK) | 2) as u64)
        .map_err(|e| format!("reg_write eflags: {e}"))?;
    if let Some(gs) = case.gs_base {
        let fs = case.fs_base.unwrap_or(0);
        if gs != 0 || fs != 0 {
            fn gdt_entry(base: u32, limit: u32, access: u8) -> u64 {
                ((limit & 0xffff) as u64)
                    | (((base & 0xffff) as u64) << 16)
                    | ((((base >> 16) & 0xff) as u64) << 32)
                    | ((access as u64) << 40)
                    | (0xcfu64 << 48)
                    | ((((base >> 24) & 0xff) as u64) << 56)
            }
            let gdt_addr = (map_base.wrapping_add(map_len).wrapping_sub(0x8000)) & !7;
            let mut gdt = vec![0u8; 8];
            gdt.extend_from_slice(&gdt_entry(gs, 0xfffff, 0x92).to_le_bytes());
            gdt.extend_from_slice(&gdt_entry(fs, 0xfffff, 0x92).to_le_bytes());
            uc.mem_write(gdt_addr as u64, &gdt)
                .map_err(|e| format!("gdt write: {e}"))?;
            let mut mmr = [0u8; 24];
            mmr[8..16].copy_from_slice(&(gdt_addr as u64).to_le_bytes());
            mmr[16..20].copy_from_slice(&0x40u32.to_le_bytes());
            uc.reg_write_long(RegisterX86::GDTR, &mmr)
                .map_err(|e| format!("gdtr: {e}"))?;
            uc.reg_write(RegisterX86::GS, 8)
                .map_err(|e| format!("gs: {e}"))?;
            uc.reg_write(RegisterX86::FS, 16)
                .map_err(|e| format!("fs: {e}"))?;
        }
    }
    for (i, r) in xmm_regs().iter().enumerate() {
        let w = &case.xmm[i];
        let mut b = Vec::with_capacity(16);
        for x in w {
            b.extend_from_slice(&x.to_le_bytes());
        }
        uc.reg_write_long(*r, &b)
            .map_err(|e| format!("xmm write: {e}"))?;
    }
    let writes = Rc::new(RefCell::new(BTreeSet::<u32>::new()));
    let w2 = writes.clone();
    uc.add_mem_hook(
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
    )
    .map_err(|e| format!("hook: {e}"))?;
    let res = uc.emu_start(func_addr as u64, sentinel as u64, 2_000_000, 300_000);
    if let Err(e) = res {
        return Err(format!("unicorn emu: {e}"));
    }
    let eip = uc
        .reg_read(RegisterX86::EIP)
        .map_err(|e| format!("eip: {e}"))? as u32;
    if eip != sentinel {
        return Err(format!("not at sentinel eip={eip:#x}"));
    }
    let mut regs = [0u32; 7];
    for (i, r) in gpr_regs().iter().enumerate() {
        regs[i] = uc.reg_read(*r).map_err(|e| format!("reg read: {e}"))? as u32;
    }
    let esp = uc
        .reg_read(RegisterX86::ESP)
        .map_err(|e| format!("esp: {e}"))? as u32;
    let eflags = (uc
        .reg_read(RegisterX86::EFLAGS)
        .map_err(|e| format!("eflags: {e}"))? as u32)
        & FLAG_MASK;
    let mut xmm = Vec::new();
    for r in xmm_regs() {
        let b = uc.reg_read_long(r).map_err(|e| format!("xmm read: {e}"))?;
        let mut words = [0u32; 4];
        for k in 0..4 {
            let off = k * 4;
            if off + 4 <= b.len() {
                words[k] = u32::from_le_bytes(b[off..off + 4].try_into().unwrap());
            }
        }
        xmm.push(words);
    }
    let mut watch_set: BTreeSet<u32> = writes.borrow().clone();
    watch_set.extend(case.watch.iter().copied());
    let watch: Vec<u32> = watch_set.into_iter().collect();
    let mut mem = Vec::with_capacity(watch.len());
    for a in &watch {
        let mut b = [0u8; 4];
        match uc.mem_read(*a as u64, &mut b) {
            Ok(()) => mem.push(Some(u32::from_le_bytes(b))),
            Err(_) => mem.push(None),
        }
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

fn compare_case(native: &NativeOut, wasm: &Value, compare_xmm: bool) -> Option<String> {
    if let Some(t) = wasm.get("trap") {
        return Some(format!("wasm trap: {t}"));
    }
    let mut diffs = Vec::new();
    if let Some(wr) = wasm.get("regs").and_then(|v| v.as_array()) {
        for i in 0..7 {
            let w = wr.get(i).and_then(|x| x.as_u64()).unwrap_or(0) as u32;
            if native.regs[i] != w {
                diffs.push(format!(
                    "{}: native={:#x} wasm={:#x}",
                    REG_NAMES[i], native.regs[i], w
                ));
            }
        }
    } else {
        diffs.push("missing wasm regs".into());
    }
    let wesp = wasm.get("esp").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    if native.esp != wesp {
        diffs.push(format!("esp: native={:#x} wasm={:#x}", native.esp, wesp));
    }
    let wef = wasm.get("eflags").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    if native.eflags != wef {
        diffs.push(format!(
            "eflags: native={:#x} wasm={:#x}",
            native.eflags, wef
        ));
    }
    if compare_xmm {
        if let Some(wa) = wasm.get("xmm").and_then(|v| v.as_array()) {
            for i in 0..8 {
                let wv: Vec<u32> = wa
                    .get(i)
                    .and_then(|x| x.as_array())
                    .map(|a| a.iter().map(|v| v.as_u64().unwrap_or(0) as u32).collect())
                    .unwrap_or_default();
                if native.xmm[i].as_slice() != wv.as_slice() {
                    diffs.push(format!("xmm{i}: native={:?} wasm={:?}", native.xmm[i], wv));
                    break;
                }
            }
        }
    }
    if let Some(wm) = wasm.get("mem").and_then(|v| v.as_array()) {
        for i in 0..native.mem.len() {
            let w = wm.get(i).and_then(|x| x.as_u64()).map(|x| x as u32);
            if native.mem[i] != w {
                diffs.push(format!(
                    "mem[{:#x}]: native={:?} wasm={:?}",
                    native.watch[i], native.mem[i], w
                ));
                if diffs.len() > 8 {
                    break;
                }
            }
        }
    } else if !native.mem.is_empty() {
        diffs.push("missing wasm mem".into());
    }
    if diffs.is_empty() {
        None
    } else {
        Some(diffs.join("; "))
    }
}

fn runner_cases_json(cases: &[Case]) -> Value {
    json!({"cases": cases})
}

fn run_wasm_cases(
    ctx: &Ctx,
    wasm: &Path,
    cases_path: &Path,
    out_path: &Path,
    extra: &[String],
) -> Result<Value, String> {
    let runner = ctx.path("lifter/verify/run_wasm.mjs");
    let mut args = vec![
        runner.display().to_string(),
        wasm.display().to_string(),
        cases_path.display().to_string(),
        out_path.display().to_string(),
    ];
    args.extend(extra.iter().cloned());
    ctx.run("node", &args, None)?;
    let text = fs::read_to_string(out_path).map_err(|e| format!("read wasm output: {e}"))?;
    serde_json::from_str(&text).map_err(|e| format!("wasm output json: {e}"))
}

fn dump_initial(
    ctx: &Ctx,
    wasm: &Path,
    dump_path: &Path,
    dump_offset: Option<u32>,
    dump_len: u32,
) -> Result<Vec<u8>, String> {
    let empty_cases = ctx.work.join("empty_cases.json");
    fs::write(&empty_cases, "{\"cases\":[]}").map_err(|e| format!("write empty cases: {e}"))?;
    let out = ctx.work.join("empty_out.json");
    let mut extra = vec![
        "--dump-mem".to_string(),
        dump_path.display().to_string(),
        dump_len.to_string(),
    ];
    if let Some(o) = dump_offset {
        extra.extend(["--dump-mem-offset".to_string(), o.to_string()]);
    }
    let _ = run_wasm_cases(ctx, wasm, &empty_cases, &out, &extra)?;
    fs::read(dump_path).map_err(|e| format!("read dump: {e}"))
}

fn make_stubs(meta: &Value) -> Vec<(u32, Vec<u8>)> {
    const MEMCPY: &[u8] = &[
        0x51, 0x56, 0x57, 0x8b, 0x7c, 0x24, 0x10, 0x8b, 0x74, 0x24, 0x14, 0x8b, 0x4c, 0x24, 0x18,
        0x89, 0xf8, 0xfc, 0xf3, 0xa4, 0x5f, 0x5e, 0x59, 0xc3,
    ];
    const MEMSET: &[u8] = &[
        0x51, 0x57, 0x52, 0x8b, 0x7c, 0x24, 0x10, 0x0f, 0xb6, 0x44, 0x24, 0x14, 0x8b, 0x4c, 0x24,
        0x18, 0x89, 0xfa, 0xf3, 0xaa, 0x89, 0xd0, 0x5a, 0x5f, 0x59, 0xc3,
    ];
    const DEFAULT: &[u8] = &[0xb8, 0, 0, 0, 0, 0xc3];
    let mut out = Vec::new();
    if let Some(arr) = meta.get("imports").and_then(|v| v.as_array()) {
        for im in arr {
            let addr = im
                .get("stub")
                .and_then(|v| v.as_str())
                .and_then(|s| parse_u32_str(s).ok())
                .unwrap_or(0);
            let name = im.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let bytes = if name == "memcpy" || name == "memmove" {
                MEMCPY
            } else if name == "memset" {
                MEMSET
            } else {
                DEFAULT
            };
            out.push((addr, bytes.to_vec()));
        }
    }
    out
}

fn val_special(rng: &mut Rng, safe: bool, scratch: u32) -> u32 {
    let specials = [
        0u32, 1, 2, 3, 4, 5, 7, 0x7f, 0x80, 0x81, 0xff, 0x100, 0x7fff, 0x8000, 0xffff, 0x7fffffff,
        0x80000000, 0xffffffff, 0xfffffffe,
    ];
    let r = rng.next_u32();
    if safe {
        if r % 100 < 50 {
            return scratch.wrapping_add(rng.range(0xe00));
        }
        if r % 100 < 94 {
            return rng.range(0x200);
        }
        return [0u32, 1, 2, 0xff, 0x100, 0x7fffffff, 0xffffffff][(rng.next_u32() as usize) % 7];
    }
    if r % 100 < 35 {
        return scratch.wrapping_add(rng.range(0xe00));
    }
    if r % 100 < 80 {
        return rng.range(0x400000);
    }
    if r % 100 < 92 {
        return specials[(rng.next_u32() as usize) % specials.len()];
    }
    rng.next_u32()
}

fn gen_generic_case(
    rng: &mut Rng,
    mem_bytes: u32,
    esp0: u32,
    scratch: u32,
    sentinel: u32,
    safe: bool,
) -> Case {
    let _ = mem_bytes;
    let mut regs = [0u32; 7];
    for i in 0..7 {
        regs[i] = val_special(rng, safe, scratch);
    }
    let mut args = [0u32; 16];
    for i in 0..16 {
        args[i] = val_special(rng, safe, scratch);
    }
    let mut scratch_words = Vec::with_capacity(1024);
    for _ in 0..1024 {
        scratch_words.push(val_special(rng, safe, scratch));
    }
    let mut patches = vec![
        (esp0, vec![sentinel]),
        (esp0.wrapping_add(4), args.to_vec()),
        (scratch, scratch_words),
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
    let mut base_watch = Vec::new();
    let mut a = esp0.wrapping_sub(0x200);
    while a < esp0.wrapping_add(0x200) {
        base_watch.push(a);
        a = a.wrapping_add(4);
    }
    let mut a = scratch;
    while a < scratch.wrapping_add(0x1000) {
        base_watch.push(a);
        a = a.wrapping_add(4);
    }
    let mut xmm = Vec::new();
    for _ in 0..8 {
        let mut w = [0u32; 4];
        for k in 0..4 {
            w[k] = rng.next_u32();
        }
        xmm.push(w);
    }
    Case {
        regs,
        esp: esp0,
        eflags: rng.next_u32() & FLAG_MASK,
        xmm,
        patches,
        watch: base_watch,
        gs_base: None,
        fs_base: None,
    }
}

fn select_candidates(scan: &Value, rng: &mut Rng, limit: usize) -> Vec<Value> {
    let mut cats: BTreeMap<&str, Vec<Value>> = BTreeMap::new();
    for k in ["sse", "jcc", "calls", "int"] {
        cats.insert(k, Vec::new());
    }
    if let Some(funcs) = scan.get("funcs").and_then(|v| v.as_array()) {
        for f in funcs {
            let traps = f["traps"].as_u64().unwrap_or(1);
            let size = f["size"].as_u64().unwrap_or(0);
            if traps != 0 || size < 12 || size > 1600 || f["indirect"].as_u64().unwrap_or(0) != 0 {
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
            if let Some(v) = cats.get_mut(k) {
                if let Some(f) = v.pop() {
                    out.push(f);
                }
            }
        }
    }
    out
}

pub fn diff_generic(ctx: &Ctx, suite: &toml::Value) -> Result<Value, String> {
    let elf_path = ctx.path(
        suite
            .get("elf")
            .and_then(|v| v.as_str())
            .ok_or("elf missing")?,
    );
    let cases_n = suite.get("cases").and_then(|v| v.as_integer()).unwrap_or(4) as usize;
    let seed = suite.get("seed").and_then(|v| v.as_integer()).unwrap_or(1) as u64;
    let num_funcs = suite
        .get("num_funcs")
        .and_then(|v| v.as_integer())
        .unwrap_or(16) as usize;
    let max_try = suite
        .get("max_try")
        .and_then(|v| v.as_integer())
        .unwrap_or(200) as usize;
    let allow_imports = suite
        .get("allow_imports")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let safe_args = suite
        .get("safe_args")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let has_addrs = suite.get("addrs").is_some();
    let addrs: Option<Vec<String>> = suite.get("addrs").and_then(|v| v.as_array()).map(|a| {
        a.iter()
            .filter_map(|x| x.as_str().map(|s| s.to_string()))
            .collect()
    });
    let bytes = fs::read(&elf_path).map_err(|e| format!("elf read: {e}"))?;
    let elf = Elf32::parse(&bytes).map_err(|e| format!("elf: {e}"))?;
    let (scan, _) = scan_elf(ctx, &elf_path)?;
    let mut rng = Rng::new(seed);
    let candidates: Vec<Value> = if let Some(addrs) = addrs {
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
    let mut results = Vec::new();
    let mut total_cases = 0u64;
    let mut total_match = 0u64;
    let mut total_mismatch = 0u64;
    let mut total_skip = 0u64;
    let mut selected = Vec::new();
    for cand in candidates {
        if selected.len() >= num_funcs {
            break;
        }
        let addr_str = cand["start"].as_str().unwrap_or("").to_string();
        let base = ctx
            .work
            .join(format!("gen_{}", addr_str.trim_start_matches("0x")));
        let Ok((meta, wasm)) = lift_one(ctx, &elf_path, &addr_str, &base, 64, &[]) else {
            continue;
        };
        if meta["traps"]
            .as_array()
            .map(|a| !a.is_empty())
            .unwrap_or(false)
        {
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
        let mem_pages = meta["memory_pages"].as_u64().unwrap_or(64) as u32;
        let mem_bytes = mem_pages * 65536;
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
        let dump_path = ctx.work.join(format!("gen_{tag}.mem"));
        let dump_len = mem_bytes.min(image_end.wrapping_add(0x20000));
        let initial = dump_initial(ctx, &wasm, &dump_path, None, dump_len)?;
        let stubs = if allow_imports {
            make_stubs(&meta)
        } else {
            Vec::new()
        };
        let func_addr = u32::from_str_radix(tag, 16).map_err(|e| format!("addr: {e}"))?;
        let mut native_cases = Vec::new();
        let mut wasm_cases: Vec<Case> = Vec::new();
        let mut attempts = 0usize;
        while wasm_cases.len() < cases_n && attempts < cases_n * 8 {
            attempts += 1;
            let mut c = gen_generic_case(
                &mut rng,
                mem_bytes,
                esp0,
                scratch,
                sentinel,
                safe_args || allow_imports,
            );
            match native_run(&initial, 0, mem_bytes, func_addr, sentinel, &c, &stubs) {
                Ok(n) => {
                    c.watch = n.watch.clone();
                    native_cases.push(n);
                    wasm_cases.push(c);
                }
                Err(_) => continue,
            }
        }
        if wasm_cases.is_empty() {
            continue;
        }
        let cases_path = ctx.work.join(format!("gen_{tag}_cases.json"));
        let wasm_out_path = ctx.work.join(format!("gen_{tag}_out.json"));
        fs::write(
            &cases_path,
            serde_json::to_string(&runner_cases_json(&wasm_cases)).unwrap(),
        )
        .map_err(|e| format!("cases write: {e}"))?;
        let actual = run_wasm_cases(ctx, &wasm, &cases_path, &wasm_out_path, &[])?;
        if actual["valid"].as_bool() != Some(true) {
            results.push(json!({"addr": addr_str, "error": "invalid wasm"}));
            continue;
        }
        let mut matches = 0u64;
        let mut mismatches = 0u64;
        let mut first = None;
        if let Some(arr) = actual["cases"].as_array() {
            for (i, (n, w)) in native_cases.iter().zip(arr.iter()).enumerate() {
                if let Some(d) = compare_case(n, w, true) {
                    mismatches += 1;
                    if first.is_none() {
                        first = Some(format!("case {i}: {d}"));
                    }
                } else {
                    matches += 1;
                }
            }
        }
        total_cases += matches + mismatches;
        total_match += matches;
        total_mismatch += mismatches;
        total_skip += (attempts as u64).saturating_sub(wasm_cases.len() as u64);
        results.push(json!({"addr": addr_str, "size": cand["size"], "cases": matches+mismatches,
            "matches": matches, "mismatches": mismatches, "first_mismatch": first, "used_imports": meta["used_imports"]}));
    }
    let functions_tested = results
        .iter()
        .filter(|r| r.get("mismatches").is_some())
        .count() as u64;
    let functions_all_match = results
        .iter()
        .filter(|r| r["mismatches"].as_u64() == Some(0) && r["matches"].as_u64().unwrap_or(0) > 0)
        .count() as u64;
    let min_funcs = suite
        .get("min_functions")
        .and_then(|v| v.as_integer())
        .unwrap_or(1) as u64;
    let pass = total_mismatch == 0
        && functions_tested >= min_funcs
        && functions_all_match == functions_tested
        && results.iter().all(|r| r.get("error").is_none());
    Ok(json!({
        "elf": elf_path.display().to_string(),
        "fde_count": scan["fde_count"],
        "scan_supported_functions": scan["supported_functions"],
        "functions_tested": functions_tested,
        "functions_all_match": functions_all_match,
        "cases": total_cases, "matches": total_match, "mismatches": total_mismatch,
        "skipped_native_error": total_skip,
        "results": results,
        "pass": pass,
    }))
}

fn build_atomic_fixture(
    ctx: &Ctx,
    suite: &toml::Value,
) -> Result<(PathBuf, Vec<(String, String)>, Elf32), String> {
    let g = suite.get("generate").ok_or("generate table missing")?;
    let widths: Vec<u32> = g
        .get("widths")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_integer().map(|n| n as u32))
                .collect()
        })
        .unwrap_or_else(|| vec![1, 2, 4]);
    let binary: Vec<String> = g
        .get("binary")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    let unary: Vec<String> = g
        .get("unary")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    let suf = |w: u32| -> &'static str {
        match w {
            1 => "b",
            2 => "w",
            _ => "l",
        }
    };
    let reg = |w: u32| -> &'static str {
        match w {
            1 => "%bl",
            2 => "%bx",
            _ => "%ebx",
        }
    };
    let mut src = vec![".text".to_string()];
    let mut specs: Vec<(String, String)> = Vec::new();
    let mut seen = BTreeSet::new();
    let add_fn = |src: &mut Vec<String>,
                  specs: &mut Vec<(String, String)>,
                  name: &str,
                  insn: &str,
                  seen: &mut BTreeSet<String>| {
        if !seen.insert(name.to_string()) {
            return;
        }
        src.push(format!(".globl {name}"));
        src.push(format!(".type {name},@function"));
        src.push(format!("{name}:"));
        src.push(format!("  {insn}"));
        src.push("  ret".into());
        src.push(format!(".size {name}, .-{name}"));
        specs.push((name.to_string(), insn.to_string()));
    };
    for m in &binary {
        for w in &widths {
            let bits = w * 8;
            add_fn(
                &mut src,
                &mut specs,
                &format!("a_{m}{bits}"),
                &format!("lock {m}{} {}, t{bits}", suf(*w), reg(*w)),
                &mut seen,
            );
        }
    }
    if g.get("high_byte")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
    {
        add_fn(
            &mut src,
            &mut specs,
            "a_add8_hi",
            "lock addb %bh, t8",
            &mut seen,
        );
    }
    if g.get("immediates")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
    {
        add_fn(
            &mut src,
            &mut specs,
            "a_add32_imm",
            "lock addl $0x1234, t32",
            &mut seen,
        );
    }
    for m in &unary {
        for w in &widths {
            let bits = w * 8;
            add_fn(
                &mut src,
                &mut specs,
                &format!("a_{m}{bits}"),
                &format!("lock {m}{} t{bits}", suf(*w)),
                &mut seen,
            );
        }
    }
    for w in &widths {
        let bits = w * 8;
        add_fn(
            &mut src,
            &mut specs,
            &format!("a_xadd{bits}"),
            &format!("lock xadd{} {}, t{bits}", suf(*w), reg(*w)),
            &mut seen,
        );
        add_fn(
            &mut src,
            &mut specs,
            &format!("a_xchg{bits}"),
            &format!("xchg{} {}, t{bits}", suf(*w), reg(*w)),
            &mut seen,
        );
        add_fn(
            &mut src,
            &mut specs,
            &format!("a_xchg_lock{bits}"),
            &format!("lock xchg{} {}, t{bits}", suf(*w), reg(*w)),
            &mut seen,
        );
        add_fn(
            &mut src,
            &mut specs,
            &format!("a_cmpxchg{bits}"),
            &format!("lock cmpxchg{} {}, t{bits}", suf(*w), reg(*w)),
            &mut seen,
        );
    }
    add_fn(
        &mut src,
        &mut specs,
        "a_xchg8_hi",
        "xchgb %bh, t8",
        &mut seen,
    );
    let bit_widths: Vec<u32> = g
        .get("bit_widths")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_integer().map(|n| n as u32))
                .collect()
        })
        .unwrap_or_else(|| vec![2, 4]);
    let bit_ops: Vec<String> = g
        .get("bit_ops")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    for w in &bit_widths {
        let bits = w * 8;
        let breg = if *w == 2 { "%cx" } else { "%ecx" };
        for m in &bit_ops {
            add_fn(
                &mut src,
                &mut specs,
                &format!("a_{m}{bits}_r"),
                &format!("lock {m}{} {}, t{bits}", suf(*w), breg),
                &mut seen,
            );
            let imm = match m.as_str() {
                "bts" => 13,
                "btr" => 5,
                _ => 31,
            };
            let insn = format!("lock {m}{} $", suf(*w)) + &format!("{imm}, t{bits}");
            add_fn(
                &mut src,
                &mut specs,
                &format!("a_{m}{bits}_i"),
                &insn,
                &mut seen,
            );
        }
    }
    add_fn(&mut src, &mut specs, "a_bt32_r", "btl %ecx, t32", &mut seen);
    add_fn(
        &mut src,
        &mut specs,
        "a_cmpxchg8b",
        "lock cmpxchg8b t64",
        &mut seen,
    );
    add_fn(
        &mut src,
        &mut specs,
        "a_cmpxchg8b_nolock",
        "cmpxchg8b t64",
        &mut seen,
    );
    for w in &widths {
        let bits = w * 8;
        let creg = match *w {
            1 => "%cl",
            2 => "%cx",
            _ => "%ecx",
        };
        add_fn(
            &mut src,
            &mut specs,
            &format!("r_xadd{bits}"),
            &format!("xadd{} {}, {creg}", suf(*w), reg(*w)),
            &mut seen,
        );
        add_fn(
            &mut src,
            &mut specs,
            &format!("r_cmpxchg{bits}"),
            &format!("cmpxchg{} {}, {creg}", suf(*w), reg(*w)),
            &mut seen,
        );
    }
    add_fn(
        &mut src,
        &mut specs,
        "r_cmpxchg32_eq",
        "mov $0x12345678, %eax; mov $0x12345678, %ecx; mov $0x9abcdef0, %ebx; cmpxchgl %ebx, %ecx",
        &mut seen,
    );
    add_fn(
        &mut src,
        &mut specs,
        "r_cmpxchg32_ne",
        "mov $0x12345678, %eax; mov $0x11111111, %ecx; mov $0x9abcdef0, %ebx; cmpxchgl %ebx, %ecx",
        &mut seen,
    );
    for w in &bit_widths {
        let bits = w * 8;
        let (b, d) = if *w == 2 {
            ("%bx", "%cx")
        } else {
            ("%ebx", "%ecx")
        };
        add_fn(
            &mut src,
            &mut specs,
            &format!("r_bt{bits}"),
            &format!("bt{} {b}, {d}", suf(*w)),
            &mut seen,
        );
        add_fn(
            &mut src,
            &mut specs,
            &format!("r_bt{bits}_i"),
            &format!("bt{} $13, {d}", suf(*w)),
            &mut seen,
        );
        for m in &bit_ops {
            add_fn(
                &mut src,
                &mut specs,
                &format!("r_{m}{bits}"),
                &format!("{m}{} {b}, {d}", suf(*w)),
                &mut seen,
            );
        }
    }
    if let Some(arr) = g.get("unaligned").and_then(|v| v.as_array()) {
        for u in arr {
            let name = u
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("a_unaligned");
            let insn = u.get("insn").and_then(|v| v.as_str()).unwrap_or("nop");
            add_fn(&mut src, &mut specs, name, insn, &mut seen);
        }
    }
    if let Some(arr) = g.get("fences").and_then(|v| v.as_array()) {
        for f in arr {
            let name = f.get("name").and_then(|v| v.as_str()).unwrap_or("a_fence");
            let insn = f.get("insn").and_then(|v| v.as_str()).unwrap_or("nop");
            add_fn(&mut src, &mut specs, name, insn, &mut seen);
        }
    }
    src.push(".bss".into());
    for (name, size) in [("t8", 8usize), ("t16", 8), ("t32", 16), ("t64", 16)] {
        src.push(".align 8".into());
        src.push(format!("{name}: .space {size}"));
    }
    let asm = ctx.work.join("atomic_fixture.s");
    fs::write(&asm, src.join("\n") + "\n").map_err(|e| format!("write asm: {e}"))?;
    let obj = ctx.work.join("atomic_fixture.o");
    let so = ctx.work.join("atomic_fixture.so");
    ctx.run(
        "as",
        &[
            "--32".into(),
            asm.display().to_string(),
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
    let bytes = fs::read(&so).map_err(|e| format!("read fixture: {e}"))?;
    let elf = Elf32::parse(&bytes).map_err(|e| format!("elf: {e}"))?;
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

fn syms_with_targets(elf: &Elf32) -> BTreeMap<String, (u32, u32)> {
    elf_syms(elf)
}

fn atomic_case(rng: &mut Rng, esp0: u32, sentinel: u32, patch_base: u32) -> Case {
    let specials = [
        0u32, 1, 2, 3, 0x7f, 0x80, 0xff, 0xffff, 0x7fffffff, 0x80000000, 0xffffffff,
    ];
    let mut regs = [0u32; 7];
    for r in &mut regs {
        *r = if rng.next_u32() % 4 == 0 {
            specials[(rng.next_u32() as usize) % specials.len()]
        } else {
            rng.next_u32()
        };
    }
    let words = (0..4).map(|_| rng.next_u32()).collect();
    let mut xmm = Vec::new();
    for _ in 0..8 {
        let mut w = [0u32; 4];
        for k in 0..4 {
            w[k] = rng.next_u32();
        }
        xmm.push(w);
    }
    let watch = vec![patch_base, patch_base + 4, patch_base + 8, patch_base + 12];
    Case {
        regs,
        esp: esp0,
        eflags: rng.next_u32() & FLAG_MASK,
        xmm,
        patches: vec![(esp0, vec![sentinel]), (patch_base, words)],
        watch,
        gs_base: None,
        fs_base: None,
    }
}

#[allow(clippy::too_many_arguments)]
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
) -> Result<Value, String> {
    let (func_addr, _) = *addr
        .get(func)
        .ok_or_else(|| format!("symbol {func} missing"))?;
    let base = work.join(format!("{tag_prefix}_{func}"));
    let (meta, wasm) = lift_one(ctx, so, func, &base, 64, extra)?;
    if meta["traps"]
        .as_array()
        .map(|a| !a.is_empty())
        .unwrap_or(false)
    {
        return Ok(json!({"func": func, "error": "traps", "cases": 0, "matches": 0}));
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
    let tls_tp_offset = meta
        .get("tls")
        .and_then(|t| t.get("tp_offset"))
        .and_then(|v| v.as_i64())
        .map(|x| x as i32);
    if kind == "tls" && tls_tp_offset.is_none() {
        return Ok(json!({"func": func, "error": "no tls layout"}));
    }
    let tls_tdata_hex = meta
        .get("tls")
        .and_then(|t| t.get("tdata_hex"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let tls_tdata: Vec<u8> = (0..tls_tdata_hex.len())
        .step_by(2)
        .filter_map(|i| u8::from_str_radix(tls_tdata_hex.get(i..i + 2)?, 16).ok())
        .collect();
    let image_end = align_up(elf.image_end, 0x1000);
    let initial_len = mem_bytes.min(image_end.wrapping_add(0x20000).max(0x4000));
    let dump_path = work.join(format!("{tag_prefix}_{func}.mem"));
    let initial = dump_initial(ctx, &wasm, &dump_path, None, initial_len)?;
    let mut native_initial = initial.clone();
    if func.starts_with("a_neg") {
        for i in func_addr as usize..native_initial.len().min(func_addr as usize + 4) {
            if native_initial[i] == 0xf0 {
                native_initial[i] = 0x3e;
                break;
            }
        }
    }
    let target_base = addr.get("t32").map(|x| x.0).unwrap_or(0);
    let mut native_cases = Vec::new();
    let mut wasm_cases: Vec<Case> = Vec::new();
    let mut attempts = 0usize;
    while wasm_cases.len() < cases_n && attempts < cases_n * 6 {
        attempts += 1;
        let mut c = if kind == "atomic" {
            let tb = if func.contains("cmpxchg8b") {
                addr.get("t64").map(|x| x.0).unwrap_or(target_base)
            } else if func.contains("16") {
                addr.get("t16").map(|x| x.0).unwrap_or(target_base)
            } else if func.contains("8") {
                addr.get("t8").map(|x| x.0).unwrap_or(target_base)
            } else {
                target_base
            };
            atomic_case(rng, esp0, sentinel, tb)
        } else {
            let tp = tls_tp.unwrap_or(0);
            let mut regs = [0u32; 7];
            for r in &mut regs {
                *r = rng.next_u32();
            }
            let mut tdata_vals = Vec::new();
            for i in 0..4 {
                let off = i * 4;
                let w = if off + 4 <= tls_tdata.len() {
                    u32::from_le_bytes(tls_tdata[off..off + 4].try_into().unwrap())
                } else {
                    0
                };
                tdata_vals.push(w);
            }
            let stack_arg = rng.next_u32();
            let tp_base = tp.wrapping_add(tls_tp_offset.unwrap_or(-8) as u32);
            Case {
                regs,
                esp: esp0,
                eflags: rng.next_u32() & FLAG_MASK,
                xmm: vec![[0; 4]; 8],
                patches: vec![
                    (esp0, vec![sentinel]),
                    (esp0 + 4, vec![stack_arg]),
                    (tp_base, tdata_vals),
                    (tp, vec![rng.next_u32()]),
                ],
                watch: vec![tp_base, tp_base + 4, tp],
                gs_base: Some(tp),
                fs_base: Some(tp),
            }
        };
        match native_run(&native_initial, 0, mem_bytes, func_addr, sentinel, &c, &[]) {
            Ok(n) => {
                c.watch = n.watch.clone();
                native_cases.push(n);
                wasm_cases.push(c);
            }
            Err(_) => continue,
        }
    }
    if wasm_cases.is_empty() {
        return Ok(json!({"func": func, "error": "no cases executed", "cases": 0, "matches": 0}));
    }
    let cases_path = work.join(format!("{tag_prefix}_{func}_cases.json"));
    let out_path = work.join(format!("{tag_prefix}_{func}_out.json"));
    fs::write(
        &cases_path,
        serde_json::to_string(&runner_cases_json(&wasm_cases)).unwrap(),
    )
    .map_err(|e| format!("cases: {e}"))?;
    let actual = run_wasm_cases(ctx, &wasm, &cases_path, &out_path, &[])?;
    if actual["valid"].as_bool() != Some(true) {
        return Ok(
            json!({"func": func, "error": "invalid wasm", "cases": native_cases.len(), "matches": 0}),
        );
    }
    let mut matches = 0u64;
    let mut mismatches = 0u64;
    let mut first = None;
    if let Some(arr) = actual["cases"].as_array() {
        for (i, (n, w)) in native_cases.iter().zip(arr.iter()).enumerate() {
            if let Some(d) = compare_case(n, w, false) {
                mismatches += 1;
                if first.is_none() {
                    first = Some(format!("case {i}: {d}"));
                }
            } else {
                matches += 1;
            }
        }
    }
    Ok(
        json!({"func": func, "addr": format!("{func_addr:#x}"), "kind": kind,
        "cases": matches+mismatches, "matches": matches, "mismatches": mismatches, "first_mismatch": first}),
    )
}

pub fn diff_atomics_tls(ctx: &Ctx, suite: &toml::Value) -> Result<Value, String> {
    let cases_n = suite.get("cases").and_then(|v| v.as_integer()).unwrap_or(4) as usize;
    let seed = suite
        .get("seed")
        .and_then(|v| v.as_integer())
        .unwrap_or(20261227) as u64;
    let mut rng = Rng::new(seed);
    let (atomic_so, specs, atomic_elf) = build_atomic_fixture(ctx, suite)?;
    let syms = syms_with_targets(&atomic_elf);
    let mut results = Vec::new();
    for (name, _insn) in &specs {
        results.push(test_one(
            ctx,
            &atomic_elf,
            &atomic_so,
            name,
            &syms,
            &ctx.work.join("atomics"),
            &mut rng,
            cases_n,
            "atomic",
            &[],
            "atomic",
        )?);
    }
    let tls_c = ctx.path(
        suite
            .get("tls_fixture")
            .and_then(|v| v.as_str())
            .unwrap_or("lifter/verify/fixtures/tls_fixture.c"),
    );
    let tls_so = ctx.work.join("tls_fixture.so");
    ctx.run(
        "gcc",
        &[
            "-m32".into(),
            "-fPIC".into(),
            "-ftls-model=initial-exec".into(),
            "-O2".into(),
            "-ffreestanding".into(),
            "-nostdlib".into(),
            "-shared".into(),
            tls_c.display().to_string(),
            "-o".into(),
            tls_so.display().to_string(),
        ],
        None,
    )?;
    let bytes = fs::read(&tls_so).map_err(|e| format!("tls so: {e}"))?;
    let tls_elf = Elf32::parse(&bytes).map_err(|e| format!("tls elf: {e}"))?;
    let tsyms = syms_with_targets(&tls_elf);
    let (tls_meta, _) = lift_one(
        ctx,
        &tls_so,
        "test_le",
        &ctx.work.join("tls_meta"),
        64,
        &["--tls-layout".into()],
    )?;
    let tls_ok = tls_meta
        .get("tls")
        .map(|t| {
            t["tdata_hex"].as_str() == Some("78563412")
                && t["tp_offset"].as_i64() == Some(-8)
                && t["tbss_size"].as_u64() == Some(4)
        })
        .unwrap_or(false);
    let tls_funcs = ["test_le", "test_ie", "set_ie", "test_tcb", "test_fs"];
    let mut all = results;
    for f in tls_funcs {
        if !tsyms.contains_key(f) {
            continue;
        }
        all.push(test_one(
            ctx,
            &tls_elf,
            &tls_so,
            f,
            &tsyms,
            &ctx.work.join("atomics"),
            &mut rng,
            cases_n,
            "tls",
            &["--tls-layout".into()],
            "tls",
        )?);
    }
    let mut tls_reloc = Value::Null;
    let tier = ctx.path(
        suite
            .get("real_elf")
            .and_then(|v| v.as_str())
            .unwrap_or("vendor/depots/661/27196539/bin/linux32/libtier0.so"),
    );
    if tier.exists() {
        let (m, _) = lift_one(
            ctx,
            &tier,
            "0x1b9e0",
            &ctx.work.join("tier_tls_reloc"),
            64,
            &[],
        )?;
        tls_reloc = json!({"unresolved": m["unresolved"], "tls": m["tls"], "all_tls_resolved": m["unresolved"].as_array().map(|a| a.is_empty()).unwrap_or(false) && m["tls"].is_object()});
    }
    let total_cases: u64 = all.iter().map(|r| r["cases"].as_u64().unwrap_or(0)).sum();
    let total_matches: u64 = all.iter().map(|r| r["matches"].as_u64().unwrap_or(0)).sum();
    let total_mismatches: u64 = all
        .iter()
        .map(|r| r["mismatches"].as_u64().unwrap_or(0))
        .sum();
    let functions_tested = all.len() as u64;
    let functions_all_match = all
        .iter()
        .filter(|r| r["mismatches"].as_u64() == Some(0) && r["matches"].as_u64().unwrap_or(0) > 0)
        .count() as u64;
    let errors: Vec<_> = all.iter().filter(|r| r.get("error").is_some()).collect();
    let min_cases = suite
        .get("min_cases")
        .and_then(|v| v.as_integer())
        .unwrap_or(1) as u64;
    let pass = total_mismatches == 0
        && errors.is_empty()
        && functions_all_match == functions_tested
        && tls_ok
        && total_cases >= min_cases;
    Ok(json!({
        "oracle": "unicorn 2.1.5 x86-32 (Rust bindings)",
        "runtime": "node WebAssembly (V8)",
        "functions_tested": functions_tested,
        "functions_all_match": functions_all_match,
        "cases": total_cases, "matches": total_matches, "mismatches": total_mismatches,
        "tls_metadata_ok": tls_ok,
        "tls_reloc_libtier0": tls_reloc,
        "results": all,
        "pass": pass,
    }))
}

pub fn diff_load_base(ctx: &Ctx, suite: &toml::Value) -> Result<Value, String> {
    let cases_n = suite.get("cases").and_then(|v| v.as_integer()).unwrap_or(3) as usize;
    let base = suite
        .get("base")
        .and_then(|v| v.as_integer())
        .unwrap_or(0x10000000) as u32;
    let mut rng = Rng::new(
        suite
            .get("seed")
            .and_then(|v| v.as_integer())
            .unwrap_or(20261227) as u64,
    );
    let lb_c = ctx.path(
        suite
            .get("fixture_c")
            .and_then(|v| v.as_str())
            .unwrap_or("lifter/verify/fixtures/load_base.c"),
    );
    let lb_s = ctx.path(
        suite
            .get("fixture_s")
            .and_then(|v| v.as_str())
            .unwrap_or("lifter/verify/fixtures/load_base_abs.s"),
    );
    let c_o = ctx.work.join("load_base_c.o");
    let s_o = ctx.work.join("load_base_s.o");
    let so = ctx.work.join("load_base.so");
    ctx.run(
        "gcc",
        &[
            "-m32".into(),
            "-fPIC".into(),
            "-O2".into(),
            "-ffreestanding".into(),
            "-nostdlib".into(),
            "-fno-stack-protector".into(),
            "-c".into(),
            lb_c.display().to_string(),
            "-o".into(),
            c_o.display().to_string(),
        ],
        None,
    )?;
    ctx.run(
        "as",
        &[
            "--32".into(),
            lb_s.display().to_string(),
            "-o".into(),
            s_o.display().to_string(),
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
            c_o.display().to_string(),
            s_o.display().to_string(),
            "-o".into(),
            so.display().to_string(),
        ],
        None,
    )?;
    let bytes = fs::read(&so).map_err(|e| format!("fixture read: {e}"))?;
    let elf = Elf32::parse(&bytes).map_err(|e| format!("fixture elf: {e}"))?;
    let syms = elf_syms(&elf);
    let mut results = Vec::new();
    if let Some(arr) = suite.get("fixture_functions").and_then(|v| v.as_array()) {
        for spec in arr {
            let name = spec.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let patch_sym = spec.get("patch_symbol").and_then(|v| v.as_str());
            let sargs: Vec<u32> = spec
                .get("stack_args")
                .and_then(|v| v.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|x| x.as_integer().map(|n| n as u32))
                        .collect()
                })
                .unwrap_or_default();
            for b in [0u32, base] {
                results.push(test_load_base(
                    ctx, &so, &elf, &syms, name, patch_sym, &sargs, b, cases_n, &mut rng, false,
                )?);
            }
        }
    }
    let tier = ctx.path(
        suite
            .get("real_elf")
            .and_then(|v| v.as_str())
            .unwrap_or("vendor/depots/661/27196539/bin/linux32/libtier0.so"),
    );
    if tier.exists() {
        let tbytes = fs::read(&tier).map_err(|e| format!("tier read: {e}"))?;
        let telf = Elf32::parse(&tbytes).map_err(|e| format!("tier elf: {e}"))?;
        let tsyms = elf_syms(&telf);
        if let Some(arr) = suite.get("tier_functions").and_then(|v| v.as_array()) {
            for spec in arr {
                let name = spec.get("name").and_then(|v| v.as_str()).unwrap_or("");
                let patch = spec
                    .get("patch")
                    .and_then(|v| v.as_integer().map(|n| n as u32));
                let sargs: Vec<u32> = spec
                    .get("stack_args")
                    .and_then(|v| v.as_array())
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| x.as_integer().map(|n| n as u32))
                            .collect()
                    })
                    .unwrap_or_default();
                for b in [0u32, base] {
                    results.push(test_load_base_named(
                        ctx, &tier, &telf, &tsyms, name, patch, &sargs, b, cases_n, &mut rng, true,
                    )?);
                }
            }
        }
    }
    let total_cases: u64 = results
        .iter()
        .map(|r| r["cases"].as_u64().unwrap_or(0))
        .sum();
    let matches: u64 = results
        .iter()
        .map(|r| r["matches"].as_u64().unwrap_or(0))
        .sum();
    let mismatches: u64 = results
        .iter()
        .map(|r| r["mismatches"].as_u64().unwrap_or(0))
        .sum();
    let errors: Vec<_> = results
        .iter()
        .filter(|r| r.get("error").is_some())
        .collect();
    let pass = mismatches == 0 && errors.is_empty() && total_cases > 0;
    Ok(
        json!({"load_base_test": format!("{base:#x}"), "functions_tested": results.len(),
        "functions_all_match": results.iter().filter(|r| r["mismatches"].as_u64()==Some(0) && r["matches"].as_u64().unwrap_or(0)>0).count(),
        "cases": total_cases, "matches": matches, "mismatches": mismatches, "results": results, "pass": pass}),
    )
}

fn test_load_base(
    ctx: &Ctx,
    so: &Path,
    elf: &Elf32,
    syms: &BTreeMap<String, (u32, u32)>,
    name: &str,
    patch_sym: Option<&str>,
    sargs: &[u32],
    base: u32,
    cases_n: usize,
    rng: &mut Rng,
    tier_imports: bool,
) -> Result<Value, String> {
    let addr = syms.get(name).map(|x| x.0).unwrap_or(0);
    test_load_base_inner(
        ctx,
        so,
        elf,
        name,
        addr,
        patch_sym.and_then(|s| syms.get(s).map(|x| x.0)),
        sargs,
        base,
        cases_n,
        rng,
        tier_imports,
    )
}
fn test_load_base_named(
    ctx: &Ctx,
    so: &Path,
    elf: &Elf32,
    syms: &BTreeMap<String, (u32, u32)>,
    name: &str,
    patch: Option<u32>,
    sargs: &[u32],
    base: u32,
    cases_n: usize,
    rng: &mut Rng,
    tier_imports: bool,
) -> Result<Value, String> {
    let addr = syms
        .get(name)
        .map(|x| x.0)
        .or_else(|| parse_u32_str(name).ok())
        .unwrap_or(0);
    test_load_base_inner(
        ctx,
        so,
        elf,
        name,
        addr,
        patch,
        sargs,
        base,
        cases_n,
        rng,
        tier_imports,
    )
}

#[allow(clippy::too_many_arguments)]
fn test_load_base_inner(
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
) -> Result<Value, String> {
    let target = name.to_string();
    let tag = format!("lb_{}_{:x}", name.replace("0x", "addr"), base);
    let base_path = ctx.work.join("load_base").join(&tag);
    let extra = vec!["--load-base".into(), format!("{base:#x}")];
    let (meta, wasm) = match lift_one(ctx, so, &target, &base_path, 64, &extra) {
        Ok(x) => x,
        Err(e) => return Ok(json!({"func": name, "base": format!("{base:#x}"), "error": e})),
    };
    if meta["traps"]
        .as_array()
        .map(|a| !a.is_empty())
        .unwrap_or(false)
    {
        return Ok(json!({"func": name, "base": format!("{base:#x}"), "error": "traps"}));
    }
    if meta["loadBase"].as_u64() != Some(base as u64) {
        return Ok(
            json!({"func": name, "base": format!("{base:#x}"), "error": format!("meta loadBase {}", meta["loadBase"])}),
        );
    }
    let mem_pages = meta["memory_pages"].as_u64().unwrap_or(64) as u32;
    let mem_bytes = mem_pages * 65536;
    let img_end = meta["image_end"]
        .as_str()
        .and_then(|s| parse_u32_str(s).ok())
        .unwrap_or(elf.image_end);
    let avail = mem_bytes.saturating_sub(base);
    let want = align_up(
        img_end.max(0x20000).wrapping_add(0x20000).max(0x20000),
        0x1000,
    );
    let dump_len = avail.min(want) & !0xfff;
    let dump_off = base;
    let esp0 = (base.wrapping_add(dump_len).wrapping_sub(0x4000)) & !3;
    let sentinel = base.wrapping_add(dump_len).wrapping_sub(0x1000) & !3;
    if dump_len <= 0x8000 || esp0 <= base + 0x2000 {
        return Ok(
            json!({"func": name, "base": format!("{base:#x}"), "error": "window too small"}),
        );
    }
    let dump_path = ctx.work.join("load_base").join(format!("{tag}.mem"));
    let initial = dump_initial(ctx, &wasm, &dump_path, Some(dump_off), dump_len)?;
    let mut stubs = Vec::new();
    if tier_imports {
        if let Some(arr) = meta["imports"].as_array() {
            for im in arr {
                let a = im["stub"]
                    .as_str()
                    .and_then(|s| parse_u32_str(s).ok())
                    .unwrap_or(0);
                stubs.push((a, vec![0xb8, 0, 0, 0, 0, 0xc3]));
            }
        }
    }
    let args_pool: Vec<u32> = if sargs.is_empty() {
        vec![0, 1, 2, 0x7ffffff0, 0xffffffff]
    } else {
        sargs.to_vec()
    };
    let mut native_cases = Vec::new();
    let mut wasm_cases: Vec<Case> = Vec::new();
    let mut attempts = 0usize;
    while wasm_cases.len() < cases_n && attempts < cases_n * 8 {
        attempts += 1;
        let arg = args_pool[(rng.next_u32() as usize) % args_pool.len()];
        let mut regs = [0u32; 7];
        for r in &mut regs {
            *r = if rng.next_u32() % 4 == 0 {
                [0u32, 1, 2, 0xffffffff][(rng.next_u32() as usize) % 4]
            } else {
                rng.next_u32()
            };
        }
        let mut patches = vec![(esp0, vec![sentinel]), (esp0 + 4, vec![arg])];
        if tier_imports {
            let stack_words: Vec<u32> = (0..16)
                .map(|i| base.wrapping_add(0x72000 + i * 0x100))
                .collect();
            patches.push((esp0 + 4, stack_words));
        }
        let mut watch = Vec::new();
        if let Some(pa) = patch_addr {
            let paddr = base.wrapping_add(pa);
            patches.push((paddr, (0..4).map(|_| rng.next_u32()).collect()));
            watch.extend([paddr, paddr + 4, paddr + 8, paddr + 12]);
        }
        let mut c = Case {
            regs,
            esp: esp0,
            eflags: rng.next_u32() & FLAG_MASK,
            xmm: vec![[0; 4]; 8],
            patches,
            watch,
            gs_base: None,
            fs_base: None,
        };
        match native_run(
            &initial,
            base,
            initial.len() as u32,
            base.wrapping_add(addr),
            sentinel,
            &c,
            &stubs,
        ) {
            Ok(n) => {
                c.watch = n.watch.clone();
                native_cases.push(n);
                wasm_cases.push(c);
            }
            Err(_) => continue,
        }
    }
    if wasm_cases.is_empty() {
        return Ok(
            json!({"func": name, "base": format!("{base:#x}"), "error": "no cases executed"}),
        );
    }
    let cases_path = ctx.work.join("load_base").join(format!("{tag}_cases.json"));
    let out_path = ctx.work.join("load_base").join(format!("{tag}_out.json"));
    fs::write(
        &cases_path,
        serde_json::to_string(&runner_cases_json(&wasm_cases)).unwrap(),
    )
    .map_err(|e| format!("cases: {e}"))?;
    let actual = run_wasm_cases(ctx, &wasm, &cases_path, &out_path, &[])?;
    if actual["valid"].as_bool() != Some(true) {
        return Ok(json!({"func": name, "base": format!("{base:#x}"), "error": "invalid wasm"}));
    }
    let mut matches = 0u64;
    let mut mismatches = 0u64;
    let mut first = None;
    if let Some(arr) = actual["cases"].as_array() {
        for (i, (n, w)) in native_cases.iter().zip(arr.iter()).enumerate() {
            if let Some(d) = compare_case(n, w, false) {
                mismatches += 1;
                if first.is_none() {
                    first = Some(format!("case {i}: {d}"));
                }
            } else {
                matches += 1;
            }
        }
    }
    Ok(
        json!({"func": name, "base": format!("{base:#x}"), "cases": matches+mismatches,
        "matches": matches, "mismatches": mismatches, "first_mismatch": first}),
    )
}
