# 検証 18: CP3 D3D9 indexed draw fixture の実ブラウザ end-to-end 検証

- 検証日: 2026-12-27
- 対象: CP3 の lifted D3D9 indexed draw fixture `cp3-d3d9-draw` を実 app 経路(Game Worker `autorun` → lifted wasm → `__p2w_external_call` → D3D9Shim → SAB GPU command ring → Render Worker WebGPU → canvas pixels)で実行し、VS/PS/VB/IB/texture/VertexDeclaration/描画状態/サンプラ/定数を含む描画結果まで検証する
- 関連: `docs/verification/17-cp3-d3d9-matq-verification.md` (V17)、`docs/verification/15-render-worker-separation.md` (V15)、`docs/design/11-multithreaded-runtime.md`
- 制約: `vendor/` 読取専用、`grep` 不可 → `rg`、ブラウザ操作は `agent-browser` CLI のみ(Playwright 不使用)。デプロイは未実施(Cloudflare auth/preview/deploy なし)。`lifter/` は未編集。`app/src/host/d3d9/shader.ts` の意味論は未変更。

## 0. 結論

1. `dist/fixtures/cp3-d3d9-draw.{wasm,mem,meta.json}` を実 app の通常経路(Game Worker `?autorun=1` → lifted `run` → D3D9Shim Recorder → SAB GPU command ring → Render Worker WebGPU executor)で実行し、Chrome 148 headless + SwiftShader の canvas 上に **CLEAR 色(`0xff1a2b4a` → RGB `(26,43,74)`)と、2x2 テクスチャ × tint を反映した三角形(例: pixel `(32,32)` = RGB `(32,67,118)`)** が期待どおり描画されることを確認した。
2. app 側には、`manifest.release === "cp3-d3d9-draw"` のときだけ fixture 用 WGSL(`DEMO_VS`/`DEMO_FS` 相当)を `D3D9ShaderLibrary` へ登録する最小 hook を追加した(`app/src/host/d3d9/fixture-shaders.ts`)。Game Worker だけでなく Worker プールにも `d3d9FixtureShaders` フラグを `wasm-boot` → `runtime-host` → `worker-main` → `wasm-worker-instance` へ通して同じ登録を行う。実アセット(`release !== "cp3-d3d9-draw"`)の shim 挙動は変えていない。
3. 実ブラウザ検証中に既存の実経路バグを 1 件発見・修正した:
   - 初回ロードで Render Worker に `render executor: Failed to execute 'decode' on 'TextDecoder': The provided ArrayBufferView value must not be shared.` が出て、CLEAR 以降の描画コマンド処理が中断していた。原因は GPU command ring の SAB arena を指す `Uint8Array` をそのまま `TextDecoder.decode()` に渡していたこと(Chrome は SharedArrayBuffer 裏のビューを拒否する)。
   - 修正: `app/src/shared/gpu-pipeline.ts` の `decodeGpuDescriptor` と `app/src/render/render-executor.ts` の `GPU_OP_CREATE_SHADER_MODULE` で、decode 前に小さなペイロードを `slice()` して非 shared ビューにしてから `TextDecoder` に渡すようにした。
4. 実ブラウザ検証(Chrome 148.0.7778.96 Linux headless、agent-browser 0.36.0、`backend=webgpu`、`upload=shared`、device `google/swiftshader`):
   - Game state: `RUNNING` / `render=command-ring async=n/a wasm=ready targets=1 pool=4 init=none autorun=ok eax=409 esp=9443776 presented=1 stubs=0`(`eax=409=0x199`、`stubs=0`)
   - Render Worker: `backend=webgpu` / `upload=shared` / `device=google/swiftshader` / `frames=1` / canvas `1280×577`
   - `crossOriginIsolated === true`、`SharedArrayBuffer` 利用可、ページエラー 0、WebGPU validation error 0(コンソールは Vite debug と React DevTools info のみ)
   - スクリーンショット(`/tmp/opencode/cp3v18/draw.png`、1280×577 PNG、overlay は検証時に `aside.style.display='none'` で非表示): CLEAR 画素 `(26,43,74)`、三角形内 `(32,32)=(32,67,118)`、`(31,47)=(30,60,191)`、`(50,47)=(64,128,191)`、`(16,45)=(0,0,191)`。いずれも後述の期待値と完全一致し、64×64 領域の非 CLEAR 画素は 674 個(三角形面積 ≈675.8 px)で全 CLEAR ではない。
