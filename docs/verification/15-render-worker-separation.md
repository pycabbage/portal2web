# 検証 15: CP3 前半 Render Worker 分離と SAB GPU command ring 基盤

- 検証日: 2026-12-27
- 対象: CP3 前半(design 11 §1.1-1.5 / §4.1-4.2 の基盤実装)
- 関連: `docs/design/11-multithreaded-runtime.md`、`docs/verification/12-browser-wasm-threads-spike.md` (V12)、`docs/verification/14-cp2-loader-verification.md` (V14)
- 制約: `vendor/` 読取専用、grep 不可 → `rg`、find 不可 → `rg --files`/Python、ブラウザ操作は `agent-browser` CLI のみ。

## 0. 結論

1. **Render Worker を新設**し、`OffscreenCanvas` + `GPUCanvasContext` + `GPUDevice` + `GPUQueue` を Render Worker のみが所有する構成へ変更した。main は `canvas.transferControlToOffscreen()` の結果を Render Worker へ transfer して以降ピクセルに触れず、Game Worker は canvas を持たない。
2. **Game Worker = Recorder / Render Worker = Executor** の ABI を SAB 上の固定長 GPU command ring として実装した。ring は head/tail/sequence を 64B キャッシュラインごとに分離し、可変長ペイロードを運ばず `(ptr, len)` 記述子で共有メモリ(専用 SAB staging arena、または共有 wasm `WebAssembly.Memory`)を参照する。GPU オブジェクトは Render Worker 内の `Map<handle, GPUBuffer|GPUTexture>` に閉じ、ring 上は数値 handle のみ。
3. **非同期完了**: `mapAsync` (readback) と `onSubmittedWorkDone` は SAB の completion slot に result/status を書き `Atomics.notify` で起床する。Game Worker 側の `Atomics.wait` と組み合わせた起動時 readback self-test(`0xdeadbeef, 0x11223344, 0x55667788, 0x99aabbcc`)が Chrome 148 / Firefox Nightly 139 の双方で成功した。
4. **SAB ビュー直渡しの機能検出と copy fallback**: Render Worker 起動時に `GPUQueue.writeBuffer` / `writeTexture` へ SAB ビューを渡して検出する。Chrome 148 は `upload=shared`(SAB ビュー直渡し)、Firefox Nightly 139 は `upload=copy`(非 shared バッファへ 1 回コピー)を選択し、両方で WebGPU 描画と readback が成立した(V12 §7.3 の実測と一致)。
5. **既存デモの接続**: Game Worker の Recorder が `CLEAR(0x1a2b4aff)` + SAB arena 上の三角形頂点の `CREATE_BUFFER/WRITE_BUFFER` + `DRAW` + `PRESENT` + `RESIZE` を記録し、Render Worker が描画・present する。Chrome 148 のスクリーンショットで背景画素 `(26,43,74)` と三角形内部画素を確認した。WebGPU 不可時は Render Worker 内で 2D executor に fallback する(Chrome で `backend=2d`、`fps≈60` を確認)。Game Worker の CP2 wasm boot 経路は維持し、空 manifest で `wasm=empty` のまま起動する。
6. `app check` / `app test --run` (10 files / 55 tests) / `app build` が成功。Chrome 148 の実 app で COOP/COEP(`crossOriginIsolated=true`)、worker 所有 OffscreenCanvas の描画、main がピクセルを扱わないこと、エラー 0 件を確認した。Firefox Nightly 139 でも `backend=webgpu` / `upload=copy` / `async=ok` / `fps≈60` を確認した。

## 1. 実装ファイル

### 新規
- `app/src/render/render-worker.ts`: Render Worker エントリ。init で `OffscreenCanvas` を受け取り executor を生成、制御メッセージ(`init`/`attachMemory`/`destroy`)と capability の SAB 書き込みを担当。
- `app/src/render/render-executor.ts`: WebGPU / 2D executor。ring 消費ループ、GPU リソース handle 表、async completion、SAB ビュー capability 検出、2D fallback、present/perf 集計。
- `app/src/shared/gpu-command.ts`: GPU command ring のレイアウト定数、`createGpuCommandBuffer`、`GpuCommandRecorder`、`GpuCommandRingConsumer`、`GpuCompletionTable`、capability status の読み書き。
- `app/src/shared/gpu-upload.ts`: `prepareUploadView`(SAB ビュー直接 or 非 shared コピー)。
- `app/src/shared/gpu-command.test.ts`: ring / completion / status / upload fallback の unit test(9 件)。

