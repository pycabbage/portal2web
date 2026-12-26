# 検証 0.5: シェーダパイプライン — VCS の実体解明と WGSL 変換可能性

対象: `vendor/Portal 2/platform/shaders/{fxc,psh,vsh}`、`vendor/Portal 2/portal2/glbaseshaders.cfg`、および Linux 版 `vendor/depots/661/27196539` の shaderapi 群。
方式: ベンダー資産は読み取り専用。Python の解析スクリプトを `/tmp/opencode/` に置いて全ファイルをバイト解析・全件検証した。
関連スクリプト: `/tmp/opencode/shader_analyze.py`, `/tmp/opencode/disasm.py`, 集計結果 `/tmp/opencode/shader_summary.json`。

## 0. 結論サマリ

- **VCS v6 コンテナは完全に仕様を特定できた**。`fxc/` の 366 本 (54,191,946 bytes) 全件で、ヘッダ・シーク表・リマップ表・LZMA ブロック列・サブブロブ構造が数式レベルで整合し、破綻は 0 件。全 31,749 LZMA ブロックが展開可能 (展開後 898,982,012 bytes)。
- 格納されているのは **標準 D3D9 シェーダトークン列** である。全 **377,128 サブブロブ**、**37,713,799 命令**を解析し、命令境界・終端・CTAB の整合性エラーは 0 件。D3D9 asm テキストに近い形へ復元可能 (後述サンプル)。全サブブロブに CTAB (D3DX 定数テーブル) が 1 個ずつ存在。
- プロファイル内訳: `ps_2_0` 28,354 / `ps_2_b` 199,723 / `vs_2_0` 24,702 / `ps_3_0` 111,677 / `vs_3_0` 12,672 (サブブロブ数)。命令種類は 39 種。
- **PS20/PS20B は制御構文が 0 命令** (完全直線コード。`texkill` を除く)。分岐・ループを持つのは全 377,128 サブブロブ中 4,493 件 (1.19%) のみで、しかも `if b#` / `rep i#` と SM3 の `ifc` 程度。相対定数インデックス (`c[... + a0.x]`) は **VS のみ** (`vs20` 119,979 オペランド / `vs30` 58,399 オペランド)。**WGSL 変換の最大の難所は分岐ではなく、サンプラ状態・定数バインディング・VS/PS インターフェイスの再構成**である。
- `glbaseshaders.cfg` は Linux/GL (ToGL) バックエンド用の「ベースシェーダキャッシュ」記述子 (178 エントリ、177 件が `*_ps20b`、1 件のみ `white_ps20`、VS は全件 `*_vs20`)。Windows DLL や Vulkan 側 (`shaderapivk.so`, DXVK) にはこの文字列が無い。
- **事前 WGSL 変換は実施可能**。ただし全 377,128 バリアントを一括生成するより、使用コンボ単位のオンデマンド変換/キャッシュが現実的。専用 Rust 変換器の規模感はおおよそ **4,500〜8,000 行** (VCS パーサ + LZMA + SM1/2/3 デコーダ + WGSL エミッタ + テスト)。DXVK/ToGL を挙動参照 oracle にできる。

## 1. ファイル棚卸し

`vendor/Portal 2/platform/shaders`:

| ディレクトリ / 接尾辞 | ファイル数 | 合計 bytes | 形式 |
|---|---:|---:|---|
| `fxc/*_ps20b.vcs` | 113 | 24,515,130 | VCS v6, DX9 `ps_2_b` |
| `fxc/*_ps20.vcs` | 109 | 4,383,428 | VCS v6, DX9 `ps_2_0` |
| `fxc/*_vs20.vcs` | 79 | 3,185,108 | VCS v6, DX9 `vs_2_0` |
| `fxc/*_ps30.vcs` | 34 | 20,659,283 | VCS v6, DX9 `ps_3_0` |
| `fxc/*_vs30.vcs` | 31 | 1,448,997 | VCS v6, DX9 `vs_3_0` |
| `psh/*.vcs` | 2 | 252 | **VCS v4**, raw `ps_1_1` |
| `vsh/*.vcs` | 3 | 10,088 | **VCS v4**, raw `vs_1_1` |

- `psh/shadowmodel.vcs`, `psh/worldvertextransition_editor.vcs` は `0xffff0101` (ps_1_1) の生バイトコード 1 本 + 4 バイト長ヘッダ。
- `vsh/shadowmodel.vcs` (4 本), `vsh/vertexlitgeneric_flashlight_vs11.vcs` (8 本), `vsh/worldvertextransition.vcs` (2 本) は `0xfffe0101` (vs_1_1)。VCS v4 は LZMA 圧縮なし、ヘッダ後に `{u32 offset, u32 size}` の配列 (static コンボ数分) があり、各スライスは SM1.1 の生バイトコード。
- **SM1.1 バイトコードは SM2 以降と命令長の持ち方が異なる** (opcode word に 4bit 長が無い) ため、変換器では別デコーダが必要。ただし対象は 5 ファイル・16 バイトコードのみ。

