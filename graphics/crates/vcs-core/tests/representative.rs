use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use vcs_core::bytecode::{Instruction, Shader};
use vcs_core::{convert_shader, decode_bytecode, parse_vcs, Profile};

fn vendor_shader(name: &str) -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../vendor/Portal 2/platform/shaders")
        .join(name)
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

fn load_shader(name: &str, stream: usize, blob: usize) -> Shader {
    let data = fs::read(vendor_shader(name)).unwrap_or_else(|e| panic!("{name}: {e}"));
    let vcs = parse_vcs(&data).unwrap_or_else(|e| panic!("{name}: {e}"));
    let bytes = &vcs.streams[stream].blobs[blob].bytecode;
    decode_bytecode(bytes).unwrap_or_else(|e| panic!("{name}: {e}"))
}

/// Representative real shaders spanning all profiles, control flow, textures,
/// relative addressing, modifiers, and SM1.1 v4 slices.
const SAMPLES: &[(&str, usize, usize)] = &[
    ("fxc/black_ps20b.vcs", 0, 0),
    ("fxc/parallaxtest_ps30.vcs", 0, 0),
    ("fxc/paintblob_vs20.vcs", 0, 0),
    ("fxc/cloak_blended_pass_vs30.vcs", 0, 4),
    ("psh/shadowmodel.vcs", 0, 0),
    ("vsh/shadowmodel.vcs", 2, 0),
    ("fxc/bik_ps20b.vcs", 0, 0),
    ("fxc/depthwrite_ps20.vcs", 0, 1),
    ("fxc/multiblend_ps30.vcs", 0, 0),
    ("fxc/cloak_ps20.vcs", 0, 0),
    ("fxc/eyes_flashlight_ps20.vcs", 0, 0),
    ("fxc/blob_ps30.vcs", 0, 0),
    ("fxc/blob_vs30.vcs", 0, 0),
    ("fxc/eyes_vs20.vcs", 0, 0),
    ("fxc/eyes_flashlight_ps20b.vcs", 0, 0),
    ("fxc/engine_post_ps20b.vcs", 0, 0),
    ("fxc/colorcorrection_ps20.vcs", 0, 0),
    ("fxc/cloak_vs30.vcs", 0, 0),
    ("fxc/multiblend_vs20.vcs", 0, 0),
    ("fxc/eye_refract_ps20b.vcs", 0, 0),
    ("fxc/depthwrite_vs20.vcs", 1, 0),
    ("fxc/appchooser360movie_ps20.vcs", 0, 0),
    ("fxc/cloak_ps20b.vcs", 0, 0),
];

const OBSERVED_OPCODES: &[&str] = &[
    "mul", "mad", "dcl", "add", "mov", "texld", "dp3", "def", "lrp", "cmp",
    "nrm", "dp4", "rcp", "exp", "pow", "max", "log", "rsq", "min", "abs",
    "slt", "frc", "mova", "sge", "texldl", "else", "endif", "if", "dp2add",
    "rep", "endrep", "sincos", "texkill", "ifc", "defi", "texldd", "dsx",
    "dsy", "breakc",
];

#[test]
fn representative_samples_cover_all_observed_opcodes_and_validate() {
    let mut failures = Vec::new();
    let mut covered = BTreeSet::new();
    for &(name, s, b) in SAMPLES {
        let shader = load_shader(name, s, b);
        for inst in &shader.instructions {
            covered.insert(inst.name().to_string());
        }
        let conv = convert_shader(&shader, Some(name));
        if !conv.unsupported_opcodes.is_empty() {
            failures.push(format!("{name}: unsupported {:?}", conv.unsupported_opcodes));
            continue;
        }
        if !conv.warnings.is_empty() {
            failures.push(format!("{name}: warnings {:?}", conv.warnings));
        }
        if let Err(e) = validate(&conv.wgsl) {
            failures.push(format!("{name}: {e}"));
        }
    }
    let observed: BTreeSet<String> = OBSERVED_OPCODES.iter().map(|s| s.to_string()).collect();
    let missing: Vec<&String> = observed.difference(&covered).collect();
    assert!(missing.is_empty(), "sample opcode coverage missing: {missing:?}");
    assert!(failures.is_empty(), "{} sample failures:\n{}", failures.len(), failures.join("\n\n"));
}

