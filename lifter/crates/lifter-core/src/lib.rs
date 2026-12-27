//! x86-32 -> WebAssembly lifter core (verification item 0.3, extended).
//!
//! Modules: ELF32 loader, .eh_frame FDE boundaries, relocation/PLT/GOT loader,
//! extended register-machine IR, x86-32 + SSE2 lifter, wasm32 emitter.

pub mod eh_frame;
pub mod elf;
pub mod ir;
pub mod lift;
pub mod link;
pub mod reloc;
pub mod wasm;
