# 11 マルチスレッド実行アーキテクチャ詳細設計(v1)

- ステータス: **設計初版(2026-12-27) / 要検証項目を明示 / §1.4・§2・§5.3 の一部を V12(および V12 追加検証: Firefox Nightly / Chrome Vulkan ICD / present)で実機検証済み / §1.3 の main スレッド経路・§2.3 の TLS・§3.1 の lock は V11 で静的検証済み / CP1 runtime-threads のブラウザ smoke・Source .so の pthread 前提・同期/時間/TLS UND 71 シンボルの runtime export 解決(未解決 0)・pthread_attr_t(36 B)/stack clamp/detachstate・errorcheck/condattr・main-thread wait ガード・Firefox Nightly 139/140 CDP smoke 差分・5 分超 soak は V13 で検証済み（`docs/verification/13-runtime-threads-browser-smoke.md`, `dist/verify/13-sync-time-tls-imports.tsv`） / CP3 前半(Render Worker 分離・SAB GPU command ring 基盤・SAB upload feature detect/copy fallback・async map/readback 完了通知)は V15 で実装・検証済み（`docs/verification/15-render-worker-separation.md`） / CP3 後半の fixture 範囲(D3D9 external trampoline・lifted D3D9/MatQueue-like frame・共有 D3D9 SAB 状態・Worker プール p2w_invoke 実行・Render Worker への CLEAR/PRESENT 到達)は V17 で実ブラウザ検証済み（`docs/verification/17-cp3-d3d9-matq-verification.md`） / D3D9 indexed draw fixture(`cp3-d3d9-draw`)の lifted COM → D3D9Shim → GPU command ring → Render Worker WebGPU 描画(CLEAR `0xff1a2b4a`、texture×tint 三角形の期待画素一致、stubs=0)は V18 で実ブラウザ検証済み（`docs/verification/18-cp3-d3d9-draw-browser-verification.md`） / VCS→WGSL オフライン pack/index (`vcs pack`) + AssetFS 互換同期 provider (`D3D9VcsShaderProvider`) を実装し、Node shim command ring で実 v4 VCS 解決・Draw を確認（`docs/verification/19-vcs-runtime-shader-registry.md`、ブラウザ描画・Worker プール直接解決は未検証）**
- 関連: `docs/03-decision-records.md` DR-003 / DR-004 / DR-007 / DR-010 / **DR-011**、`docs/verification/10-threading-analysis.md` (V10)、`docs/verification/11-mt-design-verification.md` (V11)、`docs/verification/12-browser-wasm-threads-spike.md` (V12)、`docs/verification/13-runtime-threads-browser-smoke.md` (V13)、`docs/verification/14-cp2-loader-verification.md` (V14)、`docs/verification/15-render-worker-separation.md` (V15)、`docs/verification/17-cp3-d3d9-matq-verification.md` (V17)、`docs/verification/18-cp3-d3d9-draw-browser-verification.md` (V18)、`docs/verification/02-binary-census.md` (V02)、`docs/verification/03-lifter-evaluation.md` (V03)、`docs/design/10-sdl2-steam-shim-abi.md` (V09-design)、`docs/04-app-architecture.md`、`docs/02-roadmap.md`、`lifter/DESIGN.md`
- 前提: ユーザ方針「パフォーマンスは全てにおいて優先」。**v1 はマルチスレッド実行(複数 Web Worker + wasm threads + SharedArrayBuffer)を含む**。単一 Worker/単一 wasm 実行スレッドは内部チェックポイントであり、**v1 とは呼ばない**(DR-011)。
- V10 §5.1 の「v1: 単一 Game Worker + 単一 wasm スレッド」推奨は、DR-011 により**内部ブリングアップ(checkpoint)へ降格**する。v1 要件は本設計で定義する。

---

## 0. 設計原則(結論)

1. **共有線形メモリ 1 本**: 全 lifted モジュール(engine/client/server/materialsystem 等)を単一アドレス空間の共有 `WebAssembly.Memory({shared:true})` に配置し、全 Worker が同一 `WebAssembly.Module` を **同じ Memory を import して** instantiate する。C++ のポインタ・vtable・`CreateInterface` の返却値・GOT を Worker 間でそのまま共有する(DR-003/DR-011)。
2. **GPU 所有者は 1 Worker**: OffscreenCanvas と `GPUDevice`/`GPUQueue` は **Render Worker のみ**が所有し、**WebGPU コマンドの発行も Render Worker のみ**が行う。他 Worker は SAB 上の描画コマンドリングに「記録」して渡す。GPU オブジェクトを Worker 間で `postMessage` しない(2026 年時点の WebGPU 仕様では未標準化。§1.4)。
3. **スレッドは Worker と 1:1**: 実行中の wasm pthread 1 本 = 専用 Worker 1 本。Worker プールは起動時に事前ウォームし、`pthread_create`/`CreateSimpleThread`/`CThreadPool` を SAB ジョブキュー経由でプールへ割り当てる。Worker 内はブロッキング wasm 実行スレッドであり、ホットパスの同期は wasm atomic / futex で行う(JS import 経由を避ける)。
4. **ゼロコピー**: Worker 間ホットデータは SAB 上のリング/記述子(共有メモリ内オフセット)で受け渡す。フレーム/テクスチャ/頂点データは共有 wasm メモリに置き、`GPUQueue.writeBuffer/writeTexture` へ SAB ビューを直接渡す(WebGPU 仕様の `AllowSharedBufferSource`)。main thread はピクセルを扱わない(DR-004)。ただし Firefox Nightly 139 では SAB ビューが拒否されたため、起動時に機能検出し、未対応ブラウザは非 shared バッファへのコピーへフォールバックする(§1.4)。
5. **メインスレッドは制御プレーンのみ**: OffscreenCanvas transfer、入力/PointerLock/Fullscreen/Gamepad などの DOM ブローカー、AudioContext/AudioWorklet 生成、制御メッセージ。`Atomics.wait` は使わない(2026 年時点で主スレッドの同期 wait は標準化途中。§2.6)。
6. **Source の並列構成を維持する**: V10 実測の GlobPool(最大 3)・MatQueue(1)・BlobulatorJobs(3〜4)・SaveJob(1)・AsyncFS(最大 3)等をインライン化せず、CThread/CThreadPool/pthread シムの下で実際に複数 Worker で走らせる。既定 cvar を「シングルスレッド互換」へ倒すのはデバッグ時のみ。

---

## 1. スレッドモデルと Worker 割当

### 1.1 トポロジ(目標構成)

```
Main thread (DOM/React overlay/制御プレーンのみ、wasm なし、ピクセルなし)
  │ postMessage(制御) / SAB 制御ブロック / 入力 SAB キュー / AudioContext 生成
  ├─ Render Worker (GPU owner)
  │    - OffscreenCanvas + GPUCanvasContext + GPUDevice + GPUQueue を所有
  │    - JS GPU エグゼキュータ: SAB 描画コマンドリングを消費し WebGPU 発行・submit・present
  │    - async 完了(mapAsync/onSubmittedWorkDone/pipeline 非同期)を処理、結果を SAB に書いて futex wake
  │    - WebGPU オブジェクト/デバイスはこの Worker の realm に閉じる
  ├─ Game/Logic Worker (wasm thread 0 = engine メインスレッド)
  │    - lifted engine+client+server+... を共有 Memory で instantiate
  │    - Host_Init / server tick / client tick / フレームループ / コンソール / VProf
  │    - mat_queue_mode=2 では描画要求を Source の QMS キュー経由で投入
  ├─ Worker Pool (P 本、事前ウォーム済み dedicated Worker)
  │    - 各 Worker が同一 Module + 共有 Memory を instantiate(インスタンス globals = スレッドの x86 レジスタ)
  │    - 各 Worker は SAB ジョブキューを待ち、割り当てられた wasm pthread を実行
  │    - スロット例: MatQueue(1, 描画コマンド記録), GlobPool(<=3), BlobulatorJobs(3-4),
  │      SaveJob(1), AsyncFS pool(<=3)
  ├─ AssetFS Worker (既存 host TS: manifest / OPFS / Effect-TS 優先度 DL / SAB 同期 read)
  │    - 全 wasm スレッドからの read/write 要求に応答。共有 wasm メモリへ直接書き込み可
  ├─ AudioWorklet (AudioWorkletGlobalScope)
  │    - リアルタイム PCM シンクのみ。SAB PCM リングから non-blocking に読む
  └─ (オプション) Audio Worker / Decode Worker
       - SndMix 等の lifted 音声処理を別 Worker で実行 → SAB PCM リングへ
       - 画像/動画デコード・VTF 変換等の並列タスク
```

### 1.2 各 Worker の責務と「どのスレッドが GPU コマンドを発行するか」

| Worker/スレッド | 実行主体 | wasm 実行 | GPU 所有/発行 | 主な責務 |
|---|---|---|---|---|
| Main thread | ブラウザ main | なし | なし | OffscreenCanvas transfer、入力イベントを SAB へ、PointerLock/Fullscreen、AudioContext/AudioWorklet 生成、制御メッセージ、性能オーバーレイ |
| Render Worker | JS GPU エグゼキュータ(+ 必要なら軽量 wasm コマンドデコード) | 原則なし(v1) | **OffscreenCanvas / GPUDevice / GPUQueue を所有、WebGPU コマンド発行・present** | 描画コマンドリング消費、GPU リソース生成/破棄、パイプライン生成(async)、submit、`getCurrentTexture()`、mapAsync 完了処理 |
| Game/Logic Worker | wasm thread 0 (main) | あり(常駐) | なし(GPU API 呼び出しは記録/proxy) | engine メインループ、server/client tick、Host_Init、QMS キュー生産、ゲーム状態・AI/物理 |
| Worker Pool (P 本) | 各 1 wasm pthread | あり(常駐) | なし(記録のみ) | MatQueue(描画コマンド記録)、GlobPool、BlobulatorJobs、SaveJob、AsyncFS pool、CreateSimpleThread 等 |
| AssetFS Worker | 既存 TS host | なし | なし | manifest/OPFS/ダウンロード優先度制御、SAB 同期 read 応答、共有 wasm メモリへの直接書き込み |
| AudioWorklet | audio render thread | なし | なし | SAB PCM リングの消費、最小限のミックス/コピー。`Atomics.wait` 不可 |
| Audio/Decode Worker(任意) | TS/Rust | 任意 | なし | SndMix 実行、画像/動画デコード、WebM/音声デコード |

**重要な選定(v1 方針)**:

- **GPU コマンドの発行は Render Worker の JS エグゼキュータに一本化する**。理由:
  1. WebGPU の `GPUDevice`/`GPUQueue`/`GPUBuffer` 等は作成された content timeline(Worker realm)に紐づき、**2026 年時点では他 Worker へ転送・共有できない**(§1.4)。GPU API を呼べるのは GPU を所有する Worker だけである。
  2. wasm の MatQueue スレッドは native では無限ループ+condvar 待機で走る。Worker 内で wasm pthread がブロッキング実行中は、その Worker の JS イベントループが回らない。`mapAsync`/`onSubmittedWorkDone`/`createRenderPipelineAsync` の Promise 解決にはイベントループが必要なので、**GPU 発行を JS エグゼキュータ側に置く**と非同期処理とデッドロックなしに両立する。
  3. したがって v1 では、lifted な描画スレッド(MatQueue)は **共有メモリへコマンドを記録するプロデューサ**、Render Worker が **GPU コマンドを発行するコンシューマ** とする。engine の「描画スレッド相当」のうち GPU 発行主体は Render Worker に固定される(DR-011 の意図を満たす)。MatQueue の wasm 実行体を Render Worker 内に置く案は、ブロッキング wasm pthread と WebGPU 非同期 Promise の同居が難しいため v1 では採らない(§1.4 の要検証/代替案参照)。
- D3D9→WebGPU shim は 2 層に分ける:
  - **Recorder**(lifted wasm / 非 Render Worker で実行): `IDirect3DDevice9` 等の COM 呼び出しを受け、検証済みハンドル表(共有メモリ内 ID)を管理し、描画コマンド/リソース生成コマンドを SAB コマンドリングへ記録する。GPU オブジェクトを直接触らない。能力問い合わせ(Caps/Format 等)は Render Worker が起動時に SAB へ書くキャッシュを読む。
  - **Executor**(Render Worker の JS): コマンドをデコードして WebGPU を呼ぶ。`CreateBuffer/CreateTexture/CreateRenderPipeline/CreateBindGroup/CommandEncoder/Submit` 等の同期 API はそのまま実行、`mapAsync` 等の非同期 API は Promise を保持して完了時に SAB に結果を書き futex wake する。
  - リソースハンドルは shared memory 上のテーブル ID。GPU オブジェクト参照(JS オブジェクト)は Render Worker 内の Map に閉じる。
- **v1 で Agent を跨ぐ GPU オブジェクト参照は存在しない**。GPU データ転送は共有 wasm メモリのオフセット+長さをコマンドに載せ、Render Worker が `new Uint8Array(memory.buffer, ptr, len)` のビューを `writeBuffer/writeTexture` に渡す(§4.2)。
- **代替案(将来/要検証)**: (a) MatQueue を Render Worker 内の wasm で実行し、フレーム境界で JS へ制御を返す協調スケジューラ方式(要: lifted ループの協調化)。(b) Render Worker が別 `GPUDevice` を作るのではなく、Game Worker 側で別 device を持つ案(リソース共有不可・二重検証で不利)。(c) SharedObjectTable/SharedStructs/WebGPU multi-worker 仕様が標準化・出荷されたら GPU オブジェクト共有へ移行(§1.4)。いずれも v1 の ABI を壊さず後から差し替え可能にする。

### 1.3 Source の `mat_queue_mode`(-1/0/1/2)と描画スレッドの実際の関係

V10 §3.4 の静的実測(661 Linux ELF, materialsystem.so):

- `mat_queue_mode` 既定 **`-1`**、説明文字列 "The queue/thread mode the material system should use: -1=default, 0=synchronous single thread, 1=queued single thread, 2=queued multithreaded"(materialsystem 0x118e64)。
- マルチコア判定は `GetCPUInformation`。`mat_queue_mode_force_allow` 既定 0。既定 -1 はマルチコアで QMS 有効("Queued Material System: ENABLED!" 0x118470)、シングルコアで無効("DISABLED!" 0x118494)。
- **`CreateNewThreadPool` は materialsystem に 1 箇所のみ**(0x46d49、関数 0x46d00)。params は **nThreads=1**、stackSize=0x40000 (256 KiB)、名前 `"MatQueue"`(0x117799)。**mode 2 でも MatQueue ワーカーは 1 本**であり、「queued multithreaded」は複数 MatQueue ワーカーではなく、キュー投入側(メインスレッド)と実行側(MatQueue 1 本)の並行性を指す。
- 呼び出し元は 3 箇所(0x49c5f, 0x4c1fa, 0x4cc5f)。`"ThreadExecuteQueuedContext"`(0x117919)等の vprof 文字列を持つ。
- engine 側にも `MATERIAL_SINGLE_THREADED` / `MATERIAL_QUEUED_SINGLE_THREADED` / `MATERIAL_QUEUED_THREADED` の列挙名テーブル(engine rodata 0x7492d0 付近)、`"Material system thread mode: %s"`(0x748e2d)、`"setting.mat_queue_mode"` / `"bink_mat_queue_mode"` がある。

