use std::env;
use std::fs;
use std::path::Path;
use std::process::ExitCode;
use vcs_core::{decode_bytecode, disasm_shader, inventory, parse_vcs};

fn usage() -> &'static str {
    "usage: vcs <disasm|inventory|convert|opcodes> ..."
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.is_empty() {
        eprintln!("{}", usage());
        return ExitCode::from(2);
    }
    match args[0].as_str() {
        "disasm" => cmd_disasm(&args[1..]),
        "inventory" => cmd_inventory(&args[1..]),
        "convert" => cmd_convert(&args[1..]),
        "opcodes" => cmd_opcodes(),
        other => {
            eprintln!("unknown command {other}\n{}", usage());
            ExitCode::from(2)
        }
    }
}

fn parse_blob_at(path: &Path, stream: usize, blob: usize) -> Result<Vec<u8>, String> {
    let data = fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let vcs = parse_vcs(&data).map_err(|e| format!("{}: {e}", path.display()))?;
    let s = vcs
        .streams
        .get(stream)
        .ok_or_else(|| format!("stream {stream} out of range ({} streams)", vcs.streams.len()))?;
    let b = s
        .blobs
        .get(blob)
        .ok_or_else(|| format!("blob {blob} out of range ({} blobs)", s.blobs.len()))?;
    Ok(b.bytecode.clone())
}

fn cmd_disasm(args: &[String]) -> ExitCode {
    if args.is_empty() {
        eprintln!("usage: vcs disasm <file.vcs> [--stream N] [--blob N] [--all]");
        return ExitCode::from(2);
    }
    let path = Path::new(&args[0]);
    let mut stream = 0usize;
    let mut blob = 0usize;
    let mut all = false;
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--stream" if i + 1 < args.len() => {
                stream = args[i + 1].parse().unwrap_or(0);
                i += 2;
            }
            "--blob" if i + 1 < args.len() => {
                blob = args[i + 1].parse().unwrap_or(0);
                i += 2;
            }
            "--all" => {
                all = true;
                i += 1;
            }
            _ => i += 1,
        }
    }
    if all {
        let data = match fs::read(path) {
            Ok(d) => d,
            Err(e) => {
                eprintln!("{}: {e}", path.display());
                return ExitCode::from(1);
            }
        };
        let vcs = match parse_vcs(&data) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("{}: {e}", path.display());
                return ExitCode::from(1);
            }
        };
        for s in &vcs.streams {
            for b in &s.blobs {
                println!("=== static={} dynamic={} bytes={}", s.static_combo_id, b.dynamic_combo_id, b.bytecode.len());
                match decode_bytecode(&b.bytecode) {
                    Ok(sh) => println!("{}", disasm_shader(&sh)),
                    Err(e) => println!("decode error: {e}"),
                }
            }
        }
        return ExitCode::SUCCESS;
    }
    let bytes = match parse_blob_at(path, stream, blob) {
        Ok(b) => b,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::from(1);
        }
    };
    match decode_bytecode(&bytes) {
        Ok(sh) => {
            println!("{}", disasm_shader(&sh));
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("decode error: {e}");
            ExitCode::from(1)
        }
    }
}

fn cmd_convert(args: &[String]) -> ExitCode {
    if args.is_empty() {
        eprintln!("usage: vcs convert <file.vcs> [--stream N] [--blob N] [--out file]");
        return ExitCode::from(2);
    }
    let path = Path::new(&args[0]);
    let mut stream = 0usize;
    let mut blob = 0usize;
    let mut out: Option<String> = None;
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--stream" if i + 1 < args.len() => {
                stream = args[i + 1].parse().unwrap_or(0);
                i += 2;
            }
            "--blob" if i + 1 < args.len() => {
                blob = args[i + 1].parse().unwrap_or(0);
                i += 2;
            }
            "--out" if i + 1 < args.len() => {
                out = Some(args[i + 1].clone());
                i += 2;
            }
            _ => i += 1,
        }
    }
    let bytes = match parse_blob_at(path, stream, blob) {
        Ok(b) => b,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::from(1);
        }
    };
    let shader = match decode_bytecode(&bytes) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("decode error: {e}");
            return ExitCode::from(1);
        }
    };
    let meta = format!("{} stream={} blob={}", path.display(), stream, blob);
    let res = vcs_core::convert_shader(&shader, Some(&meta));
    if !res.unsupported_opcodes.is_empty() {
        for u in &res.unsupported_opcodes {
            eprintln!("unsupported opcode {} ({}) x{}", u.name, u.opcode, u.count);
        }
    }
    for w in &res.warnings {
        eprintln!("warning: {w}");
    }
    if let Some(p) = out {
        if let Err(e) = fs::write(&p, &res.wgsl) {
            eprintln!("write {p}: {e}");
            return ExitCode::from(1);
        }
    } else {
        print!("{}", res.wgsl);
    }
    ExitCode::SUCCESS
}

