//! wasm32 emission from the extended IR (globals for x86 state, dispatcher CFG).

use std::collections::BTreeMap;

use wasm_encoder::{
    BlockType, CodeSection, ConstExpr, DataCountSection, DataSection, EntityType, ExportKind,
    ExportSection, Function, FunctionSection, GlobalSection, GlobalType, ImportSection,
    Instruction, MemArg, MemArgTarget, MemorySection, MemoryType, Module, Ordering, TypeSection,
    ValType,
};

use crate::ir::*;
use crate::reloc::{LoadedImage, Target};

pub use crate::reloc::TlsModuleLayout;
pub use crate::reloc::TlsModuleLayout as TlsLayout;

#[derive(Debug, Clone)]
pub enum DataInitMode {
    /// Legacy non-shared behaviour: active data segment at instantiate time.
    Active,
    /// Host writes the ELF image into shared memory once before workers start.
    HostImageOnce,
    /// Passive data segment + atomic CAS init flag + wait; exported __init_memory_once.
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

const CF: u32 = 8;
const ZF: u32 = 9;
const SF: u32 = 10;
const OF: u32 = 11;
const PF: u32 = 12;
const AF: u32 = 13;
const XMM_BASE: u32 = 14;
const FS_BASE: u32 = 22;
const GS_BASE: u32 = 23;

const L_A: u32 = 0;
const L_B: u32 = 1;
const L_R: u32 = 2;
const L_T: u32 = 3;
const L_CNT: u32 = 4;
const L_PC: u32 = 5;
const L_ADDR: u32 = 6;
const L_OLD: u32 = 7;
const L_SRC: u32 = 8;
const L_CIN: u32 = 9;
const L_I64A: u32 = 10;
const L_I64B: u32 = 11;
const L_I64C: u32 = 12;

fn g(r: Reg32) -> u32 {
    r.index()
}
fn xg(r: u8) -> u32 {
    XMM_BASE + r as u32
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
        align,
        target: MemArgTarget::Memory(0),
        ordering: None,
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

struct Emit<'a> {
    body: &'a mut Function,
    func_map: &'a BTreeMap<u32, usize>,
    n_imports: usize,
    helper_idx: Option<u32>,
    extern_import: Option<u32>,
    config: &'a EmitConfig,
    loaded: &'a LoadedImage,
}

impl<'a> Emit<'a> {
    fn ins(&mut self, i: Instruction<'static>) {
        self.body.instruction(&i);
    }
    fn global_get(&mut self, idx: u32) {
        self.ins(Instruction::GlobalGet(idx));
    }
    fn global_set(&mut self, idx: u32) {
        self.ins(Instruction::GlobalSet(idx));
    }
    fn local_get(&mut self, idx: u32) {
        self.ins(Instruction::LocalGet(idx));
    }
    fn local_set(&mut self, idx: u32) {
        self.ins(Instruction::LocalSet(idx));
    }
    fn i32c(&mut self, v: i32) {
        self.ins(Instruction::I32Const(v));
    }
    fn i64c(&mut self, v: i64) {
        self.ins(Instruction::I64Const(v));
    }

    fn emit_addr(&mut self, m: Mem) {
        self.i32c(m.disp as i32);
        if let Some(b) = m.base {
            self.global_get(g(b));
            self.ins(Instruction::I32Add);
        }
        if let Some(i) = m.index {
            self.global_get(g(i));
            if m.scale != 1 {
                self.i32c(m.scale as i32);
                self.ins(Instruction::I32Mul);
            }
            self.ins(Instruction::I32Add);
        }
        match m.segment {
            MemSeg::None => {}
            MemSeg::Fs => {
                self.global_get(FS_BASE);
                self.ins(Instruction::I32Add);
            }
            MemSeg::Gs => {
                self.global_get(GS_BASE);
                self.ins(Instruction::I32Add);
            }
        }
    }

    fn apply_mask(&mut self, width: u8) {
        if width < 4 {
            self.i32c(mask_of(width));
            self.ins(Instruction::I32And);
        }
    }

    fn sign_extend_from(&mut self, bits: u8) {
        if bits < 32 {
            let sh = (32 - bits) as i32;
            self.i32c(sh);
            self.ins(Instruction::I32Shl);
            self.i32c(sh);
            self.ins(Instruction::I32ShrS);
        }
    }

    fn read_reg(&mut self, rr: RegRef) {
        self.global_get(g(rr.reg));
        match rr.width {
            4 => {}
            2 => {
                self.i32c(0xffff);
                self.ins(Instruction::I32And);
            }
            1 => {
                if rr.high {
                    self.i32c(8);
                    self.ins(Instruction::I32ShrU);
                }
                self.i32c(0xff);
                self.ins(Instruction::I32And);
            }
            _ => {}
        }
    }

    /// Writes the i32 currently on the stack into a register (sub-register aware).
    fn write_reg(&mut self, rr: RegRef) {
        self.local_set(L_R);
        if rr.width == 4 && !rr.high {
            self.local_get(L_R);
            self.global_set(g(rr.reg));
            return;
        }
        let idx = g(rr.reg);
        let (mask, shift) = match (rr.width, rr.high) {
            (2, _) => (0xffffu32, 0u32),
            (1, true) => (0xffu32, 8u32),
            _ => (0xffu32, 0u32),
        };
        let keep_mask = !(mask << shift);
        self.global_get(idx);
        self.i32c(keep_mask as i32);
        self.ins(Instruction::I32And);
        self.local_get(L_R);
        self.i32c(mask as i32);
        self.ins(Instruction::I32And);
        if shift > 0 {
            self.i32c(shift as i32);
            self.ins(Instruction::I32Shl);
        }
        self.ins(Instruction::I32Or);
        self.global_set(idx);
    }

    fn read_val(&mut self, v: Val) {
        match v {
            Val::Reg(r) => self.read_reg(r),
            Val::Imm(i) => self.i32c(i as i32),
            Val::Mem(m) => {
                self.emit_addr(m);
                let strict = self.config.strict_atomics && matches!(m.width, 1 | 2 | 4);
                match (strict, m.width) {
                    (true, 1) => self.ins(Instruction::I32AtomicLoad8U(ma(0))),
                    (true, 2) => self.ins(Instruction::I32AtomicLoad16U(ma(1))),
                    (true, _) => self.ins(Instruction::I32AtomicLoad(ma(2))),
                    (false, 1) => self.ins(Instruction::I32Load8U(ma(0))),
                    (false, 2) => self.ins(Instruction::I32Load16U(ma(0))),
                    (false, _) => self.ins(Instruction::I32Load(ma(0))),
                }
            }
        }
    }

    /// Value already on stack; writes to dst using the given width (for memory ops).
    fn store_val(&mut self, dst: Val, width: u8) {
        match dst {
            Val::Reg(r) => self.write_reg(r),
            Val::Mem(m) => {
                self.local_set(L_R);
                self.emit_addr(m);
                self.local_get(L_R);
                self.apply_mask(width.min(m.width));
                let strict = self.config.strict_atomics && matches!(m.width, 1 | 2 | 4);
                match (strict, m.width) {
                    (true, 1) => self.ins(Instruction::I32AtomicStore8(ma(0))),
                    (true, 2) => self.ins(Instruction::I32AtomicStore16(ma(1))),
                    (true, _) => self.ins(Instruction::I32AtomicStore(ma(2))),
                    (false, 1) => self.ins(Instruction::I32Store8(ma(0))),
                    (false, 2) => self.ins(Instruction::I32Store16(ma(0))),
                    (false, _) => self.ins(Instruction::I32Store(ma(0))),
                }
                if self.config.tso_fences && !strict {
                    self.ins(Instruction::AtomicFence(Ordering::SeqCst));
                }
            }
            Val::Imm(_) => {
                self.ins(Instruction::Drop);
            }
        }
    }

    fn set_zs(&mut self, res_local: u32, width: u8) {
        self.local_get(res_local);
        self.ins(Instruction::I32Eqz);
        self.global_set(ZF);
        self.local_get(res_local);
        self.i32c((1u32 << (bits_of(width) - 1)) as i32);
        self.ins(Instruction::I32And);
        self.i32c(0);
        self.ins(Instruction::I32Ne);
        self.global_set(SF);
        self.local_get(res_local);
        self.i32c(0xff);
        self.ins(Instruction::I32And);
        self.ins(Instruction::I32Popcnt);
        self.i32c(1);
        self.ins(Instruction::I32And);
        self.ins(Instruction::I32Eqz);
        self.global_set(PF);
    }

    fn set_logic_flags(&mut self, width: u8) {
        self.set_zs(L_R, width);
        self.i32c(0);
        self.global_set(CF);
        self.i32c(0);
        self.global_set(OF);
        self.i32c(0);
        self.global_set(AF);
    }

    /// Computes CF/OF/ZF/SF/PF/AF from L_A,L_B,L_R,L_CNT (cin). is_sub selects sub/sbb.
    fn set_addsub_flags(&mut self, width: u8, is_sub: bool, write_cf: bool) {
        self.local_get(L_R);
        self.apply_mask(width);
        self.local_set(L_R);
        self.set_zs(L_R, width);
        // AF
        self.local_get(L_A);
        self.local_get(L_B);
        self.ins(Instruction::I32Xor);
        self.local_get(L_R);
        self.ins(Instruction::I32Xor);
        self.i32c(0x10);
        self.ins(Instruction::I32And);
        self.i32c(0);
        self.ins(Instruction::I32Ne);
        self.global_set(AF);
        let mask_u64 = mask_of(width) as u32 as u64 as i64;
        if write_cf {
            if is_sub {
                self.local_get(L_A);
                self.ins(Instruction::I64ExtendI32U);
                self.local_get(L_B);
                self.ins(Instruction::I64ExtendI32U);
                self.ins(Instruction::I64Sub);
                self.local_get(L_CNT);
                self.ins(Instruction::I64ExtendI32U);
                self.ins(Instruction::I64Sub);
                self.i64c(0);
                self.ins(Instruction::I64LtS);
            } else {
                self.local_get(L_A);
                self.ins(Instruction::I64ExtendI32U);
                self.local_get(L_B);
                self.ins(Instruction::I64ExtendI32U);
                self.ins(Instruction::I64Add);
                self.local_get(L_CNT);
                self.ins(Instruction::I64ExtendI32U);
                self.ins(Instruction::I64Add);
                self.i64c(mask_u64);
                self.ins(Instruction::I64GtU);
            }
            self.global_set(CF);
        }
        // OF via signed 64-bit result outside width range (sign-extend 8/16-bit inputs)
        let push_sext = |e: &mut Self, l: u32| {
            e.local_get(l);
            if width < 4 {
                e.sign_extend_from(bits_of(width) as u8);
            }
            e.ins(Instruction::I64ExtendI32S);
        };
        if is_sub {
            push_sext(self, L_A);
            push_sext(self, L_B);
            self.ins(Instruction::I64Sub);
            push_sext(self, L_CNT);
            self.ins(Instruction::I64Sub);
        } else {
            push_sext(self, L_A);
            push_sext(self, L_B);
            self.ins(Instruction::I64Add);
            push_sext(self, L_CNT);
            self.ins(Instruction::I64Add);
        }
        self.local_set(L_I64A);
        let bits = bits_of(width) as i64;
        let min = -(1i64 << (bits - 1));
        let max = (1i64 << (bits - 1)) - 1;
        self.local_get(L_I64A);
        self.i64c(min);
        self.ins(Instruction::I64LtS);
        self.local_get(L_I64A);
        self.i64c(max);
        self.ins(Instruction::I64GtS);
        self.ins(Instruction::I32Or);
        self.global_set(OF);
    }

    fn emit_cond(&mut self, cc: Cond) {
        let get = |e: &mut Self, f: u32| {
            e.global_get(f);
        };
        match cc {
            Cond::O => {
                get(self, OF);
            }
            Cond::No => {
                get(self, OF);
                self.ins(Instruction::I32Eqz);
            }
            Cond::B => {
                get(self, CF);
            }
            Cond::Ae => {
                get(self, CF);
                self.ins(Instruction::I32Eqz);
            }
            Cond::E => {
                get(self, ZF);
            }
            Cond::Ne => {
                get(self, ZF);
                self.ins(Instruction::I32Eqz);
            }
            Cond::Be => {
                get(self, CF);
                get(self, ZF);
                self.ins(Instruction::I32Or);
            }
            Cond::A => {
                get(self, CF);
                get(self, ZF);
                self.ins(Instruction::I32Or);
                self.ins(Instruction::I32Eqz);
            }
            Cond::S => {
                get(self, SF);
            }
            Cond::Ns => {
                get(self, SF);
                self.ins(Instruction::I32Eqz);
            }
            Cond::P => {
                get(self, PF);
            }
            Cond::Np => {
                get(self, PF);
                self.ins(Instruction::I32Eqz);
            }
            Cond::L => {
                get(self, SF);
                get(self, OF);
                self.ins(Instruction::I32Ne);
            }
            Cond::Ge => {
                get(self, SF);
                get(self, OF);
                self.ins(Instruction::I32Eq);
            }
            Cond::Le => {
                get(self, ZF);
                get(self, SF);
                get(self, OF);
                self.ins(Instruction::I32Ne);
                self.ins(Instruction::I32Or);
            }
            Cond::G => {
                get(self, ZF);
                self.ins(Instruction::I32Eqz);
                get(self, SF);
                get(self, OF);
                self.ins(Instruction::I32Eq);
                self.ins(Instruction::I32And);
            }
        }
    }

    fn emit_alu(&mut self, op: AluOp, width: u8, dst: Val, src: Val, write: bool) {
        self.read_val(dst);
        self.apply_mask(width);
        self.local_set(L_A);
        self.read_val(src);
        self.apply_mask(width);
        self.local_set(L_B);
        let (is_sub, cin) = match op {
            AluOp::Add | AluOp::And | AluOp::Or | AluOp::Xor => (false, false),
            AluOp::Sub => (true, false),
            AluOp::Adc => (false, true),
            AluOp::Sbb => (true, true),
        };
        if cin {
            self.global_get(CF);
            self.local_set(L_CNT);
        } else {
            self.i32c(0);
            self.local_set(L_CNT);
        }
        self.local_get(L_A);
        self.local_get(L_B);
        if cin {
            self.local_get(L_CNT);
            self.ins(Instruction::I32Add);
        }
        match op {
            AluOp::Add | AluOp::Adc => {
                self.ins(Instruction::I32Add);
            }
            AluOp::Sub | AluOp::Sbb => {
                self.ins(Instruction::I32Sub);
            }
            AluOp::And => {
                self.ins(Instruction::I32And);
            }
            AluOp::Or => {
                self.ins(Instruction::I32Or);
            }
            AluOp::Xor => {
                self.ins(Instruction::I32Xor);
            }
        }
        self.apply_mask(width);
        self.local_set(L_R);
        match op {
            AluOp::And | AluOp::Or | AluOp::Xor => self.set_logic_flags(width),
            _ => self.set_addsub_flags(width, is_sub, true),
        }
        if write {
            self.local_get(L_R);
            self.store_val(dst, width);
        }
    }

    fn push_ret(&mut self, ret: u32) {
        self.global_get(g(Reg32::Esp));
        self.i32c(4);
        self.ins(Instruction::I32Sub);
        self.global_set(g(Reg32::Esp));
        self.global_get(g(Reg32::Esp));
        self.i32c(self.loaded.addr_base.wrapping_add(ret) as i32);
        self.ins(Instruction::I32Store(ma(2)));
    }