**v1 の対応方針**:

| mode | native 意味 | v1 での Worker マッピング | 備考 |
|---:|---|---|---|
| `-1` | default(マルチコアで queued 有効) | **起動時に 2 へ解決**し、manifest/起動ログに記録。`GetCPUInformation` シムは論理 CPU 数を `navigator.hardwareConcurrency` から返す(最低 2)。 | 環境依存の自動切替を避け、性能優先で mode 2 固定。デバッグ時のみ上書き可 |
| `0` | 同期単一スレッド | Game/Logic Worker の shaderapi 呼び出しを **SAB 同期 RPC** で Render Worker へ転送(Render Worker が GPU 発行)。MatQueue スレッドなし。 | 呼び出し毎の往復コスト大。ブリングアップの CP では同一 Worker 内 GPU 直呼びの簡易経路も可(ただし v1 は Render Worker 分離) |
| `1` | queued single thread(キューに積み、同一スレッドで drain) | Game/Logic がコマンドをリングへ記録し、**フレーム末に Render Worker が drain 完了するまで待つ**(in-flight 1 フレーム)。MatQueue wasm スレッドは使わず、ゲームメインから記録、または専用スレッドがフレーム同期で記録。 | 「queued だが次フレームと並行しない」順序を維持 |
| `2` | queued multithreaded(main と MatQueue 1 本が並行) | **v1 既定**。Game/Logic Worker(main)が QMS キューへ投入、**MatQueue の wasm pthread 1 本**を Worker Pool の専用スロットで実行し、描画コマンドを SAB リングへ記録、Render Worker の JS エグゼキュータが非同期に消費・submit・present。in-flight フレームは 2 を上限とし、エンジン既存の EndFrame/フェンス同期を futex で写す。 | 性能優先の既定。MatQueue 1 本 + Render executor の 2 段構成。mode 2 の並列性は Game tick と MatQueue/render の重なり |

- **DR-011 の文言との対応(明示)**: DR-011 は「engine の描画スレッド相当を Render Worker に固定」と記す。本設計では、**GPU コマンドの発行主体(GPU submission/draw thread 相当)を Render Worker の JS エグゼキュータに固定**し、Source の MatQueue wasm pthread は描画コマンドの記録プロデューサとして Worker Pool の専用スロットに置く。MatQueue の wasm コード自体を Render Worker 内で走らせる案は、ブロッキング wasm pthread が同 Worker のイベントループを塞ぎ WebGPU の Promise が進まないため、v1 では採用しない(協調スケジューラ化または同期 WebGPU のみの実行は将来の要検証代替)。この解釈で DR-011 の性能意図(Game tick と描画を並行させ、GPU 発行を 1 Worker に固定し SAB キューで受ける)を満たす。
- **注意(静的検証済み / 動的 trace 未完、V11 §3)**: mode 2 でも **QMS を通らない shader API 呼び出しがゲームメインスレッド側に残る**ことを静的 xref で確認した。materialsystem の main スレッド専用 `CMaterialSystem::EndFrame` (0x4bba0) は `ThreadInMainThread` が偽なら即 return し、真の経路で `g_pShaderAPI`(0x18f59c) の vtable スロット 0x23c/0x300/0x354/0x350/0x2fc を直接呼び、`g_pShaderDevice`(0x18f594) のスロット 0x84 も直接呼ぶ。`CMatRenderContext`(即時、this+0x22f0 埋め込み) と `CMatQueuedRenderContext`(queue、this+0x2530/+0x27d0 の 2 面) の二重 vtable があり、即時側の多数のサンクは `g_pShaderAPI` へ直接 tail-jmp、queue 側は呼び出しノードを積むだけである。`CMaterialSystem::SwapBuffers` (0x45d70) は現在の render context の vtable +0x320 を呼び、即時側は `g_pShaderDevice` +0x28 (shaderapivk 0x56380)、queued 側は queue 投入になる。shaderapivk は `ThreadInMainThread` 8 箇所（非 main では `g_pShaderUtil` +0x90 に code 1〜7 を渡すフォールバック）と `GetCPUInformation` 2 箇所を持ち、Present/swapchain の SDL 実体は `CSDLMgr` vtable +0x34 (0x80e50、`SDL_GL_SwapWindow`/`SDL_GL_SetSwapInterval`) にある。engine は main ループから BeginFrame/EndFrame/SwapBuffers を呼び、`ThreadInMainThread` 8 箇所・`GetCPUInformation` 6 箇所を持ち、Bink は既定 `bink_mat_queue_mode=1` で mode 2 時は queue 側へ投入する（mat_queue_mode off 時は main 同期）。v1 は Recorder/同期 RPC の両方を用意する。**残る要検証**: 実際のフレームで到達する分岐、TLS に載る render context、Present の最終実行スレッド、同期ロックの競合/デッドロックはネイティブ 32-bit 実行環境が無いため、Web trace フックまたは lifted wasm 計測で確認する（V11 §3.6）。
- mode 2 の QMS 有効化のため、起動時に `mat_queue_mode=2`(および必要なら `mat_queue_priority` 既定 1)を明示設定する。`mat_queue_mode_force_allow` はマルチコア報告なら通常不要。`ThreadInMainThread()` は mode 2 の分岐でも参照される: materialsystem のヘルパー 0x42a30/0x44b10 は mode==2 のとき保存済み MatQueue スレッド ID(ThreadGetCurrentId)と比較し、shaderapivk は 8 箇所で非 main 時に `g_pShaderUtil` フォールバックへ分岐し、engine は 8 箇所(コンソール/loadscreen assert 等)で main スレッド判定を行う。後述の per-thread TLS/ID で main/MatQueue/その他を正しく返す。

### 1.4 WebGPU / OffscreenCanvas の Worker 跨ぎ制約(2026 年時点)

**OS/ブラウザ仕様の確認結果**:

1. **OffscreenCanvas は Worker へ transfer 可能**: main の `<canvas>` で `transferControlToOffscreen()` し、`postMessage(offscreen, [offscreen])` で **単一 Worker が所有**する。所有 Worker 内で `getContext('webgpu')` を呼び、`GPUCanvasContext.configure({device, format, ...})` する。Canvas のピクセルは main を経由しない(DR-004)。transfer list に含めないと `DataCloneError`(V12 で Chrome 148 確認)。
2. **WebGPU オブジェクトは Worker(realm/agent)を跨いで共有できない(2026 年 11 月時点)**:
   - W3C WebGPU Candidate Recommendation Draft (2026-11-16) は、WebGPU interface を「作成された content timeline で使う」と規定し、multi-agent/device 共有は **`POSTV1(multithreading)` の tentative コメント**扱い(device を複数 agent で共有できるのは将来構想)。`GPUDevice`/`GPUQueue`/`GPUBuffer`/`GPUTexture` 等を `postMessage` で別 Worker に渡す仕様は未確定。
   - gpuweb issue #354 "Create a proposal for multi-worker" は 2019 年作成・**2026-07-22 時点でも open**。issue #4244 での議論でも「現状 WebGPU オブジェクトは postMessage できない」「SharedObjectTable / SharedStructs 等の shared JS object 提案待ち」とされる。
   - 仕様で Serializable と明記されているのは `GPUCompilationInfo`/`GPUPipelineError` 等の一部エラー情報のみで、GPU リソース/Device は対象外。
   - `SharedResource` / `SharedObjectTable` / `SharedStruct` / shared-everything-threads は 2026 年時点で実用標準(全対象ブラウザのベースライン)ではない(Explainer では共有オブジェクト/共有テーブル構想が言及されるが、GPUDevice/GPUQueue を共有する API は未出荷)。v1 はこれらに依存しない。
   - **帰結**: **GPU を使用する Worker は自ら `navigator.gpu.requestAdapter()` → `requestDevice()` する**。v1 は GPU を使用する Worker を **Render Worker 1 本だけ**にし、他 Worker は SAB 共有メモリ上のコマンド/データのみで協調する。別 Worker で別 GPUDevice を作ることは可能だが、GPU リソースは device 間で共有できないためデータは SAB 経由コピーになる(採用しない)。V12 では Chrome 148 Linux の Worker で `GPUDevice`/`GPUQueue`/`GPUBuffer`/`GPUTexture`/`GPUCanvasContext`/`GPUShaderModule`/`GPURenderPipeline`/`GPUAdapter` の `structuredClone`/`postMessage` がすべて `DataCloneError` になることを確認。V12 追加検証では Firefox Nightly 139.0a1 でも同じくすべて `DataCloneError` を確認。
