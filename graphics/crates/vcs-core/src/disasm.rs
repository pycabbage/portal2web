//! D3D9 assembly-style disassembler for the typed IR.

use crate::bytecode::{op, opcode_name, Instruction, Operand, Profile, Shader, Stage};

const SWZ_COMP: [char; 4] = ['x', 'y', 'z', 'w'];

fn reg_type_name(profile: Profile, reg_type: u8, reg_num: u16) -> String {
    match reg_type {
        0 => format!("r{reg_num}"),
        1 => format!("v{reg_num}"),
        2 | 11 | 12 | 13 => format!("c{reg_num}"),
        3 => match profile.stage() {
            Stage::Vertex => format!("a{reg_num}"),
            Stage::Pixel => format!("t{reg_num}"),
        },
        4 => match profile.stage() {
            Stage::Vertex => match reg_num {
                0 => "oPos".to_string(),
                1 => "oFog".to_string(),
                2 => "oPts".to_string(),
                _ => format!("o{reg_num}"),
            },
            Stage::Pixel => format!("o{reg_num}"),
        },
        5 => format!("oD{reg_num}"),
        6 => {
            if profile.is_sm3() {
                format!("o{reg_num}")
            } else if profile.stage() == Stage::Vertex {
                format!("oT{reg_num}")
            } else {
                format!("o{reg_num}")
            }
        }
        7 => format!("i{reg_num}"),
        8 => format!("oC{reg_num}"),
        9 => "oDepth".to_string(),
        10 => format!("s{reg_num}"),
        14 => format!("b{reg_num}"),
        15 => "aL".to_string(),
        16 => format!("h{reg_num}"),
        17 => match reg_num {
            0 => "vPos".to_string(),
            1 => "vFace".to_string(),
            _ => format!("vMisc{reg_num}"),
        },
        18 => format!("l{reg_num}"),
        19 => format!("p{reg_num}"),
        _ => format!("reg{reg_type}_{reg_num}"),
    }
}

fn swizzle_suffix(sw: u8) -> String {
    if sw == 0xe4 {
        return String::new();
    }
    let mut s = String::from(".");
    for i in 0..4 {
        s.push(SWZ_COMP[((sw >> (2 * i)) & 3) as usize]);
    }
    s
}

fn writemask_suffix(mask: u8) -> String {
    if mask == 0xf {
        return String::new();
    }
    let mut s = String::from(".");
    for (i, c) in SWZ_COMP.iter().enumerate() {
        if mask & (1 << i) != 0 {
            s.push(*c);
        }
    }
    s
}

fn dst_shift_suffix(shift: u8) -> &'static str {
    match shift {
        1 => "_x2",
        2 => "_x4",
        3 => "_x8",
        11 => "_d2",
        12 => "_d4",
        13 => "_d8",
        _ => "",
    }
}

fn format_dst_operand(profile: Profile, op: &Operand) -> String {
    let mut s = reg_type_name(profile, op.reg_type(), op.reg_num());
    s.push_str(&writemask_suffix(op.writemask()));
    match op.dst_modifier() {
        0 => {}
        1 => s.push_str("_sat"),
        2 => s.push_str("_pp"),
        m => s.push_str(&format!("_mod{m}")),
    }
    s.push_str(dst_shift_suffix(op.dst_shift()));
    s
}

fn format_src_operand(profile: Profile, op: &Operand) -> String {
    let mut base = if let Some(addr) = op.relative_addr {
        let addr_ty = ((addr >> 28) & 7) | ((addr >> 8) & 0x18);
        let addr_num = addr & 0x7ff;
        let addr_name = reg_type_name(profile, addr_ty as u8, addr_num as u16);
        let comp = SWZ_COMP[(addr >> 16 & 3) as usize];
        let base_name = reg_type_name(profile, op.reg_type(), op.reg_num());
        format!("{base_name}[{addr_name}.{comp}]{}", swizzle_suffix(op.swizzle()))
    } else if op.is_relative() {
        // SM1.x implicit a0.x relative addressing.
        let base_name = reg_type_name(profile, op.reg_type(), op.reg_num());
        format!("{base_name}[a0.x]{}", swizzle_suffix(op.swizzle()))
    } else {
        let mut s = reg_type_name(profile, op.reg_type(), op.reg_num());
        s.push_str(&swizzle_suffix(op.swizzle()));
        s
    };
    let mod_bits = op.src_modifier();
    match mod_bits {
        0 => {}
        1 => base = format!("-{base}"),
        2 => base.push_str("_bias"),
        3 => base = format!("-{base}_bias"),
        4 => base.push_str("_bx2"),
        5 => base = format!("-{base}_bx2"),
        6 => base.push_str("_comp"),
        7 => base.push_str("_x2"),
        8 => base = format!("-{base}_x2"),
        9 => base.push_str("_dz"),
        10 => base.push_str("_dw"),
        11 => base = format!("abs({base})"),
        12 => base = format!("-abs({base})"),
        13 => base = format!("not_{base}"),
        m => base.push_str(&format!("_sm{m}")),
    }
    base
}

fn format_f32(v: f32) -> String {
    if v == 0.0 {
        if v.is_sign_negative() {
            "-0".to_string()
        } else {
            "0".to_string()
        }
    } else if v.is_finite() && v.fract() == 0.0 && v.abs() < 1.0e7 {
        format!("{}", v as i64)
    } else {
        format!("{v}")
    }
}

