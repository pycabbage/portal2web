use crate::ctab::Ctab;
use crate::error::{Result, VcsError};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Stage {
    Vertex,
    Pixel,
}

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

#[rustfmt::skip]
const PROFILES: &[(Profile, u32, &str)] = &[
    (Profile::Ps11, 0xffff_0101, "ps_1_1"),
    (Profile::Vs11, 0xfffe_0101, "vs_1_1"),
    (Profile::Vs20, 0xfffe_0200, "vs_2_0"),
    (Profile::Ps20, 0xffff_0200, "ps_2_0"),
    (Profile::Ps20b, 0xffff_0201, "ps_2_b"),
    (Profile::Vs30, 0xfffe_0300, "vs_3_0"),
    (Profile::Ps30, 0xffff_0300, "ps_3_0"),
];

impl Profile {
    pub fn from_version_token(v: u32) -> Result<Self> {
        PROFILES.iter().find(|p| p.1 == v).map(|p| p.0)
            .ok_or_else(|| VcsError::new("unrecognized version token"))
    }
    pub fn stage(self) -> Stage {
        if matches!(self, Vs11 | Vs20 | Vs30) { Stage::Vertex }
        else { Stage::Pixel }
    }
    pub fn name(self) -> &'static str {
        PROFILES.iter().find(|p| p.0 == self).map_or("unknown", |p| p.2)
    }
    pub fn is_sm1(self) -> bool { matches!(self, Vs11 | Ps11) }
    pub fn is_sm3(self) -> bool { matches!(self, Vs30 | Ps30) }
}
use Profile::*;

macro_rules! op_table {
    ($($n:ident = $code:expr => $name:expr),* $(,)?) => {
        pub mod op { $(pub const $n: u16 = $code;)* }
        pub const OPCODE_TABLE: &[(u16, &str)] = &[$(($code, $name)),*];
    };
}
#[rustfmt::skip]
op_table! {
    NOP=0=>"nop", MOV=1=>"mov", ADD=2=>"add", SUB=3=>"sub",
    MAD=4=>"mad", MUL=5=>"mul", RCP=6=>"rcp", RSQ=7=>"rsq",
    DP3=8=>"dp3", DP4=9=>"dp4", MIN=10=>"min", MAX=11=>"max",
    SLT=12=>"slt", SGE=13=>"sge", EXP=14=>"exp", LOG=15=>"log",
    LIT=16=>"lit", DST=17=>"dst", LRP=18=>"lrp", FRC=19=>"frc",
    M4X4=20=>"m4x4", M4X3=21=>"m4x3", M3X4=22=>"m3x4", M3X3=23=>"m3x3",
    M3X2=24=>"m3x2", CALL=25=>"call", CALLNZ=26=>"callnz",
    LOOP=27=>"loop", RET=28=>"ret", ENDLOOP=29=>"endloop",
    LABEL=30=>"label", DCL=31=>"dcl", POW=32=>"pow", CRS=33=>"crs",
    SGN=34=>"sgn", ABS=35=>"abs", NRM=36=>"nrm", SINCOS=37=>"sincos",
    REP=38=>"rep", ENDREP=39=>"endrep", IF=40=>"if", IFC=41=>"ifc",
    ELSE=42=>"else", ENDIF=43=>"endif", BREAK=44=>"break",
    BREAKC=45=>"breakc", MOVA=46=>"mova", DEFB=47=>"defb",
    DEFI=48=>"defi", TEXCOORD=64=>"texcoord", TEXKILL=65=>"texkill",
    TEXLD=66=>"texld", TEXBEM=67=>"texbem", TEXBEML=68=>"texbeml",
    TEXREG2AR=69=>"texreg2ar", TEXREG2GB=70=>"texreg2gb",
    TEXM3X2PAD=71=>"texm3x2pad", TEXM3X2TEX=72=>"texm3x2tex",
    TEXM3X3PAD=73=>"texm3x3pad", TEXM3X3TEX=74=>"texm3x3tex",
    TEXM3X3SPEC=75=>"texm3x3spec", TEXM3X3VSPEC=76=>"texm3x3vspec",
    EXPP=77=>"expp", LOGP=78=>"logp", CND=79=>"cnd", DEF=81=>"def",
    TEXREG2RGB=82=>"texreg2rgb", TEXDP3TEX=83=>"texdp3tex",
    TEXM3X2DEPTH=84=>"texm3x2depth", TEXDP3=85=>"texdp3",
    TEXM3X3=86=>"texm3x3", TEXDEPTH=87=>"texdepth", CMP=88=>"cmp",
    BEM=89=>"bem", DP2ADD=90=>"dp2add", DSX=91=>"dsx", DSY=92=>"dsy",
    TEXLDD=93=>"texldd", SETP=94=>"setp", TEXLDL=95=>"texldl",
    BREAKP=96=>"breakp",
}

