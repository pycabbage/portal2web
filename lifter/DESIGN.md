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
    direct branches stay in link-address space. `--load-base BASE` places the
    ELF at `[BASE, BASE+image_end)`, applies all data/GOT/TEXTREL/absolute
    relocations with BASE, pushes base-adjusted return addresses for
    `__x86.get_pc_thunk`, matches import stubs in both link/based forms, and
    handles base-adjusted indirect jump-table words; active/passive data copy
    only the ELF slice at offset BASE, and HostImageOnce writes that slice
    (`meta.loadBase`, `memory_image_offset`, `memory_image_size`,
    `func_addr_loaded`).
- **Indirect control flow (partial)**: `jmp [disp + idx*scale]` scans consecutive
  u32 table words inside the function range and dispatches to matching blocks;
  indirect calls/jumps dispatch by comparing against lifted function starts and
  import stub addresses. Unknown targets trap.
- **Host-resolved external call range**: CLI `--extern-base ADDR --extern-size SIZE`
  (decimal or `0x` hex; both required together; `size=0` disables) declares an
  externally-reserved target range `[base, base+size)` checked in u64 (wrap-safe;
  wasm uses unsigned i32 compares / omits the upper bound when the end exceeds
  `u32::MAX`). The wasm appends `env.__p2w_external_call (param i32 esp) (result i32 eax)`
  after existing ELF/helper imports so existing indices stay stable. Indirect calls
  (memory/register) and direct rel32 calls/tail calls hitting the range build the
  x86 caller stack as `[esp]=base+ret`, `[esp+4]=target` (exact numeric target),
  `[esp+8]=arg0`, `[esp+12]=arg1`, call the import with that esp, restore esp
  (pop target + return address, +8), and store the result in eax; args stay
  unshifted because target is pushed before the return address. Targets outside
  the range keep the old internal/import dispatch (including when a range is set).
  Meta records `extern_range {base, base_u32, size, end, import}` and adds
  `__p2w_external_call` to `runtime_imports` when enabled; no range leaves wasm/meta
  output unchanged.
- **Worker entry / reentrant invoke exports (always emitted)**: appended after all existing
  wasm types/functions/exports (new type `(i32,i32)->i32`; existing indices and behavior
  unchanged):
  - `p2w_has_addr(addr: i32) -> i32`: returns 1 if `addr` equals a lifted internal function
    start (`loadBase + f.addr`) or an ELF import stub address accepted by
    `find_import_stub` (both based `stub_addr` and unbased `stub_addr - loadBase`), else 0.
    External-range synthetic targets are not reported (and not dispatched by `p2w_invoke`).
  - `p2w_invoke(addr: i32, arg: i32) -> i32`: dispatches the same base-aware internal starts
    and import stubs as `emit_indirect_call`; unknown address returns sentinel `-99`
    (`wasm::INVOKE_SENTINEL`) without trapping. Saves current x86 `esp` as S in a wasm local;
    if S == 0 returns `-99` without trapping. Otherwise writes the cdecl entry frame
    `[S-4] = arg`, `[S-8] = 0` return slot, sets global `esp = S-8`, calls the lifted internal
    function (reading `eax` global after return) or calls `env.<import>(S-8)` (then setting
    `eax` to the result), restores global `esp = S`, and returns the result. Other x86
    registers/flags follow normal callee clobber semantics (no save/restore). S/result are
    locals and writes stay below S, so reentrant host callbacks during an outer import call
    preserve `[S]` return address, `[S+4..]` arguments and the outer `esp`; fresh workers set
    exported `esp` before calling. Import-stub dispatch always uses the cdecl `[esp+4]` arg
    layout, including `___tls_get_addr`/`__tls_get_addr` (direct lifted calls keep their EAX
    adaptation).
- **Register-only atomics**: `bt/bts/btr/btc` (register/imm forms) and
  register `xadd/cmpxchg` lower to `Op::RegAtomic` with normal x86 flags;
  register `xchg` uses `Op::Xchg`. Static scan of all 39 vendor `.so` files:
  428 `bt`, 9 `bts`, 7 `btr`, 85 `xchg` register-only (0 register `xadd/cmpxchg`);
  lift traps for these forms dropped from 403 (`bt` 392/`bts` 8/`btr` 3) to 0
  (`dist/verify/02-register-atomic-scan.json`).
