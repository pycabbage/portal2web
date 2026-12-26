# app/ アーキテクチャ制約と責務境界(2026-12-27 追加指示)

ステータス: 確定事項(ユーザ指示に基づく)。関連: DR-004, DR-007, DR-008, `02-roadmap.md`, `verification/05`, `verification/07`。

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
- app は manifest を読み、R2 ドメイン(`https://<designated-domain>/`、ビルド時 `ASSET_BASE_URL` または実行時 `?assetBaseUrl=`)からファイルを取得する。lifter はアップロードせず、ディレクトリを出力するだけ。
- 起動クリティカル集合(`priority: "critical"`)と背景集合(`priority: "background"`)の区別を manifest に含み、§2 の起動シーケンスを可能にする。

## 7. 未確定・要確認

- 指定ドメイン名/ベース URL の確定(現在は `ASSET_BASE_URL` 設定で差し替え可能に)。
- `dist/` 以外の指定ディレクトリ希望の有無。
- Effect-TS の導入範囲(キュー管理に限定 or アプリ全体の非同期基盤)。


---

## 8. P0 実装メモ(2026-12-27)

実装場所: `app/src/`。変更範囲は app/ + docs のみ。

### 構成(2 Worker + SAB 制御)

- **Main thread** (`App.tsx`, React+Tailwind): デバッグオーバーレイ(ダウンロード進捗/性能)と制御メッセージのみ。`<canvas>` を `transferControlToOffscreen()` で Game Worker へ移譲し、ピクセルを一切扱わない。
- **Asset Worker** (`asset/asset-worker.ts`): manifest fetch/検証、Effect-TS ベースの優先度付きダウンロード管理(`asset/download-manager.ts`)、OPFS キャッシュ(`asset/opfs-cache.ts`, `FileSystemSyncAccessHandle` で書き込み/読み出し)、同期 read の SAB 応答。
- **Game Worker** (`game/game-worker.ts`): OffscreenCanvas と WebGPU/2D コンテキストを Worker 内生成(`game/renderer.ts` 雛形)。`game/asset-fs.ts` の同期 read API は SAB のスロットを `Atomics.wait` で待機し、Asset Worker に OPFS 読み出しと on-demand 優先 fetch を依頼する。
- **SAB control block** (`shared/protocol.ts`): boot 状態、64 個のリクエストスロット、1 MiB の読み出し転送領域。on-demand read はダウンロードキューの先頭へ割り込み、実行中 background/boot タスクを中断(Range 再開のため進捗保持)して優先 fetch する。

### 起動シーケンス

1. Asset Worker が `ASSET_BASE_URL` から `manifest.json` を取得し Effect Schema で検証。OPFS の `portal2web-assets-v1/` を照合(release/ハッシュ/サイズ不一致・未検証 partial を削除、未参照オブジェクトを prune、quota estimate を取得)。
2. critical オブジェクトを `boot` 優先度で取得(Effect のリトライ: exponential+jitter、最大 4 回、retryable のみ)。
3. 全 critical 完了後に `bootReady` を Game Worker へ通知して描画/起動開始。その後 background 全オブジェクトを `background` 優先度で投入。
4. ゲームからの read は `onDemand` 優先度。critical 取得中でも on-demand が preempt する。
5. 小容量/大容量とも HTTP Range + チャンク書き込みで再開可能。完了時に SHA-256 を検証し、検証済み meta を OPFS に保存。整合性不一致は破棄して再取得。

### 既知の未実装/今後

- wasm 実行本体(リフト済みモジュールのインスタンス化・importObject 接続)はまだ無く、Game Worker はレンダリング雛形 + AssetFS プローブまで。
- OPFS の読み出しは 1 リクエスト 1 MiB の SAB 転送(コピー)で、wasm linear memory への直接展開は今後ホスト shim で接続。
- 遅い HDD のスループット上限/レイテンシ注入(Phase 2)は未実装。
- `ASSET_BASE_URL` の確定ドメインは未設定(ビルド時 env `ASSET_BASE_URL`、Vite `envPrefix` に追加済み。実行時は `?assetBaseUrl=` でも上書き可)。
- Cloudflare 側の COOP/COEP ヘッダ設定(crossOriginIsolated + SharedArrayBuffer 必須)はインフラ設定待ち。ローカル Vite dev では crossOriginIsolated を確認のこと。
