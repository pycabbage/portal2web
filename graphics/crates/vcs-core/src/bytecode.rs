//! DX9 shader bytecode decoder (SM1.1, SM2.0, SM2b, SM3.0).

use crate::ctab::Ctab;
use crate::error::{Result, VcsError};

/// Shader stage.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Stage {
    Vertex,
    Pixel,
}

/// DX9 shader profile (version token).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Profile {
    Vs11,
    Ps11,
    Vs20,
    Ps20,
    Ps20b,
    Vs30,
    Ps30,
}

impl Profile {
    pub fn from_version_token(v: u32) -> Result<Self> {
        match v {
            0xffff_0101 => Ok(Profile::Ps11),
            0xfffe_0101 => Ok(Profile::Vs11),
            0xfffe_0200 => Ok(Profile::Vs20),
            0xffff_0200 => Ok(Profile::Ps20),
            0xffff_0201 => Ok(Profile::Ps20b),
            0xfffe_0300 => Ok(Profile::Vs30),
            0xffff_0300 => Ok(Profile::Ps30),
            _ => Err(VcsError::new(format!(
                "unrecognized shader version token {v:#010x}"
            ))),
        }
    }

    pub fn stage(self) -> Stage {
        match self {
            Profile::Vs11 | Profile::Vs20 | Profile::Vs30 => Stage::Vertex,
            Profile::Ps11 | Profile::Ps20 | Profile::Ps20b | Profile::Ps30 => Stage::Pixel,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Profile::Vs11 => "vs_1_1",
            Profile::Ps11 => "ps_1_1",
            Profile::Vs20 => "vs_2_0",
            Profile::Ps20 => "ps_2_0",
            Profile::Ps20b => "ps_2_b",
            Profile::Vs30 => "vs_3_0",
            Profile::Ps30 => "ps_3_0",
        }
    }

    pub fn is_sm1(self) -> bool {
        matches!(self, Profile::Vs11 | Profile::Ps11)
    }

    pub fn is_sm3(self) -> bool {
        matches!(self, Profile::Vs30 | Profile::Ps30)
    }
}

/// D3D9 opcode numbers.
pub mod op {
    pub const NOP: u16 = 0;
    pub const MOV: u16 = 1;
    pub const ADD: u16 = 2;
    pub const SUB: u16 = 3;
    pub const MAD: u16 = 4;
    pub const MUL: u16 = 5;
    pub const RCP: u16 = 6;
    pub const RSQ: u16 = 7;
    pub const DP3: u16 = 8;
    pub const DP4: u16 = 9;
    pub const MIN: u16 = 10;
    pub const MAX: u16 = 11;
    pub const SLT: u16 = 12;
    pub const SGE: u16 = 13;
    pub const EXP: u16 = 14;
    pub const LOG: u16 = 15;
    pub const LIT: u16 = 16;
    pub const DST: u16 = 17;
    pub const LRP: u16 = 18;
    pub const FRC: u16 = 19;
    pub const M4X4: u16 = 20;
    pub const M4X3: u16 = 21;
    pub const M3X4: u16 = 22;
    pub const M3X3: u16 = 23;
    pub const M3X2: u16 = 24;
    pub const CALL: u16 = 25;
    pub const CALLNZ: u16 = 26;
    pub const LOOP: u16 = 27;
    pub const RET: u16 = 28;
    pub const ENDLOOP: u16 = 29;
    pub const LABEL: u16 = 30;
    pub const DCL: u16 = 31;
    pub const POW: u16 = 32;
    pub const CRS: u16 = 33;
    pub const SGN: u16 = 34;
    pub const ABS: u16 = 35;
    pub const NRM: u16 = 36;
    pub const SINCOS: u16 = 37;
    pub const REP: u16 = 38;
    pub const ENDREP: u16 = 39;
    pub const IF: u16 = 40;
    pub const IFC: u16 = 41;
    pub const ELSE: u16 = 42;
    pub const ENDIF: u16 = 43;
    pub const BREAK: u16 = 44;
    pub const BREAKC: u16 = 45;
    pub const MOVA: u16 = 46;
    pub const DEFB: u16 = 47;
    pub const DEFI: u16 = 48;
    pub const TEXCOORD: u16 = 64;
    pub const TEXKILL: u16 = 65;
    pub const TEXLD: u16 = 66;
    pub const TEXBEM: u16 = 67;
    pub const TEXBEML: u16 = 68;
    pub const TEXREG2AR: u16 = 69;
    pub const TEXREG2GB: u16 = 70;
    pub const TEXM3X2PAD: u16 = 71;
    pub const TEXM3X2TEX: u16 = 72;
    pub const TEXM3X3PAD: u16 = 73;
    pub const TEXM3X3TEX: u16 = 74;
    pub const TEXM3X3SPEC: u16 = 75;
    pub const TEXM3X3VSPEC: u16 = 76;
    pub const EXPP: u16 = 77;
    pub const LOGP: u16 = 78;
    pub const CND: u16 = 79;
    pub const DEF: u16 = 81;
    pub const TEXREG2RGB: u16 = 82;
    pub const TEXDP3TEX: u16 = 83;
    pub const TEXM3X2DEPTH: u16 = 84;
    pub const TEXDP3: u16 = 85;
    pub const TEXM3X3: u16 = 86;
    pub const TEXDEPTH: u16 = 87;
    pub const CMP: u16 = 88;
    pub const BEM: u16 = 89;
    pub const DP2ADD: u16 = 90;
    pub const DSX: u16 = 91;
    pub const DSY: u16 = 92;
    pub const TEXLDD: u16 = 93;
    pub const SETP: u16 = 94;
    pub const TEXLDL: u16 = 95;
    pub const BREAKP: u16 = 96;
}

