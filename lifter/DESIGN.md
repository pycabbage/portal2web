# Extended lifter design notes (x86-32 ELF -> wasm32)

Extends the verification 0.3 PoC (`docs/verification/03-lifter-evaluation.md`,
DR-005) while keeping the same toolchain: Rust, `iced-x86` decoder, own IR,
`wasm-encoder` emitter. `vendor/` is read-only.

## Scope implemented

- **Function boundaries**: `.eh_frame` CIE/FDE parser (`eh_frame.rs`) extracts all
  FDE pc ranges (libtier0: 1361 FDEs, identical to `readelf --debug-dump=frames`;
  `.symtab` is only used for names). Supports pcrel/sdata4, absptr, udata/sdata,
  `zPLR` augmentation and 64-bit length records; CIE instructions/LSDA are skipped.
- **IR / codegen**: Unsupported instructions lower to `Op::Trap` -> wasm
  `unreachable` and are recorded in `meta.traps` (`func, addr, len, text, reason`);
  lifting continues for the rest of the function and call graph.
- **Integer + flags**: 8/16/32-bit `mov`, `movzx/movsx`, `lea`, `add/sub/and/or/xor`
  (`test/cmp` via non-writing ALU), `adc/sbb`, `inc/dec`, `neg/not`, `shl/shr/sar`,
  `rol/ror`, one-operand `mul/imul` and 2/3-operand `imul`, `div/idiv`, `xchg`,
  `bswap`, `push/pop`, `pushad/popad`, `pushfd/popfd`, `leave`, `cdq/cwd/cbw/cwde`,
  `setcc`, `cmovcc`, direct `jmp`, `jcc`, `loop/loope/loopne`, `jecxz`, direct
  `call`/`ret` (including `ret imm16`), `call +0` PIC thunks, tail calls/conditional
  cold-fragment tail jumps. GPRs and CF/ZF/SF/OF/PF/AF live in mutable wasm globals
  (so flags/callee-saved conventions follow x86 across internal calls).
- **Stack frames**: `push ebp; mov ebp,esp; sub esp,N; ...; leave; ret` works through
  the normal memory/register semantics; internal calls push/pop a pseudo return
  address on the x86 stack (needed by PIC `call/pop` thunks). Stack pointer at
  entry is the exported `run(esp)` parameter.
- **Internal calls**: direct calls to FDE/sized-symbol/tiny-thunk targets are lifted
  recursively into separate wasm functions and called with `call`; self/recursive and
  multi-function chains are supported (BFS, max_funcs cap default 64).
