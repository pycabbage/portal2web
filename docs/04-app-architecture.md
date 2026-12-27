# app/ アーキテクチャ制約と責務境界(2026-12-27 追加指示)

ステータス: 確定事項(ユーザ指示に基づく)。関連: DR-004, DR-007, DR-008, `02-roadmap.md`, `verification/05`, `verification/07`。

## 0. ビルド責務の分離(2026-12-27 追加)

- **app/ は Cloudflare Workers Build でビルドする**。Workers Build は app/ の Vite/TypeScript ビルドのみを実行し、Rust/Zig/clang ツールチェーンや vendor/・ゲームバイナリ生成を必要としない。
- **ゲームバイナリ(lifter / runtime-threads)・シェーダ変換(graphics/)・アセット ETL は app/ の外の独立ビルド**として実装し、任意の作業ディレクトリから実行できるようにする(スクリプトは自身の位置からルートを解決し、入出力は引数や `OUT_DIR` / `--out` / `--memory-image-out` 等で指定可能)。app/src や app/public へ直接書き込まない。
- ビルド成果物の出力先は指定ディレクトリ(例: リポジトリ直下の `dist/`、既定の `runtime/threads/build/`)。これらは .gitignore 対象で、app へは R2 + manifest 経由でのみ渡す。**manifest.json はリポジトリに置かない**(常にビルドパイプラインが生成し、R2 の `ASSET_BASE_URL` 配下から配信する)。
- テスト用の lifted wasm / memory image fixture は `dist/fixtures/`(gitignore 対象)へ `lifter/verify/build_fixtures.sh` で生成する(`OUT_DIR` で任意の場所へ出力可、スクリプトは任意の cwd から実行可)。`app/` 配下には生成バイナリを置かない。`runtime/threads/build/` や fixture が無い環境では該当の app テストはスキップされる(`P2W_RUNTIME_THREADS_WASM` / `P2W_LIFTED_FIXTURES` でパス上書き可)。

## 1. 責務境界(3者分離)