pub fn opcode_name(opcode: u16) -> &'static str {
    match opcode {
        op::NOP => "nop",
        op::MOV => "mov",
        op::ADD => "add",
        op::SUB => "sub",
        op::MAD => "mad",
        op::MUL => "mul",
        op::RCP => "rcp",
        op::RSQ => "rsq",
        op::DP3 => "dp3",
        op::DP4 => "dp4",
        op::MIN => "min",
        op::MAX => "max",
        op::SLT => "slt",
        op::SGE => "sge",
        op::EXP => "exp",
        op::LOG => "log",
        op::LIT => "lit",
        op::DST => "dst",
        op::LRP => "lrp",
        op::FRC => "frc",
        op::M4X4 => "m4x4",
        op::M4X3 => "m4x3",
        op::M3X4 => "m3x4",
        op::M3X3 => "m3x3",
        op::M3X2 => "m3x2",
        op::CALL => "call",
        op::CALLNZ => "callnz",
        op::LOOP => "loop",
        op::RET => "ret",
        op::ENDLOOP => "endloop",
        op::LABEL => "label",
        op::DCL => "dcl",
        op::POW => "pow",
        op::CRS => "crs",
        op::SGN => "sgn",
        op::ABS => "abs",
        op::NRM => "nrm",
        op::SINCOS => "sincos",
        op::REP => "rep",
        op::ENDREP => "endrep",
        op::IF => "if",
        op::IFC => "ifc",
        op::ELSE => "else",
        op::ENDIF => "endif",
        op::BREAK => "break",
        op::BREAKC => "breakc",
        op::MOVA => "mova",
        op::DEFB => "defb",
        op::DEFI => "defi",
        op::TEXCOORD => "texcoord",
        op::TEXKILL => "texkill",
        op::TEXLD => "texld",
        op::TEXBEM => "texbem",
        op::TEXBEML => "texbeml",
        op::TEXREG2AR => "texreg2ar",
        op::TEXREG2GB => "texreg2gb",
        op::TEXM3X2PAD => "texm3x2pad",
        op::TEXM3X2TEX => "texm3x2tex",
        op::TEXM3X3PAD => "texm3x3pad",
        op::TEXM3X3TEX => "texm3x3tex",
        op::TEXM3X3SPEC => "texm3x3spec",
        op::TEXM3X3VSPEC => "texm3x3vspec",
        op::EXPP => "expp",
        op::LOGP => "logp",
        op::CND => "cnd",
        op::DEF => "def",
        op::TEXREG2RGB => "texreg2rgb",
        op::TEXDP3TEX => "texdp3tex",
        op::TEXM3X2DEPTH => "texm3x2depth",
        op::TEXDP3 => "texdp3",
        op::TEXM3X3 => "texm3x3",
        op::TEXDEPTH => "texdepth",
        op::CMP => "cmp",
        op::BEM => "bem",
        op::DP2ADD => "dp2add",
        op::DSX => "dsx",
        op::DSY => "dsy",
        op::TEXLDD => "texldd",
        op::SETP => "setp",
        op::TEXLDL => "texldl",
        op::BREAKP => "breakp",
        _ => "unknown",
    }
}

