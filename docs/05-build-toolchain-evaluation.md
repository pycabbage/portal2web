# ソースビルド用 wasm ツールチェーン評価: Emscripten / 直接LLVM / zig cc

ステータス: **解決済(2026-12-27): Emscripten 不採用 / 既定 zig cc、随時 clang+wasm-ld**(DR-009)。判断根拠: SDL2 自前shim確定(DR-010)・Emscripten SDL2 port の制約(検証09)・ゼロコピー/OPFS/Effect-TS統合の自前性。ツール実測: clang 18.1.3 / wasm-ld(LLD) 18.1.3 / zig 0.17.1 導入済、zig cc と clang --target=wasm32 のコンパイル成功を確認。Emscripten は ~/.local/emsdk に配置済(設定未生成、参照oracle用途のみ)。2026-12-27 ユーザ指示「Emscripten は未確定とし、慎重に評価。Emscripten 独自の強みが今回有効に働くか、直接LLVMや zig cc (wasm) と比較」への評価メモ。
対象: lift 対象(Valve ELF)ではなく、**upstream source から wasm 化する第三者ライブラリ/プラットフォーム層**(SDL2, freetype, zlib 等)のビルド。lifter 本体は Rust 実装(DR-005)で本件の対象外。
関連: DR-003(第三者ライブラリの source-build 許容)、DR-004(ゼロコピー)、DR-007(OPFS 遅いHDD FS)、04-app-architecture、verification/09(SDL2 利用実態・Web実装調査、実施中)。

## 1. 前提条件(このプロジェクト特有の要求)

1. **ゼロコピー**: フレームは Worker 内の OffscreenCanvas/GPU に留まり、wasm linear memory から直接 GPU へ。メインスレッドにピクセルを送らない。
2. **FS は OPFS のみ**: memfs 等の仮想 FS 不使用。「遅いHDD」挙動(起動critical先行→背景DL→on-demand 割り込み)を **Effect-TS + SAB/Atomics** で実装。wasm 側からは同期的 read に見せる。
3. **lift 済み wasm との共存**: lifted wasm(Rust lifter 出力、メモリ/import ABI は我々が設計)と複数モジュールで連携。Worker 境界/SAB 共有(DR-003)。
4. **メインスレッドは制御プレーンのみ**。UI は React 副次利用。
5. 環境に wasm ツールチェーンは未導入(clang/wasm-ld/zig/emcc すべて無し)。導入は可能。

## 2. 候補比較

| 観点 | Emscripten (emcc) | 直接 LLVM (clang --target=wasm32 + wasm-ld + wasi-libc等) | zig cc (wasm32) |
|---|---|---|---|
| 構成 | clang/LLVM + musl + JS glue + ports | clang + lld + 任意 libc | Zig 同梱 clang/LLVM + Zig libc |
| メモリ/ABI 制御 | runtime が管理。IMPORTED_MEMORY/STANDALONE_WASM 等で調整可だが glue 前提 | **完全に自前**(memory/import/export を自由設計) | 高い(ただし libc の layout 前提あり) |
| ゼロコピー(DR-004) | WebGL/2D/OffscreenCanvas の独自 glue(emscripten_webgl 等)に乗る形。WebGPU は結局自前 | **自前ホスト TS と直結容易**(memory view をそのまま扱える) | 自前ホストと直結容易 |
| OPFS「遅いHDD」FS 統合 | Emscripten FS 層(syscall/glue)との統合・改造が必要。既定 MEMFS を使わない配慮要 | **syscall/import を自前設計**できる(OPFS/SAB 同期と直結) | 同様に import を自前で供給可能 |
| Worker/SAB/pthreads | 成熟(pthreads + PROXY_TO_PTHREAD 等)。ただし glue がメインスレッドを占有する設計と相性注意 | wasm threads(atomicts + shared memory)を自前制御 | zig の wasm threads 対応は要検証 |
| 例外/C++ | 成熟(EH/SjLj) | wasm EH/SjLj をフラグ選択 | 対応状況はバージョン依存、要検証 |
| ライブラリ ports | **SDL2/freetype/zlib/libpng 等の port が同梱**(大きな強み) | 無し(都度 source build が必要だが小さいものは容易) | 無し(同左) |
| JS 連携/embind | 成熟・迅速 | 自前(wizer 等の別ツール) | 無し |
| ツール取得・再現性 | emsdk 導入(比較的重量級、バージョン固定要) | LLVM パッケージ導入 | **単一バイナリで導入容易・固定容易** |
| 成果物 | glue JS 込みで大きくなりがち | 最小 | 小〜中 |
| lifted wasm とのリンク | Emscripten runtime とメモリ管理が二重化しやすい(SIDE_MODULE/import memory で部分的回避) | 自前 ABI に揃えやすい | 自前 ABI に揃えやすい |