    fn import_uses_eax_arg(&self, im: u32) -> bool {
        matches!(
            self.loaded
                .imports
                .get(im as usize)
                .map(|i| i.name.as_str()),
            Some("___tls_get_addr") | Some("__tls_get_addr")
        )
    }

    /// Emit an external call using the target already stored in local L_T.
    /// Stack layout at the host import: [esp]=ret, [esp+4]=target,
    /// [esp+8]=arg0, [esp+12]=arg1, ...; after return esp is restored and
    /// the i32 result is placed in eax.
    fn emit_external_call(&mut self, ret: u32) {
        let Some(ext) = self.extern_import else {
            self.ins(Instruction::Unreachable);
            return;
        };
        self.emit_push_local(L_T);
        self.push_ret(ret);
        self.global_get(g(Reg32::Esp));
        self.ins(Instruction::Call(ext));
        self.local_set(L_R);
        self.global_get(g(Reg32::Esp));
        self.i32c(8);
        self.ins(Instruction::I32Add);
        self.global_set(g(Reg32::Esp));
        self.local_get(L_R);
        self.global_set(g(Reg32::Eax));
    }

    fn emit_external_tail_call(&mut self, target: u32) {
        let Some(ext) = self.extern_import else {
            self.ins(Instruction::Unreachable);
            return;
        };
        // Tail call: caller's return address is already at [esp]. Insert the
        // hidden target between ret and arg0 without moving the args:
        // new esp = esp-4, [new esp]=ret, [new esp+4]=target, [new esp+8]=arg0.
        self.global_get(g(Reg32::Esp));
        self.ins(Instruction::I32Load(ma(2)));
        self.local_set(L_R);
        self.global_get(g(Reg32::Esp));
        self.i32c(4);
        self.ins(Instruction::I32Sub);
        self.global_set(g(Reg32::Esp));
        self.global_get(g(Reg32::Esp));
        self.local_get(L_R);
        self.ins(Instruction::I32Store(ma(2)));
        self.global_get(g(Reg32::Esp));
        self.i32c(target as i32);
        self.ins(Instruction::I32Store(ma_off(4, 2)));
        self.global_get(g(Reg32::Esp));
        self.ins(Instruction::Call(ext));
        self.local_set(L_R);
        self.global_get(g(Reg32::Esp));
        self.i32c(8);
        self.ins(Instruction::I32Add);
        self.global_set(g(Reg32::Esp));
        self.local_get(L_R);
        self.global_set(g(Reg32::Eax));
    }

    fn emit_call_dest(&mut self, target: u32, ret: u32) -> bool {
        if self
            .config
            .extern_range
            .map_or(false, |r| r.contains(target))
            && self.extern_import.is_some()
        {
            self.i32c(target as i32);
            self.local_set(L_T);
            self.emit_external_call(ret);
            return true;
        }
        enum D {
            Func(u32),
            Import(u32),
        }
        let dest = if let Some(t) = self.loaded.plt_targets.get(&target) {
            match t {
                Target::Internal(a) => self.func_map.get(a).map(|i| D::Func(*i as u32)),
                Target::ImportFn(i) => Some(D::Import(*i as u32)),
                Target::ImportData(_) => None,
            }
        } else if let Some(i) = self.loaded.find_import_stub(target) {
            Some(D::Import(i as u32))
        } else {
            self.func_map.get(&target).map(|i| D::Func(*i as u32))
        };
        let Some(d) = dest else {
            return false;
        };
        // i386 ___tls_get_addr passes the tls_index pointer in EAX; adapt it
        // to the cdecl (esp)->eax runtime stub by pushing it under the ret addr.
        let eax_arg = matches!(d, D::Import(im) if self.import_uses_eax_arg(im));
        if eax_arg {
            self.global_get(g(Reg32::Eax));
            self.local_set(L_T);
            self.global_get(g(Reg32::Esp));
            self.i32c(4);
            self.ins(Instruction::I32Sub);
            self.global_set(g(Reg32::Esp));
            self.global_get(g(Reg32::Esp));
            self.local_get(L_T);
            self.ins(Instruction::I32Store(ma(2)));
        }
        self.push_ret(ret);
        match d {
            D::Func(fi) => {
                self.ins(Instruction::Call(self.n_imports as u32 + 1 + fi));
            }
            D::Import(im) => {
                let eax_arg = self.import_uses_eax_arg(im);
                self.global_get(g(Reg32::Esp));
                self.ins(Instruction::Call(im));
                self.local_set(L_T);
                self.global_get(g(Reg32::Esp));
                self.i32c(if eax_arg { 8 } else { 4 });
                self.ins(Instruction::I32Add);
                self.global_set(g(Reg32::Esp));
                self.local_get(L_T);
                self.global_set(g(Reg32::Eax));
            }
        }
        true
    }

    fn emit_tail_call(&mut self, target: u32) {
        if self
            .config
            .extern_range
            .map_or(false, |r| r.contains(target))
            && self.extern_import.is_some()
        {
            self.emit_external_tail_call(target);
            self.ins(Instruction::Return);
            return;
        }
        let mut done = false;
        if let Some(t) = self.loaded.plt_targets.get(&target) {
            match t {
                Target::Internal(a) => {
                    if let Some(fi) = self.func_map.get(a) {
                        self.ins(Instruction::Call(self.n_imports as u32 + 1 + *fi as u32));
                        done = true;
                    }
                }
                Target::ImportFn(i) => {
                    self.global_get(g(Reg32::Esp));
                    self.ins(Instruction::Call(*i as u32));
                    self.local_set(L_T);
                    self.global_get(g(Reg32::Esp));
                    self.i32c(4);
                    self.ins(Instruction::I32Add);
                    self.global_set(g(Reg32::Esp));
                    self.local_get(L_T);
                    self.global_set(g(Reg32::Eax));
                    done = true;
                }
                _ => {}
            }
        } else if let Some(i) = self.loaded.find_import_stub(target) {
            self.global_get(g(Reg32::Esp));
            self.ins(Instruction::Call(i as u32));
            self.local_set(L_T);
            self.global_get(g(Reg32::Esp));
            self.i32c(4);
            self.ins(Instruction::I32Add);
            self.global_set(g(Reg32::Esp));
            self.local_get(L_T);
            self.global_set(g(Reg32::Eax));
            done = true;
        } else if let Some(fi) = self.func_map.get(&target) {
            self.ins(Instruction::Call(self.n_imports as u32 + 1 + *fi as u32));
            done = true;
        }
        if done {
            self.ins(Instruction::Return);
        } else {
            self.ins(Instruction::Unreachable);
        }
    }

    fn emit_indirect_call(&mut self, target: Val, ret: u32) {
        self.read_val(target);
        self.local_set(L_T);
        self.ins(Instruction::Block(BlockType::Empty));
        if let (Some(range), Some(_)) = (self.config.extern_range, self.extern_import) {
            self.local_get(L_T);
            self.i32c(range.base as i32);
            self.ins(Instruction::I32GeU);
            let end = range.end_exclusive();
            if end <= u32::MAX as u64 {
                self.local_get(L_T);
                self.i32c(end as u32 as i32);
                self.ins(Instruction::I32LtU);
                self.ins(Instruction::I32And);
            }
            self.ins(Instruction::If(BlockType::Empty));
            self.emit_external_call(ret);
            self.ins(Instruction::Br(1));
            self.ins(Instruction::End);
        }
        let entries: Vec<(u32, usize)> = self.func_map.iter().map(|(a, i)| (*a, *i)).collect();
        for (addr, fi) in entries {
            self.local_get(L_T);
            self.i32c(self.loaded.addr_base.wrapping_add(addr) as i32);
            self.ins(Instruction::I32Eq);
            self.ins(Instruction::If(BlockType::Empty));
            self.push_ret(ret);
            self.ins(Instruction::Call(self.n_imports as u32 + 1 + fi as u32));
            self.ins(Instruction::Br(1));
            self.ins(Instruction::End);
        }
        for (ii, im) in self.loaded.imports.iter().enumerate() {
            self.local_get(L_T);
            self.i32c(im.stub_addr as i32);
            self.ins(Instruction::I32Eq);
            self.ins(Instruction::If(BlockType::Empty));
            self.push_ret(ret);
            self.global_get(g(Reg32::Esp));
            self.ins(Instruction::Call(ii as u32));
            self.local_set(L_R);
            self.global_get(g(Reg32::Esp));
            self.i32c(4);
            self.ins(Instruction::I32Add);
            self.global_set(g(Reg32::Esp));
            self.local_get(L_R);
            self.global_set(g(Reg32::Eax));
            self.ins(Instruction::Br(1));
            self.ins(Instruction::End);
        }
        self.ins(Instruction::Unreachable);
        self.ins(Instruction::End);
    }

    fn xmm_get(&mut self, r: u8) {
        self.global_get(xg(r));
    }
    fn xmm_set(&mut self, r: u8) {
        self.global_set(xg(r));
    }

    fn xval(&mut self, v: SseVal, width: u8) {
        match v {
            SseVal::Xmm(r) => self.xmm_get(r),
            SseVal::Mem(m) => {
                self.emit_addr(m);
                match width {
                    4 => {
                        self.ins(Instruction::V128Load32Zero(ma(0)));
                    }
                    8 => {
                        self.ins(Instruction::V128Load64Zero(ma(0)));
                    }
                    _ => {
                        self.ins(Instruction::V128Load(ma(4)));
                    }
                }
            }
        }
    }

    fn scalar_f32(&mut self, v: SseVal, width: u8) {
        match v {
            SseVal::Xmm(r) => {
                self.xmm_get(r);
                self.ins(Instruction::F32x4ExtractLane(0));
            }
            SseVal::Mem(m) => {
                self.emit_addr(m);
                let _ = width;
                self.ins(Instruction::F32Load(ma(2)));
            }
        }
    }
    fn scalar_f64(&mut self, v: SseVal, width: u8) {
        match v {
            SseVal::Xmm(r) => {
                self.xmm_get(r);
                self.ins(Instruction::F64x2ExtractLane(0));
            }
            SseVal::Mem(m) => {
                self.emit_addr(m);
                let _ = width;
                self.ins(Instruction::F64Load(ma(3)));
            }
        }
    }

