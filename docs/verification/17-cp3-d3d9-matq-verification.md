# 検証 17: CP3 D3D9/MatQueue 経路の Render Worker 到達と CLEAR 色の実ブラウザ確認

- 検証日: 2026-12-27
- 対象: CP3 後半の fixture 範囲(D3D9 external trampoline / lifted D3D9 frame / 共有 D3D9 SAB 状態 / MatQueue 相当の Worker プール pthread 実行)と Game Worker → Render Worker の実ブラウザ経路
- 関連: `docs/design/11-multithreaded-runtime.md`、`docs/verification/15-render-worker-separation.md` (V15)、`docs/verification/14-cp2-loader-verification.md` (V14)
- 制約: `vendor/` 読取専用、grep 不可 → `rg`、ブラウザ操作は `agent-browser` CLI のみ(Playwright 不使用)。デプロイは未実施(Cloudflare auth/preview/deploy なし)。

## 0. 結論

1. **CP3 後半の fixture 範囲を実装**し、lifted D3D9 フレームが Game Worker の `__p2w_external_call` 経由で D3D9 shim に到達して GPU command ring に CLEAR/PRESENT を記録し、Render Worker の WebGPU executor が消費して実際に canvas へ present することを Chrome 148 headless + SwiftShader の実 app で確認した。
2. 検証用の明示 opt-in として `?autorun=1` を追加し、Game Worker が wasm boot 後に lifted entry `run` を `callLiftedEntry()` で呼ぶ。結果 (`eax`/`esp`/`presented`) は state message に表示し、例外・Worker プール job error・command ring エラーは error state に反映する。通常起動(`autorun` なし)の挙動は変えない。
3. **実ブラウザ検証(Chrome 148.0.7778.96 Linux headless, agent-browser 0.36.0, `backend=webgpu`, `upload=shared`, device `google/swiftshader`)**:
   - `cp3-matq-frame`: state `RUNNING` / `autorun=ok eax=375 esp=9443776 presented=1` / `pool=4` / `frames=1`。スクリーンショットの canvas 画素は `(0,0,255)` = `0xff0000ff` の D3D9 CLEAR(青、GPU パック RGBA `0x0000ffff`)に一致。
   - `cp3-d3d9-frame` (control): 同じく `RUNNING` / `autorun=ok eax=375 esp=9443776 presented=1`。canvas 画素は `(0,255,0)` = `0xff00ff00` の D3D9 CLEAR(緑、GPU パック RGBA `0x00ff00ff`)に一致。
   - 両セッションで `crossOriginIsolated === true`、`SharedArrayBuffer` 利用可、ページエラー 0(ブラウザコンソールは Vite debug と React DevTools info のみ)。
4. `pnpm --filter app check` pass、`pnpm --filter app test --run` **21 files / 111 tests pass**、`lifter/target/release/lifter-verify` **suites 01〜13 すべて PASS**。
5. 検証中に実 app 経路の既存不具合を 2 件修正した:
   - `app/src/game/game-worker.ts` が `bootWasmFromManifest` に `workerAdapter` を渡しておらず、lifted target boot 時に `workerAdapter is required when poolSize > 0` で失敗していた → `browserWorkerAdapter` を渡すよう修正。
   - `app/src/asset/download-manager.ts` の `downloadAttempt` が `Effect.acquireRelease` のスコープを閉じる前に完了通知(`onTaskSuccess`)を出しており、OPFS の書込みハンドルが開いたままの sync read が `OPFS read failed` になっていた → `downloadAttempt` を `Effect.scoped` で包み、書込みハンドルを閉じてから待機者を起こすよう修正。

## 1. CP3 後半スコープの実装内容

