# 検証 0.3: lifter 技術選定(x86-32 ELF → wasm32)

日時: 2026-12-27
関連: `docs/00-research-vendor-tree.md`, `docs/01-draft-approach.md`, `docs/03-decision-records.md` (DR-001), `docs/02-roadmap.md` §0.3
担当範囲: 技術選定・環境確認・小規模 PoC。ベンダー配下は読み取り専用(変更なし)。

## 0. 結論(先に)

- **採用: (a) Rust 製クレートで自前 lifter を構築する。** デコードは `iced-x86`、IR は自前、wasm 出力は `wasm-encoder`(必要に応じ `wasm-tools`/`wasmparser`、変換に `walrus`)。
- **Cranelift は wasm 出力バックエンドではない**(対応 ISA は x86_64/aarch64/s390x/riscv64/Pulley のみ)。wasm を生成する主役にはできない。wasm 実行検証の選択肢(Wasmtime)として補助的に使う程度。
- **既存 OSS(RetDec / Remill+McSema / llvm-mctoll / QEMU-unicorn)は「参照・検証 oracle」に限定**するのが妥当。網羅性・保守性・ライセンス・x86-32/SSE 対応の点で生産パイプライン本体には不向き。
- **2026 年時点の実用的手法も (a) と同型**(Rust + iced-x86 + wasm-encoder による直接静的再コンパイル。WebWindows, UEWASM, gm-recomp 等)。ただし対象が Win32 PE 中心だったり x86-32 共有ライブラリ非対応だったりするため、そのまま流用せず自前実装が必要。
- **PoC 成功**: `libtier0.so` のシンボル付き関数 `_ZN9CVProfile19GetBudgetGroupColorEiRiS0_S0_S0_` (0x1b9e0, 113 bytes, 37 命令)を Rust (`iced-x86` + 自前 IR + `wasm-encoder`) で wasm 化し、Node 26 (V8) で有効性確認・実行、**330 ケースで Unicorn 2.1.4 の x86 実行結果と全一致(0 mismatch)**。成果物は `lifter/crates/lifter-core`, `lifter/crates/lifter-cli`、記録は `docs/verification/03-poc-libtier0-GetBudgetGroupColor.json` と `docs/verification/03-poc-difftest.json`。

---

## 1. 環境確認(実測)

| 項目 | 結果 |
|---|---|
| OS / CPU / RAM | Linux 6.18.68.2-microsoft-standard-WSL2+ x86_64, 32 CPU, 61 GiB RAM |
| Rust | `rustc 1.97.1 (8bab26f4f 2026-07-14)`, `cargo 1.97.1` |
| 導入済み Rust target | `wasm32-unknown-unknown`, `x86_64-unknown-linux-gnu` |
| 存在するツール | `gcc`/`g++`/`ld`/`objdump`/`readelf`/`nm`, `python3 3.14.7`, `node`(v26, pnpm 配下), `cmake`/`ninja`/`make`, `git` |
| **無いツール** | `clang`(および clang-16..18), `llvm-config`/`llvm-as`/`llvm-objdump`, `wasm-ld`, `wasm-tools`, `wasm-opt`, `wat2wasm`/`wasm2wat`(wabt), `docker`, `qemu-i386` |
| 32-bit ネイティブ実行 | `/lib/ld-linux.so.2` はあるが `gcc -m32` は `Scrt1.o` / `crti.o` / `libgcc.a` 欠如で失敗。書き込み不要の x86-32 oracle として Unicorn 2.1.4 (pip, `/tmp/opencode/pylibs`) を使用 |
| Python 既存 | capstone 5.0.7。検証用に unicorn 2.1.4, pyelftools, pefile を `/tmp/opencode/pylibs` に追加インストール(プロジェクト依存ではない) |
| ネットワーク | crates.io API 200 / index 200 / static 200、github.com 200(すべて curl 実測)。`cargo search`, `cargo info` 成功 |
| 利用クレート(取得確認) | `iced-x86 1.22.0`(MIT; キャッシュ済み), `wasm-encoder 0.264.0`, `wasmparser 0.263.0`(キャッシュ済み), `walrus 0.29.1`, `wasmi 2.0.6`, `serde_json 1.0.157` |
| バイナリ読み取り | 変更なし。`git status --porcelain` の変更は `docs/` と `lifter/Cargo.lock` / `lifter/crates/` の新規のみ |