    fn emit_sse(&mut self, op: SseOp) {
        match op {
            SseOp::Mov {
                dst,
                src,
                scalar,
                zero_upper,
            } => match (dst, src) {
                (SseVal::Xmm(d), SseVal::Xmm(s)) => {
                    if let Some(sw) = scalar {
                        if zero_upper && sw == 8 {
                            self.ins(Instruction::V128Const(0));
                            self.xmm_get(s);
                            self.ins(Instruction::I64x2ExtractLane(0));
                            self.ins(Instruction::I64x2ReplaceLane(0));
                        } else if sw == 4 {
                            self.xmm_get(d);
                            self.xmm_get(s);
                            self.ins(Instruction::F32x4ExtractLane(0));
                            self.ins(Instruction::F32x4ReplaceLane(0));
                        } else {
                            self.xmm_get(d);
                            self.xmm_get(s);
                            self.ins(Instruction::I64x2ExtractLane(0));
                            self.ins(Instruction::I64x2ReplaceLane(0));
                        }
                    } else {
                        self.xmm_get(s);
                    }
                    self.xmm_set(d);
                }
                (SseVal::Xmm(d), SseVal::Mem(m)) => {
                    self.emit_addr(m);
                    match scalar {
                        Some(4) => {
                            self.ins(Instruction::V128Load32Zero(ma(0)));
                        }
                        Some(8) => {
                            self.ins(Instruction::V128Load64Zero(ma(0)));
                        }
                        _ => {
                            self.ins(Instruction::V128Load(ma(4)));
                        }
                    }
                    self.xmm_set(d);
                }
                (SseVal::Mem(m), SseVal::Xmm(s)) => {
                    self.emit_addr(m);
                    match scalar {
                        Some(4) => {
                            self.xmm_get(s);
                            self.ins(Instruction::F32x4ExtractLane(0));
                            self.ins(Instruction::F32Store(ma(2)));
                        }
                        Some(8) => {
                            self.xmm_get(s);
                            self.ins(Instruction::F64x2ExtractLane(0));
                            self.ins(Instruction::F64Store(ma(3)));
                        }
                        _ => {
                            self.xmm_get(s);
                            self.ins(Instruction::V128Store(ma(4)));
                        }
                    }
                    if self.config.tso_fences {
                        self.ins(Instruction::AtomicFence(Ordering::SeqCst));
                    }
                }
                (SseVal::Mem(_), SseVal::Mem(_)) => {
                    self.ins(Instruction::Unreachable);
                }
            },
            SseOp::Logic { kind, dst, src } => {
                if matches!(kind, SseLogicKind::AndNot) {
                    self.xval(src, 16);
                    self.xmm_get(dst);
                    self.ins(Instruction::V128AndNot);
                } else {
                    self.xmm_get(dst);
                    self.xval(src, 16);
                    self.ins(match kind {
                        SseLogicKind::And => Instruction::V128And,
                        SseLogicKind::Or => Instruction::V128Or,
                        SseLogicKind::Xor => Instruction::V128Xor,
                        SseLogicKind::AndNot => unreachable!(),
                    });
                }
                self.xmm_set(dst);
            }
            SseOp::Bin {
                kind,
                dst,
                src,
                scalar,
                double,
            } => {
                let scalar = scalar.unwrap_or(0);
                if scalar == 0 {
                    if matches!(kind, SseBinKind::Sqrt) {
                        self.xval(src, 16);
                        self.ins(if double {
                            Instruction::F64x2Sqrt
                        } else {
                            Instruction::F32x4Sqrt
                        });
                    } else {
                        self.xmm_get(dst);
                        self.xval(src, 16);
                        self.ins(match (kind, double) {
                            (SseBinKind::Add, false) => Instruction::F32x4Add,
                            (SseBinKind::Add, true) => Instruction::F64x2Add,
                            (SseBinKind::Sub, false) => Instruction::F32x4Sub,
                            (SseBinKind::Sub, true) => Instruction::F64x2Sub,
                            (SseBinKind::Mul, false) => Instruction::F32x4Mul,
                            (SseBinKind::Mul, true) => Instruction::F64x2Mul,
                            (SseBinKind::Div, false) => Instruction::F32x4Div,
                            (SseBinKind::Div, true) => Instruction::F64x2Div,
                            (SseBinKind::Min, false) => Instruction::F32x4Min,
                            (SseBinKind::Min, true) => Instruction::F64x2Min,
                            (SseBinKind::Max, false) => Instruction::F32x4Max,
                            (SseBinKind::Max, true) => Instruction::F64x2Max,
                            _ => Instruction::Unreachable,
                        });
                    }
                    self.xmm_set(dst);
                } else if double {
                    if matches!(kind, SseBinKind::Sqrt) {
                        self.xmm_get(dst);
                        self.scalar_f64(src, 8);
                        self.ins(Instruction::F64Sqrt);
                        self.ins(Instruction::F64x2ReplaceLane(0));
                    } else {
                        self.xmm_get(dst);
                        self.xmm_get(dst);
                        self.ins(Instruction::F64x2ExtractLane(0));
                        self.scalar_f64(src, 8);
                        self.ins(match kind {
                            SseBinKind::Add => Instruction::F64Add,
                            SseBinKind::Sub => Instruction::F64Sub,
                            SseBinKind::Mul => Instruction::F64Mul,
                            SseBinKind::Div => Instruction::F64Div,
                            SseBinKind::Min => Instruction::F64Min,
                            SseBinKind::Max => Instruction::F64Max,
                            _ => Instruction::Unreachable,
                        });
                        self.ins(Instruction::F64x2ReplaceLane(0));
                    }
                    self.xmm_set(dst);
                } else {
                    if matches!(kind, SseBinKind::Sqrt) {
                        self.xmm_get(dst);
                        self.scalar_f32(src, 4);
                        self.ins(Instruction::F32Sqrt);
                        self.ins(Instruction::F32x4ReplaceLane(0));
                    } else {
                        self.xmm_get(dst);
                        self.xmm_get(dst);
                        self.ins(Instruction::F32x4ExtractLane(0));
                        self.scalar_f32(src, 4);
                        self.ins(match kind {
                            SseBinKind::Add => Instruction::F32Add,
                            SseBinKind::Sub => Instruction::F32Sub,
                            SseBinKind::Mul => Instruction::F32Mul,
                            SseBinKind::Div => Instruction::F32Div,
                            SseBinKind::Min => Instruction::F32Min,
                            SseBinKind::Max => Instruction::F32Max,
                            _ => Instruction::Unreachable,
                        });
                        self.ins(Instruction::F32x4ReplaceLane(0));
                    }
                    self.xmm_set(dst);
                }
            }
            SseOp::Int {
                kind,
                lane,
                dst,
                src,
            } => {
                self.xmm_get(dst);
                self.xval(src, 16);
                let ins = match (kind, lane) {
                    (SseIntKind::Add, 8) => Instruction::I8x16Add,
                    (SseIntKind::Add, 16) => Instruction::I16x8Add,
                    (SseIntKind::Add, 32) => Instruction::I32x4Add,
                    (SseIntKind::Add, 64) => Instruction::I64x2Add,
                    (SseIntKind::Sub, 8) => Instruction::I8x16Sub,
                    (SseIntKind::Sub, 16) => Instruction::I16x8Sub,
                    (SseIntKind::Sub, 32) => Instruction::I32x4Sub,
                    (SseIntKind::Sub, 64) => Instruction::I64x2Sub,
                    (SseIntKind::Mul, 16) => Instruction::I16x8Mul,
                    (SseIntKind::Mul, 32) => Instruction::I32x4Mul,
                    (SseIntKind::Mul, 64) => Instruction::I64x2Mul,
                    (SseIntKind::Eq, 8) => Instruction::I8x16Eq,
                    (SseIntKind::Eq, 16) => Instruction::I16x8Eq,
                    (SseIntKind::Eq, 32) => Instruction::I32x4Eq,
                    (SseIntKind::Eq, 64) => Instruction::I64x2Eq,
                    (SseIntKind::Gt, 8) => Instruction::I8x16GtS,
                    (SseIntKind::Gt, 16) => Instruction::I16x8GtS,
                    (SseIntKind::Gt, 32) => Instruction::I32x4GtS,
                    (SseIntKind::Gt, 64) => Instruction::I64x2GtS,
                    (SseIntKind::AddSatS, 8) => Instruction::I8x16AddSatS,
                    (SseIntKind::AddSatS, 16) => Instruction::I16x8AddSatS,
                    (SseIntKind::AddSatU, 8) => Instruction::I8x16AddSatU,
                    (SseIntKind::AddSatU, 16) => Instruction::I16x8AddSatU,
                    (SseIntKind::SubSatS, 8) => Instruction::I8x16SubSatS,
                    (SseIntKind::SubSatS, 16) => Instruction::I16x8SubSatS,
                    (SseIntKind::SubSatU, 8) => Instruction::I8x16SubSatU,
                    (SseIntKind::SubSatU, 16) => Instruction::I16x8SubSatU,
                    _ => Instruction::Unreachable,
                };
                self.ins(ins);
                self.xmm_set(dst);
            }
            SseOp::Shift {
                lane,
                left,
                arithmetic,
                dst,
                imm,
            } => {
                self.xmm_get(dst);
                self.i32c(imm as i32);
                let ins = match (lane, left, arithmetic) {
                    (8, true, _) => Instruction::I8x16Shl,
                    (8, false, true) => Instruction::I8x16ShrS,
                    (8, false, false) => Instruction::I8x16ShrU,
                    (16, true, _) => Instruction::I16x8Shl,
                    (16, false, true) => Instruction::I16x8ShrS,
                    (16, false, false) => Instruction::I16x8ShrU,
                    (32, true, _) => Instruction::I32x4Shl,
                    (32, false, true) => Instruction::I32x4ShrS,
                    (32, false, false) => Instruction::I32x4ShrU,
                    (64, true, _) => Instruction::I64x2Shl,
                    (64, false, true) => Instruction::I64x2ShrS,
                    _ => Instruction::I64x2ShrU,
                };
                self.ins(ins);
                self.xmm_set(dst);
            }
            SseOp::ByteShift { left, dst, imm } => {
                let imm = imm as usize;
                let mut mask = [0u8; 16];
                for i in 0..16usize {
                    mask[i] = if left {
                        if i >= imm { (i - imm) as u8 } else { 16 }
                    } else if i + imm < 16 {
                        (i + imm) as u8
                    } else {
                        16
                    };
                }
                self.xmm_get(dst);
                self.ins(Instruction::V128Const(0));
                self.ins(Instruction::I8x16Shuffle(mask));
                self.xmm_set(dst);
            }
            SseOp::Cmp {
                kind,
                dst,
                src,
                scalar,
                double,
            } => {
                let ins = match (kind, double) {
                    (SseCmpKind::Eq, false) => Instruction::F32x4Eq,
                    (SseCmpKind::Eq, true) => Instruction::F64x2Eq,
                    (SseCmpKind::Lt, false) => Instruction::F32x4Lt,
                    (SseCmpKind::Lt, true) => Instruction::F64x2Lt,
                    (SseCmpKind::Le, false) => Instruction::F32x4Le,
                    (SseCmpKind::Le, true) => Instruction::F64x2Le,
                    (SseCmpKind::Ne, false) => Instruction::F32x4Ne,
                    (SseCmpKind::Ne, true) => Instruction::F64x2Ne,
                };
                self.xmm_get(dst);
                self.xval(src, scalar.unwrap_or(16));
                self.ins(ins);
                if scalar.is_some() {
                    let maskv: i128 = if double {
                        0x0000000000000000_FFFFFFFFFFFFFFFFu128 as i128
                    } else {
                        0x00000000_00000000_00000000_FFFFFFFFu128 as i128
                    };
                    self.ins(Instruction::V128Const(maskv));
                    self.ins(Instruction::V128Bitselect);
                }
                self.xmm_set(dst);
            }
            SseOp::Cvt { kind, dst, src } => {
                match kind {
                    SseCvtKind::F32ToF64 => {
                        self.xmm_get(dst);
                        match src {
                            SseVal::Xmm(r) => {
                                self.xmm_get(r);
                                self.ins(Instruction::F32x4ExtractLane(0));
                            }
                            SseVal::Mem(m) => {
                                self.emit_addr(m);
                                self.ins(Instruction::F32Load(ma(2)));
                            }
                        }
                        self.ins(Instruction::F64PromoteF32);
                        self.ins(Instruction::F64x2ReplaceLane(0));
                    }
                    SseCvtKind::F64ToF32 => {
                        self.xmm_get(dst);
                        match src {
                            SseVal::Xmm(r) => {
                                self.xmm_get(r);
                                self.ins(Instruction::F64x2ExtractLane(0));
                            }
                            SseVal::Mem(m) => {
                                self.emit_addr(m);
                                self.ins(Instruction::F64Load(ma(3)));
                            }
                        }
                        self.ins(Instruction::F32DemoteF64);
                        self.ins(Instruction::F32x4ReplaceLane(0));
                    }
                    SseCvtKind::I32x4ToF32x4 => {
                        self.xval(src, 16);
                        self.ins(Instruction::F32x4ConvertI32x4S);
                    }
                    SseCvtKind::I32x4ToF64x2 => {
                        self.xval(src, 8);
                        self.ins(Instruction::F64x2ConvertLowI32x4S);
                    }
                    SseCvtKind::F32x4ToI32x4Trunc => {
                        self.xval(src, 16);
                        self.ins(Instruction::I32x4TruncSatF32x4S);
                    }
                    _ => {
                        self.ins(Instruction::Unreachable);
                    }
                }
                self.xmm_set(dst);
            }
            SseOp::CvtGpr { kind, dst, src } => {
                self.xmm_get(dst);
                self.read_val(src);
                self.sign_extend_from(32);
                self.ins(if kind == SseCvtKind::I32ToF32 {
                    Instruction::F32ConvertI32S
                } else {
                    Instruction::F64ConvertI32S
                });
                if kind == SseCvtKind::I32ToF32 {
                    self.ins(Instruction::F32x4ReplaceLane(0));
                } else {
                    self.ins(Instruction::F64x2ReplaceLane(0));
                }
                self.xmm_set(dst);
            }
            SseOp::CvtToGpr { kind, dst, src } => {
                let sw = match kind {
                    SseCvtKind::F32ToI32Trunc | SseCvtKind::F32ToI32Round => 4,
                    _ => 8,
                };
                if sw == 4 {
                    match src {
                        SseVal::Xmm(r) => {
                            self.xmm_get(r);
                            self.ins(Instruction::F32x4ExtractLane(0));
                        }
                        SseVal::Mem(m) => {
                            self.emit_addr(m);
                            self.ins(Instruction::F32Load(ma(2)));
                        }
                    }
                    if kind == SseCvtKind::F32ToI32Round {
                        self.ins(Instruction::F32Nearest);
                    }
                    self.ins(Instruction::I32TruncSatF32S);
                } else {
                    match src {
                        SseVal::Xmm(r) => {
                            self.xmm_get(r);
                            self.ins(Instruction::F64x2ExtractLane(0));
                        }
                        SseVal::Mem(m) => {
                            self.emit_addr(m);
                            self.ins(Instruction::F64Load(ma(3)));
                        }
                    }
                    if kind == SseCvtKind::F64ToI32Round {
                        self.ins(Instruction::F64Nearest);
                    }
                    self.ins(Instruction::I32TruncSatF64S);
                }
                self.write_reg(dst);
            }
            SseOp::Movd {
                to_xmm,
                width,
                xmm,
                other,
            } => {
                if to_xmm {
                    self.ins(Instruction::V128Const(0));
                    match other {
                        Val::Reg(r) => {
                            self.read_reg(r);
                            if width == 8 {
                                self.ins(Instruction::I64ExtendI32U);
                            }
                        }
                        Val::Imm(i) => {
                            if width == 8 {
                                self.i64c(i as i32 as i64);
                            } else {
                                self.i32c(i as i32);
                            }
                        }
                        Val::Mem(m) => {
                            self.emit_addr(m);
                            if width == 8 {
                                self.ins(Instruction::I64Load(ma(3)));
                            } else {
                                self.ins(Instruction::I32Load(ma(2)));
                            }
                        }
                    }
                    self.ins(if width == 8 {
                        Instruction::I64x2ReplaceLane(0)
                    } else {
                        Instruction::I32x4ReplaceLane(0)
                    });
                    self.xmm_set(xmm);
                } else {
                    self.xmm_get(xmm);
                    if width == 8 {
                        self.ins(Instruction::I64x2ExtractLane(0));
                        match other {
                            Val::Mem(m) => {
                                self.local_set(L_I64A);
                                self.emit_addr(m);
                                self.local_get(L_I64A);
                                self.ins(Instruction::I64Store(ma(3)));
                                if self.config.tso_fences {
                                    self.ins(Instruction::AtomicFence(Ordering::SeqCst));
                                }
                            }
                            Val::Reg(r) => {
                                self.ins(Instruction::I32WrapI64);
                                self.write_reg(r);
                            }
                            Val::Imm(_) => {
                                self.ins(Instruction::Drop);
                            }
                        }
                    } else {
                        self.ins(Instruction::I32x4ExtractLane(0));
                        self.store_val(other, 4);
                    }
                }
            }
            SseOp::Ucomi { double, a, b } => {
                self.i32c(0);
                self.global_set(OF);
                self.i32c(0);
                self.global_set(SF);
                self.i32c(0);
                self.global_set(AF);
                // put a bits in L_A (or L_I64A), b bits in L_B (or L_I64B)
                if double {
                    match a {
                        SseVal::Xmm(r) => {
                            self.xmm_get(r);
                            self.ins(Instruction::F64x2ExtractLane(0));
                        }
                        SseVal::Mem(m) => {
                            self.emit_addr(m);
                            self.ins(Instruction::F64Load(ma(3)));
                        }
                    }
                    self.ins(Instruction::I64ReinterpretF64);
                    self.local_set(L_I64A);
                    match b {
                        SseVal::Xmm(r) => {
                            self.xmm_get(r);
                            self.ins(Instruction::F64x2ExtractLane(0));
                        }
                        SseVal::Mem(m) => {
                            self.emit_addr(m);
                            self.ins(Instruction::F64Load(ma(3)));
                        }
                    }
                    self.ins(Instruction::I64ReinterpretF64);
                    self.local_set(L_I64B);
                    // unordered = a!=a || b!=b
                    self.local_get(L_I64A);
                    self.ins(Instruction::F64ReinterpretI64);
                    self.local_get(L_I64A);
                    self.ins(Instruction::F64ReinterpretI64);
                    self.ins(Instruction::F64Ne);
                    self.local_get(L_I64B);
                    self.ins(Instruction::F64ReinterpretI64);
                    self.local_get(L_I64B);
                    self.ins(Instruction::F64ReinterpretI64);
                    self.ins(Instruction::F64Ne);
                    self.ins(Instruction::I32Or);
                } else {
                    match a {
                        SseVal::Xmm(r) => {
                            self.xmm_get(r);
                            self.ins(Instruction::F32x4ExtractLane(0));
                        }
                        SseVal::Mem(m) => {
                            self.emit_addr(m);
                            self.ins(Instruction::F32Load(ma(2)));
                        }
                    }
                    self.ins(Instruction::I32ReinterpretF32);
                    self.local_set(L_A);
                    match b {
                        SseVal::Xmm(r) => {
                            self.xmm_get(r);
                            self.ins(Instruction::F32x4ExtractLane(0));
                        }
                        SseVal::Mem(m) => {
                            self.emit_addr(m);
                            self.ins(Instruction::F32Load(ma(2)));
                        }
                    }
                    self.ins(Instruction::I32ReinterpretF32);
                    self.local_set(L_B);
                    self.local_get(L_A);
                    self.ins(Instruction::F32ReinterpretI32);
                    self.local_get(L_A);
                    self.ins(Instruction::F32ReinterpretI32);
                    self.ins(Instruction::F32Ne);
                    self.local_get(L_B);
                    self.ins(Instruction::F32ReinterpretI32);
                    self.local_get(L_B);
                    self.ins(Instruction::F32ReinterpretI32);
                    self.ins(Instruction::F32Ne);
                    self.ins(Instruction::I32Or);
                }
                self.local_set(L_T); // unordered flag
                let (eq_ins, lt_ins) = if double {
                    (Instruction::F64Eq, Instruction::F64Lt)
                } else {
                    (Instruction::F32Eq, Instruction::F32Lt)
                };
                // compute gt/lt/eq from locals
                // ZF = !unordered && eq, PF=unordered, CF = unordered || (!unordered && lt)
                // eq/lt predicates computed into L_R and L_CNT using bit ops
                if double {
                    self.local_get(L_I64A);
                    self.ins(Instruction::F64ReinterpretI64);
                    self.local_get(L_I64B);
                    self.ins(Instruction::F64ReinterpretI64);
                } else {
                    self.local_get(L_A);
                    self.ins(Instruction::F32ReinterpretI32);
                    self.local_get(L_B);
                    self.ins(Instruction::F32ReinterpretI32);
                }
                self.ins(eq_ins);
                self.local_set(L_R);
                if double {
                    self.local_get(L_I64A);
                    self.ins(Instruction::F64ReinterpretI64);
                    self.local_get(L_I64B);
                    self.ins(Instruction::F64ReinterpretI64);
                } else {
                    self.local_get(L_A);
                    self.ins(Instruction::F32ReinterpretI32);
                    self.local_get(L_B);
                    self.ins(Instruction::F32ReinterpretI32);
                }
                self.ins(lt_ins);
                self.local_set(L_CNT);
                // PF = unordered
                self.local_get(L_T);
                self.global_set(PF);
                // ZF = unordered | eq (unordered sets ZF=PF=CF=1)
                self.local_get(L_T);
                self.local_get(L_R);
                self.ins(Instruction::I32Or);
                self.global_set(ZF);
                // CF = unordered | lt (lt false if NaN)
                self.local_get(L_T);
                self.local_get(L_CNT);
                self.ins(Instruction::I32Or);
                self.global_set(CF);
            }
            SseOp::Movmsk { double, dst, src } => {
                self.xmm_get(src);
                self.ins(if double {
                    Instruction::I64x2Bitmask
                } else {
                    Instruction::I32x4Bitmask
                });
                self.write_reg(dst);
            }
            SseOp::Shuffle { mask, dst, src } => {
                self.xmm_get(dst);
                self.xval(src, 16);
                self.ins(Instruction::I8x16Shuffle(mask));
                self.xmm_set(dst);
            }
            SseOp::MovLane {
                high,
                load,
                xmm,
                mem,
            } => {
                let lane = if high { 1 } else { 0 };
                if load {
                    self.xmm_get(xmm);
                    self.emit_addr(mem);
                    self.ins(Instruction::I64Load(ma(3)));
                    self.ins(Instruction::I64x2ReplaceLane(lane));
                    self.xmm_set(xmm);
                } else {
                    self.emit_addr(mem);
                    self.xmm_get(xmm);
                    self.ins(Instruction::I64x2ExtractLane(lane));
                    self.ins(Instruction::I64Store(ma(3)));
                    if self.config.tso_fences {
                        self.ins(Instruction::AtomicFence(Ordering::SeqCst));
                    }
                }
            }
        }
    }