### 変更
- `app/src/App.tsx`: canvas transfer 先を Render Worker へ変更、`gpuCommands` SAB を Render/Game Worker へ共有、Render Worker の perf/state を UI 表示、Game Worker から転送された shared wasm `WebAssembly.Memory` を Render Worker へ中継(制御プレーンのみ)。resize は Game Worker への制御メッセージ経由で ring に `RESIZE` として記録。
- `app/src/game/game-worker.ts`: canvas 依存を削除。init で Recorder を生成して GPU command ring を共有、wasm boot 後に Recorder を開始し、起動時 readback self-test 結果と wasm 概要を state に表示。wasm boot 成功時に shared Memory を main 経由で Render Worker へ共有。
- `app/src/game/renderer.ts`: 旧 Game Worker 内 WebGPU/2D renderer を置き換え、Game Worker 側の **Recorder**(`createGameRenderRecorder`)に変更。デモフレーム(`CLEAR`/`DRAW`/`PRESENT`)と resize、起動時 async self-test を記録。
- `app/src/shared/protocol.ts`: `ToRenderWorkerMessage` / `RenderWorkerToMainMessage` 追加、`ToGameWorkerMessage.init` から `canvas` を削除し `gpuCommands` / 初期サイズを追加、`GameWorkerToMainMessage.wasmMemory` 追加、`PerfStats.uploadMode` 追加。
- `app/package.json`: build script に `VITE_DEVTOOLS_ROLLDOWN=true` を付与(Vite DevTools の standalone HTTP server が build 後に event loop を保持して終了しなくなる問題を回避。`app build` が exit 0 で完了)。
- `app/src/runtime/wasm-imports.ts`, `app/src/runtime/cp2-real-lifted.test.ts`, `app/src/runtime/cp2-loader.test.ts`: `pnpm --filter app check` が通るよう既存 lint 指摘(`writeNul` のスコープ、JSON の型絞り込み、数値セパレータ)を最小修正。挙動変更なし。
- `docs/README.md`, `docs/design/11-multithreaded-runtime.md`, `docs/04-app-architecture.md`: 実装状況と検証リンクを追記。

## 2. SAB レイアウトとコマンド

専用 SAB(`createGpuCommandBuffer()`、合計 **279,552 bytes**)を Render Worker と Game Worker で共有する。既存の shared wasm Memory とは別 SAB だが、コマンドの `space` で共有 wasm Memory の `(ptr, len)` も参照できる。

| オフセット | サイズ | 内容 |
|---|---:|---|
| `0x000` (0) | 64 B | `head` (i32, consumer=Render Worker が release store) |
| `0x040` (64) | 64 B | `tail` (i32, producer=Game Worker が release store) |
| `0x080` (128) | 64 B | `sequence` (i32, producer が record ごとに add + `Atomics.notify`、consumer が park) |
| `0x0c0` (192) | 64 B | status: magic `0x47505543`("GPUC")、version 1、capacity 256、rendererReady、backend(0 none / 1 webgpu / 2 2d / 3 error)、sharedUpload(0 unknown / 1 supported / 2 copy fallback)、presentedFrames、lastFrameId |
| `0x100` (256) | 512 B | completion slot 32 個 × 16 B: state(0 idle / 1 pending / 2 done / 3 error)、status、value、reserved。futex は slot の state word |
| `0x400` (1024) | 16,384 B | command ring 256 レコード × 64 B。1 レコード = 16×u32: `[opcode, handle, a, b, c, d, e, f, g, h, reserved×6]` |
| `0x4400` (17,408) | 262,144 B | 共有 staging arena(GPU_SPACE_ARENA の payload 用) |

### コマンド(opcode)