## 2. VCS v6 コンテナ仕様 (バイト解析結果)

`fxc/` 全 366 本で以下を確認。ヘッダの数式検証: 全ファイルで
`headerEnd == 0x1c + 8*seekEntryCount + 4 + 8*remapCount == entries[0].offset`
かつ `entries[-1] == {0xffffffff, fileSize}`。総ヘッダ bytes は 1,507,600 で、`366*0x1c + 31,119*8 + 366*4 + 155,867*8` に一致。

### 2.1 固定ヘッダ (28 bytes, 7 × u32)

| offset | 名称 (推定) | 内容・実測 |
|---:|---|---|
| 0x00 | version | 全 366 本で `6`。ローダは 4〜6 を受理 (`shaderapivk.so` 0x5da50: `cmp edx,2; ja error` where `edx=[version]-4`) |
| 0x04 | totalCombos | `staticCount * dynamicCount`。例: `blob_ps30` 0xf000=61,440 = 3,072×20; `engine_post_ps20b` 0xc000=49,152 = 16×3,072 |
| 0x08 | dynamicCount | 動的コンボ数。例: black=1, black_vs20=2, teeth_vs20=0x60=96, engine_post=0xc00=3,072 |
| 0x0c | 0 | 全 366 本で 0 (`w[3]==0`) |
| 0x10 | flags? | 344 本で 0。22 本で非 0 (12×14 本, 192×2, 14×2, 224×2, 2×2)。意味は未確定 |
| 0x14 | seekEntryCount | ストリーム数 + 1 (末尾 sentinel を含む)。全ファイルで `streams == seekEntryCount-1` |
| 0x18 | hash/id | 32bit 値。算出式は未確定 |

### 2.2 シーク表・リマップ表

- `0x1c` から `seekEntryCount` 個の `{u32 staticComboId; u32 streamOffset}`。staticComboId は昇順・重複なし。末尾は `{0xffffffff, fileSize}`。全 366 本で検証済み。
- 直後に `u32 remapCount`、続いて `remapCount` 個の `{u32 staticComboId; u32 canonicalStaticComboId}`。先頭キー昇順。値は必ずシーク表に存在する staticComboId を指す (`bad=0`)。同一バイトコードを共有する別 static コンボのエイリアス表である。例: `eye_refract_vs20.vcs` は staticCount=32、シーク表 12 本 (0..5,8..13)、リマップ表 20 件 (6→2, 7→3, 14→10, ... 31→3) で全 32 コンボを被覆。
- シーク表末尾 sentinel の 2 つめの値がリマップ表件数と一致する (例: `blob_ps30` 0x31c=796、`lightmappedgeneric_ps20b` 0x3f2e=16,174)。全 366 本で整合。
- 合計: ストリーム 30,753 本、シークエントリ 31,119、リマップエントリ 155,867。全 366 本で static コンボ被覆 (シーク表キー∪リマップ表キー) が `staticCount` と完全一致するのは 331 本。残り 35 本は未格納の static コンボがある (スキップされたコンボと推定; 未確定)。
- 例 (`black_ps20.vcs` 181 bytes): version=6, total=1, dynamic=1, seekCount=2, hash=0x621aa9a9, seek=[(0,0x30),(0xffffffff,0xb5)], remapCount=0, ストリームは 0x30 の 1 本のみ。

### 2.3 ストリーム / 圧縮ブロック

各 streamOffset から、`u32 blockHeader` の列。上位 2bit が種別、下位 30bit が後続ブロック長 (bytes)。`0xffffffff` でストリーム終端。