    fn emit_unaligned_helper(&mut self, op: i32, width: u8) {
        self.i32c(op);
        self.i32c(width as i32);
        self.local_get(L_ADDR);
        self.local_get(L_R);
        if width == 8 {
            self.local_get(L_T);
        } else {
            self.i32c(0);
        }
        self.local_get(L_A);
        if width == 8 {
            self.local_get(L_B);
        } else {
            self.i32c(0);
        }
        match self.helper_idx {
            Some(h) => self.ins(Instruction::Call(h)),
            None => self.ins(Instruction::Unreachable),
        }
    }

    fn emit_rmw_ins(&mut self, kind: AtomicKind, width: u8) {
        let a = ma(atomic_align(width));
        let ins = match (kind, width) {
            (AtomicKind::Add, 1) => Instruction::I32AtomicRmw8AddU(a),
            (AtomicKind::Add, 2) => Instruction::I32AtomicRmw16AddU(a),
            (AtomicKind::Add, 4) => Instruction::I32AtomicRmwAdd(a),
            (AtomicKind::Or, 1) => Instruction::I32AtomicRmw8OrU(a),
            (AtomicKind::Or, 2) => Instruction::I32AtomicRmw16OrU(a),
            (AtomicKind::Or, 4) => Instruction::I32AtomicRmwOr(a),
            (AtomicKind::And, 1) => Instruction::I32AtomicRmw8AndU(a),
            (AtomicKind::And, 2) => Instruction::I32AtomicRmw16AndU(a),
            (AtomicKind::And, 4) => Instruction::I32AtomicRmwAnd(a),
            (AtomicKind::Sub, 1) => Instruction::I32AtomicRmw8SubU(a),
            (AtomicKind::Sub, 2) => Instruction::I32AtomicRmw16SubU(a),
            (AtomicKind::Sub, 4) => Instruction::I32AtomicRmwSub(a),
            (AtomicKind::Xor, 1) => Instruction::I32AtomicRmw8XorU(a),
            (AtomicKind::Xor, 2) => Instruction::I32AtomicRmw16XorU(a),
            (AtomicKind::Xor, 4) => Instruction::I32AtomicRmwXor(a),
            (AtomicKind::Xchg, 1) => Instruction::I32AtomicRmw8XchgU(a),
            (AtomicKind::Xchg, 2) => Instruction::I32AtomicRmw16XchgU(a),
            (AtomicKind::Xchg, 4) => Instruction::I32AtomicRmwXchg(a),
            _ => Instruction::Unreachable,
        };
        self.ins(ins);
    }

    fn emit_atomic_load_ins(&mut self, width: u8) {
        let a = ma(atomic_align(width));
        let ins = match width {
            1 => Instruction::I32AtomicLoad8U(a),
            2 => Instruction::I32AtomicLoad16U(a),
            _ => Instruction::I32AtomicLoad(a),
        };
        self.ins(ins);
    }

    fn emit_cmpxchg_ins(&mut self, width: u8) {
        let a = ma(atomic_align(width));
        let ins = match width {
            1 => Instruction::I32AtomicRmw8CmpxchgU(a),
            2 => Instruction::I32AtomicRmw16CmpxchgU(a),
            _ => Instruction::I32AtomicRmwCmpxchg(a),
        };
        self.ins(ins);
    }

    fn emit_rmw_old(&mut self, kind: AtomicKind, width: u8, op_id: i32) {
        let a = ma(atomic_align(width));
        let _ = a;
        self.local_get(L_ADDR);
        self.i32c(width as i32 - 1);
        self.ins(Instruction::I32And);
        self.ins(Instruction::If(BlockType::Empty));
        self.local_get(L_SRC);
        self.local_set(L_R);
        self.emit_unaligned_helper(op_id, width);
        self.ins(Instruction::I32WrapI64);
        self.local_set(L_OLD);
        self.ins(Instruction::Else);
        self.local_get(L_ADDR);
        self.local_get(L_SRC);
        self.emit_rmw_ins(kind, width);
        self.local_set(L_OLD);
        self.ins(Instruction::End);
    }

    fn emit_load_old(&mut self, width: u8) {
        self.local_get(L_ADDR);
        self.i32c(width as i32 - 1);
        self.ins(Instruction::I32And);
        self.ins(Instruction::If(BlockType::Empty));
        self.i32c(0);
        self.local_set(L_R);
        self.i32c(0);
        self.local_set(L_A);
        self.emit_unaligned_helper(8, width);
        self.ins(Instruction::I32WrapI64);
        self.local_set(L_OLD);
        self.ins(Instruction::Else);
        self.local_get(L_ADDR);
        self.emit_atomic_load_ins(width);
        self.local_set(L_OLD);
        self.ins(Instruction::End);
    }

    fn emit_cmpxchg_old(&mut self, width: u8) {
        self.local_get(L_ADDR);
        self.i32c(width as i32 - 1);
        self.ins(Instruction::I32And);
        self.ins(Instruction::If(BlockType::Empty));
        self.emit_unaligned_helper(7, width);
        self.ins(Instruction::I32WrapI64);
        self.local_set(L_OLD);
        self.ins(Instruction::Else);
        self.local_get(L_ADDR);
        self.local_get(L_A);
        self.local_get(L_R);
        self.emit_cmpxchg_ins(width);
        self.local_set(L_OLD);
        self.ins(Instruction::End);
    }

    fn emit_cas_loop(&mut self, width: u8, mode: CasMode) {
        self.ins(Instruction::Block(BlockType::Empty));
        self.ins(Instruction::Loop(BlockType::Empty));
        self.emit_load_old(width);
        match mode {
            CasMode::Neg => {
                self.i32c(0);
                self.local_get(L_OLD);
                self.ins(Instruction::I32Sub);
            }
            CasMode::Adc | CasMode::Sbb => {
                self.local_get(L_OLD);
                self.local_get(L_SRC);
                self.ins(if matches!(mode, CasMode::Adc) {
                    Instruction::I32Add
                } else {
                    Instruction::I32Sub
                });
                self.local_get(L_CIN);
                self.ins(if matches!(mode, CasMode::Adc) {
                    Instruction::I32Add
                } else {
                    Instruction::I32Sub
                });
            }
            CasMode::BitSet | CasMode::BitReset | CasMode::BitFlip => {
                self.local_get(L_OLD);
                match mode {
                    CasMode::BitSet => {
                        self.local_get(L_SRC);
                        self.ins(Instruction::I32Or);
                    }
                    CasMode::BitReset => {
                        self.local_get(L_SRC);
                        self.i32c(-1);
                        self.ins(Instruction::I32Xor);
                        self.ins(Instruction::I32And);
                    }
                    _ => {
                        self.local_get(L_SRC);
                        self.ins(Instruction::I32Xor);
                    }
                }
            }
        }
        self.apply_mask(width);
        self.local_set(L_R);
        self.local_get(L_OLD);
        self.local_set(L_A);
        self.emit_cmpxchg_old(width);
        self.local_get(L_OLD);
        self.local_get(L_A);
        self.ins(Instruction::I32Eq);
        self.ins(Instruction::BrIf(1));
        self.ins(Instruction::Br(0));
        self.ins(Instruction::End);
        self.ins(Instruction::End);
    }

    fn emit_atomic_flags(&mut self, kind: AtomicKind, width: u8) {
        self.local_get(L_OLD);
        self.local_set(L_A);
        if matches!(kind, AtomicKind::Inc | AtomicKind::Dec) {
            self.i32c(1);
            self.local_set(L_B);
        } else {
            self.local_get(L_SRC);
            self.local_set(L_B);
        }
        self.local_get(L_A);
        match kind {
            AtomicKind::Add | AtomicKind::Xadd | AtomicKind::Inc => {
                self.local_get(L_B);
                self.ins(Instruction::I32Add);
            }
            AtomicKind::Sub | AtomicKind::Dec => {
                self.local_get(L_B);
                self.ins(Instruction::I32Sub);
            }
            AtomicKind::And => {
                self.local_get(L_B);
                self.ins(Instruction::I32And);
            }
            AtomicKind::Or => {
                self.local_get(L_B);
                self.ins(Instruction::I32Or);
            }
            AtomicKind::Xor => {
                self.local_get(L_B);
                self.ins(Instruction::I32Xor);
            }
            _ => {
                self.local_get(L_B);
            }
        }
        self.apply_mask(width);
        self.local_set(L_R);
        match kind {
            AtomicKind::And | AtomicKind::Or | AtomicKind::Xor => self.set_logic_flags(width),
            AtomicKind::Inc | AtomicKind::Dec => {
                self.i32c(0);
                self.local_set(L_CNT);
                self.set_addsub_flags(width, matches!(kind, AtomicKind::Dec), false);
            }
            _ => {
                self.i32c(0);
                self.local_set(L_CNT);
                self.set_addsub_flags(width, matches!(kind, AtomicKind::Sub), true);
            }
        }
    }

    fn emit_reg_atomic(&mut self, kind: AtomicKind, width: u8, dst: RegRef, src: Val) {
        use AtomicKind::*;
        match kind {
            Xadd => {
                self.read_reg(dst);
                self.apply_mask(width);
                self.local_set(L_OLD);
                self.read_val(src);
                self.apply_mask(width);
                self.local_set(L_SRC);
                self.local_get(L_OLD);
                self.local_set(L_A);
                self.local_get(L_SRC);
                self.local_set(L_B);
                self.i32c(0);
                self.local_set(L_CNT);
                self.local_get(L_A);
                self.local_get(L_B);
                self.ins(Instruction::I32Add);
                self.apply_mask(width);
                self.local_set(L_R);
                self.set_addsub_flags(width, false, true);
                self.local_get(L_R);
                self.write_reg(dst);
                if let Val::Reg(r) = src {
                    self.local_get(L_OLD);
                    self.write_reg(r);
                }
            }
            Cmpxchg => {
                let acc = RegRef {
                    reg: Reg32::Eax,
                    width,
                    high: false,
                };
                self.read_reg(acc);
                self.apply_mask(width);
                self.local_set(L_A);
                self.read_reg(dst);
                self.apply_mask(width);
                self.local_set(L_B);
                self.local_get(L_A);
                self.local_get(L_B);
                self.ins(Instruction::I32Sub);
                self.apply_mask(width);
                self.local_set(L_R);
                self.i32c(0);
                self.local_set(L_CNT);
                self.set_addsub_flags(width, true, true);
                self.global_get(ZF);
                self.ins(Instruction::If(BlockType::Empty));
                self.read_val(src);
                self.apply_mask(width);
                self.write_reg(dst);
                self.ins(Instruction::Else);
                self.local_get(L_B);
                self.write_reg(acc);
                self.ins(Instruction::End);
            }
            Bt | Bts | Btr | Btc => {
                let bits_mask = (bits_of(width) - 1) as i32;
                self.read_val(src);
                self.i32c(bits_mask);
                self.ins(Instruction::I32And);
                self.local_set(L_CNT);
                self.read_reg(dst);
                self.apply_mask(width);
                self.local_set(L_A);
                self.local_get(L_A);
                self.local_get(L_CNT);
                self.ins(Instruction::I32ShrU);
                self.i32c(1);
                self.ins(Instruction::I32And);
                self.global_set(CF);
                if !matches!(kind, Bt) {
                    self.i32c(1);
                    self.local_get(L_CNT);
                    self.ins(Instruction::I32Shl);
                    self.local_set(L_SRC);
                    self.local_get(L_A);
                    match kind {
                        Bts => {
                            self.local_get(L_SRC);
                            self.ins(Instruction::I32Or);
                        }
                        Btr => {
                            self.local_get(L_SRC);
                            self.i32c(-1);
                            self.ins(Instruction::I32Xor);
                            self.ins(Instruction::I32And);
                        }
                        _ => {
                            self.local_get(L_SRC);
                            self.ins(Instruction::I32Xor);
                        }
                    }
                    self.apply_mask(width);
                    self.write_reg(dst);
                }
            }
            _ => {
                self.ins(Instruction::Unreachable);
            }
        }
    }