含意: 現状 PoC は外部ツール不要で完結する(wasm 検証は Node 26 の `WebAssembly.validate`)。WASM EH / SIMD 最適化 / Emscripten ルートを取る場合は clang・wasm-ld・wasm-tools 等の導入が必要(未導入)。Rust の `wasm32-unknown-unknown` target はあるがリンカ `rust-lld` は cargo 同梱で、今回の「wasm をバイト列生成」には不要だった。

---

## 2. 対象データの実測(depot 661 ELF32 39/40 本)

計測方法: `pyelftools` でセクション/シンボル/リロケーション、`.eh_frame` は `readelf --debug-dump=frames` の FDE 行をカウント、命令統計は capstone 5.0.7 (32-bit mode, .text 全バイト走査; ELF は 39 ファイルすべて bytes/text_size = 100.0%)。数値は近似分類を含む(特に SSE 分類は mnemonic と xmm オペランドによる)。

### 2.1 ファイル構造・関数境界

- `vendor/depots/661` 配下の `.so`: **40 ファイル(39 種別; `libMiles.so` が 2 箇所)**。すべて **ELF32 / EM_386 / ET_DYN**。
- **.symtab あり: 38/39 種別**(例外は `libdxvk_d3d9.so`)。**.eh_frame あり: 39/39**(合計 13,188,388 bytes)。
- `.symtab` の `STT_FUNC`: 合計 **21,699**(うちサイズ付き **14,784**)。
- **`.eh_frame` の FDE 合計: 202,514**。内訳上位: `client.so` 54,317 / `server.so` 41,502 / `engine.so` 20,778 / `libdxvk_d3d9.so` 7,716 / `libsteam.so` 6,438 / `vphysics.so` 5,962 / `puzzlemaker_dll.so` 5,895 / `materialsystem.so` 5,529 / `libtier0.so` 1,361 / `libvstdlib.so` 1,178。

| モジュール | .text bytes | 推定命令数 | .symtab FUNC(サイズ付き) | FDE 数 |
|---|---:|---:|---:|---:|
| libtier0.so | 178,008 | 56,448 | 411 (284) | 1,361 |
| libvstdlib.so | 228,968 | 69,828 | 220 (41) | 1,178 |
| materialsystem.so | 952,440 | 276,814 | 177 (1) | 5,529 |
| vguimatsurface.so | 1,316,808 | 388,453 | 647 (436) | 4989 |
| engine.so | 5,062,152 | 1,450,067 | 593 (60) | 20,778 |
| client.so | 11,894,776 | 3,396,345 | 2,046 (1,720) | 54,317 |
| server.so | 9,900,808 | 2,773,853 | 1,558 (1,248) | 41,502 |
| 全 .so 合計(40 ファイル; libMiles.so 重複含む) | 48,575,013 | 13,905,994 | 21,699 (14,784) | 202,514 |

含意: 関数境界の主情報源は **`.eh_frame` FDE**。`.symtab` は名前付き/エクスポート関数中心で、`engine.so` はサイズ付き FUNC が 60 件しかない(FDE は 20,778)。したがって ELF lifter は最初から `gimli` 等で `.eh_frame` を読む設計が必須。名前復元はエクスポート関数に限られる(`CreateInterface` 等)。

### 2.2 命令ミックス(x87 / SSE / アトミック / 間接分岐)

| モジュール | 命令数 | x87 | XMMオペランド出現 | SSE float 命令 | SSE packed int 命令 | lock | %gs | 間接call | 間接jmp |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| libtier0.so | 56,448 | 95 (0.17%) | 733 | 27 | 111 | 89 | 0 | 220 | 35 |
| libvstdlib.so | 69,828 | 35 (0.05%) | 606 | 190 | 92 | 139 | 0 | 631 | 72 |
| engine.so | 1,450,067 | 1,793 (0.12%) | 106,959 | 61,542 | 4,665 | 331 | 0 | 23,211 | 1,665 |
| client.so | 3,396,345 | 4,976 (0.15%) | 328,438 | 202,722 | 11,647 | 1,462 | 0 | 52,674 | 2,985 |
| server.so | 2,773,853 | 3,969 (0.14%) | 261,292 | 176,879 | 6,517 | 1,129 | 0 | 31,931 | 2,588 |
| 全 .so 合計 | 13,905,994 | 30,962 (0.22%) | 1,247,095 | 764,541 | 42,117 | 9,396 | 415 | 160,064 | 12,354 |