| opcode | 名称 | フィールド |
|---:|---|---|
| 1 | `CLEAR` | `a` = packed RGBA (`0xRRGGBBAA`) |
| 2 | `RESIZE` | `a` = width, `b` = height |
| 3 | `CREATE_BUFFER` | `handle`, `a` = size, `b` = GPUBufferUsage |
| 4 | `WRITE_BUFFER` | `handle`, `a` = bufferOffset, `b` = sourceOffset, `c` = byteLength, `d` = space (0 arena / 1 shared wasm Memory) |
| 5 | `CREATE_TEXTURE` | `handle`, `a` = width, `b` = height, `c` = format (0 rgba8unorm) |
| 6 | `WRITE_TEXTURE` | `handle`, `a` = sourceOffset, `b` = byteLength, `c`/`d` = x/y, `e`/`f` = width/height, `g` = space |
| 7 | `DRAW` | `handle` = vertex buffer handle, `a` = vertexCount |
| 8 | `PRESENT` | `a` = frameId |
| 9 | `DESTROY_RESOURCE` | `handle` |
| 10 | `MAP_READBACK` | `handle`, `a` = completionSlot, `b` = bufferOffset, `c` = size, `d` = arenaDestinationOffset |
| 11 | `ON_SUBMITTED_WORK_DONE` | `a` = completionSlot |
| 12 | `COPY_BUFFER` | `handle` = src, `a` = srcOffset, `b` = dstHandle, `c` = dstOffset, `d` = size |

### 同期と park/notify
- Producer(`GpuCommandRecorder`): 固定長レコードを書き、`tail` を `Atomics.store`(release)、`sequence` を `Atomics.add` して `Atomics.notify`。満杯時は `head` の futex で待機(既定 1000 ms でタイムアウト)。
- Consumer(`GpuCommandRingConsumer`): `head`/`tail` を `Atomics.load`(acquire)し、`peek` → 処理 → `release`(`head` を release store + `head` を notify)。
- Render Worker の pump はリングが空で pending async も無いとき `sequence` の futex に **park**(`Atomics.wait`, 8 ms timeout)。コマンド到着は notify で即起床。`PRESENT` 後は `requestAnimationFrame`(無ければ `setTimeout(0)`)でイベントループへ yield し、OffscreenCanvas の present と WebGPU Promise 解決を進める。pending async がある間は `setTimeout(0)` で yield する(Firefox 139 は `Atomics.waitAsync` 未実装のため `Atomics.wait` + timer 併用)。
- リソース handle は shared 側では数値のみ。Render Worker の `buffers` / `textures` Map に `GPUBuffer` / `GPUTexture` を保持し、`DESTROY_RESOURCE`/`CREATE_*` の上書きで破棄する。
- 頂点など GPU アップロードは `prepareUploadView`: 機能検出 true なら SAB ビューをそのまま `writeBuffer/writeTexture` に渡し(copy 0)、false なら `new Uint8Array(len)` へコピーして渡す。`WRITE_TEXTURE` で `bytesPerRow` が 256B 非整列かつ height>1 の場合は単発コピーで 256B 整列する。

## 3. テスト結果

- `pnpm --filter app check`: **pass**(format / lint / type 81 files)
- `pnpm --filter app test --run`: **pass — 10 files / 55 tests**
  - 追加 `src/shared/gpu-command.test.ts` (9 tests): キャッシュライン分離、FIFO/フィールド round-trip、256 wrap-around、満杯時 backpressure と release 後復帰、magic/version 検証、Node `worker_threads` 間の `Atomics.wait` park + producer `Atomics.notify` 起床(3 レコード、CLEAR/DRAW/PRESENT)、completion slot の timeout/complete/fail、status capability round-trip、upload view の shared ゼロコピー/copy fallback。
- `pnpm --filter app build`: **pass(exit 0)** — `✓ built in 886ms` / `◆ Build complete`(`VITE_DEVTOOLS_ROLLDOWN=true` により Vite DevTools の HTTP server を起動せず終了)。生成物に `render-worker-DfY5wXay.js` (13.52 kB)・`game-worker`・`asset-worker`・`browser-worker` の各 chunk を確認。

## 4. ブラウザ検証

