use crate::bytecode::{
    Instruction, Operand, Profile, Shader, Stage, op, opcode_name,
};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};
use std::ops::{Deref, DerefMut};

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

#[rustfmt::skip]
pub const SUPPORTED_OPCODES: &[(u16, &str)] = &[
    (op::NOP,"nop"),(op::MOV,"mov"),(op::ADD,"add"),(op::SUB,"sub"),
    (op::MAD,"mad"),(op::MUL,"mul"),(op::RCP,"rcp"),(op::RSQ,"rsq"),
    (op::DP3,"dp3"),(op::DP4,"dp4"),(op::MIN,"min"),(op::MAX,"max"),
    (op::SLT,"slt"),(op::SGE,"sge"),(op::EXP,"exp"),(op::LOG,"log"),
    (op::LRP,"lrp"),(op::FRC,"frc"),(op::POW,"pow"),(op::ABS,"abs"),
    (op::NRM,"nrm"),(op::SINCOS,"sincos"),(op::REP,"rep"),
    (op::ENDREP,"endrep"),(op::IF,"if"),(op::IFC,"ifc"),
    (op::ELSE,"else"),(op::ENDIF,"endif"),(op::BREAK,"break"),
    (op::BREAKC,"breakc"),(op::MOVA,"mova"),(op::DEFB,"defb"),
    (op::DEFI,"defi"),(op::DCL,"dcl"),(op::DEF,"def"),
    (op::TEXKILL,"texkill"),(op::TEXLD,"texld"),(op::TEXLDD,"texldd"),
    (op::TEXLDL,"texldl"),(op::CMP,"cmp"),(op::DP2ADD,"dp2add"),
    (op::DSX,"dsx"),(op::DSY,"dsy"),
];
pub const KNOWN_OPCODES: &[(u16, &str)] = crate::bytecode::OPCODE_TABLE;

pub fn opcode_supported(opcode: u16) -> bool {
    SUPPORTED_OPCODES.iter().any(|&(c, _)| c == opcode)
}

pub fn unsupported_opcode_list() -> Vec<(u16, &'static str)> {
    KNOWN_OPCODES
        .iter()
        .copied()
        .filter(|(c, _)| !opcode_supported(*c))
        .collect()
}

#[rustfmt::skip]
const TEMPLATES: &[(u16, &str)] = &[
    (op::MOV, "{a}"), (op::MOVA, "{a}"), (op::ABS, "abs({a})"),
    (op::FRC, "fract({a})"), (op::RCP, "vec4<f32>(1.0 / ({a}).x)"),
    (op::RSQ, "vec4<f32>(inverseSqrt(({a}).x))"),
    (op::EXP, "vec4<f32>(exp2(({a}).x))"),
    (op::LOG, "vec4<f32>(log2(({a}).x))"),
    (op::NRM, "vec4<f32>(normalize(({a}).xyz), 1.0)"),
    (op::SINCOS, "vec4<f32>(cos(({a}).x), sin(({a}).x), 0.0, 0.0)"),
    (op::DSX, "dpdx({a})"), (op::DSY, "dpdy({a})"),
    (op::ADD, "(({a}) + ({b}))"), (op::SUB, "(({a}) - ({b}))"),
    (op::MUL, "(({a}) * ({b}))"),
    (op::MAD, "(({a}) * ({b}) + ({c}))"),
    (op::DP3, "vec4<f32>(dot(({a}).xyz, ({b}).xyz))"),
    (op::DP4, "vec4<f32>(dot(({a}), ({b})))"),
    (op::DP2ADD, "vec4<f32>(dot(({a}).xy, ({b}).xy) + ({c}).x)"),
    (op::MIN, "min({a}, {b})"), (op::MAX, "max({a}, {b})"),
    (op::SLT, "select(vec4<f32>(0.0), vec4<f32>(1.0), ({a}) < ({b}))"),
    (op::SGE, "select(vec4<f32>(0.0), vec4<f32>(1.0), ({a}) >= ({b}))"),
    (op::LRP, "mix(({a}), ({b}), ({c}))"),
    (op::POW, "vec4<f32>(pow(abs(({a}).x), ({b}).x))"),
    (op::CMP, "select(({c}), ({b}), ({a}) >= vec4<f32>(0.0))"),
];

