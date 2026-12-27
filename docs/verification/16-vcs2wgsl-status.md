# 検証 16: VCS → WGSL 変換器 実装ステータス

対象: `graphics/` (新規独立 Cargo workspace)。`lifter/` 非変更、`vendor/` 読取専用。
関連: `docs/verification/05-shader-pipeline.md`, `docs/verification/04-graphics-abi.md`, `docs/03-decision-records.md` DR-005/DR-006。

## 0. 結論サマリ

- VCS v6 (fxc 366 本) / v4 (psh+vsh 5 本) の Rust ライブラリ + CLI (`disasm` / `inventory` / `convert` / `opcodes`) を `graphics/` に新規実装。
- **全 371 ファイルをパース・デコードし、エラー 0**。
  - v6: **377,128 サブブロブ / 37,713,799 命令**、31,749 LZMA ブロック、展開後 898,982,012 bytes。検証 05 の既知数値と完全一致。
  - v4: 5 ファイル / **16 スライス / 652 命令**（ps_1_1 2 スライス 13 命令、vs_1_1 14 スライス 639 命令）。
  - 合計 371 ファイル / **377,144 サブブロブ / 37,714,451 命令**、パース失敗 0。
- 実データに出現する **39 命令種別すべて**を WGSL エミッタで処理（命令数ベースの変換済み率 **100%**）。全 377,144 サブブロブの emit スイープで未対応命令 0・警告 0。さらに未出現の 4 命令 (nop/sub/break/defb) を実装済みで、対応 43 種。
- D3D9 仕様上は存在するが本コーパスで未出現の **38 命令**は明示的な未対応リスト (`unsupported_opcode_list()` / `vcs opcodes`) に列挙。未対応命令を含むシェーダは `UnsupportedOp` を返し、WGSL 内にコメントプレースホルダを出して他の対応命令は変換する。
- WGSL の構文・型検証は **naga 31.0.1** (`wgsl-in`、parse + Validator(ValidationFlags::all, Capabilities::all)) を dev-dependency としてテストで実施。代表 22 実シェーダ + v4 全 16 スライス + サンプル抽出 1,294 サブブロブがすべて valid。
- **GPU 実行・見た目一致の検証は未実施**。以下の残課題参照。

## 1. 実装構成

```
graphics/
  Cargo.toml                       # independent workspace
  README.md
  crates/vcs-core/
    src/container.rs               # VCS v6/v4 container, seek/remap/blocks, LZMA1 raw
    src/bytecode.rs                # DX9 token decoder (SM1.1/SM2.0/SM2b/SM3.0), IR
    src/ctab.rs                    # D3DX9 CTAB parser
    src/disasm.rs                  # D3D9 asm-like disassembler
    src/wgsl.rs                    # DX9 IR -> WGSL emitter + supported/unsupported table
    src/inventory.rs               # corpus aggregate statistics
    src/error.rs, src/lib.rs
    tests/{smoke.rs,representative.rs,corpus.rs}
  crates/vcs-cli/
    src/main.rs                    # vcs disasm|inventory|convert|opcodes
```

CLI:

```bash
cd graphics
cargo build --release
./target/release/vcs disasm ../vendor/"Portal 2"/platform/shaders/fxc/bloom_ps20.vcs
./target/release/vcs inventory ../vendor/"Portal 2"/platform/shaders --json
./target/release/vcs convert ../vendor/"Portal 2"/platform/shaders/fxc/parallaxtest_ps30.vcs --out /tmp/out.wgsl
./target/release/vcs opcodes
```

### 1.1 コンテナ (container.rs)

- v6: 7×u32 header、seek 表、sentinel `{0xffffffff, fileSize}`、末尾の remap 表、`0x40000000` LZMA ブロック列、`{u32 dynamicComboId, u32 bytecodeSize, bytecode}` フレーミングを境界検査付きで解析。
  - LZMA1 raw は `lzma-rs` (`raw_decoder`) で展開。props/lc/lp/pb/dict・ブロック長・展開サイズ一致を検証。
  - v6 の seek ID 昇順・リマップキー昇順/参照先存在・dynamicComboId 範囲/昇順も検証。
- v4: 28-byte header の後ろに `totalCombos` 個の `{offset,size}` スライス表、各スライスは生 SM1.1 バイトコード。連続性・バウンダリ・バージョントークンを検証。
- 注: 検証 05 §2.2 は「sentinel の2つめの値 = リマップ件数」と書いているが、実データでは sentinel の2つめは **fileSize** で、リマップ件数はその直後の別 u32。例示された 796 / 16,174 は remapCount と一致することを確認済み。パーサは両方を別々に検証する。