- `cpuid` 150 回、`rdtsc` 126 回、`int` 系 783 回(`int3` 等を含む)。
- x87 は全ファイルに存在するが希薄(合計 0.22%)。SSE(XMM)は約 9%。MMX はほぼ 0(4 出現)。
- `%gs` 参照は `libsteam_api.so` 104、`puzzlemaker_dll.so` 300、`libmimalloc.so` 11 の 415 のみ。`engine/client/server` は 0。一方 TLS は `.tbss` と `___tls_get_addr@GLIBC_2.3` 呼び出し + `R_386_TLS_*` で存在(`engine` 45 件、`client` 71 件、`server` 37 件、`libtier0` 25 件の TLS 関連リロケーション)。
- 間接 call 160,064(全命令の約 1.15%)、間接 jmp 12,354。PLT 経由の直接 call と、GOT/関数ポインタ/仮想関数テーブル経由の間接 call が混在。
- 比較(Win32 PE 同一 5 モジュール、pefile + capstone): x87 比率は `engine.dll` 28,430/1,207,905 = **2.35%**、`client.dll` 25,716/2,483,899 = **1.04%**、`server.dll` 14,768/1,917,275 = 0.77%。**ELF 版の方が x87 比率が 5〜19 倍低い**(DR-001 の判断を支持)。SSE は PE でも多用(`client.dll` SSE float 193,933)だが、ELF 版はさらに多い。

### 2.3 PIC / リロケーション / インポート

- `.rel.dyn` + `.rel.plt` の型別合計: **R_386_RELATIVE 1,673,874** / R_386_32 63,161 / R_386_PC32 139,026 / その他(TLS 系 35,36 等)。
- **.text 内の R_386_RELATIVE(テキストリロケーション)が合計 698,160**(`libtier0` 1,173 / `libvstdlib` 2,420 / `engine` 101,638 / `client` 222,642 / `server` 185,302)。つまり絶対アドレスを命令の即値に埋め込んでいる箇所が大量にあり、lifter はリロケーションを読んでモジュール配置ベースを反映する必要がある(PoC はベース 0 固定で回避)。
- 動的インポート数(`.dynsym` の未定義 STT_FUNC): `libtier0` 127 / `engine` 410 / `client` 326 / `server` 310。PLT エントリ数(`.plt` サイズ/16): 42 / 20 / 344 / 111。`NEEDED`: 4 モジュールとも libc/libdl/libpthread/libm 系 + `libsteam_api`/`libSDL2` (engine のみ) + `libuuid` など。

---

## 3. 候補比較

評価軸: x86-32 デコード、x87、SSE2、例外、TLS、IAT/GOT/PIC、関数境界、間接分岐/jump table、wasm 出力の制御性、Rust 要件、工数。