## 3. Emscripten 独自の強みが今回有効に働くか(慎重評価)

- **ポート(SDL2 等)**: 一番の魅力。ただし本件の SDL2 は「ウィンドウ/GLコンテキスト/入力/音声」に使われ(verification/02 シンボル、詳細 verification/09)、Web では **OffscreenCanvas を Worker が所有し WebGPU を使うゼロコピー構成**が要件。Emscripten SDL2 の Web backend は Emscripten の GL/メインループ glue 前提で、我々の Worker + WebGPU + OPFS 優先度制御とそのまま噛み合うとは限らない(調査結果待ち)。
- **FS/OS 層**: 既定は MEMFS を含む Emscripten FS。OPFS-only・memfs 不使用・Effect-TS の優先度割り込み・SAB 同期 read を満たすには結局 glue/syscall をカスタムする必要があり、Emscripten の恩恵は薄れる。
- **JS glue とメモリ管理**: 複数の lifted wasm と 1 つの安定した ABI/共有メモリで連携する設計では、Emscripten runtime のメモリ/スレッド/ライフサイクル前提が制約になりやすい。
- **結論**: 現時点では **Emscripten を既定採用としない**。SDL2 を「Emscripten SDL2 ポートでそのまま動かす」方針を採る場合に限り有力候補。それ以外の小〜中規模第三者ライブラリは **直接 LLVM か zig cc** の方が今回の要件(ゼロコピー、自前ホスト、OPFS、lift 済み wasm 共存)に整合する。
- **追記(検証09の結果)**: Emscripten 公式 SDL2 ポートは上流 SDL2 2.32.10/WebGL のみ・`SDL_Vulkan_*` 未実装・Audio が ScriptProcessorNode メインスレッド前提・OffscreenCanvas+PROXY_TO_PTHREAD に既知 issue があり、SDL2 も**自前 shim(83シンボル)** を採用(DR-010)。これにより Emscripten の最大の強み(ports)を活かす場面は当面無くなり、**直接 LLVM / zig cc の既定路線がより有力**。

## 4. 直接 LLVM vs zig cc

- **zig cc**: 単一ツールチェーン同梱で再現性・導入容易性が高く、`zig cc -target wasm32-wasi` 等で libc 付きビルドが低摩擦。小規模 C/C++ ライブラリ(zlib 等)の CI ビルドに第一候補。wasm threads/SAB・C++ EH の実対応は**要 spike 検証**。
- **直接 LLVM**: clang + wasm-ld + wasi-libc 等で最大の制御。ABI/import 設計を完全に自前にでき、複雑な要件や最適化制御が必要な場合の本命。CI への LLVM 導入コストあり。
- 方針案: **既定は「直接 LLVM または zig cc」**。単純ライブラリは zig cc、ABI/制御が重要なものは clang+wasm-ld 直接、SDL2 等の port 採用時のみ Emscripten を比較対象に残す。

## 5. 判断保留の解消条件(spike / Gate)

1. verification/09 の SDL2 調査結果を踏まえ、SDL2 を自前 shim にするか source-build するかを確定。
2. 同一対象(zlib など)を zig cc と clang--wasm-ld でビルドし、Worker + SAB + OPFS アダプタと接続する PoC を実施(threads/例外/メモリ import)。
3. 必要なら同条件を Emscripten でも比較(成果物サイズ、glue 量、ゼロコピー/FS 統合の改修量)。
4. 上記をもって DR を確定(Emscripten 採用/不採用を明記)。
