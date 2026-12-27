//! x86-32 -> IR lifter (table-driven/helper-based to keep the implementation compact).

use std::collections::{BTreeMap, VecDeque};

use iced_x86::{ConditionCode, Decoder, DecoderOptions, Instruction, Mnemonic, OpKind, Register};

use crate::eh_frame::{self, Fde};
use crate::elf::Elf32;
use crate::ir::*;
use crate::reloc::{LoadedImage, Target};
use crate::wasm::ExternRange;

fn map_gpr(r: Register) -> Option<RegRef> {
    use Register::*;
    let (reg, width, high) = match r {
        EAX => (Reg32::Eax, 4, false),
        AX => (Reg32::Eax, 2, false),
        AL => (Reg32::Eax, 1, false),
        AH => (Reg32::Eax, 1, true),
        ECX => (Reg32::Ecx, 4, false),
        CX => (Reg32::Ecx, 2, false),
        CL => (Reg32::Ecx, 1, false),
        CH => (Reg32::Ecx, 1, true),
        EDX => (Reg32::Edx, 4, false),
        DX => (Reg32::Edx, 2, false),
        DL => (Reg32::Edx, 1, false),
        DH => (Reg32::Edx, 1, true),
        EBX => (Reg32::Ebx, 4, false),
        BX => (Reg32::Ebx, 2, false),
        BL => (Reg32::Ebx, 1, false),
        BH => (Reg32::Ebx, 1, true),
        ESP => (Reg32::Esp, 4, false),
        SP => (Reg32::Esp, 2, false),
        EBP => (Reg32::Ebp, 4, false),
        BP => (Reg32::Ebp, 2, false),
        ESI => (Reg32::Esi, 4, false),
        SI => (Reg32::Esi, 2, false),
        EDI => (Reg32::Edi, 4, false),
        DI => (Reg32::Edi, 2, false),
        _ => return Option::None,
    };
    Some(RegRef { reg, width, high })
}

fn map_reg32(r: Register) -> Option<Reg32> {
    map_gpr(r).and_then(|rr| if rr.width == 4 { Some(rr.reg) } else { None })
}

fn map_xmm(r: Register) -> Option<u8> {
    use Register::*;
    Option::Some(match r {
        XMM0 => 0,
        XMM1 => 1,
        XMM2 => 2,
        XMM3 => 3,
        XMM4 => 4,
        XMM5 => 5,
        XMM6 => 6,
        XMM7 => 7,
        _ => return Option::None,
    })
}

fn fmt_insn(i: &Instruction) -> String {
    let mut s = format!("{:?}", i.mnemonic()).to_lowercase();
    for n in 0..i.op_count() {
        s.push(if n == 0 { ' ' } else { ',' });
        match i.op_kind(n) {
            OpKind::Register => s.push_str(&format!("{:?}", i.op_register(n))),
            OpKind::Memory => s.push_str(&format!("mem{}", i.memory_size().size())),
            _ => s.push_str(&format!("{:#x}", i.immediate(n))),
        }
    }
    s
}

fn imm_val(insn: &Instruction, idx: u32) -> u32 {
    match insn.op_kind(idx) {
        OpKind::Immediate8 | OpKind::Immediate8to16 | OpKind::Immediate8to32 => {
            (insn.immediate8() as i8 as i32) as u32
        }
        OpKind::Immediate16 => insn.immediate16() as u32,
        _ => insn.immediate(idx) as u32,
    }
}

fn is_imm(k: OpKind) -> bool {
    matches!(
        k,
        OpKind::Immediate8
            | OpKind::Immediate8to16
            | OpKind::Immediate8to32
            | OpKind::Immediate16
            | OpKind::Immediate32
            | OpKind::Immediate64
    )
}

fn mem_operand(insn: &Instruction, width: u8) -> Result<Mem, String> {
    let seg = insn.memory_segment();
    let segment = match seg {
        Register::FS => MemSeg::Fs,
        Register::GS => MemSeg::Gs,
        _ => MemSeg::None,
    };
    let base = match insn.memory_base() {
        Register::None => None,
        r => Some(map_reg32(r).ok_or_else(|| format!("memory base {r:?} unsupported"))?),
    };
    let index = match insn.memory_index() {
        Register::None => None,
        r => Some(map_reg32(r).ok_or_else(|| format!("memory index {r:?} unsupported"))?),
    };
    let scale = if index.is_some() {
        insn.memory_index_scale() as u8
    } else {
        1
    };
    let w = if width != 0 {
        width
    } else {
        insn.memory_size().size() as u8
    };
    if !matches!(w, 1 | 2 | 4 | 8 | 16) {
        return Err(format!("memory width {w} unsupported"));
    }
    Ok(Mem {
        base,
        index,
        scale,
        disp: insn.memory_displacement32(),
        width: w,
        segment,
    })
}

fn operand_width(insn: &Instruction, idx: u32) -> Option<u8> {
    match insn.op_kind(idx) {
        OpKind::Register => map_gpr(insn.op_register(idx)).map(|r| r.width),
        OpKind::Memory => Some(insn.memory_size().size() as u8),
        _ => None,
    }
}

fn val_of(insn: &Instruction, idx: u32, width_hint: Option<u8>) -> Result<Val, String> {
    match insn.op_kind(idx) {
        OpKind::Register => {
            let r = insn.op_register(idx);
            map_gpr(r)
                .map(Val::Reg)
                .ok_or_else(|| format!("register {r:?} unsupported"))
        }
        OpKind::Memory => {
            let w = width_hint.unwrap_or_else(|| insn.memory_size().size() as u8);
            Ok(Val::Mem(mem_operand(insn, w)?))
        }
        k if is_imm(k) => Ok(Val::Imm(imm_val(insn, idx))),
        k => Err(format!("operand kind {k:?} unsupported")),
    }
}

fn sse_val(insn: &Instruction, idx: u32, mem_width: u8) -> Result<SseVal, String> {
    match insn.op_kind(idx) {
        OpKind::Register => {
            let r = insn.op_register(idx);
            map_xmm(r)
                .map(SseVal::Xmm)
                .ok_or_else(|| format!("SSE register {r:?} unsupported"))
        }
        OpKind::Memory => Ok(SseVal::Mem(mem_operand(insn, mem_width)?)),
        k => Err(format!("SSE operand kind {k:?} unsupported")),
    }
}

fn xmm_of(insn: &Instruction, idx: u32) -> Result<u8, String> {
    if insn.op_kind(idx) != OpKind::Register {
        return Err("expected xmm register".into());
    }
    let r = insn.op_register(idx);
    map_xmm(r).ok_or_else(|| format!("expected xmm register, got {r:?}"))
}

fn is_xmm(insn: &Instruction, idx: u32) -> bool {
    insn.op_kind(idx) == OpKind::Register && map_xmm(insn.op_register(idx)).is_some()
}

