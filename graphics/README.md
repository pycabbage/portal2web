# graphics — VCS / DX9 shader → WGSL toolkit

独立 Cargo workspace。`../vendor/` は読み取り専用、`lifter/` には依存・変更しない。

## Crates

- `crates/vcs-core`: VCS v6 (LZMA1) / v4 (raw SM1.1) コンテナ解析、DX9 トークンデコード (SM1.1/2.0/2b/3.0)、CTAB パース、D3D9 asm 風 disassemble、WGSL エミッタ、inventory 集計。
- `crates/vcs-cli`: `vcs` CLI (`disasm` / `inventory` / `convert` / `opcodes`)。

## Build / Test

```bash
cd graphics
cargo build --release
cargo test --release -p vcs-core
cargo test --release -p vcs-core --test corpus -- --ignored --nocapture
```

WGSL 検証は dev-dependency の `naga` 31.0.1 (parse + validate) でテスト時に実施。

## CLI

```bash
./target/release/vcs disasm   <file.vcs> [--stream N] [--blob N] [--all]
./target/release/vcs convert  <file.vcs> [--stream N] [--blob N] [--out out.wgsl]
./target/release/vcs inventory <shaders-dir> [--json]
./target/release/vcs opcodes
```

- `disasm`: 既定は stream 0 / blob 0。`v4` はスライスごとに 1 stream / 1 blob。
- `convert`: 未対応命令は stderr に一覧を出し、WGSL 内には `// unsupported opcode ...` コメントを残す。
- `inventory`: 371 ファイル全体の subblob/命令/プロファイル/opcode/CTAB 集計。`--json` で機械可読。

## Generated WGSL binding contract

- `@group(0) @binding(0)`: `cbuf: array<vec4<f32>, N>` (D3D9 float constants)
- `@group(0) @binding(1)`: `bbuf: array<vec4<u32>, NB>` (bool constants, when used)
- `@group(0) @binding(2)`: `ibuf: array<vec4<i32>, NI>` (int constants, when used)
- `@group(1) @binding(s)`: `texture_2d<f32> | texture_cube<f32> | texture_3d<f32>` `tex_s{s}`
- `@group(1) @binding(16+s)`: `sampler` `samp_s{s}`

Entry point is `@vertex fn main` or `@fragment fn main`. Result/output locations and PS/VS semantic mapping are fixed conventions; see `../docs/verification/16-vcs2wgsl-status.md`.

## Coverage / status

Current corpus: 371 files, 377,144 sub-blobs, 37,714,451 instructions; 39 observed D3D9 opcodes all supported (100% instruction-level); 38 known D3D9 opcodes are explicitly listed as unsupported (0 occurrences in the corpus). See `../docs/verification/16-vcs2wgsl-status.md` for counts, tests, LoC, and semantic limitations.