- **実データでは全 31,749 ブロックが `0x40000000` (LZMA)**。`0x00000000` / `0x80000000` の分岐はローダ側コード (0x5f320 付近) に存在するが本データでは未出現。
- LZMA ブロックのペイロード: `"LZMA"` (4) + `u32 uncompressedSize` + `u32 compressedSize` + 5 bytes LZMA1 props + `compressedSize` bytes 生 LZMA ストリーム。長さ検証は全ブロックで `blockLength == 4+4+4+5+compressedSize`。
- 全 31,749 ブロックで props byte = `0x5d` (lc=3, lp=0, pb=2)、dictionary = `0x40000` (256 KiB) 固定。Python `lzma.FORMAT_RAW / FILTER_LZMA1` で全件展開成功。
- ストリームは 1 個以上のブロックからなる (複数ブロックのストリームが 996 本)。展開後総量 **898,982,012 bytes**。ファイル全体 54,191,946 bytes に対し約 17 倍。
- ローダの文字列根拠: `shaderapivk.so` 0xd0698 `" unrecognized shader compression type = file corrupt?"`、0xd06d0 `"Shader '%s' - Cannot read, skipping."`、0xd06f8 `"Shader '%s' - All dynamic combos skipped..."`。ヘッダ/シーク表読み込みは `shaderapivk.so` 0x5f6b0〜0x601aa、バージョン 6 のリマップ表読み込みは 0x60141 付近 (`cmp [ebx+4],6`)。集計表示文字列は 0xd0588 `"Total Combos:%9d Static:%9d Dynamic:%7d SeekTable:%7d Ver:%d '%s'"`。

### 2.4 展開ストリーム内のサブブロブ

展開データは `{u32 dynamicComboId; u32 bytecodeSize; bytecodeSize bytes の DX9 バイトコード}` の連結。

- 総サブブロブ数 **377,128**、総バイトコード bytes **895,964,988**。`898,982,012 - 895,964,988 = 3,017,024 = 377,128 × 8` (フレーミング 8 bytes) と完全一致。
- 各バイトコードは先頭に必ず D3D9 バージョントークン、末尾に `0x0000ffff` (END)。全件で命令列が過不足なく終端まで解析できた (`bad=0`)。
- dynamicComboId は 0..dynamicCount-1 の範囲に収まり、同一ストリーム内で昇順 (コンボの実在しない ID はスキップ)。

## 3. DX9 バイトコードの逆アセンブルと命令分布

### 3.1 確認したトークン仕様

- 先頭 DWORD = バージョントークン。CTAB の Target 文字列と完全一致した分布:
  - `0xffff0200` → `ps_2_0` (28,354)
  - `0xffff0201` → `ps_2_b` (199,723)  ※SM2.0 公式値 `0xffff0200` とは別の 0x0201 になるためパーサは明示対応が必要
  - `0xfffe0200` → `vs_2_0` (24,702)
  - `0xffff0300` → `ps_3_0` (111,677)
  - `0xfffe0300` → `vs_3_0` (12,672)
  - 参考: psh/vsh は `0xffff0101`/`0xfffe0101` (ps_1_1/vs_1_1)
- 命令長: 通常命令は token の bits24-27 が **オペランド DWORD 数** (命令全体は +1 DWORD)。全 37,713,799 命令についてこの規則で次命令へ進み、全サブブロブで END に到達・bytecodeSize と一致。長さフィールド最大値は 5。
- COMMENT (0xfffe): bits16-30 が payload DWORD 数。全サブブロブに 1 個の COMMENT があり、中身は必ず `"CTAB"` (D3DX9 コンパイル済み定数テーブル, D3DXSHADER_CONSTANTTABLE)。
- オペランドトークン: `regnum=tok & 0x7ff`、`regtype=((tok>>28)&7) | ((tok>>8)&0x18)`。bit13 (0x2000) が相対アドレス指定 (`c[base + a0.x]`)、bits16-23 は destination では writemask / source では swizzle、bits24-27 は source modifier。DCL (opcode 31) は 2 DWORD で、[semantic/texture-type token, destination token]。
- レジスタ種別の実観測: 0=temp r#, 1=VS入力 v# / PS入力, 2=float const c#, 3=address a# (VS) / texcoord input t# (PS), 6=VS出力, 8=color output oC#, 10=sampler s#, 14=bool const b#, 17=vPos/vFace (PS3), 7=int const i# (REP)。

### 3.2 逆アセンブル出力例 (実際のデコード結果)

`black_ps20.vcs` stream0 blob0 (136 bytes):
```
ps_2_0
def c0, 0, 0, 0, 1
mov r0, c0
mov oC0, r0
end
```

`bloom_ps20.vcs` stream0 blob0 (332 bytes):
```
ps_2_0
def c0, 16, 1, 0, 0
dcl t0.xy
dcl_2d s0
dcl_2d s1
texld r1, t0, s1
texld r0, t0, s0
mul r1.xyz, r1.wwww, r1
mad r0.xyz, r1, c0.xxxx, r0
mov r0.w, c0.yyyy
mov oC0, r0
end
```

`black_ps20b.vcs` stream0 blob0 (112 bytes):
```
ps_2_b
dcl t0
mov oC0, t0
end
```