fn cc_of(c: ConditionCode) -> Option<Cond> {
    Some(match c {
        ConditionCode::o => Cond::O,
        ConditionCode::no => Cond::No,
        ConditionCode::b => Cond::B,
        ConditionCode::ae => Cond::Ae,
        ConditionCode::e => Cond::E,
        ConditionCode::ne => Cond::Ne,
        ConditionCode::be => Cond::Be,
        ConditionCode::a => Cond::A,
        ConditionCode::s => Cond::S,
        ConditionCode::ns => Cond::Ns,
        ConditionCode::p => Cond::P,
        ConditionCode::np => Cond::Np,
        ConditionCode::l => Cond::L,
        ConditionCode::ge => Cond::Ge,
        ConditionCode::le => Cond::Le,
        ConditionCode::g => Cond::G,
        ConditionCode::None => return None,
    })
}

fn is_jcc(m: Mnemonic) -> bool {
    use Mnemonic::*;
    matches!(
        m,
        Jo | Jno | Jb | Jae | Je | Jne | Jbe | Ja | Js | Jns | Jp | Jnp | Jl | Jge | Jle | Jg
    )
}

fn is_near_branch(k: OpKind) -> bool {
    matches!(
        k,
        OpKind::NearBranch16 | OpKind::NearBranch32 | OpKind::NearBranch64
    )
}

fn unpack_mask(lane: usize, high: bool) -> [u8; 16] {
    let n = 16 / lane;
    let half = n / 2;
    let off = if high { half } else { 0 };
    let mut m = [0u8; 16];
    for j in 0..half {
        for b in 0..lane {
            m[(2 * j) * lane + b] = ((off + j) * lane + b) as u8;
            m[(2 * j + 1) * lane + b] = (16 + (off + j) * lane + b) as u8;
        }
    }
    m
}
fn shufps_mask(imm: u8) -> [u8; 16] {
    let sel = [imm & 3, (imm >> 2) & 3, (imm >> 4) & 3, (imm >> 6) & 3];
    let mut m = [0u8; 16];
    for (i, s) in sel.iter().enumerate() {
        let src = if i < 2 { 0 } else { 16 };
        for b in 0..4 {
            m[i * 4 + b] = (src + *s as usize * 4 + b) as u8;
        }
    }
    m
}
fn shufpd_mask(imm: u8) -> [u8; 16] {
    let mut m = [0u8; 16];
    let s0 = (imm & 1) as usize * 8;
    let s1 = 16 + ((imm >> 1) & 1) as usize * 8;
    for b in 0..8 {
        m[b] = (s0 + b) as u8;
        m[8 + b] = (s1 + b) as u8;
    }
    m
}
fn pshufd_mask(imm: u8) -> [u8; 16] {
    let mut m = [0u8; 16];
    for i in 0..4 {
        let s = ((imm >> (2 * i)) & 3) as usize * 4;
        for b in 0..4 {
            m[i * 4 + b] = (16 + s + b) as u8;
        }
    }
    m
}

fn float_bin(m: Mnemonic) -> Option<(SseBinKind, Option<u8>, bool)> {
    use Mnemonic::*;
    use SseBinKind as B;
    Some(match m {
        Addps => (B::Add, None, false),
        Addpd => (B::Add, None, true),
        Addss => (B::Add, Some(4), false),
        Addsd => (B::Add, Some(8), true),
        Subps => (B::Sub, None, false),
        Subpd => (B::Sub, None, true),
        Subss => (B::Sub, Some(4), false),
        Subsd => (B::Sub, Some(8), true),
        Mulps => (B::Mul, None, false),
        Mulpd => (B::Mul, None, true),
        Mulss => (B::Mul, Some(4), false),
        Mulsd => (B::Mul, Some(8), true),
        Divps => (B::Div, None, false),
        Divpd => (B::Div, None, true),
        Divss => (B::Div, Some(4), false),
        Divsd => (B::Div, Some(8), true),
        Sqrtps => (B::Sqrt, None, false),
        Sqrtpd => (B::Sqrt, None, true),
        Sqrtss => (B::Sqrt, Some(4), false),
        Sqrtsd => (B::Sqrt, Some(8), true),
        Minps => (B::Min, None, false),
        Minpd => (B::Min, None, true),
        Minss => (B::Min, Some(4), false),
        Minsd => (B::Min, Some(8), true),
        Maxps => (B::Max, None, false),
        Maxpd => (B::Max, None, true),
        Maxss => (B::Max, Some(4), false),
        Maxsd => (B::Max, Some(8), true),
        _ => return None,
    })
}

fn int_bin(m: Mnemonic) -> Option<(SseIntKind, u8)> {
    use Mnemonic::*;
    use SseIntKind as I;
    Some(match m {
        Paddb => (I::Add, 8),
        Paddw => (I::Add, 16),
        Paddd => (I::Add, 32),
        Paddq => (I::Add, 64),
        Psubb => (I::Sub, 8),
        Psubw => (I::Sub, 16),
        Psubd => (I::Sub, 32),
        Psubq => (I::Sub, 64),
        Pmullw => (I::Mul, 16),
        Pmulld => (I::Mul, 32),
        Pcmpeqb => (I::Eq, 8),
        Pcmpeqw => (I::Eq, 16),
        Pcmpeqd => (I::Eq, 32),
        Pcmpgtb => (I::Gt, 8),
        Pcmpgtw => (I::Gt, 16),
        Pcmpgtd => (I::Gt, 32),
        Paddsb => (I::AddSatS, 8),
        Paddsw => (I::AddSatS, 16),
        Paddusb => (I::AddSatU, 8),
        Paddusw => (I::AddSatU, 16),
        Psubsb => (I::SubSatS, 8),
        Psubsw => (I::SubSatS, 16),
        Psubusb => (I::SubSatU, 8),
        Psubusw => (I::SubSatU, 16),
        _ => return None,
    })
}