fn usage_name(usage: u32) -> &'static str {
    match usage {
        0 => "position",
        1 => "blendweight",
        2 => "blendindices",
        3 => "normal",
        4 => "psize",
        5 => "texcoord",
        6 => "tangent",
        7 => "binormal",
        8 => "tessfactor",
        9 => "positiont",
        10 => "color",
        11 => "fog",
        12 => "depth",
        13 => "sample",
        _ => "usage",
    }
}

fn format_dcl(profile: Profile, inst: &Instruction) -> String {
    let decl = inst.decl_token.unwrap_or(0);
    let dst = inst.operands[0];
    let dst_s = format_dst_operand(profile, &dst);
    let reg_type = dst.reg_type();
    if reg_type == 10 {
        let tex_type = (decl >> 27) & 0xf;
        let tname = match tex_type {
            1 => "1d",
            2 => "2d",
            3 => "cube",
            4 => "volume",
            _ => "tex",
        };
        return format!("dcl_{tname} {dst_s}");
    }
    if profile.stage() == Stage::Pixel && reg_type == 3 && !profile.is_sm3() {
        return format!("dcl {dst_s}");
    }
    let usage = decl & 0x1f;
    let idx = (decl >> 16) & 0xf;
    if idx == 0 {
        format!("dcl_{} {dst_s}", usage_name(usage))
    } else {
        format!("dcl_{}{} {dst_s}", usage_name(usage), idx)
    }
}

pub fn format_instruction(profile: Profile, inst: &Instruction) -> String {
    match inst.opcode {
        op::DCL => format_dcl(profile, inst),
        op::DEF => {
            let dst = format_dst_operand(profile, &inst.operands[0]);
            let vals: Vec<String> = inst
                .immediate_words
                .iter()
                .map(|&w| format_f32(f32::from_bits(w)))
                .collect();
            format!("def {dst}, {}", vals.join(", "))
        }
        op::DEFB => {
            let dst = format_dst_operand(profile, &inst.operands[0]);
            let vals: Vec<String> = inst
                .immediate_words
                .iter()
                .map(|&w| if w != 0 { "true".to_string() } else { "false".to_string() })
                .collect();
            format!("defb {dst}, {}", vals.join(", "))
        }
        op::DEFI => {
            let dst = format_dst_operand(profile, &inst.operands[0]);
            let vals: Vec<String> = inst
                .immediate_words
                .iter()
                .map(|&w| (w as i32).to_string())
                .collect();
            format!("defi {dst}, {}", vals.join(", "))
        }
        op::TEXLD if profile.is_sm1() => {
            format!("tex {}", format_dst_operand(profile, &inst.operands[0]))
        }
        op::TEXLD => {
            let name = if inst.is_texld_projective() {
                "texldp"
            } else {
                "texld"
            };
            let dst = format_dst_operand(profile, &inst.operands[0]);
            let src0 = format_src_operand(profile, &inst.operands[1]);
            let src1 = format_src_operand(profile, &inst.operands[2]);
            format!("{name} {dst}, {src0}, {src1}")
        }
        op::TEXKILL => {
            let src = &inst.operands[0];
            // TEXKILL's operand token uses the destination mask layout.
            format!("texkill {}", format_dst_operand(profile, src))
        }
        op::IF => format!("if {}", format_src_operand(profile, &inst.operands[0])),
        op::REP => format!("rep {}", format_src_operand(profile, &inst.operands[0])),
        op::IFC | op::BREAKC => {
            let cmp = inst.comparison();
            let a = format_src_operand(profile, &inst.operands[0]);
            let b = format_src_operand(profile, &inst.operands[1]);
            let base = if inst.opcode == op::IFC { "ifc" } else { "breakc" };
            format!("{base}_{} {a}, {b}", cmp.name())
        }
        op::ELSE | op::ENDIF | op::ENDREP | op::ENDLOOP | op::BREAK | op::RET => {
            inst.name().to_string()
        }
        _ => {
            let mut args: Vec<String> = Vec::with_capacity(inst.operands.len());
            for (i, operand) in inst.operands.iter().enumerate() {
                if i == 0 && is_dest_instruction(inst.opcode) {
                    args.push(format_dst_operand(profile, operand));
                } else if inst.opcode == op::MOVA && i == 0 {
                    args.push(format_dst_operand(profile, operand));
                } else {
                    args.push(format_src_operand(profile, operand));
                }
            }
            if args.is_empty() {
                opcode_name(inst.opcode).to_string()
            } else {
                format!("{} {}", opcode_name(inst.opcode), args.join(", "))
            }
        }
    }
}

pub fn is_dest_instruction(opcode: u16) -> bool {
    !matches!(
        opcode,
        op::NOP
            | op::IF
            | op::IFC
            | op::ELSE
            | op::ENDIF
            | op::ENDREP
            | op::ENDLOOP
            | op::BREAK
            | op::BREAKC
            | op::BREAKP
            | op::REP
            | op::LOOP
            | op::RET
            | op::CALL
            | op::LABEL
            | op::DEF
            | op::DEFB
            | op::DEFI
            | op::DCL
    )
}

/// Render a decoded sub-blob in DX9 assembly-like syntax.
pub fn disasm_shader(shader: &Shader) -> String {
    let mut lines = Vec::with_capacity(shader.instructions.len() + 2);
    lines.push(shader.profile.name().to_string());
    for inst in &shader.instructions {
        lines.push(format_instruction(shader.profile, inst));
    }
    lines.push("end".to_string());
    lines.join("\n")
}