→ オペランドのレジスタ名・swizzle・writemask・即値・DCL 種別を保った D3D9 asm 形に復元できる。全件で構文解析可能性を確認した (稀有な modifier の表示名の完全一致はまだ D3DXDisassemble との突き合わせ未実施)。

### 3.3 命令種別分布 (全 377,128 サブブロブ / 37,713,799 命令)

全 39 種。ps20/ps20b/vs20 は SM2.0 世代の内訳、% は全体比。

| opcode | 総数 | % | ps_2_0 | ps_2_b | vs_2_0 |
|---|---:|---:|---:|---:|---:|
| mul | 7,789,318 | 20.65% | 265,467 | 3,538,491 | 459,482 |
| mad | 7,098,176 | 18.82% | 196,021 | 3,269,586 | 464,191 |
| dcl | 4,693,542 | 12.45% | 328,898 | 2,497,544 | 158,378 |
| add | 3,665,446 | 9.72% | 83,354 | 1,578,150 | 254,235 |
| mov | 2,731,201 | 7.24% | 107,586 | 1,395,464 | 342,374 |
| tex (texld) | 2,698,539 | 7.16% | 165,785 | 1,404,470 | 0 |
| dp3 | 2,260,885 | 5.99% | 110,864 | 1,085,544 | 183,047 |
| def | 1,142,862 | 3.03% | 68,053 | 596,261 | 76,522 |
| lrp | 813,547 | 2.16% | 33,777 | 396,786 | 12,232 |
| cmp | 762,106 | 2.02% | 11,141 | 395,648 | 0 |
| nrm | 735,155 | 1.95% | 10,012 | 305,641 | 32,467 |
| dp4 | 634,210 | 1.68% | 1,533 | 45,235 | 274,409 |
| rcp | 567,081 | 1.50% | 10,538 | 192,888 | 90,315 |
| exp | 431,040 | 1.14% | 60 | 231,434 | 32,523 |
| pow | 337,952 | 0.90% | 874 | 89,960 | 32,222 |
| max | 330,476 | 0.88% | 4,755 | 98,460 | 67,267 |
| log | 287,070 | 0.76% | 55 | 178,089 | 32,523 |
| rsq | 270,578 | 0.72% | 1,416 | 80,259 | 66,017 |
| min | 176,140 | 0.47% | 733 | 60,155 | 59,052 |
| abs | 130,292 | 0.35% | 104 | 16,604 | 23,799 |
| slt | 43,864 | 0.12% | 0 | 0 | 33,160 |
| frc | 41,213 | 0.11% | 73 | 5,958 | 21,779 |
| mova | 23,250 | 0.06% | 0 | 0 | 15,707 |
| sge | 12,946 | 0.03% | 0 | 0 | 11,138 |
| texldl | 6,088 | 0.02% | 0 | 0 | 0 |
| else | 6,076 | 0.02% | 0 | 0 | 3,056 |
| endif | 6,076 | 0.02% | 0 | 0 | 3,056 |
| if | 5,984 | 0.02% | 0 | 0 | 3,056 |
| dp2add | 4,896 | 0.01% | 73 | 1,193 | 0 |
| rep | 2,913 | 0.01% | 0 | 0 | 1,980 |
| endrep | 2,913 | 0.01% | 0 | 0 | 1,980 |
| sincos | 1,658 | 0.00% | 0 | 0 | 1,551 |
| texkill | 188 | 0.00% | 6 | 135 | 0 |
| ifc | 92 | 0.00% | 0 | 0 | 0 |
| defi | 21 | 0.00% | 0 | 0 | 0 |
| texldd | 2 | 0.00% | 0 | 0 | 0 |
| dsx | 1 | 0.00% | 0 | 0 | 0 |
| dsy | 1 | 0.00% | 0 | 0 | 0 |
| breakc | 1 | 0.00% | 0 | 0 | 0 |

- ps_3_0 / vs_3_0 はそれぞれ 14,702,904 / 1,388,244 命令。`texldl` は全 6,088 件が vs_3_0、`texldd` (2)・`dsx`/`dsy` (各1)・`defi` (21) は ps_3_0、`breakc` (1) は ps_3_0。
- サブブロブ別 命令数: ps_2_0 平均 49.4 / 最大 95、ps_2_b 平均 87.4 / 最大 435、vs_2_0 平均 111.6 / 最大 255、ps_3_0 平均 131.7 / 最大 453、vs_3_0 平均 109.6 / 最大 233。

### 3.4 CTAB (定数テーブル) 統計

全サブブロブに CTAB 1 個。RegisterSet は 0=BOOL, 1=INT4, 2=FLOAT4, 3=SAMPLER。