| 項目 | 実装 |
|---|---|
| D3D9 external trampoline 呼び出し | lifted wasm の `__p2w_external_call` import が `D3D9Shim.dispatchExternalEsp` 経由で COM vtable 呼び出しを処理(`app/src/host/d3d9/shim.ts`)。`cp3-*-frame` の `extern_range` (base `0x6d000000`, size `0x10000`) と一致。 |
| lifted D3D9 frame fixture | `dist/fixtures/cp3-d3d9-frame.{wasm,mem,meta.json}`: `Direct3DCreate9` → `CreateDevice` → `BeginScene` → `Clear(0xff00ff00)` → `EndScene` → `Present`。 |
| 共有 D3D9 SAB 状態 | `app/src/host/d3d9/shared.ts` の `D3D9SharedState` / `createD3D9SharedBuffer()`: handle 表・refcount・present 回数・lastFrameId・shared arena・shader registry を SAB 上に配置し、Game Worker / Worker プールの各 `D3D9Shim` が同じ SAB を共有。 |
| producer lock / shared arena | `GpuCommandRecorder` の SAB producer lock と、`D3D9SharedState` / `PayloadArena` による共有 arena(free/pending ブロック管理)を shared D3D9 経路でも使用。 |
| pool-worker D3D9Shim + `p2w_invoke` pthread entry | `app/src/runtime/wasm-worker-instance.ts` がプール Worker 内でも `d3d9Shared` + `gpuCommands` から `D3D9Shim` を生成し、`direct3DCreate9` / `__p2w_external_call` を host import に結線。pthread entry は `p2w_invoke(entry_addr, arg)` で lifted 関数を実行。 |
| MatQueue 相当 fixture | `dist/fixtures/cp3-matq-frame.{wasm,mem,meta.json}`: Game Worker(main tid=1)が device を生成し `pthread_create(matq_entry)`。Worker プールの pthread 側(tid>=2)が `Clear(0xff0000ff)` を D3D9 shim 経由で記録し、main が `pthread_join` 後に `Present`。 |

## 2. テスト結果

- `pnpm --filter app check`: **pass**(format / lint / type check)
- `pnpm --filter app test --run`: **pass — 21 files / 111 tests**
  - D3D9 fixture 統合: `app/src/host/d3d9/runtime.test.ts`(cp3-d3d9-frame の `run` 呼び出し・CLEAR 色 `0x00ff00ff`・Present 1 回・stub 0)
  - MatQueue 統合: `app/src/host/d3d9/matq.test.ts`(cp3-matq-frame の `matq_entry` が Worker プールで実行され、CLEAR 色 `0x0000ffff`・Present 順序・handle/sequence 一貫性・`workerErrors=[]`)
- `lifter/target/release/lifter-verify`: **suites 01〜13 すべて PASS**(01-atomic-lock-scan 〜 13-invoke-addr、`dist/verify/*.json`)
- 実 app の検証中に修正した 2 件の詳細は §0 の通り。修正後も上記テストはすべて成功。

## 3. ブラウザ検証

### 3.1 セットアップ

- app: `pnpm --filter app dev`(`http://127.0.0.1:5173/`)。`app/src/worker.ts` が COOP `same-origin` / COEP `require-corp` を付与。
- 一時 manifest/asset サーバ: `/tmp/opencode/cp3v/serve-assets.mjs`(`http://127.0.0.1:8799/`)。`/matq/` と `/d3d9/` 配下に schema v1 manifest(`runtime-threads` role=`runtime` + fixture role=`lifted`, `dataInit=host-image-once`, `memoryImage.offset=0`, `assets=[]`)と wasm/mem を配信。全レスポンスに `Access-Control-Allow-Origin: *` / `Cross-Origin-Resource-Policy: cross-origin` を付与。manifest はリポジトリツリーに置いていない。
- URL: `http://127.0.0.1:5173/?assetBaseUrl=http%3A%2F%2F127.0.0.1%3A8799%2Fmatq%2F&autorun=1`(d3d9 は `/d3d9/`)。
- 起動: agent-browser 0.36.0、Chrome 148.0.7778.96 Linux headless、明示 args:
  `--enable-unsafe-webgpu,--enable-features=Vulkan,--use-angle=vulkan,--use-vulkan=swiftshader,--use-webgpu-adapter=swiftshader,--autoplay-policy=no-user-gesture-required`
  (`--disable-vulkan-surface` なし。V12/V15 の present 可構成)。
- 操作: `agent-browser --session cp3v-matq ...` / `--session cp3v-d3d9 ...` の `open` / `wait` / `eval` / `screenshot` / `errors` / `console` のみ。終了後 `close`。

### 3.2 結果

| 項目 | cp3-matq-frame | cp3-d3d9-frame (control) |
|---|---|---|
| UA | HeadlessChrome/148.0.0.0 | 同左 |
| `crossOriginIsolated` / SAB | `true` / 利用可 | `true` / 利用可 |
| Game state message | `RUNNING`, `render=command-ring async=n/a wasm=ready targets=1 pool=4 init=none autorun=ok eax=375 esp=9443776 presented=1` | 同左(`release=cp3-d3d9-frame`) |
| Render Worker | `backend: webgpu`, `upload: shared`, `device: google/swiftshader`, `frames: 1`, canvas `1280×577` | 同左 |
| 期待 CLEAR 色 | `0xff0000ff` → RGB `(0,0,255)` | `0xff00ff00` → RGB `(0,255,0)` |
| スクリーンショット画素(右側 canvas 領域) | `(900,100)`, `(1100,100)`, `(1000,300)`, `(1200,500)`, `(700,100)`, `(640,300)`, `(500,500)` すべて `(0,0,255)` | 同位置すべて `(0,255,0)` |
| スクリーンショット画素(左 overlay 上) | `(20,20) = (2,5,58)`(半透明 overlay) | `(20,20) = (2,43,20)` |
| スクリーンショット | `/tmp/opencode/cp3v/matq.png`(1280×577 PNG) | `/tmp/opencode/cp3v/d3d9.png`(1280×577 PNG) |
| ブラウザエラー | `agent-browser errors` 空(0 件) | 空(0 件) |
| コンソール | Vite debug 2 行 + React DevTools info のみ | 同左 |