/// Instruction token bits 16..23 for IFC/BREAKC comparison function.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Comparison {
    Gt,
    Eq,
    Ge,
    Lt,
    Ne,
    Le,
    Unknown(u8),
}

impl Comparison {
    pub fn from_bits(v: u32) -> Self {
        match v & 0xff {
            1 => Comparison::Gt,
            2 => Comparison::Eq,
            3 => Comparison::Ge,
            4 => Comparison::Lt,
            5 => Comparison::Ne,
            6 => Comparison::Le,
            x => Comparison::Unknown(x as u8),
        }
    }

    pub fn wgsl_op(self) -> Option<&'static str> {
        match self {
            Comparison::Gt => Some(">"),
            Comparison::Eq => Some("=="),
            Comparison::Ge => Some(">="),
            Comparison::Lt => Some("<"),
            Comparison::Ne => Some("!="),
            Comparison::Le => Some("<="),
            Comparison::Unknown(_) => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Comparison::Gt => "gt",
            Comparison::Eq => "eq",
            Comparison::Ge => "ge",
            Comparison::Lt => "lt",
            Comparison::Ne => "ne",
            Comparison::Le => "le",
            Comparison::Unknown(_) => "unknown",
        }
    }
}

/// A register operand token, possibly paired with a relative address token.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Operand {
    pub token: u32,
    /// For relative constant operands this is the trailing address token (a0.component).
    pub relative_addr: Option<u32>,
}

impl Operand {
    pub fn reg_type(&self) -> u8 {
        (((self.token >> 28) & 7) | ((self.token >> 8) & 0x18)) as u8
    }
    pub fn reg_num(&self) -> u16 {
        (self.token & 0x7ff) as u16
    }
    pub fn is_relative(&self) -> bool {
        self.token & 0x2000 != 0
    }
    pub fn swizzle(&self) -> u8 {
        ((self.token >> 16) & 0xff) as u8
    }
    pub fn writemask(&self) -> u8 {
        ((self.token >> 16) & 0xf) as u8
    }
    pub fn src_modifier(&self) -> u8 {
        ((self.token >> 24) & 0xf) as u8
    }
    pub fn dst_modifier(&self) -> u8 {
        ((self.token >> 20) & 0xf) as u8
    }
    pub fn dst_shift(&self) -> u8 {
        ((self.token >> 24) & 0xf) as u8
    }
}

impl std::fmt::Display for Operand {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:#010x}", self.token)
    }
}

#[derive(Debug, Clone)]
pub struct Instruction {
    pub opcode: u16,
    pub token: u32,
    /// Logical operands (relative address tokens are folded into their source operand).
    pub operands: Vec<Operand>,
    /// DCL declaration token (usage/sampler-type), if this is a DCL.
    pub decl_token: Option<u32>,
    /// Immediate DWORDs of DEF/DEFB/DEFI.
    pub immediate_words: Vec<u32>,
}

impl Instruction {
    pub fn name(&self) -> &'static str {
        opcode_name(self.opcode)
    }

    pub fn is_texld_projective(&self) -> bool {
        (self.token >> 16) & 0x1 != 0
    }

    pub fn comparison(&self) -> Comparison {
        Comparison::from_bits(self.token >> 16)
    }
}

#[derive(Debug, Clone)]
pub struct Shader {
    pub profile: Profile,
    pub version_token: u32,
    pub instructions: Vec<Instruction>,
    pub ctabs: Vec<Ctab>,
}

impl Shader {
    pub fn instruction_count(&self) -> usize {
        self.instructions.len()
    }
}