#[rustfmt::skip]
const SRC_MODS: &[&str] = &[
    "", "(-(%))", "((%) - vec4<f32>(0.5))", "(vec4<f32>(0.5) - (%))",
    "((%) * 2.0 - vec4<f32>(1.0))", "(vec4<f32>(1.0) - (%) * 2.0)",
    "(vec4<f32>(1.0) - (%))", "((%) * 2.0)", "((%) * -2.0)",
    "vec4<f32>((%).x / (%).z, (%).y / (%).z, (%).z, (%).w)",
    "vec4<f32>((%).xyz / vec3<f32>((%).w), (%).w)",
    "abs(%)", "(-abs(%))", "(vec4<f32>(1.0) - (%))",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TexType {
    Tex1D,
    Tex2D,
    TexCube,
    Tex3D,
}
use TexType::*;

impl TexType {
    fn wgsl(self) -> &'static str {
        match self { Tex1D | Tex2D => "texture_2d<f32>",
            TexCube => "texture_cube<f32>", Tex3D => "texture_3d<f32>" }
    }
    fn coord_vec(self) -> &'static str {
        if matches!(self, Tex2D | Tex1D) { "xy" } else { "xyz" }
    }
}
#[derive(Debug, Clone)]
struct OutputField { name: String, location: Option<u32> }
#[derive(Debug, Clone)]
struct InputField { ty: u8, num: u16, name: String, location: u32 }
fn wgsl_float(bits: u32) -> String {
    let v = f32::from_bits(bits);
    if !v.is_finite() { return format!("bitcast<f32>({bits}u)"); }
    let s = format!("{v:?}");
    if s.contains(['.', 'e', 'E']) { s } else { format!("{s}.0") }
}
fn max_opt(slot: &mut Option<u16>, v: u16) {
    *slot = Some(slot.map_or(v, |m| m.max(v)));
}
fn alloc_loc(used: &mut BTreeSet<u32>, mut loc: u32) -> u32 {
    loc &= 0xf;
    if used.contains(&loc) {
        if let Some(free) = (0..16).find(|c| !used.contains(c)) { loc = free; }
    }
    used.insert(loc);
    loc
}
fn vertex_loc(u: u32, i: u32) -> u32 {
    match u { 0..=4=>u, 5=>5+(i&7), 6=>13, 7=>14, 10=>15, _=>12 }
}
#[derive(Default)]
struct State {
    defs_f32: BTreeMap<u16, [u32; 4]>, defs_i32: BTreeMap<u16, [i32; 4]>,
    defs_bool: BTreeMap<u16, [bool; 4]>,
    sampler_types: BTreeMap<u16, TexType>,
    input_decls: BTreeMap<(u8, u16), u32>,
    used_temps: BTreeSet<u16>, used_addr: BTreeSet<u16>,
    used_inputs: BTreeSet<(u8, u16)>, used_vs_outputs: BTreeSet<(u8, u16)>,
    used_ps_outputs: BTreeSet<(u8, u16)>,
    used_samplers: BTreeSet<u16>, used_misc: BTreeSet<u16>,
    max_const: Option<u16>, max_bool: Option<u16>, max_int: Option<u16>,
    relative_const: bool, relative_base_max: u16,
    const_count: usize, bool_count: usize, int_count: usize,
    input_fields: Vec<InputField>,
    vs_output_fields: BTreeMap<(u8, u16), OutputField>,
    ps_output_fields: BTreeMap<(u8, u16), OutputField>,
    temp_counter: usize, loop_counter: usize, body: String, indent: usize,
}
struct Emitter<'a>{shader:&'a Shader,profile:Profile,meta:String,st:State}
impl Deref for Emitter<'_> {
    type Target = State;
    fn deref(&self) -> &State { &self.st }
}
impl DerefMut for Emitter<'_> {
    fn deref_mut(&mut self) -> &mut State { &mut self.st }
}