    fn emit_atomic(&mut self, a: &AtomicData) {
        use AtomicKind::*;
        match a.kind {
            Cmpxchg8b => {
                self.emit_addr(a.mem);
                self.local_set(L_ADDR);
                self.global_get(g(Reg32::Edx));
                self.ins(Instruction::I64ExtendI32U);
                self.i64c(32);
                self.ins(Instruction::I64Shl);
                self.global_get(g(Reg32::Eax));
                self.ins(Instruction::I64ExtendI32U);
                self.ins(Instruction::I64Or);
                self.local_set(L_I64A);
                self.global_get(g(Reg32::Ecx));
                self.ins(Instruction::I64ExtendI32U);
                self.i64c(32);
                self.ins(Instruction::I64Shl);
                self.global_get(g(Reg32::Ebx));
                self.ins(Instruction::I64ExtendI32U);
                self.ins(Instruction::I64Or);
                self.local_set(L_I64B);
                self.global_get(g(Reg32::Ebx));
                self.local_set(L_R);
                self.global_get(g(Reg32::Ecx));
                self.local_set(L_T);
                self.global_get(g(Reg32::Eax));
                self.local_set(L_A);
                self.global_get(g(Reg32::Edx));
                self.local_set(L_B);
                self.local_get(L_ADDR);
                self.i32c(7);
                self.ins(Instruction::I32And);
                self.ins(Instruction::If(BlockType::Empty));
                self.emit_unaligned_helper(7, 8);
                self.local_set(L_I64C);
                self.ins(Instruction::Else);
                self.local_get(L_ADDR);
                self.local_get(L_I64A);
                self.local_get(L_I64B);
                self.ins(Instruction::I64AtomicRmwCmpxchg(ma(3)));
                self.local_set(L_I64C);
                self.ins(Instruction::End);
                self.local_get(L_I64C);
                self.local_get(L_I64A);
                self.ins(Instruction::I64Eq);
                self.global_set(ZF);
                self.local_get(L_I64C);
                self.ins(Instruction::I32WrapI64);
                self.global_set(g(Reg32::Eax));
                self.local_get(L_I64C);
                self.i64c(32);
                self.ins(Instruction::I64ShrU);
                self.ins(Instruction::I32WrapI64);
                self.global_set(g(Reg32::Edx));
            }
            Cmpxchg => {
                let width = a.width;
                self.emit_addr(a.mem);
                self.local_set(L_ADDR);
                let src = a.src.unwrap_or(Val::Imm(0));
                self.read_val(src);
                self.apply_mask(width);
                self.local_set(L_SRC);
                let acc = match width {
                    1 => RegRef {
                        reg: Reg32::Eax,
                        width: 1,
                        high: false,
                    },
                    2 => RegRef {
                        reg: Reg32::Eax,
                        width: 2,
                        high: false,
                    },
                    _ => RegRef {
                        reg: Reg32::Eax,
                        width: 4,
                        high: false,
                    },
                };
                self.read_reg(acc);
                self.apply_mask(width);
                self.local_set(L_A);
                self.local_get(L_SRC);
                self.apply_mask(width);
                self.local_set(L_R);
                self.emit_cmpxchg_old(width);
                self.local_get(L_OLD);
                self.local_set(L_B);
                self.local_get(L_A);
                self.local_get(L_B);
                self.ins(Instruction::I32Sub);
                self.apply_mask(width);
                self.local_set(L_R);
                self.i32c(0);
                self.local_set(L_CNT);
                self.set_addsub_flags(width, true, true);
                self.local_get(L_OLD);
                self.write_reg(acc);
            }
            Bt | Bts | Btr | Btc => {
                let width = a.width;
                self.emit_addr(a.mem);
                self.local_set(L_ADDR);
                let bit_operand = a.src.unwrap_or(Val::Imm(0));
                let mut reg_bit = false;
                match bit_operand {
                    Val::Imm(v) => {
                        self.i32c(v as i32);
                        self.local_set(L_T);
                    }
                    Val::Reg(rr) => {
                        reg_bit = true;
                        self.read_val(Val::Reg(rr));
                        if rr.width < 4 {
                            self.sign_extend_from(bits_of(rr.width) as u8);
                        }
                        self.local_set(L_T);
                    }
                    v => {
                        self.read_val(v);
                        self.local_set(L_T);
                    }
                }
                if reg_bit {
                    let shift = match width {
                        1 => 3,
                        2 => 4,
                        _ => 5,
                    };
                    self.local_get(L_T);
                    self.i32c(shift);
                    self.ins(Instruction::I32ShrS);
                    if width > 1 {
                        self.i32c(width as i32);
                        self.ins(Instruction::I32Mul);
                    }
                    self.local_set(L_CNT);
                    self.local_get(L_ADDR);
                    self.local_get(L_CNT);
                    self.ins(Instruction::I32Add);
                    self.local_set(L_ADDR);
                }
                let bits_mask = (width as i32 * 8) - 1;
                self.local_get(L_T);
                self.i32c(bits_mask);
                self.ins(Instruction::I32And);
                self.local_set(L_CIN);
                self.i32c(1);
                self.local_get(L_CIN);
                self.ins(Instruction::I32Shl);
                self.local_set(L_SRC);
                if matches!(a.kind, Bts | Btr | Btc) {
                    let mode = match a.kind {
                        Bts => CasMode::BitSet,
                        Btr => CasMode::BitReset,
                        _ => CasMode::BitFlip,
                    };
                    self.emit_cas_loop(width, mode);
                } else {
                    self.emit_load_old(width);
                }
                self.local_get(L_OLD);
                self.local_get(L_CIN);
                self.ins(Instruction::I32ShrU);
                self.i32c(1);
                self.ins(Instruction::I32And);
                self.global_set(CF);
            }
            Neg | Adc | Sbb => {
                self.emit_addr(a.mem);
                self.local_set(L_ADDR);
                match a.kind {
                    Adc | Sbb => {
                        if let Some(s) = a.src {
                            self.read_val(s);
                            self.apply_mask(a.width);
                            self.local_set(L_SRC);
                        }
                        self.global_get(CF);
                        self.local_set(L_CIN);
                    }
                    _ => {}
                }
                let mode = match a.kind {
                    Neg => CasMode::Neg,
                    Adc => CasMode::Adc,
                    _ => CasMode::Sbb,
                };
                self.emit_cas_loop(a.width, mode);
                match mode {
                    CasMode::Neg => {
                        self.i32c(0);
                        self.local_set(L_A);
                        self.local_get(L_OLD);
                        self.local_set(L_B);
                        self.i32c(0);
                        self.local_get(L_OLD);
                        self.ins(Instruction::I32Sub);
                        self.apply_mask(a.width);
                        self.local_set(L_R);
                        self.i32c(0);
                        self.local_set(L_CNT);
                        self.set_addsub_flags(a.width, true, true);
                    }
                    _ => {
                        self.local_get(L_OLD);
                        self.local_set(L_A);
                        self.local_get(L_SRC);
                        self.local_set(L_B);
                        self.local_get(L_A);
                        self.local_get(L_B);
                        self.ins(if matches!(mode, CasMode::Adc) {
                            Instruction::I32Add
                        } else {
                            Instruction::I32Sub
                        });
                        self.local_get(L_CIN);
                        self.ins(if matches!(mode, CasMode::Adc) {
                            Instruction::I32Add
                        } else {
                            Instruction::I32Sub
                        });
                        self.apply_mask(a.width);
                        self.local_set(L_R);
                        self.local_get(L_CIN);
                        self.local_set(L_CNT);
                        self.set_addsub_flags(a.width, matches!(mode, CasMode::Sbb), true);
                    }
                }
            }
            Not => {
                self.emit_addr(a.mem);
                self.local_set(L_ADDR);
                self.i32c(-1);
                self.local_set(L_SRC);
                self.emit_rmw_old(Xor, a.width, 5);
            }
            Xchg => {
                self.emit_addr(a.mem);
                self.local_set(L_ADDR);
                if let Some(s) = a.src {
                    self.read_val(s);
                    self.apply_mask(a.width);
                    self.local_set(L_SRC);
                }
                self.emit_rmw_old(Xchg, a.width, 6);
                if let Some(rr) = a.reg {
                    self.local_get(L_OLD);
                    self.write_reg(rr);
                }
            }
            _ => {
                let width = a.width;
                self.emit_addr(a.mem);
                self.local_set(L_ADDR);
                if let Some(s) = a.src {
                    self.read_val(s);
                    if !matches!(a.kind, Inc | Dec) {
                        self.apply_mask(width);
                    }
                    self.local_set(L_SRC);
                } else if matches!(a.kind, Inc | Dec) {
                    self.i32c(1);
                    self.local_set(L_SRC);
                }
                let (rmw_kind, op_id) = match a.kind {
                    Add => (Add, 1),
                    Or => (Or, 2),
                    And => (And, 3),
                    Sub => (Sub, 4),
                    Xor => (Xor, 5),
                    Inc => (Add, 1),
                    Dec => (Sub, 4),
                    Xadd => (Add, 1),
                    _ => (Add, 1),
                };
                self.emit_rmw_old(rmw_kind, width, op_id);
                if matches!(a.kind, Xadd) {
                    if let Some(rr) = a.reg {
                        self.local_get(L_OLD);
                        self.write_reg(rr);
                    }
                }
                match a.kind {
                    Add | Or | And | Sub | Xor | Inc | Dec | Xadd => {
                        self.emit_atomic_flags(a.kind, width);
                    }
                    _ => {}
                }
            }
        }
    }

    fn emit_op(&mut self, op: &Op) {
        match op {
            Op::Mov { width, dst, src } => {
                self.read_val(*src);
                self.store_val(*dst, *width);
            }
            Op::MovExt {
                width,
                dst,
                src,
                src_width,
                signed,
            } => {
                self.read_val(*src);
                if *width < 4 {
                    self.apply_mask(*width);
                }
                if *signed {
                    self.sign_extend_from(*src_width * 8);
                }
                self.store_val(*dst, *width);
            }
            Op::Lea { width, dst, addr } => {
                let mut m = *addr;
                m.width = 4;
                self.emit_addr(m);
                self.store_val(
                    Val::Reg(RegRef {
                        reg: dst.reg,
                        width: *width,
                        high: false,
                    }),
                    *width,
                );
            }
            Op::Alu {
                width,
                op,
                dst,
                src,
                write,
            } => self.emit_alu(*op, *width, *dst, *src, *write),
            Op::IncDec { width, dst, inc } => {
                self.read_val(*dst);
                self.apply_mask(*width);
                self.local_set(L_A);
                self.i32c(1);
                self.local_set(L_B);
                self.i32c(0);
                self.local_set(L_CNT);
                self.local_get(L_A);
                self.i32c(1);
                self.ins(if *inc {
                    Instruction::I32Add
                } else {
                    Instruction::I32Sub
                });
                self.apply_mask(*width);
                self.local_set(L_R);
                self.set_addsub_flags(*width, !*inc, false);
                self.local_get(L_R);
                self.store_val(*dst, *width);
            }
            Op::Unary { width, op, dst } => match op {
                UnaryOp::Neg => {
                    self.read_val(*dst);
                    self.apply_mask(*width);
                    self.local_set(L_B);
                    self.i32c(0);
                    self.local_set(L_A);
                    self.i32c(0);
                    self.local_set(L_CNT);
                    self.i32c(0);
                    self.local_get(L_B);
                    self.ins(Instruction::I32Sub);
                    self.apply_mask(*width);
                    self.local_set(L_R);
                    self.set_addsub_flags(*width, true, true);
                    self.local_get(L_R);
                    self.store_val(*dst, *width);
                }
                UnaryOp::Not => {
                    self.read_val(*dst);
                    self.i32c(-1);
                    self.ins(Instruction::I32Xor);
                    self.store_val(*dst, *width);
                }
            },
            Op::Shift {
                width,
                op,
                dst,
                count,
            } => self.emit_shift(*width, *op, *dst, *count),
            Op::Mul { width, signed, src } => self.emit_mul(*width, *signed, *src),
            Op::Imul { width, dst, a, b } => {
                let bv = match b {
                    Some(v) => *v,
                    None => *a,
                };
                self.read_val(*a);
                self.apply_mask(*width);
                if *width < 4 {
                    self.sign_extend_from(bits_of(*width) as u8);
                }
                self.ins(Instruction::I64ExtendI32S);
                self.local_set(L_I64A);
                self.read_val(bv);
                self.apply_mask(*width);
                if *width < 4 {
                    self.sign_extend_from(bits_of(*width) as u8);
                }
                self.ins(Instruction::I64ExtendI32S);
                self.local_set(L_I64B);
                self.local_get(L_I64A);
                self.local_get(L_I64B);
                self.ins(Instruction::I64Mul);
                self.local_set(L_I64A);
                self.local_get(L_I64A);
                self.ins(Instruction::I32WrapI64);
                self.apply_mask(*width);
                self.local_set(L_R);
                self.local_get(L_R);
                self.store_val(Val::Reg(*dst), *width);
                let shift = if *width == 4 { 32 } else { bits_of(*width) };
                self.local_get(L_I64A);
                self.i64c(shift as i64);
                self.ins(Instruction::I64ShrS);
                self.local_get(L_R);
                if *width < 4 {
                    self.sign_extend_from(bits_of(*width) as u8);
                }
                self.ins(Instruction::I64ExtendI32S);
                self.ins(Instruction::I64Ne);
                self.global_set(CF);
                self.global_get(CF);
                self.global_set(OF);
                self.set_zs(L_R, *width);
            }
            Op::Div { width, signed, src } => self.emit_div(*width, *signed, *src),
            Op::Xchg { width, a, b } => {
                self.read_val(*a);
                self.apply_mask(*width);
                self.local_set(L_A);
                self.read_val(*b);
                self.apply_mask(*width);
                self.local_set(L_B);
                self.local_get(L_B);
                self.store_val(*a, *width);
                self.local_get(L_A);
                self.store_val(*b, *width);
            }
            Op::RegAtomic {
                kind,
                width,
                dst,
                src,
            } => {
                self.emit_reg_atomic(*kind, *width, *dst, *src);
            }
            Op::Atomic(a) => {
                if self.config.atomics {
                    self.emit_atomic(a);
                } else {
                    self.ins(Instruction::Unreachable);
                }
            }
            Op::Fence(_) => {
                self.ins(Instruction::AtomicFence(Ordering::SeqCst));
            }
            Op::Push { src } => {
                self.read_val(*src);
                self.local_set(L_T);
                self.global_get(g(Reg32::Esp));
                self.i32c(4);
                self.ins(Instruction::I32Sub);
                self.global_set(g(Reg32::Esp));
                self.global_get(g(Reg32::Esp));
                self.local_get(L_T);
                self.ins(Instruction::I32Store(ma(2)));
            }
            Op::Pop { dst } => {
                self.global_get(g(Reg32::Esp));
                self.ins(Instruction::I32Load(ma(2)));
                self.local_set(L_T);
                self.global_get(g(Reg32::Esp));
                self.i32c(4);
                self.ins(Instruction::I32Add);
                self.global_set(g(Reg32::Esp));
                self.local_get(L_T);
                self.store_val(*dst, 4);
            }
            Op::Pushad => {
                self.global_get(g(Reg32::Esp));
                self.local_set(L_T);
                for reg in [Reg32::Eax, Reg32::Ecx, Reg32::Edx, Reg32::Ebx] {
                    self.global_get(g(reg));
                    self.local_set(L_R);
                    self.emit_push_local(L_R);
                }
                self.emit_push_local(L_T);
                for reg in [Reg32::Ebp, Reg32::Esi, Reg32::Edi] {
                    self.global_get(g(reg));
                    self.local_set(L_R);
                    self.emit_push_local(L_R);
                }
            }
            Op::Popad => {
                for reg in [
                    Reg32::Edi,
                    Reg32::Esi,
                    Reg32::Ebp,
                    Reg32::Esp,
                    Reg32::Ebx,
                    Reg32::Edx,
                    Reg32::Ecx,
                    Reg32::Eax,
                ] {
                    self.emit_pop_local();
                    if reg != Reg32::Esp {
                        self.store_val(
                            Val::Reg(RegRef {
                                reg,
                                width: 4,
                                high: false,
                            }),
                            4,
                        );
                    } else {
                        self.ins(Instruction::Drop);
                    }
                }
            }
            Op::Pushf => {
                self.emit_get_eflags();
                self.local_set(L_R);
                self.emit_push_local(L_R);
            }
            Op::Popf => {
                self.emit_pop_local();
                self.local_set(L_R);
                self.emit_set_eflags();
            }
            Op::Leave => {
                self.global_get(g(Reg32::Ebp));
                self.global_set(g(Reg32::Esp));
                self.global_get(g(Reg32::Esp));
                self.ins(Instruction::I32Load(ma(2)));
                self.local_set(L_T);
                self.global_get(g(Reg32::Esp));
                self.i32c(4);
                self.ins(Instruction::I32Add);
                self.global_set(g(Reg32::Esp));
                self.local_get(L_T);
                self.store_val(
                    Val::Reg(RegRef {
                        reg: Reg32::Ebp,
                        width: 4,
                        high: false,
                    }),
                    4,
                );
            }
            Op::Cdq(k) => self.emit_cdq(*k),
            Op::Setcc { cc, dst } => {
                self.emit_cond(*cc);
                self.store_val(*dst, 1);
            }
            Op::Cmov {
                width,
                dst,
                src,
                cc,
            } => {
                self.emit_cond(*cc);
                self.ins(Instruction::If(BlockType::Empty));
                self.read_val(*src);
                self.store_val(Val::Reg(*dst), *width);
                self.ins(Instruction::End);
            }
            Op::Bswap { dst } => {
                self.global_get(g(*dst));
                self.local_set(L_A);
                // ((x >> 24) & 0xff) | ((x >> 8) & 0xff00) | ((x << 8) & 0xff0000) | (x << 24)
                self.local_get(L_A);
                self.i32c(24);
                self.ins(Instruction::I32ShrU);
                self.i32c(0xff);
                self.ins(Instruction::I32And);
                self.local_get(L_A);
                self.i32c(8);
                self.ins(Instruction::I32ShrU);
                self.i32c(0xff00);
                self.ins(Instruction::I32And);
                self.ins(Instruction::I32Or);
                self.local_get(L_A);
                self.i32c(8);
                self.ins(Instruction::I32Shl);
                self.i32c(0xff0000);
                self.ins(Instruction::I32And);
                self.ins(Instruction::I32Or);
                self.local_get(L_A);
                self.i32c(24);
                self.ins(Instruction::I32Shl);
                self.ins(Instruction::I32Or);
                self.local_set(L_R);
                self.local_get(L_R);
                self.write_reg(RegRef {
                    reg: *dst,
                    width: 4,
                    high: false,
                });
            }
            Op::Call { target, ret } => {
                if !self.emit_call_dest(*target, *ret) {
                    self.ins(Instruction::Unreachable);
                }
            }
            Op::CallIndirect { target, ret } => self.emit_indirect_call(*target, *ret),
            Op::CallLocal { ret } => self.push_ret(*ret),
            Op::Nop => {}
            Op::Sse(s) => self.emit_sse(s.clone()),
            Op::Trap { .. } => {
                self.ins(Instruction::Unreachable);
            }
        }
    }

