# Portal 2 ブラウザ移植 — ロードマップ(素案 v0.1)

親文書: `01-draft-approach.md`。ここでは Phase ごとの具体的タスク・成果物・完了判定を置く。
(数字は時間ではなく**段階依存**で並べる。並行可能箇所は ┆ で示す)

## Phase 0 — Spike & 検証(最優先)

目的: 「この移植が成立するか」の重大不明値を潰す。

- [ ] **0.1 VPK パーサ spike**
  - `pak01_dir.vpk` 完全走査 + 数百ファイル展開 + CRC32 検証(00-research §4.1 解消)。
  - 成果物: `tools/vpk` (TS or Rust)。展開カタログ(JSON)生成。
- [ ] **0.2 PE インポート/エクスポート静的解析**
  - 全 dll の import graph を JSON 化し、外部 ABI の総量を確定(shim backlog の元)。
- [ ] **0.3 lift 技術選定**
  - 候補(Remill+McSema / llvm-mctoll / RetDec→自前IR / unicorn-TCG転写)で `tier0.dll`(`vstdlib.dll`)を wasm 化し、JIT でなく事前 lift でのユニット呼び出し成功を目指す。
  - 判定基準: x87 命令 coverage、SSE2 coverage、例外(TableEH)扱い、出力サイズ倍率、速度。
- [ ] **0.4 D3D9 呼び出し断面の理解**
  - `shaderapidx9.dll` のエクスポート表+(可能なら)dispatch 面 ABI を解析し、WebGPU shim に必要な呼び出し面リスト作成。
- ┆ [ ] **0.5 VCSシェーダ spike**
  - 代表 10 シェーダの逆アセンブル→WGSL 手動変換テンプレート確立。
- ┆ [ ] **0.6 ミドルウェア代替評価**
  - Miles/Bink を外部置換(substitution)で賄える結論を取る(import 面からの隔離手法確認)。
- [ ] **0.7 R2 デポ準備**
  - bucket 構成、キャッシュ戦略、アップロード CLI(AWS CLI / rclone 等。`wrangler` は使用しない)。
- [ ] **0.8 checksums.txt 照合** — デポ完全性の最終保証。
- ┆ [ ] **0.9 三方 Depot 取得と対照評価(DR-001)**
  - DepotDownloader で mac/linux depot(実行モジュール一式)を取得し、Win32 との lift 適性比較(シンボル/EH/命令ミックス)を Gate 0 資料に添付。
  - `shaderapivk.dll`+DXVK および linux 版 ToGL の所在・形態確認(Vulkan/GL 変換リファレンス整備)。

**Gate 0**: 0.3 にて「tier0+vstdlib の lift 実行が安定」&「0.1 で CRC 全一致」&「0.9 の対照評価で lift 母体が確定」であること。落ちたら 01-draft §2 の fallback(自前 lift)へ正式切替。

## Phase 1 — パイプライン整備

- [ ] lifter CI(全 dll → `.wasm`+meta.json → R2 半自動 push)
- [ ] provenance manifest(source-build 置換した第三者ライブラリの由来/rev/差分試験記録。DR-003)
- [ ] アセット ETL: VTF→KTX2 / MDL→glTF / wav→opus / bik→webm / VCS→WGSL(自動)
- [ ] manifest スキーマ凍結(論理パス→R2 key/hash/依存)
- [ ] app 側 Runtime Loader(wasm 直列起動、fetch 進捗表示)
- [ ] Worker 基盤: Game Worker + OffscreenCanvas transfer + WebGPU コンテキストの Worker 側生成 + SAB/crossOriginIsolated 設定(DR-004)
- [ ] **wasm threads ランタイム(v1 必須, DR-011)**: 共有メモリ(shared Memory import)、複数 Worker での同一モジュール instantiate、事前ウォーム Worker プール、スレッド生成/join、futex(Atomics.wait/notify)、TLS スロット、lifter の atomic/TLS 対応
- [ ] host FS shim(OPFS書き込み + R2リードスルー)

**Gate 1**: `cf deploy` したSPAが loader まで起動し、全依存が R2 配信で届くこと。

## Phase 2 — 起動到達(コンソール)

- [ ] kernel32/user32/winmm shim 最小集合
- [ ] engine.dll の Sys_InitQuake 相当を追跡できる Tracing 機能
- [ ] コンソール(内蔵engine画面)を起動シーケンスで表示

**Gate 2**: version banner + コンソール操作がレスポンスする。

## Phase 3 — 映像(1枚のマップ)

- [ ] shaderapidx9→WebGPU shim(GPUバッファ/頂点DECL/テクスチャバインド)
- [ ] VTF テクスチャ供給パス
- [ ] `sp_a1_intro1` ロード&白描画→テクスチャ付き描画

**Gate 3**: 同マップの固定視点 60fps 目標(最低30fps)、視覚的破綻なし。**フレームが main thread を経由しないゼロコピー経路で表示されること(DR-004)**。**v1 はマルチスレッド実行(wasm threads 複数 Worker)であること(DR-011)**。

## Phase 4 — 操作&音声

- [ ] 入力(Pointer Lock/Gampad/キー設定UI)
- [ ] 物理(vphysics wasm)健全性テスト(箱落下/cube)
- [ ] WebAudio(dsound shim、遅延チューニング)
- [ ] ポータル発射・貼付(SP 判定 engine 内)