| profile | CTAB 内 FLOAT4 件数 | SAMPLER 件数 | BOOL | INT4 | max float 登録 index | max sampler index |
|---|---:|---:|---:|---:|---:|---:|
| ps_2_0 | 152,729 | 126,043 | 0 | 0 | 30 | 12 |
| ps_2_b | 1,811,615 | 1,128,464 | 0 | 0 | 31 | 14 |
| vs_2_0 | 228,472 | 0 | 764 | 1,980 | 216 | - |
| ps_3_0 | 1,426,675 | 774,124 | 0 | 0 | 50 | 15 |
| vs_3_0 | 107,743 | 3,832 | 732 | 912 | 1535* | — |

* `morphaccumulate_vs30.vcs` に `cFlexWeights` (`c1024`, 512 registers) の outlier。他 vs_3_0 の最大値は今回集計していない (未確定)。
- CTAB の最大登録定数数/サブブロブ: ps20 17, ps20b 30, vs20 18, ps30 33, vs30 18。
- DCL の sampler 種別: ps20 は 2D 105,528 / cube 20,361 / volume 154、ps20b は 2D 1,008,621 / cube 108,313 / volume 11,530、ps30 は 2D 729,740 / cube 44,184。
- TEX (opcode 66) の control bit: ps20 は 165,779 が `texld`、6 が projective (`texldp`)。ps20b は 1,388,031 vs 16,439、ps30 は 974,946 vs 153,338。projective は opcode token の bit16=1。
- VS:PS の入出力レジスタ: pid 側の入力は ps2 では `t#/v#` (D3DSPR_TEXTURE/INPUT) を DCL で宣言、ps3 では usage token 付き。VS は vs2 では位置 `oPos` と `oT#/oD#`、vs3 では `o#`。**セマンティクス名ではなくレジスタ番号順で PS 入力と対応付く**ものがあり、VS/PS ペアリングは VCS 単体では完結しない (エンジン/glbaseshaders 側の対応が必要)。

## 4. DX9 → WGSL 変換の課題 (SM2.0 中心)

### 4.1 分岐・制御構文

- **ps_2_0 / ps_2_b は制御フロー命令が 0 件**。`texkill` は ps20 6 / ps20b 135 の計 141 件のみ。pixel shader はすべて直線コード。
- 制御フロー保持サブブロブ数: vs_2_0 2,744 (13 ファイル: cloak, eyes, flesh_interior_blended_pass, paintblob, phong, proto_ice, prototype, teeth, teeth_bump, treeleaf, vertexlit_and_unlit_generic, vertexlit_and_unlit_generic_bump, vortwarp)、vs_3_0 1,724 (10 ファイル)、ps_3_0 25 (3 ファイル: blob, multiblend, parallaxtest)。合計 4,493 / 377,128 = 1.19%。
- 命令内訳: vs20 だけ `if` 3,056 / `else` 3,056 / `endif` 3,056 / `rep` 1,980 / `endrep` 1,980。vs30 は `if` 2,928 / `else` 3,008 / `endif` 3,008 / `rep` 912 / `endrep` 912 / `ifc` 80。ps30 は `rep` 21 / `endrep` 21 / `ifc` 12 / `else` 12 / `endif` 12 / `breakc` 1。
- `if` の条件は bool 定数 `b0..b3` (regtype 14) への参照。`rep` は int 定数 `i0` (regtype 7) 参照。ps30 の `ifc` は temp レジスタ比較 (例: multiblend_ps30: `ifc r0, r1` 相当のトークン `0x80000000,0x81000000`) で、per-fragment 分岐。D3D9 の IF/ELSE/ENDIF/REP/ENDREP は構造化されているため WGSL の `if/else`・`loop` へほぼ 1:1 変換可能。ただし `if b#` は draw ごとの uniform 条件、`rep i#` は uniform ループ回数になる。`texkill` は WGSL `discard` (D3D9 の負値判定 4 成分を再現する必要あり)。
- **最大の非構造化要因は無い** (実データでは call/ret/loop/break のネスト例外なし)。

### 4.2 texld / サンプラ段数 (WebGPU では texture と sampler が分離)

