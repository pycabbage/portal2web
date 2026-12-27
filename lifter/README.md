# lifter (extended PoC)

検証 0.3 + 拡張実装。詳細設計: `DESIGN.md`、元評価:
`docs/verification/03-lifter-evaluation.md`。検証レポートは `dist/verify/*.json` に生成する(gitignore 対象。リポジトリには JSON/TSV/CSV を置かない)。

- `crates/lifter-core` (repo root workspace): ELF32 ローダ (symtab/dynsym/reloc)、`.eh_frame` FDE 抽出、
  リロケーション/PLT/GOT 解決 (`reloc.rs`)、x86-32 整数/フラグ/分岐/call/ret/SSE2
  の lifter (`lift.rs`)、自前 IR (`ir.rs`)、wasm32 emitter (`wasm.rs`)。
  全 lifted module は既存 function/export の後ろに `p2w_has_addr(addr: i32) -> i32` /
  `p2w_invoke(addr: i32, arg: i32) -> i32` を追加 export する(詳細は `DESIGN.md`、
  unknown addr / esp==0 は sentinel `-99`)。
- `crates/lifter-cli`:
  - `lift-poc <elf.so> <symbol|0xaddr> <out.wasm> <out.json> [max_funcs] [options]`
  - options: `--shared-memory --max-memory-pages N --memory-pages N --data-init active|host|passive-once
    --memory-image-out PATH --init-flag-addr ADDR --atomics/--no-atomics --strict-atomics
    --tso-fences --tls-layout --tls-module-id N --tls-tp-offset N --tls-symbol NAME=MOD:OFF
    --load-base ADDR --extern-base ADDR --extern-size SIZE`
  - multi-ELF: `--link-elf PATH` (repeatable), `--link-base PATH=ADDR` (per-module explicit base;
    default auto bases are 64KiB-aligned starting at `0x01000000`), `--link-tls-module-id PATH=N`,
    `--root [MODULE:]SYMBOL|0xADDR` (repeatable; MODULE is a 0-based index, module stem/name or path;
    the positional target is always rooted in the primary ELF). Without `--link-elf` the old
    single-ELF path is unchanged. Multi-ELF lifts cross-module call graphs into one wasm module,
    resolves linked symbols/relocations including TLS/TLS-module ids and optional COPY, emits
    `__wasm_call_ctors` when constructors exist (no-op-compatible no-arg cdecl dispatch, saved/restored
    ESP/EAX), and records `modules`/`symbols`/`ctors`/`roots` metadata plus a combined host memory
    image for `--data-init host`. Library API: `lifter_core::link::{LinkInput, load_linked,
    lift_linked_program}`.
  - `lift-poc list <elf.so> [out.json]` — FDE 全関数一覧
  - `lift-poc scan <elf.so> [out.json]` — 全 FDE を走査し trap/SSE/jcc/call/atomic/lock 統計
- `crates/lifter-verify`: TOML スイート駆動の検証エンジン。
  - スイート: `verify/suites/*.toml`(kind ごとの宣言的テーブル)
  - fixture: `verify/fixtures/*.{c,s}`
  - 共通ランナー: `verify/run_wasm.mjs` / `verify/extern_trampoline.mjs` / `verify/invoke_addr.mjs` / `verify/shared_memory_smoke.mjs` / `verify/cp0_cp1_smoke.mjs` / `verify/cp2_large_image_boot.mts`
  - 実行: `cargo build --release -p lifter-verify` の後
    `target/release/lifter-verify`(全スイート)または
    `target/release/lifter-verify --suite 09-difftest-libtier0` など。
    任意の cwd から実行可能。結果は `dist/verify/<suite>.json` と `dist/verify/summary.json`、
    作業ファイルは `dist/verify/work/` に生成される。
  - スイート:
    - `01-atomic-lock-scan` — 全 39 .so の lock サイト分類(9,391 sites / 未対応 0)
    - `02-register-atomic-scan` — register-only atomic 形式と lift trap 集計
    - `03-pthread-self-scan` — pthread_self / ThreadGetCurrentId の ID 利用検証(3,793 call sites / 0 deref)
    - `04-tso-analysis` — x86 TSO 証拠と `--tso-fences` の wasm 検証
    - `05-tls-reloc-real` — 全 39 .so の DTPMOD32/DTPOFF32 実データ検証
    - `06-shared-memory-smoke` — shared memory import + passive-once/host-init smoke
    - `07-cp0-cp1-smoke` — CP0⇔CP1 Node 2-worker smoke(実 libtier0/libmimalloc 含む)
    - `08-cp2-large-image` — 17.8 MiB 合成 lifted image の CP2 loader boot
    - `09-difftest-libtier0` — 実 libtier0 関数の Unicorn vs Node/V8 差分
    - `10-diff-atomics-tls` — atomic/TLS fixture の Unicorn vs Node/V8 差分
    - `11-diff-load-base` — base 0 / 0x10000000 の load-base 差分
    - `12-extern-trampoline` — 外部予約アドレス範囲への間接/直接 call を `env.__p2w_external_call` に委譲(ret/target/args 観測、eax/esp 整合、範囲外の内部間接 call、範囲未設定時)
    - `13-invoke-addr` — `p2w_has_addr` / `p2w_invoke` の内部関数・ELF import stub(based/unbased)・未知 addr sentinel `-99`・esp==0・reentrant host callback(外側 stack 保持)・stack locals/内部 call を検証
    - `14-multi-elf-link` — 3 module(A/B/C)の disjoint base(auto/explicit) link、B 関数/global/vtable 間接 call、`env.host_add` 重複 import 統合、ctor `.init_array` と `__wasm_call_ctors`、cross-module TLS DTPMOD/DTPOFF、`p2w_has_addr`/`p2w_invoke`、extern range、metadata/image 検証`
  - エンジンの依存: Rust(`lifter-core`, `iced-x86`, `unicorn-engine`, `toml`, `sha2`)、Node 26、`as`/`ld`/`gcc -m32`。Python は不要。
- CP2/CP3 テスト用 fixture: `lifter/verify/build_fixtures.sh`(`OUT_DIR` 既定 `dist/fixtures/`、gitignore 対象。任意の cwd から実行可)。

CP0 実装済み: shared memory import / passive-once + host image 初期化 / lock・atomic・
fence lowering (unaligned は `env.__atomic_unaligned_rmw` import へフォールバック) /
PT_TLS + TLS リロケーション + `%fs/%gs` lowering。未対応/部分対応は `DESIGN.md`
参照 (x87, C++ 例外, PIC jump table, 間接 call/jmp の一部、string ops 等は
trap stub + meta 記録; register-only bt/bts/btr/btc/xadd/cmpxchg は実装済み。
unaligned helper 本体と `___tls_get_addr`/`__tls_get_addr` は CP1 runtime-threads)。