pub fn opcode_name(opcode: u16) -> &'static str {
    OPCODE_TABLE
        .iter()
        .find(|&&(c, _)| c == opcode)
        .map_or("unknown", |&(_, n)| n)
}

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

#[rustfmt::skip]
const CMPS: &[(Comparison, &str, &str)] = &[
    (Comparison::Gt, ">", "gt"), (Comparison::Eq, "==", "eq"),
    (Comparison::Ge, ">=", "ge"), (Comparison::Lt, "<", "lt"),
    (Comparison::Ne, "!=", "ne"), (Comparison::Le, "<=", "le"),
];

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
        CMPS.iter().find(|c| c.0 == self).map(|c| c.1)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Operand { pub token: u32, pub relative_addr: Option<u32> }

#[rustfmt::skip]
impl Operand {
    pub fn reg_type(&self) -> u8 {
        (((self.token >> 28) & 7) | ((self.token >> 8) & 0x18)) as u8
    }
    pub fn reg_num(&self) -> u16 { (self.token & 0x7ff) as u16 }
    pub fn is_relative(&self) -> bool { self.token & 0x2000 != 0 }
    pub fn swizzle(&self) -> u8 { ((self.token >> 16) & 0xff) as u8 }
    pub fn writemask(&self) -> u8 { ((self.token >> 16) & 0xf) as u8 }
    pub fn src_modifier(&self) -> u8 { ((self.token >> 24) & 0xf) as u8 }
    pub fn dst_modifier(&self) -> u8 { ((self.token >> 20) & 0xf) as u8 }
    pub fn dst_shift(&self) -> u8 { ((self.token >> 24) & 0xf) as u8 }
}

#[derive(Debug, Clone)]
pub struct Instruction {
    pub opcode: u16, pub token: u32, pub operands: Vec<Operand>,
    pub decl_token: Option<u32>, pub immediate_words: Vec<u32>,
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
    pub profile: Profile, pub version_token: u32,
    pub instructions: Vec<Instruction>, pub ctabs: Vec<Ctab>,
}

#[rustfmt::skip]
const SM1_OPERANDS: &[(u16, u8)] = &[
    (0,0),(1,2),(2,3),(3,3),(4,4),(5,3),(6,2),(7,2),
    (8,3),(9,3),(10,3),(11,3),(12,3),(13,3),(14,2),(15,2),
    (16,2),(17,3),(18,4),(19,2),(20,3),(21,3),(22,3),(23,3),
    (24,3),(25,3),(26,2),(27,2),(28,0),(29,0),(30,1),(31,2),
    (32,3),(33,3),(34,2),(35,2),(36,2),(37,3),(38,2),(39,0),
    (40,1),(41,2),(42,0),(43,0),(44,0),(45,2),(46,1),(47,5),
    (48,5),(65,1),(66,1),(67,2),(68,2),(69,1),(70,1),(71,1),
    (72,1),(73,1),(74,1),(75,1),(76,1),(80,1),(81,5),
];

fn sm1_operand_count(opcode: u16) -> Option<usize> {
    SM1_OPERANDS
        .iter()
        .find(|&&(c, _)| c == opcode)
        .map(|&(_, n)| n as usize)
}

