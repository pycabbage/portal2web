//! wasm32 emission from extended IR (x86 globals, dispatcher CFG).

use std::collections::BTreeMap;

use wasm_encoder::BlockType::Empty;
use wasm_encoder::ExportKind::*;
use wasm_encoder::Instruction::*;
use wasm_encoder::Ordering::SeqCst;
use wasm_encoder::ValType::*;
use wasm_encoder::{
    BlockType, CodeSection, ConstExpr, DataCountSection, DataSection,
    EntityType, ExportSection, Function, FunctionSection, GlobalSection,
    GlobalType, Ieee64, ImportSection, Instruction, MemArg, MemArgTarget,
    MemorySection, MemoryType, Module, TypeSection, ValType,
};

use crate::ir::*;
use crate::reloc::{ImportFn, LoadedImage, Target};

pub use crate::reloc::TlsModuleLayout;
pub use crate::reloc::TlsModuleLayout as TlsLayout;

#[derive(Debug, Clone)]
pub enum DataInitMode {
    /// Legacy non-shared behaviour: active data segment at instantiate time.
    Active,
    /// Host writes the ELF image into shared memory once before workers start.
    HostImageOnce,
    /// Passive data + CAS init flag + wait; exported __init_memory_once.
    PassiveOnce { init_flag_addr: u32 },
}

/// Externally-reserved address range whose indirect call targets are resolved
/// by the host via the synthetic env.__p2w_external_call import.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExternRange {
    pub base: u32,
    pub size: u32,
}

impl ExternRange {
    pub fn end_exclusive(&self) -> u64 {
        self.base as u64 + self.size as u64
    }

    pub fn contains(&self, target: u32) -> bool {
        if self.size == 0 {
            return false;
        }
        let t = target as u64;
        t >= self.base as u64 && t < self.end_exclusive()
    }
}

#[derive(Debug, Clone)]
pub struct EmitConfig {
    pub shared_memory: bool,
    pub memory_min_pages: u32,
    pub memory_max_pages: Option<u32>,
    pub data_init: DataInitMode,
    pub atomics: bool,
    pub strict_atomics: bool,
    pub tso_fences: bool,
    pub tls: Option<TlsModuleLayout>,
    pub extern_range: Option<ExternRange>,
}

impl EmitConfig {
    pub fn for_loaded(loaded: &LoadedImage) -> Self {
        Self {
            shared_memory: false,
            memory_min_pages: loaded.memory_pages() as u32,
            memory_max_pages: None,
            data_init: DataInitMode::Active,
            atomics: true,
            strict_atomics: false,
            tso_fences: false,
            tls: loaded.tls.clone(),
            extern_range: None,
        }
    }
}

macro_rules! consts {
    ($($n:ident = $v:expr),+ $(,)?) => {
        $( const $n: u32 = $v; )+
    };
}
consts!(
    CF = 8,
    ZF = 9,
    SF = 10,
    OF = 11,
    PF = 12,
    AF = 13,
    XMM_BASE = 14,
    FS_BASE = 22,
    GS_BASE = 23,
    DF = 24,
    X87_TOP = 25,
    X87_BASE = 26,
    TSC = 34
);
consts!(
    EAX = Reg32::Eax as u32,
    ECX = Reg32::Ecx as u32,
    EDX = Reg32::Edx as u32,
    EBX = Reg32::Ebx as u32,
    ESP = Reg32::Esp as u32,
    EBP = Reg32::Ebp as u32,
    ESI = Reg32::Esi as u32,
    EDI = Reg32::Edi as u32
);
consts!(
    L_A = 0,
    L_B = 1,
    L_R = 2,
    L_T = 3,
    L_CNT = 4,
    L_PC = 5,
    L_ADDR = 6,
    L_OLD = 7,
    L_SRC = 8,
    L_CIN = 9,
    L_I64A = 10,
    L_I64B = 11,
    L_I64C = 12,
    LX = 13,
    LY = 14
);
const EFLAG_BITS: [(u32, i32); 7] = [
    (CF, 0),
    (PF, 2),
    (AF, 4),
    (ZF, 6),
    (SF, 7),
    (DF, 10),
    (OF, 11),
];

macro_rules! ops {
    ($e:expr, $($i:expr),+ $(,)?) => {{
        $( ($e).ins($i); )+
    }};
}
macro_rules! fops {
    ($b:expr, $($i:expr),+ $(,)?) => {{
        $( ($b).instruction(&$i); )+
    }};
}

macro_rules! rmw_table {
    ($k:expr, $w:expr, $a:expr;
     $($kind:ident => $o8:ident $o16:ident $o:ident),+ $(,)?) => {
        match ($k, $w) {
            $( (AtomicKind::$kind, 1) => Instruction::$o8($a),
               (AtomicKind::$kind, 2) => Instruction::$o16($a),
               (AtomicKind::$kind, 4) => Instruction::$o($a), )+
            _ => Instruction::Unreachable,
        }
    };
}

macro_rules! lg {
    ($x:expr) => {
        LocalGet($x)
    };
}
macro_rules! ls {
    ($x:expr) => {
        LocalSet($x)
    };
}
macro_rules! lt {
    ($x:expr) => {
        LocalTee($x)
    };
}
macro_rules! gg {
    ($x:expr) => {
        GlobalGet($x)
    };
}
macro_rules! gs {
    ($x:expr) => {
        GlobalSet($x)
    };
}
macro_rules! ic {
    ($x:expr) => {
        I32Const($x)
    };
}
macro_rules! lc {
    ($x:expr) => {
        I64Const($x)
    };
}
macro_rules! seq {
    ($s:expr; $($m:ident($($a:expr),*)),+ $(,)?) => {{
        $( $s.$m($($a),*); )+
    }};
}
macro_rules! ife {
    () => {
        If(Empty)
    };
}
macro_rules! be {
    () => {
        Block(Empty)
    };
}
macro_rules! le {
    () => {
        Loop(Empty)
    };
}

macro_rules! fp_tbl {
    ($name:ident; $($k:ident => $a:ident, $b:ident),+ $(,)?) => {
        fn $name(k: SseBinKind, d: bool) -> Instruction<'static> {
            use SseBinKind::*;
            match k { $( $k => if d { $b } else { $a }, )+ }
        }
    };
}
fp_tbl!(fp_scalar; Add => F32Add, F64Add, Sub => F32Sub, F64Sub,
        Mul => F32Mul, F64Mul, Div => F32Div, F64Div, Min => F32Min,
        F64Min, Max => F32Max, F64Max, Sqrt => F32Sqrt, F64Sqrt);
fp_tbl!(fp_vec; Add => F32x4Add, F64x2Add, Sub => F32x4Sub, F64x2Sub,
        Mul => F32x4Mul, F64x2Mul, Div => F32x4Div, F64x2Div,
        Min => F32x4Min, F64x2Min, Max => F32x4Max, F64x2Max,
        Sqrt => F32x4Sqrt, F64x2Sqrt);

fn cmpop(k: SseCmpKind, d: bool) -> Instruction<'static> {
    use SseCmpKind::*;
    match (k, d) {
        (Eq, false) => F32x4Eq,
        (Eq, true) => F64x2Eq,
        (Lt, false) => F32x4Lt,
        (Lt, true) => F64x2Lt,
        (Le, false) => F32x4Le,
        (Le, true) => F64x2Le,
        (Ne, false) => F32x4Ne,
        (Ne, true) => F64x2Ne,
        (Nlt, false) => F32x4Lt,
        (Nlt, true) => F64x2Lt,
        (Nle, false) => F32x4Le,
        (Nle, true) => F64x2Le,
        (Ord, false) => F32x4Eq,
        (Ord, true) => F64x2Eq,
        (Unord, false) => F32x4Ne,
        (Unord, true) => F64x2Ne,
    }
}
fn rmem(r: Reg32, width: u8) -> Mem {
    Mem {
        base: Some(r),
        index: None,
        scale: 1,
        disp: 0,
        width,
        segment: MemSeg::None,
    }
}
fn g(r: Reg32) -> u32 {
    r.index()
}
fn xg(r: u8) -> u32 {
    XMM_BASE + r as u32
}
fn rr(reg: Reg32, width: u8) -> RegRef {
    RegRef {
        reg,
        width,
        high: false,
    }
}
fn atomic_align(width: u8) -> u32 {
    match width {
        1 => 0,
        2 => 1,
        4 => 2,
        _ => 3,
    }
}

#[derive(Clone, Copy)]
enum CasMode {
    Neg,
    Adc,
    Sbb,
    BitSet,
    BitReset,
    BitFlip,
}

fn ma(align: u32) -> MemArg {
    MemArg {
        offset: 0,
        align,
        target: MemArgTarget::Memory(0),
        ordering: None,
    }
}
fn ma_off(offset: u64, align: u32) -> MemArg {
    MemArg {
        offset,
        ..ma(align)
    }
}
fn mask_of(width: u8) -> i32 {
    match width {
        1 => 0xff,
        2 => 0xffff,
        _ => -1,
    }
}
fn bits_of(width: u8) -> u32 {
    width as u32 * 8
}

enum Dest {
    Func(u32),
    Import(u32),
}

struct Emit<'a> {
    body: &'a mut Function,
    func_map: &'a BTreeMap<u32, usize>,
    n_imports: usize,
    helper_idx: Option<u32>,
    extern_import: Option<u32>,
    dispatch_call_idx: u32,
    dispatch_tail_idx: u32,
    config: &'a EmitConfig,
    loaded: &'a LoadedImage,
}