5. `pnpm --filter app check` **pass**(102 files formatted / 95 files lint 0 warning・0 error)、`pnpm --filter app test --run` **22 files / 113 tests pass**。

## 1. 実装内容

| 項目 | 実装 |
|---|---|
| fixture shader set | `app/src/host/d3d9/fixture-shaders.ts` を新設。`CP3_D3D9_DRAW_VS` / `CP3_D3D9_DRAW_PS`(`draw.test.ts` と同じ `vs_2_0`/`ps_2_0` token stream の SHA-256 key で登録。PS は `constants: { group: 0, floatBinding: 0, floatRegisters: 1 }`、samplers: stage 0 / group 1 / texture 0 / sampler 1)。`usesCp3D3D9DrawFixtureShaders(release)` は `release === "cp3-d3d9-draw"` のみ true。 |
| Game Worker hook | `app/src/game/game-worker.ts` で `manifest.release === "cp3-d3d9-draw"` のときだけ `createCp3D3D9DrawShaderLibrary()` を `D3D9Shim` に渡し、`bootWasmFromManifest` に `d3d9FixtureShaders` を渡す。autorun 要約に `stubs=` を追加し、ブラウザでも stub 呼び出し 0 を観測可能にした。 |
| Worker プール hook | `WasmBootOptions` / `RuntimeHostOptions` / `RuntimeWorkerInitMessage` / `WorkerInstanceInit` に `d3d9FixtureShaders?: boolean` を追加して `RuntimeHost.startPool()` の init message へ伝搬。`instantiateWorkerInstance` は true のときだけ `D3D9Shim` に fixture shader library を渡す。 |
| shared SAB decode 修正 | `decodeGpuDescriptor`(`app/src/shared/gpu-pipeline.ts`)と `GPU_OP_CREATE_SHADER_MODULE`(`app/src/render/render-executor.ts`)で `TextDecoder.decode` に渡す前に `slice()`。 |
| draw test 統合 | `app/src/host/d3d9/draw.test.ts` はローカル重複定義をやめ `fixture-shaders.ts` の `registerCp3D3D9DrawShaders` と定数を使うようにした(既存アサーションは維持)。 |

## 2. 期待画素の導出

- **CLEAR**: fixture は `Clear(0, 0, D3DCLEAR_TARGET, 0xff1a2b4a, 1.0, 0)` を呼ぶ。D3DCOLOR `0xff1a2b4a` は A=`0xff`, R=`0x1a`, G=`0x2b`, B=`0x4a`。`packD3DColorToGpuRgba` は `0x1a2b4aff`(RGBA バイト列 `1a 2b 4a ff`)を作り、Render Worker の `GPU_OP_CLEAR` は `unpackRgba` で `(26,43,74,255)` を clearValue にする。canvas は `bgra8unorm`(sRGB 変換なし)なので期待画面色は RGB `(26,43,74)`。
- **ジオメトリ**: viewport は `0,0,64,64`(canvas 左上)。VS は入力 pos をそのまま NDC に使うため、3 頂点 NDC `(0,0.6)`, `(-0.6,-0.5)`, `(0.6,-0.5)` はスクリーン座標 `(32,12.8)`, `(12.8,48)`, `(51.2,48)` に対応し、頂点 UV は `(0.5,0)`, `(0,1)`, `(1,1)`。三角形面積は `0.5 × 38.4 × 35.2 ≈ 675.8 px`。
- **テクスチャ**: 2×2 A8R8G8B8 の BGRA バイト列は `(0,0)=(0,0,255,255)` 赤、`(1,0)=(0,255,0,255)` 緑、`(0,1)=(255,0,0,255)` 青、`(1,1)=(255,255,255,255)` 白。`bgra8unorm` テクスチャへそのまま転送され、shader では `textureSample(tex, samp, uv) * tint`(`tint=(0.25,0.5,0.75,1.0)`、sampler は LINEAR + CLAMP)。
- **代表画素 `(32,32)` の期待値**: ピクセル中心 `(32.5,32.5)` は `u=(32.5-12.8)/38.4=0.5130208`、`v=(32.5-12.8)/35.2=0.559659`。texel 座標 `(u*2-0.5, v*2-0.5)=(0.5260417, 0.6193182)` の bilinear 補間のテクセル重みは `(0,0)/(1,0)/(0,1)/(1,1)` の順に `(0.18043, 0.20025, 0.29353, 0.32579)`。サンプル色は `(0.50621, 0.52604, 0.61932)`。tint 乗算後 `(0.12655, 0.26302, 0.46449)` × 255 = `(32.27, 67.07, 118.44)` → 四捨五入で `(32,67,118)`。
- 下部境界付近は CLAMP により blue/white テクセルへ張り付き、`(31,47)` は bilinear 補間で `(30,60,191)`、`(50,47)` は白×tint で `(64,128,191)`、`(16,45)` は青×tint で `(0,0,191)` が期待値。