**Gate 4**: sp_a1_intro1〜intro4 の連続攻略(実プレイ動画で検証)。

## Phase 5 — coop / セーブ

- [ ] server/client スレッドモデルの確定(DR-011 に基づき Worker 分離を基本、worker/thread shim で実現)
- [ ] WebRTC DataChannel(sync layer)
- [ ] セーブデータ(OPFS)+ cloud sync(将来)

**Gate 5**: 2人で coop 第一章クリア。

## Phase 6 — 完成 toward 配信

- [ ] 全章/全体感(QA matrix: ブラウザ/OS/性能)
- [ ] 字幕・多言語(portal2_<lang>)
- [ ] 法務最終確認(§9)、配信ドメイン、コスト監視
- [ ] 起動UX(TA: 初回10秒以内に loader 表示、60秒以内 map 開始目安)

## 継続運営テーマ

- shim 不足の telemetry backlog 化(trace 集約、board連動)
- R2 オブジェクト利用量/帯のダッシュボード
- lift 品質 regression suite(起動成功率 + 差分メモリテスト)

## Gate 0 検証結果サマリ(2026-12-27、詳細は docs/verification/)

| 項目 | 結果 | レポート |
|---|---|---|
| 0.1 VPK | 完了: 29,657エントリ CRC32 全一致、VPK v1 ツリー標準形式確定 | `verification/01` |
| 0.2 ABI棚卸し | 完了: ELF 39本/88.2MiB、ホスト ABI 805名、CreateInterface 142件 | `verification/02` |
| 0.3 lifter | 方針確定+Rust PoC 成功(iced-x86+IR+wasm-encoder、330/330一致)。機能完全化は継続 | `verification/03` |
| 0.4 描画ABI | 完了: shaderapivk COM D3D9 境界を第一候補、GL 194関数/DXVK 255関数の比較 | `verification/04` |
| 0.5 シェーダ | 完了: VCS v6/v4 全解析、377,128 サブブロブ/37.7M 命令、WGSL 事前変換可 | `verification/05` |
| 0.6 ミドルウェア | 完了: Miles shim 可、Bink は engine.so 内蔵、CEF 不要、SDL2 83シンボル | `verification/06` |
| 0.7 R2 | 未着手 | — |
| 0.8 checksums | 完了: 3,754件 SHA-256 全一致 | `verification/01` |
| 0.9 三方Depot | 完了: Linux ELF 661 主母体、mac 623/Win32 対照 | `verification/02` |

**Gate 0 残課題(優先度付き、2026-12-27 更新)**:
- **マルチスレッド(v1 必須, DR-011)**: Portal 2 はハイブリッド並列構成(検証10)。v1 は wasm threads + SAB の複数 Worker 実行とし、Render Worker 1本が OffscreenCanvas/WebGPU を所有(GPU発行を固定)、MatQueue/GlobPool/Blobulator 等は wasm pthread として事前ウォーム Worker プールで実走。詳細設計: `docs/design/11-multithreaded-runtime.md`(CP0〜CP6、v1 は CP6 認定)。

| 優先度 | 課題 | 内容 / 状態 |
|---|---|---|
| **P0** | app/runtime 基盤 | **初版実装済**(2 Worker + SAB、OPFS/Effect-TS 優先度DL、OffscreenCanvas/WebGPU雛形、manifest v1)。残: wasm インスタンス化/importObject 接続、**wasm threads ランタイム(共有メモリ/Worker プール/futex/TLS, DR-011 / design 11 CP1-2)**、Render Worker 分離(CP3)、wasm memory 直接転送、COOP/COEP 設定 |
| **P0** | lifter コア拡張 | **第1段完了**: `.eh_frame` FDE 抽出(1361件)、flags/Jcc/jmp/call/ret、整数/SSE2、reloc/GOT/PLT/TEXTREL、import スタブ。42関数/484ケース全一致+SSE 64/64+import 24/24。残: **atomics(`lock`→wasm atomic RMW)/shared memory/TLS(%fs:%gs+TLS reloc)**(DR-011 必須)、x87、例外/LSDA、jump table/未知間接target、trap命令解消 |
| **P0** | SDL2/Steam shim 設計 | **設計+実装着手済**: 仕様 `docs/design/10-sdl2-steam-shim-abi.md`、`app/src/host/sdl/`・`steam/` 実装+23テスト。ツールチェーン確定(DR-009): Emscripten不採用・zig cc既定/clang併用 |
| **P1** | VCS→WGSL 変換器 | Rust 製。プロトタイプで代表シェーダ変換 |
| **P1** | D3D9 COM→WebGPU shim | shaderapivk 境界。最小面の実装着手 |
| **P2** | アセット ETL / R2 整備 | VPK 事前展開 + BIK→WebM。0.7 R2 デポ準備・アップロード手順(AWS CLI/rclone) |

## 直近の次アクション(着手順)

1. `0.1` VPK spike(解析スクリプト整備、CRC機械検証)
2. `0.2` PE import graph 生成(全 dll)
3. `0.3` lift 候補の実環境評価(Rust 製候補を `lifter/` の隣で build)
4. Gate 0 レビュー後、Phase 1 へ
