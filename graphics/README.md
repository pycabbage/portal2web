# graphics — VCS / DX9 shader → WGSL toolkit

独立 Cargo workspace。`../vendor/` は読み取り専用、`lifter/` には依存・変更しない。

## Crates

- `crates/vcs-core`: VCS v6 (LZMA1) / v4 (raw SM1.1) コンテナ解析、DX9 トークンデコード、WGSL エミッタ、SHA-256、LZ4 pack/index。
- `crates/vcs-cli`: `vcs` CLI (`pack`)。

## Build / Test

```bash
cd graphics
cargo build --release
cargo test --release --workspace
cargo test --release --test regression -- --ignored --nocapture
```

WGSL 検証は dev-dependency の `naga` 31.0.1 (parse + validate) でテスト時に実施。

## CLI

```bash
cargo run --release --bin vcs -- pack <file-or-dir>... --out <dir> \
  [--logical-prefix p2w/shaders/vcs] [--pack-size bytes] [--max-files N] [--strict]
```

- `pack`: 全 subblob を SHA-256 key で重複排除し、LZ4 圧縮 WGSL pack (既定 4 MiB 目標) + 52 byte fixed entry の binary index `index.vcsidx` を出力する (JSON 出力なし、再現可能)。詳細は `../docs/verification/19-vcs-runtime-shader-registry.md`。

### Trimmed diagnostics

LoC 削減のため CLI の `disasm` / `convert` / `inventory` / `opcodes` と `disasm` / `inventory` モジュールを削除した。WGSL 変換 API (`convert_shader`) と VCS/bytecode パーサ、pack/index は維持。CTAB は型のみ保持しパースは簡略化。

## Generated WGSL binding contract

- `@group(0) @binding(0)`: `cbuf: array<vec4<f32>, N>` (D3D9 float constants)
- `@group(0) @binding(1)`: `bbuf: array<vec4<u32>, NB>` (bool constants, when used)
- `@group(0) @binding(2)`: `ibuf: array<vec4<i32>, NI>` (int constants, when used)
- `@group(1) @binding(s)`: `texture_2d<f32> | texture_cube<f32> | texture_3d<f32>` `tex_s{s}`
- `@group(1) @binding(16+s)`: `sampler` `samp_s{s}`

Entry point is `@vertex fn main` or `@fragment fn main`. Result/output locations follow fixed stage conventions.

## Coverage / status

Current corpus: 371 files, 377,144 sub-blobs, 37,714,451 instructions; 39 observed D3D9 opcodes all supported; 38 known D3D9 opcodes are explicitly listed as unsupported (0 occurrences in the corpus).
