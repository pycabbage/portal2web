//! DX9 shader IR -> WGSL emitter.
//!
//! The generated WGSL is a single entry point (`main`) with explicit bindings:
//! - group(0) binding(0): `cbuf: array<vec4<f32>, N>` (D3D9 float constants)
//! - group(0) binding(1): `bbuf: array<vec4<u32>, NB>` (D3D9 bool constants)
//! - group(0) binding(2): `ibuf: array<vec4<i32>, NI>` (D3D9 int constants)
//! - group(1) binding(s): texture `tex_s{s}` and sampler `samp_s{s}`.
//!
//! This is intentionally a shader-local emitter: pipeline state mapping
//! (sampler filter/wrap, VS/PS linkage beyond fixed location numbers, fixed
//! function state) is the host shim's responsibility.

use crate::bytecode::{
    op, opcode_name, Instruction, Operand, Profile, Shader, Stage,
};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, Serialize)]
pub struct UnsupportedOp {
    pub opcode: u16,
    pub name: String,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct ConvertedShader {
    pub wgsl: String,
    pub unsupported_opcodes: Vec<UnsupportedOp>,
    pub warnings: Vec<String>,
    pub instruction_count: usize,
}

/// D3D9 opcodes implemented by the WGSL emitter.
pub const SUPPORTED_OPCODES: &[(u16, &str)] = &[
    (op::NOP, "nop"),
    (op::MOV, "mov"),
    (op::ADD, "add"),
    (op::SUB, "sub"),
    (op::MAD, "mad"),
    (op::MUL, "mul"),
    (op::RCP, "rcp"),
    (op::RSQ, "rsq"),
    (op::DP3, "dp3"),
    (op::DP4, "dp4"),
    (op::MIN, "min"),
    (op::MAX, "max"),
    (op::SLT, "slt"),
    (op::SGE, "sge"),
    (op::EXP, "exp"),
    (op::LOG, "log"),
    (op::LRP, "lrp"),
    (op::FRC, "frc"),
    (op::POW, "pow"),
    (op::ABS, "abs"),
    (op::NRM, "nrm"),
    (op::SINCOS, "sincos"),
    (op::REP, "rep"),
    (op::ENDREP, "endrep"),
    (op::IF, "if"),
    (op::IFC, "ifc"),
    (op::ELSE, "else"),
    (op::ENDIF, "endif"),
    (op::BREAK, "break"),
    (op::BREAKC, "breakc"),
    (op::MOVA, "mova"),
    (op::DEFB, "defb"),
    (op::DEFI, "defi"),
    (op::DCL, "dcl"),
    (op::DEF, "def"),
    (op::TEXKILL, "texkill"),
    (op::TEXLD, "texld"),
    (op::TEXLDD, "texldd"),
    (op::TEXLDL, "texldl"),
    (op::CMP, "cmp"),
    (op::DP2ADD, "dp2add"),
    (op::DSX, "dsx"),
    (op::DSY, "dsy"),
];

/// All opcode numbers known to this crate's disassembler table.
pub const KNOWN_OPCODES: &[(u16, &str)] = &[
    (0, "nop"), (1, "mov"), (2, "add"), (3, "sub"), (4, "mad"), (5, "mul"),
    (6, "rcp"), (7, "rsq"), (8, "dp3"), (9, "dp4"), (10, "min"), (11, "max"),
    (12, "slt"), (13, "sge"), (14, "exp"), (15, "log"), (16, "lit"), (17, "dst"),
    (18, "lrp"), (19, "frc"), (20, "m4x4"), (21, "m4x3"), (22, "m3x4"),
    (23, "m3x3"), (24, "m3x2"), (25, "call"), (26, "callnz"), (27, "loop"),
    (28, "ret"), (29, "endloop"), (30, "label"), (31, "dcl"), (32, "pow"),
    (33, "crs"), (34, "sgn"), (35, "abs"), (36, "nrm"), (37, "sincos"),
    (38, "rep"), (39, "endrep"), (40, "if"), (41, "ifc"), (42, "else"),
    (43, "endif"), (44, "break"), (45, "breakc"), (46, "mova"), (47, "defb"),
    (48, "defi"), (64, "texcoord"), (65, "texkill"), (66, "texld"),
    (67, "texbem"), (68, "texbeml"), (69, "texreg2ar"), (70, "texreg2gb"),
    (71, "texm3x2pad"), (72, "texm3x2tex"), (73, "texm3x3pad"),
    (74, "texm3x3tex"), (75, "texm3x3spec"), (76, "texm3x3vspec"),
    (77, "expp"), (78, "logp"), (79, "cnd"), (81, "def"), (82, "texreg2rgb"),
    (83, "texdp3tex"), (84, "texm3x2depth"), (85, "texdp3"), (86, "texm3x3"),
    (87, "texdepth"), (88, "cmp"), (89, "bem"), (90, "dp2add"), (91, "dsx"),
    (92, "dsy"), (93, "texldd"), (94, "setp"), (95, "texldl"), (96, "breakp"),
];

pub fn opcode_supported(opcode: u16) -> bool {
    SUPPORTED_OPCODES.iter().any(|&(code, _)| code == opcode)
}

pub fn unsupported_opcode_list() -> Vec<(u16, &'static str)> {
    KNOWN_OPCODES
        .iter()
        .copied()
        .filter(|(code, _)| !opcode_supported(*code))
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TexType {
    Tex1D,
    Tex2D,
    TexCube,
    Tex3D,
}

impl TexType {
    fn wgsl(self) -> &'static str {
        match self {
            TexType::Tex1D => "texture_2d<f32>", // 1D path not present in corpus; keep validation-safe
            TexType::Tex2D => "texture_2d<f32>",
            TexType::TexCube => "texture_cube<f32>",
            TexType::Tex3D => "texture_3d<f32>",
        }
    }
    fn coord_vec(self) -> &'static str {
        match self {
            TexType::Tex2D | TexType::Tex1D => "xy",
            TexType::TexCube | TexType::Tex3D => "xyz",
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct DeclSemantic {
    usage: u32,
    usage_index: u32,
}

#[derive(Debug, Clone)]
struct OutputField {
    name: String,
    location: Option<u32>,
    is_depth: bool,
}

#[derive(Debug, Clone)]
struct InputField {
    name: String,
    location: u32,
}


fn wgsl_float(bits: u32) -> String {
    let v = f32::from_bits(bits);
    if v.is_nan() || v.is_infinite() {
        format!("bitcast<f32>({bits}u)")
    } else {
        let s = format!("{v:?}");
        if s.contains('.') || s.contains('e') || s.contains('E') {
            s
        } else {
            format!("{s}.0")
        }
    }
}

struct Emitter<'a> {
    shader: &'a Shader,
    profile: Profile,
    meta: String,
    defs_f32: BTreeMap<u16, [u32; 4]>,
    defs_i32: BTreeMap<u16, [i32; 4]>,
    defs_bool: BTreeMap<u16, [bool; 4]>,
    sampler_types: BTreeMap<u16, TexType>,
    input_decls: BTreeMap<(u8, u16), DeclSemantic>,
    output_decls: BTreeMap<(u8, u16), DeclSemantic>,
    used_temps: BTreeSet<u16>,
    used_addr: BTreeSet<u16>,
    used_inputs: BTreeSet<(u8, u16)>,
    used_vs_outputs: BTreeSet<(u8, u16)>,
    used_ps_outputs: BTreeSet<(u8, u16)>,
    used_samplers: BTreeSet<u16>,
    used_misc: BTreeSet<u16>,
    max_const: Option<u16>,
    max_bool: Option<u16>,
    max_int: Option<u16>,
    relative_const: bool,
    relative_base_max: u16,
    use_const_array: bool,
    const_count: usize,
    bool_count: usize,
    int_count: usize,
    input_fields: Vec<InputField>,
    input_field_keys: BTreeMap<(u8, u16), String>,
    vs_output_fields: BTreeMap<(u8, u16), OutputField>,
    ps_output_fields: BTreeMap<(u8, u16), OutputField>,
    uses_vpos: bool,
    uses_vface: bool,
    warnings: Vec<String>,
    unsupported: BTreeMap<u16, usize>,
    temp_counter: usize,
    loop_counter: usize,
    wrote_explicit_ps_output: bool,
    body: String,
    indent: usize,
}

fn semantic_interstage_location(usage: u32, idx: u32) -> u32 {
    match usage {
        5 => idx & 0x7,        // texcoordN -> N (0..7)
        10 => 8 + (idx & 0x1), // colorN -> 8..9
        0 => 10,               // position (inter-stage rarely used directly)
        _ => (10 + (usage & 3) + (idx & 1)) & 0xf,
    }
}

fn vertex_input_location(usage: u32, idx: u32) -> u32 {
    match usage {
        0 => 0,                // position
        1 => 1,                // blendweight
        2 => 2,                // blendindices
        3 => 3,                // normal
        4 => 4,                // psize
        5 => 5 + (idx & 0x7),  // texcoord0..7 -> 5..12
        6 => 13,               // tangent
        7 => 14,               // binormal
        10 => 15,              // color0
        _ => 12,
    }
}

fn parse_decl_semantic(decl_token: u32) -> DeclSemantic {
    DeclSemantic {
        usage: decl_token & 0x1f,
        usage_index: (decl_token >> 16) & 0xf,
    }
}

fn parse_tex_type(decl_token: u32) -> TexType {
    match (decl_token >> 27) & 0xf {
        3 => TexType::TexCube,
        4 => TexType::Tex3D,
        1 => TexType::Tex1D,
        _ => TexType::Tex2D,
    }
}

fn swizzle_string(sw: u8) -> Option<String> {
    if sw == 0xe4 {
        return None;
    }
    const C: [char; 4] = ['x', 'y', 'z', 'w'];
    let mut s = String::with_capacity(4);
    for i in 0..4 {
        s.push(C[((sw >> (2 * i)) & 3) as usize]);
    }
    Some(s)
}

fn is_dest_instruction(opcode: u16) -> bool {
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

impl<'a> Emitter<'a> {
    fn new(shader: &'a Shader, meta: String) -> Self {
        Emitter {
            shader,
            profile: shader.profile,
            meta,
            defs_f32: BTreeMap::new(),
            defs_i32: BTreeMap::new(),
            defs_bool: BTreeMap::new(),
            sampler_types: BTreeMap::new(),
            input_decls: BTreeMap::new(),
            output_decls: BTreeMap::new(),
            used_temps: BTreeSet::new(),
            used_addr: BTreeSet::new(),
            used_inputs: BTreeSet::new(),
            used_vs_outputs: BTreeSet::new(),
            used_ps_outputs: BTreeSet::new(),
            used_samplers: BTreeSet::new(),
            used_misc: BTreeSet::new(),
            max_const: None,
            max_bool: None,
            max_int: None,
            relative_const: false,
            relative_base_max: 0,
            use_const_array: false,
            const_count: 1,
            bool_count: 0,
            int_count: 0,
            input_fields: Vec::new(),
            input_field_keys: BTreeMap::new(),
            vs_output_fields: BTreeMap::new(),
            ps_output_fields: BTreeMap::new(),
            uses_vpos: false,
            uses_vface: false,
            warnings: Vec::new(),
            unsupported: BTreeMap::new(),
            temp_counter: 0,
            loop_counter: 0,
            wrote_explicit_ps_output: false,
            body: String::new(),
            indent: 1,
        }
    }

    fn warn(&mut self, msg: impl Into<String>) {
        let msg = msg.into();
        if !self.warnings.contains(&msg) {
            self.warnings.push(msg);
        }
    }

    fn scan(&mut self) {
        let profile = self.profile;
        // CTAB constant registers also inform the uniform array size.
        let mut ctab_max_const = 0u32;
        for ctab in &self.shader.ctabs {
            for c in &ctab.constants {
                let end = c.register_end();
                match c.register_set {
                    2 => ctab_max_const = ctab_max_const.max(end),
                    0 => {
                        self.max_bool = Some(self.max_bool.map_or(c.register_index, |m| m.max(c.register_index)));
                    }
                    1 => {
                        self.max_int = Some(self.max_int.map_or(c.register_index, |m| m.max(c.register_index)));
                    }
                    3 => {
                        self.used_samplers.insert(c.register_index);
                    }
                    _ => {}
                }
            }
        }
        for inst in &self.shader.instructions {
            match inst.opcode {
                op::DCL => {
                    let decl = inst.decl_token.unwrap_or(0);
                    if let Some(dst) = inst.operands.first() {
                        let ty = dst.reg_type();
                        let num = dst.reg_num();
                        match ty {
                            10 => {
                                self.sampler_types.insert(num, parse_tex_type(decl));
                                self.used_samplers.insert(num);
                            }
                            1 | 3 | 17 => {
                                let sem = parse_decl_semantic(decl);
                                self.input_decls.insert((ty, num), sem);
                                if ty == 17 {
                                    self.used_misc.insert(num);
                                } else {
                                    self.used_inputs.insert((ty, num));
                                }
                            }
                            4 | 5 | 6 | 8 | 9 => {
                                let sem = parse_decl_semantic(decl);
                                self.output_decls.insert((ty, num), sem);
                                if profile.stage() == Stage::Vertex {
                                    self.used_vs_outputs.insert((ty, num));
                                } else {
                                    self.used_ps_outputs.insert((ty, num));
                                }
                            }
                            _ => {}
                        }
                    }
                    continue;
                }
                op::DEF => {
                    if let Some(dst) = inst.operands.first() {
                        let num = dst.reg_num();
                        if let Some(&word) = inst.immediate_words.first() {
                            let _ = word;
                        }
                        let mut vals = [0u32; 4];
                        for (i, w) in inst.immediate_words.iter().take(4).enumerate() {
                            vals[i] = *w;
                        }
                        self.defs_f32.insert(num, vals);
                        self.max_const = Some(self.max_const.map_or(num, |m| m.max(num)));
                    }
                    continue;
                }
                op::DEFI => {
                    if let Some(dst) = inst.operands.first() {
                        let num = dst.reg_num();
                        let mut vals = [0i32; 4];
                        for (i, w) in inst.immediate_words.iter().take(4).enumerate() {
                            vals[i] = *w as i32;
                        }
                        self.defs_i32.insert(num, vals);
                        self.max_int = Some(self.max_int.map_or(num, |m| m.max(num)));
                    }
                    continue;
                }
                op::DEFB => {
                    if let Some(dst) = inst.operands.first() {
                        let num = dst.reg_num();
                        let mut vals = [false; 4];
                        for (i, w) in inst.immediate_words.iter().take(4).enumerate() {
                            vals[i] = *w != 0;
                        }
                        self.defs_bool.insert(num, vals);
                        self.max_bool = Some(self.max_bool.map_or(num, |m| m.max(num)));
                    }
                    continue;
                }
                _ => {}
            }
            let is_dest = is_dest_instruction(inst.opcode);
            let forbid_dest_relative = inst.opcode == op::TEXKILL;
            for (oi, operand) in inst.operands.iter().enumerate() {
                let is_write = is_dest && oi == 0 && !forbid_dest_relative;
                self.note_operand(operand, is_write);
            }
            if inst.opcode == op::TEXLD {
                if profile.is_sm1() {
                    if let Some(dst) = inst.operands.first() {
                        let ty = dst.reg_type();
                        if ty == 3 {
                            let idx = dst.reg_num();
                            self.used_samplers.insert(idx);
                            self.used_inputs.insert((3, idx));
                        }
                    }
                } else if let Some(sampler) = inst.operands.get(2) {
                    if sampler.reg_type() == 10 {
                        self.used_samplers.insert(sampler.reg_num());
                    }
                }
            }
        }
        {
            let m16 = ctab_max_const.min(u16::MAX as u32) as u16;
            self.max_const = Some(self.max_const.map_or(m16, |x| x.max(m16)));
        }
        self.use_const_array = self.relative_const;
        let rel_size = if self.relative_const {
            self.relative_base_max.saturating_add(256) as usize
        } else {
            0
        };
        self.const_count = (self.max_const.map(|m| m as usize + 1).unwrap_or(1)).max(rel_size).max(1);
        self.bool_count = self.max_bool.map(|m| m as usize + 1).unwrap_or(0).max(if self.defs_bool.is_empty() { 0 } else { self.defs_bool.len() });
        self.int_count = self.max_int.map(|m| m as usize + 1).unwrap_or(0).max(if self.defs_i32.is_empty() { 0 } else { self.defs_i32.len() });
        self.build_interfaces();
    }

    fn note_operand(&mut self, operand: &Operand, is_dest: bool) {
        let ty = operand.reg_type();
        let num = operand.reg_num();
        if operand.is_relative() {
            self.relative_const = true;
            self.relative_base_max = self.relative_base_max.max(num);
            if let Some(addr) = operand.relative_addr {
                let addr_ty = ((addr >> 28) & 7) | ((addr >> 8) & 0x18);
                if addr_ty == 3 {
                    self.used_addr.insert((addr & 0x7ff) as u16);
                }
            } else {
                self.used_addr.insert(0);
            }
        }
        match ty {
            0 => {
                self.used_temps.insert(num);
            }
            1 => {
                self.used_inputs.insert((1, num));
            }
            2 | 11 | 12 | 13 => {
                self.max_const = Some(self.max_const.map_or(num, |m| m.max(num)));
            }
            3 => {
                if self.profile.stage() == Stage::Vertex {
                    self.used_addr.insert(num);
                } else {
                    self.used_inputs.insert((3, num));
                }
            }
            4 | 5 | 6 => {
                if self.profile.stage() == Stage::Vertex {
                    self.used_vs_outputs.insert((ty, num));
                } else if !is_dest {
                    self.used_misc.insert(0);
                }
            }
            7 => {
                self.max_int = Some(self.max_int.map_or(num, |m| m.max(num)));
            }
            8 | 9 => {
                if self.profile.stage() == Stage::Pixel {
                    self.used_ps_outputs.insert((ty, num));
                    if is_dest {
                        self.wrote_explicit_ps_output = true;
                    }
                } else {
                    self.used_vs_outputs.insert((ty, num));
                }
            }
            10 => {
                self.used_samplers.insert(num);
            }
            14 => {
                self.max_bool = Some(self.max_bool.map_or(num, |m| m.max(num)));
            }
            17 => {
                self.used_misc.insert(num);
            }
            _ => {}
        }
    }

    fn build_interfaces(&mut self) {
        let profile = self.profile;
        // Input fields (VS inputs, PS inputs, and implicit PS inputs).
        let mut used_locations = BTreeSet::new();
        let keys: Vec<(u8, u16)> = self.used_inputs.iter().copied().collect();
        for (ty, num) in keys {
            let name = match ty {
                3 => format!("t{num}"),
                _ => format!("v{num}"),
            };
            let fallback_loc = match profile.stage() {
                Stage::Vertex => name
                    .strip_prefix('v')
                    .and_then(|s| s.parse::<u32>().ok())
                    .unwrap_or(num as u32),
                Stage::Pixel => match ty {
                    3 => num as u32,
                    1 => 8 + num as u32,
                    _ => num as u32,
                },
            };
            let loc = if let Some(sem) = self.input_decls.get(&(ty, num)) {
                match profile {
                    Profile::Ps30 => semantic_interstage_location(sem.usage, sem.usage_index),
                    Profile::Vs30 => vertex_input_location(sem.usage, sem.usage_index),
                    Profile::Vs20 | Profile::Vs11 => {
                        if profile.stage() == Stage::Vertex {
                            vertex_input_location(sem.usage, sem.usage_index)
                        } else {
                            fallback_loc
                        }
                    }
                    _ => fallback_loc,
                }
            } else {
                fallback_loc
            };
            let mut loc = loc & 0xf;
            if used_locations.contains(&loc) {
                let mut found = None;
                for cand in 0..16u32 {
                    if !used_locations.contains(&cand) {
                        found = Some(cand);
                        break;
                    }
                }
                loc = found.unwrap_or(loc);
            }
            used_locations.insert(loc);
            self.input_fields.push(InputField {
                name: name.clone(),
                location: loc,
            });
            self.input_field_keys.insert((ty, num), name);
        }
        // For PS1.1, t# registers are both input and local texture registers.
        if profile == Profile::Ps11 {
            let r0_needed = self.used_temps.contains(&0) || self.wrote_explicit_ps_output;
            if r0_needed {
                self.used_temps.insert(0);
            }
        }
        // VS output fields.
        if profile.stage() == Stage::Vertex {
            let keys: Vec<(u8, u16)> = self.used_vs_outputs.iter().copied().collect();
            let mut locs = BTreeSet::new();
            for (ty, num) in keys {
                let decl_sem = self.output_decls.get(&(ty, num)).copied();
                let is_position = (ty == 4 && num == 0)
                    || (ty == 6 && decl_sem.map(|s| s.usage == 0).unwrap_or(false))
                    || (ty == 6 && profile.is_sm3() && num == 0 && decl_sem.is_some() && decl_sem.unwrap().usage == 0);
                if is_position {
                    self.vs_output_fields.insert(
                        (ty, num),
                        OutputField {
                            name: "position".to_string(),
                            location: None,
                            is_depth: false,
                        },
                    );
                    continue;
                }
                let name = match ty {
                    4 => match num {
                        1 => "oFog".to_string(),
                        2 => "oPts".to_string(),
                        _ => format!("o{num}"),
                    },
                    5 => format!("oD{num}"),
                    6 => {
                        if profile.is_sm3() {
                            format!("o{num}")
                        } else {
                            format!("oT{num}")
                        }
                    }
                    _ => format!("o{num}"),
                };
                let mut loc = match ty {
                    4 => {
                        if num == 1 { 14 } else { 15 }
                    }
                    5 => 8 + (num as u32 & 1),
                    6 => {
                        if profile.is_sm3() {
                            if let Some(sem) = decl_sem {
                                semantic_interstage_location(sem.usage, sem.usage_index)
                            } else {
                                num as u32 & 0xf
                            }
                        } else {
                            num as u32 & 0x7
                        }
                    }
                    _ => num as u32 & 0xf,
                };
                loc &= 0xf;
                if locs.contains(&loc) {
                    if let Some(free) = (0..16u32).find(|c| !locs.contains(c)) {
                        loc = free;
                    }
                }
                locs.insert(loc);
                self.vs_output_fields.insert(
                    (ty, num),
                    OutputField {
                        name,
                        location: Some(loc),
                        is_depth: false,
                    },
                );
            }
        }
        // PS output fields.
        if profile.stage() == Stage::Pixel {
            let keys: Vec<(u8, u16)> = self.used_ps_outputs.iter().copied().collect();
            let mut locs = BTreeSet::new();
            for (ty, num) in keys {
                if ty == 9 {
                    self.ps_output_fields.insert(
                        (ty, num),
                        OutputField {
                            name: "depth".to_string(),
                            location: None,
                            is_depth: true,
                        },
                    );
                } else if ty == 8 {
                    let mut loc = num as u32 & 0xf;
                    if locs.contains(&loc) {
                        if let Some(free) = (0..16u32).find(|c| !locs.contains(c)) {
                            loc = free;
                        }
                    }
                    locs.insert(loc);
                    self.ps_output_fields.insert(
                        (ty, num),
                        OutputField {
                            name: format!("oC{num}"),
                            location: Some(loc),
                            is_depth: false,
                        },
                    );
                }
            }
            if profile == Profile::Ps11 && self.ps_output_fields.is_empty() {
                self.ps_output_fields.insert(
                    (8, 0),
                    OutputField {
                        name: "oC0".to_string(),
                        location: Some(0),
                        is_depth: false,
                    },
                );
            }
            if self.ps_output_fields.is_empty() {
                self.ps_output_fields.insert(
                    (8, 0),
                    OutputField {
                        name: "oC0".to_string(),
                        location: Some(0),
                        is_depth: false,
                    },
                );
            }
        }
        self.uses_vpos = self.used_misc.contains(&0);
        self.uses_vface = self.used_misc.contains(&1);
    }

    fn const_expr(&mut self, operand: &Operand) -> String {
        let base = operand.reg_num();
        if operand.is_relative() {
            self.use_const_array = true;
            let comp = if let Some(addr) = operand.relative_addr {
                const C: [&str; 4] = ["x", "y", "z", "w"];
                C[((addr >> 16) & 3) as usize]
            } else {
                "x"
            };
            let addr_num = operand
                .relative_addr
                .map(|a| (a & 0x7ff) as u16)
                .unwrap_or(0);
            self.used_addr.insert(addr_num);
            let n = self.const_count.max(1);
            format!(
                "c_local[u32(clamp({base} + a{addr_num}.{comp}, 0, {}))]",
                n - 1
            )
        } else if let Some(vals) = self.defs_f32.get(&base) {
            format!(
                "vec4<f32>({}, {}, {}, {})",
                wgsl_float(vals[0]),
                wgsl_float(vals[1]),
                wgsl_float(vals[2]),
                wgsl_float(vals[3])
            )
        } else if self.use_const_array {
            format!("c_local[{base}]")
        } else {
            format!("cbuf[{base}]")
        }
    }

    fn int_scalar_expr(&mut self, operand: &Operand) -> String {
        let num = operand.reg_num();
        if let Some(vals) = self.defs_i32.get(&num) {
            return vals[0].to_string();
        }
        if self.int_count > num as usize {
            format!("ibuf[{num}].x")
        } else {
            self.warn(format!("int constant i{num} not in uniform range"));
            "0".to_string()
        }
    }

    fn int_vec_expr(&mut self, operand: &Operand) -> String {
        let num = operand.reg_num();
        if let Some(vals) = self.defs_i32.get(&num) {
            format!(
                "vec4<i32>({}, {}, {}, {})",
                vals[0], vals[1], vals[2], vals[3]
            )
        } else {
            format!("ibuf[{num}]")
        }
    }

    fn bool_scalar_expr(&mut self, operand: &Operand) -> String {
        let ty = operand.reg_type();
        let num = operand.reg_num();
        if ty == 14 {
            if let Some(vals) = self.defs_bool.get(&num) {
                return vals[0].to_string();
            }
            return format!("(bbuf[{num}].x != 0u)");
        }
        if ty == 0 {
            let src = self.src_expr(operand);
            return format!("any(({src}) != vec4<f32>(0.0))");
        }
        if ty == 19 {
            // Predicate registers are not emitted; treat as false.
            self.warn("predicate register read treated as false");
            return "false".to_string();
        }
        let src = self.src_expr(operand);
        format!("any(({src}) != vec4<f32>(0.0))")
    }

    fn src_expr(&mut self, operand: &Operand) -> String {
        let ty = operand.reg_type();
        let num = operand.reg_num();
        let mut base = match ty {
            0 => format!("r{num}"),
            1 => match self.input_field_keys.get(&(1, num)) {
                Some(name) => format!("in.{name}"),
                None => {
                    self.warn(format!("undeclared input v{num}"));
                    "vec4<f32>(0.0)".to_string()
                }
            },
            2 | 11 | 12 | 13 => self.const_expr(operand),
            3 => {
                if self.profile.stage() == Stage::Vertex {
                    format!("vec4<f32>(a{num})")
                } else if self.profile == Profile::Ps11 {
                    format!("t{num}")
                } else {
                    match self.input_field_keys.get(&(3, num)) {
                        Some(name) => format!("in.{name}"),
                        None => {
                            self.warn(format!("undeclared input t{num}"));
                            "vec4<f32>(0.0)".to_string()
                        }
                    }
                }
            }
            4 | 5 | 6 => {
                if let Some(f) = self.vs_output_fields.get(&(ty, num)) {
                    if f.name == "position" {
                        "out.position".to_string()
                    } else {
                        format!("out.{}", f.name)
                    }
                } else {
                    "vec4<f32>(0.0)".to_string()
                }
            }
            7 => {
                let v = self.int_vec_expr(operand);
                format!("vec4<f32>(f32(({v}).x), f32(({v}).y), f32(({v}).z), f32(({v}).w))")
            }
            8 => {
                if let Some(f) = self.ps_output_fields.get(&(8, num)) {
                    format!("out.{}", f.name)
                } else {
                    format!("out.oC{num}")
                }
            }
            9 => "vec4<f32>(out.depth)".to_string(),
            10 => "vec4<f32>(0.0)".to_string(),
            14 => {
                let b = self.bool_scalar_expr(operand);
                format!("vec4<f32>(select(0.0, 1.0, {b}))")
            }
            17 => match num {
                0 => "in.position".to_string(),
                1 => "vec4<f32>(select(-1.0, 1.0, in.front_facing))".to_string(),
                _ => "vec4<f32>(0.0)".to_string(),
            },
            19 => {
                self.warn("predicate register source treated as zero");
                "vec4<f32>(0.0)".to_string()
            }
            _ => {
                self.warn(format!("unsupported register type {ty}"));
                "vec4<f32>(0.0)".to_string()
            }
        };
        if let Some(sw) = swizzle_string(operand.swizzle()) {
            if sw != "xyzw" {
                base = format!("({base}).{sw}");
            }
        }
        let modifier = operand.src_modifier();
        if modifier != 0 {
            base = match modifier {
                1 => format!("(-({base}))"),
                2 => format!("(({base}) - vec4<f32>(0.5))"),
                3 => format!("(vec4<f32>(0.5) - ({base}))"),
                4 => format!("(({base}) * 2.0 - vec4<f32>(1.0))"),
                5 => format!("(vec4<f32>(1.0) - ({base}) * 2.0)"),
                6 => format!("(vec4<f32>(1.0) - ({base}))"),
                7 => format!("(({base}) * 2.0)"),
                8 => format!("(({base}) * -2.0)"),
                9 => format!(
                    "vec4<f32>(({base}).x / ({base}).z, ({base}).y / ({base}).z, ({base}).z, ({base}).w)"
                ),
                10 => format!(
                    "vec4<f32>(({base}).xyz / vec3<f32>(({base}).w), ({base}).w)"
                ),
                11 => format!("abs({base})"),
                12 => format!("(-abs({base}))"),
                13 => format!("(vec4<f32>(1.0) - ({base}))"),
                _ => {
                    self.warn(format!("unknown source modifier {modifier}"));
                    base
                }
            };
        }
        base
    }

    fn apply_dst_modifiers(&self, value: String, dst: &Operand) -> String {
        let mut v = value;
        match dst.dst_modifier() {
            0 => {}
            1 => v = format!("clamp({v}, vec4<f32>(0.0), vec4<f32>(1.0))"),
            2 => {} // partial precision hint
            m => {
                // Unknown destination modifier: keep value but leave a comment-safe no-op.
                let _ = m;
            }
        }
        match dst.dst_shift() {
            0 => {}
            1 => v = format!("(({v}) * 2.0)"),
            2 => v = format!("(({v}) * 4.0)"),
            3 => v = format!("(({v}) * 8.0)"),
            11 => v = format!("(({v}) / 2.0)"),
            12 => v = format!("(({v}) / 4.0)"),
            13 => v = format!("(({v}) / 8.0)"),
            s => {
                let _ = s;
            }
        }
        v
    }

    fn dst_lvalue(&mut self, dst: &Operand) -> Option<String> {
        let ty = dst.reg_type();
        let num = dst.reg_num();
        match ty {
            0 => Some(format!("r{num}")),
            3 => {
                if self.profile.stage() == Stage::Vertex {
                    Some(format!("a{num}"))
                } else if self.profile == Profile::Ps11 {
                    Some(format!("t{num}"))
                } else {
                    self.warn("write to PS input texture register ignored");
                    None
                }
            }
            4 | 5 | 6 => {
                if let Some(f) = self.vs_output_fields.get(&(ty, num)) {
                    if f.name == "position" {
                        Some("out.position".to_string())
                    } else {
                        Some(format!("out.{}", f.name))
                    }
                } else {
                    let fname = match ty {
                        4 => match num {
                            0 => "position".to_string(),
                            1 => "oFog".to_string(),
                            _ => format!("o{num}"),
                        },
                        5 => format!("oD{num}"),
                        6 => {
                            if self.profile.is_sm3() {
                                format!("o{num}")
                            } else {
                                format!("oT{num}")
                            }
                        }
                        _ => format!("o{num}"),
                    };
                    let is_pos = fname == "position";
                    Some(if is_pos {
                        "out.position".to_string()
                    } else {
                        format!("out.{fname}")
                    })
                }
            }
            8 => {
                if let Some(f) = self.ps_output_fields.get(&(8, num)) {
                    Some(format!("out.{}", f.name))
                } else {
                    Some(format!("out.oC{num}"))
                }
            }
            9 => Some("out.depth".to_string()),
            _ => {
                self.warn(format!("write to unsupported destination register type {ty}"));
                None
            }
        }
    }

    fn assign_dst(&mut self, dst: &Operand, value: String) {
        let ty = dst.reg_type();
        let num = dst.reg_num();
        let mask = dst.writemask();
        if mask == 0 {
            // D3D9 mask 0 represents all components in some contexts.
        }
        let eff_mask = if mask == 0 { 0xf } else { mask };
        let is_addr = ty == 3 && self.profile.stage() == Stage::Vertex;
        if is_addr {
            let lvalue = format!("a{num}");
            let value = self.apply_dst_modifiers(value, dst);
            let tmp = format!("v_tmp{}", self.temp_counter);
            self.temp_counter += 1;
            self.line(&format!("let {tmp} = {value};"));
            const C: [char; 4] = ['x', 'y', 'z', 'w'];
            for (i, c) in C.iter().enumerate() {
                if eff_mask & (1 << i) != 0 {
                    self.line(&format!("{lvalue}.{c} = i32(round(({tmp}).{c}));"));
                }
            }
            return;
        }
        let Some(lvalue) = self.dst_lvalue(dst) else {
            return;
        };
        let is_depth = ty == 9 && self.profile.stage() == Stage::Pixel;
        let value = self.apply_dst_modifiers(value, dst);
        if is_depth {
            self.line(&format!("{lvalue} = ({value}).x;"));
            self.wrote_explicit_ps_output = true;
            return;
        }
        if ty == 8 && self.profile.stage() == Stage::Pixel {
            self.wrote_explicit_ps_output = true;
        }
        if eff_mask == 0xf {
            self.line(&format!("{lvalue} = {value};"));
        } else {
            let tmp = format!("v_tmp{}", self.temp_counter);
            self.temp_counter += 1;
            self.line(&format!("let {tmp} = {value};"));
            for (i, c) in ['x', 'y', 'z', 'w'].iter().enumerate() {
                if eff_mask & (1 << i) != 0 {
                    self.line(&format!("{lvalue}.{c} = ({tmp}).{c};"));
                }
            }
        }
    }

    fn compare_expr(&mut self, inst: &Instruction) -> Option<String> {
        if inst.operands.len() < 2 {
            self.warn(format!("{} missing comparison operands", inst.name()));
            return None;
        }
        let cmp = inst.comparison();
        let op_str = match cmp.wgsl_op() {
            Some(s) => s,
            None => {
                self.warn(format!("unknown comparison function in {}", inst.name()));
                return None;
            }
        };
        let a = self.src_expr(&inst.operands[0]);
        let b = self.src_expr(&inst.operands[1]);
        Some(format!("all(({a}) {op_str} ({b}))"))
    }

    fn tex_coord_expr(&mut self, operand: &Operand, tex_type: TexType, projective: bool) -> String {
        let coord = self.src_expr(operand);
        let comps = tex_type.coord_vec();
        if projective {
            let splat = match comps {
                "xy" => "vec2<f32>",
                _ => "vec3<f32>",
            };
            format!("(({coord}).{comps} / {splat}(({coord}).w))")
        } else {
            format!("({coord}).{comps}")
        }
    }

    fn emit_instruction(&mut self, inst: &Instruction) {
        let profile = self.profile;
        let opcode = inst.opcode;
        if !opcode_supported(opcode) {
            *self.unsupported.entry(opcode).or_default() += 1;
            self.line(&format!(
                "// unsupported opcode {} ({:#x})",
                opcode_name(opcode),
                opcode
            ));
            return;
        }
        match opcode {
            op::NOP => {}
            op::DCL | op::DEF | op::DEFB | op::DEFI => {}
            op::MOV => {
                let src = self.src_expr(&inst.operands[1]);
                self.assign_dst(&inst.operands[0], src);
            }
            op::ADD | op::SUB | op::MUL => {
                let a = self.src_expr(&inst.operands[1]);
                let b = self.src_expr(&inst.operands[2]);
                let op_s = match opcode {
                    op::ADD => "+",
                    op::SUB => "-",
                    _ => "*",
                };
                let v = format!("(({a}) {op_s} ({b}))");
                self.assign_dst(&inst.operands[0], v);
            }
            op::MAD => {
                let a = self.src_expr(&inst.operands[1]);
                let b = self.src_expr(&inst.operands[2]);
                let c = self.src_expr(&inst.operands[3]);
                let v = format!("(({a}) * ({b}) + ({c}))");
                self.assign_dst(&inst.operands[0], v);
            }
            op::DP3 => {
                let a = self.src_expr(&inst.operands[1]);
                let b = self.src_expr(&inst.operands[2]);
                let v = format!("vec4<f32>(dot(({a}).xyz, ({b}).xyz))");
                self.assign_dst(&inst.operands[0], v);
            }
            op::DP4 => {
                let a = self.src_expr(&inst.operands[1]);
                let b = self.src_expr(&inst.operands[2]);
                let v = format!("vec4<f32>(dot(({a}), ({b})))");
                self.assign_dst(&inst.operands[0], v);
            }
            op::DP2ADD => {
                let a = self.src_expr(&inst.operands[1]);
                let b = self.src_expr(&inst.operands[2]);
                let c = self.src_expr(&inst.operands[3]);
                let v = format!("vec4<f32>(dot(({a}).xy, ({b}).xy) + ({c}).x)");
                self.assign_dst(&inst.operands[0], v);
            }
            op::MIN | op::MAX => {
                let a = self.src_expr(&inst.operands[1]);
                let b = self.src_expr(&inst.operands[2]);
                let f = if opcode == op::MIN { "min" } else { "max" };
                let v = format!("{f}({a}, {b})");
                self.assign_dst(&inst.operands[0], v);
            }
            op::SLT | op::SGE => {
                let a = self.src_expr(&inst.operands[1]);
                let b = self.src_expr(&inst.operands[2]);
                let cmp = if opcode == op::SLT { "<" } else { ">=" };
                let v = format!(
                    "select(vec4<f32>(0.0), vec4<f32>(1.0), ({a}) {cmp} ({b}))"
                );
                self.assign_dst(&inst.operands[0], v);
            }
            op::ABS => {
                let a = self.src_expr(&inst.operands[1]);
                self.assign_dst(&inst.operands[0], format!("abs({a})"));
            }
            op::FRC => {
                let a = self.src_expr(&inst.operands[1]);
                self.assign_dst(&inst.operands[0], format!("fract({a})"));
            }
            op::LRP => {
                let a = self.src_expr(&inst.operands[1]);
                let b = self.src_expr(&inst.operands[2]);
                let t = self.src_expr(&inst.operands[3]);
                let v = format!("mix(({a}), ({b}), ({t}))");
                self.assign_dst(&inst.operands[0], v);
            }
            op::RCP => {
                let a = self.src_expr(&inst.operands[1]);
                let v = format!("vec4<f32>(1.0 / ({a}).x)");
                self.assign_dst(&inst.operands[0], v);
            }
            op::RSQ => {
                let a = self.src_expr(&inst.operands[1]);
                let v = format!("vec4<f32>(inverseSqrt(({a}).x))");
                self.assign_dst(&inst.operands[0], v);
            }
            op::EXP => {
                let a = self.src_expr(&inst.operands[1]);
                let v = format!("vec4<f32>(exp2(({a}).x))");
                self.assign_dst(&inst.operands[0], v);
            }
            op::LOG => {
                let a = self.src_expr(&inst.operands[1]);
                let v = format!("vec4<f32>(log2(({a}).x))");
                self.assign_dst(&inst.operands[0], v);
            }
            op::POW => {
                let a = self.src_expr(&inst.operands[1]);
                let b = self.src_expr(&inst.operands[2]);
                let v = format!("vec4<f32>(pow(abs(({a}).x), ({b}).x))");
                self.assign_dst(&inst.operands[0], v);
            }
            op::NRM => {
                let a = self.src_expr(&inst.operands[1]);
                let v = format!("vec4<f32>(normalize(({a}).xyz), 1.0)");
                self.assign_dst(&inst.operands[0], v);
            }
            op::SINCOS => {
                let a = self.src_expr(&inst.operands[1]);
                let v = format!("vec4<f32>(cos(({a}).x), sin(({a}).x), 0.0, 0.0)");
                self.assign_dst(&inst.operands[0], v);
            }
            op::CMP => {
                let cond = self.src_expr(&inst.operands[1]);
                let yes = self.src_expr(&inst.operands[2]);
                let no = self.src_expr(&inst.operands[3]);
                let v = format!(
                    "select(({no}), ({yes}), ({cond}) >= vec4<f32>(0.0))"
                );
                self.assign_dst(&inst.operands[0], v);
            }
            op::DSX => {
                let a = self.src_expr(&inst.operands[1]);
                let v = format!("dpdx({a})");
                self.assign_dst(&inst.operands[0], v);
            }
            op::DSY => {
                let a = self.src_expr(&inst.operands[1]);
                let v = format!("dpdy({a})");
                self.assign_dst(&inst.operands[0], v);
            }
            op::TEXKILL => {
                let op0 = inst.operands[0];
                let mask = op0.writemask();
                let identity = Operand {
                    token: (op0.token & !0x00ff_0000) | (0xe4 << 16),
                    relative_addr: op0.relative_addr,
                };
                let src = self.src_expr(&identity);
                let expr = if mask == 0xf || mask == 0 {
                    src
                } else {
                    let mut cond = String::from("vec4<bool>(");
                    for (i, c) in ['x', 'y', 'z', 'w'].iter().enumerate() {
                        if i > 0 {
                            cond.push_str(", ");
                        }
                        cond.push_str(if mask & (1 << i) != 0 { "true" } else { "false" });
                        let _ = c;
                    }
                    cond.push(')');
                    format!("select(vec4<f32>(0.0), ({src}), {cond})")
                };
                // D3D9 TEXKILL cancels the pixel if any of the first three
                // components (UVW) is negative; W does not participate.
                self.line(&format!(
                    "if (any(({expr}).xyz < vec3<f32>(0.0))) {{ discard; }}"
                ));
            }
            op::TEXLD => {
                if profile.is_sm1() {
                    let dst = inst.operands[0];
                    let stage = if dst.reg_type() == 3 { dst.reg_num() } else { 0 };
                    let coord = format!("t{stage}");
                    let call = format!(
                        "textureSample(tex_s{stage}, samp_s{stage}, ({coord}).xy)"
                    );
                    self.assign_dst(&dst, call);
                } else {
                    let dst = inst.operands[0];
                    let sampler = inst.operands[2];
                    let sidx = sampler.reg_num();
                    self.used_samplers.insert(sidx);
                    let tex_type = self.sampler_types.get(&sidx).copied().unwrap_or(TexType::Tex2D);
                    let coord = self.tex_coord_expr(&inst.operands[1], tex_type, inst.is_texld_projective());
                    let call = format!("textureSample(tex_s{sidx}, samp_s{sidx}, {coord})");
                    self.assign_dst(&dst, call);
                }
            }
            op::TEXLDL => {
                let dst = inst.operands[0];
                let sampler = inst.operands[2];
                let sidx = sampler.reg_num();
                self.used_samplers.insert(sidx);
                let tex_type = self.sampler_types.get(&sidx).copied().unwrap_or(TexType::Tex2D);
                let coord = self.src_expr(&inst.operands[1]);
                let comps = tex_type.coord_vec();
                let call = format!(
                    "textureSampleLevel(tex_s{sidx}, samp_s{sidx}, ({coord}).{comps}, ({coord}).w)"
                );
                self.assign_dst(&dst, call);
            }
            op::TEXLDD => {
                let dst = inst.operands[0];
                let sampler = inst.operands[2];
                let sidx = sampler.reg_num();
                self.used_samplers.insert(sidx);
                let tex_type = self.sampler_types.get(&sidx).copied().unwrap_or(TexType::Tex2D);
                let comps = tex_type.coord_vec();
                let coord = self.src_expr(&inst.operands[1]);
                let ddx = self.src_expr(&inst.operands[3]);
                let ddy = self.src_expr(&inst.operands[4]);
                let call = format!(
                    "textureSampleGrad(tex_s{sidx}, samp_s{sidx}, ({coord}).{comps}, ({ddx}).{comps}, ({ddy}).{comps})"
                );
                self.assign_dst(&dst, call);
            }
            op::IF => {
                let cond = self.bool_scalar_expr(&inst.operands[0]);
                self.line(&format!("if ({cond}) {{"));
                self.indent += 1;
            }
            op::IFC => {
                let cond = self.compare_expr(inst).unwrap_or_else(|| "false".to_string());
                self.line(&format!("if ({cond}) {{"));
                self.indent += 1;
            }
            op::ELSE => {
                self.indent = self.indent.saturating_sub(1);
                self.line("} else {");
                self.indent += 1;
            }
            op::ENDIF => {
                self.indent = self.indent.saturating_sub(1);
                self.line("}");
            }
            op::REP => {
                let count = self.int_scalar_expr(&inst.operands[0]);
                let var = format!("rep_i{}", self.loop_counter);
                self.loop_counter += 1;
                self.line(&format!(
                    "for (var {var}: i32 = 0; {var} < {count}; {var} = {var} + 1) {{"
                ));
                self.indent += 1;
            }
            op::ENDREP => {
                self.indent = self.indent.saturating_sub(1);
                self.line("}");
            }
            op::BREAK => {
                self.line("break;");
            }
            op::BREAKC => {
                let cond = self.compare_expr(inst).unwrap_or_else(|| "false".to_string());
                self.line(&format!("if ({cond}) {{ break; }}"));
            }
            op::MOVA => {
                let src = self.src_expr(&inst.operands[1]);
                self.assign_dst(&inst.operands[0], src);
            }
            _ => {
                *self.unsupported.entry(opcode).or_default() += 1;
                self.line(&format!(
                    "// unhandled opcode {} ({:#x})",
                    opcode_name(opcode),
                    opcode
                ));
            }
        }
    }

    fn line(&mut self, s: &str) {
        for _ in 0..self.indent {
            self.body.push_str("    ");
        }
        self.body.push_str(s);
        self.body.push('\n');
    }

    fn emit(&mut self) -> String {
        self.scan();
        self.body.clear();
        let profile = self.profile;
        let is_vs = profile.stage() == Stage::Vertex;
        let mut out = String::new();
        out.push_str(&format!("// generated by vcs2wgsl from {}\n", self.meta));
        out.push_str(&format!("// profile: {}\n\n", profile.name()));
        // Bindings.
        if self.const_count > 0 {
            out.push_str(&format!(
                "@group(0) @binding(0) var<uniform> cbuf: array<vec4<f32>, {}>;\n",
                self.const_count
            ));
        }
        if self.bool_count > 0 {
            out.push_str(&format!(
                "@group(0) @binding(1) var<uniform> bbuf: array<vec4<u32>, {}>;\n",
                self.bool_count
            ));
        }
        if self.int_count > 0 {
            out.push_str(&format!(
                "@group(0) @binding(2) var<uniform> ibuf: array<vec4<i32>, {}>;\n",
                self.int_count
            ));
        }
        for &sidx in &self.used_samplers {
            let tt = self.sampler_types.get(&sidx).copied().unwrap_or(TexType::Tex2D);
            out.push_str(&format!(
                "@group(1) @binding({sidx}) var tex_s{sidx}: {};\n",
                tt.wgsl()
            ));
            out.push_str(&format!(
                "@group(1) @binding({}) var samp_s{sidx}: sampler;\n",
                16 + sidx
            ));
        }
        if !self.used_samplers.is_empty() || self.const_count > 0 {
            out.push('\n');
        }
        // Structures.
        if !self.input_fields.is_empty() {
            out.push_str(if is_vs {
                "struct VertexInput {\n"
            } else {
                "struct FragmentInput {\n"
            });
            for f in &self.input_fields {
                out.push_str(&format!(
                    "    @location({}) {}: vec4<f32>,\n",
                    f.location, f.name
                ));
            }
            if !is_vs && self.uses_vpos {
                out.push_str("    @builtin(position) position: vec4<f32>,\n");
            }
            if !is_vs && self.uses_vface {
                out.push_str("    @builtin(front_facing) front_facing: bool,\n");
            }
            out.push_str("};\n\n");
        } else if !is_vs && (self.uses_vpos || self.uses_vface) {
            out.push_str("struct FragmentInput {\n");
            if self.uses_vpos {
                out.push_str("    @builtin(position) position: vec4<f32>,\n");
            }
            if self.uses_vface {
                out.push_str("    @builtin(front_facing) front_facing: bool,\n");
            }
            out.push_str("};\n\n");
        }
        if is_vs {
            out.push_str("struct VertexOutput {\n");
            out.push_str("    @builtin(position) position: vec4<f32>,\n");
            for f in self.vs_output_fields.values() {
                if let Some(loc) = f.location {
                    out.push_str(&format!("    @location({loc}) {}: vec4<f32>,\n", f.name));
                }
            }
            out.push_str("};\n\n");
        } else {
            out.push_str("struct FragmentOutput {\n");
            for f in self.ps_output_fields.values() {
                if let Some(loc) = f.location {
                    out.push_str(&format!("    @location({loc}) {}: vec4<f32>,\n", f.name));
                } else if f.is_depth {
                    out.push_str("    @builtin(frag_depth) depth: f32,\n");
                }
            }
            out.push_str("};\n\n");
        }
        // Entry point.
        let has_param = !self.input_fields.is_empty()
            || (!is_vs && (self.uses_vpos || self.uses_vface));
        let stage_attr = if is_vs { "@vertex" } else { "@fragment" };
        let out_ty = if is_vs { "VertexOutput" } else { "FragmentOutput" };
        let ret_stmt_out = if is_vs { "out" } else { "out" };
        self.body.clear();
        self.indent = 1;
        if is_vs {
            self.line("var out: VertexOutput;");
            self.line("out.position = vec4<f32>(0.0, 0.0, 0.0, 1.0);");
            let vs_fields: Vec<OutputField> = self.vs_output_fields.values().cloned().collect();
            for f in vs_fields {
                if f.location.is_some() {
                    self.line(&format!("out.{} = vec4<f32>(0.0);", f.name));
                }
            }
        } else {
            self.line("var out: FragmentOutput;");
            let ps_fields: Vec<OutputField> = self.ps_output_fields.values().cloned().collect();
            for f in ps_fields {
                if f.is_depth {
                    self.line("out.depth = 0.0;");
                } else {
                    self.line(&format!("out.{} = vec4<f32>(0.0);", f.name));
                }
            }
        }
        let temps: Vec<u16> = self.used_temps.iter().copied().collect();
        for t in temps {
            self.line(&format!("var r{t} = vec4<f32>(0.0);"));
        }
        let addrs: Vec<u16> = self.used_addr.iter().copied().collect();
        for a in addrs {
            self.line(&format!("var a{a} = vec4<i32>(0);"));
        }
        if self.profile == Profile::Ps11 {
            for (ty, num) in self.used_inputs.iter().copied().collect::<Vec<_>>() {
                if ty == 3 {
                    let name = format!("t{num}");
                    let init = if self.input_field_keys.contains_key(&(3, num)) {
                        format!("in.{name}")
                    } else {
                        "vec4<f32>(0.0)".to_string()
                    };
                    self.line(&format!("var {name} = {init};"));
                }
            }
        }
        if self.use_const_array {
            let n = self.const_count;
            self.line(&format!("var c_local: array<vec4<f32>, {n}>;"));
            self.line(&format!(
                "for (var ci: u32 = 0u; ci < {n}u; ci = ci + 1u) {{"
            ));
            self.indent += 1;
            self.line("c_local[ci] = cbuf[ci];");
            self.indent -= 1;
            self.line("}");
            let defs: Vec<(u16, [u32; 4])> = self.defs_f32.iter().map(|(&k, &v)| (k, v)).collect();
            for (idx, vals) in defs {
                if idx as usize >= n {
                    continue;
                }
                self.line(&format!(
                    "c_local[{idx}] = vec4<f32>({}, {}, {}, {});",
                    wgsl_float(vals[0]),
                    wgsl_float(vals[1]),
                    wgsl_float(vals[2]),
                    wgsl_float(vals[3])
                ));
            }
        }
        for inst in &self.shader.instructions {
            self.emit_instruction(inst);
        }
        if !is_vs && self.profile == Profile::Ps11 && !self.wrote_explicit_ps_output {
            if self.used_temps.contains(&0) {
                self.line("out.oC0 = r0;");
            }
        }
        self.body.push_str(&format!("    return {ret_stmt_out};\n"));
        out.push_str(&format!("{stage_attr} fn main("));
        if has_param {
            out.push_str(if is_vs { "in: VertexInput" } else { "in: FragmentInput" });
        }
        out.push_str(&format!(") -> {out_ty} {{\n"));
        out.push_str(&self.body);
        out.push_str("}\n");
        out
    }
}

pub fn convert_shader(shader: &Shader, meta: Option<&str>) -> ConvertedShader {
    let meta = meta.unwrap_or("unknown").to_string();
    let mut counts: BTreeMap<u16, usize> = BTreeMap::new();
    for inst in &shader.instructions {
        if !opcode_supported(inst.opcode) {
            *counts.entry(inst.opcode).or_default() += 1;
        }
    }
    let unsupported_opcodes: Vec<UnsupportedOp> = counts
        .into_iter()
        .map(|(opcode, count)| UnsupportedOp {
            opcode,
            name: opcode_name(opcode).to_string(),
            count,
        })
        .collect();
    let mut emitter = Emitter::new(shader, meta);
    let wgsl = emitter.emit();
    let handled_as_comment: Vec<(u16, usize)> =
        emitter.unsupported.iter().map(|(&k, &v)| (k, v)).collect();
    for (opcode, count) in handled_as_comment {
        if !unsupported_opcodes.iter().any(|u| u.opcode == opcode) {
            emitter.warn(format!(
                "opcode {} handled as comment x{}",
                opcode_name(opcode),
                count
            ));
        }
    }
    ConvertedShader {
        wgsl,
        unsupported_opcodes,
        warnings: emitter.warnings,
        instruction_count: shader.instructions.len(),
    }
}