fn lower_sse(insn: &Instruction) -> Result<Option<Op>, String> {
    use Mnemonic::*;
    let m = insn.mnemonic();
    let mk = |op: SseOp| Ok(Some(Op::Sse(op)));
    match m {
        Movaps | Movups | Movapd | Movupd | Movdqa | Movdqu | Movntps | Movntdq => {
            if insn.op_count() != 2 {
                return Err("movaps operand count".into());
            }
            mk(SseOp::Mov {
                dst: sse_val(insn, 0, 16)?,
                src: sse_val(insn, 1, 16)?,
                scalar: None,
                zero_upper: false,
            })
        }
        Movss | Movsd => {
            if insn.op_count() != 2 {
                return Err("movss/movsd operand count".into());
            }
            let scalar = if m == Movss { 4 } else { 8 };
            let dst = sse_val(insn, 0, scalar)?;
            let src = sse_val(insn, 1, scalar)?;
            let zero_upper = matches!(dst, SseVal::Xmm(_)) && matches!(src, SseVal::Mem(_));
            mk(SseOp::Mov {
                dst,
                src,
                scalar: Some(scalar),
                zero_upper,
            })
        }
        Movd | Movq => {
            if insn.op_count() != 2 {
                return Err("movd/movq operand count".into());
            }
            let width = if m == Movd { 4 } else { 8 };
            if is_xmm(insn, 0) && is_xmm(insn, 1) {
                mk(SseOp::Mov {
                    dst: SseVal::Xmm(xmm_of(insn, 0)?),
                    src: SseVal::Xmm(xmm_of(insn, 1)?),
                    scalar: Some(8),
                    zero_upper: true,
                })
            } else if is_xmm(insn, 0) {
                let other = val_of(insn, 1, Some(width))?;
                mk(SseOp::Movd {
                    to_xmm: true,
                    width,
                    xmm: xmm_of(insn, 0)?,
                    other,
                })
            } else {
                let other = val_of(insn, 0, Some(width))?;
                mk(SseOp::Movd {
                    to_xmm: false,
                    width,
                    xmm: xmm_of(insn, 1)?,
                    other,
                })
            }
        }
        Movlps | Movhps | Movlpd | Movhpd => {
            let high = matches!(m, Movhps | Movhpd);
            if is_xmm(insn, 0) {
                mk(SseOp::MovLane {
                    high,
                    load: true,
                    xmm: xmm_of(insn, 0)?,
                    mem: mem_operand(insn, 8)?,
                })
            } else {
                mk(SseOp::MovLane {
                    high,
                    load: false,
                    xmm: xmm_of(insn, 1)?,
                    mem: mem_operand(insn, 8)?,
                })
            }
        }
        Movlhps => mk(SseOp::Shuffle {
            mask: [0, 1, 2, 3, 4, 5, 6, 7, 16, 17, 18, 19, 20, 21, 22, 23],
            dst: xmm_of(insn, 0)?,
            src: sse_val(insn, 1, 16)?,
        }),
        Movhlps => mk(SseOp::Shuffle {
            mask: [24, 25, 26, 27, 28, 29, 30, 31, 8, 9, 10, 11, 12, 13, 14, 15],
            dst: xmm_of(insn, 0)?,
            src: sse_val(insn, 1, 16)?,
        }),
        Andps | Andpd | Pand => mk(SseOp::Logic {
            kind: SseLogicKind::And,
            dst: xmm_of(insn, 0)?,
            src: sse_val(insn, 1, 16)?,
        }),
        Andnps | Andnpd | Pandn => mk(SseOp::Logic {
            kind: SseLogicKind::AndNot,
            dst: xmm_of(insn, 0)?,
            src: sse_val(insn, 1, 16)?,
        }),
        Orps | Orpd | Por => mk(SseOp::Logic {
            kind: SseLogicKind::Or,
            dst: xmm_of(insn, 0)?,
            src: sse_val(insn, 1, 16)?,
        }),
        Xorps | Xorpd | Pxor => mk(SseOp::Logic {
            kind: SseLogicKind::Xor,
            dst: xmm_of(insn, 0)?,
            src: sse_val(insn, 1, 16)?,
        }),
        Cmpps | Cmppd | Cmpss | Cmpsd if insn.op_count() == 3 => {
            let imm = imm_val(insn, 2) & 0xff;
            let kind = match imm {
                0 => SseCmpKind::Eq,
                1 => SseCmpKind::Lt,
                2 => SseCmpKind::Le,
                4 => SseCmpKind::Ne,
                _ => return Err(format!("cmp predicate {imm} unsupported")),
            };
            let (scalar, double) = match m {
                Cmpps => (None, false),
                Cmppd => (None, true),
                Cmpss => (Some(4), false),
                _ => (Some(8), true),
            };
            let memw = scalar.unwrap_or(16);
            mk(SseOp::Cmp {
                kind,
                dst: xmm_of(insn, 0)?,
                src: sse_val(insn, 1, memw)?,
                scalar,
                double,
            })
        }
        Cvtsi2ss | Cvtsi2sd => {
            let kind = if m == Cvtsi2ss {
                SseCvtKind::I32ToF32
            } else {
                SseCvtKind::I32ToF64
            };
            mk(SseOp::CvtGpr {
                kind,
                dst: xmm_of(insn, 0)?,
                src: val_of(insn, 1, Some(4))?,
            })
        }
        Cvttss2si | Cvttsd2si | Cvtss2si | Cvtsd2si => {
            let (scalar, trunc) = match m {
                Cvttss2si => (4, true),
                Cvttsd2si => (8, true),
                Cvtss2si => (4, false),
                _ => (8, false),
            };
            let kind = match (scalar, trunc) {
                (4, true) => SseCvtKind::F32ToI32Trunc,
                (8, true) => SseCvtKind::F64ToI32Trunc,
                (4, false) => SseCvtKind::F32ToI32Round,
                _ => SseCvtKind::F64ToI32Round,
            };
            let dst = map_gpr(insn.op_register(0)).ok_or("cvttss2si dst not gpr")?;
            mk(SseOp::CvtToGpr {
                kind,
                dst,
                src: sse_val(insn, 1, scalar)?,
            })
        }
        Cvtss2sd | Cvtsd2ss => {
            let (kind, scalar) = if m == Cvtss2sd {
                (SseCvtKind::F32ToF64, 4)
            } else {
                (SseCvtKind::F64ToF32, 8)
            };
            mk(SseOp::Cvt {
                kind,
                dst: xmm_of(insn, 0)?,
                src: sse_val(insn, 1, scalar)?,
            })
        }
        Cvtdq2ps => mk(SseOp::Cvt {
            kind: SseCvtKind::I32x4ToF32x4,
            dst: xmm_of(insn, 0)?,
            src: sse_val(insn, 1, 16)?,
        }),
        Cvtdq2pd => mk(SseOp::Cvt {
            kind: SseCvtKind::I32x4ToF64x2,
            dst: xmm_of(insn, 0)?,
            src: sse_val(insn, 1, 8)?,
        }),
        Cvttps2dq => mk(SseOp::Cvt {
            kind: SseCvtKind::F32x4ToI32x4Trunc,
            dst: xmm_of(insn, 0)?,
            src: sse_val(insn, 1, 16)?,
        }),
        Ucomiss | Ucomisd | Comiss | Comisd => {
            let double = matches!(m, Ucomisd | Comisd);
            let memw = if double { 8 } else { 4 };
            mk(SseOp::Ucomi {
                double,
                a: sse_val(insn, 0, 16)?,
                b: sse_val(insn, 1, memw)?,
            })
        }
        Movmskps | Movmskpd => {
            let double = m == Movmskpd;
            let dst = map_gpr(insn.op_register(0)).ok_or("movmsk dst not gpr")?;
            mk(SseOp::Movmsk {
                double,
                dst,
                src: xmm_of(insn, 1)?,
            })
        }
        Psllw | Pslld | Psllq | Psrlw | Psrld | Psrlq | Psraw | Psrad => {
            if insn.op_kind(1) != OpKind::Immediate8 {
                return Err("packed shift by xmm count unsupported".into());
            }
            let lane = match m {
                Psllw | Psrlw | Psraw => 8,
                Pslld | Psrld | Psrad => 32,
                _ => 64,
            };
            let left = matches!(m, Psllw | Pslld | Psllq);
            let arithmetic = matches!(m, Psraw | Psrad);
            mk(SseOp::Shift {
                lane,
                left,
                arithmetic,
                dst: xmm_of(insn, 0)?,
                imm: insn.immediate8(),
            })
        }
        Pslldq | Psrldq => mk(SseOp::ByteShift {
            left: m == Pslldq,
            dst: xmm_of(insn, 0)?,
            imm: insn.immediate8(),
        }),
        Punpcklbw | Punpckhbw | Punpcklwd | Punpckhwd | Punpckldq | Punpckhdq | Punpcklqdq
        | Punpckhqdq | Unpcklps | Unpckhps | Unpcklpd | Unpckhpd => {
            let (lane, high) = match m {
                Punpcklbw => (1, false),
                Punpckhbw => (1, true),
                Punpcklwd => (2, false),
                Punpckhwd => (2, true),
                Punpckldq | Unpcklps => (4, false),
                Punpckhdq | Unpckhps => (4, true),
                _ => (8, m == Punpckhqdq || m == Unpckhpd),
            };
            mk(SseOp::Shuffle {
                mask: unpack_mask(lane, high),
                dst: xmm_of(insn, 0)?,
                src: sse_val(insn, 1, 16)?,
            })
        }
        Shufps | Shufpd => {
            let imm = insn.immediate8();
            let mask = if m == Shufps {
                shufps_mask(imm)
            } else {
                shufpd_mask(imm)
            };
            mk(SseOp::Shuffle {
                mask,
                dst: xmm_of(insn, 0)?,
                src: sse_val(insn, 1, 16)?,
            })
        }
        Pshufd => mk(SseOp::Shuffle {
            mask: pshufd_mask(insn.immediate8()),
            dst: xmm_of(insn, 0)?,
            src: sse_val(insn, 1, 16)?,
        }),
        _ => {
            if let Some((kind, scalar, double)) = float_bin(m) {
                let memw = scalar.unwrap_or(16);
                return mk(SseOp::Bin {
                    kind,
                    dst: xmm_of(insn, 0)?,
                    src: sse_val(insn, 1, memw)?,
                    scalar,
                    double,
                });
            }
            if let Some((kind, lane)) = int_bin(m) {
                return mk(SseOp::Int {
                    kind,
                    lane,
                    dst: xmm_of(insn, 0)?,
                    src: sse_val(insn, 1, 16)?,
                });
            }
            Ok(None)
        }
    }
}