| 候補 | 実現性 / 特徴 | カバレッジと弱点 | wasm 出力 | 工数(概算) |
|---|---|---|---|---|
| **(a) iced-x86 + 自前 IR + wasm-encoder/walrus/wasm-tools** | **高**。Rust 内で完結、ライセンス MIT/Apache。今回 PoC で end-to-end 動作。WebWindows / gm-recomp 等 2026 年の同型実装あり | デコードは iced が全命令対応。**意味論の実装は自前**: 整数/フラグ、x87(80bit ソフトウェア浮動小数)、SSE2(スカラー+SIMD)、例外(`.eh_frame`/`.gcc_except_table` → wasm EH)、TLS、GOT/PLT、jump table 復元 | `wasm-encoder` で直接生成、構造制御・メモリ配置・import を自由設計 | **中〜大(10〜15 PM 目安)**。内訳: 整数/CFG/wasm 出力 2〜3、x87 1〜2、SSE2 1〜2、ローダ/ABI/TLS 1〜2、例外/C++ 2〜3、境界復元/jump table 1〜2、差分検証 2 |
| **(b) Cranelift** | Cranelift は CLIF → **ネイティブコード**のバックエンド(x86_64/aarch64/s390x/riscv64/Pulley)。**wasm32 出力ターゲットは無い** | wasm を出すには結局 `wasm-encoder` 等が必要。Cranelift は Wasmtime 用の実行エンジン、または自前 CLIF IR の最適化に使う補助 | 直接は不可(自前 CLIF→wasm emitter が必要) | wasm 出力用途では**大**。実行検証に Wasmtime を使うなら**小** |
| **(c) RetDec (オフライン参照)** | MIT、最新リリース v5.0 (2022)、limited maintenance(2026-05 までコミットあり)。約 5〜6GB の導入。C/LLVM IR へ decompile | x86-32 ELF/PE 対応。ただし decompiler でありビット精度の再実行意味論・x87 厳密性・例外・TLS は保証外。出力 C を wasm 化するには Emscripten 等が必要(現環境に clang/wasm-ld 無し) | 直接 wasm ではない | 参照利用:**小**。本番採用:**大** |
| **(c) Remill + McSema** | Remill は x86/amd64 を LLVM bitcode 化(AVX/AVX512 含む)。McSema は CFG 復元が必要(`mcsema-disass` は IDA Pro 依存)、**McSema はアーカイブ済み・AGPL-3.0**。Remill 自体はアクティブ | x87/MMX/SSE/AVX 対応を謳うが、ビルドに LLVM(特定版)と重い依存。x86-32 → LLVM → wasm には LLVM wasm backend と独自ランタイム/例外対応が必要。AGPL の成果物への影響は法務確認要 | LLVM 経由(間接) | 本番:**大**。参照/oracle:**小〜中** |
| **(c) llvm-mctoll** | Linux ELF(x86-64/ARM32)を LLVM IR へ。README に「SSE/AVX/Neon 未対応」「主に x86-64」と明記 | 我々ののは x86-32 で XMM オペランド 124 万出現 → **x86-32/SSE をカバーしない点が致命的** | LLVM 経由 | 本番:**大** |
| **(c) QEMU / Unicorn** | QEMU TCG は動的バイナリ変換。Unicorn は QEMU CPU コアのライブラリ。qemu-i386 は未導入 | x86-32 の全命令・x87・SSE をほぼ完全にエミュレート。ただし「wasm へ lift」ではなくエミュレータ。QEMU そのものを wasm 化する案は低速(NTT の比較で v86/container2wasm は数十倍遅い) | なし(実行エミュレータ) | oracle として:**小** |
| **(d) 2026 年の直接静的再コンパイル実装** | WebWindows (Rust, x86-32/x86-64→wasm, iced-x86 + wasm-encoder, x87/SSE/SSE2/MMX, 2026-10 作成; x86命令あたり約 86 bytes wasm、変換約 37,000 命令/秒と記載) / UEWASM (Rust, x86-32/64 UE 向け, C 経由 Emscripten, x87/SSE4.2) / gm-recomp (Rust, x86-32/64→wasm, x87 bit-exact) / elfconv (Remill, Linux AArch64 ELF→wasm v1.0.0 2026-03; x86-64 開発中・共有ライブラリ未対応) / speet (Rust, x86-64 サブセット) | **手法 (a) の有効性を裏付ける**。ただし WebWindows/UEWASM/gm-recomp は Win32 PE 中心、elfconv は x86-32 .so 非対応で、Portal 2 の ELF32/.so + C++ EH + TLS + SSE2 をそのまま扱える完成品は無い | 直接 wasm | 流用:**小〜中**(若いプロジェクトでライセンス/API 要確認)。自作の参考:**小** |

### 判断

- **主軸は (a)**。理由: (1) 全命令のデコードは堅牢な既存クレートで確保でき、我々の差分は「意味論 + 構造化制御 + ランタイム契約」に集中できる。(2) 出力 wasm のメモリ配置・import/export・TLS・例外を R2/R3 の方針に合わせて完全制御できる。(3) 実装言語を Rust に統一できる。(4) 2026 年の先行実装(WebWindows 等)が同型アーキテクチャで実用に到達している。
- **Cranelift は主役にしない**。wasm 出力が必要なら `wasm-encoder`(または `walrus` で構造編集)。Cranelift/Wasmtime は「生成 wasm をネイティブ実行して検証する」用途でのみ検討。
- **RetDec / Remill / Unicorn は検証・解析の補助**。Unicorn は今回の PoC ですでに実用(oracle)。RetDec は関数境界・C++ 構造のクロスチェック用。Remill+McSema は LLVM ベースの別解として参照(本番採用は見送り)。
- **2026 年の外部実装は設計参考**に留め、依存はしない(PE/Win 寄り、ライセンス未確認、発展途上)。

---

## 4. PoC 実装と実行結果

### 4.1 構成(すべて Rust)

