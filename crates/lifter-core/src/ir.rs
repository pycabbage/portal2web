//! Register-machine IR with explicit x86 widths/flags/control-flow and SSE ops.

macro_rules! simple_enum {
    ($(#[$m:meta])* $vis:vis enum $name:ident { $($v:ident),+ $(,)? }) => {
        $(#[$m])* #[derive(Debug, Clone, Copy, PartialEq, Eq)]
        $vis enum $name { $($v),+ }
    };
}

macro_rules! enums {
    ($($n:ident { $($v:ident),+ }),+ $(,)?) => {
        $( simple_enum!(pub enum $n { $($v),+ }); )+
    };
}

macro_rules! ir_enum {
    (
        [$($d:ident),*] $(#[$meta:meta])*
        $vis:vis enum $name:ident {
            $( $(#[$vmeta:meta])* $v:ident
                $( ( $tt:ty ) )?
                $( { $($f:ident: $t:ty),* $(,)? } )? ),* $(,)?
        }
    ) => {
        $(#[$meta])* #[derive($($d),*)]
        $vis enum $name {
            $( $(#[$vmeta])* $v $( ( $tt ) )?
                $( { $($f: $t),* } )? ),*
        }
    };
}

simple_enum!(
    pub enum Reg32 {
        Eax,
        Ecx,
        Edx,
        Ebx,
        Esp,
        Ebp,
        Esi,
        Edi,
    }
);
impl Reg32 {
    pub const ALL: [Reg32; 8] = [
        Reg32::Eax,
        Reg32::Ecx,
        Reg32::Edx,
        Reg32::Ebx,
        Reg32::Esp,
        Reg32::Ebp,
        Reg32::Esi,
        Reg32::Edi,
    ];
    pub fn index(self) -> u32 {
        self as u32
    }
    pub fn name(self) -> &'static str {
        match self {
            Reg32::Eax => "eax",
            Reg32::Ecx => "ecx",
            Reg32::Edx => "edx",
            Reg32::Ebx => "ebx",
            Reg32::Esp => "esp",
            Reg32::Ebp => "ebp",
            Reg32::Esi => "esi",
            Reg32::Edi => "edi",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RegRef {
    pub reg: Reg32,
    pub width: u8,
    pub high: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Mem {
    pub base: Option<Reg32>,
    pub index: Option<Reg32>,
    pub scale: u8,
    pub disp: u32,
    pub width: u8,
    pub segment: MemSeg,
}

enums! {
    MemSeg { None, Fs, Gs }, AluOp { Add, Sub, And, Or, Xor, Adc, Sbb },
    ShiftOp { Shl, Shr, Sar, Rol, Ror }, UnaryOp { Neg, Not },
    FenceKind { Mfence, Lfence, Sfence }, CdqOp { Cbw, Cwde, Cwd, Cdq },
    SseBinKind { Add, Sub, Mul, Div, Sqrt, Min, Max },
    SseLogicKind { And, AndNot, Or, Xor },
    SseCmpKind { Eq, Lt, Le, Unord, Ne, Nlt, Nle, Ord },
    StrKind { Stos, Movs, CmpsE, CmpsNe },
    X87Bin { Add, Sub, Subr, Mul, Div, Divr },
    AtomicKind { Add, Or, And, Sub, Xor, Inc, Dec, Neg, Not, Xchg, Xadd,
        Cmpxchg, Cmpxchg8b, Bts, Btr, Btc, Bt, Adc, Sbb },
    Cond { O, No, B, Ae, E, Ne, Be, A, S, Ns, P, Np, L, Ge, Le, G },
    SseIntKind { Add, Sub, Mul, Eq, Gt, AddSatS, AddSatU, SubSatS, SubSatU },
    SseCvtKind { I32ToF32, I32ToF64, F32ToF64, F64ToF32, F32ToI32Trunc,
        F64ToI32Trunc, F32ToI32Round, F64ToI32Round, I32x4ToF32x4,
        I32x4ToF64x2, F32x4ToI32x4Trunc, F64x2ToI32x4Trunc },
}

ir_enum!([Debug, Clone, Copy, PartialEq, Eq] pub enum Val {
    Reg(RegRef), Imm(u32), Mem(Mem) });

#[derive(Debug, Clone, Copy)]
pub struct AtomicData {
    pub kind: AtomicKind,
    pub width: u8,
    pub mem: Mem,
    pub src: Option<Val>,
    pub reg: Option<RegRef>,
}

macro_rules! atomic_classes {
    ($($c:literal => [$($v:ident),+]),+ $(,)?) => {
        fn atomic_class(kind: AtomicKind) -> &'static str {
            match kind { $( $(AtomicKind::$v)|+ => $c ),+ }
        }
    };
}

atomic_classes! {
    "wasm_atomic_rmw" => [Add, Or, And, Sub, Xor],
    "wasm_atomic_rmw_incdec" => [Inc, Dec],
    "wasm_atomic_xchg" => [Xchg], "wasm_atomic_xadd" => [Xadd],
    "wasm_atomic_cmpxchg" => [Cmpxchg],
    "wasm_atomic_cmpxchg8b" => [Cmpxchg8b],
    "wasm_atomic_not" => [Not], "cas_loop" => [Neg],
    "cas_loop_carry" => [Adc, Sbb], "cas_loop_bit" => [Bts, Btr, Btc, Bt],
}

impl AtomicData {
    /// Classification for meta output / lock-site census.
    pub fn class(&self) -> &'static str {
        atomic_class(self.kind)
    }
    pub fn statically_aligned(&self) -> bool {
        self.mem.base.is_none()
            && self.mem.index.is_none()
            && self.mem.disp % self.width as u32 == 0
    }
}

#[derive(Debug, Clone, Copy)]
pub enum SseVal {
    Xmm(u8),
    Mem(Mem),
}

ir_enum!([Debug, Clone]
pub enum SseOp {
    Mov { dst: SseVal, src: SseVal, scalar: Option<u8>, zero_upper: bool },
    Bin { kind: SseBinKind, dst: u8, src: SseVal, scalar: Option<u8>,
        double: bool },
    Logic { kind: SseLogicKind, dst: u8, src: SseVal },
    Int { kind: SseIntKind, lane: u8, dst: u8, src: SseVal },
    Shift { lane: u8, left: bool, arithmetic: bool, dst: u8, imm: u8 },
    Cmp { kind: SseCmpKind, dst: u8, src: SseVal, scalar: Option<u8>,
        double: bool },
    Cvt { kind: SseCvtKind, dst: u8, src: SseVal },
    CvtGpr { kind: SseCvtKind, dst: u8, src: Val },
    CvtToGpr { kind: SseCvtKind, dst: RegRef, src: SseVal },
    Movd { to_xmm: bool, width: u8, xmm: u8, other: Val },
    ByteShift { left: bool, dst: u8, imm: u8 },
    Ucomi { double: bool, a: SseVal, b: SseVal },
    Movmsk { double: bool, dst: RegRef, src: u8 },
    Shuffle { mask: [u8; 16], dst: u8, src: SseVal },
    MovLane { high: bool, load: bool, xmm: u8, mem: Mem },
    Recip { dst: u8, src: SseVal, scalar: bool, rsqrt: bool } });

ir_enum!([Debug, Clone]
pub enum X87Op {
    FldMem { mem: Mem },
    FldReg(u8),
    FldConst(u8),
    Fild { mem: Mem },
    FstMem { mem: Mem, pop: bool },
    FstReg { idx: u8, pop: bool },
    Fist { mem: Mem, pop: bool, trunc: bool },
    BinMem { kind: X87Bin, mem: Mem },
    BinReg { kind: X87Bin, dst: u8, src: u8, pop: bool },
    Chs,
    Abs,
    Sqrt,
    Fxch(u8),
    Fcomi { idx: u8, pop: bool },
});

ir_enum!([Debug, Clone, Copy, PartialEq, Eq]
pub enum Term {
    Goto(u32), Branch { cc: Cond, target: u32, fallthrough: u32 },
    CondTail { cc: Cond, target: u32, fallthrough: u32 },
    Ret { imm: u16 }, IndirectJump(Val), TailCall(u32),
    Loop { kind: i8, target: u32, fallthrough: u32 },
    Jcxz { target: u32, fallthrough: u32 }, Trap });

ir_enum!([Debug, Clone]
pub enum Op {
    Mov { width: u8, dst: Val, src: Val },
    MovExt { width: u8, dst: Val, src: Val, src_width: u8, signed: bool },
    Lea { width: u8, dst: RegRef, addr: Mem },
    Alu { width: u8, op: AluOp, dst: Val, src: Val, write: bool },
    IncDec { width: u8, dst: Val, inc: bool },
    Unary { width: u8, op: UnaryOp, dst: Val },
    Shift { width: u8, op: ShiftOp, dst: Val, count: Val },
    Mul { width: u8, signed: bool, src: Val },
    Imul { width: u8, dst: RegRef, a: Val, b: Option<Val> },
    Div { width: u8, signed: bool, src: Val },
    Xchg { width: u8, a: Val, b: Val },
    /// Register-only cmpxchg/xadd/bit-test (flags, no memory locking).
    RegAtomic { kind: AtomicKind, width: u8, dst: RegRef, src: Val },
    Atomic(AtomicData), Fence(FenceKind), Push { src: Val },
    Pop { dst: Val }, Pushad, Popad, Pushf, Popf, Leave, Cdq(CdqOp),
    Setcc { cc: Cond, dst: Val },
    Cmov { width: u8, dst: RegRef, src: Val, cc: Cond },
    Bswap { dst: Reg32 },
    StringOp { kind: StrKind, width: u8, rep: bool },
    SetDf(bool),
    Cpuid, Rdtsc, Rdrand { dst: RegRef },
    BitScan { width: u8, reverse: bool, dst: RegRef, src: Val },
    DoubleShift { width: u8, left: bool, dst: Val, src: RegRef, count: Val },
    X87(X87Op),
    Stmxcsr(Mem),
    Fxsave(Mem),
    Call { target: u32, ret: u32 },
    CallIndirect { target: Val, ret: u32 },
    CallLocal { ret: u32 }, Nop, Sse(SseOp), Trap { reason: String } });

#[derive(Debug, Clone)]
pub struct Block {
    pub start: u32,
    pub ops: Vec<Op>,
    pub term: Term,
}

#[derive(Debug, Clone)]
pub struct FunctionIR {
    pub addr: u32,
    pub size: u32,
    pub blocks: Vec<Block>,
    pub insn_count: usize,
}

#[derive(Debug, Clone)]
pub struct TrapInfo {
    pub func: u32,
    pub addr: u32,
    pub len: u32,
    pub text: String,
    pub reason: String,
}

#[derive(Debug, Clone)]
pub struct DecodedInsn {
    pub addr: u32,
    pub len: u32,
    pub text: String,
    pub lock_prefix: bool,
}

#[derive(Debug, Clone)]
pub struct Program {
    pub func_name: String,
    pub func_addr: u32,
    pub func_size: u32,
    pub root: usize,
    pub funcs: Vec<FunctionIR>,
    pub traps: Vec<TrapInfo>,
    pub insns: Vec<DecodedInsn>,
}