- **TSO fences (`--tso-fences`)**: inserts `memory.atomic.fence` (seq_cst)
  after each non-atomic x86 memory store (integer/SSE memory stores; skipped when
  `--strict-atomics` already emits seq_cst atomic stores). Static evidence:
  lock-free acquire paths use `lock cmpxchg`/implicit `xchg`/`lock sub` (seq_cst
  in wasm), but the inlined `CThreadSpinRWLock` write-unlock path (`shaderapivk`
  0x786de/0x786e5) clears the lock word with plain stores after protected work;
  fencing plain stores restores wasm store-release ordering. Plain push/pop
  stack accesses are not fenced; default off to avoid overhead. `dist/verify/04-tso-analysis.json`.
- **Atomics / fences (CP0)**: lock-prefixed `add/or/and/sub/xor/adc/sbb/inc/dec/neg/not/xadd/cmpxchg`,
  `cmpxchg8b`, `bts/btr/btc/bt`, implicit-lock memory `xchg` (8/16/32-bit, plus 64-bit cmpxchg8b)
  and `mfence/sfence/lfence` lower to wasm atomic RMW/CAS loops with x86-compatible
  CF/PF/AF/ZF/SF/OF (cmpxchg8b updates ZF only). Direct RMW uses table-driven
  `i32.atomic.rmw*`/`i64.atomic.rmw.cmpxchg`; neg/adc/sbb/bit ops use cmpxchg CAS loops.
  Every dynamically addressed site emits a runtime alignment guard: aligned accesses use
  wasm atomics, misaligned accesses call the runtime import
  `env.__atomic_unaligned_rmw(op,width,addr,src_lo,src_hi,exp_lo,exp_hi)->i64` (single
  host-lock RMW contract; runtime-threads implementation is CP1; verify/run_wasm.mjs has a
  JS test stub). Per-site classification (kind/width/class/aligned) is written to
  `meta.atomics` / `meta.atomic_classification`, and all 9,391 lock prefixes across the 39
  vendor .so files classify as supported (0 unsupported; includes 2,945 RMW, 4,349 xadd,
  1,201 cmpxchg, 889 cmpxchg8b, 5 inc/dec, 2 lock xchg). Runtime-threads exports
  `__atomic_unaligned_rmw` (lock-protected byte-wise RMW, widths 1/2/4/8 incl. cmpxchg8b).
  `___tls_get_addr` (ELF GLIBC_2.3 name) is accepted as a TLS import; the lifter adapts
  the i386 EAX `tls_index*` argument to the cdecl `(esp)->eax` runtime stub. `--tls-symbol
  NAME=MOD:OFF` binds cross-module TLS symbols (e.g. `g_nThreadID=3:8`); DTPMOD32-only GOT
  pairs keep their static second word, and DTPOFF32 pairs write the resolved offset.
- **Shared memory / data init (CP0)**: `wasm.rs` exposes `EmitConfig` / `emit_module_with_config`
  (`shared_memory`, `memory_min_pages`, `memory_max_pages`, `data_init`, `atomics`,
  `strict_atomics`, `tls`). With `shared_memory=true` the module imports
  `env.memory (memory MIN MAX shared)` instead of defining/exporting `memory`, and requires
  an explicit maximum. Data init modes: `Active` (legacy non-shared default),
  `HostImageOnce` (no data section; host writes `LoadedImage::memory_image` / CLI
  `--memory-image-out` once before workers instantiate), and `PassiveOnce { init_flag_addr }`
  (passive segment + exported `__init_memory_once` doing atomic CAS 0->1, `memory.init`/
  `data.drop`, store 2 + `memory.atomic.notify`, losers `memory.atomic.wait32`; `run` calls
  it too). Non-shared default output remains active-data/segments-compatible.