- `lifter/crates/lifter-core/src/elf.rs`: ELF32 パーサ(PT_LOAD をベース 0 のフラットイメージへ、`.symtab`/`.dynsym`、SHT_REL の型別カウント、DT_NEEDED)。`Elf32::parse` (elf.rs:65)、`symbol_count_funcs` (elf.rs:223)。
- `lifter/crates/lifter-core/src/ir.rs`: レジスタマシン IR(`Reg32`, `Mem`, `Val`, `AluOp`, `ShiftOp`, `Op`)。フラグ・SSA・CFG は未実装(プロトタイプ範囲)。
- `lifter/crates/lifter-core/src/lift.rs`: iced-x86 で 32-bit デコードし、対応サブセット(`mov r/m32`, `add/sub/and/or/xor reg, r/m32|imm32`, `shl/shr/sar reg, imm8`, `cdq`, `ret`)を IR 化。`lift_function` (lift.rs:125)、`Cdq` 対応 (lift.rs:196)。非対応命令はアドレス・長さ・文字列付きでエラー返却。
- `lifter/crates/lifter-core/src/wasm.rs`: `wasm-encoder 0.264` で型・関数・メモリ(16 pages = 1 MiB、ELF イメージ `0x0..0x5f804` を active data segment として初期化)・export(`memory`, `run`)・コードを生成。`emit_module` (wasm.rs:80)。x86 の 8 レジスタは wasm local(`esp` は param 0、他は local 1..7)。`cdq` は `i32.shr_s 31`。
- `lifter/crates/lifter-cli/src/main.rs`: 引数 `<elf32.so> <symbol> <out.wasm> <out.json>`、メタデータ JSON 出力。

実行コマンド(実測):

```
cd lifter && cargo build --release -p lifter-cli
./target/release/lift-poc /home/ubuntu/portal2web/vendor/depots/661/27196539/bin/linux32/libtier0.so \
  _ZN9CVProfile19GetBudgetGroupColorEiRiS0_S0_S0_ /tmp/opencode/poc.wasm \
  /home/ubuntu/portal2web/docs/verification/03-poc-libtier0-GetBudgetGroupColor.json
# => lifted ... @ 0x1b9e0 size=113 insns=37 ir_ops=37 -> 391514 bytes wasm
```

### 4.2 対象関数

- `libtier0.so` の `.symtab` からシンボル `_ZN9CVProfile19GetBudgetGroupColorEiRiS0_S0_S0_` = **0x1b9e0 / size 0x71 (113) / 37 命令 / 37 IR ops**。
- 内容: `mov eax,[esp+8]` → `cdq` → 符号付き 64 剰余相当のビット演算 → `.rodata 0x3a6f0` の 4 エントリ表(`a0 ff bf df`)をインデックス参照 → 引数で渡された 4 つの出力ポインタ(`[esp+0xc..0x18]`)へ store → 最終出力に `0xff` → `ret`。分岐・call・フラグ使用は無いが、`cdq`、算術/論理シフト、32-bit ラップ演算、絶対アドレス参照(PIC テキストリロケーション 3 箇所: 0x1ba01/0x1ba1f/0x1ba3c)を含む。
- 生成 wasm: **391,514 bytes**(うち data segment 391,172 bytes = ELF イメージ全体。キャッシュ/メモリ配置の関係でプロトタイプは全セグメントを埋め込む。コード相当は約 342 bytes = 113 bytes の x86 に対し約 3.0 倍)。sha256 `d5864304e824229547dbc9f6c604149b36ce37b1af9b7dd736f306ca78882cb7`。
- 変換時間: プロセス起動込みで 200 回 0.52 秒(約 2.6 ms/回、user 0.05s)。37 命令の関数なので ELF 読み込みが支配的。

### 4.3 検証(実行と差分)

- **wasm 妥当性**: Node 26 (V8) `WebAssembly.validate` = **true**、`WebAssembly.Instance` 生成成功。
- **差分テスト**: 入力 330 値(固定 30 値: 0,1,2,3,4,5,7,8,15,16,31,32,62,63,64,65,127,128,255,256,0xffffffff,0xfffffffe,0x80000000,0x7fffffff,0x12345678,0xdeadbeef,(-64),(-65),1000000,(-1000000) + seed 42 のランダム 300 値)について、x86 実バイトを Unicorn 2.1.4 (UC_ARCH_X86/UC_MODE_32、ELF イメージをベース 0 にマップ、ESP=0x7f000 で 0x1b9e0 から 0xdeadbeef まで実行)と、生成 wasm(ESP 相当のスタックに同じ引数を置いて `run(esp)`)の結果を比較。
- **結果: 330/330 一致、mismatch 0**。例: idx 0 → [160,160,160,255], idx 1 → [255,160,160,255], 0x80000000 → [160,160,160,255], 0x7fffffff → [223,223,223,255](`docs/verification/03-poc-difftest.json`)。
- 記録: `docs/verification/03-poc-libtier0-GetBudgetGroupColor.json`、`docs/verification/03-poc-difftest.json`。