- **SSE2 (core)**: `movaps/movups/movapd/movupd/movdqa/movdqu`, `movss/movsd`,
  `movd/movq`, `movlps/movhps`, `movlhps/movhlps`, `andps/andpd/andnps/andnpd`,
  `orps/orpd/xorps/xorpd`, `pand/pandn/por/pxor`, `paddb/w/d/q`, `psubb/w/d/q`,
  `pmullw/pmulld`, saturating add/sub, `pcmpeqb/w/d`, `pcmpgtb/w/d`,
  `add/sub/mul/div/sqrt/min/max` {`ps,pd,ss,sd}, `cmpps/pd/ss/sd` (predicates
  eq/lt/le/ne), `cvtsi2ss/sd`, `cvttss2si/sd`, `cvtss2si/sd`, `cvtss2sd/sd2ss`,
  `cvtdq2ps`, `cvtdq2pd`, `cvttps2dq`, `ucomiss/ucomisd/comiss/comisd`,
  `movmskps/pd`, packed shifts by imm8, `pslldq/psrldq`, unpack/shufps/shufpd/pshufd.
  XMM0..7 are mutable `v128` wasm globals; scalar compares/ops use lane extract/replace
  and bitselect so upper-lane preservation semantics match SSE.
- **Control flow lowering**: each x86 function becomes a wasm dispatcher loop
  (`block` chain + `br_table` on a pc local); no relooper/structured-CFG pass needed.
- **Relocations / GOT / PLT**:
  - `LoadedImage::load(elf, base)` applies SHT_REL/RELA `R_386_32`, `R_386_PC32`,
    `R_386_GLOB_DAT`, `R_386_JMP_SLOT`, `R_386_RELATIVE` (base-aware; ET_DYN link
    base 0 by default). `R_386_TLS_*` are left untouched and recorded in
    `meta.unresolved`.
  - **TEXTREL policy**: relocation words in executable sections are rewritten once
    in the lifted linear-memory image at lift time; no runtime mprotect/text
    patching is needed. `meta.textrel_count` counts those words.
  - **PLT**: both absolute `jmp [disp32]` (`ff 25`) and PIC `jmp [disp32+ebx]`
    (`ff a3`, ebx = `.got.plt` base) are decoded and mapped through `JMP_SLOT`.
  - **External functions**: undefined function symbols get synthetic stub addresses
    (64-byte slots after the image) and become wasm imports `env.<symbol>` with
    signature `(param i32 esp) (result i32 eax)`. The lifted call pushes the x86
    return address, passes `esp` (pointing at the return address, so cdecl args are
    at `esp+4...`), stores the returned eax, and pops the return address. Hosts may
    also read/write exported memory and `eax..edi/cf..af` globals.
  - **External data**: undefined data symbols are assigned deterministic synthetic
    addresses after the stub area; GOT slots point there and `meta.external_data`
    lists `{name, addr}` so the host can populate/alias them.
  - **PIC base / constants**: GOT-relative PLT, `.got.plt` base setup by
    `__x86.get_pc_thunk` thunks, and absolute `R_386_RELATIVE/32` constants are
    supported. Syntax of relative vs absolute constants follows relocation words;
    direct branches stay in link-address space. `LoadedImage` accepts a non-zero
    load base; the CLI currently fixes base 0.
- **Indirect control flow (partial)**: `jmp [disp + idx*scale]` scans consecutive
  u32 table words inside the function range and dispatches to matching blocks;
  indirect calls/jumps dispatch by comparing against lifted function starts and
  import stub addresses. Unknown targets trap.

## Design memos for partially/unimplemented areas

- **x87 (unimplemented, trap stub)**: `fld/fild/fstp/...` currently record a trap
  and stop that path. Planned representation: model ST(0..7) as 8 memory-mapped
  80-bit slots (or 2xi64 + exponent) plus x87 status/control words, with exact
  rounding/denormal/exception flags; scalar SSE cannot reproduce 80-bit precision.
  libtier0 is sparse in x87 (~0.17% instructions), so it is low priority.
- **TLS (unimplemented, trap stub)**: `%fs/%gs` memory operands trap
  ("segment FS/GS (TLS/fs/gs) not implemented"); `R_386_TLS_* (35..38)` relocations
  are recorded but not applied; `___tls_get_addr` resolves to a normal host import
  stub. Planned: reserve a synthetic TLS block in linear memory, give each module a
  TLS base (fs/gs synthetic base) and lower TLS relocations (`TPOFF`, `DTPOFF`,
  `TLSGD`) to `tls_base + offset` in the loader; `__tls_get_addr` host stub returns
  the block address. Needed mostly for `engine/client/server` (libtier0 has 25 TLS
  relocations but no actual %gs in code).
- **Exceptions (unimplemented)**: FDE boundaries are used, LSDA is skipped, and
  C++ throw/unwind/`_Unwind_Resume`/`__cxa_throw` are ordinary PLT imports (host
  trap/stub) — no wasm EH or shadow-stack unwinding yet. Planned: parse LSDA +
  `.gcc_except_table` action tables (`zPLR` already parsed) and either emit wasm
  EH (`try/catch`) or a personality dispatcher over a shadow return stack; keep
  FDE-based `setjmp/longjmp` unwinding on the host side.
- **Jump tables**: x86 PIC switches commonly expand to
  `mov table(%ebp,%ecx,4),%eax; add %ebp,%eax; jmp *%eax`. The current IR traps
  on unknown indirect targets and only heuristically recovers direct memory
  `jmp [disp+idx*4]` tables. Planned: recognize the three-instruction pattern
  during lifting, resolve `%ebp`/PIC base constants, materialize
  `BTreeMap<x86 target, block>` seeds and add a bounds-checked dispatch. The
  known limitation is visible in test function `0x27c70 -> 0x24ad0` (switch callee
  excluded from the main differential selection because it contains an indirect jmp).
- **Other trap-stubbed instructions** (see `lift-poc scan` output): `cmpxchg`,
  `cmpxchg8b`, `xadd`, `bsr/bsf`, `bt`, string ops (`movs/stos/cmps`), `cpuid`,
  `rdtsc/rdrand/rdseed`, `int3/ud2`, `fxsave/stmxcsr`, some rare SSE4/VEX/shuffle
  forms. They never stop the pipeline; meta records location/mnemonic/reason.

## Verification

Reusable harness in `lifter/verify/`:

- `run_wasm.mjs`: Node 26 runner (WebAssembly.validate + instantiate + per-case
  register/flag/XMM/memory reset + host import stubs `env.*(esp)->eax`).
- `difftest.py`: selects FDE functions via `lift-poc scan`, lifts each to wasm,
  prepares identical initial memory in Unicorn 2.1.4 x86-32 and V8, runs random
  inputs (GPRs, ESP/stack args, initial EFLAGS/XMM), and compares final GPRs/ESP,
  EFLAGS mask (CF/PF/AF/ZF/SF/OF), XMM0..7 and written/watched memory words.
- Reports:
  - `lifter/verify/difftest-libtier0.json`: 42 real libtier0 functions, 484 valid
    cases, **484 matches / 0 mismatches (100%)**. Includes 7 SSE functions, 7
    multi-function internal-call chains, 5 branch/Jcc functions, 23 integer
    functions, and the original PoC `0x1b9e0`. 769 random cases were skipped due
    to native unmapped-pointer access/timeout (not counted as passes).
  - `lifter/verify/sse-libtier0.json`: 8 SSE functions, 64/64 matches.
  - `lifter/verify/import-stubs-libtier0.json`: 3 PLT-import functions
    (`memcpy`, `memmove`, `memset`), 24/24 matches with host stub calls observed
    (6/7/8 calls) and identical x86-compatible Unicorn stubs.
- `lift-poc scan` on libtier0: 1361 FDEs, **1047 functions without traps** (47,071
  decoded root instructions), 314 functions contain at least one trap stub.
- `lift-poc list` FDE ranges match `readelf --debug-dump=frames` (1361).