#[test]
fn generated_wgsl_uses_expected_constructs() {
    let parallaxtest = load_shader("fxc/parallaxtest_ps30.vcs", 0, 0);
    let w = convert_shader(&parallaxtest, Some("parallaxtest")).wgsl;
    assert!(w.contains("for (var rep_i0: i32 = 0; rep_i0 < 255; rep_i0 = rep_i0 + 1) {"));
    assert!(w.contains("textureSampleGrad"));
    assert!(w.contains("dpdx"));
    assert!(w.contains("dpdy"));
    assert!(w.contains("break;"));

    let paintblob = load_shader("fxc/paintblob_vs20.vcs", 0, 0);
    let w = convert_shader(&paintblob, Some("paintblob")).wgsl;
    assert!(w.contains("if ((bbuf[0].x != 0u)) {"));
    assert!(w.contains("a0.x = i32(round("));
    assert!(w.contains("c_local[u32(clamp(23 + a0.y, 0, 280))]"));
    assert!(w.contains("@vertex fn main(in: VertexInput) -> VertexOutput"));

    let psh = load_shader("psh/shadowmodel.vcs", 0, 0);
    let w = convert_shader(&psh, Some("shadowmodel_ps11")).wgsl;
    assert!(w.contains("textureSample(tex_s0, samp_s0, (t0).xy)"));
    assert!(w.contains("discard"));
    assert!(w.contains("mix("));
    assert!(w.contains("out.oC0 = r0;"));

    let blob_vs30 = load_shader("fxc/blob_vs30.vcs", 0, 0);
    let w = convert_shader(&blob_vs30, Some("blob_vs30")).wgsl;
    assert!(w.contains("} else {"));
    assert!(w.contains("if ((bbuf[0].x != 0u)) {"));

    let cloak_vs30 = load_shader("fxc/cloak_blended_pass_vs30.vcs", 0, 4);
    let w = convert_shader(&cloak_vs30, Some("cloak_vs30")).wgsl;
    assert!(w.contains("textureSampleLevel(tex_s0"));

    let vs11 = load_shader("vsh/shadowmodel.vcs", 2, 0);
    let w = convert_shader(&vs11, Some("shadowmodel_vs11")).wgsl;
    assert!(w.contains("@vertex fn main"));
    assert!(w.contains("c_local[u32(clamp("));
    assert!(w.contains("a0.x = i32(round("));

    let bloom = load_shader("fxc/bloom_ps20.vcs", 0, 0);
    let w = convert_shader(&bloom, Some("bloom_ps20")).wgsl;
    assert!(w.contains("textureSample(tex_s1, samp_s1, (in.t0).xy)"));
    assert!(w.contains("vec4<f32>(16.0, 1.0, 0.0, 0.0)"));
}

#[test]
fn all_v4_slices_decode_convert_and_validate() {
    let v4_files = [
        "psh/shadowmodel.vcs",
        "psh/worldvertextransition_editor.vcs",
        "vsh/shadowmodel.vcs",
        "vsh/vertexlitgeneric_flashlight_vs11.vcs",
        "vsh/worldvertextransition.vcs",
    ];
    let mut count = 0;
    for name in v4_files {
        let data = fs::read(vendor_shader(name)).unwrap();
        let vcs = parse_vcs(&data).unwrap();
        assert_eq!(vcs.header.version, 4);
        for stream in &vcs.streams {
            for blob in &stream.blobs {
                let sh = decode_bytecode(&blob.bytecode).unwrap();
                assert!(sh.profile.is_sm1());
                let conv = convert_shader(&sh, Some(name));
                assert!(conv.unsupported_opcodes.is_empty());
                assert!(conv.warnings.is_empty(), "{name}: {:?}", conv.warnings);
                validate(&conv.wgsl)
                    .unwrap_or_else(|e| panic!("{name} stream={} invalid: {e}\n{}", stream.static_combo_id, conv.wgsl));
                count += 1;
            }
        }
    }
    assert_eq!(count, 16);
}

#[test]
fn unsupported_known_opcodes_are_explicit() {
    let unsupported = vcs_core::unsupported_opcode_list();
    for expected in [16u16, 17, 20, 25, 27, 28, 33, 77, 94, 96] {
        assert!(
            unsupported.iter().any(|(code, _)| *code == expected),
            "expected opcode {expected} in unsupported list"
        );
    }
    assert!(vcs_core::opcode_supported(1));
    assert!(vcs_core::opcode_supported(95));
    assert!(!vcs_core::opcode_supported(27));

    // A synthetic shader using an unsupported opcode still produces valid WGSL
    // with an explicit unsupported list and a comment placeholder.
    let shader = Shader {
        profile: Profile::Ps20,
        version_token: 0xffff_0200,
        instructions: vec![Instruction {
            opcode: 16, // lit
            token: 0x0,
            operands: vec![],
            decl_token: None,
            immediate_words: vec![],
        }],
        ctabs: vec![],
    };
    let conv = convert_shader(&shader, Some("synthetic_lit"));
    assert_eq!(conv.unsupported_opcodes.len(), 1);
    assert_eq!(conv.unsupported_opcodes[0].name, "lit");
    assert!(conv.wgsl.contains("// unsupported opcode lit"));
    validate(&conv.wgsl).unwrap();
}
