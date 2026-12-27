//! x86-32 -> IR lifter (table-driven helpers).
use crate::eh_frame::{self, Fde};
use crate::elf::Elf32;
use crate::ir::*;
use crate::ir::{
    SseBinKind as B, SseCmpKind as C, SseCvtKind as V, SseIntKind as I,
    SseLogicKind as L,
};
use crate::reloc::{LoadedImage, Target};
use crate::wasm::ExternRange;
use iced_x86::{
    ConditionCode, Decoder, DecoderOptions, Instruction, Mnemonic, OpKind,
    Register,
};
use std::collections::{BTreeMap, VecDeque};

macro_rules! rec {
    (#[$($d:tt)*] pub struct $n:ident { $($f:ident:$t:ty),* $(,)? }) => {
        #[derive($($d)*)] pub struct $n { $(pub $f:$t),* } };
    (pub struct $n:ident { $($f:ident:$t:ty),* $(,)? }) => {
        #[derive(Debug, Clone)] pub struct $n { $(pub $f:$t),* } }; }
macro_rules! mnemonic_map {
    ($fn:ident -> $out:ty, $($k:ident=>$v:expr),* $(,)?) => {
        fn $fn(m: Mnemonic) -> Option<$out> { use Mnemonic::*;
            Some(match m { $($k=>$v,)* _ => return None }) } }; }
macro_rules! trap_at {
    ($ts:ident,$o:ident,$t:ident,$s:expr,$a:expr,$l:expr,$x:expr,
     $r:expr) => {{
        let reason: String = $r;
        $ts.push(TrapInfo {
            func: $s,
            addr: $a,
            len: $l,
            text: $x,
            reason: reason.clone(),
        });
        $o.push(Op::Trap { reason });
        $t = Term::Trap;
        break;
    }};
}
fn map_gpr(r: Register) -> Option<RegRef> {
    use Register::*;
    if !r.is_gpr() || r.size() > 4 {
        return Option::None;
    }
    let reg = match r.full_register32() {
        EAX => Reg32::Eax,
        ECX => Reg32::Ecx,
        EDX => Reg32::Edx,
        EBX => Reg32::Ebx,
        ESP => Reg32::Esp,
        EBP => Reg32::Ebp,
        ESI => Reg32::Esi,
        EDI => Reg32::Edi,
        _ => return Option::None,
    };
    Some(RegRef {
        reg,
        width: r.size() as u8,
        high: matches!(r, AH | CH | DH | BH),
    })
}
fn map_reg32(r: Register) -> Option<Reg32> {
    map_gpr(r).filter(|rr| rr.width == 4).map(|rr| rr.reg)
}
fn map_xmm(r: Register) -> Option<u8> {
    (r.is_xmm() && r.number() < 8).then(|| r.number() as u8)
}
fn map_st(r: Register) -> Option<u8> {
    (r.is_st() && r.number() < 8).then(|| r.number() as u8)
}
fn fmt_insn(i: &Instruction) -> String {
    let mut s = format!("{:?}", i.mnemonic()).to_lowercase();
    for n in 0..i.op_count() {
        s.push(if n == 0 { ' ' } else { ',' });
        s += &match i.op_kind(n) {
            OpKind::Register => format!("{:?}", i.op_register(n)),
            OpKind::Memory => format!("mem{}", i.memory_size().size()),
            _ => format!("{:#x}", i.immediate(n)),
        };
    }
    s
}
fn imm_val(insn: &Instruction, idx: u32) -> u32 {
    match insn.op_kind(idx) {
        OpKind::Immediate8
        | OpKind::Immediate8to16
        | OpKind::Immediate8to32 => (insn.immediate8() as i8 as i32) as u32,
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
    let segment = match insn.memory_segment() {
        Register::FS => MemSeg::Fs,
        Register::GS => MemSeg::Gs,
        _ => MemSeg::None,
    };
    let reg = |r: Register, what: &str| -> Result<Option<Reg32>, String> {
        if r == Register::None {
            return Ok(None);
        }
        map_reg32(r)
            .map(Some)
            .ok_or_else(|| format!("memory {what} {r:?} unsupported"))
    };
    let base = reg(insn.memory_base(), "base")?;
    let index = reg(insn.memory_index(), "index")?;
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
        width: w,
        segment,
        disp: insn.memory_displacement32(),
    })
}
fn operand_width(insn: &Instruction, idx: u32) -> Option<u8> {
    match insn.op_kind(idx) {
        OpKind::Register => map_gpr(insn.op_register(idx)).map(|r| r.width),
        OpKind::Memory => Some(insn.memory_size().size() as u8),
        _ => None,
    }
}
fn val_of(
    insn: &Instruction,
    idx: u32,
    hint: Option<u8>,
) -> Result<Val, String> {
    match insn.op_kind(idx) {
        OpKind::Register => {
            let r = insn.op_register(idx);
            map_gpr(r)
                .map(Val::Reg)
                .ok_or_else(|| format!("register {r:?} unsupported"))
        }
        OpKind::Memory => Ok(Val::Mem(mem_operand(
            insn,
            hint.unwrap_or_else(|| insn.memory_size().size() as u8),
        )?)),
        k if is_imm(k) => Ok(Val::Imm(imm_val(insn, idx))),
        k => Err(format!("operand kind {k:?} unsupported")),
    }
}
fn sse_val(
    insn: &Instruction,
    idx: u32,
    mem_width: u8,
) -> Result<SseVal, String> {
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
    insn.op_kind(idx) == OpKind::Register
        && map_xmm(insn.op_register(idx)).is_some()
}
macro_rules! conds {
    ($($c:ident=>$d:ident),*) => {
        fn cc_of(c: ConditionCode) -> Option<Cond> {
            Some(match c { $(ConditionCode::$c => Cond::$d,)*
                ConditionCode::None => return None }) } }; }
conds!(o=>O, no=>No, b=>B, ae=>Ae, e=>E, ne=>Ne, be=>Be, a=>A,
    s=>S, ns=>Ns, p=>P, np=>Np, l=>L, ge=>Ge, le=>Le, g=>G);
fn is_jcc(m: Mnemonic) -> bool {
    use Mnemonic::*;
    matches!(
        m,
        Jo | Jno
            | Jb
            | Jae
            | Je
            | Jne
            | Jbe
            | Ja
            | Js
            | Jns
            | Jp
            | Jnp
            | Jl
            | Jge
            | Jle
            | Jg
    )
}
fn is_near_branch(k: OpKind) -> bool {
    matches!(
        k,
        OpKind::NearBranch16 | OpKind::NearBranch32 | OpKind::NearBranch64
    )
}
fn mask16(f: impl Fn(usize) -> usize) -> [u8; 16] {
    let mut m = [0u8; 16];
    for (i, slot) in m.iter_mut().enumerate() {
        *slot = f(i) as u8;
    }
    m
}
fn unpack_mask(lane: usize, high: bool) -> [u8; 16] {
    let off = if high { 8 / lane } else { 0 };
    mask16(|i| {
        let base = (off + (i / lane) / 2) * lane + i % lane;
        if (i / lane) % 2 == 0 { base } else { 16 + base }
    })
}
fn shufps_mask(imm: u8) -> [u8; 16] {
    mask16(|i| {
        let lane = i / 4;
        (if lane < 2 { 0 } else { 16 })
            + (((imm >> (2 * lane)) & 3) as usize) * 4
            + i % 4
    })
}
fn shufpd_mask(imm: u8) -> [u8; 16] {
    mask16(|i| {
        let lane = i / 8;
        lane * 16 + (((imm >> lane) & 1) as usize) * 8 + i % 8
    })
}
fn pshufd_mask(imm: u8) -> [u8; 16] {
    mask16(|i| 16 + (((imm >> (2 * (i / 4))) & 3) as usize) * 4 + i % 4)
}
macro_rules! float_tbl {
    ($($ps:ident $pd:ident $ss:ident $sd:ident => $k:ident),* $(,)?) => {
        mnemonic_map!(float_bin -> (SseBinKind, Option<u8>, bool),
            $($ps=>(B::$k,None,false), $pd=>(B::$k,None,true),
               $ss=>(B::$k,Some(4),false), $sd=>(B::$k,Some(8),true),)*); }; }
float_tbl!(Addps Addpd Addss Addsd => Add, Subps Subpd Subss Subsd => Sub,
    Mulps Mulpd Mulss Mulsd => Mul, Divps Divpd Divss Divsd => Div,
    Sqrtps Sqrtpd Sqrtss Sqrtsd => Sqrt,
    Minps Minpd Minss Minsd => Min, Maxps Maxpd Maxss Maxsd => Max);
macro_rules! int_tbl { ($($k:ident [$($m:ident:$w:expr),*]),* $(,)?) => {
        mnemonic_map!(int_bin -> (SseIntKind, u8), $($($m=>(I::$k,$w),)*)*);
    }; }
int_tbl!(Add[Paddb:8,Paddw:16,Paddd:32,Paddq:64],
    Sub[Psubb:8,Psubw:16,Psubd:32,Psubq:64], Mul[Pmullw:16,Pmulld:32],
    Eq[Pcmpeqb:8,Pcmpeqw:16,Pcmpeqd:32], Gt[Pcmpgtb:8,Pcmpgtw:16,Pcmpgtd:32],
    AddSatS[Paddsb:8,Paddsw:16], AddSatU[Paddusb:8,Paddusw:16],
    SubSatS[Psubsb:8,Psubsw:16], SubSatU[Psubusb:8,Psubusw:16]);
fn sse(op: SseOp) -> Result<Option<Op>, String> {
    Ok(Some(Op::Sse(op)))
}
macro_rules! sse_xy {
    ($i:expr, $v:ident { $($f:ident:$x:expr),* $(,)? }, $w:expr) => {
        sse(SseOp::$v { $($f:$x,)* dst: xmm_of($i, 0)?,
            src: sse_val($i, 1, $w)? }) }; }
macro_rules! bval {
    ($i:expr, $m:literal) => {{
        let w = operand_width($i, 0).ok_or($m)?;
        (w, val_of($i, 0, Some(w))?, val_of($i, 1, Some(w))?)
    }};
}
macro_rules! wval {
    ($i:expr, $m:literal) => {{
        let w = operand_width($i, 0).ok_or($m)?;
        (w, val_of($i, 0, Some(w))?)
    }};
}
fn need2(insn: &Instruction, msg: &str) -> Result<(), String> {
    if insn.op_count() == 2 {
        Ok(())
    } else {
        Err(msg.to_string())
    }
}
const MOVLH: [u8; 16] =
    [0, 1, 2, 3, 4, 5, 6, 7, 16, 17, 18, 19, 20, 21, 22, 23];
const MOVHL: [u8; 16] =
    [24, 25, 26, 27, 28, 29, 30, 31, 8, 9, 10, 11, 12, 13, 14, 15];

fn lower_sse(insn: &Instruction) -> Result<Option<Op>, String> {
    use Mnemonic::*;
    let m = insn.mnemonic();
    match m {
        Movaps | Movups | Movapd | Movupd | Movdqa | Movdqu | Movntps
        | Movntdq => {
            need2(insn, "movaps operand count")?;
            sse(SseOp::Mov {
                dst: sse_val(insn, 0, 16)?,
                src: sse_val(insn, 1, 16)?,
                scalar: None,
                zero_upper: false,
            })
        }
        Movss | Movsd => {
            need2(insn, "movss/movsd operand count")?;
            let sc = if m == Movss { 4 } else { 8 };
            let (dst, src) = (sse_val(insn, 0, sc)?, sse_val(insn, 1, sc)?);
            let zu =
                matches!(dst, SseVal::Xmm(_)) && matches!(src, SseVal::Mem(_));
            sse(SseOp::Mov {
                dst,
                src,
                scalar: Some(sc),
                zero_upper: zu,
            })
        }
        Movd | Movq => {
            need2(insn, "movd/movq operand count")?;
            let width = if m == Movd { 4 } else { 8 };
            if is_xmm(insn, 0) && is_xmm(insn, 1) {
                return sse(SseOp::Mov {
                    dst: SseVal::Xmm(xmm_of(insn, 0)?),
                    src: SseVal::Xmm(xmm_of(insn, 1)?),
                    scalar: Some(8),
                    zero_upper: true,
                });
            }
            let to_xmm = is_xmm(insn, 0);
            let (oi, xi) = if to_xmm { (1, 0) } else { (0, 1) };
            sse(SseOp::Movd {
                to_xmm,
                width,
                xmm: xmm_of(insn, xi)?,
                other: val_of(insn, oi, Some(width))?,
            })
        }
        Movlps | Movhps | Movlpd | Movhpd => {
            let high = matches!(m, Movhps | Movhpd);
            let load = is_xmm(insn, 0);
            sse(SseOp::MovLane {
                high,
                load,
                xmm: xmm_of(insn, if load { 0 } else { 1 })?,
                mem: mem_operand(insn, 8)?,
            })
        }
        Movlhps => sse_xy!(insn, Shuffle { mask: MOVLH }, 16),
        Movhlps => sse_xy!(insn, Shuffle { mask: MOVHL }, 16),
        Rcpps | Rsqrtps | Rsqrtss => {
            need2(insn, "rcp/rsqrt operand count")?;
            let sc = (m == Rsqrtss).then_some(4);
            sse(SseOp::Recip {
                dst: xmm_of(insn, 0)?,
                src: sse_val(insn, 1, sc.unwrap_or(16))?,
                scalar: sc.is_some(), rsqrt: m != Rcpps,
            })
        }
        Andps | Andpd | Pand => sse_xy!(insn, Logic { kind: L::And }, 16),
        Andnps | Andnpd | Pandn => sse_xy!(insn, Logic { kind: L::AndNot }, 16),
        Orps | Orpd | Por => sse_xy!(insn, Logic { kind: L::Or }, 16),
        Xorps | Xorpd | Pxor => sse_xy!(insn, Logic { kind: L::Xor }, 16),
        Cmpps | Cmppd | Cmpss | Cmpsd if insn.op_count() == 3 => {
            let kind = match imm_val(insn, 2) & 0xff {
                0 => C::Eq,
                1 => C::Lt,
                2 => C::Le,
                3 => C::Unord,
                4 => C::Ne,
                5 => C::Nlt,
                6 => C::Nle,
                7 => C::Ord,
                imm => return Err(format!("cmp predicate {imm} unsupported")),
            };
            let (sc, dbl) = match m {
                Cmpps => (None, false),
                Cmppd => (None, true),
                Cmpss => (Some(4), false),
                _ => (Some(8), true),
            };
            sse_xy!(
                insn,
                Cmp {
                    kind: kind,
                    scalar: sc,
                    double: dbl
                },
                sc.unwrap_or(16)
            )
        }
        Cvtsi2ss | Cvtsi2sd => {
            let kind = if m == Cvtsi2ss {
                V::I32ToF32
            } else {
                V::I32ToF64
            };
            sse(SseOp::CvtGpr {
                kind,
                dst: xmm_of(insn, 0)?,
                src: val_of(insn, 1, Some(4))?,
            })
        }
        Cvttss2si | Cvttsd2si | Cvtss2si | Cvtsd2si => {
            let (sc, kind) = match m {
                Cvttss2si => (4, V::F32ToI32Trunc),
                Cvttsd2si => (8, V::F64ToI32Trunc),
                Cvtss2si => (4, V::F32ToI32Round),
                _ => (8, V::F64ToI32Round),
            };
            let dst =
                map_gpr(insn.op_register(0)).ok_or("cvttss2si dst not gpr")?;
            sse(SseOp::CvtToGpr {
                kind,
                dst,
                src: sse_val(insn, 1, sc)?,
            })
        }
        Cvtss2sd | Cvtsd2ss | Cvtdq2ps | Cvtdq2pd | Cvttps2dq | Cvttpd2dq => {
            let (kind, w) = match m {
                Cvtss2sd => (V::F32ToF64, 4),
                Cvtsd2ss => (V::F64ToF32, 8),
                Cvtdq2ps => (V::I32x4ToF32x4, 16),
                Cvtdq2pd => (V::I32x4ToF64x2, 8),
                Cvttps2dq => (V::F32x4ToI32x4Trunc, 16),
                _ => (V::F64x2ToI32x4Trunc, 16),
            };
            sse_xy!(insn, Cvt { kind: kind }, w)
        }
        Ucomiss | Ucomisd | Comiss | Comisd => {
            let dbl = matches!(m, Ucomisd | Comisd);
            sse(SseOp::Ucomi {
                double: dbl,
                a: sse_val(insn, 0, 16)?,
                b: sse_val(insn, 1, if dbl { 8 } else { 4 })?,
            })
        }
        Movmskps | Movmskpd => sse(SseOp::Movmsk {
            double: m == Movmskpd,
            dst: map_gpr(insn.op_register(0)).ok_or("movmsk dst not gpr")?,
            src: xmm_of(insn, 1)?,
        }),
        Psllw | Pslld | Psllq | Psrlw | Psrld | Psrlq | Psraw | Psrad => {
            if insn.op_kind(1) != OpKind::Immediate8 {
                return Err("packed shift by xmm count unsupported".into());
            }
            let lane = match m {
                Psllw | Psrlw | Psraw => 8,
                Pslld | Psrld | Psrad => 32,
                _ => 64,
            };
            sse(SseOp::Shift {
                lane,
                dst: xmm_of(insn, 0)?,
                left: matches!(m, Psllw | Pslld | Psllq),
                arithmetic: matches!(m, Psraw | Psrad),
                imm: insn.immediate8(),
            })
        }
        Pslldq | Psrldq => sse(SseOp::ByteShift {
            left: m == Pslldq,
            dst: xmm_of(insn, 0)?,
            imm: insn.immediate8(),
        }),
        Punpcklbw | Punpckhbw | Punpcklwd | Punpckhwd | Punpckldq
        | Punpckhdq | Punpcklqdq | Punpckhqdq | Unpcklps | Unpckhps
        | Unpcklpd | Unpckhpd => {
            let (lane, high) = match m {
                Punpcklbw => (1, false),
                Punpckhbw => (1, true),
                Punpcklwd => (2, false),
                Punpckhwd => (2, true),
                Punpckldq | Unpcklps => (4, false),
                Punpckhdq | Unpckhps => (4, true),
                Punpcklqdq | Unpcklpd => (8, false),
                _ => (8, true),
            };
            sse_xy!(
                insn,
                Shuffle {
                    mask: unpack_mask(lane, high)
                },
                16
            )
        }
        Shufps | Shufpd => {
            let imm = insn.immediate8();
            let mask = if m == Shufps {
                shufps_mask(imm)
            } else {
                shufpd_mask(imm)
            };
            sse_xy!(insn, Shuffle { mask: mask }, 16)
        }
        Pshufd => sse_xy!(
            insn,
            Shuffle {
                mask: pshufd_mask(insn.immediate8())
            },
            16
        ),
        _ => {
            if let Some((kind, sc, dbl)) = float_bin(m) {
                return sse_xy!(
                    insn,
                    Bin {
                        kind: kind,
                        scalar: sc,
                        double: dbl
                    },
                    sc.unwrap_or(16)
                );
            }
            if let Some((kind, lane)) = int_bin(m) {
                return sse_xy!(
                    insn,
                    Int {
                        kind: kind,
                        lane: lane
                    },
                    16
                );
            }
            Ok(None)
        }
    }
}
mnemonic_map!(alu_op -> AluOp, Add=>AluOp::Add, Sub=>AluOp::Sub,
    And=>AluOp::And, Or=>AluOp::Or, Xor=>AluOp::Xor,
    Adc=>AluOp::Adc, Sbb=>AluOp::Sbb);
mnemonic_map!(atomic_kind -> AtomicKind, Add=>AtomicKind::Add,
    Or=>AtomicKind::Or, And=>AtomicKind::And, Sub=>AtomicKind::Sub,
    Xor=>AtomicKind::Xor, Adc=>AtomicKind::Adc, Sbb=>AtomicKind::Sbb,
    Inc=>AtomicKind::Inc, Dec=>AtomicKind::Dec, Neg=>AtomicKind::Neg,
    Not=>AtomicKind::Not, Xchg=>AtomicKind::Xchg, Xadd=>AtomicKind::Xadd,
    Cmpxchg=>AtomicKind::Cmpxchg, Bts=>AtomicKind::Bts,
    Btr=>AtomicKind::Btr, Btc=>AtomicKind::Btc, Bt=>AtomicKind::Bt);
fn is_bit(k: AtomicKind) -> bool {
    matches!(
        k,
        AtomicKind::Bt | AtomicKind::Bts | AtomicKind::Btr | AtomicKind::Btc
    )
}
fn lower_atomic(insn: &Instruction, m: Mnemonic) -> Result<Option<Op>, String> {
    use AtomicKind as K;
    use Mnemonic::*;
    use OpKind::*;
    if m == Cmpxchg8b {
        return Ok(Some(Op::Atomic(AtomicData {
            kind: K::Cmpxchg8b,
            width: 8,
            mem: mem_operand(insn, 8)?,
            src: None,
            reg: None,
        })));
    }
    let width = operand_width(insn, 0).ok_or("atomic dst width")?;
    let Some(kind) = atomic_kind(m) else {
        return Ok(None);
    };
    let (mem, oi) = if insn.op_kind(0) == Memory {
        (mem_operand(insn, width)?, 1)
    } else if m == Xchg && insn.op_kind(1) == Memory {
        (mem_operand(insn, width)?, 0)
    } else {
        return Err(format!("atomic: {m:?} non-memory form not implemented"));
    };
    let uses = !matches!(kind, K::Inc | K::Dec | K::Neg | K::Not);
    let other = if !uses {
        Val::Imm(0)
    } else if is_bit(kind) && is_imm(insn.op_kind(oi)) {
        Val::Imm(if insn.op_kind(oi) == Immediate8 {
            insn.immediate8() as u32
        } else {
            imm_val(insn, oi)
        })
    } else {
        val_of(insn, oi, Some(width))?
    };
    let reg = match (kind, other) {
        (K::Xchg | K::Xadd, Val::Reg(rr)) => Some(rr),
        (K::Xadd, _) => return Err("atomic: xadd source not register".into()),
        _ => None,
    };
    Ok(Some(Op::Atomic(AtomicData {
        kind,
        width,
        mem,
        src: uses.then_some(other),
        reg,
    })))
}
fn lower_reg_atomic(
    insn: &Instruction,
    m: Mnemonic,
) -> Result<Option<Op>, String> {
    let Some(kind) = atomic_kind(m) else {
        return Ok(None);
    };
    let width = operand_width(insn, 0).ok_or("reg atomic dst width")?;
    let Val::Reg(dst) = val_of(insn, 0, Some(width))? else {
        return Err(format!("atomic: {m:?} non-memory dst not register"));
    };
    let src = if is_bit(kind) {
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
fn x87_st(insn: &Instruction, idx: u32) -> Result<u8, String> {
    if insn.op_kind(idx) != OpKind::Register {
        return Err("expected st register".into());
    }
    let r = insn.op_register(idx);
    map_st(r).ok_or_else(|| format!("expected st register, got {r:?}"))
}

fn x87_mem(insn: &Instruction, allow2: bool) -> Result<Mem, String> {
    let w = insn.memory_size().size() as u8;
    if w == 4 || w == 8 || (allow2 && w == 2) {
        mem_operand(insn, w)
    } else {
        Err(format!("x87 memory width {w} unsupported"))
    }
}

mnemonic_map!(x87_bin -> (X87Bin, bool),
    Fadd => (X87Bin::Add, false), Faddp => (X87Bin::Add, true),
    Fsub => (X87Bin::Sub, false), Fsubp => (X87Bin::Sub, true),
    Fsubr => (X87Bin::Subr, false), Fsubrp => (X87Bin::Subr, true),
    Fmul => (X87Bin::Mul, false), Fmulp => (X87Bin::Mul, true),
    Fdiv => (X87Bin::Div, false), Fdivp => (X87Bin::Div, true),
    Fdivr => (X87Bin::Divr, false), Fdivrp => (X87Bin::Divr, true),
);

fn lower_x87(insn: &Instruction) -> Result<Option<Op>, String> {
    use Mnemonic::*;
    let m = insn.mnemonic();
    let op = match m {
        Fld => match insn.op_kind(0) {
            OpKind::Memory => X87Op::FldMem {
                mem: x87_mem(insn, false)?,
            },
            OpKind::Register => X87Op::FldReg(x87_st(insn, 0)?),
            k => return Err(format!("fld operand {k:?} unsupported")),
        },
        Fldz => X87Op::FldConst(0),
        Fld1 => X87Op::FldConst(1),
        Fild => X87Op::Fild {
            mem: x87_mem(insn, true)?,
        },
        Fst | Fstp => {
            let pop = m == Fstp;
            match insn.op_kind(0) {
                OpKind::Memory => X87Op::FstMem {
                    mem: x87_mem(insn, false)?,
                    pop,
                },
                OpKind::Register => X87Op::FstReg {
                    idx: x87_st(insn, 0)?,
                    pop,
                },
                k => return Err(format!("fst/fstp operand {k:?} unsupported")),
            }
        }
        Fist | Fistp | Fisttp => X87Op::Fist {
            mem: x87_mem(insn, true)?,
            pop: m != Fist,
            trunc: m == Fisttp,
        },
        Fchs => X87Op::Chs,
        Fabs => X87Op::Abs,
        Fsqrt => X87Op::Sqrt,
        Fxch => {
            let idx = if insn.op_count() >= 2 {
                x87_st(insn, 1)?
            } else if insn.op_count() == 1 {
                x87_st(insn, 0)?
            } else {
                1
            };
            X87Op::Fxch(idx)
        }
        Fcomi | Fcomip | Fucomi | Fucomip => {
            let idx = if insn.op_count() >= 2 {
                x87_st(insn, 1)?
            } else {
                x87_st(insn, 0)?
            };
            X87Op::Fcomi {
                idx,
                pop: matches!(m, Fcomip | Fucomip),
            }
        }
        _ => {
            let Some((kind, pop)) = x87_bin(m) else {
                return Ok(None);
            };
            if insn.op_count() == 1 && insn.op_kind(0) == OpKind::Memory {
                X87Op::BinMem {
                    kind,
                    mem: x87_mem(insn, false)?,
                }
            } else if insn.op_count() == 0 {
                X87Op::BinReg {
                    kind,
                    dst: 1,
                    src: 0,
                    pop,
                }
            } else {
                X87Op::BinReg {
                    kind,
                    dst: x87_st(insn, 0)?,
                    src: x87_st(insn, 1)?,
                    pop,
                }
            }
        }
    };
    Ok(Some(Op::X87(op)))
}

fn lower_generic(insn: &Instruction) -> Result<Option<Op>, String> {
    use Mnemonic::*;
    let m = insn.mnemonic();
    if matches!(m, Mfence | Lfence | Sfence) {
        let kind = match m {
            Mfence => FenceKind::Mfence,
            Lfence => FenceKind::Lfence,
            _ => FenceKind::Sfence,
        };
        return Ok(Some(Op::Fence(kind)));
    }
    let has_mem =
        (0..insn.op_count()).any(|i| insn.op_kind(i) == OpKind::Memory);
    let implicit = has_mem
        && matches!(
            m,
            Xchg | Xadd | Cmpxchg | Cmpxchg8b | Bts | Btr | Btc | Bt
        );
    let is_atomic = alu_op(m).is_some()
        || matches!(
            m,
            Inc | Dec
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
    if is_atomic && has_mem && (insn.has_lock_prefix() || implicit) {
        return lower_atomic(insn, m);
    }
    if let Some(op) = alu_op(m) {
        let (width, dst, src) = bval!(insn, "alu dst width");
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
            let (width, dst, src) = bval!(insn, "mov dst width");
            if matches!((dst, src), (Val::Mem(_), Val::Mem(_))) {
                return Err("mem-to-mem mov".into());
            }
            Op::Mov { width, dst, src }
        }
        Movzx | Movsx => {
            let dst = val_of(insn, 0, None)?;
            let Val::Reg(dr) = dst else {
                return Err("movzx/sx dst not register".into());
            };
            let sw = operand_width(insn, 1).ok_or("movzx/sx src width")?;
            Op::MovExt {
                width: dr.width,
                dst,
                src_width: sw,
                src: val_of(insn, 1, Some(sw))?,
                signed: m == Movsx,
            }
        }
        Lea => {
            let Val::Reg(dr) = val_of(insn, 0, None)? else {
                return Err("lea dst not reg".into());
            };
            Op::Lea {
                width: dr.width,
                dst: dr,
                addr: mem_operand(insn, 4)?,
            }
        }
        Cmp | Test => {
            let (width, dst, src) = bval!(insn, "cmp/test width");
            Op::Alu {
                width,
                dst,
                src,
                write: false,
                op: if m == Cmp { AluOp::Sub } else { AluOp::And },
            }
        }
        Inc | Dec => {
            let (width, dst) = wval!(insn, "inc/dec width");
            Op::IncDec {
                width,
                dst,
                inc: m == Inc,
            }
        }
        Neg | Not => {
            let (width, dst) = wval!(insn, "neg/not width");
            Op::Unary {
                width,
                dst,
                op: if m == Neg { UnaryOp::Neg } else { UnaryOp::Not },
            }
        }
        Shl | Sal | Shr | Sar | Rol | Ror => {
            let (width, dst) = wval!(insn, "shift width");
            Op::Shift {
                width,
                dst,
                count: if insn.op_count() == 1 {
                    Val::Imm(1)
                } else {
                    val_of(insn, 1, Some(1))?
                },
                op: match m {
                    Shl | Sal => ShiftOp::Shl,
                    Shr => ShiftOp::Shr,
                    Sar => ShiftOp::Sar,
                    Rol => ShiftOp::Rol,
                    _ => ShiftOp::Ror,
                },
            }
        }
        Imul => {
            if insn.op_count() == 1 {
                let (width, src) = wval!(insn, "imul width");
                Op::Mul {
                    width,
                    signed: true,
                    src,
                }
            } else {
                let Val::Reg(dr) = val_of(insn, 0, None)? else {
                    return Err("imul dst not reg".into());
                };
                let src = val_of(insn, 1, Some(dr.width))?;
                let three = insn.op_count() == 3;
                Op::Imul {
                    width: dr.width,
                    dst: dr,
                    a: if three { src } else { Val::Reg(dr) },
                    b: if three {
                        Some(Val::Imm(imm_val(insn, 2)))
                    } else {
                        Some(src)
                    },
                }
            }
        }
        Mul => {
            let (width, src) = wval!(insn, "mul width");
            Op::Mul {
                width,
                signed: false,
                src,
            }
        }
        Div | Idiv => {
            let (width, src) = wval!(insn, "div width");
            Op::Div {
                width,
                signed: m == Idiv,
                src,
            }
        }
        Push => Op::Push {
            src: val_of(insn, 0, Some(4))?,
        },
        Pop => Op::Pop {
            dst: val_of(insn, 0, Some(4))?,
        },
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
            let (width, a, b) = bval!(insn, "xchg width");
            Op::Xchg { width, a, b }
        }
        Bswap => {
            let Val::Reg(rr) = val_of(insn, 0, None)? else {
                return Err("bswap dst not reg".into());
            };
            Op::Bswap { dst: rr.reg }
        }
        Stosb | Stosw | Stosd => {
            let width = match m {
                Stosb => 1,
                Stosw => 2,
                _ => 4,
            };
            Op::StringOp {
                kind: StrKind::Stos,
                width,
                rep: insn.has_rep_prefix() || insn.has_repe_prefix(),
            }
        }
        Movsb | Movsw => {
            let width = if m == Movsb { 1 } else { 2 };
            Op::StringOp {
                kind: StrKind::Movs,
                width,
                rep: insn.has_rep_prefix() || insn.has_repe_prefix(),
            }
        }
        Movsd if insn.op_kind(0) == OpKind::MemoryESEDI => Op::StringOp {
            kind: StrKind::Movs,
            width: 4,
            rep: insn.has_rep_prefix() || insn.has_repe_prefix(),
        },
        Cmpsb | Cmpsw => Op::StringOp {
            kind: if insn.has_repne_prefix() {
                StrKind::CmpsNe
            } else {
                StrKind::CmpsE
            },
            width: if m == Cmpsb { 1 } else { 2 },
            rep: insn.has_repe_prefix() || insn.has_repne_prefix(),
        },
        Cmpsd if insn.op_kind(0) == OpKind::MemorySegESI => Op::StringOp {
            kind: if insn.has_repne_prefix() {
                StrKind::CmpsNe
            } else {
                StrKind::CmpsE
            },
            width: 4,
            rep: insn.has_repe_prefix() || insn.has_repne_prefix(),
        },
        Stmxcsr => Op::Stmxcsr(mem_operand(insn, 4)?),
        Fxsave => Op::Fxsave(mem_operand(insn, 4)?),
        Ldmxcsr => Op::Nop,
        Cld => Op::SetDf(false),
        Std => Op::SetDf(true),
        Cpuid => Op::Cpuid,
        Rdtsc => Op::Rdtsc,
        Ud2 => Op::Trap { reason: "ud2".into() },
        Rdrand | Rdseed => Op::Rdrand {
            dst: map_gpr(insn.op_register(0)).ok_or("rdrand dst")?,
        },
        Bsr | Bsf => {
            let Val::Reg(dr) = val_of(insn, 0, None)? else {
                return Err("bsr/bsf dst not reg".into());
            };
            Op::BitScan {
                width: dr.width,
                reverse: m == Bsr,
                dst: dr,
                src: val_of(insn, 1, Some(dr.width))?,
            }
        }
        Shld | Shrd => {
            let (width, dst) = wval!(insn, "shld/shrd dst width");
            let Val::Reg(src) = val_of(insn, 1, Some(width))? else {
                return Err("shld/shrd src not reg".into());
            };
            let count = val_of(insn, 2, Some(1))?;
            Op::DoubleShift {
                width,
                left: m == Shld,
                dst,
                src,
                count,
            }
        }
        Nop | Endbr32 | Pause | Int3 => Op::Nop,
        Xadd | Cmpxchg | Bt | Bts | Btr | Btc => {
            return lower_reg_atomic(insn, m);
        }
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
            if let Some(op) = lower_x87(insn)? {
                return Ok(Some(op));
            }
            if let Some(op) = lower_sse(insn)? {
                return Ok(Some(op));
            }
            return Err(format!("mnemonic {m:?} not implemented"));
        }
    };
    Ok(Some(op))
}
rec!(#[Debug, Default] pub struct LockScan {
    lock_sites: usize, supported: usize, unsupported: usize,
    by_class: BTreeMap<String,usize>, by_width: BTreeMap<String,usize>,
    unsupported_reasons: BTreeMap<String,usize> });
fn bump(m: &mut BTreeMap<String, usize>, k: impl Into<String>) {
    *m.entry(k.into()).or_insert(0) += 1;
}
/// Linear decode of executable sections to classify every lock-prefixed site.
pub fn scan_lock_sites(elf: &Elf32, loaded: &LoadedImage) -> LockScan {
    use iced_x86::Decoder;
    let mut out = LockScan::default();
    for sec in &elf.sections {
        if (sec.flags & 4) == 0 || sec.sh_type == 8 || sec.size == 0 {
            continue;
        }
        let start = loaded.base.wrapping_add(sec.addr) as usize;
        let Some(bytes) =
            loaded.memory_image.get(start..start + sec.size as usize)
        else {
            continue;
        };
        let mut dec =
            Decoder::with_ip(32, bytes, sec.addr as u64, DecoderOptions::NONE);
        let mut insn = Instruction::default();
        while dec.can_decode() {
            dec.decode_out(&mut insn);
            if !insn.has_lock_prefix() {
                continue;
            }
            out.lock_sites += 1;
            let m = insn.mnemonic();
            let res = if is_jcc(m)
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
                ) {
                Ok(Some(Op::Nop))
            } else {
                lower_generic(&insn)
            };
            match res {
                Ok(Some(Op::Atomic(a))) => {
                    out.supported += 1;
                    bump(&mut out.by_class, a.class());
                    bump(&mut out.by_width, format!("{}", a.width * 8));
                }
                Ok(Some(_)) => {
                    out.supported += 1;
                    bump(&mut out.by_class, "other_non_atomic");
                }
                Ok(None) => {
                    out.unsupported += 1;
                    bump(&mut out.unsupported_reasons, format!("none:{m:?}"));
                }
                Err(reason) => {
                    out.unsupported += 1;
                    bump(&mut out.unsupported_reasons, reason);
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
    pub decode_base: u32,
    pub memory_image: &'a [u8],
    pub linked: Option<&'a crate::link::LinkedLiftInfo>,
    pub module_base: u32,
}
rec!(
    pub struct LiftOne {
        func: FunctionIR,
        traps: Vec<TrapInfo>,
        calls: Vec<u32>,
        insns: Vec<DecodedInsn>,
    }
);
impl<'a> LiftCtx<'a> {
    pub fn new(
        elf: &'a Elf32,
        loaded: &'a LoadedImage,
        fdes: &'a [Fde],
    ) -> Self {
        Self::new_with_extern(elf, loaded, fdes, None)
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
    fn in_extern(&self, target: u32) -> bool {
        let t = match self.linked {
            Some(_) => self.module_base.wrapping_add(target),
            None => target,
        };
        self.extern_range.map_or(false, |r| r.contains(t))
    }
    fn is_callable(&self, target: u32) -> bool {
        if self.in_extern(target) {
            return true;
        }
        match self.resolve_call(target) {
            Some(Target::Internal(a)) => match self.linked {
                Some(info) => {
                    info.func_starts.contains_key(&a)
                        || self.is_internal_fn(target)
                }
                None => self.is_internal_fn(a),
            },
            Some(_) => true,
            None => false,
        }
    }
    fn is_internal_fn(&self, addr: u32) -> bool {
        self.internal_fn_size(addr).is_some()
    }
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
        if let Some(f) =
            self.fdes.iter().find(|f| addr > f.start && addr < f.end)
        {
            return Some(f.end - addr);
        }
        let text = self.elf.section(".text")?;
        if addr < text.addr || addr >= text.addr + text.size {
            return None;
        }
        let end = (addr + 128).min(text.addr + text.size);
        let mut cur = addr;
        let mut max_t = addr;
        for _ in 0..40 {
            let insn = self.decode_one(cur, end).ok()?;
            if insn.is_invalid() || insn.len() == 0 {
                return None;
            }
            let next = cur + insn.len() as u32;
            let m = insn.mnemonic();
            if matches!(m, Mnemonic::Ret | Mnemonic::Retf) {
                if next > max_t {
                    return Some(next - addr);
                }
                cur = next;
            } else if m == Mnemonic::Jmp && is_near_branch(insn.op_kind(0)) {
                let t = insn.near_branch_target() as u32;
                if t >= addr && t < end {
                    max_t = max_t.max(t);
                    cur = next;
                } else if next > max_t {
                    return Some(next - addr);
                } else {
                    cur = next;
                }
            } else if is_jcc(m) && is_near_branch(insn.op_kind(0)) {
                let t = insn.near_branch_target() as u32;
                if t >= addr && t < end {
                    max_t = max_t.max(t);
                }
                cur = next;
            } else if matches!(m, Mnemonic::Jmp | Mnemonic::Int3) {
                return None;
            } else {
                cur = next;
            }
            if cur >= end {
                break;
            }
        }
        None
    }
    pub fn resolve_call(&self, target: u32) -> Option<Target> {
        if self.in_extern(target) {
            return None;
        }
        if let Some(info) = self.linked {
            let abs = self.module_base.wrapping_add(target);
            if let Some(t) = info.plt_targets.get(&abs) {
                return Some(*t);
            }
            if let Some(i) = info.import_stubs.get(&abs) {
                return Some(Target::ImportFn(*i));
            }
            if info.func_starts.contains_key(&abs)
                || self.is_internal_fn(target)
            {
                return Some(Target::Internal(abs));
            }
            return None;
        }
        if let Some(t) = self.loaded.plt_targets.get(&target) {
            return Some(*t);
        }
        if let Some(i) = self.loaded.find_import_stub(target) {
            return Some(Target::ImportFn(i));
        }
        self.is_internal_fn(target)
            .then_some(Target::Internal(target))
    }
    fn decode_one(&self, addr: u32, end: u32) -> Result<Instruction, String> {
        let b = self.decode_base as usize;
        let lim = b + (end as usize).min(self.elf.image.len());
        let slice = self
            .memory_image
            .get(b + addr as usize..lim)
            .ok_or("instruction window out of image")?;
        if slice.is_empty() {
            return Err("instruction outside function/image".into());
        }
        let mut dec =
            Decoder::with_ip(32, slice, addr as u64, DecoderOptions::NONE);
        let mut insn = Instruction::default();
        dec.decode_out(&mut insn);
        Ok(insn)
    }
    fn push_jump_table(
        &self,
        mem: &Mem,
        s0: u32,
        end: u32,
        work: &mut VecDeque<u32>,
    ) {
        let mut ta = mem.disp as usize;
        if self.decode_base != 0 && ta < self.decode_base as usize {
            ta = ta.wrapping_add(self.decode_base as usize);
        }
        for _ in 0..256 {
            let Some(v) = self.memory_image.get(ta..ta + 4) else {
                break;
            };
            let v = u32::from_le_bytes([v[0], v[1], v[2], v[3]]);
            let unbased = v.wrapping_sub(self.decode_base);
            let target = if unbased >= s0 && unbased < end {
                unbased
            } else if v >= s0 && v < end {
                v
            } else {
                break;
            };
            work.push_back(target);
            ta += 4;
        }
    }
    pub fn lift_one(&self, start: u32, size: u32) -> LiftOne {
        let end = start.saturating_add(size);
        let (mut blocks, mut block_map, mut work) = (
            Vec::<Block>::new(),
            BTreeMap::<u32, usize>::new(),
            VecDeque::<u32>::new(),
        );
        let (mut ts, mut calls, mut insns) =
            (Vec::<TrapInfo>::new(), Vec::new(), Vec::new());
        work.push_back(start);
        let mut insn_count = 0usize;
        while let Some(bs) = work.pop_front() {
            if block_map.contains_key(&bs) || bs < start || bs >= end {
                continue;
            }
            let (mut a, mut o) = (bs, Vec::<Op>::new());
            let t;
            loop {
                if a == end {
                    t = Term::Ret { imm: 0 };
                    break;
                }
                if a < start || a > end {
                    trap_at!(
                        ts,
                        o,
                        t,
                        start,
                        a,
                        0,
                        String::new(),
                        "fallthrough outside function".to_string()
                    );
                }
                let insn = match self.decode_one(a, end) {
                    Ok(i) => i,
                    Err(reason) => {
                        trap_at!(ts, o, t, start, a, 0, String::new(), reason)
                    }
                };
                let l = insn.len() as u32;
                let x = fmt_insn(&insn);
                if insn.is_invalid() || l == 0 {
                    trap_at!(
                        ts,
                        o,
                        t,
                        start,
                        a,
                        l,
                        x,
                        "invalid instruction".to_string()
                    );
                }
                macro_rules! tf { ($fmt:literal $(, $arg:expr)*) => {
                    trap_at!(ts,o,t,start,a,l,x,format!($fmt
                        $(, $arg)*)) }; }
                insns.push(DecodedInsn {
                    addr: a,
                    len: l,
                    text: x.clone(),
                    lock_prefix: insn.has_lock_prefix(),
                });
                insn_count += 1;
                let next = a.wrapping_add(l);
                let m = insn.mnemonic();
                macro_rules! tx {
                    ($($arg:tt)*) => { trap_at!(ts,o,t,start,a,l,x,
                        $($arg)*) }; }
                if matches!(m, Mnemonic::Ret | Mnemonic::Retf) {
                    let imm = if insn.op_count() > 0
                        && insn.op_kind(0) == OpKind::Immediate16
                    {
                        insn.immediate16()
                    } else {
                        0
                    };
                    t = Term::Ret { imm };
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
                        t = Term::Branch {
                            cc,
                            target,
                            fallthrough: next,
                        };
                    } else if self.is_callable(target) && next < end {
                        calls.push(target);
                        work.push_back(next);
                        t = Term::CondTail {
                            cc,
                            target,
                            fallthrough: next,
                        };
                    } else {
                        tf!("jcc target {:#x} outside function", target);
                    }
                    break;
                }
                if m == Mnemonic::Jmp {
                    if is_near_branch(insn.op_kind(0)) {
                        let target = insn.near_branch_target() as u32;
                        if target >= start && target < end {
                            work.push_back(target);
                            t = Term::Goto(target);
                        } else if self.is_callable(target) {
                            calls.push(target);
                            t = Term::TailCall(target);
                        } else {
                            tf!("jmp target {:#x} unresolved", target);
                        }
                        break;
                    }
                    let val = match val_of(&insn, 0, Some(4)) {
                        Ok(v) => v,
                        Err(reason) => tx!(reason),
                    };
                    if let Val::Mem(mem) = val {
                        if mem.base.is_none() && mem.index.is_some() {
                            self.push_jump_table(&mem, start, end, &mut work);
                        }
                    }
                    t = Term::IndirectJump(val);
                    break;
                }
                if m == Mnemonic::Call {
                    if is_near_branch(insn.op_kind(0)) {
                        let target = insn.near_branch_target() as u32;
                        if target == next {
                            o.push(Op::CallLocal { ret: next });
                        } else if self.is_callable(target) {
                            o.push(Op::Call { target, ret: next });
                            calls.push(target);
                        } else {
                            tf!("call target {:#x} unresolved", target);
                        }
                    } else {
                        let target_val = match val_of(&insn, 0, Some(4)) {
                            Ok(v) => v,
                            Err(reason) => tx!(reason),
                        };
                        o.push(Op::CallIndirect {
                            target: target_val,
                            ret: next,
                        });
                    }
                    a = next;
                    continue;
                }
                if matches!(
                    m,
                    Mnemonic::Loop | Mnemonic::Loope | Mnemonic::Loopne
                ) {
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
                        t = Term::Loop {
                            kind,
                            target,
                            fallthrough: next,
                        };
                    } else {
                        tf!("loop target {:#x} outside function", target);
                    }
                    break;
                }
                if matches!(m, Mnemonic::Jcxz | Mnemonic::Jecxz) {
                    let target = insn.near_branch_target() as u32;
                    if target >= start && target < end && next < end {
                        work.push_back(target);
                        work.push_back(next);
                        t = Term::Jcxz {
                            target,
                            fallthrough: next,
                        };
                    } else {
                        tf!("jcxz target {:#x} outside function", target);
                    }
                    break;
                }
                match lower_generic(&insn) {
                    Ok(Some(op)) => o.push(op),
                    Ok(None) => {}
                    Err(reason) => {
                        let reason = if insn.has_lock_prefix() {
                            format!("atomic: lock {reason}")
                        } else {
                            reason
                        };
                        tx!(reason);
                    }
                }
                a = next;
            }
            block_map.insert(bs, blocks.len());
            blocks.push(Block {
                start: bs,
                ops: o,
                term: t,
            });
        }
        LiftOne {
            func: FunctionIR {
                addr: start,
                size,
                blocks,
                insn_count,
            },
            traps: ts,
            calls,
            insns,
        }
    }
}
pub(crate) fn max_funcs_trap(addr: u32, max: usize) -> TrapInfo {
    TrapInfo {
        func: addr,
        addr,
        len: 0,
        text: String::new(),
        reason: format!("max_funcs {max} reached"),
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
    let root_size = ctx
        .internal_fn_size(root_addr)
        .ok_or_else(|| format!("no FDE/sized function at {root_addr:#x}"))?;
    let (mut queue, mut seen) =
        (VecDeque::<u32>::new(), BTreeMap::<u32, ()>::new());
    let (mut funcs, mut traps, mut root_insns) =
        (Vec::<FunctionIR>::new(), Vec::new(), Vec::new());
    queue.push_back(root_addr);
    seen.insert(root_addr, ());
    while let Some(addr) = queue.pop_front() {
        if funcs.len() >= max_funcs {
            traps.push(max_funcs_trap(addr, max_funcs));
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
