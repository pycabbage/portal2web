# docs/

Portal 2 → ブラウザ(WebAssembly + WebGPU)移植プロジェクトの設計文書。

| 文書 | 内容 |
|---|---|
| [`00-research-vendor-tree.md`](00-research-vendor-tree.md) | ベンダーデポ(`vendor/Portal 2`)の実測調査: 実行コード/アセット棚卸し、形式一覧、不確定点 |
| [`01-draft-approach.md`](01-draft-approach.md) | 作業方針素案: アーキテクチャ、lifter 設計、ホスト shim、アセットパイプライン、リスク |
| [`02-roadmap.md`](02-roadmap.md) | フェーズ別ロードマップと Gate 条件、直近アクション |
| [`05-build-toolchain-evaluation.md`](05-build-toolchain-evaluation.md) | ソースビルド用 wasm ツールチェーン評価(解決: Emscripten不採用 / zig cc既定 / 直接LLVM併用) |
| [`04-app-architecture.md`](04-app-architecture.md) | app/ の制約(OPFS 遅いHDD FS、Effect-TS DL管理、R2/lifter責務境界、Reactの扱い、manifest contract、変換結論) |
| [`03-decision-records.md`](03-decision-records.md) | 意思決定記録: デポ選定(DR-001)、source-sdk-2013 流用(DR-002)、source-build/Worker(DR-003)、ゼロコピー(DR-004)、lifter 設計(DR-005)、描画境界(DR-006)、app境界/OPFS(DR-007)、配信形式(DR-008)、ツールチェーン(DR-009: Emscripten不採用/zig cc既定)、SDL2/Steam shim 方針(DR-010)、v1 マルチスレッド実行(DR-011) |

### 検証レポート(`docs/verification/`)
| ファイル | 内容 |
|---|---|
| `01-vpk-and-checksums.md` | VPK v1 完全解析(29,657件)・CRC 全一致・checksums 照合 |
| `02-binary-census.md` (+TSV 5) | Linux ELF 39本の ABI/ISA/シンボル棚卸し、Win/mac 比較 |
| `03-lifter-evaluation.md` (+PoC JSON 2) | lift 技術評価、Rust PoC(iced-x86+wasm-encoder) |
| `04-graphics-abi.md` | ToGL/GL 194関数、shaderapivk COM D3D9、DXVK、WebGPU 最小面 |
| `05-shader-pipeline.md` | VCS v6/v4 仕様確定、37.7M 命令解析、WGSL 変換評価 |
| `06-middleware-and-platform-libs.md` | Miles/Steam/SDL2/CEF/Bink の置換・ライセンス評価 |
| `07-asset-formats.md` | BSP/VTF/BIK/スクリプト等の変換可能性 |
| `08-vendor-demo-steam-api.md` | vendor/demo の steam_api DLL 素性(gbe_fork 2026-05-19)と活用評価 |
| `09-sdl2-usage-and-web-implementations.md` | SDL2 利用実態(音声専用でない)・83シンボル分類・Web実装調査 |
| `10-threading-analysis.md` | Portal 2 のスレッド実態調査(ハイブリッド構成)と Web Worker 方針 |
| `11-mt-design-verification.md` | マルチスレッド設計の要検証: TLS 実測(全30モジュール・GD のみ)・lock 9,391 内訳・mode2 main スレッド経路 |
| `12-browser-wasm-threads-spike.md` | 実ブラウザ検証(Chrome 148): SAB/shared Memory/Worker WebGPU/OffscreenCanvas/AudioWorklet |
| `13-runtime-threads-browser-smoke.md` (+ results JSON, `dist/verify/13-sync-time-tls-imports.tsv`) | CP1 runtime-threads のブラウザ smoke(Chrome 148 / Worker プール P=2-4 / 共有 Memory・Module / Atomics.wait/notify)・main thread wait ガード・Source 39 .so の同期/時間/TLS UND 71 シンボル対応表(未解決 0)・pthread_attr_t 実装検証・Firefox Nightly 139/140 差分・5 分超 soak |
| `14-cp2-loader-verification.md` (+ `dist/verify/14-cp2-real-browser-results.json`, `dist/verify/14-cp2-stub-xref-summary.json`) | CP2 ローダー検証: 実 libtier0 lifted wasm(HostImageOnce / passive-once / pthread_self / TLS)の Node/ブラウザ boot・COOP/COEP・Worker プール P=2・unresolved=0、libmimalloc 非空 `.tdata` の GD TLS 2 Worker 分離、全 39 .so の stdio/fs/dl 静的 xref と最小 host shim、Cloudflare preview 検証 |
| `15-render-worker-separation.md` | CP3 前半: Render Worker の OffscreenCanvas/WebGPU 所有分離、SAB GPU command ring(head/tail/sequence キャッシュライン分離、固定長記述子、handle 表、async map/readback 完了 futex)、SAB ビュー直渡し検出と Firefox copy fallback、Chrome 148 描画/色/リサイズ/2D fallback と Firefox Nightly 139 の検証 |
| `17-cp3-d3d9-matq-verification.md` | CP3 後半(fixture 範囲): D3D9 external trampoline、lifted D3D9 frame / MatQueue-like pthread fixture、共有 D3D9 SAB 状態・producer lock/shared arena、Worker プール D3D9Shim + `p2w_invoke`、`?autorun=1` 実 app 経路。Chrome 148 headless WebGPU で CLEAR 青/緑の表示と console error 0 を確認 |
| `18-cp3-d3d9-draw-browser-verification.md` | CP3 後半 D3D9 indexed draw fixture(`cp3-d3d9-draw`): VS/PS/VB/IB/texture/VDecl/sampler/定数 + `DrawIndexedPrimitive` を実 app 経路(Game Worker `autorun` → D3D9Shim → GPU command ring → Render Worker WebGPU)で描画。Chrome 148 headless WebGPU で CLEAR `0xff1a2b4a` と texture×tint 三角形の期待画素一致、stubs=0、エラー 0 を確認。SAB view の `TextDecoder` 不具合も修正 |
| `19-vcs-runtime-shader-registry.md` | VCS→WGSL オフライン pack/index (`vcs pack`, SHA-256 key + LZ4 WGSL pack, 全 corpus 711.9 MB / index 9.2 MB) と AssetFS 互換同期 `D3D9VcsShaderProvider` を実装。Node shim command ring で実 v4 VCS→Draw 確認、Rust/app テスト成功。ブラウザ描画・プール直接解決は未検証 |

### 詳細設計(`docs/design/`)
| ファイル | 内容 |
|---|---|
| [`design/10-sdl2-steam-shim-abi.md`](design/10-sdl2-steam-shim-abi.md) | SDL2 83シンボル/Steam 25シンボル+vtable の i386 ABI仕様・SABレイアウト・ゼロコピー設計 |
| [`design/11-multithreaded-runtime.md`](design/11-multithreaded-runtime.md) | v1 マルチスレッド実行詳細設計(Worker トポロジ、GPU 所有制約、wasm threads/TLS/futex、lifter atomic 要件、性能指標、CP/Gate)。CP3 前半(Render Worker 分離 / SAB GPU command ring 基盤)は V15、CP3 後半の D3D9/MatQueue fixture 範囲は V17、D3D9 indexed draw fixture の実ブラウザ描画は V18 で実装・検証済み |