### 4.4 PoC の限界(正直な範囲)

- 対象 1 関数のみ。関数境界はシンボル手動指定(`.eh_frame` 未使用)。
- 命令サブセットは上記 13 mnemonic のみ。**フラグ(EFLAGS)、分岐/jcc、call/ret のスタック ABI、push/pop、8/16-bit、x87、SSE、TLS、例外、jump table、リロケーション反映(ベース 0 固定)**は未実装。
- レジスタは wasm local で初期値 0。関数入口で CPU コンテキストから復元/出口で書き戻す仕組みは未実装。
- メモリは 1 MiB(16 pages)固定、ELF イメージ全埋め込み。メモリ境界/未マップアクセス時の x86 例外→wasm trap 対応は未検証。
- 検証は Unicorn(エミュレータ)との比較のみ。実機 32-bit ネイティブ(`gcc -m32` ビルド)は環境欠如で未実施。

---

## 5. 推奨アーキテクチャ案

### 5.1 lifter ワークスペース(lifter/crates)

| crate | 責務 |
|---|---|
| `lifter-loader` | ELF32(DYN/EXEC)読込、PT_LOAD、`.symtab`/`.dynsym`、`.eh_frame`(gimli で FDE/CIE と LSDA/personality)、`.gcc_except_table`、`.rel.dyn`/`.rel.plt`(R_386_RELATIVE/32/PC32/GLOB_DAT/JUMP_SLOT/TLS_*)、`.got`/`.got.plt`/`.plt`、`.tbss`/`.tdata`。将来 PE/Mach-O も同じ `ModuleImage` へ。モジュール配置ベースを確定し、テキストリロケーションをデコード前に反映(または IR 生成時に base 加算)する。 |
| `lifter-x86` | iced-x86 でデコード、基本ブロック/CFG 構築、jump table パターン復元、ABI(cdecl/stdcall)認識、IR 生成。未対応命令は型付きエラー。 |
| `lifter-ir` | 型付き IR(整数/64/浮動小数/v128)、メモリ幅・符号拡張、**遅延フラグ**、明示的制御フロー(block/branch/switch)、call(内部/import/間接)、trap、x87 状態、TLS アクセス。 |
| `lifter-opt` | compare+分岐のフラグ融合、デッドコード除去、定数畳み込み、x87 フォワーディング、スタック変数の局所化、小関数インライン(段階的)。 |
| `lifter-wasm` | CFG 構造化(支配木ベース/Relooper 相当)→ wasm32 生成(`wasm-encoder`)。関数テーブルと `call_indirect` による間接 call/jmp、`.eh_frame` の call site → wasm EH(`try_table`)またはホスト unwinder、import ラッパ(PLT/GOT → cdecl 引数をホスト関数へ)、TLS グローバル、メタデータ JSON(imports/exports、メモリマップ、TLS、例外表、関数アドレス表)。 |
| `lifter-cli` | `lift <module>` → `.wasm` + `.json`、ビルド決定性(ハッシュ)、統計(カバレッジ、未対応命令 histogram)。 |

実行時契約(ホスト側の受け皿): ゲスト 32-bit アドレス `A` = wasm linear memory の `A`。各モジュールは固定ベースに割り当て、R_386_RELATIVE 等をロード時に適用。スレッドごとに CPU コンテキスト(レジスタ・EFLAGS・x87 スタック・TLS ベース)をメモリ上に置き、関数内は wasm local でレジスタを保持、call/exit/トラップ境界でコンテキストへ書き戻す。cdecl 引数はゲストスタックに置かれ、import 境界の生成ラッパが型付き wasm 引数へ変換する。

### 5.2 意味論の重点設計