fn sm1_operand_count(opcode: u16) -> Option<usize> {
    // SM1.x has no instruction-length field in the opcode token. Operand counts
    // come from the D3D8 instruction set table.
    let n = match opcode {
        0 => 0,
        1 => 2,
        2 | 3 => 3,
        4 => 4,
        5 => 3,
        6 | 7 => 2,
        8 | 9 | 10 | 11 | 12 | 13 => 3,
        14 | 15 | 16 => 2,
        17 => 3,
        18 => 4,
        19 => 2,
        20 | 21 | 22 | 23 | 24 => 3,
        25 => 3,
        26 => 2,
        27 => 2,
        28 => 0,
        29 => 0,
        30 => 1,
        31 => 2,
        32 | 33 => 3,
        34 | 35 | 36 => 2,
        37 => 3,
        38 => 2,
        39 => 0,
        40 => 1,
        41 => 2,
        42 | 43 => 0,
        44 => 0,
        45 => 2,
        46 => 1,
        47 | 48 => 5,
        65 => 1,
        66 => 1,
        67 | 68 => 2,
        69 | 70 => 1,
        71 | 72 => 1,
        73 | 74 => 1,
        75 | 76 => 1,
        80 => 1,
        81 => 5,
        _ => return None,
    };
    Some(n)
}

/// Decode one DX9 shader bytecode blob into a typed IR.
pub fn decode_bytecode(bytes: &[u8]) -> Result<Shader> {
    if bytes.len() < 8 || bytes.len() % 4 != 0 {
        return Err(VcsError::new(format!(
            "shader bytecode has invalid length {}",
            bytes.len()
        )));
    }
    let total_dwords = bytes.len() / 4;
    let mut dwords = Vec::with_capacity(total_dwords);
    for i in 0..total_dwords {
        dwords.push(u32::from_le_bytes([
            bytes[i * 4],
            bytes[i * 4 + 1],
            bytes[i * 4 + 2],
            bytes[i * 4 + 3],
        ]));
    }
    let version_token = dwords[0];
    let profile = Profile::from_version_token(version_token)?;
    let sm1 = profile.is_sm1();
    let mut instructions = Vec::new();
    let mut ctabs = Vec::new();
    let mut pos = 1usize;
    let mut saw_end = false;
    while pos < dwords.len() {
        let tok = dwords[pos];
        let opcode = (tok & 0xffff) as u16;
        if opcode == 0xffff {
            saw_end = true;
            pos += 1;
            break;
        }
        if opcode == 0xfffe {
            let len_dwords = ((tok >> 16) & 0x7fff) as usize;
            let payload_start = pos + 1;
            let payload_end = payload_start
                .checked_add(len_dwords)
                .ok_or_else(|| VcsError::new("comment length overflow"))?;
            if payload_end > dwords.len() {
                return Err(VcsError::new(format!(
                    "comment at dword {pos} extends past end (len {len_dwords})"
                )));
            }
            let mut payload = Vec::with_capacity(len_dwords * 4);
            for &w in &dwords[payload_start..payload_end] {
                payload.extend_from_slice(&w.to_le_bytes());
            }
            if payload.starts_with(b"CTAB") {
                let ctab = Ctab::parse(&payload)?;
                ctabs.push(ctab);
            }
            pos = payload_end;
            continue;
        }
        let raw_operand_count = if sm1 {
            sm1_operand_count(opcode)
                .ok_or_else(|| VcsError::new(format!("SM1 unknown opcode {opcode:#x} at dword {pos}")))?
        } else {
            ((tok >> 24) & 0xf) as usize
        };
        let op_start = pos + 1;
        let op_end = op_start
            .checked_add(raw_operand_count)
            .ok_or_else(|| VcsError::new("operand count overflow"))?;
        if op_end > dwords.len() {
            return Err(VcsError::new(format!(
                "instruction {} at dword {pos} truncated (needs {} operands)",
                opcode_name(opcode),
                raw_operand_count
            )));
        }
        let raw = &dwords[op_start..op_end];
        let (operands, decl_token, immediate_words) =
            decode_instruction_operands(opcode, raw, sm1, pos)?;
        instructions.push(Instruction {
            opcode,
            token: tok,
            operands,
            decl_token,
            immediate_words,
        });
        pos = op_end;
    }
    if !saw_end {
        return Err(VcsError::new("shader bytecode missing END token (0xffff)"));
    }
    if pos != dwords.len() {
        return Err(VcsError::new(format!(
            "trailing {} dword(s) after END token",
            dwords.len() - pos
        )));
    }
    let shader = Shader {
        profile,
        version_token,
        instructions,
        ctabs,
    };
    validate_control_flow(&shader)?;
    Ok(shader)
}