- テクスチャ命令数: 総 2,698,539 (`texld`/`texldp`) + `texldl` 6,088 + `texldd` 2。プロファイル別のサブブロブ最大 distinct sampler 数: ps20 8 / ps20b 12 / ps30 13。1 サブブロブ最大 TEX 命令数: ps20 20 / ps20b 33 / ps30 52。
- D3D9 は `dcl_2d s#` / `dcl_cube s#` / `dcl_volume s#` でステージにテクスチャ種別のみ宣言し、**フィルタ/ラップ/ボーダー/sRGB 等の SamplerState は shader 外の API 状態**。WebGPU では `texture_2d<f32>` 等の texture と `sampler` を別 binding に持つため、shaderapi shim がエンジンの `SetTexture`/`SetSamplerState` を追跡して bind group を生成する必要がある (最大 16 ステージ)。VCS の DCL にはフィルタ等は無いので、これらはシェーダ変換だけでは解決できない。
- `texldp` (projective) は座標を w で割る挙動の再現が必要。2D は textureSample(coord.xy/coord.w) で表現できるが、cube/volume の projective は D3D9 仕様との細部差 (座標系/キューブ面の向き) に注意。
- `texldl` (vs30 のみ) は明示 LOD 取得で、WGSL では `textureSampleLevel` あるいは `textureLoad` 系で置換。fragment の暗黙微分は WGSL の `textureSample` と対応。`texldd` は明示 grad 指定。
- D3D9 は `texkill` の 4 成分 <0 判定、sRGB read/write フラグ、テクスチャ座標系 (Direct3D のキューブ向き) の差があるため、見た目一致には調整が必要。

### 4.3 定数レジスタ・DEF・相対インデクシング

- `def` 命令が大量 (1,142,862 件)。D3D9 では shader 内 `def c#` と API の `Set*ShaderConstantF` が同じ c# 空間を共有する。変換時は「DEF された定数は WGSL の `const` 配列/即値へ埋め込み」「API から供給される c# は uniform バッファ配列へ」を分離する必要がある。CTAB に登録される定数は API 側の名前/レジスタ範囲情報として利用可能 (名前文字列つき; 全件パース成功)。
- 相対インデックス (`a0.x` ベース) は **vs_2_0 119,979 オペランド / vs_3_0 58,399 オペランド** のみ。`mova` 23,250 件 (vs20 15,707, vs30 7,543) と対になる。WGSL では uniform 配列の動的インデックスを扱う必要があり、頂点アトリビュート由来の non-uniform な index になり得るため、uniform バッファの動的添字の仕様制約を確認し、必要なら配列を storage バッファへ移す/分岐展開する設計判断が必要。
- PS の定数レジスタは実測で c0..c31 に収まる (ps20 最大 c30, ps20b 最大 c31) が、vs は c216 (vs20) まで使用。ただし ps_2_b / ps_3_0 の理論上限は CTAB/ドライバ依存。
- bool/int 定数 `b#`/`i#` は制御構文と DEFI (ps30 21 件) に関係。DEFI は WGSL `const i32` 配列へ。

### 4.4 演算命令の写像と精度差

- 主要演算 (mul/mad/add/mov/dp3/dp4/min/max/abs/frc/rcp/rsq/exp/log/pow/sincos/nrm/lrp/cmp/dp2add/slt/sge/mova/texld/texkill) は WGSL の演算子/ビルトインでほぼ直接表現可能。`lrp` は `mix`, `cmp` は `(x>=0 ? y : z)` 相当, `dp2add` は `dot2+scalar`, `nrm` は normalize, `sincos` は sin/cos への低減 + D3D9 近似との差分確認が必要。
- 注意点: D3D9 の `exp/log/pow/rcp/rsq/sincos` は実装依存の近似精度 (D3DX/HW 差) であり、WGSL/WebGPU の組み込み関数とビット一致しない。ctest で許容差を決める必要がある。dest modifier の partial precision (例: bik_ps20b の `texld` dst 0x802f0000 は `_pp` ビット) や saturate、source modifier (negate/abs 等) の再現が必要。
- 座標系: D3D9 と WebGPU はどちらも NDC z が [0,1] で近いが、texture Y 方向・half-pixel offset・cube map 面配向は要検証。

### 4.5 VS/PS の組とパイプライン状態

- fxc には 79 本の vs20、31 本の vs30、109 本の ps20、113 本の ps20b、34 本の ps30 があるが、**VCS ファイル単体は VS と PS の組み合わせを持たない**。組み合わせは stdshader_dx9 のシェーダ定義と material のコンボ、`glbaseshaders.cfg` で決まる。WGSL パイプラインをキャッシュするキーは (vs名, ps名, staticId, dynamicId, プロファイル) + 頂点入力レイアウト/レンダステートになる。
- vs_2_0 の出力 `oPos`/`oT#`/`oD#` と ps の入力 `t#/v#` の対応はレジスタ番号と DCL の並びに依存し、SM3 では DCL の usage token が semantic を持つ。変換器は VS/PS をセットで扱い、vertex input/output と fragment input の型・補間を合わせる必要がある。
- WebGPU の pipeline では D3D9 の fixed-function 状態 (alpha test, blend, depth/stencil, cull, sRGB) は shader 外 shim が担うため、VCS→WGSL 単体では完結しない。