サーバ: `pnpm --filter app dev` (`http://127.0.0.1:5173/`、COOP `same-origin` / COEP `require-corp` は Worker fetch が付与)。検証当時は `public/manifest.json` の空 manifest を同梱していたが、現在 manifest はリポジトリに置かず `ASSET_BASE_URL`(R2)から取得する。manifest 未設定の dev では Asset Worker が 404 を表示する。

### 4.1 Chrome 148.0.7778.96 Linux headless(agent-browser 0.36.0)

起動 args: `--enable-unsafe-webgpu,--enable-features=Vulkan,--use-angle=vulkan,--use-vulkan=swiftshader,--use-webgpu-adapter=swiftshader,--autoplay-policy=no-user-gesture-required`(`--disable-vulkan-surface` なし。V12 §7 の present 可構成)。

- `crossOriginIsolated === true`, `typeof SharedArrayBuffer === "function"`, UA `HeadlessChrome/148.0.0.0`。
- Overlay 表示: `RUNNING`, `render=command-ring async=ok wasm=empty`, `backend: webgpu`, `upload: shared`, `device: google/swiftshader`, `fps: 60.0-60.3`, `frame: ~16.6 ms`, `size: 1280×577` → frames 連続増加。
- スクリーンショット `agent-browser screenshot`(1280×577 PNG)をピクセル解析:
  - 背景 clear: `(1100,100)`, `(900,100)`, `(1200,500)` すべて `(26,43,74)` = `0x1a2b4aff` と一致。
  - 三角形内部: `(700,300) = (219,165,106)`, `(640,200) = (234,131,86)`(頂点カラー補間)、`(640,300) = (204,164,121)`。
- リサイズ: `agent-browser set viewport 1024 640` 後、overlay が `size: 1024×640` に更新、fps≈60 継続。リサイズ後スクリーンショットで背景 `(26,43,74)`、三角形内部 `(512,300) = (213,154,111)` を確認(`RESIZE` コマンド経由)。
- main がピクセルを扱わない確認: `document.querySelector("canvas").getContext("2d")` は `Failed to execute 'getContext' on 'HTMLCanvasElement': Cannot get context from a canvas that has transferred its control to offscreen.` を throw(OFFScreenCanvas は Render Worker に transfer 済み)。UI にピクセル転送用の canvas/imageData 経路なし。
- コンソール: Vite の debug 2 行と React DevTools の info のみ。`agent-browser errors` は空(ページエラー 0)。
- 2D fallback: WebGPU を有効にしない既定起動の別セッションで、`backend: 2d`, `upload: n/a`, `render=command-ring async=n/a(2d) wasm=empty`, `fps: 60.2`。スクリーンショットで背景 `(26,43,74)`、2D 三角形 `(66,240,190)`(hsl アニメーション)を確認。
- 注(現行コードの再測): 上記の三角形画素値は 05:59 時点のスクリーンショット(`/tmp/opencode/cp3-render-verify/app.png`)のもの。06:02 の `app/src/game/renderer.ts` 変更後は staging arena の offset 重複(§4.3 末尾)により三角形の B 成分が 0 になる。現行コードを Chrome 148 headless で再測すると `(700,300) = (219,165,0)`, `(640,200) = (234,131,0)`, `(640,300) = (204,164,0)`(R,G は一致、B のみ 0)。

### 4.2 Firefox Nightly 139.0a1 Linux headless(CDP 9333 + agent-browser --cdp)

V12 と同じ Nightly + profile prefs(`remote.active-protocols=3`, `dom.webgpu.enabled`, `dom.webgpu.workers.enabled`, `gfx.webgpu.ignore-blocklist`, `fission.webContentIsolationStrategy=0`)で起動し、`agent-browser --cdp 9333 eval` で確認。

- `crossOriginIsolated === true`, SAB 利用可、UA `Firefox/139.0`。
- Overlay 表示: `render=command-ring async=ok wasm=empty`, `backend: webgpu`, `upload: copy`, `fps: 60-60.1`, `size: 1366×682`。
  - **SAB ビュー拒否の機能検出が働き、copy fallback が選択された**(`upload: copy`)。`async=ok` は SAB arena のパターンを非 shared バッファへコピーして `writeBuffer` → `copyBufferToBuffer` → `mapAsync` readback → SAB 完了通知(futex wake)まで一致したことを意味し、Firefox でも GPU コマンド実行・コピー fallback・非同期完了が成立した。