#[rustfmt::skip]
impl<'a> Emit<'a> {
    fn ins(&mut self, i: Instruction<'static>) { self.body.instruction(&i); }
    fn gget(&mut self, idx: u32) { ops!(self, gg!(idx)); }
    fn gset(&mut self, idx: u32) { ops!(self, gs!(idx)); }
    fn lg(&mut self, idx: u32) { ops!(self, lg!(idx)); }
    fn ls(&mut self, idx: u32) { ops!(self, ls!(idx)); }
    fn i32c(&mut self, v: i32) { ops!(self, ic!(v)); }
    fn i64c(&mut self, v: i64) { ops!(self, lc!(v)); }
    fn g2l(&mut self, gidx: u32, l: u32)  { ops!(self, gg!(gidx), ls!(l)); }
    fn l2g(&mut self, l: u32, gidx: u32)  { ops!(self, lg!(l), gs!(gidx)); }
    fn l2l(&mut self, src: u32, dst: u32)  { ops!(self, lg!(src), ls!(dst)); }
    fn sli(&mut self, l: u32, v: i32)  { ops!(self, ic!(v), ls!(l)); }
    fn clr_global(&mut self, gidx: u32)  { ops!(self, ic!(0), gs!(gidx)); }
    fn an(&mut self, v: i32)  { ops!(self, ic!(v), I32And); }
    fn add_g(&mut self, gidx: u32)  { ops!(self, gg!(gidx), I32Add); }
    fn rm(&mut self, v: Val, width: u8, l: u32) {
        seq!(self; rv(v), ms(width, l));
    }
    fn rvm(&mut self, v: Val, width: u8)  { seq!(self; rv(v), mask(width)); }
    fn rrg(&mut self, r: RegRef, width: u8, l: u32) {
        seq!(self; rg(r), ms(width, l));
    }
    fn rat(&mut self, v: Val, mask: i32, l: u32) {
        seq!(self; rv(v), an(mask), ls(l));
    }
    fn mt(&mut self, src: u32, width: u8, dst: u32) {
        seq!(self; lg(src), ms(width, dst));
    }
    fn ms(&mut self, width: u8, l: u32)  { seq!(self; mask(width), ls(l)); }
    fn pz(&mut self, l: u32, cond: bool) {
        if cond { self.lg(l); } else { self.i32c(0); }
    }
    fn rfl(&mut self, l: u32, r: RegRef)  { seq!(self; lg(l), wreg(r)); }
    fn binto(&mut self, a: u32, b: u32, op: Instruction<'static>,
              width: u8, dst: u32) {
        ops!(self, lg!(a), lg!(b), op);
        seq!(self; ms(width, dst));
    }
    fn es(&mut self, n: i32) { ops!(self, gg!(ESP), ic!(n), I32Sub, gs!(ESP)); }
    fn ea(&mut self, n: i32) { ops!(self, gg!(ESP), ic!(n), I32Add, gs!(ESP)); }
    fn tso(&mut self) {
        if self.config.tso_fences { self.ins(AtomicFence(SeqCst)); }
    }
    fn tne(&mut self, l: u32, mask: i32) {
        ops!(self, lg!(l), ic!(mask), I32And, ic!(0), I32Ne);
    }
    fn fidx(&self, fi: u32) -> u32 { self.n_imports as u32 + 1 + fi }
    fn isext(&self, target: u32) -> bool {
        self.config.extern_range.map_or(false, |r| r.contains(target))
            && self.extern_import.is_some()
    }
    fn rdest(&self, target: u32) -> Option<Dest> {
        if let Some(t) = self.loaded.plt_targets.get(&target) {
            match t {
                Target::Internal(a) => {
                    self.func_map.get(a).map(|i| Dest::Func(*i as u32))
                }
                Target::ImportFn(i) => Some(Dest::Import(*i as u32)),
                Target::ImportData(_) => None,
            }
        } else if let Some(i) = self.loaded.find_import_stub(target) {
            Some(Dest::Import(i as u32))
        } else {
            self.func_map.get(&target).map(|i| Dest::Func(*i as u32))
        }
    }
    fn hclean(&mut self, call: u32, pop: i32, tmp: u32) {
        ops!(self, gg!(ESP), Call(call), ls!(tmp));
        seq!(self; ea(pop), l2g(tmp, EAX));
    }
    fn sext64(&mut self, l: u32, width: u8) {
        seq!(self; lg(l));
        if width < 4 { self.sext(bits_of(width) as u8); }
        ops!(self, I64ExtendI32S);
    }
    fn packp(&mut self, hi: u32, lo: u32, dst: u32) {
        ops!(self, gg!(hi), I64ExtendI32U, lc!(32), I64Shl, gg!(lo),
          I64ExtendI32U, I64Or, ls!(dst));
    }
    fn addr(&mut self, m: Mem) {
        seq!(self; i32c(m.disp as i32));
        if let Some(b) = m.base { self.add_g(g(b)); }
        if let Some(i) = m.index {
            seq!(self; gget(g(i)));
            if m.scale != 1 { self.i32c(m.scale as i32); self.ins(I32Mul); }
            ops!(self, I32Add);
        }
        match m.segment {
            MemSeg::None => {}
            MemSeg::Fs => self.add_g(FS_BASE),
            MemSeg::Gs => self.add_g(GS_BASE),
        }
    }
    fn mask(&mut self, width: u8) { if width < 4 { self.an(mask_of(width)); } }
    fn sext(&mut self, bits: u8) {
        if bits < 32 {
            let sh = (32 - bits) as i32;
            ops!(self, ic!(sh), I32Shl, ic!(sh), I32ShrS);
        }
    }
    fn rg(&mut self, rr: RegRef) {
        seq!(self; gget(g(rr.reg)));
        match rr.width {
            2 => self.an(0xffff),
            1 => {
                if rr.high { ops!(self, ic!(8), I32ShrU); }
                self.an(0xff);
            }
            _ => {}
        }
    }
    fn wreg(&mut self, rr: RegRef) {
        seq!(self; ls(L_R));
        if rr.width == 4 && !rr.high {
            seq!(self; l2g(L_R, g(rr.reg)));
            return;
        }
        let idx = g(rr.reg);
        let (mask, shift) = match (rr.width, rr.high) {
            (2, _) => (0xffffu32, 0u32),
            (1, true) => (0xffu32, 8u32),
            _ => (0xffu32, 0u32),
        };
        let keep = !(mask << shift);
        ops!(self, gg!(idx), ic!(keep as i32), I32And, lg!(L_R),
          ic!(mask as i32), I32And);
        if shift > 0 { ops!(self, ic!(shift as i32), I32Shl); }
        ops!(self, I32Or, gs!(idx));
    }
    fn rv(&mut self, v: Val) {
        match v {
            Val::Reg(r) => self.rg(r),
            Val::Imm(i) => self.i32c(i as i32),
            Val::Mem(m) => {
                seq!(self; addr(m));
                let strict = self.config.strict_atomics
                    && matches!(m.width, 1 | 2 | 4);
                if strict { self.aload(m.width); }
                else { self.pload(m.width); }
            }
        }
    }
    fn pload(&mut self, width: u8) {
        self.ins(match width {
            1 => I32Load8U(ma(0)), 2 => I32Load16U(ma(0)),
            _ => I32Load(ma(0)),
        });
    }
    fn sv(&mut self, dst: Val, width: u8) {
        match dst {
            Val::Reg(r) => self.wreg(r),
            Val::Mem(m) => {
                seq!(self; ls(L_R), addr(m), lg(L_R), mask(width.min(m.width)));
                let strict = self.config.strict_atomics
                    && matches!(m.width, 1 | 2 | 4);
                if strict { self.astore(m.width); } else {
                    self.ins(match m.width {
                        1 => I32Store8(ma(0)), 2 => I32Store16(ma(0)),
                        _ => I32Store(ma(0)),
                    });
                }
                if !strict { self.tso(); }
            }
            Val::Imm(_) => self.ins(Drop),
        }
    }
    fn astore(&mut self, width: u8) {
        let a = ma(atomic_align(width));
        self.ins(match width {
            1 => I32AtomicStore8(a), 2 => I32AtomicStore16(a),
            _ => I32AtomicStore(a),
        });
    }
    fn szs(&mut self, res_local: u32, width: u8) {
        ops!(self, lg!(res_local), I32Eqz, gs!(ZF), lg!(res_local),
          ic!((1u32 << (bits_of(width) - 1)) as i32), I32And, ic!(0), I32Ne,
          gs!(SF), lg!(res_local), ic!(0xff), I32And, I32Popcnt, ic!(1), I32And,
          I32Eqz, gs!(PF));
    }
    fn slf(&mut self, width: u8) {
        seq!(self; szs(L_R, width));
        for f in [CF, OF, AF] { self.clr_global(f); }
    }
    fn asf(&mut self, width: u8, is_sub: bool,
                        write_cf: bool) {
        seq!(self; mt(L_R, width, L_R), szs(L_R, width));
        ops!(self, lg!(L_A), lg!(L_B), I32Xor, lg!(L_R), I32Xor, ic!(0x10),
          I32And, ic!(0), I32Ne, gs!(AF));
        let mask_u64 = mask_of(width) as u32 as u64 as i64;
        if write_cf {
            ops!(self, lg!(L_A), I64ExtendI32U, lg!(L_B), I64ExtendI32U);
            ops!(self, if is_sub { I64Sub } else { I64Add });
            ops!(self, lg!(L_CNT), I64ExtendI32U);
            if is_sub { ops!(self, I64Sub, lc!(0), I64LtS); }
            else { ops!(self, I64Add, lc!(mask_u64), I64GtU); }
            seq!(self; gset(CF));
        }
        seq!(self; sext64(L_A, width), sext64(L_B, width));
        ops!(self, if is_sub { I64Sub } else { I64Add });
        seq!(self; sext64(L_CNT, width));
        seq!(self; ins(if is_sub { I64Sub } else { I64Add }), ls(L_I64A));
        let bits = bits_of(width) as i64;
        let min = -(1i64 << (bits - 1));
        let max = (1i64 << (bits - 1)) - 1;
        ops!(self, lg!(L_I64A), lc!(min), I64LtS, lg!(L_I64A), lc!(max), I64GtS,
          I32Or, gs!(OF));
    }
    fn flag_not(&mut self, f: u32) { ops!(self, gg!(f), I32Eqz); }
    fn cond(&mut self, cc: Cond) {
        match cc {
            Cond::O => self.gget(OF),
            Cond::No => self.flag_not(OF),
            Cond::B => self.gget(CF),
            Cond::Ae => self.flag_not(CF),
            Cond::E => self.gget(ZF),
            Cond::Ne => self.flag_not(ZF),
            Cond::Be => ops!(self, gg!(CF), gg!(ZF), I32Or),
            Cond::A => ops!(self, gg!(CF), gg!(ZF), I32Or, I32Eqz),
            Cond::S => self.gget(SF),
            Cond::Ns => self.flag_not(SF),
            Cond::P => self.gget(PF),
            Cond::Np => self.flag_not(PF),
            Cond::L => ops!(self, gg!(SF), gg!(OF), I32Ne),
            Cond::Ge => ops!(self, gg!(SF), gg!(OF), I32Eq),
            Cond::Le => ops!(self, gg!(ZF), gg!(SF), gg!(OF), I32Ne, I32Or),
            Cond::G => ops!(self, gg!(ZF), I32Eqz, gg!(SF), gg!(OF), I32Eq,
                      I32And),
        }
    }
    fn alu(&mut self, op: AluOp, width: u8, dst: Val, src: Val,
                write: bool) {
        seq!(self; rm(dst, width, L_A), rm(src, width, L_B));
        let is_sub = matches!(op, AluOp::Sub | AluOp::Sbb);
        let cin = matches!(op, AluOp::Adc | AluOp::Sbb);
        if cin { self.g2l(CF, L_CNT); }
        else { self.sli(L_CNT, 0); }
        let alu = match op {
            AluOp::Add | AluOp::Adc => I32Add,
            AluOp::Sub | AluOp::Sbb => I32Sub,
            AluOp::And => I32And, AluOp::Or => I32Or, AluOp::Xor => I32Xor,
        };
        ops!(self, lg!(L_A), lg!(L_B));
        if cin { ops!(self, lg!(L_CNT), I32Add); }
        seq!(self; ins(alu), ms(width, L_R));
        match op {
            AluOp::And | AluOp::Or | AluOp::Xor => self.slf(width),
            _ => self.asf(width, is_sub, true),
        }
        if write { self.lg(L_R); self.sv(dst, width); }
    }
    fn push_ret(&mut self, ret: u32) {
        seq!(self; es(4));
        ops!(self, gg!(ESP),
              ic!(self.loaded.addr_base.wrapping_add(ret) as i32),
              I32Store(ma(2)));
    }
    fn import_uses_eax_arg(&self, im: u32) -> bool {
        matches!(
            self.loaded.imports.get(im as usize).map(|i| i.name.as_str()),
            Some("___tls_get_addr") | Some("__tls_get_addr")
        )
    }
    /// Emit an external call using the target already stored in local L_T.
    fn ext_call(&mut self, ret: u32) {
        let Some(ext) = self.extern_import else {
            ops!(self, Unreachable);
            return;
        };
        seq!(self; push_l(L_T), push_ret(ret), hclean(ext, 8, L_R));
    }
    fn ext_tail(&mut self, target: u32) {
        let Some(ext) = self.extern_import else {
            ops!(self, Unreachable);
            return;
        };
        // Tail call: insert hidden target between ret and arg0.
        ops!(self, gg!(ESP), I32Load(ma(2)), ls!(L_R));
        seq!(self; es(4));
        ops!(self, gg!(ESP), lg!(L_R), I32Store(ma(2)), gg!(ESP),
          ic!(target as i32), I32Store(ma_off(4, 2)));
        seq!(self; hclean(ext, 8, L_R));
    }
    fn call_dest(&mut self, target: u32, ret: u32) -> bool {
        if self.isext(target) {
            seq!(self; sli(L_T, target as i32), ext_call(ret));
            return true;
        }
        let Some(d) = self.rdest(target) else {
            return false;
        };
        let eax_arg = matches!(d, Dest::Import(im)
            if self.import_uses_eax_arg(im));
        if eax_arg {
            seq!(self; g2l(EAX, L_T), es(4));
            ops!(self, gg!(ESP), lg!(L_T), I32Store(ma(2)));
        }
        seq!(self; push_ret(ret));
        match d {
            Dest::Func(fi) => self.ins(Call(self.fidx(fi))),
            Dest::Import(im) => {
                let pop = if self.import_uses_eax_arg(im) { 8 } else { 4 };
                seq!(self; hclean(im, pop, L_T));
            }
        }
        true
    }
    fn tail_call(&mut self, target: u32) {
        if self.isext(target) {
            seq!(self; ext_tail(target), ins(Return));
            return;
        }
        let handled = match self.rdest(target) {
            Some(Dest::Func(fi)) => {
                ops!(self, Call(self.fidx(fi)));
                true
            }
            Some(Dest::Import(im)) => {
                seq!(self; hclean(im, 4, L_T));
                true
            }
            None => false,
        };
        ops!(self, if handled { Return } else { Unreachable });
    }
    fn ind_call(&mut self, target: Val, ret: u32) {
        let ret_abs = self.loaded.addr_base.wrapping_add(ret) as i32;
        seq!(self; rv(target), i32c(ret_abs));
        self.ins(Call(self.dispatch_call_idx));
    }
    fn xget(&mut self, r: u8) { self.gget(xg(r)); }
    fn xset(&mut self, r: u8) { self.gset(xg(r)); }
    fn xval(&mut self, v: SseVal, width: u8) {
        match v {
            SseVal::Xmm(r) => self.xget(r),
            SseVal::Mem(m) => {
                seq!(self; addr(m));
                self.ins(match width {
                    4 => V128Load32Zero(ma(0)),
                    8 => V128Load64Zero(ma(0)),
                    _ => V128Load(ma(4)),
                });
            }
        }
    }
    fn sfloat(&mut self, v: SseVal, double: bool) {
        match v {
            SseVal::Xmm(r) => {
                seq!(self; xget(r));
                self.ins(if double { F64x2ExtractLane(0) }
                         else { F32x4ExtractLane(0) });
            }
            SseVal::Mem(m) => {
                seq!(self; addr(m));
                self.ins(if double { F64Load(ma(3)) }
                         else { F32Load(ma(2)) });
            }
        }
    }
    fn preint(&mut self, l: u32, double: bool) {
        seq!(self; lg(l));
        self.ins(if double { F64ReinterpretI64 }
                 else { F32ReinterpretI32 });
    }
    fn abit(&mut self, mode: CasMode) {
        match mode {
            CasMode::BitSet => ops!(self, lg!(L_SRC), I32Or),
            CasMode::BitReset =>
                ops!(self, lg!(L_SRC), ic!(-1), I32Xor, I32And),
            _ => ops!(self, lg!(L_SRC), I32Xor),
        }
    }

    fn xop(&mut self, dst: u8, src: SseVal, op: Instruction<'static>) {
        seq!(self; xget(dst), xval(src, 16), ins(op), xset(dst));
    }

    fn sse(&mut self, op: SseOp) {
        match op {
            SseOp::Mov { dst, src, scalar, zero_upper } => match (dst, src) {
                    (SseVal::Xmm(d), SseVal::Xmm(s)) => {
                        match scalar {
                            Some(sw) if zero_upper && sw == 8 => {
                                seq!(self; ins(V128Const(0)), xget(s));
                                ops!(self, I64x2ExtractLane(0),
                                  I64x2ReplaceLane(0));
                            }
                            Some(4) => {
                                ops!(self, gg!(xg(d)), gg!(xg(s)),
                                  F32x4ExtractLane(0), F32x4ReplaceLane(0));
                            }
                            Some(_) => {
                                ops!(self, gg!(xg(d)), gg!(xg(s)),
                                  I64x2ExtractLane(0), I64x2ReplaceLane(0));
                            }
                            None => self.xget(s),
                        }
                        seq!(self; xset(d));
                    }
                    (SseVal::Xmm(d), SseVal::Mem(m)) => {
                        seq!(self; xval(SseVal::Mem(m), scalar.unwrap_or(16)));
                        seq!(self; xset(d));
                    }
                    (SseVal::Mem(m), SseVal::Xmm(s)) => {
                        seq!(self; addr(m));
                        match scalar {
                            Some(4) => {
                                ops!(self, gg!(xg(s)), F32x4ExtractLane(0),
                                  F32Store(ma(2)));
                            }
                            Some(8) => {
                                ops!(self, gg!(xg(s)), F64x2ExtractLane(0),
                                  F64Store(ma(3)));
                            }
                            _ => ops!(self, gg!(xg(s)), V128Store(ma(4))),
                        }
                        seq!(self; tso());
                    }
                    (SseVal::Mem(_), SseVal::Mem(_)) => self.ins(Unreachable),
                },
            SseOp::Logic { kind, dst, src } => {
                if matches!(kind, SseLogicKind::AndNot) {
                    seq!(self; xval(src, 16), xget(dst));
                    seq!(self; ins(V128AndNot), xset(dst));
                } else {
                    let op = match kind {
                        SseLogicKind::And => V128And,
                        SseLogicKind::Or => V128Or,
                        _ => V128Xor,
                    };
                    seq!(self; xop(dst, src, op));
                }
            }
            SseOp::Bin { kind, dst, src, scalar, double } => {
                if scalar.unwrap_or(0) == 0 {
                    if kind == SseBinKind::Sqrt { self.xval(src, 16); }
                    else {
                        seq!(self; xget(dst), xval(src, 16));
                    }
                    ops!(self, fp_vec(kind, double));
                    seq!(self; xset(dst));
                } else {
                    seq!(self; xget(dst));
                    if kind != SseBinKind::Sqrt {
                        seq!(self; xget(dst));
                        self.ins(if double { F64x2ExtractLane(0) }
                                 else { F32x4ExtractLane(0) });
                    }
                    seq!(self; sfloat(src, double));
                    ops!(self, fp_scalar(kind, double));
                    self.ins(if double { F64x2ReplaceLane(0) }
                             else { F32x4ReplaceLane(0) });
                    seq!(self; xset(dst));
                }
            }
            SseOp::Recip { dst, src, scalar, rsqrt } => {
                if scalar {
                    seq!(self; xget(dst));
                    ops!(self, ic!(0x3f800000), F32ReinterpretI32);
                    seq!(self; sfloat(src, false));
                    if rsqrt { self.ins(F32Sqrt); }
                    ops!(self, F32Div, F32x4ReplaceLane(0));
                } else {
                    ops!(self, V128Const(0x3f8000003f8000003f8000003f800000));
                    seq!(self; xval(src, 16));
                    if rsqrt { self.ins(F32x4Sqrt); }
                    ops!(self, F32x4Div);
                }
                seq!(self; xset(dst));
            }
            SseOp::Int { kind, lane, dst, src } => {
                use SseIntKind::*;
                let ins = match (kind, lane) {
                    (Add, 8) => I8x16Add, (Add, 16) => I16x8Add,
                    (Add, 32) => I32x4Add, (Add, 64) => I64x2Add,
                    (Sub, 8) => I8x16Sub, (Sub, 16) => I16x8Sub,
                    (Sub, 32) => I32x4Sub, (Sub, 64) => I64x2Sub,
                    (Mul, 16) => I16x8Mul, (Mul, 32) => I32x4Mul,
                    (Mul, 64) => I64x2Mul,
                    (Eq, 8) => I8x16Eq, (Eq, 16) => I16x8Eq,
                    (Eq, 32) => I32x4Eq, (Eq, 64) => I64x2Eq,
                    (Gt, 8) => I8x16GtS, (Gt, 16) => I16x8GtS,
                    (Gt, 32) => I32x4GtS, (Gt, 64) => I64x2GtS,
                    (AddSatS, 8) => I8x16AddSatS,
                    (AddSatS, 16) => I16x8AddSatS,
                    (AddSatU, 8) => I8x16AddSatU,
                    (AddSatU, 16) => I16x8AddSatU,
                    (SubSatS, 8) => I8x16SubSatS,
                    (SubSatS, 16) => I16x8SubSatS,
                    (SubSatU, 8) => I8x16SubSatU,
                    (SubSatU, 16) => I16x8SubSatU,
                    _ => Unreachable,
                };
                seq!(self; xop(dst, src, ins));
            }
            SseOp::Shift { lane, left, arithmetic, dst, imm } => {
                let ins = match (lane, left, arithmetic) {
                    (8, true, _) => I8x16Shl, (8, false, true) => I8x16ShrS,
                    (8, false, false) => I8x16ShrU,
                    (16, true, _) => I16x8Shl,
                    (16, false, true) => I16x8ShrS,
                    (16, false, false) => I16x8ShrU,
                    (32, true, _) => I32x4Shl,
                    (32, false, true) => I32x4ShrS,
                    (32, false, false) => I32x4ShrU,
                    (64, true, _) => I64x2Shl,
                    (64, false, true) => I64x2ShrS,
                    _ => I64x2ShrU,
                };
                ops!(self, gg!(xg(dst)), ic!(imm as i32), ins, gs!(xg(dst)));
            }
            SseOp::ByteShift { left, dst, imm } => {
                let imm = imm as usize;
                let mask: [u8; 16] = std::array::from_fn(|i| {
                    if left {
                        if i >= imm { (i - imm) as u8 } else { 16 }
                    } else if i + imm < 16 { (i + imm) as u8 } else { 16 }
                });
                seq!(self; xget(dst));
                ops!(self, V128Const(0), I8x16Shuffle(mask), gs!(xg(dst)));
            }
            SseOp::Cmp { kind, dst, src, scalar, double } => {
                use SseCmpKind::*;
                let w = scalar.unwrap_or(16);
                match kind {
                    Eq | Lt | Le | Ne | Nlt | Nle => {
                        let op = cmpop(kind, double);
                        seq!(self; xget(dst), xval(src, w), ins(op));
                        if matches!(kind, Nlt | Nle) {
                            ops!(self, V128Not);
                        }
                    }
                    Ord | Unord => {
                        let op = cmpop(kind, double);
                        seq!(self; xget(dst), xget(dst), ins(op.clone()),
                            xval(src, w), xval(src, w), ins(op));
                        ops!(self, if matches!(kind, Ord) {
                            V128And
                        } else {
                            V128Or
                        });
                    }
                }
                if scalar.is_some() {
                    let m: i128 = if double {
                        0xFFFF_FFFF_FFFF_FFFFu128 as i128
                    } else {
                        0xFFFF_FFFFu128 as i128
                    };
                    seq!(self; xget(dst));
                    ops!(self, V128Const(m), V128Bitselect);
                }
                seq!(self; xset(dst));
            }
            SseOp::Cvt { kind, dst, src } => {
                use SseCvtKind::*;
                match kind {
                    F32ToF64 => {
                        seq!(self; xget(dst), sfloat(src, false));
                        ops!(self, F64PromoteF32, F64x2ReplaceLane(0));
                    }
                    F64ToF32 => {
                        seq!(self; xget(dst), sfloat(src, true));
                        ops!(self, F32DemoteF64, F32x4ReplaceLane(0));
                    }
                    I32x4ToF32x4 => {
                        seq!(self; xval(src, 16), ins(F32x4ConvertI32x4S));
                    }
                    I32x4ToF64x2 => {
                        seq!(self; xval(src, 8), ins(F64x2ConvertLowI32x4S));
                    }
                    F32x4ToI32x4Trunc => {
                        seq!(self; xval(src, 16), ins(I32x4TruncSatF32x4S));
                    }
                    F64x2ToI32x4Trunc => {
                        seq!(self; xval(src, 16),
                            ins(I32x4TruncSatF64x2SZero));
                    }
                    _ => self.ins(Unreachable),
                }
                seq!(self; xset(dst));
            }
            SseOp::CvtGpr { kind, dst, src } => {
                let f = kind == SseCvtKind::I32ToF32;
                seq!(self; xget(dst), rv(src));
                ops!(self, if f { F32ConvertI32S } else { F64ConvertI32S });
                self.ins(if f { F32x4ReplaceLane(0) }
                         else { F64x2ReplaceLane(0) });
                seq!(self; xset(dst));
            }
            SseOp::CvtToGpr { kind, dst, src } => {
                let f = matches!(kind,
                    SseCvtKind::F32ToI32Trunc | SseCvtKind::F32ToI32Round);
                seq!(self; sfloat(src, !f));
                if matches!(kind,
                    SseCvtKind::F32ToI32Round | SseCvtKind::F64ToI32Round) {
                    ops!(self, if f { F32Nearest } else { F64Nearest });
                }
                ops!(self, if f { I32TruncSatF32S } else { I32TruncSatF64S });
                seq!(self; wreg(dst));
            }
            SseOp::Movd { to_xmm, width, xmm, other } => if to_xmm {
                    ops!(self, V128Const(0));
                    match other {
                        Val::Reg(r) => {
                            seq!(self; rg(r));
                            if width == 8 { self.ins(I64ExtendI32U); }
                        }
                        Val::Imm(i) => {
                            if width == 8 { self.i64c(i as i32 as i64); }
                            else { self.i32c(i as i32); }
                        }
                        Val::Mem(m) => {
                            seq!(self; addr(m));
                            self.ins(if width == 8 { I64Load(ma(3)) }
                                     else { I32Load(ma(2)) });
                        }
                    }
                    self.ins(if width == 8 { I64x2ReplaceLane(0) }
                             else { I32x4ReplaceLane(0) });
                    seq!(self; xset(xmm));
                } else {
                    seq!(self; xget(xmm));
                    if width == 8 {
                        ops!(self, I64x2ExtractLane(0));
                        match other {
                            Val::Mem(m) => {
                                seq!(self; ls(L_I64A), addr(m));
                                ops!(self, lg!(L_I64A), I64Store(ma(3)));
                                seq!(self; tso());
                            }
                            Val::Reg(r) => {
                                seq!(self; ins(I32WrapI64), wreg(r));
                            }
                            Val::Imm(_) => self.ins(Drop),
                        }
                    } else {
                        seq!(self; ins(I32x4ExtractLane(0)), sv(other, 4));
                    }
                },
            SseOp::Ucomi { double, a, b } => {
                for f in [OF, SF, AF] { self.clr_global(f); }
                let (la, lb) =
                    if double { (L_I64A, L_I64B) } else { (L_A, L_B) };
                for (v, dst) in [(a, la), (b, lb)] {
                    seq!(self; sfloat(v, double));
                    self.ins(if double { I64ReinterpretF64 }
                             else { I32ReinterpretF32 });
                    seq!(self; ls(dst));
                }
                for l in [la, lb] {
                    seq!(self; preint(l, double), preint(l, double));
                    ops!(self, if double { F64Ne } else { F32Ne });
                }
                ops!(self, I32Or, ls!(L_T));
                for (op, dst) in [
                    (if double { F64Eq } else { F32Eq }, L_R),
                    (if double { F64Lt } else { F32Lt }, L_CNT),
                ] {
                    seq!(self; preint(la, double), preint(lb, double));
                    seq!(self; ins(op), ls(dst));
                }
                seq!(self; l2g(L_T, PF));
                ops!(self, lg!(L_T), lg!(L_R), I32Or, gs!(ZF), lg!(L_T),
                  lg!(L_CNT), I32Or, gs!(CF));
            }
            SseOp::Movmsk { double, dst, src } => {
                ops!(self, gg!(xg(src)),
                  if double { I64x2Bitmask } else { I32x4Bitmask });
                seq!(self; wreg(dst));
            }
            SseOp::Shuffle { mask, dst, src } => {
                seq!(self; xget(dst), xval(src, 16));
                ops!(self, I8x16Shuffle(mask), gs!(xg(dst)));
            }
            SseOp::MovLane { high, load, xmm, mem } => {
                let lane = if high { 1 } else { 0 };
                if load {
                    seq!(self; xget(xmm), addr(mem));
                    ops!(self, I64Load(ma(3)), I64x2ReplaceLane(lane),
                      gs!(xg(xmm)));
                } else {
                    seq!(self; addr(mem));
                    ops!(self, gg!(xg(xmm)), I64x2ExtractLane(lane),
                      I64Store(ma(3)));
                    seq!(self; tso());
                }
            }
        }
    }

    fn uchk(&mut self, width: u8) {
        ops!(self, lg!(L_ADDR), ic!(width as i32 - 1), I32And, ife!());
    }

    fn unalign_h(&mut self, op: i32, width: u8) {
        ops!(self, ic!(op), ic!(width as i32), lg!(L_ADDR), lg!(L_R));
        let b = width == 8;
        seq!(self; pz(L_T, b), lg(L_A), pz(L_B, b));
        match self.helper_idx {
            Some(h) => self.ins(Call(h)),
            None => self.ins(Unreachable),
        }
    }

    fn rmw_ins(&mut self, kind: AtomicKind, width: u8) {
        let a = ma(atomic_align(width));
        let ins = rmw_table!(kind, width, a;
            Add => I32AtomicRmw8AddU I32AtomicRmw16AddU I32AtomicRmwAdd,
            Or => I32AtomicRmw8OrU I32AtomicRmw16OrU I32AtomicRmwOr,
            And => I32AtomicRmw8AndU I32AtomicRmw16AndU I32AtomicRmwAnd,
            Sub => I32AtomicRmw8SubU I32AtomicRmw16SubU I32AtomicRmwSub,
            Xor => I32AtomicRmw8XorU I32AtomicRmw16XorU I32AtomicRmwXor,
            Xchg => I32AtomicRmw8XchgU I32AtomicRmw16XchgU
                I32AtomicRmwXchg,
        );
        ops!(self, ins);
    }

    fn aload(&mut self, width: u8) {
        let a = ma(atomic_align(width));
        self.ins(match width {
            1 => I32AtomicLoad8U(a),
            2 => I32AtomicLoad16U(a),
            _ => I32AtomicLoad(a),
        });
    }

    fn cmpx(&mut self, width: u8) {
        let a = ma(atomic_align(width));
        self.ins(match width {
            1 => I32AtomicRmw8CmpxchgU(a),
            2 => I32AtomicRmw16CmpxchgU(a),
            _ => I32AtomicRmwCmpxchg(a),
        });
    }

    fn rmw_old(&mut self, kind: AtomicKind, width: u8, op_id: i32) {
        seq!(self; uchk(width), l2l(L_SRC, L_R), unalign_h(op_id, width));
        ops!(self, I32WrapI64, ls!(L_OLD), Else, lg!(L_ADDR), lg!(L_SRC));
        seq!(self; rmw_ins(kind, width));
        ops!(self, ls!(L_OLD), End);
    }

    fn load_old(&mut self, width: u8) {
        seq!(self; uchk(width), sli(L_R, 0), sli(L_A, 0), unalign_h(8, width));
        ops!(self, I32WrapI64, ls!(L_OLD), Else, lg!(L_ADDR));
        seq!(self; aload(width));
        ops!(self, ls!(L_OLD), End);
    }

    fn cmpx_old(&mut self, width: u8) {
        seq!(self; uchk(width), unalign_h(7, width));
        ops!(self, I32WrapI64, ls!(L_OLD), Else, lg!(L_ADDR), lg!(L_A),
          lg!(L_R));
        seq!(self; cmpx(width));
        ops!(self, ls!(L_OLD), End);
    }

    fn cas_loop(&mut self, width: u8, mode: CasMode) {
        ops!(self, be!(), le!());
        seq!(self; load_old(width));
        match mode {
            CasMode::Neg => ops!(self, ic!(0), lg!(L_OLD), I32Sub),
            CasMode::Adc | CasMode::Sbb => {
                let is_adc = matches!(mode, CasMode::Adc);
                ops!(self, lg!(L_OLD), lg!(L_SRC));
                ops!(self, if is_adc { I32Add } else { I32Sub });
                seq!(self; lg(L_CIN));
                ops!(self, if is_adc { I32Add } else { I32Sub });
            }
            _ => seq!(self; lg(L_OLD), abit(mode)),
        }
        seq!(self; ms(width, L_R), l2l(L_OLD, L_A), cmpx_old(width));
        ops!(self, lg!(L_OLD), lg!(L_A), I32Eq, BrIf(1), Br(0), End, End);
    }

    fn aflags(&mut self, kind: AtomicKind, width: u8) {
        use AtomicKind::*;
        seq!(self; l2l(L_OLD, L_A));
        if matches!(kind, Inc | Dec) {
            seq!(self; sli(L_B, 1));
        } else {
            seq!(self; l2l(L_SRC, L_B));
        }
        let op = match kind {
            Add | Xadd | Inc => Some(I32Add), Sub | Dec => Some(I32Sub),
            And => Some(I32And), Or => Some(I32Or), Xor => Some(I32Xor),
            _ => None,
        };
        ops!(self, lg!(L_A), lg!(L_B));
        if let Some(op) = op { self.ins(op); }
        seq!(self; ms(width, L_R));
        match kind {
            And | Or | Xor => self.slf(width),
            Inc | Dec => {
                seq!(self; sli(L_CNT, 0), asf(width, kind == Dec, false));
            }
            _ => seq!(self; sli(L_CNT, 0), asf(width, kind == Sub, true)),
        }
    }

    fn reg_atomic(&mut self, kind: AtomicKind, width: u8,
                       dst: RegRef, src: Val) {
        use AtomicKind::*;
        match kind {
            Xadd => {
                seq!(self; rrg(dst, width, L_OLD), rm(src, width, L_SRC));
                seq!(self; l2l(L_OLD, L_A), l2l(L_SRC, L_B), sli(L_CNT, 0));
                seq!(self; binto(L_A, L_B, I32Add, width, L_R));
                seq!(self; asf(width, false, true), rfl(L_R, dst));
                if let Val::Reg(r) = src  { self.rfl(L_OLD, r); }
            }
            Cmpxchg => {
                let acc = rr(Reg32::Eax, width);
                seq!(self; rrg(acc, width, L_A), rrg(dst, width, L_B));
                seq!(self; binto(L_A, L_B, I32Sub, width, L_R));
                seq!(self; sli(L_CNT, 0));
                seq!(self; asf(width, true, true), gget(ZF));
                ops!(self, ife!());
                seq!(self; rvm(src, width), wreg(dst));
                seq!(self; ins(Else), rfl(L_B, acc), ins(End));
            }
            Bt | Bts | Btr | Btc => {
                seq!(self; rat(src, (bits_of(width) - 1) as i32, L_CNT));
                seq!(self; rrg(dst, width, L_A));
                ops!(self, lg!(L_A), lg!(L_CNT), I32ShrU, ic!(1), I32And,
                  gs!(CF));
                if !matches!(kind, Bt) {
                    ops!(self, ic!(1), lg!(L_CNT), I32Shl, ls!(L_SRC),
                      lg!(L_A));
                    let mode = match kind {
                        Bts => CasMode::BitSet,
                        Btr => CasMode::BitReset,
                        _ => CasMode::BitFlip,
                    };
                    seq!(self; abit(mode), mask(width), wreg(dst));
                }
            }
            _ => self.ins(Unreachable),
        }
    }

    fn atomic(&mut self, a: &AtomicData) {
        use AtomicKind::*;
        match a.kind {
            Cmpxchg8b => {
                seq!(self; addr(a.mem), ls(L_ADDR));
                seq!(self; packp(EDX, EAX, L_I64A), packp(ECX, EBX, L_I64B));
                ops!(self, gg!(EBX), ls!(L_R), gg!(ECX), ls!(L_T), gg!(EAX),
                  ls!(L_A), gg!(EDX), ls!(L_B));
                seq!(self; uchk(8), unalign_h(7, 8), ls(L_I64C));
                ops!(self, Else, lg!(L_ADDR), lg!(L_I64A), lg!(L_I64B),
                  I64AtomicRmwCmpxchg(ma(3)), ls!(L_I64C), End);
                ops!(self, lg!(L_I64C), lg!(L_I64A), I64Eq, gs!(ZF));
                ops!(self, lg!(L_I64C), I32WrapI64, gs!(EAX));
                ops!(self, lg!(L_I64C), lc!(32), I64ShrU, I32WrapI64, gs!(EDX));
            }
            Cmpxchg => {
                let width = a.width;
                seq!(self; addr(a.mem), ls(L_ADDR));
                self.rm(
                    a.src.unwrap_or(Val::Imm(0)), width, L_SRC);
                let w = match width { 1 => 1, 2 => 2, _ => 4 };
                let acc = rr(Reg32::Eax, w);
                seq!(self; rrg(acc, width, L_A), mt(L_SRC, width, L_R));
                seq!(self; cmpx_old(width), l2l(L_OLD, L_B));
                seq!(self; binto(L_A, L_B, I32Sub, width, L_R));
                seq!(self; sli(L_CNT, 0));
                seq!(self; asf(width, true, true), rfl(L_OLD, acc));
            }
            Bt | Bts | Btr | Btc => {
                let width = a.width;
                seq!(self; addr(a.mem), ls(L_ADDR));
                let bit_operand = a.src.unwrap_or(Val::Imm(0));
                let mut reg_bit = false;
                match bit_operand {
                    Val::Imm(v) => self.sli(L_T, v as i32),
                    Val::Reg(r) => {
                        reg_bit = true;
                        seq!(self; rv(Val::Reg(r)));
                        if r.width < 4  { self.sext(bits_of(r.width) as u8); }
                        seq!(self; ls(L_T));
                    }
                    v => seq!(self; rv(v), ls(L_T)),
                }
                if reg_bit {
                    let shift = match width { 1 => 3, 2 => 4, _ => 5 };
                    ops!(self, lg!(L_T), ic!(shift), I32ShrS);
                    if width > 1  { ops!(self, ic!(width as i32), I32Mul); }
                    seq!(self; ls(L_CNT));
                    ops!(self, lg!(L_ADDR), lg!(L_CNT), I32Add, ls!(L_ADDR));
                }
                let bits_mask = (width as i32 * 8) - 1;
                ops!(self, lg!(L_T), ic!(bits_mask), I32And, ls!(L_CIN));
                ops!(self, ic!(1), lg!(L_CIN), I32Shl, ls!(L_SRC));
                if matches!(a.kind, Bts | Btr | Btc) {
                    let mode = match a.kind {
                        Bts => CasMode::BitSet,
                        Btr => CasMode::BitReset,
                        _ => CasMode::BitFlip,
                    };
                    seq!(self; cas_loop(width, mode));
                } else {
                    seq!(self; load_old(width));
                }
                ops!(self, lg!(L_OLD), lg!(L_CIN), I32ShrU, ic!(1), I32And,
                  gs!(CF));
            }
            Neg | Adc | Sbb => {
                seq!(self; addr(a.mem), ls(L_ADDR));
                if matches!(a.kind, Adc | Sbb) {
                    if let Some(s) = a.src  { self.rm(s, a.width, L_SRC); }
                    seq!(self; g2l(CF, L_CIN));
                }
                let mode = match a.kind {
                    Neg => CasMode::Neg, Adc => CasMode::Adc,
                    _ => CasMode::Sbb,
                };
                seq!(self; cas_loop(a.width, mode));
                match mode {
                    CasMode::Neg => {
                        seq!(self; sli(L_A, 0));
                        ops!(self, lg!(L_OLD), ls!(L_B), ic!(0), lg!(L_OLD),
                          I32Sub);
                        seq!(self; ms(a.width, L_R), sli(L_CNT, 0));
                        seq!(self; asf(a.width, true, true));
                    }
                    _ => {
                        seq!(self; l2l(L_OLD, L_A), l2l(L_SRC, L_B));
                        ops!(self, lg!(L_A), lg!(L_B));
                        let is_adc = matches!(mode, CasMode::Adc);
                        ops!(self, if is_adc { I32Add } else { I32Sub });
                        seq!(self; lg(L_CIN));
                        ops!(self, if is_adc { I32Add } else { I32Sub });
                        seq!(self; ms(a.width, L_R), l2l(L_CIN, L_CNT));
                        self.asf(
                            a.width, matches!(mode, CasMode::Sbb), true);
                    }
                }
            }
            Not => {
                seq!(self; addr(a.mem), ls(L_ADDR));
                seq!(self; sli(L_SRC, -1), rmw_old(Xor, a.width, 5));
            }
            Xchg => {
                seq!(self; addr(a.mem), ls(L_ADDR));
                if let Some(s) = a.src  { self.rm(s, a.width, L_SRC); }
                seq!(self; rmw_old(Xchg, a.width, 6));
                if let Some(r) = a.reg  { self.rfl(L_OLD, r); }
            }
            _ => {
                let width = a.width;
                seq!(self; addr(a.mem), ls(L_ADDR));
                if let Some(s) = a.src {
                    seq!(self; rv(s));
                    if !matches!(a.kind, Inc | Dec)  { self.mask(width); }
                    seq!(self; ls(L_SRC));
                } else if matches!(a.kind, Inc | Dec) {
                    seq!(self; sli(L_SRC, 1));
                }
                let (k, id) = match a.kind {
                    Or => (Or, 2), And => (And, 3),
                    Sub | Dec => (Sub, 4), Xor => (Xor, 5),
                    _ => (Add, 1),
                };
                seq!(self; rmw_old(k, width, id));
                if matches!(a.kind, Xadd) {
                    if let Some(r) = a.reg  { self.rfl(L_OLD, r); }
                }
                seq!(self; aflags(a.kind, width));
            }
        }
    }

    fn extend_s(&mut self, signed: bool) {
        self.ins(if signed {
            I64ExtendI32S
        } else {
            I64ExtendI32U
        });
    }

    fn push_regs(&mut self, regs: &[Reg32]) {
        for reg in regs {
            seq!(self; gget(g(*reg)), ls(L_R), push_l(L_R));
        }
    }

    fn df_adj(&mut self, reg: u32, w: i32) {
        ops!(self, gg!(DF), ic!(0), I32Ne, ife!());
        ops!(self, gg!(reg), ic!(w), I32Sub, gs!(reg), Else);
        ops!(self, gg!(reg), ic!(w), I32Add, gs!(reg), End);
    }
    fn string_op(&mut self, kind: StrKind, width: u8, rep: bool) {
        if rep {
            ops!(self, be!(), le!(), gg!(ECX), I32Eqz, BrIf(1));
        }
        match kind {
            StrKind::Stos => {
                let rr = rr(Reg32::Eax, width);
                seq!(self; rrg(rr, width, L_T), lg(L_T));
                self.sv(Val::Mem(rmem(Reg32::Edi, width)), width);
                self.df_adj(EDI, width as i32);
            }
            StrKind::Movs => {
                self.rv(Val::Mem(rmem(Reg32::Esi, width)));
                self.sv(Val::Mem(rmem(Reg32::Edi, width)), width);
                self.df_adj(ESI, width as i32);
                self.df_adj(EDI, width as i32);
            }
            StrKind::CmpsE | StrKind::CmpsNe => {
                let s = Val::Mem(rmem(Reg32::Esi, width));
                let d = Val::Mem(rmem(Reg32::Edi, width));
                self.alu(AluOp::Sub, width, s, d, false);
                self.df_adj(ESI, width as i32);
                self.df_adj(EDI, width as i32);
            }
        }
        if rep {
            ops!(self, gg!(ECX), ic!(1), I32Sub, gs!(ECX));
            match kind {
                StrKind::CmpsE => ops!(self, gg!(ZF), I32Eqz, BrIf(1)),
                StrKind::CmpsNe => ops!(self, gg!(ZF), BrIf(1)),
                _ => {}
            }
            ops!(self, Br(0), End, End);
        }
    }
    fn cpuid(&mut self) {
        ops!(self, gg!(EAX), I32Eqz, ife!());
        ops!(self, ic!(1), gs!(EAX), ic!(0x756e6547), gs!(EBX),
            ic!(0x49656e69), gs!(EDX), ic!(0x6c65746e), gs!(ECX), Else);
        ops!(self, gg!(EAX), ic!(1), I32Eq, ife!());
        ops!(self, ic!(0x000006f6), gs!(EAX), ic!(0x00010800), gs!(EBX),
            ic!(0x00000001), gs!(ECX), ic!(0x07808111), gs!(EDX), Else);
        ops!(self, ic!(0), gs!(EAX), ic!(0), gs!(EBX), ic!(0), gs!(ECX),
            ic!(0), gs!(EDX), End, End);
    }
    fn rdtsc(&mut self) {
        ops!(self, gg!(TSC), lc!(1), I64Add, ls!(L_I64A));
        ops!(self, lg!(L_I64A), gs!(TSC), lg!(L_I64A), I32WrapI64,
            gs!(EAX), lg!(L_I64A), lc!(32), I64ShrU, I32WrapI64,
            gs!(EDX));
    }
    fn bitscan(&mut self, width: u8, reverse: bool, dst: RegRef,
                   src: Val) {
        seq!(self; rv(src), ms(width, L_R));
        ops!(self, lg!(L_R), I32Eqz, gs!(ZF), lg!(L_R), I32Eqz, ife!());
        ops!(self, Else);
        if reverse {
            ops!(self, ic!(31), lg!(L_R), I32Clz, I32Sub, ls!(L_T));
        } else {
            ops!(self, lg!(L_R), I32Ctz, ls!(L_T));
        }
        seq!(self; lg(L_T), wreg(dst));
        ops!(self, End);
    }
    fn double_shift(&mut self, width: u8, left: bool, dst: Val,
                    src: RegRef, count: Val) {
        let bits = width as i32 * 8;
        seq!(self; rv(count));
        self.an(bits - 1);
        seq!(self; ls(L_CNT), rm(dst, width, L_A));
        self.rm(Val::Reg(src), width, L_B);
        ops!(self, lg!(L_CNT), ife!());
        if left {
            ops!(self, lg!(L_A), I64ExtendI32U, lc!(bits as i64), I64Shl,
                lg!(L_B), I64ExtendI32U, I64Or, lg!(L_CNT),
                I64ExtendI32U, I64Shl, lc!(bits as i64), I64ShrU);
        } else {
            ops!(self, lg!(L_B), I64ExtendI32U, lc!(bits as i64), I64Shl,
                lg!(L_A), I64ExtendI32U, I64Or, lg!(L_CNT),
                I64ExtendI32U, I64ShrU);
        }
        ops!(self, I32WrapI64);
        seq!(self; ms(width, L_R), lg(L_R), sv(dst, width));
        seq!(self; szs(L_R, width), clr_global(AF));
        if left {
            ops!(self, lg!(L_A), ic!(bits), lg!(L_CNT), I32Sub,
                I32ShrU);
        } else {
            ops!(self, lg!(L_A), lg!(L_CNT), ic!(1), I32Sub, I32ShrU);
        }
        ops!(self, ic!(1), I32And, gs!(CF));
        ops!(self, lg!(L_CNT), ic!(1), I32Eq, ife!());
        let sign = (1u32 << (bits - 1)) as i32;
        seq!(self; tne(L_R, sign));
        if left {
            ops!(self, gg!(CF), I32Xor, gs!(OF));
        } else {
            seq!(self; tne(L_A, sign));
            ops!(self, I32Xor, gs!(OF));
        }
        ops!(self, End, End);
    }
    fn xr(&mut self) {
        ops!(self, gg!(X87_BASE + 7), ls!(LX));
        for i in 0..7u32 {
            ops!(self, lg!(LX), gg!(X87_BASE + i), lg!(L_T),
                ic!(i as i32), I32Ne, Select, ls!(LX));
        }
    }
    fn xw(&mut self) {
        for i in 0..8u32 {
            ops!(self, lg!(L_T), ic!(i as i32), I32Eq, ife!());
            ops!(self, lg!(LX), gs!(X87_BASE + i), End);
        }
    }
    fn xslot(&mut self, idx: i32) {
        ops!(self, gg!(X87_TOP));
        if idx != 0 {
            ops!(self, ic!(idx), I32Add);
        }
        ops!(self, ic!(7), I32And, ls!(L_T));
    }
    fn xread(&mut self, idx: i32) {
        self.xslot(idx);
        self.xr();
    }
    fn xwrite(&mut self, idx: i32) {
        self.xslot(idx);
        self.xw();
    }
    fn xpush(&mut self) {
        ops!(self, gg!(X87_TOP), ic!(7), I32Add, ic!(7), I32And,
            gs!(X87_TOP));
        self.xwrite(0);
    }
    fn xpop(&mut self) {
        ops!(self, gg!(X87_TOP), ic!(1), I32Add, ic!(7), I32And,
            gs!(X87_TOP));
    }
    fn xld_float(&mut self, mem: Mem) {
        self.addr(mem);
        if mem.width == 4 {
            ops!(self, F32Load(ma(2)), F64PromoteF32);
        } else {
            ops!(self, F64Load(ma(3)));
        }
    }
    fn xld_int(&mut self, mem: Mem) {
        self.addr(mem);
        match mem.width {
            2 => ops!(self, I32Load16S(ma(0)), F64ConvertI32S),
            4 => ops!(self, I32Load(ma(2)), F64ConvertI32S),
            _ => ops!(self, I64Load(ma(3)), F64ConvertI64S),
        }
    }
    fn xbin(&mut self, kind: X87Bin) {
        use X87Bin::*;
        let rev = matches!(kind, Subr | Divr);
        if rev {
            ops!(self, lg!(LX), lg!(LY));
        } else {
            ops!(self, lg!(LY), lg!(LX));
        }
        let op = match kind {
            Add => F64Add, Sub | Subr => F64Sub, Mul => F64Mul,
            Div | Divr => F64Div,
        };
        ops!(self, op, ls!(LX));
    }
    fn x87(&mut self, x: &X87Op) {
        use X87Op::*;
        match x {
            FldMem { mem } => {
                self.xld_float(*mem);
                seq!(self; ls(LX));
                self.xpush();
            }
            FldReg(idx) => {
                self.xread(*idx as i32);
                self.xpush();
            }
            FldConst(v) => {
                ops!(self, F64Const(Ieee64::from(*v as f64)), ls!(LX));
                self.xpush();
            }
            Fild { mem } => {
                self.xld_int(*mem);
                seq!(self; ls(LX));
                self.xpush();
            }
            FstMem { mem, pop } => {
                self.xread(0);
                self.addr(*mem);
                seq!(self; lg(LX));
                if mem.width == 4 {
                    ops!(self, F32DemoteF64, F32Store(ma(2)));
                } else {
                    ops!(self, F64Store(ma(3)));
                }
                self.tso();
                if *pop {
                    self.xpop();
                }
            }
            FstReg { idx, pop } => {
                self.xread(0);
                self.xwrite(*idx as i32);
                if *pop {
                    self.xpop();
                }
            }
            Fist { mem, pop, trunc } => {
                self.xread(0);
                self.addr(*mem);
                seq!(self; lg(LX));
                if !*trunc {
                    ops!(self, F64Nearest);
                }
                match mem.width {
                    2 => ops!(self, I32TruncSatF64S, I32Store16(ma(0))),
                    4 => ops!(self, I32TruncSatF64S, I32Store(ma(2))),
                    _ => ops!(self, I64TruncSatF64S, I64Store(ma(3))),
                }
                self.tso();
                if *pop {
                    self.xpop();
                }
            }
            BinMem { kind, mem } => {
                self.xread(0);
                self.l2l(LX, LY);
                self.xld_float(*mem);
                seq!(self; ls(LX));
                self.xbin(*kind);
                self.xwrite(0);
            }
            BinReg { kind, dst, src, pop } => {
                self.xread(*dst as i32);
                self.l2l(LX, LY);
                self.xread(*src as i32);
                self.xbin(*kind);
                self.xwrite(*dst as i32);
                if *pop {
                    self.xpop();
                }
            }
            Chs => {
                self.xread(0);
                seq!(self; lg(LX));
                ops!(self, F64Neg, ls!(LX));
                self.xwrite(0);
            }
            Abs => {
                self.xread(0);
                seq!(self; lg(LX));
                ops!(self, F64Abs, ls!(LX));
                self.xwrite(0);
            }
            Sqrt => {
                self.xread(0);
                seq!(self; lg(LX));
                ops!(self, F64Sqrt, ls!(LX));
                self.xwrite(0);
            }
            Fxch(idx) => {
                self.xread(0);
                self.l2l(LX, LY);
                self.xread(*idx as i32);
                self.xwrite(0);
                self.l2l(LY, LX);
                self.xwrite(*idx as i32);
            }
            Fcomi { idx, pop } => {
                for f in [OF, SF, AF] {
                    self.clr_global(f);
                }
                self.xread(0);
                self.l2l(LX, LY);
                self.xread(*idx as i32);
                ops!(self, lg!(LY), lg!(LY), F64Ne, lg!(LX), lg!(LX),
                    F64Ne, I32Or, ls!(L_T));
                ops!(self, lg!(LY), lg!(LX), F64Eq, ls!(L_R));
                ops!(self, lg!(LY), lg!(LX), F64Lt, ls!(L_CNT));
                ops!(self, lg!(L_T), gs!(PF), lg!(L_T), lg!(L_R),
                    I32Or, gs!(ZF), lg!(L_T), lg!(L_CNT), I32Or,
                    gs!(CF));
                if *pop {
                    self.xpop();
                }
            }
        }
    }
    fn emit_op(&mut self, op: &Op) {
        match op {
            Op::Mov { width, dst, src } => {
                seq!(self; rv(*src), sv(*dst, *width));
            }
            Op::MovExt { width, dst, src, src_width, signed } => {
                seq!(self; rv(*src));
                if *width < 4  { self.mask(*width); }
                if *signed  { self.sext((*src_width * 8) as u8); }
                seq!(self; sv(*dst, *width));
            }
            Op::Lea { width, dst, addr } => {
                let mut m = *addr;
                m.width = 4;
                seq!(self; addr(m), sv(Val::Reg(rr(dst.reg, *width)), *width));
            }
            Op::Alu { width, op, dst, src, write } => {
                seq!(self; alu(*op, *width, *dst, *src, *write));
            }
            Op::IncDec { width, dst, inc } => {
                seq!(self; rv(*dst), mask(*width), ls(L_A), sli(L_B, 1));
                seq!(self; sli(L_CNT, 0));
                ops!(self, lg!(L_A), ic!(1));
                ops!(self, if *inc { I32Add } else { I32Sub });
                seq!(self; mask(*width), ls(L_R), asf(*width, !*inc, false));
                seq!(self; lg(L_R), sv(*dst, *width));
            }
            Op::Unary { width, op, dst } => match op {
                UnaryOp::Neg => {
                    self.alu(
                        AluOp::Sub, *width, Val::Imm(0), *dst, false);
                    seq!(self; lg(L_R), sv(*dst, *width));
                }
                UnaryOp::Not => {
                    seq!(self; rv(*dst));
                    ops!(self, ic!(-1), I32Xor);
                    seq!(self; sv(*dst, *width));
                }
            },
            Op::Shift { width, op, dst, count } => {
                seq!(self; shf(*width, *op, *dst, *count));
            }
            Op::Mul { width, signed, src } => self.mul(*width, *signed, *src),
            Op::Imul { width, dst, a, b } => {
                let bv = b.unwrap_or(*a);
                for (v, dst_l) in [(*a, L_I64A), (bv, L_I64B)] {
                    seq!(self; rv(v), mask(*width));
                    if *width < 4  { self.sext(bits_of(*width) as u8); }
                    ops!(self, I64ExtendI32S, ls!(dst_l));
                }
                ops!(self, lg!(L_I64A), lg!(L_I64B), I64Mul, ls!(L_I64A),
                  lg!(L_I64A), I32WrapI64);
                seq!(self; mask(*width), ls(L_R));
                seq!(self; lg(L_R), sv(Val::Reg(*dst), *width));
                let shift = if *width == 4 { 32 } else { bits_of(*width) };
                ops!(self, lg!(L_I64A), lc!(shift as i64), I64ShrS);
                seq!(self; lg(L_R));
                if *width < 4  { self.sext(bits_of(*width) as u8); }
                ops!(self, I64ExtendI32S, I64Ne, gs!(CF), gg!(CF), gs!(OF));
                seq!(self; szs(L_R, *width));
            }
            Op::Div { width, signed, src } => self.div(*width, *signed, *src),
            Op::Xchg { width, a, b } => {
                seq!(self; rv(*a), mask(*width), ls(L_A));
                seq!(self; rv(*b), mask(*width), ls(L_B));
                seq!(self; lg(L_B), sv(*a, *width), lg(L_A), sv(*b, *width));
            }
            Op::RegAtomic { kind, width, dst, src } => {
                seq!(self; reg_atomic(*kind, *width, *dst, *src));
            }
            Op::Atomic(a) => if self.config.atomics {
                    seq!(self; atomic(a));
                } else {
                    ops!(self, Unreachable);
                },
            Op::Fence(_) => self.ins(AtomicFence(SeqCst)),
            Op::Push { src } => {
                seq!(self; rv(*src), ls(L_T), push_l(L_T));
            }
            Op::Pop { dst } => seq!(self; pop_l(), sv(*dst, 4)),
            Op::Pushad => {
                seq!(self; g2l(ESP, L_T));
                self.push_regs(
                    &[Reg32::Eax, Reg32::Ecx, Reg32::Edx, Reg32::Ebx]);
                seq!(self; push_l(L_T));
                seq!(self; push_regs(&[Reg32::Ebp, Reg32::Esi, Reg32::Edi]));
            }
            Op::Popad => for reg in [
                    Reg32::Edi, Reg32::Esi, Reg32::Ebp, Reg32::Esp,
                    Reg32::Ebx, Reg32::Edx, Reg32::Ecx, Reg32::Eax,
                ] {
                    seq!(self; pop_l());
                    if reg != Reg32::Esp {
                        seq!(self; sv(Val::Reg(rr(reg, 4)), 4));
                    } else {
                        ops!(self, Drop);
                    }
                },
            Op::Pushf => {
                seq!(self; get_efl(), ls(L_R), push_l(L_R));
            }
            Op::Popf => {
                seq!(self; pop_l(), ls(L_R), set_efl());
            }
            Op::Leave => {
                ops!(self, gg!(EBP), gs!(ESP));
                ops!(self, gg!(ESP), I32Load(ma(2)), ls!(L_T));
                seq!(self; ea(4), lg(L_T), sv(Val::Reg(rr(Reg32::Ebp, 4)), 4));
            }
            Op::Cdq(k) => self.cdq(*k),
            Op::Setcc { cc, dst } => seq!(self; cond(*cc), sv(*dst, 1)),
            Op::Cmov { width, dst, src, cc } => {
                seq!(self; cond(*cc), ins(ife!()));
                seq!(self; rv(*src), sv(Val::Reg(*dst), *width));
                ops!(self, End);
            }
            Op::Bswap { dst } => {
                seq!(self; g2l(g(*dst), L_A));
                for (sh, left, mask) in [
                    (24, false, Some(0xff)),
                    (8, false, Some(0xff00)),
                    (8, true, Some(0xff0000)),
                    (24, true, None),
                ] {
                    seq!(self; lg(L_A), i32c(sh));
                    ops!(self, if left { I32Shl } else { I32ShrU });
                    if let Some(m) = mask  { self.an(m); }
                    if left || sh != 24  { self.ins(I32Or); }
                }
                seq!(self; ls(L_R), lg(L_R), wreg(rr(*dst, 4)));
            }
            Op::Call { target, ret } => {
                if !self.call_dest(*target, *ret)  { self.ins(Unreachable); }
            }
            Op::CallIndirect { target, ret } => self.ind_call(*target, *ret),
            Op::CallLocal { ret } => self.push_ret(*ret),
            Op::Nop => {}
            Op::Sse(s) => self.sse(s.clone()),
            Op::StringOp { kind, width, rep } =>
                self.string_op(*kind, *width, *rep),
            Op::SetDf(d) => ops!(self, ic!(*d as i32), gs!(DF)),
            Op::Cpuid => self.cpuid(),
            Op::Rdtsc => self.rdtsc(),
            Op::Rdrand { dst } => {
                ops!(self, gg!(TSC), lc!(6364136223846793005), I64Mul, lc!(1442695040888963407), I64Add, ls!(L_I64A), lg!(L_I64A), gs!(TSC), lg!(L_I64A), I32WrapI64, ls!(L_R));
                seq!(self; wreg(*dst));
                ops!(self, ic!(1), gs!(CF), ic!(0), gs!(OF));
            }
            Op::BitScan { width, reverse, dst, src } =>
                self.bitscan(*width, *reverse, *dst, *src),
            Op::DoubleShift { width, left, dst, src, count } =>
                self.double_shift(*width, *left, *dst, *src, *count),
            Op::X87(x) => self.x87(x),
            Op::Stmxcsr(m) => {
                self.addr(*m);
                ops!(self, ic!(0x1f80), I32Store(ma(0)));
                self.tso();
            }
            Op::Fxsave(m) => {
                seq!(self; addr(*m), ls(L_ADDR));
                ops!(self, lg!(L_ADDR), ic!(0x037f),
                    I32Store16(ma_off(0, 0)), lg!(L_ADDR), ic!(0x1f80),
                    I32Store(ma_off(24, 0)), lg!(L_ADDR), ic!(0xffff),
                    I32Store(ma_off(28, 0)));
                self.tso();
            }
            Op::Trap { .. } => self.ins(Unreachable),
        }
    }

    fn push_l(&mut self, l: u32) {
        seq!(self; es(4));
        ops!(self, gg!(ESP), lg!(l), I32Store(ma(2)));
    }
    fn pop_l(&mut self) {
        ops!(self, gg!(ESP), I32Load(ma(2)), ls!(L_T));
        seq!(self; ea(4), lg(L_T));
    }
    fn get_efl(&mut self) {
        seq!(self; i32c(2));
        for (flag, bit) in EFLAG_BITS {
            seq!(self; gget(flag));
            if bit > 0  { ops!(self, ic!(bit as i32), I32Shl); }
            ops!(self, I32Or);
        }
    }
    fn set_efl(&mut self) {
        for (flag, bit) in EFLAG_BITS {
            ops!(self, lg!(L_R), ic!(bit as i32), I32ShrU, ic!(1), I32And,
              gs!(flag));
        }
    }
    fn cdq(&mut self, k: CdqOp) {
        match k {
            CdqOp::Cbw => {
                seq!(self; rg(rr(Reg32::Eax, 1)), sext(8));
                seq!(self; sv(Val::Reg(rr(Reg32::Eax, 2)), 2));
            }
            CdqOp::Cwde => {
                seq!(self; rg(rr(Reg32::Eax, 2)), sext(16));
                seq!(self; sv(Val::Reg(rr(Reg32::Eax, 4)), 4));
            }
            CdqOp::Cwd => {
                seq!(self; rg(rr(Reg32::Eax, 2)), sext(16));
                ops!(self, ic!(16), I32ShrU, ic!(0xffff), I32And);
                seq!(self; sv(Val::Reg(rr(Reg32::Edx, 2)), 2));
            }
            CdqOp::Cdq => ops!(self, gg!(EAX), ic!(31), I32ShrS, gs!(EDX)),
        }
    }
    fn shf(&mut self, width: u8, op: ShiftOp, dst: Val, count: Val) {
        seq!(self; rv(count), an(31), ls(L_CNT), rv(dst), mask(width), ls(L_A));
        let bits = bits_of(width);
        match op {
            ShiftOp::Rol | ShiftOp::Ror => {
                let factor = match width {
                    1 => 0x01010101i32,
                    2 => 0x00010001i32,
                    _ => 1,
                };
                seq!(self; lg(L_A));
                if factor != 1  { ops!(self, ic!(factor), I32Mul); }
                ops!(self, lg!(L_CNT), ic!((bits - 1) as i32), I32And);
                ops!(self, if op == ShiftOp::Rol { I32Rotl } else { I32Rotr });
                seq!(self; mask(width), ls(L_R));
            }
            _ => {
                seq!(self; lg(L_A));
                if op == ShiftOp::Sar  { self.sext(bits as u8); }
                seq!(self; lg(L_CNT));
                self.ins(match op {
                    ShiftOp::Shl => I32Shl,
                    ShiftOp::Shr => I32ShrU,
                    _ => I32ShrS,
                });
                seq!(self; mask(width), ls(L_R));
            }
        }
        seq!(self; lg(L_R), sv(dst, width));
        ops!(self, lg!(L_CNT), I32Eqz, I32Eqz, ife!());
        match op {
            ShiftOp::Shl | ShiftOp::Shr | ShiftOp::Sar => {
                seq!(self; szs(L_R, width), clr_global(AF));
                ops!(self, lg!(L_CNT), ic!(bits as i32), I32LeU,
                  If(BlockType::Result(I32)));
                if op == ShiftOp::Shl {
                    ops!(self, lg!(L_A), ic!(bits as i32), lg!(L_CNT), I32Sub);
                } else {
                    ops!(self, lg!(L_A), lg!(L_CNT), ic!(1), I32Sub);
                }
                ops!(self, I32ShrU, ic!(1), I32And, Else);
                if op == ShiftOp::Sar {
                    ops!(self, lg!(L_A), ic!((bits - 1) as i32),
                          I32ShrU, ic!(1), I32And);
                } else {
                    seq!(self; i32c(0));
                }
                ops!(self, End, gs!(CF));
                // OF: architecture defines it for count==1;
                let signbit = (1u32 << (bits - 1)) as i32;
                ops!(self, lg!(L_CNT), ic!(1), I32Eq,
                  If(BlockType::Result(I32)));
                match op {
                    ShiftOp::Shl => {
                        seq!(self; tne(L_R, signbit));
                        ops!(self, gg!(CF), I32Xor);
                    }
                    ShiftOp::Shr => self.tne(L_A, signbit),
                    _ => self.i32c(0),
                }
                ops!(self, Else, ic!(0), End, gs!(OF));
            }
            ShiftOp::Rol | ShiftOp::Ror => {
                let signbit = (1u32 << (bits - 1)) as i32;
                if op == ShiftOp::Rol {
                    ops!(self, lg!(L_R), ic!(1), I32And, gs!(CF));
                } else {
                    seq!(self; tne(L_R, signbit), gset(CF));
                }
                ops!(self, lg!(L_CNT), ic!(1), I32Eq,
                  If(BlockType::Result(I32)));
                seq!(self; tne(L_R, signbit));
                if op == ShiftOp::Rol {
                    ops!(self, gg!(CF), I32Xor);
                } else {
                    self.tne(
                        L_R, (1u32 << (bits - 2)) as i32);
                    ops!(self, I32Xor);
                }
                ops!(self, Else, ic!(0), End, gs!(OF));
            }
        }
        ops!(self, End);
    }
    fn mul(&mut self, width: u8, signed: bool, src: Val) {
        seq!(self; rg(rr(Reg32::Eax, width)));
        if width < 4 {
            if signed {
                seq!(self; sext(bits_of(width) as u8));
            } else {
                seq!(self; mask(width));
            }
        }
        seq!(self; extend_s(signed), ls(L_I64A), rv(src), mask(width));
        if signed  { self.sext(bits_of(width) as u8); }
        seq!(self; extend_s(signed), ls(L_I64B));
        ops!(self, lg!(L_I64A), lg!(L_I64B), I64Mul, ls!(L_I64A));
        if width == 4 {
            ops!(self, lg!(L_I64A), I32WrapI64, gs!(EAX), lg!(L_I64A), lc!(32),
              I64ShrU, I32WrapI64, gs!(EDX));
            seq!(self; gget(EDX));
            if signed {
                ops!(self, gg!(EAX), ic!(31), I32ShrS);
            } else {
                seq!(self; i32c(0));
            }
            ops!(self, I32Ne, gs!(CF), gg!(CF), gs!(OF));
            seq!(self; g2l(EAX, L_R));
        } else {
            let (shift, mask, lo_width, hi_edx) = if width == 2 {
                (16, 0xffff, 2u8, true)
            } else {
                (8, 0xff, 1u8, false)
            };
            ops!(self, lg!(L_I64A), I32WrapI64, ic!(mask), I32And);
            seq!(self; sv(Val::Reg(rr(Reg32::Eax, lo_width)), lo_width));
            ops!(self, lg!(L_I64A), lc!(shift), I64ShrU, I32WrapI64, ic!(mask),
              I32And, ls!(L_T));
            seq!(self; lg(L_T));
            if hi_edx {
                self.sv(
                    Val::Reg(rr(Reg32::Edx, lo_width)), lo_width);
            } else {
                self.sv(
                    Val::Reg(RegRef {
                        reg: Reg32::Eax,
                        width: 1,
                        high: true,
                    }),
                    1,
                );
            }
            seq!(self; lg(L_T));
            if signed {
                let sh = if width == 2 { 15 } else { 24 };
                ops!(self, gg!(EAX), ic!(sh), I32Shl, ic!(31), I32ShrS);
            } else {
                seq!(self; i32c(0));
            }
            ops!(self, I32Ne, gs!(CF), gg!(CF), gs!(OF));
            seq!(self; rg(rr(Reg32::Eax, lo_width)), ls(L_R));
        }
        seq!(self; szs(L_R, width));
    }
    fn div(&mut self, width: u8, signed: bool, src: Val) {
        match width {
            4 => self.packp(EDX, EAX, L_I64A),
            2 => {
                seq!(self; rg(rr(Reg32::Edx, 2)));
                ops!(self, ic!(16), I32Shl);
                seq!(self; rg(rr(Reg32::Eax, 2)));
                ops!(self, I32Or, ls!(L_R), lg!(L_R));
                seq!(self; extend_s(signed), ls(L_I64A));
            }
            _ => {
                seq!(self; rg(rr(Reg32::Eax, 2)));
                if signed  { self.sext(16); }
                seq!(self; extend_s(signed), ls(L_I64A));
            }
        }
        seq!(self; rv(src), mask(width));
        if signed  { self.sext(bits_of(width) as u8); }
        seq!(self; extend_s(signed), ls(L_I64B));
        ops!(self, lg!(L_I64A), lg!(L_I64B));
        ops!(self, if signed { I64DivS } else { I64DivU });
        ops!(self, I32WrapI64, ls!(L_R), lg!(L_I64A), lg!(L_I64B));
        ops!(self, if signed { I64RemS } else { I64RemU });
        ops!(self, I32WrapI64, ls!(L_CNT), lg!(L_R));
        seq!(self; sv(Val::Reg(rr(Reg32::Eax, width)), width), lg(L_CNT));
        if width == 1 {
            let high = RegRef {
                reg: Reg32::Eax,
                width: 1,
                high: true,
            };
            seq!(self; sv(Val::Reg(high), 1));
        } else {
            seq!(self; sv(Val::Reg(rr(Reg32::Edx, width)), width));
        }
    }
}

/// Returned by p2w_invoke for an unknown address or an unusable stack pointer.
pub const INVOKE_SENTINEL: i32 = -99;

impl<'a> Emit<'a> {
    fn spb(&mut self, bi: usize, depth: u32) {
        ops!(self, ic!(bi as i32), ls!(L_PC), Br(depth));
    }
    fn branch_to(&mut self, map: &BTreeMap<u32, usize>, addr: u32, depth: u32) {
        match map.get(&addr) {
            Some(bi) => self.spb(*bi, depth),
            None => self.ins(Unreachable),
        }
    }
    fn cond_if(&mut self, cc: Cond) {
        seq!(self; cond(cc), ins(ife!()));
    }
    fn branch_if(&mut self, map: &BTreeMap<u32, usize>, addr: u32, depth: u32) {
        seq!(self; ins(ife!()), branch_to(map, addr, depth), ins(End));
    }
}

fn stub_candidates(loaded: &LoadedImage, im: &ImportFn) -> Vec<u32> {
    let a = im.stub_addr;
    let b = a.wrapping_sub(loaded.base);
    if a == b { vec![a] } else { vec![a, b] }
}

fn emit_invoke_frame_setup(body: &mut Function, s_local: u32, arg_local: u32) {
    // S = x86 esp; reject a zero stack pointer without trapping.
    fops!(
        body,
        gg!(ESP),
        lt!(s_local),
        I32Eqz,
        ife!(),
        ic!(INVOKE_SENTINEL),
        Return,
        End
    );
    // x86 cdecl frame: [S-4] = arg, [S-8] = 0 return slot, esp = S-8.
    fops!(
        body,
        lg!(s_local),
        ic!(4),
        I32Sub,
        lg!(arg_local),
        I32Store(ma(2))
    );
    fops!(body, lg!(s_local), ic!(8), I32Sub, ic!(0), I32Store(ma(2)));
    fops!(body, lg!(s_local), ic!(8), I32Sub, gs!(ESP));
}

fn emit_invoke_restore_and_return(
    body: &mut Function,
    s_local: u32,
    res_local: u32,
) {
    fops!(body, lg!(s_local), gs!(ESP), lg!(res_local), Return);
}

fn emit_has_addr_body(loaded: &LoadedImage, prog: &Program) -> Function {
    let mut body = Function::new([]);
    for f in &prog.funcs {
        let addr = loaded.addr_base.wrapping_add(f.addr) as i32;
        fops!(body, lg!(0), ic!(addr), I32Eq, ife!(), ic!(1), Return, End);
    }
    for im in &loaded.imports {
        for cand in stub_candidates(loaded, im) {
            fops!(
                body,
                lg!(0),
                ic!(cand as i32),
                I32Eq,
                ife!(),
                ic!(1),
                Return,
                End
            );
        }
    }
    fops!(body, ic!(0), End);
    body
}

fn emit_invoke_body(
    loaded: &LoadedImage,
    prog: &Program,
    total_imports: usize,
) -> Function {
    // locals: 0 = addr, 1 = arg, 2 = S (saved esp), 3 = result
    let mut body = Function::new([(2u32, I32)]);
    for (fi, f) in prog.funcs.iter().enumerate() {
        let addr = loaded.addr_base.wrapping_add(f.addr) as i32;
        fops!(body, lg!(0), ic!(addr), I32Eq, ife!());
        emit_invoke_frame_setup(&mut body, 2, 1);
        fops!(
            body,
            Call(total_imports as u32 + 1 + fi as u32),
            gg!(EAX),
            ls!(3)
        );
        emit_invoke_restore_and_return(&mut body, 2, 3);
        fops!(body, End);
    }
    for (ii, im) in loaded.imports.iter().enumerate() {
        for cand in stub_candidates(loaded, im) {
            fops!(body, lg!(0), ic!(cand as i32), I32Eq, ife!());
            emit_invoke_frame_setup(&mut body, 2, 1);
            fops!(body, lg!(2), ic!(8), I32Sub, Call(ii as u32), ls!(3));
            fops!(
                body,
                lg!(2),
                gs!(ESP),
                lg!(3),
                gs!(EAX),
                lg!(3),
                Return,
                End
            );
        }
    }
    fops!(body, ic!(INVOKE_SENTINEL), End);
    body
}

fn emit_dispatch_call_body(
    loaded: &LoadedImage,
    cfg: &EmitConfig,
    func_map: &BTreeMap<u32, usize>,
    total_imports: usize,
    extern_idx: Option<u32>,
) -> Function {
    // params: 0 = target, 1 = ret_abs; locals: 2 = tmp
    let mut b = Function::new([(1u32, I32)]);
    if let (Some(range), Some(ext)) = (cfg.extern_range, extern_idx) {
        fops!(b, lg!(0), ic!(range.base as i32), I32GeU);
        let end = range.end_exclusive();
        if end <= u32::MAX as u64 {
            fops!(b, lg!(0), ic!(end as u32 as i32), I32LtU, I32And);
        }
        fops!(b, ife!(), gg!(ESP), ic!(8), I32Sub, gs!(ESP));
        fops!(b, gg!(ESP), lg!(1), I32Store(ma(2)));
        fops!(b, gg!(ESP), lg!(0), I32Store(ma_off(4, 2)));
        fops!(b, gg!(ESP), Call(ext), ls!(2));
        fops!(b, gg!(ESP), ic!(8), I32Add, gs!(ESP), lg!(2), gs!(EAX));
        fops!(b, Return, End);
    }
    for (&addr, &fi) in func_map {
        let abs = loaded.addr_base.wrapping_add(addr) as i32;
        fops!(b, lg!(0), ic!(abs), I32Eq, ife!());
        fops!(b, gg!(ESP), ic!(4), I32Sub, gs!(ESP));
        fops!(b, gg!(ESP), lg!(1), I32Store(ma(2)));
        fops!(b, Call(total_imports as u32 + 1 + fi as u32), Return, End);
    }
    for (ii, im) in loaded.imports.iter().enumerate() {
        fops!(b, lg!(0), ic!(im.stub_addr as i32), I32Eq, ife!());
        fops!(b, gg!(ESP), ic!(4), I32Sub, gs!(ESP));
        fops!(b, gg!(ESP), lg!(1), I32Store(ma(2)));
        fops!(b, gg!(ESP), Call(ii as u32), ls!(2));
        fops!(b, gg!(ESP), ic!(4), I32Add, gs!(ESP), lg!(2), gs!(EAX));
        fops!(b, Return, End);
    }
    fops!(b, Unreachable, End);
    b
}

fn emit_dispatch_tail_body(
    loaded: &LoadedImage,
    cfg: &EmitConfig,
    func_map: &BTreeMap<u32, usize>,
    total_imports: usize,
    extern_idx: Option<u32>,
) -> Function {
    // params: 0 = target; locals: 1 = tmp
    let mut b = Function::new([(1u32, I32)]);
    for (&addr, &fi) in func_map {
        let abs = loaded.addr_base.wrapping_add(addr) as i32;
        fops!(b, lg!(0), ic!(abs), I32Eq, ife!());
        fops!(b, Call(total_imports as u32 + 1 + fi as u32), Return, End);
    }
    if let (Some(range), Some(ext)) = (cfg.extern_range, extern_idx) {
        fops!(b, lg!(0), ic!(range.base as i32), I32GeU);
        let end = range.end_exclusive();
        if end <= u32::MAX as u64 {
            fops!(b, lg!(0), ic!(end as u32 as i32), I32LtU, I32And);
        }
        fops!(b, ife!(), gg!(ESP), I32Load(ma(2)), ls!(1));
        fops!(b, gg!(ESP), ic!(4), I32Sub, gs!(ESP));
        fops!(b, gg!(ESP), lg!(1), I32Store(ma(2)));
        fops!(b, gg!(ESP), lg!(0), I32Store(ma_off(4, 2)));
        fops!(b, gg!(ESP), Call(ext), ls!(1));
        fops!(b, gg!(ESP), ic!(8), I32Add, gs!(ESP), lg!(1), gs!(EAX));
        fops!(b, Return, End);
    }
    for (ii, im) in loaded.imports.iter().enumerate() {
        fops!(b, lg!(0), ic!(im.stub_addr as i32), I32Eq, ife!());
        fops!(b, gg!(ESP), Call(ii as u32), ls!(1));
        fops!(b, gg!(ESP), ic!(4), I32Add, gs!(ESP), lg!(1), gs!(EAX));
        fops!(b, Return, End);
    }
    fops!(b, Unreachable, End);
    b
}

pub fn emit_module(
    loaded: &LoadedImage,
    prog: &Program,
) -> Result<(Vec<u8>, String), String> {
    let cfg = EmitConfig::for_loaded(loaded);
    emit_module_with_config(loaded, prog, &cfg)
}

pub fn emit_module_with_config(
    loaded: &LoadedImage,
    prog: &Program,
    cfg: &EmitConfig,
) -> Result<(Vec<u8>, String), String> {
    let mut module = Module::new();
    let helper = cfg.atomics
        && prog
            .funcs
            .iter()
            .flat_map(|f| f.blocks.iter())
            .any(|b| b.ops.iter().any(|op| matches!(op, Op::Atomic(_))));
    let n = loaded.imports.len();
    let ext = cfg.extern_range.map_or(false, |r| r.size != 0);
    let helper_idx = helper.then_some(n as u32);
    let extern_idx = ext.then_some((n + helper as usize) as u32);
    let total_imports = n + helper as usize + ext as usize;
    let func_map: BTreeMap<u32, usize> = prog
        .funcs
        .iter()
        .enumerate()
        .map(|(i, f)| (f.addr, i))
        .collect();
    let ctors: Vec<usize> = loaded
        .ctors
        .iter()
        .filter_map(|c| {
            func_map
                .get(&c.addr.wrapping_sub(loaded.addr_base))
                .copied()
        })
        .collect();

    let pages = cfg.memory_min_pages.max(1);
    let max_pages = if cfg.shared_memory {
        Some(cfg.memory_max_pages.unwrap_or_else(|| pages.max(32768)))
    } else {
        cfg.memory_max_pages
    };
    if let Some(mx) = max_pages {
        if mx < pages {
            return Err(format!(
                "memory maximum {mx} pages < minimum {pages} pages"
            ));
        }
    }
    if cfg.shared_memory && matches!(cfg.data_init, DataInitMode::Active) {
        return Err(
            "shared memory requires --data-init host or passive-once".into()
        );
    }
    if let DataInitMode::PassiveOnce { init_flag_addr } = cfg.data_init {
        if init_flag_addr % 4 != 0
            || (init_flag_addr as u64) + 4 > pages as u64 * 65536
        {
            return Err(format!(
                "invalid passive-once init_flag_addr {init_flag_addr:#x}"
            ));
        }
    }
    let mut types = TypeSection::new();
    types.ty().function([I32], []);
    types.ty().function([], []);
    types.ty().function([I32], [I32]);
    types.ty().function([I32, I32], [I64]);
    types.ty().function([I32, I32, I64], []);
    if helper {
        types.ty().function([I32; 7], [I64]);
    }
    let invoke_type = if helper { 6 } else { 5 };
    let dispatch_call_type = invoke_type + 1;
    types.ty().function([I32, I32], [I32]);
    types.ty().function([I32, I32], []);
    module.section(&types);
    let mem_type = |shared: bool| MemoryType {
        minimum: pages as u64,
        maximum: max_pages.map(|m| m as u64),
        memory64: false,
        shared,
        page_size_log2: None,
    };
    let mut imports = ImportSection::new();
    if cfg.shared_memory {
        imports.import("env", "memory", EntityType::Memory(mem_type(true)));
    }
    for im in &loaded.imports {
        imports.import("env", &im.name, EntityType::Function(2));
    }
    if helper {
        imports.import(
            "env",
            "__atomic_unaligned_rmw",
            EntityType::Function(5),
        );
    }
    if ext {
        imports.import("env", "__p2w_external_call", EntityType::Function(2));
    }
    module.section(&imports);
    let passive = matches!(cfg.data_init, DataInitMode::PassiveOnce { .. });
    let mut functions = FunctionSection::new();
    functions.function(0);
    for _ in &prog.funcs {
        functions.function(1);
    }
    for t in [3, 4] {
        functions.function(t);
    }
    if passive {
        functions.function(1);
    }
    functions.function(invoke_type);
    functions.function(invoke_type);
    if !ctors.is_empty() {
        functions.function(1);
    }
    functions.function(dispatch_call_type);
    functions.function(0);
    module.section(&functions);
    if !cfg.shared_memory {
        let mut memories = MemorySection::new();
        memories.memory(mem_type(false));
        module.section(&memories);
    }
    let mut globals = GlobalSection::new();
    let mut add_global = |ty: ValType, init: ConstExpr| {
        let gt = GlobalType {
            val_type: ty,
            mutable: true,
            shared: false,
        };
        globals.global(gt, &init);
    };
    for _ in 0..14 {
        add_global(I32, ConstExpr::i32_const(0));
    }
    for _ in 0..8 {
        add_global(V128, ConstExpr::v128_const(0));
    }
    for _ in 0..4 {
        add_global(I32, ConstExpr::i32_const(0));
    }
    for _ in 0..8 {
        add_global(F64, ConstExpr::f64_const(Ieee64::from(0.0)));
    }
    add_global(I64, ConstExpr::i64_const(0));
    module.section(&globals);
    let mut exports = ExportSection::new();
    let run_idx = total_imports as u32;
    let get_xmm_idx = run_idx + 1 + prog.funcs.len() as u32;
    let set_xmm_idx = get_xmm_idx + 1;
    let init_idx = set_xmm_idx + 1;
    if !cfg.shared_memory {
        exports.export("memory", Memory, 0);
    }
    exports.export("run", Func, run_idx);
    exports.export("get_xmm", Func, get_xmm_idx);
    exports.export("set_xmm", Func, set_xmm_idx);
    if passive {
        exports.export("__init_memory_once", Func, init_idx);
    }
    for r in Reg32::ALL {
        exports.export(r.name(), Global, r.index());
    }
    for (i, n) in ["cf", "zf", "sf", "of", "pf", "af"].iter().enumerate() {
        exports.export(n, Global, 8 + i as u32);
    }
    exports.export("fs_base", Global, FS_BASE);
    exports.export("gs_base", Global, GS_BASE);
    let has_addr_idx = init_idx + if passive { 1 } else { 0 };
    let invoke_idx = has_addr_idx + 1;
    exports.export("p2w_has_addr", Func, has_addr_idx);
    exports.export("p2w_invoke", Func, invoke_idx);
    if !ctors.is_empty() {
        exports.export("__wasm_call_ctors", Func, invoke_idx + 1);
    }
    let dispatch_call_idx = invoke_idx + 1 + u32::from(!ctors.is_empty());
    let dispatch_tail_idx = dispatch_call_idx + 1;
    module.section(&exports);

    if passive {
        module.section(&DataCountSection { count: 1 });
    }
    let mut code = CodeSection::new();
    let mut rb = Function::new([]);
    fops!(rb, lg!(0), gs!(ESP));
    if passive {
        fops!(rb, Call(init_idx));
    }
    fops!(rb, Call(run_idx + 1 + prog.root as u32), End);
    code.function(&rb);

    for func in &prog.funcs {
        let mut body = Function::new([(10u32, I32), (3u32, I64), (2u32, F64)]);
        let mut em = Emit {
            body: &mut body,
            func_map: &func_map,
            n_imports: total_imports,
            helper_idx,
            extern_import: extern_idx,
            dispatch_call_idx,
            dispatch_tail_idx,
            config: cfg,
            loaded,
        };
        let n = func.blocks.len();
        seq!(em; sli(L_PC, 0));
        ops!(em, be!(), le!());
        for _ in 0..n {
            em.ins(be!());
        }
        seq!(em; lg(L_PC));
        let targets: Vec<u32> = (0..n as u32).collect();
        ops!(em, BrTable(targets.into(), (n + 1) as u32));
        let block_index: BTreeMap<u32, usize> = func
            .blocks
            .iter()
            .enumerate()
            .map(|(i, b)| (b.start, i))
            .collect();
        for i in 0..n {
            ops!(em, End);
            let loop_depth = (n - 1 - i) as u32;
            let blk = &func.blocks[i];
            for op in &blk.ops {
                em.emit_op(op);
            }
            match blk.term {
                Term::Goto(t) => em.branch_to(&block_index, t, loop_depth),
                Term::Branch {
                    cc,
                    target,
                    fallthrough,
                } => {
                    seq!(em; cond_if(cc));
                    seq!(em; branch_to(&block_index, target, loop_depth + 1));
                    ops!(em, End);
                    seq!(em; branch_to(&block_index, fallthrough, loop_depth));
                }
                Term::CondTail {
                    cc,
                    target,
                    fallthrough,
                } => {
                    seq!(em; cond_if(cc), tail_call(target));
                    ops!(em, End);
                    seq!(em; branch_to(&block_index, fallthrough, loop_depth));
                }
                Term::Ret { imm } => {
                    ops!(
                        em,
                        gg!(ESP),
                        ic!(4 + imm as i32),
                        I32Add,
                        gs!(ESP),
                        Return
                    );
                }
                Term::IndirectJump(val) => {
                    seq!(em; rv(val), ls(L_T));
                    let mut entries: Vec<(u32, usize)> =
                        block_index.iter().map(|(a, i)| (*a, *i)).collect();
                    entries.sort();
                    for (addr, bi) in entries {
                        ops!(
                            em,
                            lg!(L_T),
                            ic!(em.loaded.addr_base.wrapping_add(addr) as i32),
                            I32Eq,
                            ife!()
                        );
                        seq!(em; spb(bi, loop_depth + 1), ins(End));
                    }
                    ops!(em, lg!(L_T), Call(em.dispatch_tail_idx));
                    em.ins(Return);
                }
                Term::TailCall(t) => em.tail_call(t),
                Term::Loop {
                    kind,
                    target,
                    fallthrough,
                } => {
                    ops!(
                        em,
                        gg!(ECX),
                        ic!(1),
                        I32Sub,
                        gs!(ECX),
                        gg!(ECX),
                        ic!(0),
                        I32Ne
                    );
                    if kind != 0 {
                        seq!(em; gget(ZF));
                        if kind == 2 {
                            em.ins(I32Eqz);
                        }
                        ops!(em, I32And);
                    }
                    seq!(em; branch_if(&block_index, target, loop_depth + 1));
                    seq!(em; branch_to(&block_index, fallthrough, loop_depth));
                }
                Term::Jcxz {
                    target,
                    fallthrough,
                } => {
                    ops!(em, gg!(ECX), I32Eqz);
                    seq!(em; branch_if(&block_index, target, loop_depth + 1));
                    seq!(em; branch_to(&block_index, fallthrough, loop_depth));
                }
                Term::Trap => em.ins(Unreachable),
            }
        }
        ops!(em, End, End, End);
        code.function(&body);
    }
    // get_xmm(idx, half): low/high 64 bits of XMM[idx]
    let mut gb = Function::new([(1u32, I32)]);
    for i in 0..8u32 {
        fops!(gb, lg!(0), ic!(i as i32), I32Eq, ife!());
        fops!(
            gb,
            gg!(XMM_BASE + i),
            I64x2ExtractLane(0),
            gg!(XMM_BASE + i),
            I64x2ExtractLane(1)
        );
        fops!(gb, lg!(1), I32Eqz, Select, Return, End);
    }
    fops!(gb, lc!(0), End);
    code.function(&gb);
    let mut sb = Function::new([]);
    for i in 0..8u32 {
        fops!(
            sb,
            lg!(0),
            ic!(i as i32),
            I32Eq,
            ife!(),
            lg!(1),
            I32Eqz,
            ife!()
        );
        fops!(
            sb,
            gg!(XMM_BASE + i),
            lg!(2),
            I64x2ReplaceLane(0),
            gs!(XMM_BASE + i)
        );
        fops!(sb, Else);
        fops!(
            sb,
            gg!(XMM_BASE + i),
            lg!(2),
            I64x2ReplaceLane(1),
            gs!(XMM_BASE + i)
        );
        fops!(sb, End, Return, End);
    }
    fops!(sb, End);
    code.function(&sb);

    if let DataInitMode::PassiveOnce { init_flag_addr } = cfg.data_init {
        let flag = init_flag_addr as i32;
        let mut b = Function::new([(1u32, I32)]);
        fops!(b, be!(), le!(), ic!(flag), ic!(0), ic!(1));
        fops!(b, I32AtomicRmwCmpxchg(ma(2)), I32Eqz, ife!());
        fops!(b, ic!(loaded.base as i32), ic!(0));
        let len = (loaded.memory_image.len() - loaded.base as usize) as i32;
        fops!(
            b,
            ic!(len),
            MemoryInit {
                mem: 0,
                data_index: 0
            },
            DataDrop(0)
        );
        fops!(b, ic!(flag), ic!(2), I32AtomicStore(ma(2)));
        fops!(
            b,
            ic!(flag),
            ic!(-1),
            MemoryAtomicNotify(ma(2)),
            Drop,
            Return,
            End
        );
        fops!(
            b,
            ic!(flag),
            I32AtomicLoad(ma(2)),
            lt!(0),
            ic!(2),
            I32Eq,
            ife!(),
            Return,
            End
        );
        fops!(b, lg!(0), ic!(1), I32Eq, ife!());
        if cfg.shared_memory {
            fops!(
                b,
                ic!(flag),
                ic!(1),
                lc!(-1),
                MemoryAtomicWait32(ma(2)),
                Drop
            );
        }
        fops!(b, End, Br(0), End, End, End);
        code.function(&b);
    }
    code.function(&emit_has_addr_body(loaded, prog));
    code.function(&emit_invoke_body(loaded, prog, total_imports));
    if !ctors.is_empty() {
        // No-arg cdecl ctor dispatch: save x86 esp/eax, call each ctor
        let mut b = Function::new([(2u32, I32)]);
        fops!(b, gg!(ESP), lt!(0), I32Eqz, ife!(), Return, End);
        fops!(b, gg!(EAX), ls!(1));
        for fi in &ctors {
            fops!(b, lg!(0), ic!(4), I32Sub, ic!(0), I32Store(ma(2)));
            fops!(b, lg!(0), ic!(4), I32Sub, gs!(ESP));
            fops!(b, Call(total_imports as u32 + 1 + *fi as u32));
            fops!(b, lg!(0), gs!(ESP));
        }
        fops!(b, lg!(0), gs!(ESP), lg!(1), gs!(EAX), End);
        code.function(&b);
    }
    code.function(&emit_dispatch_call_body(
        loaded,
        cfg,
        &func_map,
        total_imports,
        extern_idx,
    ));
    code.function(&emit_dispatch_tail_body(
        loaded,
        cfg,
        &func_map,
        total_imports,
        extern_idx,
    ));
    module.section(&code);

    let image_base = loaded.base as usize;
    let image_slice =
        &loaded.memory_image[image_base.min(loaded.memory_image.len())..];
    match cfg.data_init {
        DataInitMode::Active => {
            let mut data = DataSection::new();
            data.active(
                0,
                &ConstExpr::i32_const(loaded.base as i32),
                image_slice.iter().copied(),
            );
            module.section(&data);
        }
        DataInitMode::PassiveOnce { .. } => {
            let mut data = DataSection::new();
            data.passive(image_slice.iter().copied());
            module.section(&data);
        }
        DataInitMode::HostImageOnce => {}
    }
    let bytes = module.finish();
    let mem_import = if cfg.shared_memory {
        format!(
            "import \"env\" \"memory\" (memory {} {} shared) ",
            pages,
            max_pages.unwrap_or(0)
        )
    } else {
        String::new()
    };
    let wat_like = format!(
        "(module ({}memory {} pages) (func (export \"run\") (param i32)))",
        mem_import, pages
    );
    Ok((bytes, wat_like))
}