- **x87**: 80-bit 拡張精度をソフトウェア実装(`rustc_apfloat` の Float80 か専用 softfloat)し、ST0..ST7 とタグ/丸めモードをスレッド状態に保持。まずは厳密実装を推奨(物理計算の差分で f64 近似の許容差を後から判定)。既存実装例(gm-recomp は x87 を bit-exact、WebWindows は x87 を CPU 構造体に保持しブロック内転送最適化)を参考にする。
- **SSE2**: スカラー演算は f32/f64、128-bit packed は wasm SIMD(`v128`)へ対応付け。MXCSR(丸め/例外フラグ)は状態として保持。未対応の SIMD 命令はカバレッジ一覧へ。
- **例外**: ELF32 は Itanium C++ ABI(`.eh_frame` FDE + `.gcc_except_table` LSDA)。まず「関数復帰/アンワインド情報」を FDE から取り、例外送出は wasm EH(`try_table`、2026 年時点で主要ブラウザで Baseline 広く利用可能との外部情報あり)またはホスト側の明示的 unwinder(ファイバー/状態保存)で実装。32-bit Win32 の TableEH/SEH とは別物なので DR-001 の Linux 母体採択はここでも有利。未検証事項として spike が必要。
- **TLS**: `___tls_get_addr@GLIBC_2.3` をホスト import として実装し、スレッドごとの TLS ブロック(`.tbss`/`.tdata` サイズは小さく、engine 12 / client 28 / server 28 bytes)を返す。`%gs:` 直接参照は 415 箇所のみ(libsteam_api/puzzlemaker/libmimalloc)なので、必要なら gs ベースを専用レジスタ/ホスト呼び出しでエミュレート。
- **ロック/スレッド**: `lock` 9,396 箇所。wasm の shared memory + atomics(`i32.atomic.rmw` 等)へ写像し、`Atomics.wait/notify` は Worker 上のランタイムで futex 相当を実装(DR-003/004 の Worker 方針と整合)。
- **間接分岐**: 直接 call は wasm `call`、間接 call は関数テーブル(`call_indirect`)またはアドレス→関数 ID の dispatch。間接 jmp は jump table 復元(コンパイラパターン + 到達可能基本ブロック解析)と、復元不能時の dispatch loop フォールバックを用意。12,354 箇所の間接 jmp の大部分が switch/テーブルであるかは未計測(追加 spike)。

### 5.3 差分テスト・検証方針

1. **関数単位の oracle 差分テスト**(今回の PoC の一般化): Unicorn 2.1.4 (x86-32) で元バイトを実行し、生成 wasm(Node/V8 または wasmi)とレジスタ・EFLAGS・メモリを比較。ランダム入力 + 境界値、メモリ範囲は 16 進ダンプ比較、分岐網羅を記録。
2. **実機 x86 記録フィクスチャ**: WebWindows と同様に実 x86 CPU で命令単位の入出力(x87 全精度・SSE)を録画し、オフラインで再生比較。本環境は 32-bit 実行環境が不完全なので、当面 Unicorn + 可能なら 32-bit 実行環境(gcc-multilib 等)を別途用意。
3. **統合テスト**: `libtier0` → `libvstdlib` の順に全関数(tier0 は FDE 1,361 関数、vstdlib は 1,178 関数)を lift し、未 lift 命令のヒストグラムと「実行可能 wasm 化率」を CI で可視化。次に engine/client/server の順で段階拡大。
4. **IR/WAT スナップショット**、生成 wasm のハッシュ固定(決定性)、メタデータ整合性検査(import 表とホスト shim 定義の突合)。
5. **性能**: ベンチマーク(CoreMark 相当、ゲームの代表関数)で wasm 実行速度と wasm サイズを計測。外部参考では素直な実装で x86 命令あたり約 86 bytes wasm・変換 37k 命令/秒(WebWindows の xrenderd3d9 実測、要検証)。本 PoC の単純関数はデータセグメントを除き約 9.2 bytes/命令(フラグ・呼び出し無しの下限)。

---

## 6. 工数・リスク・未確定事項