- スクリーンショット PNG は zlib のみの一時 Node スクリプト(`/tmp/opencode/cp3v/sample-png.mjs`)で解析し、canvas 領域の画素が期待 CLEAR 色と一致することを確認した。overlay は左 430px 程度を覆うため、画素サンプルは主に右側 canvas 領域から取得した。
- `async=n/a` は lifted target 起動時に demo renderer の async readback self-test を走らせない既存挙動(V15 の `wasm=empty` 時は `async=ok`)による。GPU command ring の CLEAR/PRESENT は `autorun=ok ... presented=1` と `frames=1` で確認した。

### 3.3 検証中の失敗と修正

1. 初回ロードで `memoryImage:... @0: OPFS read failed`:
   - 原因: `downloadAttempt` の `Effect.acquireRelease` が `Effect.scoped` で閉じられておらず、OPFS 書込みハンドルが開いたまま `onTaskSuccess` が待機者を起こしていた。Asset Worker の sync read が同じファイルの `createSyncAccessHandle()` を開けず失敗。
   - 修正: `app/src/asset/download-manager.ts` で `downloadAttempt` を `Effect.scoped` で包む。
2. 次に `workerAdapter is required when poolSize > 0`:
   - 原因: `app/src/game/game-worker.ts` が `workerAdapter` を渡していなかった。
   - 修正: `browserWorkerAdapter` を渡す。
3. 上記修正後、両 fixture とも `RUNNING` / `backend=webgpu` / 期待色で present した。

## 4. 変更ファイル(要約)

- `app/src/config.ts`: `resolveAutorunEnabled()`(`?autorun=1`)。
- `app/src/App.tsx`: `autorun` を Game Worker init config へ渡す。
- `app/src/shared/protocol.ts`: `WorkerInitConfig.autorun?`。
- `app/src/game/game-worker.ts`: `browserWorkerAdapter` を boot に渡す。autorun 時は `callLiftedEntry()` を呼び、`eax`/`esp`/`presented` を state message に表示。失敗・`workerErrors`・command ring エラーを error state に反映。
- `app/src/render/render-worker.ts`: executor の `onError` を main へ state error として通知し、SAB status の backend を error に更新。
- `app/src/asset/download-manager.ts`: OPFS 書込みハンドルを待機者通知前に閉じる(`Effect.scoped`)。
- 検証用の一時ファイル(`/tmp/opencode/cp3v/*`、manifest 含む)はリポジトリに追加していない。

## 5. 残課題(未解決)

- **実 `sp_a1_intro1` の描画は未実施**。今回の検証は `cp3-d3d9-frame` / `cp3-matq-frame` の fixture 範囲であり、実ゲームの QMS キュー・engine/client/server 実行には未到達。
- **Worker ごとの device 可変状態はローカル**。共有 D3D9 SAB は creation metadata / handle 表 / arena / present カウンタ等を共有するが、render state・stream・shader binding・定数など実行時可変の device 状態は Worker ローカルのまま。実ゲームの MatQueue が他 Worker の state 変更を参照する経路は未検証。
- **複数モジュール loader 未対応**。現状は primary target 1 本 + runtime-threads の構成。複数 .so の同時 instantiate / `p2w_call_x86` ディスパッチ拡張は残課題。
- **shader WGSL registry の runtime source 未接続**。`graphics/` の VCS→WGSL 変換器と browser 実行時の shader source 供給(登録・キャッシュ・フォールバック)は未接続。fixture は CLEAR のみで shader pipeline を使用しない。
- **物理 GPU / 実ディスプレイ / Safari / Firefox 140 系**は未検証(Chrome 148 headless SwiftShader のみ)。今回 `backend=webgpu` / `upload=shared` を確認したが、物理 GPU での性能・present 挙動は未計測。
- **Cloudflare へのデプロイは未実施**(preview/deploy とも実行していない)。