## 3. ブラウザ検証

### 3.1 セットアップ

- app: `pnpm --filter app dev`(`http://127.0.0.1:5173/`)。`app/src/worker.ts` が COOP `same-origin` / COEP `require-corp` を付与。
- 一時 manifest/asset サーバ: `/tmp/opencode/cp3v18/serve-assets.mjs`(`http://127.0.0.1:8798/`)。`/tmp/opencode/cp3v18/assets/draw/` に schema v1 manifest(`release: "cp3-d3d9-draw"`、role=`runtime` の `runtime-threads` + role=`lifted` の `cp3-d3d9-draw`、`dataInit=host-image-once`、`memoryImage.offset=0`、`assets=[]`)と wasm/mem を配置。全レスポンスに CORS / CORP cross-origin を付与。manifest はリポジトリツリー外。
- URL: `http://127.0.0.1:5173/?assetBaseUrl=http%3A%2F%2F127.0.0.1%3A8798%2Fdraw%2F&autorun=1`
- 起動: agent-browser 0.36.0、Chrome 148.0.7778.96 Linux headless、明示 args:
  `--enable-unsafe-webgpu,--enable-features=Vulkan,--use-angle=vulkan,--use-vulkan=swiftshader,--use-webgpu-adapter=swiftshader,--autoplay-policy=no-user-gesture-required`
- 操作: `agent-browser --session cp3v18 open/reload/wait/eval/errors/console/screenshot`。検証は 2 回実施: 初回修正前は `TextDecoder` エラーで描画が中断、修正後 reload で `RUNNING` + 描画成功。最終取得は errors を clear して reload → wait 4000ms → state 取得 → errors/console 確認 → `aside` を非表示にして screenshot。

### 3.2 結果

| 項目 | 実測値 |
|---|---|
| UA | `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/148.0.0.0 Safari/537.36` |
| `crossOriginIsolated` / SAB | `true` / `function` |
| Game state message | `RUNNING` / `render=command-ring async=n/a wasm=ready targets=1 pool=4 init=none autorun=ok eax=409 esp=9443776 presented=1 stubs=0` |
| Render Worker | `backend=webgpu`, `upload=shared`, `device=google/swiftshader`, `frames=1`, canvas `1280×577` |
| ページエラー(`errors`) | 0 件 |
| コンソール | Vite debug(`connecting`/`connected` 等)と React DevTools info のみ。WebGPU validation error / render executor error なし |
| スクリーンショット | `/tmp/opencode/cp3v18/draw.png`(1280×577、colorType 2 RGB) |

画素サンプル(期待値は §2 の式から算出。すべて完全一致):

| 座標 | 期待 RGB | 実測 RGB | 意味 |
|---|---|---|---|
| `(100,100)` | `(26,43,74)` | `(26,43,74)` | CLEAR(`0xff1a2b4a`) |
| `(2,2)` | `(26,43,74)` | `(26,43,74)` | viewport 左上の CLEAR |
| `(32,32)` | `(32,67,118)` | `(32,67,118)` | 三角形内部、texture×tint の補間色 |
| `(31,47)` | `(30,60,191)` | `(30,60,191)` | 下辺付近、blue/white 補間×tint |
| `(50,47)` | `(64,128,191)` | `(64,128,191)` | 右下付近、white×tint |
| `(16,45)` | `(0,0,191)` | `(0,0,191)` | 左下付近、blue×tint |