#[rustfmt::skip]
pub fn decode_bytecode(bytes: &[u8]) -> Result<Shader> {
    if bytes.len() < 8 || bytes.len() % 4 != 0 {
        return Err(VcsError::new(format!(
            "shader bytecode has invalid length {}", bytes.len())));
    }
    let dwords: Vec<u32> = bytes.chunks_exact(4)
        .map(|b| u32::from_le_bytes(b.try_into().unwrap())).collect();
    let version_token = dwords[0];
    let profile = Profile::from_version_token(version_token)?;
    let sm1 = profile.is_sm1();
    let mut instructions = Vec::new();
    let mut pos = 1usize;
    let mut saw_end = false;
    while pos < dwords.len() {
        let tok = dwords[pos];
        let opcode = (tok & 0xffff) as u16;
        if opcode == 0xffff {
            saw_end = true; pos += 1; break;
        }
        if opcode == 0xfffe {
            let len = ((tok >> 16) & 0x7fff) as usize;
            let (start, end) = (pos + 1, (pos + 1).checked_add(len)
                .ok_or_else(|| VcsError::new("comment length overflow"))?);
            if end > dwords.len() {
                return Err(VcsError::new(format!(
                    "comment at dword {pos} extends past end (len {len})")));
            }
            let _ = (start, end);
            pos = end;
            continue;
        }
        let raw_n = if sm1 {
            sm1_operand_count(opcode).ok_or_else(|| VcsError::new(
                format!("SM1 unknown opcode {opcode:#x} at dword {pos}")))?
        } else {
            ((tok >> 24) & 0xf) as usize
        };
        let start = pos + 1;
        let end = start.checked_add(raw_n)
            .ok_or_else(|| VcsError::new("operand count overflow"))?;
        if end > dwords.len() {
            return Err(VcsError::new(format!(
                "instruction {} at dword {pos} truncated (needs {} operands)",
                opcode_name(opcode), raw_n)));
        }
        let (operands, decl_token, immediate_words) =
            decode_instruction_operands(opcode, &dwords[start..end], sm1, pos)?;
        instructions.push(Instruction {
            opcode, token: tok, operands, decl_token, immediate_words,
        });
        pos = end;
    }
    if !saw_end {
        return Err(VcsError::new("shader bytecode missing END token (0xffff)"));
    }
    if pos != dwords.len() {
        return Err(VcsError::new(format!(
            "trailing {} dword(s) after END token", dwords.len() - pos)));
    }
    Ok(Shader { profile, version_token, instructions, ctabs: Vec::new() })
}

#[rustfmt::skip]
fn decode_instruction_operands(
    opcode: u16, raw: &[u32], sm1: bool, pos: usize
) -> Result<(Vec<Operand>, Option<u32>, Vec<u32>)> {
    let opnd = |token, relative_addr| Operand { token, relative_addr };
    match opcode {
        op::DEF | op::DEFB | op::DEFI => {
            if raw.len() != 5 {
                return Err(VcsError::new(format!(
                    "{} at dword {pos} has {} raw operands, expected 5",
                    opcode_name(opcode), raw.len())));
            }
            Ok((vec![opnd(raw[0], None)], None, raw[1..].to_vec()))
        }
        op::DCL => {
            if raw.len() != 2 {
                return Err(VcsError::new(format!(
                    "dcl at dword {pos} has {} raw operands, expected 2",
                    raw.len())));
            }
            Ok((vec![opnd(raw[1], None)], Some(raw[0]), Vec::new()))
        }
        _ if sm1 => Ok((raw.iter().map(|&t| opnd(t, None)).collect(),
                        None, Vec::new())),
        _ => {
            let mut operands = Vec::new();
            let mut i = 0usize;
            while i < raw.len() {
                let token = raw[i];
                let mut rel = None;
                if token & 0x2000 != 0 {
                    let msg = format!(
                        "{} at dword {pos}: relative operand lacks \
                         address token", opcode_name(opcode));
                    let addr = *raw.get(i + 1)
                        .ok_or_else(|| VcsError::new(msg))?;
                    let addr_type = ((addr >> 28) & 7) | ((addr >> 8) & 0x18);
                    if addr_type != 3 {
                        let msg = format!(
                            "{} at dword {pos}: relative address token \
                             {addr:#010x} has type {addr_type}, expected \
                             address(3)", opcode_name(opcode));
                        return Err(VcsError::new(msg));
                    }
                    rel = Some(addr); i += 2;
                } else { i += 1; }
                operands.push(opnd(token, rel));
            }
            Ok((operands, None, Vec::new()))
        }
    }
}
