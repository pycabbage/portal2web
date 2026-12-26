# lifter (extended PoC)

検証 0.3 + 拡張実装。詳細設計: `DESIGN.md`、検証結果: `verify/*.json`、元評価:
`docs/verification/03-lifter-evaluation.md`。

- `crates/lifter-core`: ELF32 ローダ (symtab/dynsym/reloc)、`.eh_frame` FDE 抽出、
  リロケーション/PLT/GOT 解決 (`reloc.rs`)、x86-32 整数/フラグ/分岐/call/ret/SSE2
  の lifter (`lift.rs`)、自前 IR (`ir.rs`)、wasm32 emitter (`wasm.rs`)。
- `crates/lifter-cli`:
  - `lift-poc <elf.so> <symbol|0xaddr> <out.wasm> <out.json> [max_funcs]`
  - `lift-poc list <elf.so> [out.json]` — FDE 全関数一覧
  - `lift-poc scan <elf.so> [out.json]` — 全 FDE を走査し trap/SSE/jcc/call 統計
- `verify/`: Unicorn 2.1.4 oracle + Node WebAssembly 差分テスト
  - `python3 lifter/verify/difftest.py --elf <libtier0.so> --lifter lifter/target/release/lift-poc --out report.json --num-funcs 45 --cases 12 --work /tmp/opencode/diffwork`
  - `--addrs 0x...` で関数指定、`--allow-imports` で PLT import スタブを有効化
  - Python 依存: `/tmp/opencode/pylibs` の unicorn 2.1.4 / pyelftools、Node 26。

未対応/部分対応は `DESIGN.md` 参照 (x87, TLS/%gs, C++ 例外, PIC jump table,
間接 call/jmp の一部、cmpxchg/xadd/string ops 等は trap stub + meta 記録)。