- 64×64 領域の非 CLEAR 画素は 674 個(三角形面積 ≈675.8 px と整合)。全 CLEAR フレームではない。
- Render Worker は `frames=1` を報告し、コマンド列(CLEAR → CREATE_BUFFER/TEXTURE/SHADER_MODULE/RENDER_PIPELINE/SAMPLER/BIND_GROUP → WRITE_BUFFER/WRITE_TEXTURE → DRAW_PRIMITIVES → PRESENT)が WebGPU 上で成功したことが、`stubs=0`・ページエラー 0・三角形画素・`frames=1` で確認できる。GPU command ごとの個別 trace は app から公開されていないため、各 opcode の実行は画素結果・frames・errors からの確認であり、Ring 上の opcode 列そのものは Node テスト(`draw.test.ts`)で検証している。
- 外部の screenshot は overlay を CSS で隠して撮影した(app コード・canvas 画素には影響しない)。

### 3.3 検証中の失敗と修正

1. 初回ロード時に Render Worker の state に `render executor: Failed to execute 'decode' on 'TextDecoder': The provided ArrayBufferView value must not be shared.` が表示され、CLEAR のみで描画が止まった。
2. 原因: `resolveSourceView` が SAB 上の arena を指す `Uint8Array` を返し、`decodeGpuDescriptor` と `GPU_OP_CREATE_SHADER_MODULE` の `new TextDecoder().decode(view)` に渡していた。Node テスト(`draw.test.ts` は TextDecoder を使わずにペイロードを直接検証)では検出できず、Chrome 実ブラウザで初めて露見した。
3. 修正: `decodeGpuDescriptor` で `bytes.slice()`、`GPU_OP_CREATE_SHADER_MODULE` で `resolveSourceView(...).slice()` してから decode。修正後の reload でエラーが消え、`RUNNING` / `stubs=0` / 期待画素が得られた。`pnpm --filter app check` と `pnpm --filter app test --run` も再実行して成功。

## 4. 変更ファイル(要約)

- `app/src/host/d3d9/fixture-shaders.ts`(新規): fixture WGSL/bytecode key 登録と release 判定。
- `app/src/host/d3d9/index.ts`: fixture-shaders re-export。
- `app/src/game/game-worker.ts`: draw fixture 時の shader library 注入、`d3d9FixtureShaders` 伝搬、autorun 要約への `stubs=` 追加。
- `app/src/runtime/wasm-boot.ts`, `app/src/runtime/runtime-host.ts`, `app/src/runtime/worker-main.ts`, `app/src/runtime/wasm-worker-instance.ts`: `d3d9FixtureShaders` をプール Worker init まで伝搬し、`D3D9Shim` に fixture shader library を注入。
- `app/src/shared/gpu-pipeline.ts`: `decodeGpuDescriptor` の shared view decode 修正。
- `app/src/render/render-executor.ts`: `GPU_OP_CREATE_SHADER_MODULE` の shared view decode 修正。
- `app/src/host/d3d9/draw.test.ts`: fixture-shaders の共通定数・登録関数を使うように更新。
- `docs/verification/18-cp3-d3d9-draw-browser-verification.md`、`docs/README.md`、`docs/design/11-multithreaded-runtime.md`。
- 一時ファイル(`/tmp/opencode/cp3v18/*`)はリポジトリに追加していない。

## 5. 残課題(未解決)

- **実 `sp_a1_intro1` の描画は未実施**。今回の検証は `cp3-d3d9-draw` fixture の 1 フレームのみで、実ゲームの QMS キュー・実シェーダ変換パイプラインには未到達。
- **shader WGSL registry の runtime source 未接続**: fixture は release 判定による明示的な fixture shader set で WGSL を供給している。実シェーダの VCS→WGSL 変換結果を browser runtime で登録・キャッシュ・フォールバックする経路は未接続。
- **Worker プール側の fixture shader 注入は配線のみで未実行**: `cp3-d3d9-draw` は Game Worker の main スレッドで shader 作成・draw を行う。プール Worker で shader を作成する fixture での検証は未実施。
- **per-worker device 可変状態はローカルのまま**。render state・stream・shader binding・定数などは Worker ローカルで、他 Worker の状態変更参照は未検証。
- **複数モジュール loader 未対応**(別エージェントが lifter 側を作業中。本検証では `lifter/` を編集していない)。
- **物理 GPU / 実ディスプレイ / Safari / Firefox 140 系は未検証**。Chrome 148 headless SwiftShader のみ。実 GPU の性能・present 挙動は未計測。
- **Cloudflare へのデプロイは未実施**(preview/deploy とも実行していない)。