fn alu_op(m: Mnemonic) -> Option<AluOp> {
    Some(match m {
        Mnemonic::Add => AluOp::Add,
        Mnemonic::Sub => AluOp::Sub,
        Mnemonic::And => AluOp::And,
        Mnemonic::Or => AluOp::Or,
        Mnemonic::Xor => AluOp::Xor,
        Mnemonic::Adc => AluOp::Adc,
        Mnemonic::Sbb => AluOp::Sbb,
        _ => return None,
    })
}

/// Lowers a memory atomic instruction (lock-prefixed, implicit-lock xchg,
/// cmpxchg/cmpxchg8b/xadd/bit ops) into Op::Atomic.
fn lower_atomic(insn: &Instruction, m: Mnemonic) -> Result<Option<Op>, String> {
    use Mnemonic::*;
    if m == Cmpxchg8b {
        let mem = mem_operand(insn, 8)?;
        return Ok(Some(Op::Atomic(AtomicData {
            kind: AtomicKind::Cmpxchg8b,
            width: 8,
            mem,
            src: None,
            reg: None,
        })));
    }
    let width = operand_width(insn, 0).ok_or("atomic dst width")?;
    let kind = match m {
        Add => AtomicKind::Add,
        Or => AtomicKind::Or,
        And => AtomicKind::And,
        Sub => AtomicKind::Sub,
        Xor => AtomicKind::Xor,
        Adc => AtomicKind::Adc,
        Sbb => AtomicKind::Sbb,
        Inc => AtomicKind::Inc,
        Dec => AtomicKind::Dec,
        Neg => AtomicKind::Neg,
        Not => AtomicKind::Not,
        Xchg => AtomicKind::Xchg,
        Xadd => AtomicKind::Xadd,
        Cmpxchg => AtomicKind::Cmpxchg,
        Bts => AtomicKind::Bts,
        Btr => AtomicKind::Btr,
        Btc => AtomicKind::Btc,
        Bt => AtomicKind::Bt,
        _ => return Ok(None),
    };
    let (mem, other_idx) = if insn.op_kind(0) == OpKind::Memory {
        (mem_operand(insn, width)?, 1)
    } else if m == Xchg && insn.op_kind(1) == OpKind::Memory {
        (mem_operand(insn, width)?, 0)
    } else {
        return Err(format!("atomic: {m:?} non-memory form not implemented"));
    };
    let uses_other = !matches!(
        kind,
        AtomicKind::Inc | AtomicKind::Dec | AtomicKind::Neg | AtomicKind::Not
    );
    let other = if !uses_other {
        Val::Imm(0)
    } else if matches!(
        kind,
        AtomicKind::Bt | AtomicKind::Bts | AtomicKind::Btr | AtomicKind::Btc
    ) && is_imm(insn.op_kind(other_idx))
    {
        let v = if insn.op_kind(other_idx) == OpKind::Immediate8 {
            insn.immediate8() as u32
        } else {
            imm_val(insn, other_idx)
        };
        Val::Imm(v)
    } else {
        val_of(insn, other_idx, Some(width))?
    };
    let reg = match (kind, other) {
        (AtomicKind::Xchg | AtomicKind::Xadd, Val::Reg(rr)) => Some(rr),
        (AtomicKind::Xadd, _) => return Err("atomic: xadd source not register".into()),
        _ => None,
    };
    Ok(Some(Op::Atomic(AtomicData {
        kind,
        width,
        mem,
        src: if uses_other { Some(other) } else { None },
        reg,
    })))
}

fn lower_reg_atomic(insn: &Instruction, m: Mnemonic) -> Result<Option<Op>, String> {
    use Mnemonic::*;
    let kind = match m {
        Xadd => AtomicKind::Xadd,
        Cmpxchg => AtomicKind::Cmpxchg,
        Bt => AtomicKind::Bt,
        Bts => AtomicKind::Bts,
        Btr => AtomicKind::Btr,
        Btc => AtomicKind::Btc,
        _ => return Ok(None),
    };
    let width = operand_width(insn, 0).ok_or("reg atomic dst width")?;
    let Val::Reg(dst) = val_of(insn, 0, Some(width))? else {
        return Err(format!("atomic: {m:?} non-memory dst not register"));
    };
    let src = if matches!(
        kind,
        AtomicKind::Bt | AtomicKind::Bts | AtomicKind::Btr | AtomicKind::Btc
    ) {
        if is_imm(insn.op_kind(1)) {
            Val::Imm(imm_val(insn, 1))
        } else {
            val_of(insn, 1, Some(4))?
        }
    } else {
        let v = val_of(insn, 1, Some(width))?;
        if !matches!(v, Val::Reg(_)) {
            return Err(format!("atomic: {m:?} source not register"));
        }
        v
    };
    Ok(Some(Op::RegAtomic {
        kind,
        width,
        dst,
        src,
    }))
}