### 1.2 DX9 バイトコード decoder / IR (bytecode.rs, ctab.rs)

- プロファイル: `ps_1_1` `vs_1_1` `ps_2_0` `ps_2_b(0xffff0201)` `vs_2_0` `ps_3_0` `vs_3_0`。
- SM2+/SM3: 命令長 = opcode token bits24-27 = 論理オペランド数ではなく**生 DWORD 数**。相対定数ソース (`cN[a0.comp]`) は次 DWORD の相対アドレストークン (regtype 3, 0x2000 ビット) を消費し、IR 上は前オペランドへ折りたたむ。これにより `mul r4.xyz, r3.yyyy, c23[a0.y]` のような正確な復元ができる。
- SM1.1: opcode ごとの固定オペランド数表 (`sm1_operand_count`) でデコード。相対ビット 0x2000 は SM1.x では暗黙 `a0.x` で追加トークンなし。TEX/texkill は 1 オペランド、def は 5 (dest+4 imm)。
- COMMENT 0xfffe から CTAB (fourcc `CTAB`, D3DXSHADER_CONSTANTTABLE) を全件パース（creator/target/constants、register set/index/count/name）。v6 全サブブロブに CTAB 1 個 (377,128 個、定数 5,764,085 件) を確認。v4 には CTAB なし。
- 制御構文 (if/ifc/else/endif, rep/endrep/loop/endloop) の対応検証、END トークン・末尾余り・オペランド数・相対アドレストークン型を厳密検査。

### 1.3 WGSL エミッタ (wgsl.rs)

- 出力は単一エントリ (`@vertex fn main` または `@fragment fn main`) の WGSL。binding 契約:
  - `@group(0) @binding(0)`: `cbuf: array<vec4<f32>, N>` (D3D9 float constants)
  - `@group(0) @binding(1)`: `bbuf: array<vec4<u32>, NB>` (bool constants、使用時)
  - `@group(0) @binding(2)`: `ibuf: array<vec4<i32>, NI>` (int constants、使用時)
  - `@group(1) @binding(s)`: texture `tex_s{s}` (2d/cube/3d)、`@group(1) @binding(16+s)`: `sampler` `samp_s{s}`。
- レジスタ/入出力:
  - VS 入力 `v#` -> `@location` (DCL usage semantics から固定写像)。VS 出力 `oPos`/SM3 position DCL -> `@builtin(position)`、SM2 `oT#`/`oD#` は `@location(#)`/`@location(8+#)`。PS2 `t#` -> loc #、`v#` -> 8+#。PS3/VS3 は DCL usage token (`texcoordN` -> N、`colorN` -> 8+N 等) から決定。
  - PS 出力 `oC#` -> `@location(#)`、`oDepth` -> `@builtin(frag_depth)`。ps_1_1 は暗黙出力 r0 -> `oC0`。
  - `mova` / VS1.1 `mov a0.x` は `var a0: vec4<i32>` へ `i32(round(x))` 代入。相対定数は `c_local[u32(clamp(base + a0.comp, 0, N-1))]`。
- `def` は定数リテラルへ埋め込み。相対定数があるシェーダのみ `cbuf` を `c_local` 配列へコピーし `def` を上書き。`defi`/`defb` もリテラル優先。
- オペランドの swizzle (.xyzw/.wwww 等)、writemask (部分マスクは一時変数 `let v_tmpN` 経由)、dest modifier (`_sat` -> clamp、`_pp` -> no-op)、source modifier (neg/abs/-abs 等) を再現。
- 制御構文:
  - `if b#` -> `if (bbuf[n].x != 0u)`
  - `ifc_cmp` / `breakc_cmp` -> 比較関数 (gt/eq/ge/lt/ne/le) を WGSL 比較演算子へ、全成分 AND (`all(vec4<bool>)`)
  - `rep i#` -> `for (var rep_iN: i32 = 0; rep_iN < count; rep_iN = rep_iN + 1)`。`break`/`breakc` -> `break;` / `if (cond) { break; }`
- テクスチャ: `texld` (2D/cube/3D、project bit16=1 で `texldp`)、`texldl` -> `textureSampleLevel` (LOD=coord.w)、`texldd` -> `textureSampleGrad`、`texkill` -> UVW (x,y,z) のいずれか < 0 で `discard`。
- 演算: mov/add/sub/mul/mad/dp3/dp4/dp2add/min/max/abs/frc/lrp/mix/cmp/slt/sge/rcp/rsq/exp2/log2/pow/nrm/sincos/mova/dsx/dsy 等。
- 未対応: 下記の 38 known opcodes。未対応命令は `// unsupported opcode NAME` コメントを出し、`unsupported_opcodes` に opcode/name/count を返す。