- **工数概算(1 名の熟練エンジニア、粗い目安)**: 整数コア+CFG+wasm 出力 2〜3 PM、x87 1〜2 PM、SSE2 1〜2 PM、ローダ/ABI/TLS 1〜2 PM、例外/C++ 2〜3 PM、関数境界/jump table 1〜2 PM、差分検証/CI 2 PM → **合計 10〜15 人月**。ただし「Phase 0 の限界(整数+i686 サブセットで libtier0 が動く)」までは 1〜2 PM で到達可能と見込む。
- **出力サイズ**: 全 .so の .text は 48.6 MiB / 13.9M 命令。86 bytes/命令を単純適用すると約 1.2 GB の wasm になり得る(最適化で大幅に圧縮可)。R2 保存・初回ロード設計に影響するため、Phase 1 で実測が必要。`wasm-tools strip` 相当のデバッグ情報除去・関数単位遅延ロード(DLL ごとに分割)を前提にする。
- **未確定 1**: ブラウザの WASM EH(`try_table`/`exnref`)の実機検証。caniuse の [wasm exception handling](https://caniuse.com/wf-wasm-exception-handling) では主要ブラウザで対応済み(Baseline Widely available)、exnref も 2025 年に各エンジンで対応との外部情報だが、本環境 Node 26 で EH を使う wasm は未検証。
- **未確定 2**: Portal 2 コードの C++ 例外使用頻度と `.gcc_except_table` の複雑さ(LSDA の実データ解析は未実施)。例外を使わない関数の `try_table` 生成を最小化する設計が必要。
- **未確定 3**: jump table/間接分岐復元の実カバレッジ。間接 jmp 12,354 のうち switch テーブル・仮想呼び出し・PLT/GOT の内訳は未計測。
- **未確定 4**: x87 の精度方針(80-bit 完全再現 vs f64 近似)。物理演算の差分テストで決定する Gate 0 項目。
- **未確定 5**: 32-bit スレッド/ロック意味論の完全性(`Atomics.wait` と futex、再帰ロック、SEH なしだが pthread 同期)。`lock` 9,396 箇所の分布と競合パターンは未解析。
- **未確定 6**: 外部ツールのライセンス(WebWindows/UEWASM/gm-recomp のライセンスと、McSema AGPL-3.0 を本番利用した場合の成果物への影響)は未確認。自前実装 (a) を選ぶ限り、実行時依存は iced-x86 (MIT) / wasm-encoder (Apache-2.0 OR MIT) のみでライセンスリスクは小さい。
- **未確定 7**: RetDec / Remill の実際のビルド・出力品質は本環境に clang/LLVM が無いため未検証(上記評価は公開 README・リリース情報・既存実装の記述に基づく)。QEMU の `qemu-i386` も未導入のため未実行(Unicorn で代替)。

---

## 7. 次のアクション(0.3 完了条件に対する残件)

1. `lifter-loader` に `.eh_frame`(gimli)とリロケーション適用を追加し、ELF イメージをベース 0 固定からモジュール配置ベースへ一般化。
2. IR/コード生成に EFLAGS(遅延)、jcc/分岐、call/ret(cdecl)、push/pop、8/16-bit、メモリアクセス幅を追加し、`libtier0` 全 1,361 FDE の lift を試行 → 未対応命令ヒストグラムを取得。
3. x87(80-bit)と SSE2 の限定サブセットを追加。Unicorn oracle による差分テストを関数単位で自動化(今回の 330 ケース方式を汎用 harness 化)。
4. wasm EH / TLS / 間接 call dispatch の最小 spike を 1 関数ずつ実施し、方式を確定。
5. Phase 1 でフルモジュール(engine/client/server)の出力サイズ・変換時間・カバレッジを計測。

参考(外部情報、2026-12-27 取得):
- iced-x86: https://github.com/icedland/iced (1.22.0, MIT)
- wasm-encoder / wasm-tools: https://github.com/bytecodealliance/wasm-tools
- Cranelift 対応 ISA: https://cranelift.dev/ , https://docs.wasmtime.dev/stability-platform-support.html
- WebWindows: https://github.com/Glavin001/WebWindows (Rust, iced-x86 + wasm-encoder, x86-32/64→wasm)
- UEWASM: https://github.com/T4ctica1YT/UEWASM
- gm-recomp: https://github.com/KurathSec/gm-recomp
- elfconv: https://github.com/yomaytk/elfconv (AArch64, v1.0.0 2026-03)
- RetDec: https://github.com/avast/retdec (limited maintenance, v5.0 2022)
- Remill: https://github.com/lifting-bits/remill , McSema: https://github.com/lifting-bits/mcsema (archived, AGPL-3.0)
- llvm-mctoll: https://github.com/CraneStation/llvm-mctoll (x86-64/ARM32, SSE 未対応)
- WASM EH: https://caniuse.com/wf-wasm-exception-handling