fn lower_generic(insn: &Instruction) -> Result<Option<Op>, String> {
    use Mnemonic::*;
    let m = insn.mnemonic();
    if m == Mfence || m == Lfence || m == Sfence {
        let kind = match m {
            Mfence => FenceKind::Mfence,
            Lfence => FenceKind::Lfence,
            _ => FenceKind::Sfence,
        };
        return Ok(Some(Op::Fence(kind)));
    }
    let has_mem = (0..insn.op_count()).any(|i| insn.op_kind(i) == OpKind::Memory);
    let atomic_mnemonic = matches!(
        m,
        Add | Or
            | And
            | Sub
            | Xor
            | Adc
            | Sbb
            | Inc
            | Dec
            | Neg
            | Not
            | Xchg
            | Xadd
            | Cmpxchg
            | Cmpxchg8b
            | Bts
            | Btr
            | Btc
            | Bt
    );
    let implicit = (m == Xchg && has_mem)
        || (matches!(m, Xadd | Cmpxchg | Cmpxchg8b | Bts | Btr | Btc | Bt) && has_mem);
    if atomic_mnemonic && has_mem && (insn.has_lock_prefix() || implicit) {
        return lower_atomic(insn, m);
    }
    if let Some(op) = alu_op(m) {
        let width = operand_width(insn, 0).ok_or("alu dst width")?;
        let dst = val_of(insn, 0, Some(width))?;
        let src = val_of(insn, 1, Some(width))?;
        return Ok(Some(Op::Alu {
            width,
            op,
            dst,
            src,
            write: true,
        }));
    }
    let op = match m {
        Mov => {
            let width = operand_width(insn, 0).ok_or("mov dst width")?;
            let dst = val_of(insn, 0, Some(width))?;
            let src = val_of(insn, 1, Some(width))?;
            if matches!(dst, Val::Mem(_)) && matches!(src, Val::Mem(_)) {
                return Err("mem-to-mem mov".into());
            }
            Op::Mov { width, dst, src }
        }
        Movzx | Movsx => {
            let dst = val_of(insn, 0, None)?;
            let Val::Reg(dr) = dst else {
                return Err("movzx/sx dst not register".into());
            };
            let src_width = operand_width(insn, 1).ok_or("movzx/sx src width")?;
            let src = val_of(insn, 1, Some(src_width))?;
            Op::MovExt {
                width: dr.width,
                dst,
                src,
                src_width,
                signed: m == Movsx,
            }
        }
        Lea => {
            let Val::Reg(dr) = val_of(insn, 0, None)? else {
                return Err("lea dst not reg".into());
            };
            let addr = mem_operand(insn, 4)?;
            Op::Lea {
                width: dr.width,
                dst: dr,
                addr,
            }
        }
        Cmp | Test => {
            let width = operand_width(insn, 0).ok_or("cmp/test width")?;
            let dst = val_of(insn, 0, Some(width))?;
            let src = val_of(insn, 1, Some(width))?;
            Op::Alu {
                width,
                op: if m == Cmp { AluOp::Sub } else { AluOp::And },
                dst,
                src,
                write: false,
            }
        }
        Inc | Dec => {
            let width = operand_width(insn, 0).ok_or("inc/dec width")?;
            Op::IncDec {
                width,
                dst: val_of(insn, 0, Some(width))?,
                inc: m == Inc,
            }
        }
        Neg | Not => {
            let width = operand_width(insn, 0).ok_or("neg/not width")?;
            Op::Unary {
                width,
                op: if m == Neg { UnaryOp::Neg } else { UnaryOp::Not },
                dst: val_of(insn, 0, Some(width))?,
            }
        }
        Shl | Sal | Shr | Sar | Rol | Ror => {
            let width = operand_width(insn, 0).ok_or("shift width")?;
            let dst = val_of(insn, 0, Some(width))?;
            let count = if insn.op_count() == 1 {
                Val::Imm(1)
            } else {
                val_of(insn, 1, Some(1))?
            };
            let op = match m {
                Shl | Sal => ShiftOp::Shl,
                Shr => ShiftOp::Shr,
                Sar => ShiftOp::Sar,
                Rol => ShiftOp::Rol,
                _ => ShiftOp::Ror,
            };
            Op::Shift {
                width,
                op,
                dst,
                count,
            }
        }
        Imul => {
            if insn.op_count() == 1 {
                let width = operand_width(insn, 0).ok_or("imul width")?;
                Op::Mul {
                    width,
                    signed: true,
                    src: val_of(insn, 0, Some(width))?,
                }
            } else {
                let Val::Reg(dr) = val_of(insn, 0, None)? else {
                    return Err("imul dst not reg".into());
                };
                let src = val_of(insn, 1, Some(dr.width))?;
                let b = if insn.op_count() == 3 {
                    Some(Val::Imm(imm_val(insn, 2)))
                } else {
                    Some(src)
                };
                let a = if insn.op_count() == 3 {
                    src
                } else {
                    Val::Reg(dr)
                };
                Op::Imul {
                    width: dr.width,
                    dst: dr,
                    a,
                    b,
                }
            }
        }
        Mul => {
            let width = operand_width(insn, 0).ok_or("mul width")?;
            Op::Mul {
                width,
                signed: false,
                src: val_of(insn, 0, Some(width))?,
            }
        }
        Div | Idiv => {
            let width = operand_width(insn, 0).ok_or("div width")?;
            Op::Div {
                width,
                signed: m == Idiv,
                src: val_of(insn, 0, Some(width))?,
            }
        }
        Push => {
            let src = val_of(insn, 0, Some(4))?;
            Op::Push { src }
        }
        Pop => {
            let dst = val_of(insn, 0, Some(4))?;
            Op::Pop { dst }
        }
        Pushad => Op::Pushad,
        Popad => Op::Popad,
        Pushfd => Op::Pushf,
        Popfd => Op::Popf,
        Leave => Op::Leave,
        Cbw => Op::Cdq(CdqOp::Cbw),
        Cwde => Op::Cdq(CdqOp::Cwde),
        Cwd => Op::Cdq(CdqOp::Cwd),
        Cdq => Op::Cdq(CdqOp::Cdq),
        Xchg => {
            let width = operand_width(insn, 0).ok_or("xchg width")?;
            let a = val_of(insn, 0, Some(width))?;
            let b = val_of(insn, 1, Some(width))?;
            Op::Xchg { width, a, b }
        }
        Bswap => {
            let Val::Reg(rr) = val_of(insn, 0, None)? else {
                return Err("bswap dst not reg".into());
            };
            Op::Bswap { dst: rr.reg }
        }
        Nop | Endbr32 | Pause => Op::Nop,
        Xadd | Cmpxchg | Bt | Bts | Btr | Btc => return lower_reg_atomic(insn, m),
        _ => {
            if let Some(cc) = cc_of(insn.condition_code()) {
                if insn.op_count() == 2 && insn.op_kind(0) == OpKind::Register {
                    let Val::Reg(dr) = val_of(insn, 0, None)? else {
                        return Err("cmov dst not reg".into());
                    };
                    return Ok(Some(Op::Cmov {
                        width: dr.width,
                        dst: dr,
                        src: val_of(insn, 1, Some(dr.width))?,
                        cc,
                    }));
                }
                if insn.op_count() == 1 {
                    return Ok(Some(Op::Setcc {
                        cc,
                        dst: val_of(insn, 0, Some(1))?,
                    }));
                }
            }
            if let Some(op) = lower_sse(insn)? {
                return Ok(Some(op));
            }
            return Err(format!("mnemonic {m:?} not implemented"));
        }
    };
    Ok(Some(op))
}