## 5. glbaseshaders.cfg の意味と ps20b/ps20 の使われ方

### 5.1 glbaseshaders.cfg

- ファイル: `vendor/Portal 2/portal2/glbaseshaders.cfg` (30,261 bytes)。ルートキー `"glshadercache"` 以下の KeyValues。エントリは index 0..177 の 178 個で、各エントリは `vs, ps, vs_static, ps_static, vs_dynamic, ps_dynamic` を持つ。
- 実測: ps は **177/178 が `*_ps20b`**、1 件 (`white_ps20`) のみ `*_ps20`。vs は全 178 件 `*_vs20`。ユニークな VS 名 32、PS 名 34。direct 参照される VCS は 66 ファイル (366 本中 301 本は未参照)。エントリ 11,12 の `Downsample_vs20` は実ファイル `downsample_vs20.vcs` と大小文字が一致しない (Windows 由来の case-insensitive 解決前提。移植では正規化が必要)。
- static/dynamic 値は 32bit のコンボ選択子で、最大は ps_static 5,242,880 / ps_dynamic 416 / vs_static 27,648 / vs_dynamic 43。VCS の staticCount とは直接一致しない (例: `eye_refract_ps20b.vcs` の staticCount=64 に対し cfg の ps_static=160)。Source の combo flag/selector 表現とみられるが、ビット配置は未確定。
- 利用主体: Linux 版 `shaderapidx9.so` のみが文字列 `glbaseshaders.cfg` / `glshaders.cfg` / `glshadercache` を持ち、`readelf -d` で `libtogl.so` に NEEDED リンクされている。`glshadercache` は 0xd1c53、`glbaseshaders.cfg` は 0xd1c7e、`glshaders.cfg` は 0xd1c90。エラー文字列は「Could not find base GL shader cache file」「Could not find user GL shader cache file」。`glshaders.cfg` はデポに存在せず実行時に生成されるユーザキャッシュ。
- Windows の `vendor/Portal 2/bin/shaderapidx9.dll` と `shaderapivk.dll` には `glbaseshaders.cfg` 文字列が無い。Linux の `shaderapivk.so` は `libdxvk_d3d9.so` に NEEDED リンクされ (`readelf -d`)、DXVK の DXSO オペコード名 (例: `TexKill`, `TexLdl`, `Dp2Add` など) を含む。よって `glbaseshaders.cfg` は **Linux/ToGL/GL 系バックエンド専用のベースシェーダキャッシュ記述子**であり、VCS を直接消費する DXVK 経路や Windows の D3D9 経路のものではない。
- 意味: ベースシェーダ index (materialsystem 側のシェーダ定義) から、実際に GL キャッシュで使う VCS シェーダ名・コンボ選択子を引くための表。PS20b を既定にし、SM2b 非対応環境向けの ps20/ps20b の選択は stdshader 側の判定と組み合わさる。

### 5.2 ps20b と ps20 の違い・使われ方

- データ実体: ps20b は VCS ヘッダは同じ形式だが、サブブロブ先頭バージョン `0xffff0201` / CTAB Target `ps_2_b`。ps20 は `0xffff0200` / `ps_2_0`。CTAB Creator は D3DX9 Shader Compiler (5.04.00.3900 等) で、どちらも同じ D3D9 コンパイラ系。
- ファイル数・バイト数: ps20b 113 本 / 24.5 MB、ps20 109 本 / 4.38 MB。両方存在する base 105、ps20 のみ 4 (`filmdust`, `filmgrain`, `gamecontrols`, `shadowmodel`)、ps20b のみ 8 (`blob_arm`, `depth_of_field`, `depthtodestalpha`, `paintblob`, `phong`, `proto_ice`, `prototype`, `solidenergy`)。
- 実測の規模差: ps20 は平均 49.4 / 最大 95 命令、DEF 最大 10、distinct sampler 最大 8、TEX 最大 20。ps20b は平均 87.4 / 最大 435 命令、DEF 最大 22、sampler 最大 12、TEX 最大 33。ps20b は SM2b の拡張スロット/より大きいシェーダ用で、実際に `exp/log/pow/cmp` などが ps20b 側に大量に現れる (例: ps20b の exp 231,434 に対し ps20 60)。どちらも制御フローは 0 命令。
- 選択の根拠: `stdshader_dx9.so` の文字列に `g_pHardwareConfig->SupportsPixelShaders_2_b()` (file offset 0xee668) と、`bloom_ps20b`/`bloom_ps20` 等のペア名が存在。Linux `shaderapivk.so`/`shaderapidx9.so` には `m_SupportsShaderModel_3_0` の文字列もある。したがって「SM2b 対応なら ps20b、非対応なら ps20、SM3 経路では ps30」というケイパビリティ選択が行われている (個別の分岐コードの完全逆コンパイルは未実施)。`mat_dxlevel` 関連文字列も両 shaderapi にある。
- `glbaseshaders.cfg` が 177/178 を ps20b にしているのは、Linux の GL base cache が SM2b 対応を前提に生成されたことを示す。移植で SM2b 相当を WebGPU で扱うなら **ps20b を主対象にできる**。ps20 はフォールバック/VCS 互換確認用。