## 2. 全 371 ファイル集計 (再現結果)

`vcs inventory ../vendor/"Portal 2"/platform/shaders --json` (release) の結果:

| ファイル種別 | 本数 | サブブロブ | 命令 | LZMA blocks / 展開 bytes |
|---|---:|---:|---:|---:|
| fxc VCS v6 | 366 | 377,128 | 37,713,799 | 31,749 / 898,982,012 |
| psh/vsh VCS v4 | 5 | 16 | 652 | - |
| **合計** | **371** | **377,144** | **37,714,451** | **31,749 / 898,982,012** |

プロファイル別 (v6 は検証 05 と一致):

| profile | files | subblobs | instructions | max instr | flow subblobs | relative operands | CTAB |
|---|---:|---:|---:|---:|---:|---:|---:|
| ps_2_0 | 109 | 28,354 | 1,401,178 | 95 | 0 | 0 | 28,354 |
| ps_2_b | 113 | 199,723 | 17,463,955 | 435 | 0 | 0 | 199,723 |
| vs_2_0 | 79 | 24,702 | 2,757,518 | 255 | 2,744 | 119,979 | 24,702 |
| ps_3_0 | 34 | 111,677 | 14,702,904 | 453 | 25 | 0 | 111,677 |
| vs_3_0 | 31 | 12,672 | 1,388,244 | 233 | 1,724 | 58,399 | 12,672 |
| ps_1_1 | 2 | 2 | 13 | 7 | 0 | 0 | 0 |
| vs_1_1 | 3 | 14 | 639 | 68 | 0 | 54 | 0 |

- SM3 ファイル数 = ps_3_0 34 + vs_3_0 31 = **65**。
- 検証 05 既知数値: 377,128 サブブロブ / 37,713,799 命令 / プロファイル内訳 / 31,749 LZMA blocks / 898,982,012 bytes / 相対オペランド 119,979 (vs20) + 58,399 (vs30) / flow subblobs 4,493 (2,744+25+1,724) — **すべて一致**。
- パース失敗: **0** (コンテナ・指令デコード・CTAB 欠落を含む)。
- CTAB: 377,128 tables / 5,764,085 constants (bool 1,496 / int4 2,892 / float4 3,727,234 / sampler 2,032,463)、max float register index 1,535 (morphaccumulate_vs30 など)、max sampler 15。

## 3. 変換カバレッジ (全 371 ファイル = 37,714,451 命令)

全 39 種が対応済み (`supported=true`)。率は全命令に占める割合、変換済み率は 100%。

| opcode | code | 出現数 | 割合 | emitter |
|---|---:|---:|---:|---|
| mul | 5 | 7,789,400 | 20.65% | supported (WGSL `*`) |
| mad | 4 | 7,098,232 | 18.82% | supported (`a*b+c`) |
| dcl | 31 | 4,693,594 | 12.45% | supported (宣言処理) |
| add | 2 | 3,665,497 | 9.72% | supported (`+`) |
| mov | 1 | 2,731,290 | 7.24% | supported (代入) |
| texld | 66 | 2,698,543 | 7.16% | supported (`textureSample`, proj 含む) |
| dp3 | 8 | 2,260,949 | 5.99% | supported (`dot`) |
| def | 81 | 1,142,863 | 3.03% | supported (定数リテラル) |
| lrp | 18 | 813,549 | 2.16% | supported (`mix`) |
| cmp | 88 | 762,106 | 2.02% | supported (`select`) |
| nrm | 36 | 735,155 | 1.95% | supported (`normalize`) |
| dp4 | 9 | 634,376 | 1.68% | supported (`dot`) |
| rcp | 6 | 567,096 | 1.50% | supported |
| exp | 14 | 431,040 | 1.14% | supported (`exp2`) |
| pow | 32 | 337,952 | 0.90% | supported |
| max | 11 | 330,509 | 0.88% | supported |
| log | 15 | 287,070 | 0.76% | supported (`log2`) |
| rsq | 7 | 270,590 | 0.72% | supported (`inverseSqrt`) |
| min | 10 | 176,162 | 0.47% | supported |
| abs | 35 | 130,292 | 0.35% | supported |
| slt | 12 | 43,864 | 0.12% | supported |
| frc | 19 | 41,213 | 0.11% | supported (`fract`) |
| mova | 46 | 23,250 | 0.06% | supported |
| sge | 13 | 12,946 | 0.03% | supported |
| texldl | 95 | 6,088 | 0.02% | supported (`textureSampleLevel`) |
| else | 42 | 6,076 | 0.02% | supported |
| endif | 43 | 6,076 | 0.02% | supported |
| if | 40 | 5,984 | 0.02% | supported |
| dp2add | 90 | 4,896 | 0.01% | supported |
| rep | 38 | 2,913 | 0.01% | supported |
| endrep | 39 | 2,913 | 0.01% | supported |
| sincos | 37 | 1,658 | 0.00% | supported |
| texkill | 65 | 191 | 0.00% | supported (`discard`) |
| ifc | 41 | 92 | 0.00% | supported |
| defi | 48 | 21 | 0.00% | supported |
| texldd | 93 | 2 | 0.00% | supported (`textureSampleGrad`) |
| breakc | 45 | 1 | 0.00% | supported |
| dsx | 91 | 1 | 0.00% | supported (`dpdx`) |
| dsy | 92 | 1 | 0.00% | supported (`dpdy`) |

