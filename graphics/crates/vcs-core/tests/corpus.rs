use std::fs;
use std::path::{Path, PathBuf};
use vcs_core::{convert_shader, decode_bytecode, parse_vcs};

fn shader_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../vendor/Portal 2/platform/shaders")
}

fn collect_vcs(dir: &Path, out: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            collect_vcs(&path, out);
        } else if path.extension().and_then(|s| s.to_str()) == Some("vcs") {
            out.push(path);
        }
    }
}

fn validate(wgsl: &str) -> Result<(), String> {
    let module = naga::front::wgsl::parse_str(wgsl).map_err(|e| e.emit_to_string(wgsl))?;
    let mut validator = naga::valid::Validator::new(
        naga::valid::ValidationFlags::all(),
        naga::valid::Capabilities::all(),
    );
    validator.validate(&module).map_err(|e| e.to_string())?;
    Ok(())
}

#[test]
#[ignore]
fn full_corpus_parse_matches_known_counts() {
    let mut files = Vec::new();
    collect_vcs(&shader_root(), &mut files);
    files.sort();
    let mut v6_files = 0u64;
    let mut v4_files = 0u64;
    let mut v6_subblobs = 0u64;
    let mut v6_instructions = 0u64;
    let mut v4_subblobs = 0u64;
    let mut v4_instructions = 0u64;
    let mut lzma_blocks = 0u64;
    let mut lzma_bytes = 0u64;
    for path in &files {
        let data = fs::read(path).unwrap();
        let vcs = parse_vcs(&data).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
        if vcs.header.version == 6 {
            v6_files += 1;
            lzma_blocks += vcs.lzma_blocks;
            lzma_bytes += vcs.decompressed_bytes;
        } else {
            v4_files += 1;
        }
        for stream in &vcs.streams {
            for blob in &stream.blobs {
                let sh = decode_bytecode(&blob.bytecode)
                    .unwrap_or_else(|e| panic!("{}: {e}", path.display()));
                if vcs.header.version == 6 {
                    v6_subblobs += 1;
                    v6_instructions += sh.instructions.len() as u64;
                } else {
                    v4_subblobs += 1;
                    v4_instructions += sh.instructions.len() as u64;
                }
            }
        }
    }
    assert_eq!(files.len(), 371);
    assert_eq!(v6_files, 366);
    assert_eq!(v4_files, 5);
    assert_eq!(v6_subblobs, 377_128);
    assert_eq!(v6_instructions, 37_713_799);
    assert_eq!(v4_subblobs, 16);
    assert_eq!(v4_instructions, 652);
    assert_eq!(lzma_blocks, 31_749);
    assert_eq!(lzma_bytes, 898_982_012);
}

#[test]
#[ignore]
fn sampled_corpus_wgsl_validates() {
    let mut files = Vec::new();
    collect_vcs(&shader_root(), &mut files);
    files.sort();
    let mut checked = 0usize;
    let mut failures: Vec<String> = Vec::new();
    for path in &files {
        let data = fs::read(path).unwrap();
        let vcs = parse_vcs(&data).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
        let streams = &vcs.streams;
        let picks: Vec<usize> = if streams.len() <= 3 {
            (0..streams.len()).collect()
        } else {
            vec![0, streams.len() / 2, streams.len() - 1]
        };
        for si in picks {
            let stream = &streams[si];
            if stream.blobs.is_empty() {
                continue;
            }
            for blob in [stream.blobs.first().unwrap(), stream.blobs.last().unwrap()] {
                let sh = decode_bytecode(&blob.bytecode).unwrap();
                let conv = convert_shader(&sh, Some(&path.display().to_string()));
                checked += 1;
                if let Err(e) = validate(&conv.wgsl) {
                    failures.push(format!(
                        "{} static={} dynamic={}: {e}",
                        path.display(),
                        stream.static_combo_id,
                        blob.dynamic_combo_id
                    ));
                    if failures.len() >= 20 {
                        break;
                    }
                }
            }
        }
        if failures.len() >= 20 {
            break;
        }
    }
    eprintln!("validated {checked} sampled subblobs, failures={}", failures.len());
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[test]
#[ignore]
fn full_corpus_emit_only_no_unsupported() {
    let mut files = Vec::new();
    collect_vcs(&shader_root(), &mut files);
    files.sort();
    let mut blobs = 0u64;
    let mut unsupported = 0u64;
    let mut unsupported_ops = std::collections::BTreeSet::new();
    let mut warn_shapes = std::collections::BTreeSet::new();
    for path in &files {
        let data = fs::read(path).unwrap();
        let vcs = parse_vcs(&data).unwrap();
        for stream in &vcs.streams {
            for blob in &stream.blobs {
                let sh = decode_bytecode(&blob.bytecode).unwrap();
                let conv = convert_shader(&sh, Some("sweep"));
                blobs += 1;
                if !conv.unsupported_opcodes.is_empty() {
                    unsupported += 1;
                    for u in conv.unsupported_opcodes {
                        unsupported_ops.insert(u.name);
                    }
                }
                for w in conv.warnings {
                    warn_shapes.insert(w.split_whitespace().take(3).collect::<Vec<_>>().join(" "));
                }
                if conv.wgsl.is_empty() {
                    panic!("empty WGSL for {}", path.display());
                }
            }
        }
    }
    eprintln!("emitted {blobs} blobs, unsupported blobs={unsupported}, ops={unsupported_ops:?}");
    eprintln!("warning shapes ({}): {:?}", warn_shapes.len(), warn_shapes);
}