- スクリーンショットは `agent-browser --cdp screenshot` が `CDP error (Page.captureScreenshot): fromSurface not supported` で失敗(V12 と同じ Firefox CDP 制約)。描画の可視確認は未実施だが、WebGPU の readback 一致と `fps≈60` で描画ループが動作していることを確認した。
- 追加検証(§4.3)で headed Xvfb 上の OS レベル X11 キャプチャにより可視スクリーンショットを取得し、clear `(26,43,74)` と三角形の表示を確認した。

### 4.3 Firefox Nightly 139.0a1 Linux headed(Xvfb :97 + X11 OS 画面キャプチャ)

§4.2 の残未検証だった可視スクリーンショットを、Firefox CDP の `Page.captureScreenshot` を使わずに Xvfb 上の headed Firefox と X11 root framebuffer キャプチャで検証した。

- 環境: `Xvfb :97 -screen 0 1400x900x24 -nolisten tcp -fbdir /tmp/opencode/ffn-verify/xvfb-fb`、Firefox Nightly 139.0a1 (`/tmp/opencode/ffn/firefox/firefox`, BuildID 20250401094015)、`DISPLAY=:97 GDK_BACKEND=x11 MOZ_ENABLE_WAYLAND=0 ... --no-remote --profile /tmp/opencode/ffn-verify/ffn-profile --remote-debugging-port=9341 http://127.0.0.1:5173/`。profile prefs は §4.2 と同じ(`remote.active-protocols=3`, WebGPU 有効, blocklist 無視, fission 無効)。
- 配信: `pnpm --filter app dev` (`http://127.0.0.1:5173/`)。レスポンスヘッダの `Cross-Origin-Opener-Policy: same-origin` / `Cross-Origin-Embedder-Policy: require-corp` を確認。
- 操作/取得: 状態確認・eval は `agent-browser --session ffn-h --cdp 9341 eval`。`agent-browser --cdp 9341 screenshot` は従来どおり `CDP error (Page.captureScreenshot): fromSurface not supported` (exit 1、Firefox ログにも `UnsupportedError` at `Page.sys.mjs:210`)。そのため OS レベルの画面キャプチャを `/tmp/opencode/ffn-verify/capture.py` で実施した。xwd/ImageMagick は未導入のため libX11 の `XGetImage`/`XGetPixel` で Xvfb root window の 1400×900 フレームバッファを取得し PNG/JSON 化(ページ内 JS readback ではない)。
- 環境確認: `crossOriginIsolated === true`, `typeof SharedArrayBuffer === "function"`, UA `Firefox/139.0`, canvas 1 個、`navigator.gpu.getPreferredCanvasFormat() === "bgra8unorm"`。main の `canvas.getContext("2d")` は `An attempt was made to use an object that is not, or is no longer, usable` を throw(OffscreenCanvas transfer 済み)。`agent-browser ... errors` は空。
- Overlay: `RUNNING`, `render=command-ring async=ok wasm=empty`, `backend: webgpu`, `upload: copy`, `fps: 58.8-59`, `frame: ~17 ms`, `size: 1260×725`, `device: n/a`(adapter.info 空文字列)。frames は約 2 秒で 3900 → 4020 と連続増加。
- OS スクリーンショット(コンテンツ領域は X 画面座標 `(0,85)-(1259,809)`、1260×725):
  - 背景 clear: `(1100,150)`, `(700,200)`, `(1000,400)`, `(1200,700)` がすべて `(26,43,74)` = `0x1a2b4aff`。コンテンツ領域内の clear 画素は 530,775 個。
  - 三角形: 画面にグラデーション付き三角形が表示された。画素は `(630,300) = (243,121,0)`, `(700,450) = (224,162,0)`, `(630,450) = (207,161,0)`, `(500,550) = (150,186,0)`, `(800,550) = (225,190,0)`。R/G は頂点カラー補間値と一致するが、B は全点 0(期待値は約 60〜100)。