- **lifter**: 全実行コードを wasm に lift し、**app/ が読み込み可能な形式で指定ディレクトリ(既定: `dist/`)へ出力**する。R2 へのアップロードは**関与しない**。出力仕様(contract)は §6。
- **app/**: Workers にデプロイ。指定ドメインの R2 から wasm/アセットを所定形式で読み込み、正しく動かす責務。**ゲーム本体のドメインと独立に管理**。
- **R2 配信**: wasm バイナリ・ゲーム本体・アセットは専用ドメイン付き R2 に保存。アップロードは AWS CLI / rclone 等の外部ツールが行う(lifter は行わない)。
- **ゲーム本体と app/ は独立管理**: 別リポジトリ/別ライフサイクルでも成立するよう、境界はマニフェスト+URLのみ。

## 2. ファイルシステム: OPFS のみ・「遅いハードディスク」セマンティクス

- 基盤は **OPFS のみ**。memfs 等の他の仮想ファイルシステムは使用しない。
- Portal 2 から見える FS は **「遅いハードディスク」** として振る舞う:
  1. **起動時**: ページ読み込み直後、ゲーム起動に必要な最小バイナリ・アセットのみ fetch → 起動開始。
  2. **起動開始後**: 残り全アセットのバックグラウンドダウンロードを継続。
  3. **オンデマンド優先**: ゲームがアセットを要求した瞬間、ダウンロードキューに割り込み、当該アセットを**優先 fetch** する。
- 実装要点(Worker 内で完結):
  - OPFS 書き込みは Worker の `FileSystemSyncAccessHandle`(SyncAccessHandle)を用いる(メインスレッド不可のため Worker 前提と整合)。
  - オンデマンド read は **Worker 内で同期的にブロック**(SAB + `Atomics.wait` で fetch 完了を待つ)し、lift された wasm には同期的な POSIX/Win32 read として見せる。要求はキュー先頭へ割り込み(優先度: on-demand > boot > background)。
  - 大容量ファイルは HTTP Range + チャンク分割で OPFS へストリーム書き込み。整合性はハッシュ検証。
  - 永続キャッシュ: OPFS は再訪時に再利用。manifest バージョン/ハッシュ不一致で無効化・Storage quota 管理。
  - "遅い HDD" の遅延挙動(読み出しスループット上限等)は Phase 2 以降で計測・調整。

## 3. ダウンロード/アセット管理に Effect (Effect-TS)

- `npm: effect` (Effect-TS) をダウンロードキュー・優先度スケジューリング・リトライ・観測性に使用してよい。
- wasm からの同期 read と Effect の非同期実行の橋渡しは SAB futex(`Atomics.wait/notify`)で行う。Effect は Worker 内で実行し、メインスレッドにピクセル/大データを通さない(DR-004)。

## 4. 配信形式とアセット変換の結論(質問への回答)

**結論は出ています**(`verification/07-asset-formats.md`)。
- **必須変換は BIK→WebM のみ**(59本/1.63GB、Bink1)。それ以外は原形式維持+マウントが基本で可(VCS シェーダのみ `verification/05` の通り事前 WGSL 変換)。
- **ただし今回の「遅い HDD + オンデマンド優先 fetch」要件により、VPK は配信前に個別ファイルへ事前展開する方針を追加確定**する:
  - VPK 全体(数百MBアーカイブ)を単位にすると、オンデマンド割り込みの粒度が粗すぎる。
  - `verification/01` の通り VPK v1 は全エントリ CRC 検証済みで安全に事前展開可能。展開後は論理パス単位の R2 キー + manifest にし、必要なファイルだけ優先 fetch できる。
- VTF→KTX2(BasisU) 変換は**任意・後回し**(配信サイズ/デコード性能の実測後に判断)。
- BSP/モデル/スクリプト/ローカライズ等は原形式維持(マウント)。

## 5. フロントエンド構成(React + Tailwind の扱い)

- 既存の React+Tailwind+Vite プロジェクト(`app/`)は**維持**するが、**React は殆ど使わない**構成へ移行。
- React+Tailwind は**デバッグオーバーレイ・パフォーマンスモニタリング等の副次的用途のみ**で使用。
- ゲーム実行本体: 複数 Web Worker(wasm threads、共有 SAB)+ OffscreenCanvas/WebGPU(所有 Worker)(DR-004/DR-011)。単一 Worker は内部チェックポイント。メインスレッドは制御プレーン/UI シェル。

## 6. lifter 出力 contract(v0 素案)

- 出力先: リポジトリ直下 `dist/`(指定ディレクトリ。app からは基底 URL で参照)。
- 例(実装済み v1 schema。`app/src/shared/manifest.ts` 参照):
  ```json
  {
    "schemaVersion": 1,
    "release": "2026-12-27.1",
    "wasm": [
      {
        "id": "engine",
        "key": "wasm/engine.wasm",
        "size": 10485760,
        "sha256": "<64-hex>",
        "priority": "critical",
        "abi": "wasm32-unknown-unknown",
        "imports": ["env.memory"]
      }
    ],
    "assets": [
      {
        "logicalPath": "portal2/maps/sp_a1_intro1.bsp",
        "key": "assets/ab/cd/<hash>.bsp",
        "size": 1234567,
        "sha256": "<64-hex>",
        "priority": "background"
      }
    ]
  }
  ```
  出力ディレクトリは `dist/manifest.json` + `dist/wasm/...` + `dist/assets/...`。`priority` は `"critical"`(起動必要)または `"background"`。`logicalPath` は asset root 相対の forward-slash パス(先頭 `/` なし、`.`/`..` 不可、大文字小文字は一意)。`key` は `ASSET_BASE_URL` 配下の R2 キー。lifter 出力側は今後この v1 に合わせる(必要なら schemaVersion を上げて進化)。
- **CP2 で追加した後方互換の任意フィールド**(旧 manifest はそのまま有効。設計 11 §2.1/§3.2/§5.1):
  - `wasm[].role?: "runtime" | "lifted"` — `"runtime"` は runtime-threads.wasm(省略時は id `runtime-threads` を runtime とみなす)。
  - `wasm[].initialPages?: number` / `wasm[].maxPages?: number` — 共有 `WebAssembly.Memory` の初期/最大ページ数(1..65536、`initialPages <= maxPages`)。起動時に単一 Memory を確保し、v1 はゲーム中の `memory.grow` を行わない。
  - `wasm[].dataInit?: "active" | "host-image-once" | "passive-once"` — 省略時 `"active"`(非 shared の旧経路)。shared メモリでは `host-image-once`(host が一度だけ初期イメージを書く)または `passive-once`(`__init_memory_once` の atomic CAS で 1 回だけ初期化)。
  - `wasm[].initFlagAddr?: number` — `passive-once` 用の 4 バイト境界 init フラグ番地(必須・4 の倍数)。
  - `wasm[].memoryImage?: { key, size, sha256, priority, offset? }` — `host-image-once` の初期イメージ。AssetFS 同期 read で取得し SHA-256/サイズ検証後に `offset`(既定 0)へ一度だけ書き込む。manifest index では通常オブジェクトとして扱い OPFS/ダウンロード対象に含める。
  - `wasm[].entryExport? / ctorsExport? / memoryInitExport?` — 起動時のエントリ/ctor/once 初期化 export 名(既定 `run` / 検出なし / `__init_memory_once`)。
  - `wasm[].tls?: { moduleId, tpOffset, tdata?, tdataSize?, tbssSize?, align? }` — lifter の `meta.tls` をそのまま表現する固定 TLS レイアウト。`moduleId` は 0 からの連番(runtime-threads の `tls_tpoff[moduleId]` に対応)、`tpOffset` は i386 variant-II の負の TPOFF、`tdata` は小文字 hex 文字列。boot 時に manifest から TLS module 列を構築し、`tdataSize`/`tbssSize`/`align` から再計算した TPOFF が `tpOffset` と一致しない場合は起動を拒否する。
  - 例: `"wasm": [{ "id": "engine", "role": "lifted", "key": "wasm/engine.wasm", "size": 10485760, "sha256": "<64-hex>", "priority": "critical", "abi": "wasm32-unknown-unknown", "initialPages": 8192, "maxPages": 32768, "dataInit": "passive-once", "initFlagAddr": 81984 }]`。
- app は manifest を読み、R2 ドメイン(`https://<designated-domain>/`、ビルド時 `ASSET_BASE_URL` または実行時 `?assetBaseUrl=`)からファイルを取得する。lifter はアップロードせず、ディレクトリを出力するだけ。
- 起動クリティカル集合(`priority: "critical"`)と背景集合(`priority: "background"`)の区別を manifest に含み、§2 の起動シーケンスを可能にする。

## 7. 未確定・要確認

- 指定ドメイン名/ベース URL の確定(現在は `ASSET_BASE_URL` 設定で差し替え可能に)。
- `dist/` 以外の指定ディレクトリ希望の有無。
- Effect-TS の導入範囲(キュー管理に限定 or アプリ全体の非同期基盤)。


---

## 8. P0 実装メモ(2026-12-27)

実装場所: `app/src/`。変更範囲は app/ + docs のみ。

### 構成(Render Worker + Game Worker + Asset Worker + SAB 制御、CP3 前半 V15 反映)

- **Main thread** (`App.tsx`, React+Tailwind): デバッグオーバーレイ(ダウンロード進捗/性能)と制御メッセージのみ。`<canvas>` を `transferControlToOffscreen()` で **Render Worker** へ transfer し、ピクセルを一切扱わない。GPU command ring SAB を Render Worker と Game Worker に共有し、Game Worker が wasm boot 後に得た shared `WebAssembly.Memory` は制御メッセージとして Render Worker へ中継する。
- **Render Worker** (`render/render-worker.ts`, `render/render-executor.ts`): OffscreenCanvas + `GPUCanvasContext`/`GPUDevice`/`GPUQueue` を単独所有。SAB GPU command ring(`shared/gpu-command.ts`)を acquire/release で消費し、GPU リソースを `Map<handle, GPUBuffer|GPUTexture>` に閉じて `writeBuffer/writeTexture`(SAB ビュー直渡しまたは copy fallback)、`draw`、`present`、`resize`、`mapAsync`/`onSubmittedWorkDone` の SAB 完了通知を実行する。WebGPU 不可時は Render Worker 内の 2D executor に fallback する。
- **Asset Worker** (`asset/asset-worker.ts`): manifest fetch/検証、Effect-TS ベースの優先度付きダウンロード管理(`asset/download-manager.ts`)、OPFS キャッシュ(`asset/opfs-cache.ts`, `FileSystemSyncAccessHandle` で書き込み/読み出し)、同期 read の SAB 応答。
- **Game Worker** (`game/game-worker.ts`): canvas を持たず、`game/renderer.ts` の Recorder で GPU command ring に固定長記述子(`CLEAR`/`RESIZE`/`CREATE_BUFFER`/`WRITE_BUFFER`/`DRAW`/`PRESENT` 等)を記録する。`game/asset-fs.ts` の同期 read API は SAB のスロットを `Atomics.wait` で待機し、Asset Worker に OPFS 読み出しと on-demand 優先 fetch を依頼する。CP2 で manifest ベースの wasm boot(`runtime/wasm-boot.ts` / `wasm-loader.ts` / `wasm-imports.ts`)を組み込み、Game Worker(= wasm thread 0)内で RuntimeHost と Worker プールを起動する(CP2 経路は V15 でも維持)。
- **SAB control block** (`shared/protocol.ts`): boot 状態、64 個のリクエストスロット、1 MiB の読み出し転送領域。on-demand read はダウンロードキューの先頭へ割り込み、実行中 background/boot タスクを中断(Range 再開のため進捗保持)して優先 fetch する。

### 起動シーケンス

1. Asset Worker が `ASSET_BASE_URL` から `manifest.json` を取得し Effect Schema で検証。OPFS の `portal2web-assets-v1/` を照合(release/ハッシュ/サイズ不一致・未検証 partial を削除、未参照オブジェクトを prune、quota estimate を取得)。
2. critical オブジェクトを `boot` 優先度で取得(Effect のリトライ: exponential+jitter、最大 4 回、retryable のみ)。
3. 全 critical 完了後に `bootReady` を Game Worker へ通知して描画/起動開始。その後 background 全オブジェクトを `background` 優先度で投入。
4. ゲームからの read は `onDemand` 優先度。critical 取得中でも on-demand が preempt する。
5. 小容量/大容量とも HTTP Range + チャンク書き込みで再開可能。完了時に SHA-256 を検証し、検証済み meta を OPFS に保存。整合性不一致は破棄して再取得。

### CP2 実装メモ(2026-12-27)

- **ローダー/Module 共有**: `runtime/wasm-loader.ts` が AssetFS の SAB 同期 read で wasm/memoryImage を取得し、size と SHA-256 を検証して `WebAssembly.compile` / `compileStreaming` で 1 回だけコンパイル、`WebAssembly.Module` を Game Worker + Worker プールへ `postMessage` 共有する(ローダー内キャッシュで重複コンパイルなし)。`runtime/shared-memory-layout.ts` は manifest の `initialPages`/`maxPages`/`staticImageBytes` を反映し、static image / image / TLS / 制御 / スタック / ヒープ / host heap の領域衝突を検出する。単一の shared `WebAssembly.Memory` を boot 時に確保し、v1 は起動時の grow 0 を前提とする。
- **起動順序**: `runtime/wasm-boot.ts` が Memory 生成 → HostImageOnce 書き込み(検証済みイメージを一度だけ) → Module compile(1 回) → 未解決 import の起動時検証 → Game Worker + Worker プール instantiate → `__init_memory_once` / ctors を 1 回 → ゲーム実行開始、の順で実行する。空 manifest でもローダーをスキップして通常起動できる。
- **importObject 結線**: `runtime/wasm-imports.ts` が lifted wasm の `env.<symbol>(esp)->eax` import を Module ごとに table 化して解決する。優先順は runtime-threads.wasm の export → 追加ホスト shim(例: `clock_gettime`(`CLOCK_MONOTONIC=1` 対応)、`pthread_attr_*` など) → SDL/Steam shim(cdecl 引数デコード付き、共有 wasm Memory のビューを渡す) → 明示ホスト関数。未解決 import は起動時に一覧付き `UnresolvedWasmImportsError` で失敗し、`unresolvedPolicy: "stub"` の場合は呼び出し時に記録して trap する。
- **ブラウザ main thread 制約(V13 反映)**: DOM main thread では JS `Atomics.wait` だけでなく wasm `memory.atomic.wait32` も trap するため、RuntimeHost/Worker プールは dedicated Worker(Game Worker)内で実行し、main thread では待機 API を呼ばない(`RuntimeHost` は browser main thread 上の blocking 呼び出しを明確なエラーで拒否し、`allowMainThreadAtomicWait` で明示許可可能)。Node の worker_threads テストは従来どおり動作する。
- **テスト**: `runtime/cp2-loader.test.ts` が合成 wasm(shared memory import + env import 呼び出し + init フラグ)で manifest 検証 → AssetFS 読み出し → SHA-256 検証 → 1 回 compile → 2 Worker instantiate → importObject 結線 → once 初期化を検証する。`runtime/cp2-real-lifted.test.ts` は実 libtier0.so を lifter CLI(`--shared-memory --data-init host/passive-once --tls-layout --tls-module-id 0 --tls-tp-offset -32`)でリフトした fixture を manifest v1(`tls`/`memoryImage`/`initFlagAddr`)経由で boot し、HostImageOnce / passive-once / TLS 関数呼び出し / pthread_self import 呼び出しを検証する。Cloudflare workerd はテスト実行時の動的 `WebAssembly.compile` を拒否するため、unit test は Node 環境で実行する(`vitest.config.ts`)。
- **runtime-threads の静的データ位置**: runtime-threads.wasm は `--global-base=0x7F0000`(layout 8 MiB 直下)でリンクし、lifted ELF イメージ(base 0)との静的データ衝突を避ける。lifter の非 0 base 指定は現状 PC 相対/絶対アドレス変換が不完全なため、v1 fixture は base 0 でリフトする。
- **COOP/COEP**: Cloudflare Worker の fetch ハンドラ(`app/src/worker.ts`)が静的アセットバインディング `ASSETS` のレスポンスに `Cross-Origin-Opener-Policy: same-origin` / `Cross-Origin-Embedder-Policy: require-corp` / `Cross-Origin-Resource-Policy: same-origin` を付与する。`cloudflare.config.ts` で Worker entrypoint と `bindings.assets()` を設定し、dev/preview も同じ Worker 経由で配信される。静的 `_headers` ファイルは使わない。

### 既知の未実装/今後

- 実 lifted wasm の成果物はまだ配信 manifest には含まれないが、CP2 ローダーは実 libtier0.so のリフト fixture(manifest v1 の `tls` / `memoryImage` / `initFlagAddr`)を HostImageOnce / passive-once の両経路で起動し、実 lifted 関数(TLS thunk と pthread_self 呼び出し)を実行できることを unit test とブラウザ smoke で確認済み。配信 manifest へ実モジュールを追加する際は lifter の shared memory import + `dataInit` + `meta.tls` をそのまま反映する。
- lifter の非 0 load base は現状 PC 相対/絶対アドレス変換が不完全なため、lifted イメージは base 0 とし、runtime-threads.wasm の静的データを `0x7F0000` に置いて衝突を回避している(8 MiB を超える巨大イメージを単一モジュールで扱う場合は lifter base 対応または layoutBase 調整が必要)。
- OPFS の読み出しは 1 リクエスト 1 MiB の SAB 転送(コピー)で、wasm linear memory への直接展開は今後ホスト shim で接続。
- 遅い HDD のスループット上限/レイテンシ注入(Phase 2)は未実装。
- `ASSET_BASE_URL` の確定ドメインは未設定(ビルド時 env `ASSET_BASE_URL`、Vite `envPrefix` に追加済み。実行時は `?assetBaseUrl=` でも上書き可)。
- COOP/COEP ヘッダは `app/src/worker.ts` の Worker fetch ハンドラで実装済み。ローカル `cf dev` では `crossOriginIsolated === true` と SharedArrayBuffer 利用可、Render Worker 分離後の WebGPU(Chrome `upload=shared` / Firefox `upload=copy`)と 2D fallback の動作を agent-browser で確認済み(V15)。本番配信も同じ Worker がヘッダを付与する(実ドメインへの deploy は未実施。V14 §8 の preview deploy は不正デプロイとしてユーザにより削除済み。以降の Cloudflare deploy は一切実行しない(ユーザーはデプロイ許可を行わない方針))。