#[derive(Debug, Default)]
pub struct LockScan {
    pub lock_sites: usize,
    pub supported: usize,
    pub unsupported: usize,
    pub by_class: BTreeMap<String, usize>,
    pub by_width: BTreeMap<String, usize>,
    pub unsupported_reasons: BTreeMap<String, usize>,
}

/// Linear decode of executable sections to classify every lock-prefixed site
/// (including code after an earlier trap in the same function).
pub fn scan_lock_sites(elf: &Elf32, loaded: &LoadedImage) -> LockScan {
    use iced_x86::Decoder;
    let mut out = LockScan::default();
    for sec in &elf.sections {
        if (sec.flags & 4) == 0 || sec.sh_type == 8 || sec.size == 0 {
            continue;
        }
        let start = loaded.base.wrapping_add(sec.addr) as usize;
        let Some(bytes) = loaded.memory_image.get(start..start + sec.size as usize) else {
            continue;
        };
        let mut dec = Decoder::with_ip(32, bytes, sec.addr as u64, DecoderOptions::NONE);
        let mut insn = Instruction::default();
        while dec.can_decode() {
            dec.decode_out(&mut insn);
            if !insn.has_lock_prefix() {
                continue;
            }
            out.lock_sites += 1;
            let m = insn.mnemonic();
            let cc_ok = is_jcc(m)
                || matches!(
                    m,
                    Mnemonic::Jmp
                        | Mnemonic::Call
                        | Mnemonic::Ret
                        | Mnemonic::Loop
                        | Mnemonic::Loope
                        | Mnemonic::Loopne
                        | Mnemonic::Jcxz
                        | Mnemonic::Jecxz
                );
            let res = if cc_ok {
                Ok(Some(Op::Nop))
            } else {
                lower_generic(&insn)
            };
            match res {
                Ok(Some(Op::Atomic(a))) => {
                    out.supported += 1;
                    *out.by_class.entry(a.class().to_string()).or_insert(0) += 1;
                    *out.by_width.entry(format!("{}", a.width * 8)).or_insert(0) += 1;
                }
                Ok(Some(_)) => {
                    out.supported += 1;
                    *out.by_class.entry("other_non_atomic".into()).or_insert(0) += 1;
                }
                Ok(None) => {
                    out.unsupported += 1;
                    *out.unsupported_reasons
                        .entry(format!("none:{m:?}"))
                        .or_insert(0) += 1;
                }
                Err(reason) => {
                    out.unsupported += 1;
                    *out.unsupported_reasons.entry(reason).or_insert(0) += 1;
                }
            }
        }
    }
    out
}

pub struct LiftCtx<'a> {
    pub elf: &'a Elf32,
    pub loaded: &'a LoadedImage,
    pub fdes: &'a [Fde],
    pub extern_range: Option<ExternRange>,
    /// Base used when reading instructions from memory_image (loaded.base for
    /// single-ELF; the module's load base for linked modules).
    pub decode_base: u32,
    /// Memory image used for instruction/jump-table reads.
    pub memory_image: &'a [u8],
    /// Multi-ELF global resolver context (None for legacy single-ELF lifting).
    pub linked: Option<&'a crate::link::LinkedLiftInfo>,
    /// Module base added to decoded raw targets to form absolute addresses in
    /// linked mode.
    pub module_base: u32,
}

pub struct LiftOne {
    pub func: FunctionIR,
    pub traps: Vec<TrapInfo>,
    pub calls: Vec<u32>,
    pub insns: Vec<DecodedInsn>,
}

impl<'a> LiftCtx<'a> {
    pub fn new(elf: &'a Elf32, loaded: &'a LoadedImage, fdes: &'a [Fde]) -> Self {
        Self {
            elf,
            loaded,
            fdes,
            extern_range: None,
            decode_base: loaded.base,
            memory_image: &loaded.memory_image,
            linked: None,
            module_base: 0,
        }
    }