- 原因(検証中に発見した現行実装のバグ、未修正): `app/src/game/renderer.ts` の `ARENA_VERTEX_OFFSET = 0` は 3 頂点 × 6 float = 72 B(offset 0..71)を占めるが、`ARENA_SELF_TEST_OFFSET = 64` が 16 B(offset 64..79)を同じ staging arena に書き込む。self-test の先頭ワード `0xdeadbeef` が vertex 3 の color.b(64..67)を float32 `-1.18e29` に、次の `0x11223344` が color.a(68..71)を `716.5` に上書きし、B が 0 にクランプされる。Chrome 148 でも同じ現行コードで B=0 を再測しており Firefox 固有ではない(§4.1 注)。`async=ok` は self-test が自身のコピー/readback offset 128 を使うため影響を受けていない。修正する場合は self-test offset を 80/96 等へずらす必要がある。

### 4.4 Firefox 140.0 Linux headed(Xvfb :96 + X11 OS 画面キャプチャ)

- 環境: `Xvfb :96 -screen 0 1400x900x24 -nolisten tcp`、Firefox 140.0 (`/tmp/opencode/firefox140/firefox/firefox`, BuildID 20250616215311)、`DISPLAY=:96 ... --remote-debugging-port=9342 http://127.0.0.1:5173/`。profile prefs は §4.3 と同じに `gfx.webgpu.force-enabled=true` を追加。
- WebGPU: `navigator.gpu` と `getPreferredCanvasFormat() = "bgra8unorm"` はあるが、`requestAdapter()` は `NotSupportedError: WebGPU is not yet available in Release or late Beta builds.` で拒否(V12 §7.1 と一致)。Render Worker は 2D executor に fallback。
- Overlay: `RUNNING`, `render=command-ring async=n/a(2d) wasm=empty`, `backend: 2d`, `upload: n/a`, `fps: 58.9-59`, `frame: ~17 ms`, `size: 1260×725`, `device: n/a`。frames は約 2 秒で 1377 → 1497。`crossOriginIsolated === true`, SAB 利用可、`agent-browser ... errors` は空。
- `agent-browser --cdp 9342 screenshot` は同じく `fromSurface not supported` で失敗。OS キャプチャ(Xvfb :96)では背景 `(1100,150)`, `(700,200)`, `(1000,400)`, `(1200,700)` がすべて `(26,43,74)`(clear 画素 530,267 個)。2D 三角形は単色 hsl アニメーションで、`(700,450)` が `(240,81,66)` → 約 2 秒後 `(140,66,240)` → 後刻 `(240,132,66)` と変化し、継続的に present されていることを確認した。2D fallback の白文字(`Portal2Web booted — Render Worker running (2D fallback)`)も描画されていた。
- 制約: Linux リリース版 Firefox 140.0 は WebGPU が ForceDisable のため、140 系での WebGPU 経路(backend=webgpu/upload=copy/async=ok)は検証できず、2D fallback のみ確認。

### 4.5 Chrome 148 と Firefox 139/140 の差分

| 項目 | Chrome 148.0.7778.96 headless | Firefox Nightly 139.0a1 headed (Xvfb :97) | Firefox 140.0 headed (Xvfb :96) |
|---|---|---|---|
| COOP/COEP / crossOriginIsolated / SAB | true / 利用可 | true / 利用可 | true / 利用可 |
| WebGPU adapter | SwiftShader (`device: google/swiftshader`) | lavapipe/llvmpipe fallback(`adapter.info` 空、`device: n/a`) | `requestAdapter()` 拒否(ForceDisable) |
| backend | `webgpu` | `webgpu` | `2d` fallback |
| upload | `shared`(SAB ビュー直渡し) | `copy`(SAB ビュー拒否 → 非 shared コピー) | `n/a` |
| 起動時 async self-test | `ok`(`mapAsync` + SAB futex) | `ok` | `n/a(2d)` |
| preferred canvas format | `rgba8unorm`(V12) | `bgra8unorm` | `bgra8unorm`(navigator.gpu のみ) |
| fps / viewport | 60 / 1280×577 | 58.8-59 / 1260×725 | 58.9-59 / 1260×725 |
| 可視 clear 画素 | `(26,43,74)`(agent-browser screenshot) | `(26,43,74)`(X11 OS キャプチャ) | `(26,43,74)`(X11 OS キャプチャ) |
| 可視三角形 | WebGPU グラデーション(現行コード B=0、R/G 一致) | WebGPU グラデーション(現行コード B=0、R/G 一致) | 2D hsl 単色(時間変化) |
| `agent-browser screenshot` | 成功 | `fromSurface not supported` | `fromSurface not supported` |
| main の `canvas.getContext("2d")` | `Cannot get context from a canvas that has transferred its control to offscreen.` | `An attempt was made to use an object that is not, or is no longer, usable` | 同左(Firefox 文言) |

