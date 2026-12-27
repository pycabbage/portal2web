use std::fs;
use std::path::{Path, PathBuf};
use vcs_core::{convert_shader, decode_bytecode, parse_vcs};

fn vendor_shader(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../vendor/Portal 2/platform/shaders")
        .join(name)
}

fn load_blob(name: &str, stream: usize, blob: usize) -> Vec<u8> {
    let data = fs::read(vendor_shader(name)).expect("read vcs");
    let vcs = parse_vcs(&data).expect("parse vcs");
    vcs.streams[stream].blobs[blob].bytecode.clone()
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
fn black_ps20_disasm_and_convert() {
    let bytes = load_blob("fxc/black_ps20.vcs", 0, 0);
    let shader = decode_bytecode(&bytes).expect("decode");
    assert_eq!(shader.profile.name(), "ps_2_0");
    let asm = vcs_core::disasm_shader(&shader);
    assert_eq!(asm, "ps_2_0\ndef c0, 0, 0, 0, 1\nmov r0, c0\nmov oC0, r0\nend");
    let conv = convert_shader(&shader, Some("black_ps20"));
    assert!(conv.unsupported_opcodes.is_empty());
    validate(&conv.wgsl).unwrap_or_else(|e| panic!("WGSL invalid:\n{e}\n{}", conv.wgsl));
}

#[test]
fn bloom_ps20_disasm_and_convert() {
    let bytes = load_blob("fxc/bloom_ps20.vcs", 0, 0);
    let shader = decode_bytecode(&bytes).expect("decode");
    let asm = vcs_core::disasm_shader(&shader);
    assert!(asm.contains("texld r1, t0, s1"));
    assert!(asm.contains("mul r1.xyz, r1.wwww, r1"));
    let conv = convert_shader(&shader, Some("bloom_ps20"));
    assert!(conv.unsupported_opcodes.is_empty());
    validate(&conv.wgsl).unwrap_or_else(|e| panic!("WGSL invalid:\n{e}\n{}", conv.wgsl));
}

#[test]
fn container_header_v6_and_v4() {
    let data = fs::read(vendor_shader("fxc/black_ps20.vcs")).unwrap();
    let v6 = parse_vcs(&data).unwrap();
    assert_eq!(v6.header.version, 6);
    assert_eq!(v6.header.total_combos, 1);
    assert_eq!(v6.header.dynamic_combos, 1);
    assert_eq!(v6.header.seek_entry_count, 2);
    assert_eq!(v6.streams.len(), 1);
    assert_eq!(v6.streams[0].blobs.len(), 1);
    assert_eq!(v6.streams[0].blobs[0].bytecode.len(), 136);
    assert_eq!(v6.lzma_blocks, 1);
    assert_eq!(v6.decompressed_bytes, 144);
    assert!(v6.remaps.is_empty());

    let data4 = fs::read(vendor_shader("psh/shadowmodel.vcs")).unwrap();
    let v4 = parse_vcs(&data4).unwrap();
    assert_eq!(v4.header.version, 4);
    assert_eq!(v4.header.total_combos, 1);
    assert_eq!(v4.streams.len(), 1);
    assert_eq!(v4.lzma_blocks, 0);
    let sh = decode_bytecode(&v4.streams[0].blobs[0].bytecode).unwrap();
    assert_eq!(sh.profile.name(), "ps_1_1");
    let asm = vcs_core::disasm_shader(&sh);
    assert!(asm.starts_with("ps_1_1\ndef c0, 1, 1, 1, 1\ntex t0\n"));
    assert!(asm.contains("lrp r0.xyz, t0.wwww, v0, c0"));
}

#[test]
fn relative_addressing_disasm_and_errors() {
    let paint = fs::read(vendor_shader("fxc/paintblob_vs20.vcs")).unwrap();
    let vcs = parse_vcs(&paint).unwrap();
    let sh = decode_bytecode(&vcs.streams[0].blobs[0].bytecode).unwrap();
    let asm = vcs_core::disasm_shader(&sh);
    assert!(asm.contains("mova a0.xyz, r3"));
    assert!(asm.contains("mul r4.xyz, r3.yyyy, c23[a0.y]"));
    assert!(asm.contains("mad r2.xyz, r3.xxxx, c21[a0.x], r4"));
    assert!(asm.contains("mad oT6.xyz, r3.zzzz, c25[a0.z], r2"));
    assert_eq!(sh.instructions.iter().filter(|i| i.operands.iter().any(|o| o.is_relative())).count(), 3);

    let vsh = fs::read(vendor_shader("vsh/shadowmodel.vcs")).unwrap();
    let v4 = parse_vcs(&vsh).unwrap();
    let sh4 = decode_bytecode(&v4.streams[2].blobs[0].bytecode).unwrap();
    let asm4 = vcs_core::disasm_shader(&sh4);
    assert!(asm4.contains("mov a0.x, r2.zzzz"));
    assert!(asm4.contains("mul r3, v1.xxxx, c0[a0.x]"));

    assert!(parse_vcs(&[0u8; 10]).is_err());
    assert!(parse_vcs(&[7u8; 64]).is_err());
    assert!(decode_bytecode(&[0, 0, 0, 0, 0xff, 0xff, 0, 0]).is_err());
}