- 未出現だが追加実装した命令: `nop`(0) `sub`(3) `break`(44) `defb`(47) — 合計 43 種対応。
- 命令数の変換済み率: **37,714,451 / 37,714,451 = 100.00%**。
- 実データの modifier: dst mod は `_sat`(1,861,615) と `_pp`(36,522) のみ、dest shift は 0 件、source mod は neg (4,098,455) / abs (40,357) / -abs (178)。すべて実装・検証済み。
- TEX control 値は 0 (2,528,756) / 1 (projective, 169,783) のみ。bias は 0 件。
- 明示的未対応リスト (38 known D3D9 opcodes、いずれも本コーパス出現 0):
  `lit`, `dst`, `m4x4`, `m4x3`, `m3x4`, `m3x3`, `m3x2`, `call`, `callnz`, `loop`, `ret`, `endloop`, `label`, `crs`, `sgn`, `texcoord`, `texbem`, `texbeml`, `texreg2ar`, `texreg2gb`, `texm3x2pad`, `texm3x2tex`, `texm3x3pad`, `texm3x3tex`, `texm3x3spec`, `texm3x3vspec`, `expp`, `logp`, `cnd`, `texreg2rgb`, `texdp3tex`, `texm3x2depth`, `texdp3`, `texm3x3`, `texdepth`, `bem`, `setp`, `breakp`。
  D3D9 のループ構文は実データでは `rep/endrep` のみ使用（`loop/endloop` は未対応リストに明示）。未知 opcode 番号も comment プレースホルダ + `unsupported_opcodes` 報告となる。

## 4. テストと検証

```bash
cd graphics
cargo test --release -p vcs-core
cargo test --release -p vcs-core --test corpus -- --ignored --nocapture
```

- 通常テスト (`--release`): **8 passed, 0 failed, 3 ignored**
  - `tests/smoke.rs` (4): v6/v4 ヘッダ・LZMA ブロック数/展開 bytes、black/bloom の disasm 期待値と naga validation、相対アドレス `c23[a0.y]` / `c21[a0.x]` / `c25[a0.z]` と SM1.1 `a0.x`、異常入力のエラー。
  - `tests/representative.rs` (4): 代表 22 実シェーダが全プロファイル・全 39 観測 opcode を網羅し、全件 unsupported 0 / warnings 0 / naga valid。v4 全 16 スライスも decode→convert→naga valid。生成 WGSL の代表的構文 (rep for、texldd/textureSampleGrad、dsx/dsy、relative c_local clamp、mova、ps1.1 discard/mix、texldl) を検証。未対応 opcode リストと合成 `lit` シェーダの明示リスト/comment/valid 出力を検証。
- コーパステスト (`--ignored`): **3 passed**
  - `full_corpus_parse_matches_known_counts`: 371 ファイル全 decode、377,128 / 37,713,799 / 16 / 652 / 31,749 / 898,982,012 を assert。
  - `sampled_corpus_wgsl_validates`: 全ファイルから 1,294 サブブロブを抽出し naga validate、**0 failures**。
  - `full_corpus_emit_only_no_unsupported`: 全 **377,144 サブブロブ**を emit、**unsupported 0 / warnings 0 / 空 WGSL 0**。
- naga 検証: `naga::front::wgsl::parse_str` + `Validator::new(ValidationFlags::all(), Capabilities::all()).validate`。naga は dev-dependency のみで、配布バイナリには含めない。
- 再現性: 集計 JSON は `vcs inventory <shaders> --json` で再生成可能。全コーパス emit スイープは release で約 32 秒、inventory は約 14 秒。