- Firefox 139 でも headed Xvfb + X11 root framebuffer キャプチャで、`backend=webgpu` / `upload=copy` / `async=ok` のまま clear `0x1a2b4a` が実際に表示されることを確認した。Firefox の `deviceLabel` は adapter.info が空のため `n/a`。
- CDP スクリーンショットは Firefox 139/140 とも不可だが、Xvfb 上の headed 起動と X11 キャプチャで可視確認できる(検証ハーネス: `/tmp/opencode/ffn-verify/capture.py`, `sample.py`, 出力 `ffn-headed.png`/`ffn-headed.json`/`ff140-headed.png`/`ff140-headed.json`/`chrome.png`)。

## 5. 残課題(CP3 後半以降)

- **V17 で fixture 範囲を実装・検証済み**(`docs/verification/17-cp3-d3d9-matq-verification.md`): lifted D3D9 frame / MatQueue-like の Worker プール pthread 実行、共有 D3D9 SAB 状態、D3D9 shim Recorder、Game Worker `?autorun=1` → Render Worker の CLEAR/PRESENT 実ブラウザ確認。実 `sp_a1_intro1`・実 QMS キュー接続・per-worker device 可変状態・複数モジュール loader・shader WGSL registry runtime source は未解決(V17 §5)。
- `mat_queue_mode=2` の MatQueue wasm pthread を Worker Pool の専用スロットで実行し、QMS キュー → Recorder ABI を接続する(現在のデモは Game Worker の JS Recorder が直接リングへ記録。V17 で fixture の `p2w_invoke` pthread 経路を確認、実 QMS は未接続)。
- lifted D3D9/com shim の Recorder(検証済み handle 表、Caps/Format キャッシュ読み、`Lock/Unlock` dirty range 追跡、`Present`/`SwapBuffers` 対応)と、`sp_a1_intro1` 固定視点フレームの実描画(V17 で fixture の CLEAR/PRESENT を確認、実 `sp_a1_intro1` は未実施)。
- パイプライン生成(`createRenderPipelineAsync` の汎用化)、シェーダ/bind group/sampler/copyTexture 等のコマンド拡張、render pass の複数パス/depth/stencil 対応。現状の executor はデモ用の組込み triangle pipeline + buffer/texture/draw/clear/present/readback/copyBuffer に限る。
- `MAP_READBACK` を D3D9 の同期 `Lock` API に結びつける要求→非同期 readback→完了通知の呼び出し側 API と、in-flight frame 上限(2)の fence/ack 同期。
- Chrome は SwiftShader、Firefox は lavapipe のソフトウェア WebGPU のみ。物理 GPU / 実ディスプレイ compositor / Safari は未検証。
- Firefox の可視スクリーンショット確認は CDP (`Page.captureScreenshot`)では `fromSurface not supported` で不可だが、Xvfb 上の headed Firefox を X11 root framebuffer キャプチャ(`XGetImage`)して確認できる(§4.3・§4.4)。
- `app/src/game/renderer.ts` の staging arena で頂点バッファ(offset 0、72 B)と self-test payload(offset 64、16 B)が重複し、WebGPU 三角形の B 成分が 0 になる(§4.3)。**修正済み**: `ARENA_SELF_TEST_OFFSET = 96` に移動(96..111、readback 128..143 と非重複)。
- Firefox 140.0(Linux リリース)は WebGPU が ForceDisable のため 2D fallback のみ検証。140 系の WebGPU 経路は未検証。