    pub fn new_with_extern(
        elf: &'a Elf32,
        loaded: &'a LoadedImage,
        fdes: &'a [Fde],
        extern_range: Option<ExternRange>,
    ) -> Self {
        Self {
            elf,
            loaded,
            fdes,
            extern_range,
            decode_base: loaded.base,
            memory_image: &loaded.memory_image,
            linked: None,
            module_base: 0,
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn new_linked(
        elf: &'a Elf32,
        loaded: &'a LoadedImage,
        fdes: &'a [Fde],
        extern_range: Option<ExternRange>,
        module_base: u32,
        memory_image: &'a [u8],
        linked: &'a crate::link::LinkedLiftInfo,
    ) -> Self {
        Self {
            elf,
            loaded,
            fdes,
            extern_range,
            decode_base: module_base,
            memory_image,
            linked: Some(linked),
            module_base,
        }
    }

    fn is_callable(&self, target: u32) -> bool {
        if let Some(info) = self.linked {
            let abs = self.module_base.wrapping_add(target);
            if self.extern_range.map_or(false, |r| r.contains(abs)) {
                return true;
            }
            if let Some(t) = info.plt_targets.get(&abs) {
                return match t {
                    Target::Internal(a) => info.func_starts.contains_key(a),
                    _ => true,
                };
            }
            if info.import_stubs.contains_key(&abs) {
                return true;
            }
            return info.func_starts.contains_key(&abs);
        }
        if self.extern_range.map_or(false, |r| r.contains(target)) {
            return true;
        }
        if let Some(t) = self.loaded.plt_targets.get(&target) {
            return match t {
                Target::Internal(a) => self.is_internal_fn(*a),
                _ => true,
            };
        }
        if self.loaded.find_import_stub(target).is_some() {
            return true;
        }
        self.is_internal_fn(target)
    }

    fn is_internal_fn(&self, addr: u32) -> bool {
        self.internal_fn_size(addr).is_some()
    }

    /// FDE range or sized symtab entry; otherwise probe tiny thunks (e.g.
    /// __x86.get_pc_thunk.bx that lack CFI): decode forward until ret (<=64B).
    pub fn internal_fn_size(&self, addr: u32) -> Option<u32> {
        if let Some(f) = self.fdes.iter().find(|f| f.start == addr) {
            return Some(f.end - f.start);
        }
        if let Some(s) = self
            .elf
            .symbols
            .iter()
            .find(|s| s.is_func() && s.value == addr && s.size > 0)
        {
            return Some(s.size);
        }
        // Tail-jump/fallthrough into the middle of another FDE (cold fragments).
        if let Some(f) = self.fdes.iter().find(|f| addr > f.start && addr < f.end) {
            return Some(f.end - addr);
        }
        let text = self.elf.section(".text")?;
        if addr < text.addr || addr >= text.addr + text.size {
            return None;
        }
        let end = (addr + 64).min(text.addr + text.size);
        let mut cur = addr;
        for _ in 0..16 {
            let insn = self.decode_one(cur, end).ok()?;
            if insn.is_invalid() || insn.len() == 0 {
                return None;
            }
            let next = cur + insn.len() as u32;
            match insn.mnemonic() {
                Mnemonic::Ret | Mnemonic::Retf => return Some(next - addr),
                Mnemonic::Jmp if is_near_branch(insn.op_kind(0)) => return Some(next - addr),
                Mnemonic::Jmp | Mnemonic::Call | Mnemonic::Int3 => return None,
                _ => cur = next,
            }
            if cur >= end {
                break;
            }
        }
        None
    }

    pub fn resolve_call(&self, target: u32) -> Option<Target> {
        if let Some(info) = self.linked {
            let abs = self.module_base.wrapping_add(target);
            if self.extern_range.map_or(false, |r| r.contains(abs)) {
                return None;
            }
            if let Some(t) = info.plt_targets.get(&abs) {
                return Some(*t);
            }
            if let Some(i) = info.import_stubs.get(&abs) {
                return Some(Target::ImportFn(*i));
            }
            if info.func_starts.contains_key(&abs) {
                return Some(Target::Internal(abs));
            }
            return None;
        }
        if self.extern_range.map_or(false, |r| r.contains(target)) {
            return None;
        }
        if let Some(t) = self.loaded.plt_targets.get(&target) {
            return Some(*t);
        }
        if let Some(i) = self.loaded.find_import_stub(target) {
            return Some(Target::ImportFn(i));
        }
        if self.is_internal_fn(target) {
            return Some(Target::Internal(target));
        }
        None
    }

    fn decode_one(&self, addr: u32, end: u32) -> Result<Instruction, String> {
        let b = self.decode_base as usize;
        let off = b + addr as usize;
        let lim = b + (end as usize).min(self.elf.image.len());
        let slice = self
            .memory_image
            .get(off..lim)
            .ok_or("instruction window out of image")?;
        if slice.is_empty() {
            return Err("instruction outside function/image".into());
        }
        let mut dec = Decoder::with_ip(32, slice, addr as u64, DecoderOptions::NONE);
        let mut insn = Instruction::default();
        dec.decode_out(&mut insn);
        Ok(insn)
    }

    pub fn lift_one(&self, start: u32, size: u32) -> LiftOne {
        let end = start.saturating_add(size);
        let mut blocks: Vec<Block> = Vec::new();
        let mut block_map: BTreeMap<u32, usize> = BTreeMap::new();
        let mut work: VecDeque<u32> = VecDeque::new();
        let mut traps: Vec<TrapInfo> = Vec::new();
        let mut calls: Vec<u32> = Vec::new();
        let mut insns: Vec<DecodedInsn> = Vec::new();
        work.push_back(start);
        let mut insn_count = 0usize;

        while let Some(bs) = work.pop_front() {
            if block_map.contains_key(&bs) {
                continue;
            }
            if bs < start || bs >= end {
                continue;
            }
            let mut addr = bs;
            let mut ops: Vec<Op> = Vec::new();
            let term;
            loop {
                if addr < start || addr >= end {
                    let ti = TrapInfo {
                        func: start,
                        addr,
                        len: 0,
                        text: String::new(),
                        reason: "fallthrough outside function".into(),
                    };
                    traps.push(ti.clone());
                    ops.push(Op::Trap { reason: ti.reason });
                    term = Term::Trap;
                    break;
                }
                let insn = match self.decode_one(addr, end) {
                    Ok(i) => i,
                    Err(reason) => {
                        let ti = TrapInfo {
                            func: start,
                            addr,
                            len: 0,
                            text: String::new(),
                            reason: reason.clone(),
                        };
                        traps.push(ti);
                        ops.push(Op::Trap { reason });
                        term = Term::Trap;
                        break;
                    }
                };
                let len = insn.len() as u32;
                let text = fmt_insn(&insn);
                if insn.is_invalid() || len == 0 {
                    let reason = "invalid instruction".to_string();
                    traps.push(TrapInfo {
                        func: start,
                        addr,
                        len,
                        text: text.clone(),
                        reason: reason.clone(),
                    });
                    ops.push(Op::Trap { reason });
                    term = Term::Trap;
                    break;
                }
                insns.push(DecodedInsn {
                    addr,
                    len,
                    text: text.clone(),
                    lock_prefix: insn.has_lock_prefix(),
                });
                insn_count += 1;
                let next = addr.wrapping_add(len);
                let m = insn.mnemonic();

                if m == Mnemonic::Ret || m == Mnemonic::Retf {
                    let imm = if insn.op_count() > 0 && insn.op_kind(0) == OpKind::Immediate16 {
                        insn.immediate16()
                    } else {
                        0
                    };
                    term = Term::Ret { imm };
                    break;
                }
                if is_jcc(m) {
                    let target = insn.near_branch_target() as u32;
                    let cc = cc_of(insn.condition_code()).unwrap();
                    if target >= start && target < end && next <= end {
                        work.push_back(target);
                        if next < end {
                            work.push_back(next);
                        }
                        term = Term::Branch {
                            cc,
                            target,
                            fallthrough: next,
                        };
                    } else if self.is_callable(target) && next < end {
                        // conditional tail jump into another (cold) function fragment
                        calls.push(target);
                        work.push_back(next);
                        term = Term::CondTail {
                            cc,
                            target,
                            fallthrough: next,
                        };
                    } else {
                        let reason = format!("jcc target {target:#x} outside function");
                        traps.push(TrapInfo {
                            func: start,
                            addr,
                            len,
                            text,
                            reason: reason.clone(),
                        });
                        ops.push(Op::Trap { reason });
                        term = Term::Trap;
                    }
                    break;
                }
                if m == Mnemonic::Jmp {
                    if is_near_branch(insn.op_kind(0)) {
                        let target = insn.near_branch_target() as u32;
                        if target >= start && target < end {
                            work.push_back(target);
                            term = Term::Goto(target);
                        } else if self.is_callable(target) {
                            term = Term::TailCall(target);
                        } else {
                            let reason = format!("jmp target {target:#x} unresolved");
                            traps.push(TrapInfo {
                                func: start,
                                addr,
                                len,
                                text,
                                reason: reason.clone(),
                            });
                            ops.push(Op::Trap { reason });
                            term = Term::Trap;
                        }
                        break;
                    }
                    let val = match val_of(&insn, 0, Some(4)) {
                        Ok(v) => v,
                        Err(reason) => {
                            traps.push(TrapInfo {
                                func: start,
                                addr,
                                len,
                                text,
                                reason: reason.clone(),
                            });
                            ops.push(Op::Trap { reason });
                            term = Term::Trap;
                            break;
                        }
                    };
                    if let Val::Mem(mem) = val {
                        if mem.base.is_none() && mem.index.is_some() {
                            let mut ta = mem.disp as usize;
                            if self.decode_base != 0u32 && ta < self.decode_base as usize {
                                ta = ta.wrapping_add(self.decode_base as usize);
                            }
                            for _ in 0..256 {
                                let Some(v) = self.memory_image.get(ta..ta + 4) else {
                                    break;
                                };
                                let v = u32::from_le_bytes([v[0], v[1], v[2], v[3]]);
                                let unbased = v.wrapping_sub(self.decode_base);
                                let target = if unbased >= start && unbased < end {
                                    unbased
                                } else if v >= start && v < end {
                                    v
                                } else {
                                    break;
                                };
                                work.push_back(target);
                                ta += 4;
                            }
                        }
                    }
                    term = Term::IndirectJump(val);
                    break;
                }
                if m == Mnemonic::Call {
                    if is_near_branch(insn.op_kind(0)) {
                        let target = insn.near_branch_target() as u32;
                        if target == next {
                            ops.push(Op::CallLocal { ret: next });
                        } else if self.is_callable(target) {
                            ops.push(Op::Call { target, ret: next });
                            calls.push(target);
                        } else {
                            let reason = format!("call target {target:#x} unresolved");
                            traps.push(TrapInfo {
                                func: start,
                                addr,
                                len,
                                text,
                                reason: reason.clone(),
                            });
                            ops.push(Op::Trap { reason });
                            term = Term::Trap;
                            break;
                        }
                    } else {
                        let target_val = match val_of(&insn, 0, Some(4)) {
                            Ok(v) => v,
                            Err(reason) => {
                                traps.push(TrapInfo {
                                    func: start,
                                    addr,
                                    len,
                                    text,
                                    reason: reason.clone(),
                                });
                                ops.push(Op::Trap { reason });
                                term = Term::Trap;
                                break;
                            }
                        };
                        ops.push(Op::CallIndirect {
                            target: target_val,
                            ret: next,
                        });
                    }
                    addr = next;
                    continue;
                }
                if matches!(m, Mnemonic::Loop | Mnemonic::Loope | Mnemonic::Loopne) {
                    let target = insn.near_branch_target() as u32;
                    if target >= start && target < end {
                        work.push_back(target);
                        if next < end {
                            work.push_back(next);
                        }
                        let kind = match m {
                            Mnemonic::Loop => 0,
                            Mnemonic::Loope => 1,
                            _ => 2,
                        };
                        term = Term::Loop {
                            kind,
                            target,
                            fallthrough: next,
                        };
                    } else {
                        let reason = format!("loop target {target:#x} outside function");
                        traps.push(TrapInfo {
                            func: start,
                            addr,
                            len,
                            text,
                            reason: reason.clone(),
                        });
                        ops.push(Op::Trap { reason });
                        term = Term::Trap;
                    }
                    break;
                }
                if matches!(m, Mnemonic::Jcxz | Mnemonic::Jecxz) {
                    let target = insn.near_branch_target() as u32;
                    if target >= start && target < end && next < end {
                        work.push_back(target);
                        work.push_back(next);
                        term = Term::Jcxz {
                            target,
                            fallthrough: next,
                        };
                    } else {
                        let reason = format!("jcxz target {target:#x} outside function");
                        traps.push(TrapInfo {
                            func: start,
                            addr,
                            len,
                            text,
                            reason: reason.clone(),
                        });
                        ops.push(Op::Trap { reason });
                        term = Term::Trap;
                    }
                    break;
                }

                match lower_generic(&insn) {
                    Ok(Some(op)) => ops.push(op),
                    Ok(None) => {}
                    Err(reason) => {
                        let reason = if insn.has_lock_prefix() {
                            format!("atomic: lock {reason}")
                        } else {
                            reason
                        };
                        traps.push(TrapInfo {
                            func: start,
                            addr,
                            len,
                            text,
                            reason: reason.clone(),
                        });
                        ops.push(Op::Trap { reason });
                        term = Term::Trap;
                        break;
                    }
                }
                addr = next;
            }
            block_map.insert(bs, blocks.len());
            blocks.push(Block {
                start: bs,
                ops,
                term,
            });
        }

        LiftOne {
            func: FunctionIR {
                addr: start,
                size,
                blocks,
                insn_count,
            },
            traps,
            calls,
            insns,
        }
    }
}

pub fn lift_program(
    elf: &Elf32,
    loaded: &LoadedImage,
    root_addr: u32,
    root_name: &str,
    max_funcs: usize,
) -> Result<Program, String> {
    lift_program_with_extern(elf, loaded, root_addr, root_name, max_funcs, None)
}

pub fn lift_program_with_extern(
    elf: &Elf32,
    loaded: &LoadedImage,
    root_addr: u32,
    root_name: &str,
    max_funcs: usize,
    extern_range: Option<ExternRange>,
) -> Result<Program, String> {
    let fdes = eh_frame::parse_fdes(elf)?;
    let ctx = LiftCtx::new_with_extern(elf, loaded, &fdes, extern_range);
    let root_size = fdes
        .iter()
        .find(|f| f.start == root_addr)
        .map(|f| f.end - f.start)
        .or_else(|| {
            elf.symbols
                .iter()
                .find(|s| s.is_func() && s.value == root_addr && s.size > 0)
                .map(|s| s.size)
        })
        .ok_or_else(|| format!("no FDE/sized function at {root_addr:#x}"))?;

    let mut queue: VecDeque<u32> = VecDeque::new();
    let mut seen: BTreeMap<u32, ()> = BTreeMap::new();
    let mut funcs: Vec<FunctionIR> = Vec::new();
    let mut traps: Vec<TrapInfo> = Vec::new();
    let mut root_insns: Vec<DecodedInsn> = Vec::new();
    queue.push_back(root_addr);
    seen.insert(root_addr, ());
    while let Some(addr) = queue.pop_front() {
        if funcs.len() >= max_funcs {
            traps.push(TrapInfo {
                func: addr,
                addr,
                len: 0,
                text: String::new(),
                reason: format!("max_funcs {max_funcs} reached"),
            });
            continue;
        }
        let size = ctx.internal_fn_size(addr).unwrap_or(0);
        if size == 0 {
            continue;
        }
        let out = ctx.lift_one(addr, size);
        let idx = funcs.len();
        for c in &out.calls {
            if let Some(Target::Internal(t)) = ctx.resolve_call(*c) {
                if !seen.contains_key(&t) && seen.len() < max_funcs {
                    seen.insert(t, ());
                    queue.push_back(t);
                }
            }
        }
        if idx == 0 {
            root_insns = out.insns;
        }
        traps.extend(out.traps);
        funcs.push(out.func);
    }
    Ok(Program {
        func_name: root_name.to_string(),
        func_addr: root_addr,
        func_size: root_size,
        root: 0,
        funcs,
        traps,
        insns: root_insns,
    })
}