## 5. LoC

Rust (`.rs`) 行数:

| 区分 | 行数 |
|---|---:|
| `crates/vcs-core/src` (8 files) | 3,316 |
| `crates/vcs-core/tests` (3 files) | 462 |
| `crates/vcs-cli/src/main.rs` | 274 |
| **合計** | **4,052** |

内訳: `wgsl.rs` 1,589 / `bytecode.rs` 656 / `container.rs` 384 / `disasm.rs` 317 / `inventory.rs` 213 / `ctab.rs` 116 / `error.rs` 27 / `lib.rs` 14、tests 462、CLI 274。`Cargo.toml` / README 等は含まない。検証 05 の概算 4,500〜8,000 行に対しコアはやや小さめ（将来の host shim・pipeline metadata・oracle 比較は別枠）。

## 6. 残課題・注意点

1. **GPU 実行・見た目一致の未検証**: WGSL は naga の構文/型/uniformity 検証を通過するが、D3D9 実機/DXVK/ToGL とのピクセル差分は未実施。特に超越関数 (`exp/log/pow/sincos/rcp/rsq`)、`_pp` (現在 no-op)、saturate、丸めの精度差は差分明テストが必要。
2. **座標系・テクスチャ差異**: D3D9 と WebGPU の texture Y 方向、half-pixel、cube 面配向、projective の詳細、sRGB read/write は未補正。`texldp` は 2D/3D/cube とも w 成分で除算する近似。1D sampler は 2D へフォールバック（本コーパスに 1D 宣言なし）。
3. **`ifc` / `breakc` / `texkill` の厳密仕様**: `ifc`/`breakc` は全成分 AND と比較コード 1..6 を WGSL 比較へ写像。`texkill` は MS ドキュメントに従い UVW (x,y,z) のいずれか < 0 で discard。D3D9 のコンパイラ/ドライバ実装差・predication (`setp`/`breakp`/`*p` 命令) は未対応。
4. **SM1.1 (v4)**: 相対アドレスは暗黙 `a0.x` として扱い、`mov a0.x` / `mova` は `i32(round(x))`。D3D8 vs_1_1 の浮動小数→整数変換規則 (round vs truncate) は要確認。ps_1_1 の暗黙入力/出力・tex 座標レジスタは近似実装で、D3D9 と同等の厳密な ps_1_x semantics ではない。v4 は現物 16 スライスで naga valid を確認。未出現の `loop/endloop` は未実装。
5. **定数・相対インデクシング**: `cbuf` は CTAB 最大 index と相対 base+256 からサイズ決定。相対参照は `clamp` し、範囲外/負 index の D3D9 挙動 (0 埋めか不明) は未再現。uniform 動的添字は WGSL 制約回避のため `c_local` 配列へコピーする方式。VS-PS ペア/頂点レイアウトと binding 契約 (group/binding 番号、location 割当) は shim 側と合わせる必要がある。
6. **入力/出力 location 写像**: PS2/VS2 はレジスタ番号ベース (`t#`->#、`v#`/`oD#`->8+#)、SM3 は DCL usage token ベース (`texcoordN`->N、`colorN`->8+N、その他は簡易写像)。D3D9 の VS3/PS3 セマンティクス全種と衝突解決は簡略化。fog/psize 等の特殊出力は固定 location 14/15。
7. **サンプラ状態・固定機能状態・VS/PS 結合**: D3D9 の sampler filter/wrap/sRGB、alpha test/blend/depth/cull、VS-PS ペアの実際の combo/glbaseshaders 解決、pipeline cache キーは未実装 (周辺 shim の担当)。`glbaseshaders.cfg` の selector エンコードも未実装。
8. **未対応 opcode**: 上記 38 種 (特に SM1.x `texbem`/`m*3x*`、`lit`/`dst` 等)。一部は 0 出現のため優先度低いが、別資産で出現した場合は追加が必要。
9. **性能/キャッシュ**: 377k バリアントを一括 WGSL 生成すると GB 級。オフライン pack/index (`vcs pack`、SHA-256 key、重複排除、LZ4、全 corpus pack 711.9 MB / index 9.2 MB) と Runtime provider (`D3D9VcsShaderProvider`、AssetFS 互換同期 lazy load) は V19 で実装済み。実ブラウザ/実 GPU での実シェーダ描画と Worker プール直接解決は未検証。
10. **`glbaseshaders.cfg`**: 178 エントリの解決 (case-insensitive 含む) と shaderapi shim への接続は本ユニットの範囲外。