    fn emit_push_local(&mut self, l: u32) {
        self.global_get(g(Reg32::Esp));
        self.i32c(4);
        self.ins(Instruction::I32Sub);
        self.global_set(g(Reg32::Esp));
        self.global_get(g(Reg32::Esp));
        self.local_get(l);
        self.ins(Instruction::I32Store(ma(2)));
    }
    fn emit_pop_local(&mut self) {
        self.global_get(g(Reg32::Esp));
        self.ins(Instruction::I32Load(ma(2)));
        self.local_set(L_T);
        self.global_get(g(Reg32::Esp));
        self.i32c(4);
        self.ins(Instruction::I32Add);
        self.global_set(g(Reg32::Esp));
        self.local_get(L_T);
    }
    fn emit_get_eflags(&mut self) {
        self.i32c(2);
        for (flag, bit) in [(CF, 0), (PF, 2), (AF, 4), (ZF, 6), (SF, 7), (OF, 11)] {
            self.global_get(flag);
            if bit > 0 {
                self.i32c(bit);
                self.ins(Instruction::I32Shl);
            }
            self.ins(Instruction::I32Or);
        }
    }
    fn emit_set_eflags(&mut self) {
        for (flag, bit) in [(CF, 0), (PF, 2), (AF, 4), (ZF, 6), (SF, 7), (OF, 11)] {
            self.local_get(L_R);
            self.i32c(bit);
            self.ins(Instruction::I32ShrU);
            self.i32c(1);
            self.ins(Instruction::I32And);
            self.global_set(flag);
        }
    }
    fn emit_cdq(&mut self, k: CdqOp) {
        match k {
            CdqOp::Cbw => {
                self.read_reg(RegRef {
                    reg: Reg32::Eax,
                    width: 1,
                    high: false,
                });
                self.sign_extend_from(8);
                self.store_val(
                    Val::Reg(RegRef {
                        reg: Reg32::Eax,
                        width: 2,
                        high: false,
                    }),
                    2,
                );
            }
            CdqOp::Cwde => {
                self.read_reg(RegRef {
                    reg: Reg32::Eax,
                    width: 2,
                    high: false,
                });
                self.sign_extend_from(16);
                self.store_val(
                    Val::Reg(RegRef {
                        reg: Reg32::Eax,
                        width: 4,
                        high: false,
                    }),
                    4,
                );
            }
            CdqOp::Cwd => {
                self.read_reg(RegRef {
                    reg: Reg32::Eax,
                    width: 2,
                    high: false,
                });
                self.sign_extend_from(16);
                self.i32c(16);
                self.ins(Instruction::I32ShrU);
                self.i32c(0xffff);
                self.ins(Instruction::I32And);
                self.store_val(
                    Val::Reg(RegRef {
                        reg: Reg32::Edx,
                        width: 2,
                        high: false,
                    }),
                    2,
                );
            }
            CdqOp::Cdq => {
                self.global_get(g(Reg32::Eax));
                self.i32c(31);
                self.ins(Instruction::I32ShrS);
                self.global_set(g(Reg32::Edx));
            }
        }
    }
    fn emit_shift(&mut self, width: u8, op: ShiftOp, dst: Val, count: Val) {
        self.read_val(count);
        self.i32c(31);
        self.ins(Instruction::I32And);
        self.local_set(L_CNT);
        self.read_val(dst);
        self.apply_mask(width);
        self.local_set(L_A);
        let bits = bits_of(width);
        let mask = mask_of(width);
        match op {
            ShiftOp::Shl => {
                self.local_get(L_A);
                self.local_get(L_CNT);
                self.ins(Instruction::I32Shl);
                self.apply_mask(width);
                self.local_set(L_R);
            }
            ShiftOp::Shr => {
                self.local_get(L_A);
                self.local_get(L_CNT);
                self.ins(Instruction::I32ShrU);
                self.apply_mask(width);
                self.local_set(L_R);
            }
            ShiftOp::Sar => {
                self.local_get(L_A);
                self.sign_extend_from(bits as u8);
                self.local_get(L_CNT);
                self.ins(Instruction::I32ShrS);
                self.apply_mask(width);
                self.local_set(L_R);
            }
            ShiftOp::Rol | ShiftOp::Ror => {
                let factor = if width == 1 {
                    0x01010101i32
                } else if width == 2 {
                    0x00010001i32
                } else {
                    1
                };
                let bits_mask = (bits - 1) as i32;
                self.local_get(L_A);
                if factor != 1 {
                    self.i32c(factor);
                    self.ins(Instruction::I32Mul);
                }
                self.local_get(L_CNT);
                self.i32c(bits_mask);
                self.ins(Instruction::I32And);
                self.ins(if op == ShiftOp::Rol {
                    Instruction::I32Rotl
                } else {
                    Instruction::I32Rotr
                });
                self.apply_mask(width);
                self.local_set(L_R);
            }
        }
        // write result (result identity when count==0)
        self.local_get(L_R);
        self.store_val(dst, width);
        // update flags only if count != 0, except rotates update CF/OF only
        self.local_get(L_CNT);
        self.ins(Instruction::I32Eqz);
        self.ins(Instruction::I32Eqz); // count != 0
        self.ins(Instruction::If(BlockType::Empty));
        match op {
            ShiftOp::Shl | ShiftOp::Shr | ShiftOp::Sar => {
                self.set_zs(L_R, width);
                self.i32c(0);
                self.global_set(AF);
                // CF
                if op == ShiftOp::Shl {
                    // if count <= bits: (A >> (bits - count)) & 1 else 0
                    self.local_get(L_CNT);
                    self.i32c(bits as i32);
                    self.ins(Instruction::I32LeU);
                    self.ins(Instruction::If(BlockType::Result(ValType::I32)));
                    self.local_get(L_A);
                    self.i32c(bits as i32);
                    self.local_get(L_CNT);
                    self.ins(Instruction::I32Sub);
                    self.ins(Instruction::I32ShrU);
                    self.i32c(1);
                    self.ins(Instruction::I32And);
                    self.ins(Instruction::Else);
                    self.i32c(0);
                    self.ins(Instruction::End);
                    self.global_set(CF);
                } else {
                    self.local_get(L_CNT);
                    self.i32c(bits as i32);
                    self.ins(Instruction::I32LeU);
                    self.ins(Instruction::If(BlockType::Result(ValType::I32)));
                    self.local_get(L_A);
                    self.local_get(L_CNT);
                    self.i32c(1);
                    self.ins(Instruction::I32Sub);
                    self.ins(Instruction::I32ShrU);
                    self.i32c(1);
                    self.ins(Instruction::I32And);
                    self.ins(Instruction::Else);
                    if op == ShiftOp::Sar {
                        self.local_get(L_A);
                        self.i32c((bits - 1) as i32);
                        self.ins(Instruction::I32ShrU);
                        self.i32c(1);
                        self.ins(Instruction::I32And);
                    } else {
                        self.i32c(0);
                    }
                    self.ins(Instruction::End);
                    self.global_set(CF);
                }
                // OF: architecture defines it for count==1; QEMU/Unicorn clears it otherwise
                let signbit = 1u32 << (bits - 1);
                self.local_get(L_CNT);
                self.i32c(1);
                self.ins(Instruction::I32Eq);
                self.ins(Instruction::If(BlockType::Result(ValType::I32)));
                match op {
                    ShiftOp::Shl => {
                        self.local_get(L_R);
                        self.i32c(signbit as i32);
                        self.ins(Instruction::I32And);
                        self.i32c(0);
                        self.ins(Instruction::I32Ne);
                        self.global_get(CF);
                        self.ins(Instruction::I32Xor);
                    }
                    ShiftOp::Shr => {
                        self.local_get(L_A);
                        self.i32c(signbit as i32);
                        self.ins(Instruction::I32And);
                        self.i32c(0);
                        self.ins(Instruction::I32Ne);
                    }
                    _ => {
                        self.i32c(0);
                    }
                }
                self.ins(Instruction::Else);
                self.i32c(0);
                self.ins(Instruction::End);
                self.global_set(OF);
            }
            ShiftOp::Rol | ShiftOp::Ror => {
                let signbit = 1u32 << (bits - 1);
                let msb = |e: &mut Self| {
                    e.local_get(L_R);
                    e.i32c(signbit as i32);
                    e.ins(Instruction::I32And);
                    e.i32c(0);
                    e.ins(Instruction::I32Ne);
                };
                if op == ShiftOp::Rol {
                    self.local_get(L_R);
                    self.i32c(1);
                    self.ins(Instruction::I32And);
                    self.global_set(CF);
                } else {
                    msb(self);
                    self.global_set(CF);
                }
                self.local_get(L_CNT);
                self.i32c(1);
                self.ins(Instruction::I32Eq);
                self.ins(Instruction::If(BlockType::Result(ValType::I32)));
                if op == ShiftOp::Rol {
                    // OF = msb(res) ^ cf
                    msb(self);
                    self.global_get(CF);
                    self.ins(Instruction::I32Xor);
                } else {
                    // OF = msb(res) ^ second msb(res)
                    msb(self);
                    self.local_get(L_R);
                    self.i32c((1u32 << (bits - 2)) as i32);
                    self.ins(Instruction::I32And);
                    self.i32c(0);
                    self.ins(Instruction::I32Ne);
                    self.ins(Instruction::I32Xor);
                }
                self.ins(Instruction::Else);
                self.i32c(0);
                self.ins(Instruction::End);
                self.global_set(OF);
            }
        }
        self.ins(Instruction::End);
        let _ = mask;
    }
    fn emit_mul(&mut self, width: u8, signed: bool, src: Val) {
        self.read_reg(RegRef {
            reg: Reg32::Eax,
            width,
            high: false,
        });
        if width < 4 {
            if signed {
                self.sign_extend_from(bits_of(width) as u8);
            } else {
                self.apply_mask(width);
            }
        } else if signed {
            // already i32
        }
        if signed {
            self.ins(Instruction::I64ExtendI32S);
        } else {
            self.ins(Instruction::I64ExtendI32U);
        }
        self.local_set(L_I64A);
        self.read_val(src);
        self.apply_mask(width);
        if signed {
            self.sign_extend_from(bits_of(width) as u8);
        }
        if signed {
            self.ins(Instruction::I64ExtendI32S);
        } else {
            self.ins(Instruction::I64ExtendI32U);
        }
        self.local_set(L_I64B);
        self.local_get(L_I64A);
        self.local_get(L_I64B);
        self.ins(Instruction::I64Mul);
        self.local_set(L_I64A);
        match width {
            4 => {
                self.local_get(L_I64A);
                self.ins(Instruction::I32WrapI64);
                self.global_set(g(Reg32::Eax));
                self.local_get(L_I64A);
                self.i64c(32);
                self.ins(Instruction::I64ShrU);
                self.ins(Instruction::I32WrapI64);
                self.global_set(g(Reg32::Edx));
                // CF/OF: edx != sign-ext(eax) (signed) or edx != 0 (unsigned)
                self.global_get(g(Reg32::Edx));
                if signed {
                    self.global_get(g(Reg32::Eax));
                    self.i32c(31);
                    self.ins(Instruction::I32ShrS);
                } else {
                    self.i32c(0);
                }
                self.ins(Instruction::I32Ne);
                self.global_set(CF);
                self.global_get(CF);
                self.global_set(OF);
                self.global_get(g(Reg32::Eax));
                self.local_set(L_R);
            }
            2 => {
                self.local_get(L_I64A);
                self.ins(Instruction::I32WrapI64);
                self.i32c(0xffff);
                self.ins(Instruction::I32And);
                self.store_val(
                    Val::Reg(RegRef {
                        reg: Reg32::Eax,
                        width: 2,
                        high: false,
                    }),
                    2,
                );
                self.local_get(L_I64A);
                self.i64c(16);
                self.ins(Instruction::I64ShrU);
                self.ins(Instruction::I32WrapI64);
                self.i32c(0xffff);
                self.ins(Instruction::I32And);
                self.local_set(L_T);
                self.local_get(L_T);
                self.store_val(
                    Val::Reg(RegRef {
                        reg: Reg32::Edx,
                        width: 2,
                        high: false,
                    }),
                    2,
                );
                self.local_get(L_T);
                if signed {
                    self.global_get(g(Reg32::Eax));
                    self.i32c(15);
                    self.ins(Instruction::I32Shl);
                    self.i32c(31);
                    self.ins(Instruction::I32ShrS);
                } else {
                    self.i32c(0);
                }
                self.ins(Instruction::I32Ne);
                self.global_set(CF);
                self.global_get(CF);
                self.global_set(OF);
                self.read_reg(RegRef {
                    reg: Reg32::Eax,
                    width: 2,
                    high: false,
                });
                self.local_set(L_R);
            }
            _ => {
                self.local_get(L_I64A);
                self.ins(Instruction::I32WrapI64);
                self.i32c(0xff);
                self.ins(Instruction::I32And);
                self.store_val(
                    Val::Reg(RegRef {
                        reg: Reg32::Eax,
                        width: 1,
                        high: false,
                    }),
                    1,
                );
                self.local_get(L_I64A);
                self.i64c(8);
                self.ins(Instruction::I64ShrU);
                self.ins(Instruction::I32WrapI64);
                self.i32c(0xff);
                self.ins(Instruction::I32And);
                self.local_set(L_T);
                self.local_get(L_T);
                self.store_val(
                    Val::Reg(RegRef {
                        reg: Reg32::Eax,
                        width: 1,
                        high: true,
                    }),
                    1,
                );
                self.local_get(L_T);
                if signed {
                    self.global_get(g(Reg32::Eax));
                    self.i32c(24);
                    self.ins(Instruction::I32Shl);
                    self.i32c(31);
                    self.ins(Instruction::I32ShrS);
                } else {
                    self.i32c(0);
                }
                self.ins(Instruction::I32Ne);
                self.global_set(CF);
                self.global_get(CF);
                self.global_set(OF);
                self.read_reg(RegRef {
                    reg: Reg32::Eax,
                    width: 1,
                    high: false,
                });
                self.local_set(L_R);
            }
        }
        self.set_zs(L_R, width);
    }
    fn emit_div(&mut self, width: u8, signed: bool, src: Val) {
        // dividend -> L_I64A (EDX:EAX / DX:AX / AX, sign/zero-extended as needed)
        match width {
            4 => {
                self.global_get(g(Reg32::Edx));
                self.ins(Instruction::I64ExtendI32U);
                self.i64c(32);
                self.ins(Instruction::I64Shl);
                self.global_get(g(Reg32::Eax));
                self.ins(Instruction::I64ExtendI32U);
                self.ins(Instruction::I64Or);
                self.local_set(L_I64A);
            }
            2 => {
                self.read_reg(RegRef {
                    reg: Reg32::Edx,
                    width: 2,
                    high: false,
                });
                self.i32c(16);
                self.ins(Instruction::I32Shl);
                self.read_reg(RegRef {
                    reg: Reg32::Eax,
                    width: 2,
                    high: false,
                });
                self.ins(Instruction::I32Or);
                self.local_set(L_R);
                self.local_get(L_R);
                self.ins(if signed {
                    Instruction::I64ExtendI32S
                } else {
                    Instruction::I64ExtendI32U
                });
                self.local_set(L_I64A);
            }
            _ => {
                self.read_reg(RegRef {
                    reg: Reg32::Eax,
                    width: 2,
                    high: false,
                });
                if signed {
                    self.sign_extend_from(16);
                }
                self.ins(if signed {
                    Instruction::I64ExtendI32S
                } else {
                    Instruction::I64ExtendI32U
                });
                self.local_set(L_I64A);
            }
        }
        self.read_val(src);
        self.apply_mask(width);
        if signed {
            self.sign_extend_from(bits_of(width) as u8);
        }
        self.ins(if signed {
            Instruction::I64ExtendI32S
        } else {
            Instruction::I64ExtendI32U
        });
        self.local_set(L_I64B);
        // quotient -> L_R, remainder -> L_CNT
        self.local_get(L_I64A);
        self.local_get(L_I64B);
        self.ins(if signed {
            Instruction::I64DivS
        } else {
            Instruction::I64DivU
        });
        self.ins(Instruction::I32WrapI64);
        self.local_set(L_R);
        self.local_get(L_I64A);
        self.local_get(L_I64B);
        self.ins(if signed {
            Instruction::I64RemS
        } else {
            Instruction::I64RemU
        });
        self.ins(Instruction::I32WrapI64);
        self.local_set(L_CNT);
        self.local_get(L_R);
        self.store_val(
            Val::Reg(RegRef {
                reg: Reg32::Eax,
                width,
                high: false,
            }),
            width,
        );
        self.local_get(L_CNT);
        if width == 1 {
            self.store_val(
                Val::Reg(RegRef {
                    reg: Reg32::Eax,
                    width: 1,
                    high: true,
                }),
                1,
            );
        } else {
            self.store_val(
                Val::Reg(RegRef {
                    reg: Reg32::Edx,
                    width,
                    high: false,
                }),
                width,
            );
        }
    }
}

/// Returned by `p2w_invoke` for an unknown address or an unusable stack pointer.
pub const INVOKE_SENTINEL: i32 = -99;

fn emit_invoke_frame_setup(body: &mut Function, s_local: u32, arg_local: u32) {
    // S = x86 esp; reject a zero stack pointer without trapping.
    body.instruction(&Instruction::GlobalGet(g(Reg32::Esp)));
    body.instruction(&Instruction::LocalTee(s_local));
    body.instruction(&Instruction::I32Eqz);
    body.instruction(&Instruction::If(BlockType::Empty));
    body.instruction(&Instruction::I32Const(INVOKE_SENTINEL));
    body.instruction(&Instruction::Return);
    body.instruction(&Instruction::End);
    // x86 cdecl frame: [S-4] = arg, [S-8] = 0 return slot, esp = S-8.
    body.instruction(&Instruction::LocalGet(s_local));
    body.instruction(&Instruction::I32Const(4));
    body.instruction(&Instruction::I32Sub);
    body.instruction(&Instruction::LocalGet(arg_local));
    body.instruction(&Instruction::I32Store(ma(2)));
    body.instruction(&Instruction::LocalGet(s_local));
    body.instruction(&Instruction::I32Const(8));
    body.instruction(&Instruction::I32Sub);
    body.instruction(&Instruction::I32Const(0));
    body.instruction(&Instruction::I32Store(ma(2)));
    body.instruction(&Instruction::LocalGet(s_local));
    body.instruction(&Instruction::I32Const(8));
    body.instruction(&Instruction::I32Sub);
    body.instruction(&Instruction::GlobalSet(g(Reg32::Esp)));
}

fn emit_invoke_restore_and_return(body: &mut Function, s_local: u32, res_local: u32) {
    body.instruction(&Instruction::LocalGet(s_local));
    body.instruction(&Instruction::GlobalSet(g(Reg32::Esp)));
    body.instruction(&Instruction::LocalGet(res_local));
    body.instruction(&Instruction::Return);
}

fn emit_has_addr_body(loaded: &LoadedImage, prog: &Program) -> Function {
    let mut body = Function::new([]);
    for f in &prog.funcs {
        body.instruction(&Instruction::LocalGet(0));
        body.instruction(&Instruction::I32Const(
            loaded.addr_base.wrapping_add(f.addr) as i32
        ));
        body.instruction(&Instruction::I32Eq);
        body.instruction(&Instruction::If(BlockType::Empty));
        body.instruction(&Instruction::I32Const(1));
        body.instruction(&Instruction::Return);
        body.instruction(&Instruction::End);
    }
    for im in &loaded.imports {
        let candidates = [im.stub_addr, im.stub_addr.wrapping_sub(loaded.base)];
        for (ci, candidate) in candidates.iter().enumerate() {
            if ci == 1 && *candidate == candidates[0] {
                continue;
            }
            body.instruction(&Instruction::LocalGet(0));
            body.instruction(&Instruction::I32Const(*candidate as i32));
            body.instruction(&Instruction::I32Eq);
            body.instruction(&Instruction::If(BlockType::Empty));
            body.instruction(&Instruction::I32Const(1));
            body.instruction(&Instruction::Return);
            body.instruction(&Instruction::End);
        }
    }
    body.instruction(&Instruction::I32Const(0));
    body.instruction(&Instruction::End);
    body
}

fn emit_invoke_body(loaded: &LoadedImage, prog: &Program, total_imports: usize) -> Function {
    // locals: 0 = addr, 1 = arg, 2 = S (saved esp), 3 = result
    let mut body = Function::new([(2u32, ValType::I32)]);
    for (fi, f) in prog.funcs.iter().enumerate() {
        body.instruction(&Instruction::LocalGet(0));
        body.instruction(&Instruction::I32Const(
            loaded.addr_base.wrapping_add(f.addr) as i32
        ));
        body.instruction(&Instruction::I32Eq);
        body.instruction(&Instruction::If(BlockType::Empty));
        emit_invoke_frame_setup(&mut body, 2, 1);
        body.instruction(&Instruction::Call(total_imports as u32 + 1 + fi as u32));
        body.instruction(&Instruction::GlobalGet(g(Reg32::Eax)));
        body.instruction(&Instruction::LocalSet(3));
        emit_invoke_restore_and_return(&mut body, 2, 3);
        body.instruction(&Instruction::End);
    }
    for (ii, im) in loaded.imports.iter().enumerate() {
        let candidates = [im.stub_addr, im.stub_addr.wrapping_sub(loaded.base)];
        for (ci, candidate) in candidates.iter().enumerate() {
            if ci == 1 && *candidate == candidates[0] {
                continue;
            }
            body.instruction(&Instruction::LocalGet(0));
            body.instruction(&Instruction::I32Const(*candidate as i32));
            body.instruction(&Instruction::I32Eq);
            body.instruction(&Instruction::If(BlockType::Empty));
            emit_invoke_frame_setup(&mut body, 2, 1);
            body.instruction(&Instruction::LocalGet(2));
            body.instruction(&Instruction::I32Const(8));
            body.instruction(&Instruction::I32Sub);
            body.instruction(&Instruction::Call(ii as u32));
            body.instruction(&Instruction::LocalSet(3));
            body.instruction(&Instruction::LocalGet(2));
            body.instruction(&Instruction::GlobalSet(g(Reg32::Esp)));
            body.instruction(&Instruction::LocalGet(3));
            body.instruction(&Instruction::GlobalSet(g(Reg32::Eax)));
            body.instruction(&Instruction::LocalGet(3));
            body.instruction(&Instruction::Return);
            body.instruction(&Instruction::End);
        }
    }
    body.instruction(&Instruction::I32Const(INVOKE_SENTINEL));
    body.instruction(&Instruction::End);
    body
}

pub fn emit_module(loaded: &LoadedImage, prog: &Program) -> Result<(Vec<u8>, String), String> {
    let cfg = EmitConfig::for_loaded(loaded);
    emit_module_with_config(loaded, prog, &cfg)
}

pub fn emit_module_with_config(
    loaded: &LoadedImage,
    prog: &Program,
    cfg: &EmitConfig,
) -> Result<(Vec<u8>, String), String> {
    let mut module = Module::new();
    let has_atomics = cfg.atomics
        && prog
            .funcs
            .iter()
            .flat_map(|f| f.blocks.iter())
            .any(|b| b.ops.iter().any(|op| matches!(op, Op::Atomic(_))));
    let helper = has_atomics;
    let loaded_imports = loaded.imports.len();
    let extern_enabled = cfg.extern_range.map_or(false, |r| r.size != 0);
    let helper_import_idx = if helper {
        Some(loaded_imports as u32)
    } else {
        None
    };
    let extern_import_idx = if extern_enabled {
        Some((loaded_imports + if helper { 1 } else { 0 }) as u32)
    } else {
        None
    };
    let total_imports =
        loaded_imports + if helper { 1 } else { 0 } + if extern_enabled { 1 } else { 0 };
    let func_map: BTreeMap<u32, usize> = prog
        .funcs
        .iter()
        .enumerate()
        .map(|(i, f)| (f.addr, i))
        .collect();
    let ctor_indices: Vec<usize> = loaded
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
            return Err(format!("memory maximum {mx} pages < minimum {pages} pages"));
        }
    }
    if cfg.shared_memory && matches!(cfg.data_init, DataInitMode::Active) {
        return Err("shared memory requires --data-init host or passive-once".into());
    }
    if let DataInitMode::PassiveOnce { init_flag_addr } = cfg.data_init {
        if init_flag_addr % 4 != 0 || (init_flag_addr as u64) + 4 > pages as u64 * 65536 {
            return Err(format!(
                "invalid passive-once init_flag_addr {init_flag_addr:#x}"
            ));
        }
    }

    let mut types = TypeSection::new();
    types.ty().function([ValType::I32], []); // t0 run
    types.ty().function([], []); // t1 lifted / init
    types.ty().function([ValType::I32], [ValType::I32]); // t2 import
    types
        .ty()
        .function([ValType::I32, ValType::I32], [ValType::I64]); // t3 get_xmm
    types
        .ty()
        .function([ValType::I32, ValType::I32, ValType::I64], []); // t4 set_xmm
    if helper {
        types.ty().function(
            [
                ValType::I32,
                ValType::I32,
                ValType::I32,
                ValType::I32,
                ValType::I32,
                ValType::I32,
                ValType::I32,
            ],
            [ValType::I64],
        ); // t5 atomic unaligned helper
    }
    let invoke_type = if helper { 6 } else { 5 };
    types
        .ty()
        .function([ValType::I32, ValType::I32], [ValType::I32]); // p2w_has_addr / p2w_invoke
    module.section(&types);

    let mut imports = ImportSection::new();
    if cfg.shared_memory {
        let mt = MemoryType {
            minimum: pages as u64,
            maximum: max_pages.map(|m| m as u64),
            memory64: false,
            shared: true,
            page_size_log2: None,
        };
        imports.import("env", "memory", EntityType::Memory(mt));
    }
    for im in &loaded.imports {
        imports.import("env", &im.name, EntityType::Function(2));
    }
    if helper {
        imports.import("env", "__atomic_unaligned_rmw", EntityType::Function(5));
    }
    if extern_enabled {
        imports.import("env", "__p2w_external_call", EntityType::Function(2));
    }
    module.section(&imports);

    let passive = matches!(cfg.data_init, DataInitMode::PassiveOnce { .. });
    let mut functions = FunctionSection::new();
    functions.function(0); // run
    for _ in &prog.funcs {
        functions.function(1);
    }
    functions.function(3); // get_xmm
    functions.function(4); // set_xmm
    if passive {
        functions.function(1); // __init_memory_once
    }
    functions.function(invoke_type); // p2w_has_addr
    functions.function(invoke_type); // p2w_invoke
    if !ctor_indices.is_empty() {
        functions.function(1); // __wasm_call_ctors
    }
    module.section(&functions);

    if !cfg.shared_memory {
        let mut memories = MemorySection::new();
        memories.memory(MemoryType {
            minimum: pages as u64,
            maximum: max_pages.map(|m| m as u64),
            memory64: false,
            shared: false,
            page_size_log2: None,
        });
        module.section(&memories);
    }

    let mut globals = GlobalSection::new();
    for _ in 0..8 + 6 {
        globals.global(
            GlobalType {
                val_type: ValType::I32,
                mutable: true,
                shared: false,
            },
            &ConstExpr::i32_const(0),
        );
    }
    for _ in 0..8 {
        globals.global(
            GlobalType {
                val_type: ValType::V128,
                mutable: true,
                shared: false,
            },
            &ConstExpr::v128_const(0),
        );
    }
    globals.global(
        GlobalType {
            val_type: ValType::I32,
            mutable: true,
            shared: false,
        },
        &ConstExpr::i32_const(0),
    ); // fs_base
    globals.global(
        GlobalType {
            val_type: ValType::I32,
            mutable: true,
            shared: false,
        },
        &ConstExpr::i32_const(0),
    ); // gs_base
    module.section(&globals);

    let mut exports = ExportSection::new();
    let run_idx = total_imports as u32;
    let get_xmm_idx = run_idx + 1 + prog.funcs.len() as u32;
    let set_xmm_idx = get_xmm_idx + 1;
    let init_idx = set_xmm_idx + 1;
    if !cfg.shared_memory {
        exports.export("memory", ExportKind::Memory, 0);
    }
    exports.export("run", ExportKind::Func, run_idx);
    exports.export("get_xmm", ExportKind::Func, get_xmm_idx);
    exports.export("set_xmm", ExportKind::Func, set_xmm_idx);
    if passive {
        exports.export("__init_memory_once", ExportKind::Func, init_idx);
    }
    for (i, name) in ["eax", "ecx", "edx", "ebx", "esp", "ebp", "esi", "edi"]
        .iter()
        .enumerate()
    {
        exports.export(name, ExportKind::Global, i as u32);
    }
    for (i, name) in ["cf", "zf", "sf", "of", "pf", "af"].iter().enumerate() {
        exports.export(name, ExportKind::Global, 8 + i as u32);
    }
    exports.export("fs_base", ExportKind::Global, FS_BASE);
    exports.export("gs_base", ExportKind::Global, GS_BASE);
    let has_addr_idx = init_idx + if passive { 1 } else { 0 };
    let invoke_idx = has_addr_idx + 1;
    exports.export("p2w_has_addr", ExportKind::Func, has_addr_idx);
    exports.export("p2w_invoke", ExportKind::Func, invoke_idx);
    if !ctor_indices.is_empty() {
        exports.export("__wasm_call_ctors", ExportKind::Func, invoke_idx + 1);
    }
    module.section(&exports);

    if passive {
        module.section(&DataCountSection { count: 1 });
    }
    let mut code = CodeSection::new();
    // run(esp): set esp global, (init once if passive), call root, end
    let mut run_body = Function::new([]);
    run_body.instruction(&Instruction::LocalGet(0));
    run_body.instruction(&Instruction::GlobalSet(g(Reg32::Esp)));
    if passive {
        run_body.instruction(&Instruction::Call(init_idx));
    }
    run_body.instruction(&Instruction::Call(run_idx + 1 + prog.root as u32));
    run_body.instruction(&Instruction::End);
    code.function(&run_body);

    for (fi, func) in prog.funcs.iter().enumerate() {
        let mut body = Function::new([(10u32, ValType::I32), (3u32, ValType::I64)]);
        let mut em = Emit {
            body: &mut body,
            func_map: &func_map,
            n_imports: total_imports,
            helper_idx: helper_import_idx,
            extern_import: extern_import_idx,
            config: cfg,
            loaded,
        };
        let n = func.blocks.len();
        em.i32c(0);
        em.local_set(L_PC);
        em.ins(Instruction::Block(BlockType::Empty)); // exit
        em.ins(Instruction::Loop(BlockType::Empty)); // dispatch
        for _ in 0..n {
            em.ins(Instruction::Block(BlockType::Empty));
        }
        em.local_get(L_PC);
        let targets: Vec<u32> = (0..n as u32).collect();
        em.ins(Instruction::BrTable(targets.into(), (n + 1) as u32));
        let block_index: BTreeMap<u32, usize> = func
            .blocks
            .iter()
            .enumerate()
            .map(|(i, b)| (b.start, i))
            .collect();
        for i in 0..n {
            em.ins(Instruction::End);
            let loop_depth = (n - 1 - i) as u32;
            let blk = &func.blocks[i];
            for op in &blk.ops {
                em.emit_op(op);
            }
            match blk.term {
                Term::Goto(t) => {
                    if let Some(bi) = block_index.get(&t) {
                        em.i32c(*bi as i32);
                        em.local_set(L_PC);
                        em.ins(Instruction::Br(loop_depth));
                    } else {
                        em.ins(Instruction::Unreachable);
                    }
                }
                Term::Branch {
                    cc,
                    target,
                    fallthrough,
                } => {
                    em.emit_cond(cc);
                    em.ins(Instruction::If(BlockType::Empty));
                    if let Some(bi) = block_index.get(&target) {
                        em.i32c(*bi as i32);
                        em.local_set(L_PC);
                        em.ins(Instruction::Br(loop_depth + 1));
                    } else {
                        em.ins(Instruction::Unreachable);
                    }
                    em.ins(Instruction::End);
                    if let Some(bi) = block_index.get(&fallthrough) {
                        em.i32c(*bi as i32);
                        em.local_set(L_PC);
                        em.ins(Instruction::Br(loop_depth));
                    } else {
                        em.ins(Instruction::Unreachable);
                    }
                }
                Term::CondTail {
                    cc,
                    target,
                    fallthrough,
                } => {
                    em.emit_cond(cc);
                    em.ins(Instruction::If(BlockType::Empty));
                    em.emit_tail_call(target);
                    em.ins(Instruction::End);
                    if let Some(bi) = block_index.get(&fallthrough) {
                        em.i32c(*bi as i32);
                        em.local_set(L_PC);
                        em.ins(Instruction::Br(loop_depth));
                    } else {
                        em.ins(Instruction::Unreachable);
                    }
                }
                Term::Ret { imm } => {
                    em.global_get(g(Reg32::Esp));
                    em.i32c(4 + imm as i32);
                    em.ins(Instruction::I32Add);
                    em.global_set(g(Reg32::Esp));
                    em.ins(Instruction::Return);
                }
                Term::IndirectJump(val) => {
                    em.read_val(val);
                    em.local_set(L_T);
                    let mut entries: Vec<(u32, usize)> =
                        block_index.iter().map(|(a, i)| (*a, *i)).collect();
                    entries.sort();
                    for (addr, bi) in entries {
                        em.local_get(L_T);
                        em.i32c(em.loaded.addr_base.wrapping_add(addr) as i32);
                        em.ins(Instruction::I32Eq);
                        em.ins(Instruction::If(BlockType::Empty));
                        em.i32c(bi as i32);
                        em.local_set(L_PC);
                        em.ins(Instruction::Br(loop_depth + 1));
                        em.ins(Instruction::End);
                    }
                    em.ins(Instruction::Unreachable);
                }
                Term::TailCall(t) => em.emit_tail_call(t),
                Term::Loop {
                    kind,
                    target,
                    fallthrough,
                } => {
                    em.global_get(g(Reg32::Ecx));
                    em.i32c(1);
                    em.ins(Instruction::I32Sub);
                    em.global_set(g(Reg32::Ecx));
                    em.global_get(g(Reg32::Ecx));
                    em.i32c(0);
                    em.ins(Instruction::I32Ne);
                    if kind != 0 {
                        em.global_get(ZF);
                        if kind == 2 {
                            em.ins(Instruction::I32Eqz);
                        }
                        em.ins(Instruction::I32And);
                    }
                    em.ins(Instruction::If(BlockType::Empty));
                    if let Some(bi) = block_index.get(&target) {
                        em.i32c(*bi as i32);
                        em.local_set(L_PC);
                        em.ins(Instruction::Br(loop_depth + 1));
                    } else {
                        em.ins(Instruction::Unreachable);
                    }
                    em.ins(Instruction::End);
                    if let Some(bi) = block_index.get(&fallthrough) {
                        em.i32c(*bi as i32);
                        em.local_set(L_PC);
                        em.ins(Instruction::Br(loop_depth));
                    } else {
                        em.ins(Instruction::Unreachable);
                    }
                }
                Term::Jcxz {
                    target,
                    fallthrough,
                } => {
                    em.global_get(g(Reg32::Ecx));
                    em.ins(Instruction::I32Eqz);
                    em.ins(Instruction::If(BlockType::Empty));
                    if let Some(bi) = block_index.get(&target) {
                        em.i32c(*bi as i32);
                        em.local_set(L_PC);
                        em.ins(Instruction::Br(loop_depth + 1));
                    } else {
                        em.ins(Instruction::Unreachable);
                    }
                    em.ins(Instruction::End);
                    if let Some(bi) = block_index.get(&fallthrough) {
                        em.i32c(*bi as i32);
                        em.local_set(L_PC);
                        em.ins(Instruction::Br(loop_depth));
                    } else {
                        em.ins(Instruction::Unreachable);
                    }
                }
                Term::Trap => {
                    em.ins(Instruction::Unreachable);
                }
            }
            let _ = fi;
        }
        em.ins(Instruction::End); // loop
        em.ins(Instruction::End); // exit
        em.ins(Instruction::End);
        code.function(&body);
    }
    // get_xmm(idx, half) -> i64 : low/high 64 bits of XMM[idx]
    let mut get_body = Function::new([(1u32, ValType::I32)]);
    for i in 0..8u32 {
        get_body.instruction(&Instruction::LocalGet(0));
        get_body.instruction(&Instruction::I32Const(i as i32));
        get_body.instruction(&Instruction::I32Eq);
        get_body.instruction(&Instruction::If(BlockType::Empty));
        get_body.instruction(&Instruction::GlobalGet(XMM_BASE + i));
        get_body.instruction(&Instruction::I64x2ExtractLane(0));
        get_body.instruction(&Instruction::GlobalGet(XMM_BASE + i));
        get_body.instruction(&Instruction::I64x2ExtractLane(1));
        get_body.instruction(&Instruction::LocalGet(1));
        get_body.instruction(&Instruction::I32Eqz);
        get_body.instruction(&Instruction::Select);
        get_body.instruction(&Instruction::Return);
        get_body.instruction(&Instruction::End);
    }
    get_body.instruction(&Instruction::I64Const(0));
    get_body.instruction(&Instruction::End);
    code.function(&get_body);
    let mut set_body = Function::new([]);
    for i in 0..8u32 {
        set_body.instruction(&Instruction::LocalGet(0));
        set_body.instruction(&Instruction::I32Const(i as i32));
        set_body.instruction(&Instruction::I32Eq);
        set_body.instruction(&Instruction::If(BlockType::Empty));
        set_body.instruction(&Instruction::LocalGet(1));
        set_body.instruction(&Instruction::I32Eqz);
        set_body.instruction(&Instruction::If(BlockType::Empty));
        set_body.instruction(&Instruction::GlobalGet(XMM_BASE + i));
        set_body.instruction(&Instruction::LocalGet(2));
        set_body.instruction(&Instruction::I64x2ReplaceLane(0));
        set_body.instruction(&Instruction::GlobalSet(XMM_BASE + i));
        set_body.instruction(&Instruction::Else);
        set_body.instruction(&Instruction::GlobalGet(XMM_BASE + i));
        set_body.instruction(&Instruction::LocalGet(2));
        set_body.instruction(&Instruction::I64x2ReplaceLane(1));
        set_body.instruction(&Instruction::GlobalSet(XMM_BASE + i));
        set_body.instruction(&Instruction::End);
        set_body.instruction(&Instruction::Return);
        set_body.instruction(&Instruction::End);
    }
    set_body.instruction(&Instruction::End);
    code.function(&set_body);

    if let DataInitMode::PassiveOnce { init_flag_addr } = cfg.data_init {
        let flag = init_flag_addr as i32;
        let mut b = Function::new([(1u32, ValType::I32)]); // local 0 = state
        let ins = |b: &mut Function, i: Instruction<'static>| {
            b.instruction(&i);
        };
        ins(&mut b, Instruction::Block(BlockType::Empty));
        ins(&mut b, Instruction::Loop(BlockType::Empty));
        ins(&mut b, Instruction::I32Const(flag));
        ins(&mut b, Instruction::I32Const(0));
        ins(&mut b, Instruction::I32Const(1));
        ins(&mut b, Instruction::I32AtomicRmwCmpxchg(ma(2)));
        ins(&mut b, Instruction::I32Eqz);
        ins(&mut b, Instruction::If(BlockType::Empty));
        ins(&mut b, Instruction::I32Const(loaded.base as i32));
        ins(&mut b, Instruction::I32Const(0));
        ins(
            &mut b,
            Instruction::I32Const((loaded.memory_image.len() - loaded.base as usize) as i32),
        );
        ins(
            &mut b,
            Instruction::MemoryInit {
                mem: 0,
                data_index: 0,
            },
        );
        ins(&mut b, Instruction::DataDrop(0));
        ins(&mut b, Instruction::I32Const(flag));
        ins(&mut b, Instruction::I32Const(2));
        ins(&mut b, Instruction::I32AtomicStore(ma(2)));
        ins(&mut b, Instruction::I32Const(flag));
        ins(&mut b, Instruction::I32Const(-1));
        ins(&mut b, Instruction::MemoryAtomicNotify(ma(2)));
        ins(&mut b, Instruction::Drop);
        ins(&mut b, Instruction::Return);
        ins(&mut b, Instruction::End);
        ins(&mut b, Instruction::I32Const(flag));
        ins(&mut b, Instruction::I32AtomicLoad(ma(2)));
        ins(&mut b, Instruction::LocalTee(0));
        ins(&mut b, Instruction::I32Const(2));
        ins(&mut b, Instruction::I32Eq);
        ins(&mut b, Instruction::If(BlockType::Empty));
        ins(&mut b, Instruction::Return);
        ins(&mut b, Instruction::End);
        ins(&mut b, Instruction::LocalGet(0));
        ins(&mut b, Instruction::I32Const(1));
        ins(&mut b, Instruction::I32Eq);
        ins(&mut b, Instruction::If(BlockType::Empty));
        if cfg.shared_memory {
            ins(&mut b, Instruction::I32Const(flag));
            ins(&mut b, Instruction::I32Const(1));
            ins(&mut b, Instruction::I64Const(-1));
            ins(&mut b, Instruction::MemoryAtomicWait32(ma(2)));
            ins(&mut b, Instruction::Drop);
        }
        ins(&mut b, Instruction::End);
        ins(&mut b, Instruction::Br(0));
        ins(&mut b, Instruction::End);
        ins(&mut b, Instruction::End);
        ins(&mut b, Instruction::End);
        code.function(&b);
    }
    code.function(&emit_has_addr_body(loaded, prog));
    code.function(&emit_invoke_body(loaded, prog, total_imports));
    if !ctor_indices.is_empty() {
        // No-arg cdecl ctor dispatch: save x86 esp/eax, call each ctor with a
        // fresh return slot [S-4]=0, restore esp after each call, early-return
        // when esp==0, then restore esp/eax.
        let mut b = Function::new([(2u32, ValType::I32)]); // 0 = S, 1 = saved eax
        let ins = |b: &mut Function, i: Instruction<'static>| {
            b.instruction(&i);
        };
        ins(&mut b, Instruction::GlobalGet(g(Reg32::Esp)));
        ins(&mut b, Instruction::LocalTee(0));
        ins(&mut b, Instruction::I32Eqz);
        ins(&mut b, Instruction::If(BlockType::Empty));
        ins(&mut b, Instruction::Return);
        ins(&mut b, Instruction::End);
        ins(&mut b, Instruction::GlobalGet(g(Reg32::Eax)));
        ins(&mut b, Instruction::LocalSet(1));
        for fi in &ctor_indices {
            ins(&mut b, Instruction::LocalGet(0));
            ins(&mut b, Instruction::I32Const(4));
            ins(&mut b, Instruction::I32Sub);
            ins(&mut b, Instruction::I32Const(0));
            ins(&mut b, Instruction::I32Store(ma(2)));
            ins(&mut b, Instruction::LocalGet(0));
            ins(&mut b, Instruction::I32Const(4));
            ins(&mut b, Instruction::I32Sub);
            ins(&mut b, Instruction::GlobalSet(g(Reg32::Esp)));
            ins(
                &mut b,
                Instruction::Call(total_imports as u32 + 1 + *fi as u32),
            );
            ins(&mut b, Instruction::LocalGet(0));
            ins(&mut b, Instruction::GlobalSet(g(Reg32::Esp)));
        }
        ins(&mut b, Instruction::LocalGet(0));
        ins(&mut b, Instruction::GlobalSet(g(Reg32::Esp)));
        ins(&mut b, Instruction::LocalGet(1));
        ins(&mut b, Instruction::GlobalSet(g(Reg32::Eax)));
        ins(&mut b, Instruction::End);
        code.function(&b);
    }
    module.section(&code);

    let image_base = loaded.base as usize;
    let image_slice = &loaded.memory_image[image_base.min(loaded.memory_image.len())..];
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
    let wat_like = format!(
        "(module ({}memory {} pages) (func (export \"run\") (param i32)))",
        if cfg.shared_memory {
            format!(
                "import \"env\" \"memory\" (memory {} {}{} shared) ",
                pages,
                max_pages.unwrap_or(0),
                ""
            )
        } else {
            String::new()
        },
        pages
    );
    Ok((bytes, wat_like))
}