## 6. 結論: 事前変換の可行性とツール規模感

### 6.1 可行性

- **VCS v6 のコンテナ解析は完了**しており、Rust で再実装する仕様は確定している (v4 の psh/vsh 5 本も形式特定済み)。LZMA は標準 LZMA1 raw + props 0x5d/辞書 0x40000 で、外部 crate か小さい自前実装で扱える。
- **D3D9→WGSL 変換は十分現実的**。実データで現れる opcode は 39 種、PS20/PS20B は分岐ゼロ、VS の分岐も `if b#`/`rep i#` と `ifc` 程度。SM3 の `texldl/texldd/ifc` も局所的 (vs30 6,088、ps30 25 サブブロブ)。最大の作業は WGSL エミッタそのものより、**エンジンの API 状態 (sampler/定数/VS-PS ペア/固定機能状態) と変換済み WGSL の binding 契約を shaderapi shim に合わせること**。
- 全サブブロブを事前に WGSL 化する案は可能だが、377,128 個 × 37.7M 命令は巨大 (単純換算で GB 級) になるため、**ファイル/コンボ単位のオンデマンド変換 + キャッシュ**、または MVP で使用されるパイプライン群に限定した事前生成が妥当。
- 代替参照として DXVK (`libdxvk_d3d9.so`、shaderapivk.so がリンク) は DX9→SPIR-V の実装とオペコード表を持ち、ToGL (`libtogl.so`) は DX9→GLSL のリファレンスになる。これらを「正しさの oracle」に差分テストできる。DR-001 の通り、最終資産は Rust で生成した WGSL を R2 に置くのが整合的。

### 6.2 必要なツールと規模感 (Rust 実装前提・概算)

| コンポーネント | 内容 | 概算 LoC |
|---|---|---:|
| VCS v6/v4 パーサ + LZMA1 展開 | ヘッダ検証、seek/remap、ブロック展開、サブブロブ分解、キャッシュ | 600–1,200 |
| DX9 トークン decoder / IR | SM1.1 別デコーダ、SM2/2b/3.0 の opcode・operand・CTAB・DEF/制御構文解析、構造化 CFG | 1,500–2,500 |
| WGSL エミッタ | 39 命令 + 将来 opcode の写像、swizzle/mask/modifier、定数配列、VP/FP 入出力、binding 注入 | 1,500–3,000 |
| シェーダ/パイプライン metadata | VS-PS 対応表、CTAB/定数レイアウト、glbaseshaders 解決、キャッシュキー、ケース正規化 | 500–1,000 |
| 検証ハーネス | DXVK/ToGL/実機 oracle 比較、全 377k のパース回帰、既知サンプル asm 差分 | 500–1,000 |
| 合計 | 変換器コア | **約 4,500–8,000** |

- 既存の `libdxvk_d3d9.so` をそのまま使うことは (ライセンス/ビルド/32bit 依存の確認が必要) 可能だが、lift 方針 (R3) では shader 変換は事前資産化できるため、Rust の独自トランスパイラ + DXVK/ToGL を oracle にするのが説明責任と再現性の面で最も素直。
- 未解決リスク: (1) D3D9 の超越関数近似・partial precision・saturate の精度差、(2) テクスチャ座標/キューブ面/texkill/sRGB の挙動差、(3) WebGPU uniform 配列の動的インデックス制約、(4) sampler 状態と固定機能パイプライン状態の host shim 実装、(5) VS/PS ペアと頂点宣言の解決、(6) psh/vsh の SM1.1 5 ファイル、(7) glbaseshaders の static/dynamic 数値の正確なエンコードと case-insensitive 解決。
- 未確定事項: ヘッダ 0x10 (22 ファイルで非 0) の意味、0x18 hash の算出式、staticCount に対する未格納 static コンボ (35 ファイル) の扱い、vs_3_0 の outlier CTAB (c1024–c1535)、D3D9 命令の特殊 modifier の表示ラベル完全性、GPU 上での実行検証 (今回は未実施)。