fn cmd_inventory(args: &[String]) -> ExitCode {
    if args.is_empty() {
        eprintln!("usage: vcs inventory <shaders-dir> [--json]");
        return ExitCode::from(2);
    }
    let path = Path::new(&args[0]);
    let json = args.iter().any(|a| a == "--json");
    match inventory::analyze_directory(path) {
        Ok(inv) => {
            if json {
                println!("{}", serde_json::to_string_pretty(&inv).unwrap());
            } else {
                println!("files: {} (v6 {} / v4 {})", inv.files, inv.v6_files, inv.v4_files);
                println!(
                    "subblobs: {} (v6 {} / v4 {})",
                    inv.subblobs, inv.v6_subblobs, inv.v4_subblobs
                );
                println!(
                    "instructions: {} (v6 {} / v4 {})",
                    inv.instructions, inv.v6_instructions, inv.v4_instructions
                );
                for (name, p) in &inv.profiles {
                    println!(
                        "  {name}: files={} subblobs={} instructions={} max_instr={} flow_sub={} rel_operands={} ctabs={}",
                        p.files, p.subblobs, p.instructions, p.max_instructions, p.flow_subblobs,
                        p.relative_operands, p.ctabs
                    );
                }
                let mut total = 0u64;
                let mut supported = 0u64;
                for o in inv.opcodes.values() {
                    total += o.total;
                    if o.supported {
                        supported += o.total;
                    }
                }
                println!(
                    "opcodes: {} kinds; supported coverage {:.2}% ({}/{})",
                    inv.opcodes.len(),
                    if total == 0 { 0.0 } else { 100.0 * supported as f64 / total as f64 },
                    supported,
                    total
                );
                let mut ops: Vec<_> = inv.opcodes.values().collect();
                ops.sort_by(|a, b| b.total.cmp(&a.total).then(a.opcode.cmp(&b.opcode)));
                for o in ops {
                    println!(
                        "  {:3} {:8} {:>10} supported={}",
                        o.opcode, o.name, o.total, o.supported
                    );
                }
                println!(
                    "ctab: {} tables / {} constants; regsets {:?}; max index {:?}",
                    inv.ctab.total_ctabs,
                    inv.ctab.total_constants,
                    inv.ctab.regset_counts,
                    inv.ctab.max_register_index
                );
                println!(
                    "unsupported known D3D9 opcodes: {} (see 'vcs opcodes')",
                    inv.unsupported_known_opcodes.len()
                );
                if !inv.errors.is_empty() {
                    println!("errors: {}", inv.errors.len());
                    for e in inv.errors.iter().take(20) {
                        println!("  {e}");
                    }
                } else {
                    println!("errors: 0");
                }
            }
            if inv.errors.is_empty() {
                ExitCode::SUCCESS
            } else {
                ExitCode::from(1)
            }
        }
        Err(e) => {
            eprintln!("{e}");
            ExitCode::from(1)
        }
    }
}

fn cmd_opcodes() -> ExitCode {
    println!("supported opcodes ({}):", vcs_core::wgsl::SUPPORTED_OPCODES.len());
    let mut supported = vcs_core::wgsl::SUPPORTED_OPCODES.to_vec();
    supported.sort_by_key(|&(code, _)| code);
    for (code, name) in supported {
        println!("  {code:3}  {name}");
    }
    let unsupported = vcs_core::unsupported_opcode_list();
    println!("unsupported known D3D9 opcodes ({}):", unsupported.len());
    for (code, name) in unsupported {
        println!("  {code:3}  {name}");
    }
    ExitCode::SUCCESS
}