- **TLS (CP0)**: `elf.rs` retains `PT_TLS` (`vaddr/offset/filesz/memsz/align/.tdata`) as
  `Elf32::tls`; `reloc.rs` resolves `R_386_TLS_TPOFF(32)/IE/GOTIE/LE(32)/LDO_32/GD_32/LDM_32`
  and `DTPMOD32/DTPOFF32` (GD/LDM markers kept applied; runtime calls `__tls_get_addr`).
  Synthetic static TLS uses i386 variant-II distances: `tp_offset = -align_up(memsz, align)`,
  offset relocs write `tp_offset + tls_sym_offset + addend`; DTPMOD writes module_id and
  DTPOFF/LDO write block-relative offsets. `ir::Mem` gained `segment: MemSeg` and the emitter
  adds mutable exported `fs_base`/`gs_base` globals in `emit_addr`; `meta.tls` emits
  `{module_id, tp_offset, tdata_ptr, tdata_size, tbss_size, tls_align, tdata_hex}`.
  Unresolved TLS relocs are 0 on libtier0/engine/client/server; `--tls-module-id` and
  `--tls-tp-offset` override defaults.
- **Multi-ELF linking (M3a)**: `link.rs` adds `LinkInput`, `load_linked` and
  `lift_linked_program`. Modules load at disjoint bases (auto 64KiB-aligned from
  `0x01000000` or explicit per-module bases; single-ELF default remains unchanged).
  A global strong/weak symbol table and per-module relocation pass resolve cross-module
  `R_386_32`/`PC32`/`GLOB_DAT`/`JMP_SLOT`/`RELATIVE`/TEXTREL plus best-effort
  `R_386_COPY` to the defining module's loaded address; only host-only UND symbols become
  globally deduped `env.*` function/data imports. Per-module TLS layouts get module ids
  and cross-module TLS `DTPMOD32`/`DTPOFF32`/TPOFF/LE/IE relocations resolve to the defining
  module's TLS block/TP offset. Lifted IR addresses are loaded absolute addresses
  (`addr_base=0`), so direct/indirect dispatch, `p2w_has_addr`/`p2w_invoke`, and extern-range
  handling work over one unified function map; functions referenced by relocation slots
  (vtable/function-pointer data) are auto-included. `.init_array` entries are collected in
  module then array order and included outside the call graph; `__wasm_call_ctors` is emitted
  only when constructors are lifted into the combined program (no args/results; saves/restores
  x86 ESP/EAX, sets `[S-4]=0` cdecl return slot, early-returns when ESP==0; compatible with
  RuntimeHost's ctor export candidates). For `--data-init host` the CLI writes one combined
  slice covering all module bases (`memory_image_offset` = lowest base); metadata adds
  `modules` (path/name/loadBase/imageOffset/imageSize/tlsModuleId/ctors), `symbols`/`symbol_details`,
  `ctors`, `roots`, `tls_modules`, and `link_mode: "multi-elf"`. CLI:
  `--link-elf PATH` (repeatable), `--link-base PATH=ADDR`,
  `--link-tls-module-id PATH=N`, `--root [MODULE:]SYMBOL|0xADDR`. Single-ELF constructors use
  the same emission only when the whole ctor list lifts trap-free (existing vendor CRT ctors
  with unsupported x87/cpuid instructions keep legacy single-ELF output).
- **CLI**: `lift-poc ... --shared-memory --max-memory-pages N --memory-pages N
  --data-init active|host|passive-once --memory-image-out PATH --init-flag-addr ADDR
  --atomics/--no-atomics --strict-atomics --tso-fences --tls-layout --tls-module-id N
  --tls-tp-offset N --tls-symbol NAME=MOD:OFF --load-base ADDR --extern-base ADDR
  --extern-size SIZE`; meta adds
  `atomics`/`atomic_classification`, `tls`, `shared_memory`, `loadBase`,
  `memory_min_pages`/`memory_max_pages`, `data_init`, `memory_image_file`,
  `memory_image_offset`/`memory_image_size`, `func_addr_loaded`, `tso_fences`,
  `runtime_imports`, `exports` (always lists `p2w_has_addr`/`p2w_invoke`, plus
  `__wasm_call_ctors` when constructors are emitted), and scan adds
  `lock_scan` (linear executable-section lock census).

## Design memos for partially/unimplemented areas

- **Multi-ELF link model limitations**: ELF symbol visibility (`STV_HIDDEN`/`STV_PROTECTED`) is
  not parsed; strong global definitions win (first module in link order on ties) and weak
  definitions are overridden by a strong one elsewhere. Versioned symbols are matched by base
  name (text after `@` stripped); GNU version dependencies are not checked. Unresolved weak
  UND symbols resolve to 0 (direct PLT calls to an unresolved weak function are not given a
  synthetic stub and may trap if executed). `R_386_COPY` copies `st_size` bytes from the
  other module's strong definition into the copy slot, but lazy PLT/runtime symbol lookup is
  not modeled and `R_386_IRELATIVE`/IFUNC resolvers are not executed. Cross-module TLS
  resolves `STT_TLS` definitions using the defining module's `module_id`/`tp_offset`;
  host-only undefined TLS symbols (other than `g_nThreadID`/explicit `--tls-symbol`)
  fall back to self-module zero offset, and per-thread TLS blocks still need host/runtime
  initialization as in CP1. Multi-ELF lifting assumes the combined image fits in wasm32
  linear memory and applies `max_funcs` after roots/ctors; auto bases avoid explicit module
  ranges but can be non-monotonic around explicit `--link-base` reservations. Single-ELF
  vendor constructors with unsupported instructions are skipped as a group to keep existing
  single-ELF lifts trap-free.
- **x87 (unimplemented, trap stub)**: `fld/fild/fstp/...` currently record a trap
  and stop that path. Planned representation: model ST(0..7) as 8 memory-mapped
  80-bit slots (or 2xi64 + exponent) plus x87 status/control words, with exact
  rounding/denormal/exception flags; scalar SSE cannot reproduce 80-bit precision.
  libtier0 is sparse in x87 (~0.17% instructions), so it is low priority.
- **TLS (CP0 implemented, runtime CP1)**: `%fs/%gs` segments lower through exported
  `fs_base`/`gs_base` globals; `PT_TLS` and the TLS relocation table are applied at lift
  time. `__tls_get_addr` remains a host/runtime import stub (CP1 runtime-threads returns the
  per-thread block via `tls_module_table`); GD/LDM relocation sequences are recorded applied
  and rely on DTPMOD/DTPOFF GOT pairs. Caller must set `gs_base`/`fs_base` to the thread's
  TP and copy `.tdata`/zero `.tbss` at `TP + tp_offset` on thread creation.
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
- **Other trap-stubbed instructions** (see `lift-poc scan` output): `bsr/bsf`,
  string ops (`movs/stos/cmps`), `cpuid`,
  `rdtsc/rdrand/rdseed`, `int3/ud2`, `fxsave/stmxcsr`, some rare SSE4/VEX/shuffle
  forms. They never stop the pipeline; meta records location/mnemonic/reason.

## Verification

Reusable harness in `lifter/verify/` (TOML suites in `suites/`, declarative fixtures in
`fixtures/`, reports generated under `dist/verify/` and gitignored; no Python in tree):

- `run_wasm.mjs`: Node 26 runner (WebAssembly.validate + instantiate + per-case
  register/flag/XMM/memory reset + host import stubs `env.*(esp)->eax`).
- `invoke_addr.mjs`: Node/V8 runner for suite 13 (`p2w_has_addr`/`p2w_invoke`,
  fresh/reentrant frames, import stubs, sentinel cases).
- `crates/lifter-verify`: common Rust engine. Reads `verify/suites/*.toml`, compiles
  C/asm fixtures, lifts with `lift-poc`, runs Unicorn 2.1.5 x86-32 oracle (Rust
  bindings), Node/V8 wasm execution, and static ELF analysis via `lifter-core` /
  `iced-x86`. Run `target/release/lifter-verify` (all suites) or
  `--suite NAME`; outputs `dist/verify/<suite>.json` + `summary.json`.

Current suite results (all PASS, 0 mismatches unless noted):

- `09-difftest-libtier0`: 27 selected real libtier0 functions, 160/160 Unicorn-vs-V8
  cases match (integer/Jcc/call/SSE2 mix; plus import-stub coverage in engine).
- `10-diff-atomics-tls`: 97 functions, 775/775 cases match (all lock RMW/inc/dec/neg/
  not/xadd/cmpxchg/cmpxchg8b/bit/adc/sbb, xchg implicit lock, register-only
  bt/bts/btr/btc/xadd/cmpxchg, unaligned helper fallback, fences, TLS LE/IE and
  `%gs`/`%fs` TPOFF, tdata/tbss init; `--tls-layout` metadata and libtier0
  DTPMOD32/DTPOFF32 relocation resolution check).
- `11-diff-load-base`: fixture 8 functions + 5 real libtier0 functions at base 0 and
  0x10000000, 26 functions / 104 cases match (PC-relative call/branch, GOT/PIC,
  TEXTREL absolute data/constants, indirect jump table).
- `12-extern-trampoline`: fixture proves indirect memory call into the
  0x6d000000+ range reaches `env.__p2w_external_call` with [esp]=ret,
  [esp+4]=target, [esp+8..]=args, eax propagation, caller esp/stack integrity,
  direct rel32 external call, out-of-range internal indirect call, and no-range/
  size=0 legacy trap behavior.
- `14-multi-elf-link`: 3 linked modules (`mod_a` primary root, `mod_b` cross-module
  functions/global/vtable/TLS/ctor, `mod_c` A->C->B chain and duplicate host import) at
  explicit bases `0x01000000/0x01100000/0x01200000` and auto bases
  `0x01000000/0x01010000/0x01020000`; 12 lifted functions, 0 traps, 1 ctor,
  deduped `env.host_add` + `env.__tls_get_addr` + `env.__p2w_external_call`;
  Node/V8 verifies `__wasm_call_ctors` once (ESP/EAX restored, ctor counter==7),
  cross-module function/global/vtable indirect call root result
  `eax=0x1c60`, `b_global=0x1d60`, `p2w_has_addr`/`p2w_invoke` on B function,
  cross-module TLS DTPMOD/DTPOFF pair (`2:0`) and runtime probe `0x12345678`,
  extern range trampoline, combined image relocations, metadata modules/symbols/ctors/roots.
- `13-invoke-addr`: fixture proves always-present `p2w_has_addr`/`p2w_invoke` exports,
  base-aware internal starts at loadBase 0x100000, based/unbased import stub matching,
  repeated arg-add invokes restoring x86 esp, unknown-addr and esp==0 sentinel `-99`,
  stack locals + internal call, direct import-stub invoke, and reentrant host-callback
  invoke from root without clobbering the outer stack (all Node/V8 valid).
- `01-atomic-lock-scan`: all 39 unique vendor `.so`, 9,391 lock-prefixed sites,
  0 unsupported/unresolved; `02-register-atomic-scan`: register-only atomic census,
  0 remaining traps; `03-pthread-self-scan`: 3,793 call sites, 0 pointer-dereference.
- `04-tso-analysis`: TSO evidence + `--tso-fences` fixture (fence count 0 -> 2,
  both wasm modules valid by Node); `05-tls-reloc-real`: 51 DTPMOD32 + 5 DTPOFF32
  relocations, 46 DTPMOD-only word2 offsets preserved, module bindings 3/7:8 verified.
- `06-shared-memory-smoke`: shared memory import, passive-once init flag/wait and
  host image init both pass; `07-cp0-cp1-smoke`: Node 2-worker CP0+CP1 integration
  (lifted GD/TLS/LE, `gs:[0]`/`gs:[0x14]`, unaligned 4B/8B, `__init_memory_once`,
  real libtier0 `ThreadGetCurrentId`/`ThreadInMainThread`, libmimalloc 0x90c0);
  `08-cp2-large-image`: 17.8 MiB image at loadBase 0x01000000 via CP2 manifest
  `memoryImage.offset`, P=2 boot pass.
- `lift-poc scan` on libtier0: 1361 FDEs; static lock/atomic classification is
  recorded in `dist/verify/01-atomic-lock-scan.json`.