#[rustfmt::skip]
impl<'a> Emitter<'a> {
    fn new(shader: &'a Shader, meta: String) -> Self {
        Self { shader, profile: shader.profile, meta, st: State::default() }
    }
    fn input_name(&self, ty: u8, num: u16) -> Option<&str> {
        self.input_fields.iter().find(|f| f.ty == ty && f.num == num)
            .map(|f| f.name.as_str())
    }
    fn scan(&mut self) {
        let profile = self.profile;
        for inst in &self.shader.instructions {
            if let Some(dst) = inst.operands.first() {
                let (ty, num) = (dst.reg_type(), dst.reg_num());
                if inst.opcode == op::DCL {
                    let decl = inst.decl_token.unwrap_or(0);
                    match ty {
                        10 => {
                            let tt = match (decl >> 27) & 0xf {
                                3 => TexType::TexCube, 4 => TexType::Tex3D,
                                1 => TexType::Tex1D, _ => TexType::Tex2D,
                            };
                            self.sampler_types.insert(num, tt);
                            self.used_samplers.insert(num);
                        }
                        1 | 3 | 17 => {
                            self.input_decls.insert((ty, num), decl);
                            if ty == 17 { self.used_misc.insert(num); }
                            else { self.used_inputs.insert((ty, num)); }
                        }
                        4 | 5 | 6 | 8 | 9 => {
                            if profile.stage() == Stage::Vertex {
                                self.used_vs_outputs.insert((ty, num));
                            } else { self.used_ps_outputs.insert((ty, num)); }
                        }
                        _ => {}
                    }
                    continue;
                }
                if matches!(inst.opcode, op::DEF | op::DEFI | op::DEFB) {
                    let mut vals = [0u32; 4];
                    let ws = &inst.immediate_words;
                    for i in 0..4 {
                        vals[i] = ws.get(i).copied().unwrap_or(0);
                    }
                    match inst.opcode {
                        op::DEF => {
                            self.defs_f32.insert(num, vals);
                            max_opt(&mut self.max_const, num);
                        }
                        op::DEFI => {
                            self.defs_i32.insert(num, vals.map(|w| w as i32));
                            max_opt(&mut self.max_int, num);
                        }
                        _ => {
                            self.defs_bool.insert(num, vals.map(|w| w != 0));
                            max_opt(&mut self.max_bool, num);
                        }
                    }
                    continue;
                }
                let _ = (ty, num);
            }
            for operand in &inst.operands { self.note_operand(operand); }
            if inst.opcode == op::TEXLD && profile.is_sm1() {
                if let Some(d) = inst.operands.first() {
                    if d.reg_type() == 3 {
                        self.used_samplers.insert(d.reg_num());
                    }
                }
            }
        }
        let rel = if self.relative_const {
            self.relative_base_max.saturating_add(256) as usize
        } else { 0 };
        let cmax = self.max_const.map_or(0, |m| m as usize + 1);
        self.const_count = cmax.max(rel).max(1);
        let bmax = self.max_bool.map_or(0, |m| m as usize + 1);
        self.bool_count = bmax.max(self.defs_bool.len());
        let imax = self.max_int.map_or(0, |m| m as usize + 1);
        self.int_count = imax.max(self.defs_i32.len());
        self.build_interfaces();
    }
    fn note_operand(&mut self, operand: &Operand) {
        let (ty, num) = (operand.reg_type(), operand.reg_num());
        if operand.is_relative() {
            self.relative_const = true;
            self.relative_base_max = self.relative_base_max.max(num);
            if let Some(addr) = operand.relative_addr {
                if (((addr >> 28) & 7) | ((addr >> 8) & 0x18)) == 3 {
                    self.used_addr.insert((addr & 0x7ff) as u16);
                }
            } else { self.used_addr.insert(0); }
        }
        let is_vs = self.profile.stage() == Stage::Vertex;
        match ty {
            0 => { self.used_temps.insert(num); }
            1 => { self.used_inputs.insert((1, num)); }
            2 | 11 | 12 | 13 => max_opt(&mut self.max_const, num),
            3 => if is_vs { self.used_addr.insert(num); }
                 else { self.used_inputs.insert((3, num)); },
            4 | 5 | 6 => {
                if is_vs { self.used_vs_outputs.insert((ty, num)); }
                else { self.used_misc.insert(0); }
            }
            7 => max_opt(&mut self.max_int, num),
            8 | 9 => {
                if is_vs { self.used_vs_outputs.insert((ty, num)); }
                else { self.used_ps_outputs.insert((ty, num)); }
            }
            10 => { self.used_samplers.insert(num); }
            14 => max_opt(&mut self.max_bool, num),
            17 => { self.used_misc.insert(num); }
            _ => {}
        }
    }
    fn build_interfaces(&mut self) {
        let profile = self.profile;
        let is_vs = profile.stage() == Stage::Vertex;
        let mut used = BTreeSet::new();
        let inputs: Vec<_> = self.used_inputs.iter().copied().collect();
        for (ty, num) in inputs {
            let name=if ty==3{format!("t{num}")}else{format!("v{num}")};
            let fallback=if !is_vs&&ty==1{8+num as u32}else{num as u32};
            let loc = if is_vs {
                match self.input_decls.get(&(ty, num)) {
                    Some(&d) => vertex_loc(d & 0x1f, (d >> 16) & 0xf),
                    None => fallback,
                }
            } else { fallback };
            let location = alloc_loc(&mut used, loc);
            self.input_fields.push(InputField { ty, num, name, location });
        }
        if profile == Profile::Ps11 &&
            (self.used_temps.contains(&0) || !self.used_ps_outputs.is_empty()) {
            self.used_temps.insert(0);
        }
        if is_vs {
            let mut locs = BTreeSet::new();
            let outs: Vec<_> = self.used_vs_outputs.iter().copied().collect();
            for (ty, num) in outs {
                if ty == 4 && num == 0 {
                    let f = OutputField{name:"position".into(),location:None};
                    self.vs_output_fields.insert((ty, num), f);
                    continue;
                }
                let name = match (ty, num) {
                    (4, 1) => "oFog".into(), (4, 2) => "oPts".into(),
                    (4, _) => format!("o{num}"), (5, _) => format!("oD{num}"),
                    (6, _) if profile.is_sm3() => format!("o{num}"),
                    (6, _) => format!("oT{num}"), _ => format!("o{num}"),
                };
                let loc = match ty {
                    4 if num == 1 => 14, 4 => 15,
                    5 => 8 + (num as u32 & 1),
                    6 if profile.is_sm3() => num as u32 & 0xf,
                    6 => num as u32 & 0x7,
                    _ => num as u32 & 0xf,
                };
                let location = Some(alloc_loc(&mut locs, loc));
                self.vs_output_fields.insert((ty, num),
                    OutputField { name, location });
            }
        } else {
            let mut locs = BTreeSet::new();
            let outs: Vec<_> = self.used_ps_outputs.iter().copied().collect();
            for (ty, num) in outs {
                if ty == 9 {
                    self.ps_output_fields.insert((ty, num),
                        OutputField { name: "depth".into(), location: None });
                } else if ty == 8 {
                    let location = Some(alloc_loc(&mut locs, num as u32 & 0xf));
                    self.ps_output_fields.insert((ty, num),
                        OutputField { name: format!("oC{num}"), location });
                }
            }
            if self.ps_output_fields.is_empty() {
                self.ps_output_fields.insert((8, 0),
                    OutputField { name: "oC0".into(), location: Some(0) });
            }
        }
    }
    fn const_expr(&mut self, operand: &Operand) -> String {
        let base = operand.reg_num();
        if operand.is_relative() {
            let (comp, addr) = match operand.relative_addr {
                Some(a) => (['x', 'y', 'z', 'w'][((a >> 16) & 3) as usize],
                            (a & 0x7ff) as u16),
                None => ('x', 0),
            };
            self.used_addr.insert(addr);
            let last = self.const_count.max(1) - 1;
            format!("c_local[u32(clamp({base} + a{addr}.{comp}, 0, {last}))]")
        } else if let Some(v) = self.defs_f32.get(&base) {
            format!("vec4<f32>({}, {}, {}, {})", wgsl_float(v[0]),
                wgsl_float(v[1]), wgsl_float(v[2]), wgsl_float(v[3]))
        } else if self.relative_const {
            format!("c_local[{base}]")
        } else { format!("cbuf[{base}]") }
    }
    fn int_scalar(&mut self, operand: &Operand) -> String {
        let num = operand.reg_num();
        if let Some(v) = self.defs_i32.get(&num) { return v[0].to_string(); }
        if self.int_count > num as usize { format!("ibuf[{num}].x") }
        else { "0".into() }
    }
    fn bool_scalar(&mut self, operand: &Operand) -> String {
        let (ty, num) = (operand.reg_type(), operand.reg_num());
        if ty == 14 {
            return match self.defs_bool.get(&num) {
                Some(v) => v[0].to_string(),
                None => format!("(bbuf[{num}].x != 0u)"),
            };
        }
        if ty == 19 { return "false".into(); }
        let src = self.src_expr(operand);
        format!("any(({src}) != vec4<f32>(0.0))")
    }
    fn src_expr(&mut self, operand: &Operand) -> String {
        let (ty, num) = (operand.reg_type(), operand.reg_num());
        let zero = || "vec4<f32>(0.0)".to_string();
        let mut base = match ty {
            0 => format!("r{num}"),
            1 => match self.input_name(1, num) {
                Some(n) => format!("in.{n}"), None => zero(),
            },
            2 | 11 | 12 | 13 => self.const_expr(operand),
            3 => if self.profile.stage() == Stage::Vertex {
                    format!("vec4<f32>(a{num})")
                } else if self.profile == Profile::Ps11 { format!("t{num}") }
                else {
                    match self.input_name(3, num) {
                        Some(n) => format!("in.{n}"), None => zero(),
                    }
                },
            4 | 5 | 6 => match self.vs_output_fields.get(&(ty, num)) {
                Some(f) if f.name == "position" => "out.position".into(),
                Some(f) => format!("out.{}", f.name),
                None => zero(),
            },
            7 => {
                let v = match self.defs_i32.get(&num) {
                    Some(v) => format!("vec4<i32>({}, {}, {}, {})",
                        v[0], v[1], v[2], v[3]),
                    None => format!("ibuf[{num}]"),
                };
                format!("vec4<f32>(f32(({v}).x), f32(({v}).y), f32(({v}).z), \
                         f32(({v}).w))")
            }
            8 => match self.ps_output_fields.get(&(8, num)) {
                Some(f) => format!("out.{}", f.name),
                None => format!("out.oC{num}"),
            },
            9 => "vec4<f32>(out.depth)".into(),
            10 => zero(),
            14 => {
                let b = self.bool_scalar(operand);
                format!("vec4<f32>(select(0.0, 1.0, {b}))")
            }
            17 => match num {
                0 => "in.position".into(),
                1 => "vec4<f32>(select(-1.0, 1.0, in.front_facing))".into(),
                _ => zero(),
            },
            19 => zero(),
            _ => zero(),
        };
        if let Some(sw) = swizzle_string(operand.swizzle()) {
            if sw != "xyzw" { base = format!("({base}).{sw}"); }
        }
        let m = operand.src_modifier() as usize;
        if m != 0 {
            if let Some(t) = SRC_MODS.get(m) { base = t.replace('%', &base); }
        }
        base
    }
    fn apply_dst_mods(&self, value: String, dst: &Operand) -> String {
        let mut v = value;
        if dst.dst_modifier() == 1 {
            v = format!("clamp({v}, vec4<f32>(0.0), vec4<f32>(1.0))");
        }
        let op = match dst.dst_shift() {
            1 => "* 2.0", 2 => "* 4.0", 3 => "* 8.0",
            11 => "/ 2.0", 12 => "/ 4.0", 13 => "/ 8.0",
            _ => return v,
        };
        format!("(({v}) {op})")
    }
    fn dst_lvalue(&mut self, dst: &Operand) -> Option<String> {
        let (ty, num) = (dst.reg_type(), dst.reg_num());
        match ty {
            0 => Some(format!("r{num}")),
            3 => if self.profile.stage() == Stage::Vertex {
                    Some(format!("a{num}"))
                } else if self.profile == Profile::Ps11 {
                    Some(format!("t{num}"))
                } else { None },
            4 | 5 | 6 => self.vs_output_fields.get(&(ty, num))
                .map(|f| if f.name == "position" { "out.position".into() }
                     else { format!("out.{}", f.name) }),
            8 => match self.ps_output_fields.get(&(8, num)) {
                Some(f) => Some(format!("out.{}", f.name)),
                None => Some(format!("out.oC{num}")),
            },
            9 => Some("out.depth".into()),
            _ => None,
        }
    }
    fn assign_dst(&mut self, dst: &Operand, value: String) {
        let (ty, num) = (dst.reg_type(), dst.reg_num());
        let mask = dst.writemask();
        let eff_mask = if mask == 0 { 0xf } else { mask };
        let value = self.apply_dst_mods(value, dst);
        if ty == 3 && self.profile.stage() == Stage::Vertex {
            let tmp = format!("v_tmp{}", self.temp_counter);
            self.temp_counter += 1;
            self.line(&format!("let {tmp} = {value};"));
            for (i, c) in ['x', 'y', 'z', 'w'].iter().enumerate() {
                if eff_mask & (1 << i) != 0 {
                    self.line(&format!(
                        "a{num}.{c} = i32(round(({tmp}).{c}));"));
                }
            }
            return;
        }
        let Some(lv) = self.dst_lvalue(dst) else { return; };
        if ty == 9 && self.profile.stage() == Stage::Pixel {
            self.line(&format!("{lv} = ({value}).x;"));
            return;
        }
        if eff_mask == 0xf { self.line(&format!("{lv} = {value};")); return; }
        let tmp = format!("v_tmp{}", self.temp_counter);
        self.temp_counter += 1;
        self.line(&format!("let {tmp} = {value};"));
        for (i, c) in ['x', 'y', 'z', 'w'].iter().enumerate() {
            if eff_mask & (1 << i) != 0 {
                self.line(&format!("{lv}.{c} = ({tmp}).{c};"));
            }
        }
    }
    fn compare_expr(&mut self, inst: &Instruction) -> Option<String> {
        if inst.operands.len() < 2 { return None; }
        let op = inst.comparison().wgsl_op()?;
        let a = self.src_expr(&inst.operands[0]);
        let b = self.src_expr(&inst.operands[1]);
        Some(format!("all(({a}) {op} ({b}))"))
    }
    fn sampler_for(&mut self, inst: &Instruction) -> (usize, TexType) {
        let sidx = inst.operands[2].reg_num();
        self.used_samplers.insert(sidx);
        let tt = self.sampler_types.get(&sidx).copied().unwrap_or(Tex2D);
        (sidx as usize, tt)
    }
    fn emit_template(&mut self, inst: &Instruction, tmpl: &str) {
        let mut v = tmpl.to_string();
        for (i, ph) in ["{a}", "{b}", "{c}"].iter().enumerate() {
            if v.contains(ph) {
                let s = self.src_expr(&inst.operands[i + 1]);
                v = v.replace(ph, &s);
            }
        }
        self.assign_dst(&inst.operands[0], v);
    }
    fn emit_instruction(&mut self, inst: &Instruction) {
        let profile = self.profile;
        let opcode = inst.opcode;
        if !opcode_supported(opcode) {
            self.line(&format!("// unsupported opcode {} ({:#x})",
                opcode_name(opcode), opcode));
            return;
        }
        if let Some((_, tmpl)) = TEMPLATES.iter().find(|&&(c, _)| c == opcode) {
            self.emit_template(inst, tmpl);
            return;
        }
        match opcode {
            op::NOP | op::DCL | op::DEF | op::DEFB | op::DEFI => {}
            op::TEXKILL => {
                let o = inst.operands[0];
                let id = Operand{token:(o.token&!0x00ff_0000)|(0xe4<<16),
                    relative_addr:o.relative_addr};
                let src = self.src_expr(&id);
                self.line(&format!(
                    "if (any(({src}).xyz < vec3<f32>(0.0))) {{ discard; }}"));
            }
            op::TEXLD => {
                if profile.is_sm1() {
                    let dst = inst.operands[0];
                    let s = if dst.reg_type() == 3 { dst.reg_num() } else { 0 };
                    let call = format!(
                        "textureSample(tex_s{s}, samp_s{s}, (t{s}).xy)");
                    self.assign_dst(&dst, call);
                } else {
                    let (sidx, tt) = self.sampler_for(inst);
                    let coord = self.src_expr(&inst.operands[1]);
                    let comps = tt.coord_vec();
                    let c = format!("({coord}).{comps}");
                    let call = format!(
                        "textureSample(tex_s{sidx}, samp_s{sidx}, {c})");
                    self.assign_dst(&inst.operands[0], call);
                }
            }
            op::TEXLDL => {
                let (sidx, tt) = self.sampler_for(inst);
                let coord = self.src_expr(&inst.operands[1]);
                let comps = tt.coord_vec();
                let call = format!(
                    "textureSampleLevel(tex_s{sidx}, samp_s{sidx}, \
                     ({coord}).{comps}, ({coord}).w)");
                self.assign_dst(&inst.operands[0], call);
            }
            op::TEXLDD => {
                let (sidx, tt) = self.sampler_for(inst);
                let comps = tt.coord_vec();
                let coord = self.src_expr(&inst.operands[1]);
                let ddx = self.src_expr(&inst.operands[3]);
                let ddy = self.src_expr(&inst.operands[4]);
                let call = format!(
                    "textureSampleGrad(tex_s{sidx}, samp_s{sidx}, \
                     ({coord}).{comps}, ({ddx}).{comps}, \
                     ({ddy}).{comps})");
                self.assign_dst(&inst.operands[0], call);
            }
            op::IF | op::IFC => {
                let cond = if opcode == op::IF {
                    self.bool_scalar(&inst.operands[0])
                } else {
                    self.compare_expr(inst).unwrap_or_else(|| "false".into())
                };
                self.line(&format!("if ({cond}) {{"));
                self.indent += 1;
            }
            op::ELSE => {
                self.indent = self.indent.saturating_sub(1);
                self.line("} else {");
                self.indent += 1;
            }
            op::ENDIF | op::ENDREP => {
                self.indent = self.indent.saturating_sub(1);
                self.line("}");
            }
            op::REP => {
                let count = self.int_scalar(&inst.operands[0]);
                let var = format!("rep_i{}", self.loop_counter);
                self.loop_counter += 1;
                self.line(&format!("for (var {var}: i32 = 0; {var} < \
                                    {count}; {var} = {var} + 1) {{"));
                self.indent += 1;
            }
            op::BREAK => self.line("break;"),
            op::BREAKC => {
                let cond = self.compare_expr(inst)
                    .unwrap_or_else(|| "false".into());
                self.line(&format!("if ({cond}) {{ break; }}"));
            }
            _ => self.line(&format!("// unhandled opcode {} ({:#x})",
                opcode_name(opcode), opcode)),
        }
    }
    fn line(&mut self, s: &str) {
        for _ in 0..self.indent { self.body.push_str("    "); }
        self.body.push_str(s);
        self.body.push('\n');
    }
    fn emit(&mut self) -> String {
        self.scan();
        let profile = self.profile;
        let is_vs = profile.stage() == Stage::Vertex;
        let vpos = self.used_misc.contains(&0);
        let vface = self.used_misc.contains(&1);
        let mut out = format!("// generated by vcs2wgsl from {}\n", self.meta);
        out.push_str(&format!("// profile: {}\n\n", profile.name()));
        for (b, n, t, c) in [(0, "cbuf", "vec4<f32>", self.const_count),
            (1, "bbuf", "vec4<u32>", self.bool_count),
            (2, "ibuf", "vec4<i32>", self.int_count)] {
            if c > 0 {
                out.push_str(&format!("@group(0) @binding({b}) \
                    var<uniform> {n}: array<{t}, {c}>;\n"));
            }
        }
        for &s in &self.used_samplers {
            let tt = self.sampler_types.get(&s).copied().unwrap_or(Tex2D);
            out.push_str(&format!("@group(1) @binding({s}) var tex_s{s}: {};\n",
                tt.wgsl()));
            out.push_str(&format!(
                "@group(1) @binding({}) var samp_s{s}: sampler;\n", 16 + s));
        }
        out.push('\n');
        let builtins = !is_vs && (vpos || vface);
        if !self.input_fields.is_empty() || builtins {
            out.push_str(if is_vs { "struct VertexInput {\n" }
                         else { "struct FragmentInput {\n" });
            for f in &self.input_fields {
                out.push_str(&format!("    @location({}) {}: vec4<f32>,\n",
                    f.location, f.name));
            }
            if builtins && vpos {
                out.push_str("    @builtin(position) position: vec4<f32>,\n");
            }
            if builtins && vface {
                out.push_str(
                    "    @builtin(front_facing) front_facing: bool,\n");
            }
            out.push_str("};\n\n");
        }
        out.push_str(if is_vs { "struct VertexOutput {\n" }
                     else { "struct FragmentOutput {\n" });
        if is_vs {
            out.push_str("    @builtin(position) position: vec4<f32>,\n");
        }
        let fields: Vec<OutputField> = if is_vs {
            self.vs_output_fields.values().cloned().collect()
        } else { self.ps_output_fields.values().cloned().collect() };
        for f in &fields {
            if let Some(l) = f.location {
                out.push_str(&format!("    @location({l}) {}: vec4<f32>,\n",
                    f.name));
            } else if f.name == "depth" {
                out.push_str("    @builtin(frag_depth) depth: f32,\n");
            }
        }
        out.push_str("};\n\n");
        let (stage, out_ty) = if is_vs { ("@vertex", "VertexOutput") }
                              else { ("@fragment", "FragmentOutput") };
        self.body.clear();
        self.indent = 1;
        self.line(if is_vs { "var out: VertexOutput;" }
                  else { "var out: FragmentOutput;" });
        if is_vs {
            self.line("out.position = vec4<f32>(0.0, 0.0, 0.0, 1.0);");
        }
        for f in fields {
            if f.name == "depth" { self.line("out.depth = 0.0;"); }
            else if is_vs && f.location.is_some() || !is_vs {
                self.line(&format!("out.{} = vec4<f32>(0.0);", f.name));
            }
        }
        for t in self.used_temps.clone() {
            self.line(&format!("var r{t} = vec4<f32>(0.0);"));
        }
        for a in self.used_addr.clone() {
            self.line(&format!("var a{a} = vec4<i32>(0);"));
        }
        if self.profile == Profile::Ps11 {
            for (ty, num) in self.used_inputs.clone() {
                if ty == 3 {
                    let n = format!("t{num}");
                    let init = if self.input_name(3, num).is_some() {
                        format!("in.{n}")
                    } else { "vec4<f32>(0.0)".into() };
                    self.line(&format!("var {n} = {init};"));
                }
            }
        }
        if self.relative_const {
            let n = self.const_count;
            self.line(&format!("var c_local: array<vec4<f32>, {n}>;"));
            self.line(&format!(
                "for (var ci: u32 = 0u; ci < {n}u; ci = ci + 1u) {{"));
            self.indent += 1;
            self.line("c_local[ci] = cbuf[ci];");
            self.indent -= 1;
            self.line("}");
            for (idx, v) in self.defs_f32.clone() {
                if idx as usize >= n { continue; }
                self.line(&format!(
                    "c_local[{idx}] = vec4<f32>({}, {}, {}, {});",
                    wgsl_float(v[0]), wgsl_float(v[1]),
                    wgsl_float(v[2]), wgsl_float(v[3])));
            }
        }
        for inst in &self.shader.instructions { self.emit_instruction(inst); }
        if !is_vs && self.profile == Profile::Ps11 &&
            self.used_ps_outputs.is_empty() && self.used_temps.contains(&0) {
            self.line("out.oC0 = r0;");
        }
        self.body.push_str("    return out;\n");
        out.push_str(&format!("{stage} fn main("));
        if !self.input_fields.is_empty() || builtins {
            out.push_str(if is_vs { "in: VertexInput" }
                         else { "in: FragmentInput" });
        }
        out.push_str(&format!(") -> {out_ty} {{\n"));
        out.push_str(&self.body);
        out.push_str("}\n");
        out
    }
}
fn swizzle_string(sw: u8) -> Option<String> {
    if sw == 0xe4 { return None; }
    Some((0..4).map(|i|
        ['x', 'y', 'z', 'w'][((sw >> (2 * i)) & 3) as usize]).collect())
}
pub fn convert_shader(shader: &Shader, meta: Option<&str>) -> ConvertedShader {
    let mut counts: BTreeMap<u16, usize> = BTreeMap::new();
    for i in &shader.instructions {
        if !opcode_supported(i.opcode) {
            *counts.entry(i.opcode).or_default() += 1;
        }
    }
    let unsupported_opcodes: Vec<UnsupportedOp> = counts.into_iter()
        .map(|(opcode, count)| UnsupportedOp {
            opcode, name: opcode_name(opcode).into(), count,
        }).collect();
    let mut emitter = Emitter::new(shader, meta.unwrap_or("unknown").into());
    let wgsl = emitter.emit();
    ConvertedShader { wgsl, unsupported_opcodes, warnings: Vec::new(),
        instruction_count: shader.instructions.len() }
}