3. **SAB ビューを直接 WebGPU に渡せる(実装差あり)**: `GPUQueue.writeBuffer` / `writeTexture` の引数は `AllowSharedBufferSource` と定義されており、`SharedArrayBuffer` を参照する `ArrayBufferView` を直接渡せる。JS 境界の参照渡しであり、ブラウザ内部のステージングコピーは残るが、アプリ側コピーなし(DR-006 の「wasm linear memory 直結 API はなく writeBuffer/writeTexture が最小」と整合)。V12 で Chrome 148 Linux の Worker の `writeBuffer`/`writeTexture` に SAB ビューを渡し、readback 一致を確認(内部コピー量/性能は未計測)。**ただし Firefox Nightly 139.0a1 では SAB ビューを渡すと `TypeError: ... ArrayBufferView branch ... can't be a SharedArrayBuffer or an ArrayBufferView backed by a SharedArrayBuffer` で拒否された**。仕様上は許可でも実装差があるため、v1 は起動時に機能検出し、非対応ブラウザでは非 shared バッファへのコピー経路にフォールバックする(SAB ビュー直接渡しは Chrome 系の最適化とする)。
4. **非同期 API とスレッドの関係**: `GPUBuffer.mapAsync`、`GPUQueue.onSubmittedWorkDone` は Promise。`mapAsync` は「呼び出した agent の content timeline」に紐づき、`getMappedRange()` はその agent でしか呼べない(仕様の POSTV1 コメントの想定)。v1 は Render Worker のみがこれらを呼ぶ。マップ結果は Render Worker が SAB にコピーし futex wake で他ワーカーへ渡す。D3D9 の同期 Lock/Readback は「要求→非同期 readback→完了通知」のキューにし、レンダースレッドのイベントループを止めない。必要な場合の同期待ちは呼び出し元 Worker が `Atomics.wait` で待つ(呼び出し元が Render Worker の場合は待たずに次フレームへ回す設計)。V12 で Worker 内の `createRenderPipelineAsync`/`mapAsync`/`onSubmittedWorkDone` が Promise 解決することを確認(同 Worker で wasm がブロッキング実行中の条件は未検証)。
5. **ブラウザ対応(2026 年 12 月時点の調査結果、実機検証は要 Gate)**:
   - WebGPU は Chrome/Edge、Firefox 141+(Windows/Apple Silicon macOS 中心。Linux は 2026 年時点でも Nightly/設定依存で、V12 追加検証では Nightly 139.0a1 で動作確認)、Safari 26+ で主要ブラウザに搭載。([web.dev](https://web.dev/blog/webgpu-supported-major-browsers))
   - `OffscreenCanvas.getContext('webgpu')`: Chrome/Edge は対応済み、Safari は 26.0+ で supported(caniuse)。Firefox は 2026 年時点で「flag 付き/限定的」の報告があり、リリース版 Linux では Nightly 以外 WebGPU が ForceDisable だが、**V12 追加検証で Nightly 139.0a1 の Worker 内 WebGPU + OffscreenCanvas が動作することを確認**(§1.4 次項)。([caniuse](https://caniuse.com/mdn-api_offscreencanvas_getcontext_webgpu_context))
   - V12 実測(Chrome 148.0.7778.96 Linux headless + SwiftShader): Worker 内 `navigator.gpu`/`requestAdapter`/`requestDevice`、OffscreenCanvas transfer 後の `getContext('webgpu')`/`configure`、簡易描画+readback+present が動作。
   - **V12 追加検証(Firefox Nightly 139.0a1, Linux x64 headless, Mesa lavapipe/llvmpipe, agent-browser `--cdp` 経由)**: Worker 内 `navigator.gpu`/`requestAdapter`/`requestDevice`、OffscreenCanvas `getContext('webgpu')`/`configure`、`createRenderPipelineAsync`/`mapAsync`/`onSubmittedWorkDone`、描画+readback+present API が動作。ただし `adapter.info` は vendor/architecture/device/description がすべて空文字列、`isFallbackAdapter: true`、features は 8 項目(Chrome SwiftShader の 18 項目と差)、`preferredFormat` は `bgra8unorm`(Chrome は `rgba8unorm`)。`Atomics.waitAsync` は Firefox 139 では undefined。Firefox 140.0/140.0b1(非 Nightly)は Linux では WebGPU が ForceDisable(`WEBGPU_DISABLE_RELEASE_OR_NON_WINDOWS_EARLY_BETA`)。現行 Firefox 162 は CDP が廃止され agent-browser 0.36.0 では未計測。Safari は Linux 版がなく、agent-browser の Safari は iOS provider(macOS+Xcode)のみ。
   - **V12 追加検証(Chrome の Vulkan ICD 切替)**: この環境は WSL2 の `vgem` 仮想 DRM のみで物理 GPU なし。`--use-vulkan=native --use-webgpu-adapter=default` + `VK_ICD_FILENAMES=lvp_icd.json` でも WebGL/ANGLE は llvmpipe になるが、WebGPU adapter.info は `google/swiftshader` のまま。Chrome は llvmpipe を外部テクスチャ非対応(Dawn `SupportsExternalImages()`、llvmpipe に `VK_KHR_external_semaphore_fd` なし)として弾き SwiftShader にフォールバックする。intel/radeon ICD は実機なしで初期化不可。Firefox Nightly 139 は lvp を WebGPU のフォールバックアダプタとして採用できた。物理 GPU 経路は未検証のまま。
   - 既知バグ: Chrome で Worker 所有 OffscreenCanvas のリサイズ中にデバイスを失う報告(issue 557281760)。リサイズはフレーム完了/fence を待って行うか、再作成経路を実装する。V12 の Chrome 148.0.7778.96 Linux headless + SwiftShader では 50 回のリサイズ(再 configure あり/なし/未完了 submit 中)で再現せず、device lost・validation error・サイズ不一致は 0。V12 追加検証の Firefox Nightly 139.0a1 でも同じ 50 回で再現せず(実 GPU/他 OS では未検証なので対策は維持)。
   - present の可視確認(V12 追加検証): Chrome 148 は SwiftShader 明示 args(`--disable-vulkan-surface` なし)では headless/headed(Xvfb)とも描画可、`--webgpu` プリセットは headless で背景色・headed(Xvfb)で描画可。lvp native の混成構成(ANGLE llvmpipe + WebGPU SwiftShader)は headless/headed とも GPU canvas が白になった。実ディスプレイ/実 GPU での挙動は未検証。
   - サポート外ブラウザ向けのフォールバック(WebGL2 / 2D)は Render Worker 内で選択可能にするが、WebGPU を v1 の主経路とする。Firefox は Nightly 139 で Worker WebGPU 動作を確認したが、リリース版 Linux の WebGPU は Nightly/設定依存で、SAB ビュー writeBuffer 非対応・adapter.info 差もあるため、**対応バージョンと起動時機能検出/コピー fallback を明記**する。

### 1.5 フレームのデータフロー(mode 2、v1 既定)

```
Game/Logic Worker (wasm main)                Worker Pool [MatQueue slot] (wasm pthread)
  ├─ server/client tick                         ├─ QMS キューから job 取得 (futex)
  ├─ QMS へ QueueJob (SAB futex wake) ─────────>│
  │                                              ├─ materialsystem / shaderapi 実行
  │                                              ├─ D3D9 shim Recorder: コマンドを
  │                                              │   GPU command ring に記録(共有メモリ参照)
  │                                              └─ 完了/同期を futex で通知
  └─ EndFrame 同期 (in-flight<=2)                Render Worker (GPU owner, JS executor)
                                                  ├─ GPU command ring を acquire-load で消費
                                                  ├─ リソース生成/CommandEncoder/Submit
                                                  ├─ GPUCanvasContext.getCurrentTexture() → present
                                                  ├─ mapAsync/onSubmittedWorkDone を処理
                                                  └─ 完了を SAB に書き futex wake
```

- 頂点/インデックス/テクスチャのソースデータは共有 wasm メモリ上に存在し、コマンドには `(ptr, len)` を載せる。Render Worker は `writeBuffer/writeTexture` に SAB ビューを渡す(起動時に `AllowSharedBufferSource` 対応を機能検出し、Firefox 等の未対応実装では非 shared バッファへコピーして渡す。§1.4)。
- フレーム完了通知は二重バッファの fence/ack カウンタで同期し、Game/Logic が資源を再利用する前に Render Worker の消費完了を SAB の frame generation で確認する。デッドロック回避のため、**Render Worker は Game/Logic の futex を待ってから GPU を処理する順序にしない**(Render Worker は常にコマンドリングを独立に drain し、同期 RPC は一方向キュー+完了フラグ)。
- mode 0/1 は同リングを同期フラッシュ境界で使う(§1.3 表)。

---

## 2. wasm threads 基盤

### 2.1 共有メモリとモジュール共有

- **単一 Memory を import**: lifted モジュールは memory を定義せず `(import "env" "memory" (memory MIN MAX shared))` で import する(wasm threads の標準形。共有 memory は **maximum 指定が必須**)。期限付き: `emit_module` は現在 `memory 0` を定義・export している(`lifter/crates/lifter-core/src/wasm.rs:1636-1653`)。shared 化のため ImportSection へ移す。
- **Memory は 1 回だけ生成**: オーケストレータ(ブート用 Worker または main の制御コード)が `new WebAssembly.Memory({initial, maximum, shared:true})` を 1 つ生成し、全 Worker へ `postMessage(memory)` で共有する(shared `WebAssembly.Memory` は structured clone 可能。SAB が同じ backing store を共有する。非 shared Memory の clone は不可)。各 Worker は importObject の `env.memory` に同じ Memory を渡して instantiate する。
- **コンパイル共有**: `WebAssembly.compile(bytes)`(または R2 から `compileStreaming`)を **ローダー/ブート Worker で 1 回だけ**行い、得た `WebAssembly.Module` を `postMessage` で全 Worker に配る。`WebAssembly.Module` は clone 可能でコンパイル済みコードを共有し、各 Worker は `new WebAssembly.Instance(module, imports)` するだけになる。N Worker 分の再コンパイルを避け、起動時間とメモリを削減する。
- **インスタンス globals = スレッドの x86 状態**: 現 lifter は EAX..EDI/EFLAGS/XMM0..7 を wasm mutable globals に持つ(`lifter/DESIGN.md` Scope / `wasm.rs:1641-1647`)。wasm globals は **インスタンスごと**なので、Worker(= pthread)ごとに別インスタンスを作ることで x86 レジスタファイルが自然にスレッドローカルになる。スタックは共有メモリ上に割り当て、スレッド開始時に x86 ESP をそのスタックへ設定する。
- **単一モジュール/モジュール集合**: v1 は全 lifted .so を 1 つの wasm モジュール(または関数 index/import 対応が全 Worker で同一のモジュール集合)としてロードする。クロスモジュールの関数ポインタ/vtable/間接コールは共有メモリ上の x86 仮想アドレスとして解決し、全インスタンスで同一のアドレス→関数ディスパッチ表を使う。wasm の funcref table はインスタンスごとに存在するため、**C 側メモリに wasm table index を直接保存せず x86 仮想アドレス経由に統一**する(複数モジュール構成でも互換)。
- **メモリイメージの once 初期化**: 現 `wasm.rs:1833-1835` は `loaded.memory_image`(ELF イメージ+リロケーション済み)を **active data segment** として丸ごと埋め込む。共有 Memory を import した複数インスタンスで active data があると、**Worker が instantiate するたびに同じ data segment が共有メモリへ再適用される**(起動後に初期化済みの可変データを壊す)うえ、巨大な wasm data セクションの再コピーが起きる。対策:
  - **データは host が一度だけ初期化**: 初期メモリイメージを別ファイル(例 `wasm/<mod>.mem`、または圧縮チャンク)として配信し、ブート Worker が initial Memory へ一度だけ書き込む。モジュール側はデータを持たない(小さい TLS テンプレート等のみ passive segment)。
  - もし passive data をモジュールに残すなら、共有メモリ上の `init_flag`(i32 atomic)を `i32.atomic.rmw.cmpxchg` で獲得した 1 スレッドだけが `memory.init` を実行し、他スレッドは初期化完了を futex で待つ。**active data segment は使わない**。
  - 起動順序: Memory 生成 → host がメモリイメージ/リロケーション済みデータを一度書き込む → Module compile → 各 Worker が instantiate → thread 0 が constructors(`.init_array`、TLS 初期化)を実行。mem サイズはこの時点で必要な最大(静的データ + TLS + 全スレッドスタック + 予約ヒープ)を確保し、起動後は `memory.grow` を原則起こさない。

### 2.2 Worker プールとスレッドライフサイクル

- **プール構成**: 起動時に P 本の dedicated Worker を並列 spawn し、同一 `WebAssembly.Module` + 同一 shared Memory で instantiate、TLS 初期化と idle ループ(`Atomics.wait` on SAB job queue)まで済ませて **warm** にする。
- **必要スレッド数の見積り(V10 実測ベース)**:
  - GlobPool: auto = CPU 数 - 1、上限 3(libvstdlib 0x1fed0、"Defaulting to limit of 3 worker threads..." 0x45d48)。既定で最大 3。
  - MatQueue: 1(専用プールスロット)。BlobulatorJobs: 3 または 4(client 0x104407c/0x104a87e/0x104fe84、`r_paintblob_max_number_of_threads` 既定 4)。SaveJob: 1。AsyncFS pool: auto 上限 3(`filesystem_stdio` 0x4638b、`-noasync` なし時)。
  - これらを合算すると最大 3+1+4+1+3 = **12 本**。加えて Game/Logic Worker(main 1)で wasm スレッドは最大 13。Debug Input はスタブ、SndMix は Audio Worker/ホスト音声、Bink/Miles/DXVK は置換で追加しない。
  - **P の既定値は manifest/config で定数化**し、`navigator.hardwareConcurrency` とメモリ実測から調整する。候補: `P = min(max(ceil(hc * 1.5), 6), 12)` ではなく、**同時生存スレッド数(上記 12)を上限に、実際に起動したプール本数分だけ Worker を割り当てる遅延 spawn でも良いが、v1 性能優先で frame-critical な MatQueue/Blobulator/GlobPool 分は事前ウォーム**する。AsyncFS は `GetCPUInformation` シムで auto 上限を 1〜2 に絞るか、-noasync 検証と組み合わせて調整(要計測)。ワーカー過剰は各 Worker の JS/isolate メモリを増やすため、Gate で P とメモリを計測して確定する。
  - Worker 1 本は **1 度に 1 本の wasm pthread しか実行できない**(Worker の JS スレッド = wasm スレッド)。pthread が `atomic.wait` でブロック中も Worker を占有するため、プールは「同時に生存する pthread 数」を収容する必要がある。終了した pthread の Worker は idle ループへ戻り再利用する。
- **スレッド制御ブロック(共有メモリ)**:
  ```
  struct ThreadDesc {          // 例: 128B（i32/u32 フィールド 16 個 = 64B + padding 64B）、キャッシュライン整合
    tid: i32; state: i32;       // FREE/RESERVED/STARTING/RUNNING/EXITED/JOINED
    entry_addr: u32; arg: u32;  // x86 仮想アドレス / i386 cdecl 引数
    stack_base: u32; stack_size: u32; stack_top: u32;
    tls_block: u32; tls_size: u32;
    fs_base: u32; gs_base: u32; // 必要なら wasm globals へロード
    detach: i32; exited: i32; result: i32;
    join_futex: i32; name_ptr: u32; // デバッグ名
    /* padding to cache line */
  }
  ```
- **ABI(既存 lifter の import 規約に合わせる)**: 現 lifter は未定義関数シンボルを `env.<symbol>(param i32 esp) (result i32 eax)` として import し、cdecl 引数は `esp+4..` に置く(`lifter/DESIGN.md` External functions / `wasm.rs:1623-1627`)。新規の pthread/TLS/futex シムも **同じ `(esp)->eax` cdecl スタブ ABI** を貫く。実際のロジックは Rust/C 製 `runtime-threads.wasm`(またはホスト TS)に置き、lifted コードの import をそこへ結合する。

| プリミティブ | ABI(wasm import 名 / 意味) | 実装先 |
|---|---|---|
| `pthread_create` / `CreateSimpleThread` / `CThread::Start` | `env.pthread_create(esp)->eax`: `thread_ptr, attr_ptr, start_routine(i32 x86 addr), arg` を読む。空き ThreadDesc を atomic CAS で獲得し、stack/tls を割当、プール job queue に enqueue → `Atomics.notify`。実際の新スレッド開始は Worker 側 | runtime wasm + host enqueue |
| `pthread_join` / `ThreadJoin` | `env.pthread_join(esp)->eax`: `tid, retval_ptr`。完了まで join_futex で `memory.atomic.wait32`、終了値を書く。detach 済みなら待たない | runtime wasm |
| `pthread_detach` | `env.pthread_detach(esp)->eax`: `detach=1`(既に exited なら即回収) | runtime wasm |
| `pthread_self` / `ThreadGetCurrentId` | libtier0 の `ThreadGetCurrentId` は `pthread_self@PLT` への jmp。各 Worker で一意・安定な ID を返し、`ThreadInMainThread` が比較する main thread ID(0x5db00)と整合させる(0 予約) | runtime wasm |
| `pthread_exit` / スレッド復帰 | `start_routine` の ret で trampoline へ戻り、`state=EXITED`、`join_futex` notify、Worker の JS idle ループへ復帰 | runtime wasm + host trampoline |
| `__futex_wait32` / `__futex_wait64` | `(addr, expected, timeout_ns_lo, timeout_ns_hi)->0/1/2`。wasm `memory.atomic.wait32/64` を実行(共有メモリ必須)。timeout は `i64` ns(-1 無限)。**自然アラインメント必須**(misaligned は trap) | runtime wasm |
| `__futex_wake` | `(addr, count)->notified`。wasm `memory.atomic.notify` | runtime wasm |
| `___tls_get_addr`(設計上の一般名は `__tls_get_addr`) | `(Ti_ptr)->addr`。実バイナリのシンボル名は先頭 3 アンダースコアの `___tls_get_addr` (GLIBC_2.3)。固定静的 TLS レイアウトから `thread_tls_base[module_id] + offset` を返す。DTV は起動時固定モジュールセットなら不要 | runtime wasm |
| `__host_thread_enqueue` | プール Worker を起こす。共有 SAB job queue の head/tail を更新して `Atomics.notify`。ホットパスで JS import を避けるため、worker 起動自体は起動時 or 必要時のみ | host(TS) |
| 既存 GLibc pthread_* / sem_* / pthread_key_* / once | 対応する runtime export へリンク(lifted の import stub を解決)。`CThreadEvent`/`CThreadMutex`/`CThreadRWLock` は libtier0 内実装が pthread_cond/mutex を呼ぶため、下位 futex が正しければ動く | runtime wasm |

- **スタック割当(V13 で全 39 .so の UND/relocation を再確認)**: V10 実測の要求サイズ — libtier0 `CThread::Start` は最小 0x100000 (1 MiB)(0x171ed-0x17200)、MatQueue 0x40000 (256 KiB)、Blobulator 0x8000 (32 KiB)。V13: `pthread_attr_setstacksize` の実呼び出しは libtier0/libsteam(最小 1 MiB に clamp)、engine/valve_avi の Bink/RAD(0x8000/0x14000)、libMiles(0x4000/0x14000)、crashhandler は UND のみで relocation なし。`pthread_attr_setdetachstate` は全 39 本で UND 0 件。CP1 は i386 glibc ABI の `pthread_attr_t`(36 B)を定義し `pthread_attr_*` を export、`pthread_create` が stacksize を `[16 KiB, host max_stack_size]` に clamp して ThreadDesc に適用し detachstate も反映する。CThread::Start の 1 MiB clamp 後要求、MatQueue 256 KiB / Blobulator 32 KiB の生要求、Miles/Bink 16/80 KiB をテストで確認。`guardsize`/`stackaddr` は記録のみで物理 guard は固定 4 KiB、attr=NULL は host default。高-water 計測は残課題。共有メモリ内の予約プールから best-fit で割り当て、guard region(最低 4 KiB)を前後に置く。wasm メモリには per-thread の MPU/guard page がないため、スタックオーバーフローは隣接領域を破壊し得る。v1 は (a) 必要スタックサイズを属性/既知スレッド名で切替、(b) デバッグビルドでは関数先頭/ディスパッチャで ESP の上下限チェック(fast path は減算比較 1 命令)を入れ、(c) スタックは使用量実測で縮小する。
- **スレッド名**: libtier0 の `ThreadSetDebugName` は Linux 版で `ret`(V10 §3.1)なので名前は基本失われるが、`CThread::SetName` はオブジェクトに保存される。シムで ThreadDesc に名前を記録し、Worker のデバッグラベル/性能計測へ反映する。

### 2.3 TLS レイアウト(%fs / %gs)と TLS リロケーション

- **実測(V02/V10 + V11 再計測)**: PT_TLS セグメントは **30/39 .so** に存在(memsz 4〜28 バイト、全 30 本で `p_align=4`、実体 `.tdata` は libmimalloc の 4 バイトのみで値は `0x00021300`)。TLS リロケーションは全 39 本で **56 件**: `R_386_TLS_DTPMOD32`(35) 51 件 + `R_386_TLS_DTPOFF32`(36) 5 件のみで、TPOFF/IE/GOTIE/LE/GD/LDM 型のリロケーションは 0 件(全モジュールが general-dynamic)。`___tls_get_addr`(GLIBC_2.3) は 30/30 の PT_TLS モジュールが参照(PC32 直接呼び出し 373 件 + PLT JUMP_SLOT 26 件)。設計書/V10 の「engine 45、client 71、server 37、libtier0 25」は TLS リロケーションと `___tls_get_addr` 参照の合算値(engine 5+40、client 5+66、server 5+32、libtier0 5+19+1)。一方 `%fs/%gs` セグメント参照は libsteam_api(104)、puzzlemaker_dll(300)、libmimalloc(11) 計 415 箇所で、**すべて `%gs`(`%fs` は 0)**、engine/client/server は 0。内訳は libsteam_api/puzzlemaker_dll がすべて `gs:[0x14]`(i386 glibc の stack canary; mov/xor と `__stack_chk_fail`)、libmimalloc がすべて `gs:[0]`(TCB self pointer/スレッド一意 ID)である。libtier0 は STT_TLS `g_nThreadID`(offset 8)を定義し、engine/client/server 等の GD TLS `tls_index` から参照される。`ThreadGetCurrentId` (0x16e10) は `pthread_self@PLT` への 5 バイト jmp、`ThreadInMainThread` (0x16e70) は `pthread_self()` と main thread ID(0x5db00) を比較する。libmimalloc は **GD TLS 3 変数(`.tdata` 4B sentinel + `.tbss` 12B、`___tls_get_addr` 呼び出し)による per-thread heap と pthread_key 1 本(destructor 0x8e90、setspecific 5 箇所)の併用**であり、pthread_key は主にスレッド終了処理用。
- **レイアウト(v1 固定静的 TLS)**: i386 Linux は TLS variant II(TLS ブロックが TCB の負オフセット側)。`tp = gs_base` は TCB 先頭を指し、`%gs:0` は **[gs_base+0] に格納された TCB self/thread ID ワード**を読む(segment base そのものではない)。v1 は全モジュールを事前ロードする固定セットなので、起動時に **モジュールごとの TLS オフセットを静的に確定**する(libc/リンカの動的 TLS を使わない)。
  ```
  1 スレッドの TLS 領域(共有メモリ内。バイナリの p_align は全モジュール 4B、レイアウトは 4B 以上/任意で 16B に揃えてよい):
    [ module K .tbss/.tdata ... ][ module 1 ... ][ ... ][ TCB ][ DTV? ]
                                                   ^ tp (gs_base)
    module の static offset は tp からの負オフセットとして固定。
  ```
  各スレッドの TCB には少なくとも **offset 0 に self/thread ID(tp または一意値)、offset 0x14 に stack canary(実測 `%gs:0x14` 参照用)** を置き、さらにエラーノ、tid 等を配置する。`.tdata` の初期値(libmimalloc は 4B、リトルエンディアンで `0x00021300`)はスレッド生成時にコピーし、`.tbss` は 0 クリアする(テンプレートは共有メモリの read-only 領域に保持)。`%gs:disp` 参照(415 命令、すべて `gs:[0]` または `gs:[0x14]`)は **`gs_base` wasm global(インスタンスごと) + disp** へ lower する。`%fs` は全 39 本で 0 参照だが、`fs_base` global を将来用に export してもよい。
- **TLS リロケーション(実測に基づく)**: `reloc.rs` / `elf.rs` を拡張し、PT_TLS を解析して `.tdata` 初期バイトと `.tbss` サイズを保持する。実測 39 本で存在する TLS リロケーションは **`R_386_TLS_DTPMOD32`(35) 51 件 + `R_386_TLS_DTPOFF32`(36) 5 件のみ**（全モジュール GD、`TPOFF/IE/GOTIE/LE/GD/LDM` 型リロケーションは 0 件）。したがって:
  - **`R_386_TLS_DTPMOD32` (35)**: GOT 上の 8B `tls_index` の第 1 ワードにモジュール ID を書く。51 件のうち 46 件は DTPOFF32 を伴わず、第 2 ワードにファイル上の静的な TLS オフセットが既に入っている（値 0/4/8/12/24）ので、**第 2 ワードを上書きしない**。残り 5 件は外部 `g_nThreadID`(STT_TLS、libtier0 定義 offset 8)用に次項の DTPOFF32 と対になる。
  - **`R_386_TLS_DTPOFF32` (36)**: 5 件すべて `g_nThreadID` 対象。GOT の第 2 ワードにシンボル解決結果（libtier0 なら TLS offset 8）+ addend を書く。
  - コードはすべて general-dynamic (`___tls_get_addr`、シンボル名は先頭 3 アンダースコア) を呼び、引数 EAX が `{module_id, offset}` の `tls_index` を指す。runtime はモジュール ID からそのスレッドの TLS ブロック先頭を引き、+offset を返す（固定事前ロードなら DTV は不要）。動的 `dlopen` は v1 では行わず、モジュール ID は loader が固定割当。必要なら loader の DTV テーブル拡張点を残す。
  - **将来/任意**: 標準番号は TPOFF=14, IE=15, GOTIE=16, LE=17, GD=18, LDM=19, DTPMOD32=35, DTPOFF32=36, TPOFF32=37。本 39 本には 14〜19/37 のリロケーションは存在しないが、lifter/loader の互換性のため未対応タイプは `LoadedImage::unresolved` に明示し、不明タイプは trap ではなくリスト化して Gate で 0 件を確認する。
- **スレッド生成時の初期化**: `pthread_create` は `tls_block` を割当 → テンプレートを memcpy → TCB 設定(offset 0 の self/ID、offset 0x14 の canary を含む) → 新 Worker で `gs_base`/`fs_base` global に値をセット → `__thread_trampoline` が entry を呼ぶ。TLS 初期化と C++ 初期化ガードは `__cxa_guard_acquire/release/abort`(import 多数)・`pthread_once`(client/server 各 292 リロケーション、他は 1)・`__pthread_key_create` を atomic/futex で全スレッド安全にする。実測 39 本に `__tls_init`/`__tls_guard`/`__cxa_thread_atexit` は存在しない。libsteam_api は独自の `__cxa_guard_*` を `lock cmpxchg` + `syscall(SYS_futex=0xf0)` で実装しているため、syscall futex シムまたはガード差し替えが必要。
- **性能上の注意**: 実バイナリのモジュール TLS アクセスは全件が general-dynamic (`___tls_get_addr`) であり、TPOFF/IE 型のコード列は存在しない。v1 はまず `___tls_get_addr` を固定レイアウトの `thread_tls_base[module_id] + offset` で正しく実装し、ホットパス最適化として lift 時/リンカで `___tls_get_addr` 呼び出しを `gs_base + 定数` へ畳むのは後段の任意最適化とする。`%gs` lowering 自体は TCB 参照 (`gs:[0]`/`gs:[0x14]`) 415 命令のみ。mimalloc の pthread_key は key 生成 1・setspecific 5 の終了処理用で、per-thread heap は GD TLS 側にあり、key 参照はスレッドごとの配列(TLS 内ポインタ)で O(1) にする。
- **検証状況(V11)**: TLS リロケーション種別の完全内訳（35 DTPMOD32 51、36 DTPOFF32 5、他 0）と、`%gs` 実命令列（`gs:[0]` 11、`gs:[0x14]` 404、`%fs` 0）および TCB 要件（offset 0 self/ID、offset 0x14 canary）を全 39 本で確認済み。残る要検証は、固定事前ロード静的レイアウト上での `___tls_get_addr`/TLS テンプレート/ガード実装の実行時疎通（2 スレッド以上の TLS 分離を含む Phase 1 spike）である。

### 2.4 futex と pthread 同期プリミティブ

- **実装場所**: ホットな `lock` 命令(9,391 箇所、実測内訳は V11 参照)は lifted コード内の wasm atomic に直接 lower する。`pthread_mutex_lock/unlock`、`pthread_cond_wait/signal/broadcast`、`pthread_rwlock_*`、`sem_wait/post`、`pthread_once`、`pthread_key_*`、`CThreadEvent` 等の libc 呼び出しは、**wasm 製の小さい runtime-threads モジュール**に実装し、JS import 経由の往復を避ける。wasm の `memory.atomic.wait32/64` と `memory.atomic.notify` を直接発行できるため、lock/futex は Worker の JavaScript に戻らずとも待機・起床できる。
- **futex の前提**: `memory.atomic.wait` は (a) shared memory 必須、(b) **自然アラインメント必須(ずれると trap)**、(c) 戻り値 0=ok / 1=not-equal / 2=timed-out、(d) 16 進/32-bit 語。タイムアウトは i64 ns。JS の `Atomics.wait` は Worker では使えるが main thread と AudioWorklet では同期不可(§2.6)。wasm runtime は Worker 内で動くので制約なし。
- **ミューテックス(2 状態 or 3 状態 futex)**:
  - 0=unlocked, 1=locked uncontended, 2=locked contended。lock は `i32.atomic.rmw.cmpxchg(0→1)`、競合時は 1→2 にして `memory.atomic.wait32(addr, 2, timeout)`。unlock は `atomic.rmw.xchg(0)` し、旧値が 2 なら `memory.atomic.notify(addr, 1)`。
  - CThreadMutex/CThreadFastMutex の再帰/エラー検査、owner tid 記録、`pthread_mutex_trylock`/`timedlock` を同じ語に拡張する(状態語+wake 語を別 32-bit に分けると偽共有/ABA を減らせる)。スピンは短時間(例: 数十〜数百回)だけ行い、その後は park(コア消費を抑える)。 V13: 全 39 .so 中 27 本が `pthread_mutexattr_settype` を import し、全 223 call site で type=1 (`PTHREAD_MUTEX_RECURSIVE`) を使用(libtier0 `CThread::CThread()` 0x17eb0/0x17ed2 等)。CP1 runtime-threads に recursive/errorcheck mutex(attr type/owner/recursion、cond_wait の recursion 保存・復元)、`pthread_mutexattr_gettype`、`pthread_mutex_timedlock` を実装し Node/ブラウザ双方で検証済み。
- **condvar**: ミューテックスと組で使う標準プロトコル — condvar に待機者カウンタ+sequence を置き、mutex 保護下で enqueue(seq 読み取り)→ mutex unlock → `atomic.wait32(seq, old, timeout)` → wake 時に mutex lock 再取得。broadcast は seq を atomic add し、待機者全員に `atomic.notify(seq, waiter_count)`。**lost wakeup を避けるため必ず seq チェックと enqueue をロック内で行う**。`pthread_cond_timedwait` は絶対時刻から ns へ変換する。V13 実測: `pthread_condattr_setclock/init/destroy` は全 39 本で UND 0 件、`pthread_cond_timedwait` は libtier0 `CThreadSyncObject::Wait`(0x17097、`gettimeofday` で絶対時刻生成)と libsteam(PLT 0x1dae4 経由 0x25707e/0x257360)のみ(crashhandler は UND のみ)で、**全 condvar は既定 CLOCK_REALTIME**。CP1 は condattr(clock_id 0=REALTIME/1=MONOTONIC を `P2wCond` に保存)と `clock_gettime` を実装し、Source の全 condvar 既定 CLOCK_REALTIME と整合。`clock_gettime(CLOCK_MONOTONIC)` は libmimalloc(7)/libdxvk_d3d9(1)/crashhandler(3)/libsteam(1)の直接呼び出しに存在するが runtime export で id 0/1/2/3 を処理(host shim fallback もあり)。
- **rwlock**: 32-bit 状態語(reader count + writer bit)を CAS で更新。writer 待機は別語+condvar/futex、reader 優先/書込み優先は Source の `CThreadRWLock` の既存動作に合わせる(読取り再帰/ライター飢餓の検証が必要)。`CThreadSpinRWLock` は spin→park のハイブリッド。
- **sem**: カウンタ(i32)+ `atomic.wait32(0, timeout)`。`sem_post` は atomic add(1)し notify 1。`sem_init` の pshared は共有メモリ常時なので無視可。
- **pthread_once / pthread_key / TLS destructors**: once は atomic state(0/1/2) + futex wait。key は共有テーブル(最大 key 数)とプロセス全体の key 生成ロック、値は per-thread 配列(TLS 内)。スレッド終了時に destructor を逆順実行(例外/終了経路も同様)。mimalloc は `pthread_key_create` 1・`pthread_setspecific` 5 箇所の終了処理キーを使い、per-thread heap 本体は GD TLS 側に置く。
- **CThreadEvent / CThreadPool との対応**: libtier0 の `CThreadSyncObject::Wait` は pthread_cond_timedwait 経由(V10 §4.1)。libvstdlib の CThreadPool は CThreadEvent/CThreadMutex で WaitForJob/Resume を調停。したがって lifted libtier0/libvstdlib の pthread_cond/mutex を正しく実装すれば、CThreadEvent や CThreadPool のロジックはリフト済みコードのまま動く。**ただし CThreadPool のワーカー数/プールの起動は本物の pthread_create を使う**ので、Worker プール上で実際に並列実行される。
- **futex と Worker イベントループの注意**: プール Worker の wasm スレッドが `memory.atomic.wait` でブロックしている間、その Worker の JS `onmessage`/microtask は動かない。したがって:
  - 新スレッド投入は postMessage ではなく **SAB job queue + `Atomics.notify`** を Worker の JS idle ループが `Atomics.wait` で待つ方式にする(postMessage は初期化/緊急制御のみ)。
  - AssetFS 応答・GPU 完了通知は SAB の futex 語更新+notify で行う(JS Worker はイベントループで応答できる)。
  - Render Worker は wasm スレッドを持たないので、JS イベントループで Promise と SAB コマンド処理を回せる。GPU 待ちで Render Worker を futex ブロックさせない。
  - AudioWorklet は `Atomics.wait` せず、`Atomics.load` ポーリング(ring の read/write index)でリアルタイム安全に読み出す([WebAudio issue #1848](https://github.com/WebAudio/web-audio-api/issues/1848))。

### 2.5 memory growth と Shared Memory

- shared Wasm memory は **maximum の宣言が必須**。v1 は初期サイズを大きめに確保し(例: 初期 512 MiB、最大 2 GiB を出発点とし、実際の必要量を計測して確定)、ゲーム中の `memory.grow` 回数を最小化する。
- `WebAssembly.Memory.grow()` の shared 時の挙動(MDN): 以前の `memory.buffer`(SAB)は detach されず**旧 length のまま**、新しい `memory.buffer` が大きい length で返る。旧 SAB も同じ先頭アドレス範囲を参照する。**host 側の JS view は grow 後に必ず `memory.buffer` から取り直す**。すべての Worker の host view が同じ約束を守る必要があるため、grow は単一スレッド(ヒープ管理ロック保持者)だけが実行し、成功時に SAB 上の `MEM_GROW_GEN` を atomic increment + notify して各 Worker のホストシムに view 再取得を促す。
- wasm 実行コード自身は grow 後も新ページにアクセスできる(各インスタンスの memory.size は更新される)。host は `writeBuffer/writeTexture` に渡す view 作成時に `MEM_GROW_GEN`/現在長を検証し、範囲外を渡さない。
- **アロケータ**: libmimalloc をそのまま使う場合、TLS ベースの per-thread heap と wasm の `memory.grow` が連携する必要がある。v1 は (a) mimalloc の wasm 対応状況を確認、(b) 独自の thread-cache bump/slab アロケータを runtime に置く、のどちらか。grow は stop-the-world 気味でレイテンシに効くので、起動時/マップロード時に必要な heap を先に確保する(`mallopt`/予約 API 相当)。メモリ上限は wasm32 の 4 GiB 空間、ブラウザの SAB 上限、モバイルではさらに小さい可能性を Gate で確認。V12(Chrome 148 Linux 61 GiB)では shared `maximum` 65536 pages(4 GiB)および `initial` 512 MiB/1 GiB の生成は成功(実コミット量・モバイルは未検証)。
- **grow 後旧 SAB の clone 挙動のブラウザ差(V12 / V12 追加検証)**: Chrome 148 では grow 前に Worker へ渡して保持された旧 SAB は旧 length のままで新ページは読めないが、grow 後に旧 SAB を `structuredClone`/`postMessage` すると、複製側 SAB は現在の backing store 長(新 length)になる(送信側の旧 SAB.byteLength は旧 length のまま)。Firefox Nightly 139.0a1 では grow 後に旧 SAB を clone しても複製側 length は旧 65536 のまま(新ページは範囲外)だった。いずれにせよ旧 SAB の clone に依存せず、Memory 自体を共有するか grow 後に `memory.buffer` を取り直して `(offset, len)` を検証すること。

### 2.6 ブラウザ互換性と制約

- **crossOriginIsolated 必須**: `SharedArrayBuffer` と shared `WebAssembly.Memory` は COOP/COEP(`Cross-Origin-Opener-Policy: same-origin`、`Cross-Origin-Embedder-Policy: require-corp` または `credentialless` + R2 の適切な CORS/ACE ヘッダ)で cross-origin isolated な文書でのみ使える。既存 app の制約(docs/04 §8 の Cloudflare ヘッダ設定待ち)と整合。R2 からの asset/wasm fetch は `crossOriginIsolated` を壊さないよう COEP 対応(CORS mode / CORP)にする。
- **wasm threads 標準対応**: 共有メモリ+atomic 命令は現行メジャーブラウザで広くサポート(caniuse wasm-threads 2026 時点でグローバル利用率 97%、Chrome 74+ 等)。`memory.atomic.wait32/64` / `memory.atomic.notify` が使えるのは共有メモリ上の worker スレッド。2026 年時点で主要 3 エンジンがサポートするが、バージョン/端末差は実機 Gate で確認する。
- **main thread の `Atomics.wait`**: 2026 年時点で「main thread で `Atomics.wait` を許可する」提案は標準化/実装途中(WHATWG HTML issue #12570、Chrome Intent to Prototype)。v1 は main thread で待機せず、制御プレーンを非ブロッキングに保つ。Worker のサブスレッド待機は wasm atomic wait / JS `Atomics.wait`(Worker のみ)で行う。Chrome 148.0.7778.96 Linux headless の main thread では `Atomics.wait` が `TypeError: Atomics.wait cannot be called in this context` になることを V12 で確認(提案は未出荷)。 V13(Chrome 148 headless)では main thread 上の wasm `memory.atomic.wait32` も同じメッセージの `RuntimeError` で trap することを確認(`RuntimeHost.callTarget` から `pthread_join` を呼ぶと `pthread_join_stub` で失敗)。Web では v1 設計どおり wasm thread 0 を Game/Logic Worker(dedicated Worker)内で動かし、RuntimeHost もその Worker 内に置くこと(V13 で coordinator Worker 内の RuntimeHost + `browser-worker.ts` プール P=2/3/4 が全テスト通過)。`RuntimeHost.callTarget/callRuntime/initializeTargetOnce` は browser main thread で明示エラーを投げ(`allowMainThreadAtomicWait` でガード解除可)、`SharedJobQueue.waitOnTail` / `ThreadTable.joinWait` にも同ガードを追加。V13 追加検証: Firefox Nightly 139 は wasm main-thread wait も `TypeError: waiting is not allowed on this thread`、Firefox 140 は wasm `memory.atomic.wait32` が main thread で 50ms ブロックして timed-out を返す(JS `Atomics.wait` は依然 TypeError)。V12 追加検証の Firefox Nightly 139.0a1 では `TypeError: waiting is not allowed on this thread`(同じく main thread 不可)。Firefox 139 には `Atomics.waitAsync` が無い(`undefined`)。
- **AudioWorkletGlobalScope**: `Atomics.wait` 不可(リアルタイム制約)、DOM/fetch 不可。SAB は共有可能だが、ブロックせず `Atomics.load` の available カウンタを見て short buffer なら無音出力する設計。V12(Chrome 148 realtime AudioContext)で SAB 読み書き・`Atomics.store`/`Atomics.notify` は動作、`Atomics.wait` は timeout 0/5ms/not-equal すべて `TypeError: Atomics.wait cannot be called in this context`。`performance` は undefined で `Date.now` は利用可、`Atomics.waitAsync` は存在(mismatch+timeout 0 の即時結果のみ確認)。V12 追加検証の Firefox Nightly 139 は headless で realtime AudioContext が suspended のまま resume タイムアウトし OfflineAudioContext の worklet で SAB 動作を確認、そこでは `Atomics.wait` が TypeError にならず呼べた(`timed-out` を返す)。ブラウザ差があるため非ブロッキング設計を維持する。
- **表形式メモリ(`WebAssembly.Memory`)の共有**: shared `WebAssembly.Memory` は structured clone(MessagePort)で共有できる。非 shared は clone で DataCloneError になるため、v1 の Memory は最初から shared:true で作る。V12 で shared Memory/Module の postMessage/structuredClone 成功、非 shared Memory の DataCloneError、shared 宣言モジュールへの非 shared Memory import で `LinkError: mismatch in shared state of memory` を確認。V12 追加検証の Firefox Nightly 139.0a1 でも同じ挙動(非 shared は `DataCloneError: WebAssembly.Memory object could not be cloned.`、shared import に非 shared は `LinkError: imported unshared memory but shared required`)。
- **SharedStructs / shared-everything-threads / SharedObjectTable**: 2026 年時点で必須依存にしない。SAB + atomic のみで完結させる。

---

## 3. Lifter 要件(DR-011 の詳細化)

対象: `lifter/crates/lifter-core`(Rust、iced-x86 + 自前 IR + wasm-encoder)。既存の整数/flags/SSE2/reloc/PLT/EH-frame 実装(`lifter/DESIGN.md`、3,821 行)を土台に、**v1 必須の shared memory / atomics / fence / TLS / wait-notify import** を追加する。数値 oracle(Unicorn 2.1.4 差分テスト)を thread/atomic ケースに拡張する。

### 3.1 `lock` / atomic 命令 → wasm atomic 命令

V02/V11 実測（V11 で再計測）: 全 39 .so 合計で **`lock` プレフィックス命令 9,391 箇所**（V03/V10 の 9,396 は 5 件多い旧集計）。x86-32 の synchronized 命令は 32-bit だけでなく 8/16/64-bit(`cmpxchg8b` 等)を含み得るが、本 39 本の実測内訳は **`lock xadd` 4,349 / `lock sub` 1,648 / `lock add` 1,297 / `lock cmpxchg` 1,201 / `lock cmpxchg8b` 889(8B) / `lock dec` 5 / `lock xchg` 2** で、幅は 4B 8,502・8B 889、8/16-bit lock と `or/and/xor/inc/neg/not/bts/btr/btc/adc/sbb` は 0 件。暗黙 lock の mem `xchg` は 1,513 件(4B 1,505、1B 8)、`mfence` 4 件(libdxvk のみ)、`sfence/lfence` 0 件。静的解析では全 lock サイトの変位がオペランド幅の倍数で、ただちに非アラインと断定できるサイトは 0 件（レジスタベースの実効アドレスは実行時計測が必要）。

| x86 命令 | 検出 | IR(op) | wasm32 命令 / 意味 |
|---|---|---|---|
| `lock add/or/and/sub/xor r/m, r/imm`(8/16/32) | `insn.lock_prefix()` | `Op::AtomicRmw { kind: Add/Or/And/Sub/Xor, width, mem, src }` | `i32.atomic.rmw.add/or/and/sub/xor` (8/16-bit は `i32.atomic.rmw8.add_u` / `i32.atomic.rmw16.add_u` 等の `_u` 版。結果は old 値、新値の flags は別途計算) |
| `lock inc/dec/neg/not` | lock | `inc`=add +1, `dec`=add -1, `not`=atomic.rmw.xor -1、`neg` は wasm に 0-old の RMW がないため CAS ループ | 結果の old 値と new 値から flags を設定 |
| `xchg r/m, r`(mem オペランドは**暗黙ロック**) | op に Memory があれば lock 扱い | `Op::AtomicXchg { width, mem, src }` | `i32.atomic.rmw.xchg`(`xchg reg,reg` は通常のレジスタ交換) |
| `lock xadd r/m, r` | lock | `Op::AtomicXadd { width, mem, reg }` | old = `i32.atomic.rmw.add`; 新値=old+src を flags 計算; src レジスタに old を書く |
| `lock cmpxchg r/m, r` | lock | `Op::AtomicCmpxchg { width, mem, src }` | old = `i32.atomic.rmw.cmpxchg(addr, expected=EAX, replacement=src)`; EAX=old; EAX と src の比較として全 flags を更新(x86 の cmpxchg は cmp 相当の flags を設定) |
| `cmpxchg8b r/m64` | (通常 lock と併用) | `Op::AtomicCmpxchg8b { mem }` | 64-bit は `i64.atomic.rmw.cmpxchg`(`(EDX:EAX)` expected、`(ECX:EBX)` replacement、old を EDX:EAX へ、ZF=等値)。**8B アラインメント必須**のため、非アライン時は runtime helper にフォールバック(下記) |
| `lock bts/btr/btc r/m, r/imm` | lock | `Op::AtomicBit { kind, width, mem, bit }` | wasm に atomic bit 命令はない → `i32.atomic.rmw.cmpxchg` の CAS ループでビットを read-modify-write。CF に旧ビットを返す |
| `lock adc/sbb r/m, r` | lock | CAS ループ IR(`AtomicCasLoop`) | wasm atomic RMW に直接対応なし。old を読み carry を含む新値を計算し、cmpxchg で CAS リトライ。発生頻度は要計測 |
| `lock cmpxchg` の 8/16-bit | lock | 同上 | `i32.atomic.rmw8/16.cmpxchg`(EAX の下位 8/16 比較) |
| `mfence` | mnemonic | `Op::AtomicFence` | `memory.atomic.fence` (seq_cst)。`sfence`/`lfence` は近似: `memory.atomic.fence` または no-op(要検証: x86 TSO との整合) |
| `lock` なしの通常 load/store | 既存 `I32Load/Store` 等 | そのまま | shared memory 上の非 atomic access は可。ロック保護されたデータへのアクセスはロックの acquire/release で可視性を確保する。C++11 atomic の acquire/release は lock 命令/RMW へ lower される |

**実装仕様の詳細**:

- **alignment**: wasm atomic 命令は **自然アラインメント必須**(misaligned atomic は trap。threads proposal Overview の Alignment)。`MemArg.align` は i32=2, i64=3, 16-bit=1, 8-bit=0 を設定する。x86 は unaligned lock を許すため、静的解析で mem operand がアライン保証されないものは:
  - 1/2/4 バイト: 含まれる自然アラインメントの 32-bit ワードに対する CAS ループ(マスク合成)へ lower する runtime helper `__atomic_unaligned_rmw` を呼ぶ。
  - 8 バイト(`cmpxchg8b`): 自然アラインなら `i64.atomic.rmw.cmpxchg`、非アラインは 2×i32 CAS の seqlock/ロック併用ヘルパー(挙動差をテスト)。
  - 起動時に主要な lock サイトの実効アドレスを計測し、8B 非アラインの有無を確認する。
- **fence/ordering**: `lock` 付き RMW は wasm では seq_cst。x86 の lock は full fence なので、RMW の seq_cst で足りる。`mfence` は `memory.atomic.fence`。x86 TSO の store-load 順序を wasm の弱い memory model で再現するため、必要なら `memory.atomic.fence` を同期境界に挿入する(`--tso-fences` オプション)。ロックで保護された非 atomic アクセスは lock/unlock の seq_cst が同期点になるが、**lock-free アルゴリズムで普通の load/store と atomic RMW を混ぜる箇所**(Source の CThreadSpinRWLock/CThreadFastMutex/Interlocked* 相当)は、acquire/release の対応をテストで確認する。必要なら atomic load/store(`i32.atomic.load/store`, ordering seq_cst)へ lower するモードを用意する。
- **flags**: RMW の結果から CF/ZF/SF/OF/PF/AF を x86 と同一に計算する(`Op::Atomic*_flags`)。`i32.atomic.rmw.add` は old を返すので、new = old + src を計算して既存 Alu flags ロジックを再利用。`cmpxchg` は cmp 相当の全 flags 更新と old を EAX へ。`cmpxchg8b` は ZF のみ更新。
### 3.2 shared memory 宣言とデータ初期化の変更

- `wasm.rs` の `emit_module` に設定構造体を導入:
  ```rust
  pub struct EmitConfig {
      pub shared_memory: bool,        // true: import env.memory (shared)
      pub memory_min_pages: u32,
      pub memory_max_pages: Option<u32>, // shared requires Some
      pub data_init: DataInitMode,    // HostImageOnce | PassiveOnce { init_flag_addr }
      pub atomics: bool,
      pub tls: Option<TlsModuleLayout>, // module_id, tp_offset, tdata/tbss
  }
  ```
  - `shared_memory=true` のとき、ImportSection に `env.memory`(`MemoryType { minimum, maximum: Some(max), shared: true, memory64: false, page_size_log2: None }`)を追加し、MemorySection/export "memory" を削除する。memory の index は既存の命令が memory 0 を使うので import memory を index 0 に置く。
  - globals に `fs_base`/`gs_base`(i32, mutable)を追加し、export する(各 Worker が thread TLS 設定時に `global.set` で書けるように)。既存 x86 レジスタ globals はインスタンスごとなので変更不要。
  - `Instruction::I32Load` 等の MemArg は memory 0 のまま。TLS/segment 付きのアクセスは `emit_addr` に segment base global の加算を追加(現 `emit_addr` は base/index/disp のみ、`ir::Mem` に segment が無い)。`lifter/crates/lifter-core/src/lift.rs:62-82` の FS/GS エラーを除去し、`ir::Mem` に `segment: MemSeg` を追加して emitter で `global.get(fs_base/gs_base)` を加える。
  - 現在の `wasm.rs:1833-1835` の active data segment(`loaded.memory_image` 全体)を廃止し、`DataInitMode` に応じて host 初期化 or passive + `memory.init` を `__init_memory_once` にまとめる(`i32.atomic.rmw.cmpxchg` の init_flag で 1 スレッドだけ実行)。`__init_memory_once` は `__wasm_call_ctors` 相当より前に呼ぶ loader contract にする。
  - 共有メモリの write は `I32AtomicStore` 等ではなく通常 store で良いが、ホストが concurrency 検証をするため debug 時は atomic 命令を選べる `--strict-atomics` を追加。
- **import スタブ**: 現 `env.<symbol>(esp)->eax` は維持。新しく追加する runtime シンボル(TLS/atomic/wait)は import 解決時に runtime-threads.wasm の export へ差し替える(または loader が importObject で解決)。未定義 import は従来どおり trap ではなく失敗リスト化。

### 3.3 TLS リロケーション処理(`elf.rs` / `reloc.rs`)

- `elf.rs`: PT_TLS program header を読み、`tls_vaddr, tls_filesz, tls_memsz, tls_align` と `.tdata` 初期バイト列を `Elf32`/`LoadedImage` に保持する。現在の `elf.rs` は PT_LOAD のみ読み出している(§3.2 の計画と併せて拡張)。
- `reloc.rs`: 実測で必要なのは **`R_386_TLS_DTPMOD32`(35) と `R_386_TLS_DTPOFF32`(36) の 2 種のみ**（全 39 本で 51 件 + 5 件、他 0 件）。DTPMOD32 は GOT の `tls_index` 第 1 ワードに module_id を書き、DTPOFF32 は第 2 ワードにシンボル解決オフセット（+addend）を書く。DTPMOD32 のみの 46 ペアは第 2 ワードの静的な TLS オフセット（0/4/8/12/24）を保持する。コードは全件 general-dynamic (`___tls_get_addr`) で、固定レイアウトでは runtime が `thread_tls_base[module_id] + offset` を返す。`TPOFF(14)/IE(15)/GOTIE(16)/LE(17)/GD(18)/LDM(19)/TPOFF32(37)` は本セットでは 0 件だが、将来/他バイナリ互換のため型表に列挙し、未解決は `loaded.unresolved` に明示して Gate で 0 件を確認する。
- ランタイムの TLS ブロックはモジュールごとに `.tdata` をコピーし `.tbss` をゼロ埋め。エクスポートする `__tls_module_table`(`module_id → {tp_offset, tdata_ptr, tdata_size, tbss_size, tls_align}`)を loader が構築する。共有メモリ上に置くため全 Worker から同一に見える。
- **LoC 抑制**: TLS リロケーションはタイプ表+共通の `apply_tls_reloc` で 1 箇所にまとめる(既存の `reloc.rs` は 228 行、追加 ~80〜120 行見込み)。`%gs` lowering は `Mem` の segment field + `emit_addr` の加算 10 行程度で済む。

#### 3.3.1 複数 .so のロードベース配置(CP0 `--load-base` / CP2 manifest 整合)

- **lifter (`--load-base BASE`)**: ELF を `[BASE, BASE+image_end)` に配置し、全 relocation(`R_386_32/PC32/RELATIVE/GLOB_DAT/JMP_SLOT/TLS_*`)を base 込みで適用する。`__x86.get_pc_thunk` が読む戻りアドレスは `BASE+link_next` にし、PIC の EBX/GOT 参照と TEXTREL テキスト語(絶対データ/定数参照)が base 込みで一致する。相対分岐/直接 call の IR ターゲットはリンク仮想アドレスのまま、indirect call/jump とジャンプテーブルは base 加算値で比較/逆算する。active/passive data セグメントは ELF スライスのみを offset `BASE` へコピーし、HostImageOnce はスライスを書き出して `meta.loadBase` / `memory_image_offset` / `memory_image_size` / `func_addr_loaded` を出す。
- **CP2 loader/manifest 整合**: manifest v1 の `memoryImage.offset` に `meta.loadBase`、`size` に `meta.memory_image_size` を設定する。CP2 `resolveManifestMemoryConfig` は `staticImageBytes = offset + size` を取り、`layoutBase = max(8MiB, alignUp(staticImageBytes,64KiB))` を自動決定するため、CP2 ローダー本体に `loadBase` 専用フィールドは不要(既存 offset 経路で動作)。`initialPages`/`maxPages` は lifted wasm の shared memory 宣言と一致させる。17.8 MiB の合成 lifted image を `loadBase=0x01000000`・`memoryImage.offset=0x01000000` で P=2 boot 検証済み(`dist/verify/08-cp2-large-image.json`)。
- **base 割当戦略**: 各 .so は 64KiB 境界に整列し、`runtime-threads.wasm` の静的/BSS 窓(0x7F0000..0x800000)と、レイアウト制御/スタック/TLS/キュー/ヒープ領域(`layoutBase` 以降)を避ける。複数モジュールは `0x01000000` 以上の空きウィンドウへ `base_i = alignUp(prev_end, 64KiB)` で順次詰め、`memoryImage.offset` の重なりを `SharedMemoryImageWriter` が拒否する。共有メモリ max 2 GiB(32768 pages)と各 image の `offset+size` を manifest 生成時に検証し、収まらない場合は別 Memory/Worker へ分割する。
- **GOT/PLT/TEXTREL/制約**: GOT/PLT は従来通り lift 時に静的解決し、TEXTREL はベース込み値でテキスト語を書き換える(動的 mprotect 不要)。複数 .so を同一 Memory に載せる場合は `tls.moduleId` を 0..N-1 で重複なく割当て `tlsModules` に連結する。CP2 manifest v1 は primary target 1 本を `targetModuleId` で instantiate する設計のため、複数 target の同時 dispatch/呼び出しは `wasm-boot.ts`/`p2w_call_x86` の loader 側拡張(将来ゲート)で行う。

### 3.4 例外 / LSDA との関係

- 現状 `lifter/DESIGN.md` の通り **LSDA はスキップされ、C++ throw/unwind は未実装**(PLT import スタブで trap)。マルチスレッド化で例外を実装する場合の要件:
  - **wasm EH(`try/catch`)** は wasm インスタンスごとの call stack 上で動くため、Worker(= スレッド)ごとに自然に独立。ただし wasm EH の対応はブラウザ/ツールチェーン依存があるため、代替は shadow return stack + FDE/LSDA パーソナリティディスパッチャ。
  - shadow-stack 方式なら **shadow stack をスレッドごとに分離**し、TLS に現在の shadow stack pointer/frame を持たせる。`setjmp/longjmp`、`_Unwind_RaiseException`、`__cxa_throw`、`__cxa_begin_catch` のホスト shim はすべて thread-local 状態で実装する。
  - 例外オブジェクトの確保/malloc、typeinfo キャッシュ、`__cxa_guard` はスレッド安全にする(共有メモリ上のヒープと atomic)。
  - 既存の FDE 境界(`.eh_frame` 全 39/39、libtier0 1,361 FDE)は引き続き関数境界と unwind 情報の主情報源。LSDA パースは別タスクだが、**v1 のマルチスレッド実行の前提として例外が別スレッドのスタックを破らない**ことを保証する(未実装の間は trap として観測可能にする)。Gate 3 までに Source の C++ 例外使用経路(throw/catch)を棚卸しする。

### 3.5 変更ファイルと LoC 目安

| ファイル | 変更内容 | 目安 |
|---|---|---:|
| `ir.rs` | `Mem` に `segment` 追加、`Op::Atomic*`/`AtomicFence`/`AtomicCasLoop` 追加 | +60〜100 行 |
| `lift.rs` | lock/xchg/cmpxchg/xadd/cmpxchg8b/bit 命令検出と lowering、FS/GS segment 許可、mfence、pause/rdtsc/cpuid の扱い | +200〜300 行 |
| `wasm.rs` | shared memory import、fs/gs globals、atomic emitter(共通ヘルパー表)、passive/once data init、TLS access | +250〜400 行 |
| `reloc.rs` / `elf.rs` | PT_TLS 解析、TLS reloc(実測 DTPMOD32/DTPOFF32 2 種 + 将来 TPOFF/IE 等)適用、tls layout 出力 | +120〜180 行 |
| `lifter-cli/src/main.rs` | `--shared-memory`, `--max-memory-pages`, `--tls-layout`, `--atomics`, meta 出力拡張 | +40〜80 行 |
| `verify/` | atomic/TLS/futex 差分テスト、alignment/TSO テスト、複数 Worker instantiate スモーク | +テストのみ |

**LoC 抑制方針**: atomic emitter は「wasm 命令を返すテーブル+共通 RMW 後処理」に集約し、命令ごとの分岐コピペを避ける。pthread/futex/TLS の本体は lifter-core に埋め込まず **runtime-threads(wasm 小モジュール、~600〜900 行想定)** に分離する。lifter-core の既存 3,821 行に対する増加は概ね **700〜1,100 行**以内を目標とし、Windows/PE 等の他ツリー固有処理を混ぜない。

### 3.6 Lifter 検証(合格条件)

- 既存差分テスト(42 関数/484 ケース、SSE 64/64、import 24/24)を回帰ゼロで維持。
- 新規: x86 の lock 全種(8/16/32/64、xchg 暗黙 lock、cmpxchg8b、bit 操作、lock adc/sbb; 本 39 本の実測は 4B/8B のみで 8/16-bit・bit・adc/sbb は 0 件なので残りは将来互換テスト)、fence(mfence 4 件)、TLS(GD の DTPMOD32/DTPOFF32 と `___tls_get_addr`、`gs:[0]`/`gs:[0x14]` の TCB アクセス、TLS 分離・初期化)の Unicorn 2.1.4 差分テスト。単一スレッドで x86 実行と wasm 実行のレジスタ/フラグ/メモリ結果一致を確認。
- マルチスレッド: shared memory import で同一 Module を Node worker_threads またはブラウザ Worker 2 本で instantiate し、`pthread_create/join`、mutex/condvar/sem、`memory.atomic.wait/notify`、TLS 分離、`___tls_get_addr`、`cmpxchg` のストレステスト(数万回)でデータ競合/デッドロックなし。
- 全 9,391 lock 命令サイトの lift 結果を分類し、未対応・unaligned・CAS フォールバックの数を meta に出力。Gate で許容外(例: 未対応 trap)を 0 にする。

---

## 4. パフォーマンス設計

### 4.1 Worker 間通信ゼロコピー(SAB リング)

- **共有メモリレイアウト**(単一 shared Memory 内、起動時固定領域):
  ```
  [0 .. イメージ終端)         lifted ELF イメージ + リロケーション済み静的データ
  [TLS テンプレート]          read-only
  [制御ブロック]              boot 状態、Worker/ThreadDesc テーブル、フレームカウンタ、
                              GPU command ring 制御、AssetFS 要求スロット、PCM リング制御
  [スレッドスタック群]        予約/guard 付き
  [ヒープ]                    allocator 管理領域(起動時に大きく予約)
  ```
- **リング設計**:
  - 描画コマンドリング: Game/Logic + MatQueue プロデューサ → Render コンシューマ。固定長レコード(例 32/64B)に command opcode、handle ID、`ptr:u32, len:u32`、frame_id を格納。ペイロード本体は共有メモリの別領域に置き、リングには記述子だけを通す(**ゼロコピー**)。1 リング 1 プロデューサ(SPSC)を基本にし、複数プロデューサがある場合はプロデューサ別リングか MPSC の CAS キューを使う。head/tail/sequence は各キャッシュライン(64B/128B)に分離して false sharing を防ぐ。
  - リング更新は「ペイロード/記述子を書き終える → release store(`i32.atomic.store` 相当)/RMW で tail 更新 → `memory.atomic.notify`」、consumer は acquire load で head/tail を確認 → 読む → head を release store。JS 側(Render Worker)は SAB 上の i32 を `Atomics.load/compareExchange/store` で操作し、待機は `Atomics.waitAsync` またはコマンド到着通知(SAB + notify を JS のイベントループと両立)。空回りビジーループは避け、キューが空なら park。
  - 制御メッセージ(main→worker): 小さい制御リング(イベント/リサイズ/ポーズ/設定)。入力は main の DOM リスナーが SAB イベントキューへ書き、SDL シムが読む(V09-design §1.2 の既存方針を踏襲)。大データは共有メモリ上のバッファを参照渡しし、`postMessage` は初期化と例外経路のみ。
  - backpressure: ring 満杯時は producer が futex で待つ/フレーム単位で待機。consumer 遅延が frame time に直結するため、ring 深さと in-flight frames を計測して決める(初期 2〜3 フレーム)。

### 4.2 描画コマンド発行の非同期化と GPU データ経路

- **Renderer を別 Worker に固定**: Game/Logic の tick や MatQueue の記録が GPU 待ちで止まらない。Render Worker は command ring を独立に drain し、`GPUQueue.submit` をバッチ化する(可能なら 1 フレーム 1〜数 submit)。
- **ゼロコピー GPU アップロード**:
  - テクスチャ/バッファは共有 wasm メモリ上のデータを指すコマンドで渡す。Render Worker は `new Uint8Array(sharedMemory.buffer, ptr, len)`(AllowSharedBufferSource)を `writeBuffer`/`writeTexture` に渡す。アプリコピーは 0、ブラウザ内部 staging コピーのみ。SAB ビュー直接渡し未対応のブラウザ(Firefox Nightly 139 で確認)では、非 shared バッファへのコピー経路にフォールバックする(コピー 1 回増)。
  - 毎フレーム再アップロードを避けるため、静的リソースは起動/ロード時に 1 回だけ転送。動的ユニフォーム/頂点はリングバッファ化し、`writeBuffer` のオフセット更新で再利用。
  - D3D9 の `Lock/Unlock` ダーティ追跡は Recorder で行い、Unlock 時に dirty range のみ転送。読み戻しは `mapAsync` を Render Worker で発行し、完了時に SAB ステージングへコピー(`copyBufferToBuffer` → map 可能な readback buffer)して futex wake。同期 `Lock` が即時値要求するパスは「map 完了待ち」を呼び出し元スレッドの futex 待機にし、Render Worker はブロックしない。
  - `createRenderPipeline`/`createShaderModule` はオフライン変換済み WGSL のパース/検証/コンパイルが重いので、Render Worker で `createRenderPipelineAsync` を使い、起動時に重要シェーダ/パイプラインを先に生成・キャッシュする(フレーム中のコンパイルスパイク防止)。Dawn/ブラウザの内部パイプラインキャッシュも活用できるよう、同一 Render Worker でデバイスを維持する。
- **実装状況(CP3 前半 / V15)**: `app/src/shared/gpu-command.ts` に固定長 64B 記述子の SAB GPU command ring(head/tail/sequence を 64B キャッシュライン分離、256 スロット、`ptr/len` は別 SAB arena または共有 wasm Memory を参照、32 completion slot + futex wake)、`app/src/render/render-executor.ts` に Render Worker 側 WebGPU/2D executor(GPU リソースは `Map<handle, GPUBuffer/GPUTexture>`、`mapAsync`/`onSubmittedWorkDone` 完了を SAB に書いて `Atomics.notify`、空リングは `sequence` futex で park)、`app/src/render/render-worker.ts` に Render Worker エントリを実装。起動時に `writeBuffer/writeTexture` の SAB ビュー受理を機能検出し、非対応(Firefox Nightly 139)では非 shared コピーへ fallback する(`app/src/shared/gpu-upload.ts`)。Chrome 148 で `upload=shared`、Firefox Nightly 139 で `upload=copy`、両者で `CLEAR`+`DRAW`(SAB arena 頂点の `WRITE_BUFFER`)+`PRESENT`+`RESIZE`+`mapAsync` readback self-test を確認済み(V15)。
- **実装状況(CP3 後半 fixture / V17・V18)**: lifted D3D9 の `__p2w_external_call`/COM 経路、`cp3-d3d9-frame` と `cp3-matq-frame`、共有 D3D9 SAB 状態(`D3D9SharedState`)と共有 arena/producer lock、Worker プール内の `D3D9Shim` + `p2w_invoke` pthread 実行を実装。Game Worker の `?autorun=1` が lifted entry `run` を呼び、CLEAR/PRESENT が Render Worker WebGPU executor に到達して Chrome 148 headless で青/緑の CLEAR 画素を確認した(`docs/verification/17-cp3-d3d9-matq-verification.md`)。V18 では `cp3-d3d9-draw` の VS/PS/VB/IB/texture/VDecl/sampler/定数 + indexed draw を同経路で実行し、release 判定による fixture shader library 注入と、SAB view の `TextDecoder` decode 不具合修正を実施。Chrome 148 headless WebGPU で CLEAR `0xff1a2b4a` と texture×tint 三角形の期待画素一致・stubs=0 を確認した(`docs/verification/18-cp3-d3d9-draw-browser-verification.md`)。実 `sp_a1_intro1`・per-worker device 可変状態・複数モジュール loader・shader WGSL registry runtime source は残課題。
- **GPU オブジェクト共有の制約を前提にした設計**: 別 Worker から GPU を触る場合は GPU API 呼び出しを記録に留める。将来 SharedObjectTable 等が標準化されても、この ring/オブジェクト表設計はそのまま置換可能。

### 4.3 AssetFS / 音声 / デコードの並列化

- **AssetFS Worker(既存)**: OPFS 読み書き・Effect-TS 優先度 DL(オンデマンド > boot > background)を維持。**読み出し結果を共有 wasm メモリへ直接書き込む**経路を追加する(現在は 1 リクエスト 1 MiB の SAB 転送コピー。要求に `dst_ptr, len` を載せ、AssetFS Worker が共有 Memory の SAB ビューへ直接書き込む。書き込み前にメモリ成長世代/範囲を検証し、ゲーム側のバッファを安定確保する)。これにより大ファイル/テクスチャ読み込みのコピーを 1 回減らす。複数 wasm スレッドからの要求をスロットで多重化し、応答は futex wake。
- **音声**: AudioWorklet は SAB PCM リングのシンク。リングは 3 バッファ(例: 各 1024〜2048 frames、44.1/48kHz で 20〜45ms)で underrun 余裕を取る。AudioWorklet は `Atomics.load` で available を確認してコピー、足りなければ無音を出す(ブロックしない)。SndMix(engine の非同期音声スレッド)は v1 の性能優先で **専用 Audio Worker(またはプールの専用スロット)で wasm mix を実行し SAB リングへ書く**設計を第一候補とし、ネイティブ既定値(`host_threaded_sound=0`, `snd_mix_async=0`)との差異を検証する。SndMix をメインスレッドの音声更新に残す場合も、PCM 書き込みはリングへ非ブロッキングにする。
- **デコード/変換**: WebM 動画(BIK 事前変換)、画像/VTF(任意 KTX2)、音声デコードは Render/Game Worker のフレームをブロックしないよう Decode Worker へ分離。`createImageBitmap` + `copyExternalImageToTexture` を Render Worker で行う、またはデコード結果を共有メモリ/GPU テクスチャへ渡す。Source の AsyncFS/Blobulator 等は lifted のまま Worker プールで並列化し、ホスト側の decode と混在させない。

### 4.4 Worker プール再利用とスケジューリング

- 起動時に P 本をウォーム(Module 共有+instantiate 済み+idle)。`pthread_create` は空き ThreadDesc を CAS で取り、SAB job queue に push + notify するだけで、**新規 Worker 生成を起動時以外に発生させない**。終了スレッドの Worker は idle に戻り再利用。
- スレッド生成コストは warm 時 < 1ms(目標、計測項目)。Worker 起動そのもの(初回)は数十 ms オーダーになり得るため、フレーム中の遅延生成を避ける。
- プールの優先度はブラウザが保証しない(Worker に OS nice 相当なし)。MatQueue/Render を frame-critical、Blobulator/GlobPool をバックグラウンドとし、フレーム中の重いジョブ投入を制限する(Source の QueueJob 優先度/Resume/Suspend を維持)。ThreadPool の `threadpool_affinity`/`threadpool_reserve` 等はシムで無害化。
- **起動時最適化**: 全 Worker で同一 Module を instantiate するため、instantiate 自体は軽量だが、importObject の function table 構築/初期化を簡素化する。関数 import を大量に個別 JS 関数で包むより、単一の汎用 import ディスパッチ(または runtime wasm への static link)にすると起動と呼び出しコストを抑えられる。

### 4.5 メモリ帯域・atomic 競合・注意点

- **単一アドレス空間の帯域**: 全スレッドが同じ SAB を共有するため、CPU コア間キャッシュコヒーレンシ/メモリ帯域が上限になる。巨大なメモリコピー(`memcpy`、テクスチャ変換、`writeBuffer` の内部コピー)はスレッド数を増やしても帯域で頭打ちになる。Source の `memcpy`/`memset` は wasm `memory.copy`/`memory.fill` へ lower して最適化し、per-thread の一時バッファを巨大化しない。
- **false sharing**: ロック語・リング head/tail・futex 待機者カウンタ・スレッド状態は 64B/128B 境界へパディング。CThreadFastMutex/Interlocked 系が隣接する配列要素をロックする箇所は特に注意。
- **atomic コスト**: `seq_cst` RMW は通常ロード/ストアより高コスト。ロック取得は uncontended で 1 回の cmpxchg + store に収め、競合時のみ park。スピンは短く(例: 数十回)、長時間スピンでコアを浪費しない。CThreadSpinRWLock のスピン回数は実測で調整。`memory.atomic.fence` の過剰挿入を避ける(lock 付き RMW は既に fence を含む)。
- **割り当て器競合**: glibc malloc 相当のグローバルロックを避け、mimalloc の per-thread heap/TLS キャッシュを活かす。wasm の `memory.grow` を頻発させない。
- **Worker 数と CPU コア**: 12 本の論理 wasm スレッドがすべて runnable になると 8 コア環境で oversubscribe され、コンテキストスイッチとキャッシュスラッシングが増える。待機中スレッドは futex で park していれば CPU を消費しないが、スピン待ちが多いと悪化する。`navigator.hardwareConcurrency` を見てプール上限/Blobulator スレッド数(`r_paintblob_max_number_of_threads`)を調整する。
- **SAB ビューの再取得コスト**: `memory.grow` 後は全 Worker が view を再作成する必要がある。ゲーム中の grow を避けるため、起動時に必要な最大メモリを予約する(最大値は計測で決定)。

### 4.6 計測指標と目標(暫定; 基準機で計測して確定)

measurement 基盤: SAB 上のリングレコードと `performance.now()` ベースのイベントログを Debug overlay/R2 telemetry へ集約。全 Worker の起動時刻、フレーム ID、タスク種別、待機時間を共通タイムラインに載せる。

| 指標 | 定義 | v1 目標案(暫定) |
|---|---|---|
| Map ロード時間(初回フレーム) | critical asset DL+OPFS 読み+Pipeline/VTF デコード+map spawn 完了までの wall time。warm(OPFS キャッシュ済)/cold を分ける | warm: 基準機 8 論理コアで **≤ 5s**、cold(100Mbps 想定): **≤ 20s**。内訳(critical fetch/wasm compile/asset decode/map spawn)も記録。Gate 3 の 60fps 達成と両立すること |
| フレーム時間 | Game/Logic tick + MatQueue record + Render submit の 1 フレーム wall time(p50/p95/p99、固定視点 sp_a1_intro1 1080p) | Gate 3: 目標 **60fps (p95 ≤ 16.7ms)**、最低 30fps (≤ 33.3ms)。**v1 では p95 ≤ 16.7ms を目標、30fps を最低ライン**として計測 |
| Render Worker 負荷 | GPU command decode+WebGPU validation+submit の JS busy 時間、GPU queue 遅延 | p95 ≤ 4ms/frame(Render がボトルネックでないこと)。async mapAsync の p95 レイテンシも記録 |
| スレッド並列効率 | 同一 CPU バウンド workload(Blobulator/GlobPool ジョブ)を 1 スレッド vs P スレッドで実行した速度比と効率(speedup/P)、およびゲーム中の同時実行 wasm スレッド数 | 4 コア以上で CPU バウンド pure job の speedup **≥ 2.0×**(効率 ≥ 50%)。ゲーム中は **≥ 3 本の wasm スレッドが実際に並行実行**(idle でない)ことを telemetry で確認。単一 Worker 互換モードしか動かない状態は v1 未達 |
| futex/リング待機 | wait 発行回数、待機時間分布、notify 起床レイテンシ、スピン回数 | frame-critical 通知の p99 ≤ 1ms、idle 時 CPU 合計 ≤ 2%、スピン試行は設定上限内。lock CAS 失敗率/再試行数を監視 |
| Worker 起動/instantiate | 初回 Worker spawn+Module instantiate+idle 到達時間、pthread_create→entry 実行までの時間 | プール事前ウォーム完了を起動 budget に含め、warm の pthread_create dispatch p99 ≤ 1ms。初回コストは計測し、map ロード critical path に入れない |
| メモリ | 共有 Memory 使用量/最大値/grow 回数、各 Worker の JS overhead、ページフォルト | ゲームプレイ中の memory.grow **0 回**(起動/ロード時に確保)。共有メモリ使用量/Worker あたり overhead を記録し、モバイル上限内に収める |
| ゼロコピー検証 | main スレッドのピクセルバッファ処理有無、AssetFS 読みの直接書き込み率、GPU writeBuffer/writeTexture に渡すビューの SAB 比率 | main thread のピクセル処理 0、ホットパスの postMessage 大データ 0、GPU アップロードは SAB ビュー直接渡し 100%(ブラウザ内部 staging を除く。SAB ビュー未対応ブラウザのコピー fallback は別計測し、対象ブラウザごとに目標値を設定) |

### 4.7 v1 完了条件(Gate)案

**v1 = マルチスレッド版**。以下の全項目を満たす場合のみ v1 と呼ぶ。単一 Worker での動作は CP(内部チェックポイント)であり v1 ではない。

- **G-MT1(基盤)**: crossOriginIsolated 環境で、shared Memory を import した同一 `WebAssembly.Module` を P 本の Worker で instantiate し、`pthread_create/join/detach`、TLS 分離、mutex/cond/rwlock/sem/once、futex wait/notify のストレステストが 30 分以上デッドロック/データ破壊なしで完走する。lifter の atomic/TLS/fence 差分テストが全件一致し、9,391 lock サイトの未対応 0。
- **G-MT2(描画)**: Render Worker が OffscreenCanvas + WebGPU device を所有し、GPU 発行が Render Worker に閉じていること。`mat_queue_mode=2` が既定で動き、MatQueue + Game/Logic + Worker Pool の並行実行が telemetry で確認できる(≥ 3 wasm スレッドが同時実行)。`mat_queue_mode 0/1` のデバッグ経路も仕様どおり動作(必須は 2)。
- **G-MT3(性能)**: 固定ベンチマーク(sp_a1_intro1、1080p、基準機、同一 manifest)で **60fps 目標 / 最低 30fps** を満たし、p95 フレーム時間と並列効率が §4.6 の目標を満たす。単一スレッド互換 CP と比較して、CPU バウンド workload で有意な高速化(≥ 2.0× の pure job speedup 等)を実測で示す。map ロード時間の目標も満たす。
- **G-MT4(ゼロコピー/安定性)**: DR-004 のゼロコピー経路(Worker 内 OffscreenCanvas/WebGPU、main は制御のみ、フレームは worker の GPU に留まる、wasm SAB ビュー直接渡し)を検証。30 分 soak、リサイズ/タブ非表示復帰/デバイスロストの扱い、メモリ grow/上限、ブラウザ対象マトリクス(少なくとも Chrome/Edge、可能なら Firefox/Safari の対応範囲)でクラッシュ/ハング 0。
- **v1 未達の扱い**: シングルスレッドのみで動く状態、Worker を spawn しても実際には 1 スレッドしか走らない状態、MatQueue/Blobulator/GlobPool をすべてインライン shim で潰している状態は **v1 ではなく CP** と記録する。

---

## 5. 段階的実装計画・リスク・未確定事項

### 5.1 実装チェックポイント(CP は内部マイルストーン。v1 は CP6 で認定)

| CP | 内容 | 完了条件 |
|---|---|---|
| CP0 | lifter 基盤: shared memory import、atomic IR/emitter(lock/xchg/cmpxchg/xadd/cmpxchg8b/fence)、TLS reloc、once データ初期化、atomic/TLS 差分テスト | 単一 Worker で shared Memory + atomic テスト一致、既存回帰 0 |
| CP1 | ランタイム基盤: runtime-threads.wasm(mutex/cond/rwlock/sem/once/key/futex/TLS/___tls_get_addr)、ThreadDesc、Worker プール事前ウォーム、SAB job queue、pthread_create/join/detach、TLS ブロック | 2〜P Worker で同一 Module 共有 Memory instantiate、pthread ストレステスト通過 |
| CP2 | 共有メモリレイアウト確定(memory image once 配信、スタック/ヒープ/TLS/制御領域、memory max/初期値)、ローダー/Module 共有、起動順序(ctors を 1 回) | cold/warm 起動計測、grow 0 でブート |
| CP3 | 描画分離: Render Worker(OffscreenCanvas/WebGPU executor)、GPU command ring + Recorder/Executor ABI、Resource handle 表、async map/readback、mat_queue_mode 2 の MatQueue wasm pthread をプールで実行 | mode 2 で sp_a1_intro1 の固定視点描画、GPU 発行が Render Worker のみ、main ピクセル 0 |
| CP4 | 並列ジョブ有効化: GlobPool/BlobulatorJobs/SaveJob/AsyncFS pool をプールで実走、既定 cvar を native 相当へ戻す(r_threaded_blobulator=1 等)、ロック/futex 競合計測・最適化 | 実働 ≥ 3 wasm スレッド、CPU バウンド job の speedup 計測、30 分 soak |
| CP5 | 周辺並列: AssetFS 直接共有メモリ書き込み、Audio Worker/AudioWorklet リング、Decode Worker、coop/ネット Worker(Phase 5) | ゼロコピー検証、音声 underrun なし、全目標計測 |
| CP6(v1 Gate) | 性能・安定性・ブラウザマトリクス検証、§4.7 Gate 全項目 | v1 認定 |

- **CP3 進捗(V15/V17/V18)**: CP3 前半(Render Worker 分離、OffscreenCanvas/WebGPU を Render Worker のみが所有、SAB GPU command ring + Recorder/Executor ABI、resource handle 表、async map/readback 完了通知、SAB upload 機能検出と copy fallback、2D fallback 維持、デモの clear/triangle 描画)を実装・検証した(`docs/verification/15-render-worker-separation.md`)。CP3 後半の fixture 範囲(D3D9 external trampoline、lifted `cp3-d3d9-frame`、共有 D3D9 SAB 状態/arena、Worker プールの D3D9Shim + `p2w_invoke` による `cp3-matq-frame`、Game Worker `?autorun=1` → Render Worker の CLEAR 青/緑表示)を実装・実ブラウザ検証した(`docs/verification/17-cp3-d3d9-matq-verification.md`)。V18 で `cp3-d3d9-draw` の indexed draw(VS/PS/texture/sampler/定数)の実ブラウザ描画と SAB view decode 修正を検証した(`docs/verification/18-cp3-d3d9-draw-browser-verification.md`)。残る CP3 後半は実 `sp_a1_intro1` 固定視点フレームの実描画、per-worker device 可変状態の共有、複数モジュール loader、shader WGSL registry の runtime source 接続。
- 各 CP は動く状態を保つが、**CP0〜CP2 の単一 Worker 動作を v1 と表記しない**。v1 の公開/ドキュメント表記は CP6 通過後に限定する。
- Phase 1(ロードマップ)で同時に進める: lifter の atomic/TLS 実装、runtime-threads/Worker プール、Render Worker 分離の spike を並行。ゲーム全体のロード/コンソール到達(Phase 2)と映像(Phase 3)は CP3 と接続し、Gate 3 の「v1 はマルチスレッド実行」を CP6 の前倒しチェックとして実施する。

### 5.2 リスクと未確定事項

| リスク/未確定 | 影響 | 緩和/検証 |
|---|---|---|
| **mat_queue_mode=2 の main スレッド側 shader API 呼び出し範囲は静的 xref で一部確定（EndFrame の g_pShaderAPI 直接 5 種スロット + g_pShaderDevice +0x84、BeginFrame/EndFrame の main ガード、shaderapivk の ThreadInMainThread 8 箇所、SwapBuffers の即時/queued 二経路）。動的トレースは未実施** | Recorder/同期 RPC の ABI が膨らむ、同期デッドロック | CP3 前の spike で V11 §3.6 の残り（実フレームの分岐到達・Present 実行スレッド・同期ロック競合）を Web trace で確認。mode 0/1 の同期 RPC 経路も用意。V10 §6 の動的確認を実施 |
| **WebGPU オブジェクトの Worker 跨ぎ共有が 2026 年も未標準化**(issue #354 open、POSTV1 tentative) | 複数 Worker で同一 GPUDevice を共有できない | v1 は GPU 所有 Worker 1 本に固定。SharedResource/SharedObjectTable 等の動向を監視し ABI を分離 |
| **WebGPU async と wasm ブロッキングの両立** | Render Worker 内で wasm MatQueue を実行すると Promise が進まない | Render Worker JS executor + コマンドリング方式を採用(§1.2)。mapAsync を同期待ちしない。D3D9 Lock の同期要求は呼び出し元の futex 待ちへ |
| **Firefox の Worker 内 WebGPU/OffscreenCanvas 対応、Safari の Worker/WebGPU 挙動、Chrome リサイズ既知バグ** | 対象ブラウザで動かない/デバイスロスト | V12 追加検証で Firefox Nightly 139.0a1 (Linux, llvmpipe) の Worker WebGPU/OffscreenCanvas・readback・リサイズは動作を確認したが、SAB ビュー writeBuffer 非対応・adapter.info 空・preferredFormat 差があり、Firefox 140 Beta/Release は Linux で WebGPU が ForceDisable。Safari は Linux で検証不可。リサイズはフレーム完了待ち+再構成、デバイスロスト recovery 実装。WebGPU 非対応時は Render Worker 内 WebGL2 フォールバック(機能差明記)。実機マトリクスは Gate で検証 |
| **`AllowSharedBufferSource`(SAB ビュー直接渡し)のブラウザ実装差** | Firefox ではコピーが必要になり、ゼロコピー前提が崩れる/性能劣化 | V12 追加検証で Firefox Nightly 139.0a1 は SAB ビューを `writeBuffer/writeTexture` で TypeError。起動時に機能検出し、未対応時は非 shared バッファへコピーするフォールバック経路を実装(Chrome 系は直接渡し) |
| **wasm 共有メモリの最大サイズ/ブラウザ上限、memory.grow のレイテンシ** | 起動失敗/フレームヒッチ | 初期サイズ+最大値を計測して決定。ゲーム中の grow を避ける。モバイル/低メモリ環境で manifest の設定を調整 |
| **9,391 lock サイトの atomic 変換漏れ、unaligned atomic trap、x86 TSO と wasm メモリモデル差** | 間欠的データ破壊/クラッシュ | lifter の meta で全サイト分類(未対応 0)、差分テスト+マルチスレッド stress、必要なら unaligned helper/TSO fence オプション。デバッグでは atomic load/store 検証 |
| **TLS は全件 GD で、実測リロケーションは DTPMOD32 51 + DTPOFF32 5 の 2 種のみ（TPOFF/IE/LE 型は 0 件）。%gs は gs:[0](libmimalloc 11) と gs:[0x14](canary 404) のみで、TCB offset 0 self/ID と offset 0x14 canary が必須** | スレッド開始直後のクラッシュ、per-thread データ混線 | PT_TLS/reloc は V11 で棚卸し済み。残りは `___tls_get_addr` の固定レイアウト実装・TCB canary・2 スレッド TLS 分離と libmimalloc の per-thread heap 解放の Phase 1 spike |
| **C++ 例外/LSDA 未実装、スレッド跨ぎ unwind** | 例外経路で trap/状態破壊 | v1 では trap として観測、Gate 3 までに Source の例外使用を棚卸し。wasm EH または per-thread shadow stack のどちらかを選定 |
| **Worker 数過多(最大 13 wasm スレッド。Debug Input をスタブせず実スレッド化すると 14)と JS/isolate メモリ、CPU oversubscribe** | 起動メモリ増、コンテキストスイッチ増 | プール本数を計測で調整、idle は futex park、Blobulator/AsyncFS の auto 数を `GetCPUInformation`/`r_paintblob_max_number_of_threads` で制御。必要なら AsyncFS を host 委譲/-noasync 検証 |
| **共有メモリ単一帯域・false sharing・atomic 競合** | スケールしない、フレーム悪化 | リング/ロックのキャッシュライン分離、バッチ化、短いスピン+park、mimalloc per-thread、telemetry で wait/retry を監視 |
| **SharedArrayBuffer の crossOriginIsolated 前提(COOP/COEP)** | SAB/threads が使えない | Cloudflare/R2 のヘッダ確定(docs/04 §8 の残課題)、COEP 対応 fetch、dev/prod で `crossOriginIsolated` を CI チェック |
| **スタックオーバーフロー検出が wasm に無い** | 隣接共有メモリ破壊 | スタックサイズを実測に合わせる、guard 領域、デバッグ時の ESP 境界チェック、主要 CThread スタックサイズの実測 |
| **AudioWorklet の制約(Atomics.wait 不可、リアルタイム)** | 音切れ/音声スレッド詰まり | SAB PCM リング+non-blocking polling、SndMix は Audio Worker へ分離、リング十分なバッファ |
| **ホスト shim の JS import 往復コスト** | フレーム時間悪化 | pthread/futex を runtime wasm で実行、ホットな SDL/D3D9 呼び出しはバッチ/記録、import 解決を table 化 |
| **単一モジュール化/全 .so リンクと 1.9M リロケーション/88 MiB イメージ** | メモリ配置・起動時間・TEXTREL 問題 | メモリイメージを wasm data から分離して一度だけロード。固定ベース配置、TEXTREL は lift 時解決済み。CP2 で起動コスト計測 |
| **2026 年時点の仕様変化**(WebGPU multi-worker、SharedStructs、main-thread Atomics.wait、wasm shared-everything) | 将来の設計変更 | 本設計は標準 API(SAB/atomic/OffscreenCanvas/WebGPU 単一 owner)のみに依存し、差し替え点を明記 |

### 5.3 未確定事項(要検証リスト)

1. ネイティブ 32-bit 実行環境が無いため、既定起動時のスレッド生成順・実際の SndMix/Blobulator 経路・`mat_queue_mode` の動的挙動は未計測(V10 §6)。Web 上で QMS/shader API 呼び出しを trace して確定する。
2. Workers 内 WebGPU/OffscreenCanvas の Firefox/Safari 実機対応、`navigator.gpu` の Worker 可用性、Worker ごとの GPU デバイス作成時の挙動・メモリ。(V12: Chrome 148 Linux headless/SwiftShader で Worker 内 `navigator.gpu`/`requestAdapter`/`requestDevice`、OffscreenCanvas WebGPU 描画/readback/present、Worker 内 Promise 解決を確認。V12 追加検証: Firefox Nightly 139.0a1 Linux headless (Mesa lavapipe/llvmpipe, CDP 経由) でも Worker 内 `navigator.gpu`/`requestAdapter`/`requestDevice`、OffscreenCanvas WebGPU `configure`/`createRenderPipelineAsync`/描画/readback/`mapAsync`/`onSubmittedWorkDone`/present API を確認。ただし `adapter.info` 全文字列空・`isFallbackAdapter: true`・features 8 項目・`preferredFormat: bgra8unorm`、`Atomics.waitAsync` なし、SAB ビュー `writeBuffer/writeTexture` は TypeError。Firefox 140 Beta/Release Linux は WebGPU ForceDisable、現行 Firefox 162 は CDP 廃止で agent-browser 未計測。Safari は Linux で検証不可。複数 Worker の複数 GPUDevice、GPU メモリ量、実 GPU は未検証)
3. `memory.atomic.wait32/64` の起床レイテンシと、Worker プール oversubscribe 時のスケジューリング特性(ブラウザ/OS 差)。(V12: Chrome 148 WSL2 で JS `Atomics.wait`/`notify` と wasm `memory.atomic.wait32`/`notify` の 2 Worker 往復 RTT は p50 60〜70 µs、p95 85〜100 µs、avg 65〜72 µs(1 hop 概算 30〜40 µs、タイマ分解能約 5 µs)。V12 追加検証の Firefox Nightly 139.0a1 でも JS avg 68.14 µs / wasm avg 69.64 µs、p50 60 µs、p95 100 µs(1000 往復、timeouts 0)。oversubscribe 特性は未検証)
4. TLS リロケーション全種の正確な内訳（V11 で実測: DTPMOD32 51 + DTPOFF32 5 のみ、全件 GD、TPOFF/IE/LE 型 0）と、`___tls_get_addr`/TCB canary(0x14)/guard 実装が事前ロード固定レイアウトで実行時に成立するか（Phase 1 spike）。
5. wasm の共有メモリ最大サイズ(ブラウザ/端末別)と、Source 実行に必要なヒープ/スタック/GPU staging を含めた総メモリ量。(V12: Chrome 148 Linux 61 GiB で max 65536 pages=4 GiB、initial 512 MiB/1 GiB の生成成功。実コミット量・モバイル・長時間は未検証)
6. `writeBuffer/writeTexture` に SAB ビューを渡した場合のブラウザ内部コピー/性能特性(MDN/仕様上は AllowSharedBufferSource、実装差を計測)。(V12: Chrome 148 Worker で writeBuffer/writeTexture の SAB ビュー受理と readback 一致を確認。V12 追加検証: Firefox Nightly 139.0a1 では SAB ビューが TypeError で拒否されるため非 shared コピー fallback が必要。内部コピー量/性能は未計測)
7. D3D9 の同期 Lock/Readback がゲームのフレーム内でどれだけ待つか、ゲームスレッドを futex 待機させる設計でデッドロックしないか。
8. 例外/LSDA の Source 使用頻度と、wasm EH の対象ブラウザ対応を考慮した方式選定。
9. Worker のイベントループを wasm がブロッキング実行している間の WebGPU Promise 解決(mapAsync/onSubmittedWorkDone)と SAB 応答(AssetFS 等)の進行。V12 では非ブロッキング Worker で Promise 解決のみ確認。
10. **Chrome の SwiftShader 以外の WebGPU アダプタ(物理 GPU / 外部セマフォ対応の llvmpipe 等)と present 挙動**。V12 追加検証では WSL2 の `vgem` のみで物理 GPU がなく、`--use-vulkan=native --use-webgpu-adapter=default` + lvp ICD でも Chrome の WebGPU は SwiftShader のまま(llvmpipe は `VK_KHR_external_semaphore_fd` が無く Chrome の外部テクスチャ要件を満たさない)。SwiftShader 明示 args では headless/headed(Xvfb)とも present 可、lvp native 混成構成は GPU canvas が白。実 GPU・実ディスプレイ compositor・Windows/macOS は未検証。

---

## 6. 参照 URL(2026-12-27 時点)

- WebGPU 仕様(W3C CRD 2026-11-16 / Editor's Draft): https://www.w3.org/TR/webgpu/ , https://www.w3.org/TR/2026/CRD-webgpu-20261116/ , https://gpuweb.github.io/gpuweb/
  - `GPUQueue.writeBuffer/writeTexture` の `AllowSharedBufferSource`: https://www.w3.org/TR/webgpu/#dom-gpuqueue-writebuffer
  - WebGPU Explainer(multithreading 章): https://gpuweb.github.io/gpuweb/explainer/
- gpuweb multi-worker proposal issue #354(open、2026-07-22 更新): https://github.com/gpuweb/gpuweb/issues/354
- gpuweb transfer texture/buffer issue #4244: https://github.com/gpuweb/gpuweb/issues/4244
- WebGPU 主要ブラウザ対応(web.dev, 2026): https://web.dev/blog/webgpu-supported-major-browsers
- OffscreenCanvas `getContext('webgpu')` 対応(caniuse): https://caniuse.com/mdn-api_offscreencanvas_getcontext_webgpu_context
- Chrome issue: worker-owned OffscreenCanvas resize で device 喪失: https://issues.chromium.org/issues/557281760
- WebAssembly Threads proposal Overview(shared memory / atomics / wait-notify / alignment trap): https://github.com/WebAssembly/threads/blob/main/proposals/threads/Overview.md
- WebAssembly threads 対応状況(caniuse): https://caniuse.com/wasm-threads
- WebAssembly.Memory.grow(shared 時の SAB 挙動): https://developer.mozilla.org/en-US/docs/WebAssembly/Reference/JavaScript_interface/Memory/grow
- WebAssembly.Memory / Module(MDN): https://developer.mozilla.org/en-US/docs/WebAssembly/Reference/JavaScript_interface/Memory , https://developer.mozilla.org/en-US/docs/WebAssembly/Reference/JavaScript_interface/Module
- SharedArrayBuffer / cross-origin isolation(MDN): https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/SharedArrayBuffer
- AudioWorklet の Atomics.wait 不可(WebAudio issue #1848): https://github.com/WebAudio/web-audio-api/issues/1848
- main thread Atomics.wait 提案(WHATWG HTML issue #12570): https://github.com/whatwg/html/issues/12570
- shared-everything-threads(参考、v1 必須ではない): https://github.com/WebAssembly/shared-everything-threads
- プロジェクト内根拠: `docs/verification/11-mt-design-verification.md`(TLS 56 件 DTPMOD32/DTPOFF32、%gs:0/%gs:0x14、lock 9,391 内訳、mat_queue_mode=2 静的 xref、V11 再計測)、`docs/verification/10-threading-analysis.md`(全 .so スレッドプリミティブ棚卸し・MatQueue/GlobPool/Blobulator 実測; V10 の lock 表記は 9,396 だが V02/V11 実測は 9,391)、`docs/verification/02-binary-census.md`(39 .so / 88.21 MiB / TLS 30/39 / 1,925,200 reloc / TEXTREL 35)、`docs/03-decision-records.md` DR-004/DR-011、`lifter/DESIGN.md`、`lifter/crates/lifter-core/src/{lift.rs,wasm.rs,ir.rs,reloc.rs,elf.rs}`