fn decode_instruction_operands(
    opcode: u16,
    raw: &[u32],
    sm1: bool,
    pos: usize,
) -> Result<(Vec<Operand>, Option<u32>, Vec<u32>)> {
    match opcode {
        op::DEF | op::DEFB | op::DEFI => {
            if raw.len() != 5 {
                return Err(VcsError::new(format!(
                    "{} at dword {pos} has {} raw operands, expected 5",
                    opcode_name(opcode),
                    raw.len()
                )));
            }
            Ok((
                vec![Operand {
                    token: raw[0],
                    relative_addr: None,
                }],
                None,
                raw[1..].to_vec(),
            ))
        }
        op::DCL => {
            if raw.len() != 2 {
                return Err(VcsError::new(format!(
                    "dcl at dword {pos} has {} raw operands, expected 2",
                    raw.len()
                )));
            }
            Ok((
                vec![Operand {
                    token: raw[1],
                    relative_addr: None,
                }],
                Some(raw[0]),
                Vec::new(),
            ))
        }
        _ => {
            if sm1 {
                // SM1.x relative addressing (bit 13) implicitly uses a0.x and
                // does not carry a separate trailing address token.
                let operands = raw
                    .iter()
                    .map(|&token| Operand {
                        token,
                        relative_addr: None,
                    })
                    .collect();
                return Ok((operands, None, Vec::new()));
            }
            let mut operands = Vec::new();
            let mut i = 0usize;
            while i < raw.len() {
                let token = raw[i];
                let mut relative_addr = None;
                if token & 0x2000 != 0 {
                    if i + 1 >= raw.len() {
                        return Err(VcsError::new(format!(
                            "{} at dword {pos}: relative operand lacks address token",
                            opcode_name(opcode)
                        )));
                    }
                    let addr = raw[i + 1];
                    let addr_type = ((addr >> 28) & 7) | ((addr >> 8) & 0x18);
                    if addr_type != 3 {
                        return Err(VcsError::new(format!(
                            "{} at dword {pos}: relative address token {addr:#010x} has type {addr_type}, expected address(3)",
                            opcode_name(opcode)
                        )));
                    }
                    relative_addr = Some(addr);
                    i += 2;
                } else {
                    i += 1;
                }
                operands.push(Operand {
                    token,
                    relative_addr,
                });
            }
            Ok((operands, None, Vec::new()))
        }
    }
}

fn validate_control_flow(shader: &Shader) -> Result<()> {
    #[derive(Debug)]
    enum Block {
        If { else_seen: bool },
        Loop,
    }
    let mut stack: Vec<Block> = Vec::new();
    for (idx, inst) in shader.instructions.iter().enumerate() {
        match inst.opcode {
            op::IF | op::IFC => stack.push(Block::If { else_seen: false }),
            op::REP | op::LOOP => stack.push(Block::Loop),
            op::ELSE => match stack.last_mut() {
                Some(Block::If { else_seen }) if !*else_seen => *else_seen = true,
                _ => {
                    return Err(VcsError::new(format!(
                        "unmatched else at instruction {idx}"
                    )));
                }
            },
            op::ENDIF => match stack.pop() {
                Some(Block::If { .. }) => {}
                _ => {
                    return Err(VcsError::new(format!(
                        "unmatched endif at instruction {idx}"
                    )));
                }
            },
            op::ENDREP | op::ENDLOOP => match stack.pop() {
                Some(Block::Loop) => {}
                _ => {
                    return Err(VcsError::new(format!(
                        "unmatched endrep/endloop at instruction {idx}"
                    )));
                }
            },
            _ => {}
        }
    }
    if let Some(block) = stack.last() {
        return Err(VcsError::new(format!(
            "unterminated control block {block:?} at end of shader"
        )));
    }
    Ok(())
}
