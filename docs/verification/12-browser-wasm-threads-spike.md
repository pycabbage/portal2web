# 検証 12: ブラウザでの wasm threads / SharedArrayBuffer / Worker 内 WebGPU / AudioWorklet 実測スパイク

- 検証日: 2026-12-27(追加検証 §7 も同日)
- 対象: `docs/design/11-multithreaded-runtime.md` §1.4 / §2 / §5.3 の要検証項目のうち、ブラウザ API で実測可能な項目(a〜e)。追加検証(§7)で Firefox Nightly / Chrome の Vulkan ICD 切替 / present・スクリーンショットを確認。
- 関連: `docs/design/11-multithreaded-runtime.md` (V11-design)、`docs/verification/10-threading-analysis.md` (V10)、`docs/03-decision-records.md` DR-004/DR-011
- 方法: **agent-browser CLI (0.36.0)** のみでブラウザを操作。COOP/COEP ヘッダを返すローカル HTTP サーバ (`/tmp/opencode/wasm-spike/server.py`) と検証ページ (`index.html` / `tests.js` / `worker-threads.js` / `worker-gpu.js` / `worklet.js`) を作成し、`window.__results` に結果を集約して `agent-browser eval` で回収した。追加検証(§7)では Firefox Nightly 139.0a1 を CDP ポート付きで起動し `agent-browser --cdp` で eval、Chrome は Vulkan ICD (`VK_ICD_FILENAMES`) と `--args` / `--headed` を切替え、スクリーンショットは `agent-browser screenshot` で取得した。Playwright MCP 等は不使用。`vendor/` は未変更。`grep` は使わず `rg`、`find` は使わず Python/`rg --files`。
- 重要な制約: 本編(§1〜§6)の実測は **Headless Chrome 148 (Linux/WSL2) + SwiftShader ソフトウェア Vulkan** のみ。追加検証(§7)で Firefox Nightly 139.0a1 (Linux headless, Mesa lavapipe/llvmpipe) と Chrome の Vulkan ICD 切替(lvp/intel/radeon)、Xvfb 上の headed Chrome の present/スクリーンショットを確認した。Safari / Windows / macOS / 物理 GPU は未検証(§4.2・§7)。

---

## 0. 結論サマリ

| 項目 | 結果 | 要点 |
|---|---|---|
| a) COOP/COEP / crossOriginIsolated / SAB | **成立** | `crossOriginIsolated === true`、`SharedArrayBuffer` 利用可。HeadlessChrome/148.0.0.0 (Chrome for Testing 148.0.7778.96)、Linux x86_64。 |
| b) 共有 wasm Memory + 同一 Module の複数 Worker instantiate | **成立** | `WebAssembly.Module` と shared `WebAssembly.Memory` の `postMessage`/structured clone 成功。2 Worker が同一 Module + 同一 Memory を import して instantiate し、store/load/atomicAdd が一致。非 shared Memory は clone 不可 (DataCloneError)。 |
| b) `memory.grow` | **設計どおり + Chrome 148 の注意点** | grow 後の旧 SAB は旧 length のまま(新ページ不可)、新 `memory.buffer` は拡張 length。全 Worker の `memory.buffer` も自動で新 length になる。ただし **grow 後に旧 SAB を structuredClone/`postMessage` すると複製側は新 backing store 長になる** Chrome 148 挙動を確認(§2.2)。 |
| b) Atomics wait/notify レイテンシ | **実測 (概算)** | 2 Worker の JS `Atomics.wait`/`notify` 往復 RTT: p50 60〜70 µs、p95 85〜100 µs、avg 65〜72 µs(2 回計測)。wasm `memory.atomic.wait32`/`notify` も同程度。WSL2・32 論理コア環境。 |
| c) Worker 内 WebGPU + OffscreenCanvas | **成立** | Worker で `navigator.gpu.requestAdapter()` → `requestDevice()`、transfer した `OffscreenCanvas.getContext('webgpu')`、`configure`、簡易三角形描画、`createRenderPipelineAsync` / `mapAsync` / `onSubmittedWorkDone` の Promise 解決、SAB ビューの `writeBuffer`/`writeTexture` 受理と readback 一致を確認。present は API 上成功し、フラグ調整時はスクリーンショットでも描画を確認。 |
| c) GPU オブジェクトの postMessage | **失敗を確認** | `GPUDevice` / `GPUQueue` / `GPUBuffer` / `GPUTexture` / `GPUCanvasContext` / `GPUShaderModule` / `GPURenderPipeline` / `GPUAdapter` は `structuredClone` も `postMessage` も `DataCloneError: ... could not be cloned`。送信されるメッセージは届かない。 |
| d) Worker 所有 OffscreenCanvas のリサイズ | **既知バグは再現せず(条件付き)** | 再 configure 12 回、再 configure なし連続リサイズ 30 回、submit 中リサイズ 8 回で、サイズ不一致・validation error・exception・device lost はいずれも 0。SwiftShader/headless での結果であり、実 GPU でバグが無い証明ではない。 |
| e) AudioWorklet の SAB / Atomics.wait | **SAB 可、Atomics.wait 不可** | realtime AudioContext の AudioWorkletProcessor 内で SAB を `SharedArrayBuffer` として受領し値の読み書きが成功(`Atomics.store` の結果が main に可視)。`Atomics.wait` は timeout 0/5ms/not-equal の全ケースで `TypeError: Atomics.wait cannot be called in this context`。`Atomics.notify` は存在、`Atomics.waitAsync` も存在(即時結果のみ確認)。 |

設計書 §1.4 / §2 / §5.3 の検証対象記述に**事実誤認は見つからなかった**。実測で裏付けが取れた項目と、Chrome 148 固有の注意点(旧 SAB clone 挙動)を §3 の通り設計書へ追記・更新した。

### 追加検証(§7)の結論サマリ

| 追加項目 | 結果 | 要点 |
|---|---|---|
| Chrome の Vulkan ICD / lvp (lavapipe) | **WebGPU は SwiftShader のまま、WebGL/ANGLE は llvmpipe** | この環境は WSL2 の `vgem` 仮想 DRM のみで物理 GPU なし。`--use-vulkan=native --use-webgpu-adapter=default` + `VK_ICD_FILENAMES=lvp_icd.json` で WebGL は Mesa llvmpipe になるが、WebGPU の `adapter.info` は `google/swiftshader` のまま。Chrome は llvmpipe を外部テクスチャ非対応(Dawn `SupportsExternalImages`、`VK_KHR_external_semaphore_fd` 欠如)として弾き SwiftShader にフォールバックする。intel/radeon ICD は実機なしで WebGL 不可・WebGPU は null/エラーまたは SwiftShader。 |
| Chrome present / スクリーンショット | **フラグで結果が変化** | SwiftShader 明示 `--args`(`--disable-vulkan-surface` なし)では headless/headed とも 2D 赤/青、main WebGPU 緑、Worker WebGPU 黄を確認。`--webgpu` プリセット(`--disable-vulkan-surface` 付き)は GPU canvas が背景色のまま。lvp native 構成では GPU canvas が白 (255,255,255) になる(2D は正常)。`--headed` は Xvfb 未有時は起動失敗、Xvfb 導入後は起動・描画確認。 |
| Firefox (agent-browser 経由) | **Nightly 139.0a1 で COOP/COEP/SAB/共有 Wasm Memory/Worker WebGPU が成立、ただし差異あり** | agent-browser 0.36.0 の対応 engine は chrome/lightpanda(CDP)で Firefox 非対応。Firefox 162 は CDP 廃止で接続不可。CDP が残る Firefox Nightly 139.0a1 (Linux x64, llvmpipe) を `agent-browser --cdp` で操作して実測。共有 Memory/2 Worker/Atomics/Worker 内 WebGPU+OffscreenCanvas は動作。一方 `writeBuffer/writeTexture` の **SAB ビューは Firefox 139 で TypeError**、`adapter.info` は全フィールド空・`isFallbackAdapter: true`、`Atomics.waitAsync` なし、`preferredFormat` は `bgra8unorm`。 |
| Safari | **Linux では検証不可** | Safari は Linux 版がなく、agent-browser の Safari/WebDriver バックエンドは iOS provider(macOS + Xcode + Appium)のみ。したがって Safari の実測は未実施。 |

---

## 1. 実測環境

- 実行ホスト: `Linux DESKTOP-40I7VV8 6.18.68.2-microsoft-standard-WSL2+ #1 SMP PREEMPT_DYNAMIC ... x86_64`、Ubuntu 24.04.5 LTS (WSL2)
- CPU / RAM: AMD Ryzen 9 9950X 16-Core Processor、32 論理 CPU (`nproc`)、`MemTotal` 61 GiB、ブラウザ内 `navigator.hardwareConcurrency = 32`、`navigator.deviceMemory = 32`
- ブラウザ: Chrome for Testing **148.0.7778.96** (`/home/ubuntu/.cache/ms-playwright/chromium-1223/chrome-linux64/chrome`)、UA `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/148.0.0.0 Safari/537.36`、`userAgentData` fullVersionList `Chromium 148.0.7778.96`、platform `Linux x86_64`、`screen 800x600`、`devicePixelRatio 1`
- 自動化: agent-browser 0.36.0、`--webgpu` または同等の明示 `--args`、`--autoplay-policy=no-user-gesture-required`。Headless (`--headless=new`)。
- ページ: `http://127.0.0.1:8787/`(secure context)。全レスポンスに `Cross-Origin-Opener-Policy: same-origin`、`Cross-Origin-Embedder-Policy: require-corp`、`Cross-Origin-Resource-Policy: same-origin` を付与。
- GPU: WebGPU アダプタは **SwiftShader ソフトウェア Vulkan** (`adapter.info = { vendor: "google", architecture: "swiftshader", device: "", description: "" }`)。`/dev/dri` は存在するが、`--use-vulkan=swiftshader` なしの起動でもアダプタは swiftshader だった。物理 GPU の Vulkan/WebGPU 経路は未実測。
- ブラウザ内基本値: `crossOriginIsolated = true`、`typeof SharedArrayBuffer === "function"`、`SharedArrayBuffer` 生成可、`navigator.gpu` あり、`Atomics.wait` / `Atomics.waitAsync` / `Atomics.notify` あり、`OffscreenCanvas` あり。
- 注: `window.__results` の生 JSON は `/tmp/opencode/wasm-spike/result.json` に保存した(一時領域)。

Chrome の起動フラグ(`ps` で確認):

- `agent-browser --webgpu` 使用時: `--enable-unsafe-webgpu --use-angle=vulkan --use-vulkan=swiftshader --use-webgpu-adapter=swiftshader --disable-vulkan-surface ... --headless=new`
- present の視覚確認用(後述): `--webgpu` を付けず `--args '--enable-unsafe-webgpu,--enable-features=Vulkan,--use-angle=vulkan,--use-vulkan=swiftshader,--use-webgpu-adapter=swiftshader,--autoplay-policy=no-user-gesture-required'` を指定(`--disable-vulkan-surface` が付かない)。

---

## 2. 検証結果

### 2.1 a) crossOriginIsolated / SharedArrayBuffer / ブラウザ環境

COOP/COEP ヘッダを返す同一オリジン文書で以下を確認:

```json
{
  "crossOriginIsolated": true,
  "isSecureContext": true,
  "origin": "http://127.0.0.1:8787",
  "typeofSharedArrayBuffer": "function",
  "canCreateSAB": { "ok": true, "byteLength": 16 },
  "userAgent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/148.0.0.0 Safari/537.36",
  "userAgentData": { "brands": [{"brand":"Not/A)Brand","version":"99"},{"brand":"Chromium","version":"148"}], "platform": "Linux", "mobile": false },
  "highEntropy": { "fullVersionList": [{"brand":"Chromium","version":"148.0.7778.96"}], "architecture": "x86", "bitness": "64", "platform": "Linux" },
  "hardwareConcurrency": 32,
  "deviceMemory": 32,
  "hasNavigatorGpu": true,
  "atomics": { "wait": "function", "waitAsync": "function", "notify": "function" }
}
```

- `navigator.gpu` は main / dedicated Worker の双方で利用可能(Worker 側は §2.3)。
- 制約: `http://127.0.0.1` は secure context なので、COOP/COEP が正しく付与されれば crossOriginIsolated になる。実運用の R2/Cloudflare ヘッダは未検証(設計書 §2.6 の Cloudflare 設定待ちの通り)。

### 2.2 b) shared WebAssembly.Memory / Module 共有 / grow / atomics

検証用 wasm (`mem.wasm`, 240 bytes、`gen_wasm.py` で生成):
`(import "env" "memory" (memory 1 256 shared))` を持ち、`add`, `load`, `store`, `atomicWait` (`memory.atomic.wait32`), `atomicNotify` (`memory.atomic.notify`), `atomicAdd` (`i32.atomic.rmw.add`), `memSize`, `grow` を export する。2 本の dedicated Worker が `WebAssembly.Module` と同一 `WebAssembly.Memory` を `postMessage` で受け取り、それぞれ `new WebAssembly.Instance(module, { env: { memory } })` する。

**clone / instantiate 結果**:

```json
{
  "structuredClone": {
    "module": { "ok": true, "isModule": true },
    "sharedMemory": { "ok": true, "isSAB": true, "byteLength": 65536 },
    "nonsharedMemoryWithMax": { "ok": false, "error": "DataCloneError: Failed to execute 'structuredClone' on 'Window': #<Memory> could not be cloned." },
    "nonsharedMemoryNoMax": { "ok": false, "error": "DataCloneError: ... #<Memory> could not be cloned." },
    "nonsharedMemoryPostMessage": { "ok": false, "error": "DataCloneError: Failed to execute 'postMessage' on 'Worker': #<Memory> could not be cloned." },
    "modulePostMessage": { "ok": true },
    "sharedMemoryPostMessage": { "ok": true }
  },
  "workerInit": {
    "wt1": { "memSize": 1, "memoryBufferIsSAB": true, "memoryBufferByteLength": 65536, "moduleIsInstance": true, "atomicWaitType": "function", "atomicNotifyType": "function", "nonsharedMemoryImportError": "LinkError: WebAssembly.Instance(): Import #0 \"env\" \"memory\": mismatch in shared state of memory, declared = 1, imported = 0" },
    "wt2": { "memSize": 1, "memoryBufferIsSAB": true, "memoryBufferByteLength": 65536, "moduleIsInstance": true, "atomicWaitType": "function", "atomicNotifyType": "function", "nonsharedMemoryImportError": "LinkError: ... mismatch in shared state of memory, declared = 1, imported = 0" }
  },
  "crossWorker": {
    "wt1Store_readBack": 287454020,
    "wt2Load": 287454020,
    "mainLoad": 287454020,
    "atomicAddReturns": [0, 5, 12],
    "atomicFinal": 13,
    "consistent": true
  }
}
```

- 同一 Module + 同一 shared Memory を 2 Worker が import instantiate し、`store`/`load`/`atomicAdd` が同一メモリを共有することを確認(`0x11223344 = 287454020`、atomicAdd は 5 → 12 → 13)。
- **非 shared Memory は postMessage/structuredClone 不可**。また shared 宣言した wasm の memory import に非 shared Memory を渡すと `LinkError: mismatch in shared state of memory`。
- `new WebAssembly.Memory({initial:1, shared:true})`(maximum なし)は `TypeError: If shared is true, maximum property should be defined.`(maximum 必須を確認)。
- 共有メモリサイズ上限(Chrome 148 Linux 61GiB 環境の生成可否): `{initial:1, maximum:32768}`(2 GiB)、`{initial:1, maximum:65536}`(4 GiB)、`{initial:8192, maximum:32768}`(512 MiB 初期)、`{initial:16384, maximum:65536}`(1 GiB 初期)はいずれも生成成功(生成時間 0.04〜2.8 ms)。実コミット量・物理メモリ消費・モバイル上限は未検証。

**memory.grow の挙動**:

```json
{
  "growCall": { "returnedPreviousPages": 1, "error": null },
  "sizes": { "oldLenBefore": 65536, "oldLenAfter": 65536, "newLenAfter": 196608, "expectedNewLen": 196608 },
  "oldAndNewIdentity": { "sameObject": false, "oldIsSAB": true, "newIsSAB": true },
  "dataPreserved": { "oldViewReadAt16": 1432778632, "newViewReadAt16": 1432778632, "oldViewByte60000": 238, "newViewByte60000": 238 },
  "newPageRange": { "newBytesZeroAtOldEnd": true, "oldViewLengthStillOld": true, "newViewIndexOldLenValue": 0 },
  "afterGrowWrites": {
    "oldViewWriteAtOldOffsetVisibleInNew": true,
    "newViewWriteAtOldOffsetVisibleInOld": true,
    "oldViewWriteBeyondOldLengthNoThrow": true,
    "oldView100000IsUndefined": true,
    "workerMemoryBufferAfterMainGrow": { "byteLength": 196608, "isSAB": true, "memSize": 3 }
  },
  "workerGrow": {
    "workerResult": { "returnedPreviousPages": 3, "error": null, "oldBufByteLengthAfter": 196608, "oldBufByteLengthBefore": 196608, "newBufByteLength": 262144, "newBufIsSAB": true, "oldViewByteLengthAfter": 196608, "memSize": 4 },
    "mainObservation": { "mainBufferByteLength": 262144, "oldSabByteLengthStill": 65536, "mainBufferIsNewObject": true, "workerMemSizeAfter": 4 }
  },
  "growPastMax": { "error": "RangeError: WebAssembly.Memory.grow(): Maximum memory size exceeded", "byteLengthAfter": 262144 }
}
```

- 設計書 §2.5 の記述どおり: `memory.grow(2)` の戻り値は旧ページ数 1。旧 `memory.buffer` 参照は detach されず **旧 length 65536 のまま**、新 `memory.buffer` は 196608 bytes の別 SAB。旧ビューと新ビューは旧範囲の同一 backing store を共有し、旧ビューから旧範囲への書き込みは新ビューから見え、逆も可。旧ビューは新ページ範囲外(offset 100000 は `undefined`、代入は例外なく無視)。`memory.grow` は Worker から呼んでも main の `memory.buffer` が新長へ更新され、Worker の `memSize` も自動更新される。最大超過は `RangeError`。
- **追加で判明した Chrome 148 の注意点(旧 SAB の clone)**:

```json
{
  "mainOldSabLengthBeforeGrow": 65536,
  "mainOldSabLengthAfterGrow": 65536,
  "mainNewSabLength": 196608,
  "holdOldSabBeforeGrow": { "byteLength": 65536, "viewLength": 65536, "valueAt": 17 },
  "inspectHeldBeforeGrowOldRangeAfterGrow": { "byteLength": 65536, "valueAt": 17 },
  "inspectHeldBeforeGrowNewRangeAfterGrow": { "byteLength": 65536, "valueAt": null },
  "holdOldSabAfterGrow": { "byteLength": 196608, "viewLength": 196608, "valueAt": 34 }
}
```

  - grow **前**に Worker へ渡して保持された旧 SAB は、grow 後も length 65536 のまま(新ページは `null`/範囲外)。
  - 一方、grow **後**に main が保持していた旧 SAB 参照(`byteLength === 65536`)を `postMessage`/`structuredClone` で複製すると、**複製側 SAB の byteLength は現在の backing store 長 196608 になる**(main 側の旧 SAB の `byteLength` は 65536 のまま)。`structuredClone(oldSab)` の単体確認でも `{oldLen:65536, newLen:196608, cloneLen:196608}` を再現した。
  - 帰結: 旧 SAB を clone して別 Worker に配る経路に依存せず、**Memory 自体を共有するか、grow 後に `memory.buffer` を再取得して `(offset, len)` を世代/現在長で検証する**設計が安全(設計書 §2.5 の「view を grow 後に取り直す」方針を強く裏付ける)。

**Atomics.wait / notify レイテンシ(概算)**:

2 本の dedicated Worker 間で、pinger が `Atomics.store(seq)` + `Atomics.notify(seq)` → ponger が `Atomics.wait(seq)` 起床 → `Atomics.store(ack)` + `Atomics.notify(ack)` → pinger が `Atomics.wait(ack)` 起床、を 1000 回繰り返した 1 往復(2 回の wake を含む)の実測。wasm 版は `memory.atomic.wait32` / `memory.atomic.notify` を共有 Memory 上で同様に往復。

| 実装 | 計測回 | p50 RTT | p95 RTT | avg RTT | max RTT |
|---|---:|---:|---:|---:|---:|
| JS `Atomics.wait` / `notify` (run 1) | 1000 | 70 µs | 95 µs | 71.3 µs | 200 µs |
| JS `Atomics.wait` / `notify` (run 2) | 1000 | 65 µs | 100 µs | 72.0 µs | 225 µs |
| wasm `memory.atomic.wait32` / `notify` (run 1) | 1000 | 60 µs | 85 µs | 64.8 µs | 340 µs |
| wasm `memory.atomic.wait32` / `notify` (run 2) | 1000 | 65 µs | 95 µs | 69.7 µs | 445 µs |

- 1 往復 = wake 2 回なので、単方向の起床レイテンシ概算は **約 30〜40 µs**。ただし WSL2 仮想化下・32 論理コア・headless / SwiftShader 環境の値で、`performance.now()` の分解能は約 5 µs 観測(値が 5 µs 刻み)。物理マシン/モバイル/高負荷時は異なり得る。タイムアウトは 0 件。
- misaligned: `memory.atomic.wait32` を 4-byte 非アラインアドレス 1 で呼ぶと `RuntimeError: operation does not support unaligned accesses`(自然アラインメント必須を確認)。
- main thread の `Atomics.wait(new Int32Array(sab), 0, 1, 0)` は **`TypeError: Atomics.wait cannot be called in this context`**。Chrome 148.0.7778.96 Linux headless では main thread 同期 wait は未利用可(設計書 §2.6 の v1 方針と整合)。

### 2.3 c) Worker 内 WebGPU / OffscreenCanvas / SAB アップロード / GPU オブジェクト postMessage

main の `<canvas>` を `transferControlToOffscreen()` し、`worker.postMessage({canvas: offscreen}, [offscreen])` で transfer(transfer list に含めない場合は `DataCloneError: ... OffscreenCanvas could not be cloned because it was not transferred`)。Worker 内で以下を実測:

```json
{
  "env": { "hasNavigatorGpu": true, "hasOffscreenCanvas": true, "crossOriginIsolated": true },
  "adapter": { "ok": true, "elapsed_ms": 4.015, "info": { "vendor": "google", "architecture": "swiftshader", "device": "", "description": "" }, "isFallbackAdapter": null },
  "device": { "ok": true, "elapsed_ms": 1.44, "hasQueue": true },
  "canvasContext": { "hasGpuContext": true, "contextCtor": "GPUCanvasContext", "canvasIsOffscreenCanvas": true, "preferredFormat": "rgba8unorm", "configureOk": true },
  "pipelineAsync": { "ok": true, "elapsed_ms": 6.07, "validationError": null },
  "initialTexture": { "width": 64, "height": 64, "format": "rgba8unorm", "usage": 17 },
  "renderPresent": {
    "ok": true,
    "validationError": null,
    "onSubmittedWorkDone_ms": 12.14,
    "cornerPixel": [64, 128, 191, 255],
    "centerPixel": [255, 0, 0, 255]
  },
  "sabWriteBuffer": { "accepted": true, "mapAsyncOk": true, "mapAsync_ms": 0.405, "readFirstU32": "0xdeadbeef" },
  "sabWriteTexture": { "accepted": true, "mapAsync_ms": 1.67, "pixel0": [10, 20, 30, 255] }
}
```

- Worker 内で `navigator.gpu.requestAdapter()` → `requestDevice()` 成功(アダプタは SwiftShader ソフトウェア Vulkan、features には `timestamp-query`, `subgroups` 等を含む)。
- OffscreenCanvas transfer 後、Worker 内 `getContext('webgpu')` は `GPUCanvasContext` を返し、`configure({ device, format: 'rgba8unorm', alphaMode: 'opaque', usage: RENDER_ATTACHMENT | COPY_SRC })` 成功。
- WGSL の頂点/フラグメントシェーダで三角形を描画(clear color `{0.25,0.5,0.75,1}`、三角形色赤)し、`copyTextureToBuffer` + `mapAsync` で readback: 左上 clear 画素 `[64,128,191,255]`、中央三角形画素 `[255,0,0,255]`。validation error scope は null。
- Promise 解決: Worker 内で `device.createRenderPipelineAsync`(6.07 ms)、`device.queue.onSubmittedWorkDone`(12.14 ms)、`GPUBuffer.mapAsync`(0.405 ms)がすべて resolve。WebGPU の非同期 API が Worker のイベントループで進行することを確認(ただし後述の「同 Worker で wasm がブロッキング実行中」の条件は未検証)。
- **SAB ビュー直接渡し**: `SharedArrayBuffer` 上の `Uint8Array` を `queue.writeBuffer` に渡し、`copyBufferToBuffer` → `mapAsync` readback で `0xdeadbeef` を確認。`writeTexture` にも SAB ビューの RGBA 4×4 を渡し、readback 画素 `[10,20,30,255]` を確認(Chrome 148 Worker で `AllowSharedBufferSource` が受理されることを実証)。ブラウザ内部のコピー量・性能は未計測。
- **GPU オブジェクトの postMessage / structuredClone**: Worker 内で各オブジェクトを `structuredClone()` と `self.postMessage({obj})` に供した結果、全オブジェクトが失敗し、main 側に clone メッセージは届かなかった。

```json
{
  "GPUDevice": "DataCloneError: ... GPUDevice object could not be cloned.",
  "GPUQueue": "DataCloneError: ... GPUQueue object could not be cloned.",
  "GPUBuffer": "DataCloneError: ... GPUBuffer object could not be cloned.",
  "GPUTexture": "DataCloneError: ... GPUTexture object could not be cloned.",
  "GPUCanvasContext": "DataCloneError: ... GPUCanvasContext object could not be cloned.",
  "GPUShaderModule": "DataCloneError: ... GPUShaderModule object could not be cloned.",
  "GPURenderPipeline": "DataCloneError: ... GPURenderPipeline object could not be cloned.",
  "GPUAdapter": "DataCloneError: ... GPUAdapter object could not be cloned."
}
```

  main realm で `requestDevice()` した `GPUDevice`/`GPUBuffer` の `structuredClone()` も同様に `DataCloneError` を確認。したがって GPU 所有者を 1 Worker に固定する設計(§0 原則 2、§1.2、§1.4)と整合する。

**present(画面表示)についての重要な環境差**:

- `agent-browser --webgpu` は起動フラグに **`--disable-vulkan-surface`** を追加する。このフラグ付きの headless Chrome では、WebGPU の submit/readback は成功し `onSubmittedWorkDone` も解決するが、**スクリーンショット上の WebGPU キャンバス(Worker 所有 OffscreenCanvas だけでなく main スレッド WebGPU canvas も)は透明/黒のまま描画されない**ことを確認した(2D の main canvas と Worker transfer した OffscreenCanvas 2D は描画される)。
- 同じ SwiftShader 構成で `--disable-vulkan-surface` を外したフラグ(`--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --use-vulkan=swiftshader --use-webgpu-adapter=swiftshader`)で起動すると、**Worker 所有 OffscreenCanvas の WebGPU 描画がスクリーンショットに表示され**、clear 領域 `[64,128,191]`、中央の三角形 `[255,0,0]` を画素で確認できた。
- 帰結: present は API レベル(検証 error なし、submit、readback、`onSubmittedWorkDone`)で成立。可視表示も `--disable-vulkan-surface` を外した headless SwiftShader 構成で確認できた。ただし、これは headless のソフトウェア Vulkan 経路であり、実ディスプレイ/物理 GPU の compositor 経路は未検証。

### 2.4 d) Worker 所有 OffscreenCanvas のリサイズ挙動

Worker 内で Worker 所有 OffscreenCanvas の `width`/`height` を変更しつつ WebGPU 描画を継続する 3 パターンを実施:

| パターン | 回数 | サイズ不一致 | validation error | exception | device lost |
|---|---:|---:|---:|---:|---|
| A: リサイズ + `ctx.configure` + 描画 submit + `onSubmittedWorkDone` 待ち | 12 | 0 | 0 | 0 | なし |
| B: リサイズ + 再 configure なしで描画 submit(待ちなし連続) | 30 | 0 | 0 | 0 | なし |
| C: submit 直後(未完了)にさらにリサイズ + `getCurrentTexture` | 8 | 0 | 0 | 0 | なし |

- 各リサイズ後の `getCurrentTexture().width/height` は新しい `canvas.width/height` と一致。`device.lost` Promise はテスト中・終了時とも未解決、`uncapturederror` なし、最終 `finalPresent` も成功。
- 設計書記載の既知 Chrome バグ(issue 557281760、Worker 所有 OffscreenCanvas のリサイズ中のデバイス喪失)は、**この環境(Chrome 148.0.7778.96 Linux headless + SwiftShader)では再現しなかった**。ただし issue の再現条件(特定サイズ、実 GPU/compositor、プラットフォーム差)が不明なため、**バグ修正の証明ではない**。設計方針「リサイズはフレーム完了/fence 待ち+再作成経路を用意」は維持すべき。

### 2.5 e) AudioWorklet の SAB 読み書きと Atomics.wait

realtime `AudioContext({sampleRate:48000})` を `running` にし、`audioWorklet.addModule('/worklet.js')` 後、`AudioWorkletNode` に `processorOptions: {sab}` で `SharedArrayBuffer(64)` を渡した。Processor の `process()` 初回呼び出しで結果を `port.postMessage`:

```json
{
  "realtime": {
    "ok": true,
    "renderInfo": { "contextStateBefore": "running", "contextStateAfter": "running" },
    "worklet": {
      "haveSharedArrayBuffer": true,
      "sabIsInstance": true,
      "sabByteLength": 64,
      "readValueAt0": 4660,
      "readValueAt2": 7,
      "atomicsStoreWorked": true,
      "notifyResult": 0,
      "waitType": "function",
      "waitAsyncType": "function",
      "notifyType": "function",
      "waitTimeout0": { "error": "TypeError: Atomics.wait cannot be called in this context" },
      "waitTimeout5": { "error": "TypeError: Atomics.wait cannot be called in this context" },
      "waitNotEqual": { "error": "TypeError: Atomics.wait cannot be called in this context" },
      "waitAsyncCall": { "async": false, "valueType": "string", "valueIsPromise": false, "value": "not-equal" },
      "hasPerformance": false,
      "hasDateNow": true,
      "mainObservedSab4After": 23130,
      "sabWrittenVisibleToMain": true
    }
  }
}
```

- **SAB は読める**: `sab instanceof SharedArrayBuffer === true`、`Int32Array(sab)[0]` で main が書いた `0x1234 = 4660` を読み取り、`[2]` の 7 も読めた。
- **SAB は書ける**: Processor 内で `Atomics.store(ia, 4, 0x5a5a)` → main 側で `ia[4] === 23130` を確認。`Atomics.notify` は関数として存在し呼び出し可能(返り値 0)。
- **`Atomics.wait` は使えない**: timeout 0、timeout 5ms、not-equal 即時、いずれも `TypeError: Atomics.wait cannot be called in this context`。したがって、設計書 §1.2 / §2.4 / §2.6 の「AudioWorklet は Atomics.wait せず非ブロッキング読み出し」は実測でも正しい。
- 補足: AudioWorkletGlobalScope では `performance` は undefined(`Date.now` は利用可能)。`Atomics.waitAsync` は存在し、`Atomics.waitAsync(ia, 2, 999, 0)` は即時 `{async:false, value:"not-equal"}` を返した(async Promise 経路・待機可能値での挙動は未検証)。リアルタイム性(under-run/音切れ)やリング運用時の挙動は未検証。

---

## 3. 設計書 `docs/design/11-multithreaded-runtime.md` への反映

検証対象記述に**誤りはなし**。以下の裏付け・注意点を設計書へ追記した:

1. ヘッダの関連文書に V12 を追加し、ステータスに「§1.4/§2/§5.3 の一部を V12 で実機検証済み」を追記。
2. §1.4:
   - OffscreenCanvas transfer list 必須(未指定は DataCloneError)。
   - GPU オブジェクトの `postMessage`/`structuredClone` 失敗(DataCloneError)を Chrome 148 Linux で確認。
   - `writeBuffer`/`writeTexture` の SAB ビュー受理と readback 一致を Chrome 148 Worker で確認(内部コピー/性能は未計測のまま)。
   - Worker 内 `createRenderPipelineAsync`/`mapAsync`/`onSubmittedWorkDone` の Promise 解決を確認。
   - ブラウザ対応: Chrome 148.0.7778.96 Linux headless + SwiftShader で Worker 内 WebGPU + OffscreenCanvas の一連の動作を確認。Firefox/Safari は未検証のまま。リサイズ既知バグは同環境では 50 回のリサイズで再現せず(実 GPU/他 OS は未検証)。
3. §2.5: grow 後の旧 SAB を後から `structuredClone`/`postMessage` すると Chrome 148 では複製側が現在の backing store 長になる注意点と、Memory 共有/`memory.buffer` 再取得+世代検証を推奨する注記を追加。
4. §2.6:
   - main thread `Atomics.wait` は Chrome 148.0.7778.96 Linux でも `TypeError: Atomics.wait cannot be called in this context`(提案未出荷を確認)。
   - AudioWorkletGlobalScope で SAB 読み書き・`Atomics.store`/`notify` は可、`Atomics.wait` は `TypeError`、`performance` は undefined、`Atomics.waitAsync` は存在(即時結果のみ確認)。
   - shared Memory の clone 成功、非 shared の DataCloneError、shared import への非 shared Memory 渡しで LinkError を追記。
5. §5.3: 項目 2・3・5・6 に V12 実測結果と残る未検証範囲を追記。項目 9 として「Worker イベントループを wasm がブロッキング実行している間の WebGPU Promise 解決・SAB 応答」を未検証として追加。
6. V12 追加検証(§7)を反映: §0 原則 4・§1.4 に Firefox Nightly 139 の Worker WebGPU/OffscreenCanvas 動作と **SAB ビュー writeBuffer/writeTexture の Firefox TypeError(機能検出+コピー fallback 必須)**、Firefox の adapter.info 空/preferredFormat 差、Chrome の lvp 非採用(SwiftShader フォールバック)と present のフラグ差を追記。§2.5 に Firefox の旧 SAB clone 長差分、§2.6 に Firefox の main thread `Atomics.wait` メッセージ・`Atomics.waitAsync` なし・Offline AudioWorklet の `Atomics.wait` 挙動を追記。§5.2 に `AllowSharedBufferSource` 実装差リスク、§5.3 項目 2・3・6 を更新し項目 10(物理 GPU/Chrome アダプタ/present)を追加。ヘッダのステータスも更新。

---

## 4. 制約と未検証事項

### 4.1 この環境で確認できたこと
- Chrome 148 (Linux/WSL2, headless, SwiftShader) における COOP/COEP → crossOriginIsolated → SAB 利用。
- shared `WebAssembly.Memory` + 同一 `WebAssembly.Module` の 2 Worker での instantiate・メモリ共有・atomic RMW・`memory.atomic.wait32`/`notify` の実働とレイテンシ概算。
- `memory.grow` の旧/新 SAB 挙動(旧 SAB 参照・旧 SAB 事前共有 vs grow 後 clone の差)、grow 後 max 超過 RangeError。
- Worker 内 `navigator.gpu` → `requestAdapter` → `requestDevice`、OffscreenCanvas transfer → `getContext('webgpu')` → `configure` → 描画/readback、`createRenderPipelineAsync`/`mapAsync`/`onSubmittedWorkDone` 解決、SAB ビューの `writeBuffer`/`writeTexture`、GPU オブジェクトの clone 不可、Worker OffscreenCanvas リサイズ 50 回での device lost なし。
- `--disable-vulkan-surface` を外した headless SwiftShader 構成での worker WebGPU OffscreenCanvas のスクリーンショット可視描画。
- realtime `AudioContext` の AudioWorkletProcessor 内での SAB 読み書き、`Atomics.wait` の TypeError と `Atomics.notify`/`waitAsync` の存在。

### 4.2 未検証(または条件付き)
- **Firefox / Safari / Edge(実機)、Windows/macOS、モバイル**: Firefox は追加検証(§7.3)で **Nightly 139.0a1 (Linux x64, headless, Mesa lavapipe)** を `agent-browser --cdp` 経由で実測した。現行 Firefox 162 は CDP が廃止され agent-browser 0.36.0 では駆動できず、Safari は Linux 版がなく agent-browser の Safari/WebDriver は iOS provider(macOS + Xcode)のみ。Windows/macOS/Edge/モバイルは未検証。
- **物理 GPU の WebGPU**: この環境は WSL2 の `vgem` 仮想 DRM のみ(`/sys/class/drm/card0 -> faux/vgem`)で物理 GPU がなく、Chrome の WebGPU アダプタは各種フラグ・ICD 切替後も SwiftShader のまま(§7.2)。別ソフトウェア実装の Mesa llvmpipe/lavapipe は Chrome では WebGL/ANGLE にのみ採用され、WebGPU では外部テクスチャ対応チェック(`SupportsExternalImages`、`VK_KHR_external_semaphore_fd` 欠如)で弾かれる。Firefox Nightly 139 の WebGPU は llvmpipe のフォールバックアダプタで動作した。実 GPU(および実ディスプレイ compositor)での Worker WebGPU / present / リサイズ挙動は未検証。
- **`agent-browser --webgpu` の既定フラグ**: `--disable-vulkan-surface` が付くため、headless screenshot では WebGPU キャンバスが表示されない(API/readback は成功)。可視確認には明示 `--args` でフラグを外す必要がある。§7.4 で SwiftShader 明示 args の headless/headed(Xvfb) 描画を再確認。lvp native 構成では GPU canvas が白になる。`--webgpu` と `--args` で `--use-vulkan`/`--use-webgpu-adapter` を上書きすると重複スイッチになり WebGL コンテキストが失敗したため、native Vulkan 検証は `--webgpu` を付けない明示 `--args` で行う。
- **Worker ごとの複数 GPUDevice とメモリ使用量**: 1 Worker で 1 device のみ検証。複数 Worker が各自の device を作る場合の挙動・GPU/CPU メモリ消費は未計測。
- **wasm 実行スレッドが Worker のイベントループをブロック中の WebGPU Promise / SAB 応答**: 設計書 §1.2 の「ブロッキング wasm pthread と WebGPU Promise の同居は難しい」は、今回の検証では非ブロッキング Worker で Promise 解決を確認しただけ。実際に wasm `unreachable`/無限ループで JS を塞いだ状態での `mapAsync` 停止は未計測。
- **AudioWorklet 内の wasm `memory.atomic.wait`**: 未検証(Chrome は JS `Atomics.wait` の TypeError のみ確認)。§7.3 の Firefox Nightly 139 は headless で realtime AudioContext が suspended のまま resume タイムアウトし、OfflineAudioContext の AudioWorkletGlobalScope では `Atomics.wait` が TypeError にならず(`waitNotEqual` が `timed-out`)、`Atomics.waitAsync` は undefined だった。`Atomics.waitAsync` の Promise 解決経路、実時間オーディオの under-run/音切れ、PCM リング運用は未検証。
- **`writeBuffer`/`writeTexture` の内部コピー量・スループット**: 受理と正しさのみ確認。1080p テクスチャや大容量バッファでの性能特性、SAB 直接渡しの実コストは未計測。**ブラウザ差**: Firefox Nightly 139.0a1 では SAB ビューを渡すと `TypeError: ... can't be a SharedArrayBuffer or an ArrayBufferView backed by a SharedArrayBuffer` になった(§7.3)。SAB ビュー受理の機能検出と非共有バッファへのコピーへのフォールバックが必要。
- **共有メモリの最大/実消費**: max 4 GiB・initial 1 GiB の生成は成功したが、実際のコミット/ページフォールト、長時間保持、低メモリ端末/モバイル、WASM 4 GiB 空間の実用上限は未検証。
- **既知リサイズバグ(issue 557281760)**: 再現せず。再現条件が不明なため、実 GPU/Chrome の他バージョン/OS での検証が必要。
- **WebGPU adapter/device の挙動・機能差**: SwiftShader の features/limits は実 GPU と異なる。`preferredFormat` は Chrome 148 で `rgba8unorm`、Firefox Nightly 139 で `bgra8unorm` だった(format を決め打ちしない)。Firefox Nightly 139 の `adapter.info` は vendor/architecture/device/description がすべて空文字列、`isFallbackAdapter: true`、adapter features は 8 項目、device features は空配列だった(§7.3)。Firefox Nightly 139 は `navigator.gpu`/`requestAdapter` が `--cdp` 経由でも利用できたが、Firefox 140 Beta/Release は Linux で WebGPU が Nightly 以外 ForceDisable(`WEBGPU_DISABLE_RELEASE_OR_NON_WINDOWS_EARLY_BETA`)だった。
- **TLS リロケーション・atomic 命令の lifter 変換・例外/LSDA 等**: 本スパイクの wasm は手書きの小モジュールであり、lifter-core / runtime-threads の実装は対象外(§5.3 項目 1・4・7・8 は別途)。
- **実 R2/Cloudflare の COOP/COEP/CORS/ACE 設定**: ローカル静的サーバでのみ確認。

---

## 5. 再現手順

検証ハーネスは `/tmp/opencode/wasm-spike/` に置いた(一時領域):

- `server.py`: `Cross-Origin-Opener-Policy: same-origin`、`Cross-Origin-Embedder-Policy: require-corp`、`Cross-Origin-Resource-Policy: same-origin`、`Cache-Control: no-store` を付与する Python HTTP サーバ(127.0.0.1:8787)。
- `gen_wasm.py` → `mem.wasm`: shared memory import + `memory.atomic.wait32`/`notify` + `i32.atomic.rmw.add` を持つ 240 bytes の wasm を手書き生成。
- `index.html` + `tests.js`: 全テストを順に実行し `window.__results` / `window.__state` に結果を格納。
- `worker-threads.js`: module/memory の postMessage clone 可否、2 Worker instantiate、store/load/atomic、grow、JS/wasm ping-pong、misaligned wait を実行。
- `worker-gpu.js`: Worker 内 WebGPU(adapter/device/canvas/pipeline/draw/readback/mapAsync/onSubmittedWorkDone/SAB writeBuffer/writeTexture/gpu object clone/リサイズ 3 パターン/present)。
- `worklet.js`: AudioWorkletProcessor 内での SAB 読み書き・Atomics.wait/waitAsync/notify 確認。
- `present-test.html` + `present-worker-2d.js` / `present-worker-gpu.js`: 2D/WebGPU の main/Worker present 切り分け用(切り分けに使用)。

主要コマンド:

```bash
cd /tmp/opencode/wasm-spike
python3 server.py 8787 > server.log 2>&1 &
curl -sI http://127.0.0.1:8787/ | rg 'Cross-Origin-'

# 1) API/readback 中心(--webgpu フラグあり)
agent-browser --session spike --webgpu \
  --args '--autoplay-policy=no-user-gesture-required' \
  open http://127.0.0.1:8787/
agent-browser --session spike eval 'JSON.stringify(window.__state)'
# window.__state.done === true を確認後
agent-browser --session spike eval 'window.__resultsText' > /tmp/opencode/wasm-spike/raw_eval.txt

# 2) present の視覚確認(--disable-vulkan-surface を外す。--webgpu を付けず明示 args)
agent-browser --session spike2 \
  --args '--enable-unsafe-webgpu,--enable-features=Vulkan,--use-angle=vulkan,--use-vulkan=swiftshader,--use-webgpu-adapter=swiftshader,--autoplay-policy=no-user-gesture-required' \
  open http://127.0.0.1:8787/
agent-browser --session spike2 screenshot /tmp/opencode/wasm-spike/page_present.png
```

- `window.__results` の主な確認点: `a_env.crossOriginIsolated === true`、`b_wasmThreads.crossWorker.consistent === true`、`b_wasmThreads.memoryGrow.summary`、`b_wasmThreads.atomicsWaitNotifyJs` / `atomicsWaitNotifyWasm`、`cd_gpu.steps.renderPresent` / `sabWriteBuffer` / `sabWriteTexture` / `postMessageProbes` / `resize`、`e_audioWorklet.realtime.worklet.waitTimeout0.error`。
- screenshot の画素確認: `page_present.png` の Worker canvas 領域で clear 画素 `(64,128,191)`、中央三角形 `(255,0,0)` を確認(座標系はウィンドウサイズ 1280×720、ヘッドレス画面 800×600 の環境依存)。
- `--webgpu` 付き環境で screenshot を撮っても WebGPU canvas が黒くなる場合は、`--disable-vulkan-surface` の有無を確認する。

---

## 6. 参照

- 設計書: `docs/design/11-multithreaded-runtime.md` §1.2 / §1.4 / §2.1 / §2.4 / §2.5 / §2.6 / §5.3
- 関連検証: `docs/verification/10-threading-analysis.md`
- 既存の調査 URL: 設計書 §6 の WebGPU 仕様 / gpuweb issue #354 / #4244 / Chrome issue 557281760 / WebAssembly threads Overview / MDN `WebAssembly.Memory.grow` / WebAudio issue #1848 / WHATWG HTML issue #12570

---

## 7. 追加検証 (2026-12-27): Firefox Nightly / Vulkan ICD 切替 / present・スクリーンショット

§4.2 の未検証・条件付き項目のうち、この Linux 環境で追加検証可能な範囲を実測した。ブラウザ操作は引き続き **agent-browser CLI (0.36.0)** のみを使用した。Firefox は agent-browser が直接対応しないため、CDP が残る Firefox Nightly を別途起動して `agent-browser --cdp` で eval した(§7.1)。Chrome の ICD 切替・present 確認用に `/tmp/opencode/wasm-spike/gpu-probe.html` / `gpu-probe-worker.js` を追加した(一時領域)。

### 7.1 agent-browser の対応ブラウザ/provider と Firefox 接続可否

- agent-browser 0.36.0 の組み込み engine は **chrome(既定)と lightpanda のみ**(README: "Supported browsers: Chromium/Chrome (via CDP) and Safari (via WebDriver for iOS)")。`--provider` は ios / browserbase / kernel / browseruse / browserless / agentcore とプラグイン。Safari は **iOS provider(macOS + Xcode + Appium 必須)** で、Linux 上で Safari を起動する手段はない。
- Firefox を `--executable-path` で指定すると Firefox 本体は起動するが、agent-browser は Chrome の `DevToolsActivePort` / CDP エンドポイントを待ってタイムアウトする。
  - **Firefox 162.0.2 (現行 Release)**: `--remote-debugging-port=9222` は **WebDriver BiDi のみ**(ログ: `WebDriver BiDi listening on ws://127.0.0.1:9222`)。`cdp` は Firefox 141 で削除済みで `/json/version`・`/json/list` は 404。`remote.active-protocols` は 162 では廃止済み。agent-browser では駆動できない。
  - **Firefox 140.0 / 140.0b1 (Linux x64)**: profile の `user.js` に `user_pref("remote.active-protocols", 3);` を入れると CDP が有効になり、`agent-browser --cdp 9223` で `eval` / `tab list` が動作した。ただし `agent-browser open` は load 待ちでタイムアウトし、`agent-browser screenshot` は `CDP error (Page.captureScreenshot): fromSurface not supported` で失敗した。ページは Firefox の起動 URL でロードし、評価は `agent-browser --cdp` 経由で行った。
  - **Firefox Nightly 139.0a1 (2025-04-01-mozilla-central, Linux x64)**: 上記と同じ `--cdp` 経路で動作。CDP が残る最後の系列(140 系)かつ Linux で WebGPU が Nightly 有効なビルドとして、以下の実測に使用した。プロファイルには `dom.webgpu.enabled=true`, `dom.webgpu.workers.enabled=true`, `gfx.webgpu.ignore-blocklist=true`, `fission.webContentIsolationStrategy=0`, `fission.bfcacheInParent=false` を設定。
  - **Firefox 140.0 / 140.0b1 の WebGPU**: Linux の非 Nightly ビルドは `gfxPlatform::InitWebGPUConfig` で ForceDisable(`WEBGPU_DISABLE_RELEASE_OR_NON_WINDOWS_EARLY_BETA`)される。`dom.webgpu.enabled=true` にすると `navigator.gpu` は生えるが、`requestAdapter()` は 140.0 で `NotSupportedError: WebGPU is not yet available in Release or late Beta builds.`、140.0b1 で `NotSupportedError: WebGPU is disabled by blocklist.` になった(`gfx.webgpu.ignore-blocklist` / `gfx.webgpu.force-enabled` を入れても同じ)。

### 7.2 Chrome の Vulkan ICD / lvp (Mesa lavapipe) 比較

環境: WSL2 Linux x64。`/dev/dri/card0`・`/dev/dri/renderD128` は `faux_driver`(vgem)で、`/sys/class/drm/card0 -> ../../devices/faux/vgem/drm/card0`。**物理 GPU は存在しない**。`/usr/share/vulkan/icd.d/` には lvp( Mesa 25.2.8、llvmpipe LLVM 20.1.2、Vulkan 1.4.318)、intel、radeon、intel_hasvk、asahi、gfxstream、nouveau、virtio の JSON があるが、実機に紐づくのは lvp のみ。

`gpu-probe.html`(main + Worker の `requestAdapter({})` / `{forceFallbackAdapter:true}` / `{powerPreference:...}`、WebGL renderer、Worker の簡易 WebGPU 描画)で確認:

| 構成 | WebGL / ANGLE renderer | WebGPU adapter.info (main / Worker) | 備考 |
|---|---|---|---|
| `--webgpu`(プリセット) | `ANGLE (Mesa, Vulkan 1.4.318 (llvmpipe ...), llvmpipe)` | `vendor:"google", architecture:"swiftshader", device:"", description:""` | features 18 項目、limits `maxTextureDimension2D 8192 / maxBufferSize 1 GiB / maxComputeWorkgroupsPerDimension 65535 / maxColorAttachments 8`、`isFallbackAdapter` は undefined(null 扱い) |
| `VK_ICD_FILENAMES=VK_DRIVER_FILES=lvp_icd.json` + `--args '--enable-unsafe-webgpu,--enable-features=Vulkan,--ignore-gpu-blocklist,--use-angle=vulkan,--use-vulkan=native,--use-webgpu-adapter=default'` | 同上(llvmpipe) | 同上(**SwiftShader のまま**) | Worker も同じ。`preferredFormat` は `rgba8unorm`(worker-gpu テスト)。features/limits は上と同一 |
| 上記 + `--webgpu` プリセットを併用し `--args` で `--use-vulkan=native,--use-webgpu-adapter=default` を追加 | **no webgl context** | SwiftShader | ps 上で `--use-vulkan`/`--use-webgpu-adapter` が重複。プリセットと `--args` の混在は避け明示 args を使う |
| `intel_icd.json` / `radeon_icd.json` に限定 + 上記 native flags | no webgl context | main は設定により SwiftShader / null、Worker は SwiftShader 取得後に `OperationError: A valid external Instance reference no longer exists.` | 実機なしのため ICD 初期化不可 |
| `VK_ICD_FILENAMES` 未指定 + 上記 native flags | llvmpipe | SwiftShader | loader が system ICD を列挙し llvmpipe を選択 |

- **Chrome WebGPU が lvp を選ばない理由(確認した挙動と一致)**: Chromium の `WebGPUDecoderImpl::CreatePreferredAdapter` は `WebGPUAdapterSupportsExternalTextures(native_adapter) || is_swiftshader` を満たすアダプタのみ採用し、無ければ `--enable-unsafe-webgpu` 時に SwiftShader フォールバックを試す実装。Dawn の Vulkan `SupportsExternalImages()` は外部メモリと外部セマフォ(`external_semaphore::Service`、Linux では `VK_KHR_external_semaphore_fd`)の両方を要求する。`chrome://gpu` の llvmpipe Vulkan 拡張一覧には `VK_KHR_external_memory_fd` と `VK_EXT_external_memory_dma_buf` はあるが **`VK_KHR_external_semaphore_fd` が無く**、`supportsExternalSemaphoreFd` も Disabled だった。したがってこの環境の Chrome 148 では lvp を WebGPU アダプタにできず、SwiftShader が唯一の WebGPU 経路になる。**物理 GPU の WebGPU 経路は依然未検証**。
- Firefox Nightly 139 は Chrome と別実装の wgpu を使い、この lvp(llvmpipe)をフォールバックアダプタとして WebGPU に採用できた(§7.3)。

### 7.3 Firefox Nightly 139.0a1 (Linux x64, headless) の実測

`worker-threads.js` / `worker-gpu.js` / `worklet.js` を含む既存 `index.html` を Firefox 139.0a1 で実行し、`agent-browser --session ffn --cdp 9225 eval 'JSON.stringify({state:window.__state,results:window.__results})'` で回収した。

**a) 環境・共有 wasm**

| 項目 | Firefox Nightly 139.0a1 |
|---|---|
| COOP/COEP | `crossOriginIsolated: true`、`SharedArrayBuffer` 生成可(`slice` あり) |
| Shared wasm | `WebAssembly.Module` と shared `WebAssembly.Memory` の `structuredClone`/`postMessage` 成功。非 shared Memory は `DataCloneError: WebAssembly.Memory object could not be cloned.`(Chrome とメッセージ差あり) |
| 2 Worker instantiate | 同一 Module + 同一 shared Memory で 2 Worker が instantiate、`store/load/atomicAdd` 一致(`consistent: true`、atomicAdd `[0,5,12]` → 最終 13)。shared 宣言モジュールへの非 shared import は `LinkError: imported unshared memory but shared required` |
| `memory.grow` | 旧 view は旧 length 65536 のまま、新 `memory.buffer` は 196608、backing store の旧データ保持、Worker の `memory.buffer` も自動更新。**grow 後に旧 SAB を clone しても複製側は旧 length 65536 のまま**(Chrome 148 の「複製側は現在長 196608」と逆)。max 超過は同様に失敗 |
| JS `Atomics.wait/notify` (2 Worker, 1000 往復) | p50 60 µs、p95 100 µs、avg 68.14 µs、min 20 / max 240 µs、timeouts 0 |
| wasm `memory.atomic.wait32/notify` (1000 往復) | p50 60 µs、p95 100 µs、avg 69.64 µs、min 40 / max 260 µs、timeouts 0 |
| main thread `Atomics.wait` | `TypeError: waiting is not allowed on this thread` |
| `Atomics.waitAsync` | main / worklet で `undefined` |

**b) Worker 内 WebGPU + OffscreenCanvas(cd_gpu)**

| 項目 | Firefox Nightly 139.0a1 |
|---|---|
| Worker `navigator.gpu` / adapter / device | あり。adapter ok(`elapsed_ms: 30.14`)、`isFallbackAdapter: true`、`info: {vendor:"", architecture:"", device:"", description:"", subgroupMinSize:4, subgroupMaxSize:128}`(全文字列空)。features 8 項目(`depth-clip-control`, `depth32float-stencil8`, `texture-compression-bc`, `timestamp-query`, `indirect-first-instance`, `rg11b10ufloat-renderable`, `bgra8unorm-storage`, `float32-filterable`)、limits `maxTextureDimension2D 16384 / maxBufferSize 1 GiB`。device ok(`features: []`, limits `8192 / 256 MiB`) |
| OffscreenCanvas / context | `OffscreenCanvas.getContext('webgpu')` あり、`configure` ok、`preferredFormat: "bgra8unorm"` |
| 描画 / readback / Promise | `createRenderPipelineAsync` 解決(1.54 ms)、clear+三角形描画、`mapAsync` / `onSubmittedWorkDone` 解決。cornerPixel `[191,128,64,255]`(BGRA の青 clear)、centerPixel `[0,0,255,255]`(BGRA の赤三角形) |
| **SAB ビューの writeBuffer / writeTexture** | **拒否**: `TypeError: GPUQueue.writeBuffer: ArrayBufferView branch of (ArrayBufferView or ArrayBuffer) can't be a SharedArrayBuffer or an ArrayBufferView backed by a SharedArrayBuffer`(writeTexture も同文)。**Chrome 148 と異なる**ため、SAB 直接渡しの機能検出と非 shared コピーへのフォールバックが必要 |
| GPU オブジェクト clone/postMessage | `GPUDevice/GPUQueue/GPUBuffer/GPUTexture/GPUCanvasContext/GPUShaderModule/GPURenderPipeline/GPUAdapter` すべて `DataCloneError: ... object could not be cloned.` |
| リサイズ(再 configure 12 / 連続 30 / submit 中 8) | size mismatch・validation error・exception・device lost すべて 0 |
| final present | ok(`192x128`)、device lost なし、uncaptured error 0、合計 564.44 ms |
| ICD 切替 | `VK_ICD_FILENAMES=lvp_icd.json` で adapter ok(同じ fallback、Worker readback `[191,128,64,255]`)。intel/radeon ICD では main/worker とも adapter null。この環境では Mesa lavapipe/llvmpipe が Firefox WebGPU の実体 |
| スクリーンショット | agent-browser + Firefox CDP は `Page.captureScreenshot: fromSurface not supported` で不可。present API 成功と readback のみ確認 |

**c) AudioWorklet(参考)**

headless では realtime `AudioContext` が `suspended` のまま `resume()` タイムアウトしたため `OfflineAudioContext` にフォールバック。worklet 内で SAB 読み書き(`Atomics.store` が main に可視)成功、`Atomics.wait` は Chrome の TypeError と異なりオフライン worklet では呼べた(`waitTimeout0/5` は not-equal、値一致+timeout 0 は `timed-out`)。`Atomics.waitAsync` は undefined。`performance` は undefined、`Date.now` は利用可。

### 7.4 present / スクリーンショットのフラグ比較(Chrome 148)

`present-test.html`(main 2D=赤、Worker 2D=青、main WebGPU=緑 clear、Worker WebGPU=黄 clear)を headless と Xvfb(`Xvfb :99 -screen 0 1280x720x24`)上の headed で取得し、canvas 中心画素を確認した(値は RGBA)。

| 構成 | main 2D | Worker 2D | main WebGPU | Worker WebGPU | 備考 |
|---|---|---|---|---|---|
| headless `--webgpu`(プリセットは `--disable-vulkan-surface` 付き) | `(255,0,0)` | `(0,0,255)` | `(51,51,51)` | `(51,51,51)` | GPU canvas は背景色のまま(present なし)。`window.__info` は全 ok |
| headless 明示 SwiftShader args(`--disable-vulkan-surface` なし) | `(255,0,0)` | `(0,0,255)` | `(0,255,0)` | `(255,255,0)` | 描画確認 |
| headless 明示 lvp native args(`VK_ICD_FILENAMES=lvp_icd.json`、`--use-vulkan=native --use-webgpu-adapter=default`、`--disable-vulkan-surface` なし) | `(255,0,0)` | `(0,0,255)` | **`(255,255,255)`** | **`(255,255,255)`** | GPU canvas が白。`window.__info` は全 ok、console/error なし |
| headless lvp native args + `--disable-vulkan-surface` | `(255,0,0)` | `(0,0,255)` | `(51,51,51)` | `(51,51,51)` | GPU canvas 背景色 |
| **headed** `--webgpu --headed`(Xvfb :99) | `(255,0,0)` | `(0,0,255)` | `(0,255,0)` | `(255,255,0)` | `--disable-vulkan-surface` 付きでも headed は描画可。同様に headed 明示 SwiftShader args も全色可 |
| **headed** lvp native args(Xvfb :99) | `(255,0,0)` | `(0,0,255)` | **`(255,255,255)`** | **`(255,255,255)`** | headless と同じく白 |

- `--headed` は Xvfb 未導入・`DISPLAY` 未設定だと Chrome が `Missing X server or $DISPLAY` で起動失敗する。この検証では `Xvfb` を導入し、`Xvfb :99` を起動して `DISPLAY=:99 agent-browser --headed ...` で取得した。
- lvp native 構成で WebGPU canvas が白くなるのは、ANGLE/WebGL は llvmpipe なのに WebGPU は SwiftShader という混成構成で、headless/headed 共通で再現した。API/readback は成功するため、**present の可視確認はアダプタ構成に依存する**(この環境では実 GPU がないため、物理 GPU での見え方は引き続き未検証)。
- `--webgpu` と `--args` の併用で Vulkan スイッチが重複すると WebGL が失敗した(§7.2)。native Vulkan の検証は `--webgpu` なしの明示 `--args` で行う。

### 7.5 再現コマンド(追加分)

```bash
# 検証サーバ(COOP/COEP 付き)
cd /tmp/opencode/wasm-spike && python3 server.py 8787 > server.log 2>&1 &

# Chrome + lvp(native Vulkan + SwiftShader 以外を試す)
VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/lvp_icd.json \
VK_DRIVER_FILES=/usr/share/vulkan/icd.d/lvp_icd.json \
agent-browser --session gpu_lvp --args \
  '--enable-unsafe-webgpu,--enable-features=Vulkan,--ignore-gpu-blocklist,--use-angle=vulkan,--use-vulkan=native,--use-webgpu-adapter=default' \
  open http://127.0.0.1:8787/gpu-probe.html
agent-browser --session gpu_lvp eval 'JSON.stringify(window.__probe)'
agent-browser --session gpu_lvp close

# Firefox Nightly 139.0a1(CDP が残る Linux Nightly)
# https://archive.mozilla.org/pub/firefox/nightly/2025/04/2025-04-01-09-40-15-mozilla-central/firefox-139.0a1.en-US.linux-x86_64.tar.xz
mkdir -p /tmp/opencode/ffnprofile
printf 'user_pref("remote.active-protocols", 3);\nuser_pref("dom.webgpu.enabled", true);\nuser_pref("dom.webgpu.workers.enabled", true);\nuser_pref("gfx.webgpu.ignore-blocklist", true);\n' > /tmp/opencode/ffnprofile/user.js
MOZ_HEADLESS=1 /tmp/opencode/ffn/firefox/firefox --headless --no-remote \
  --profile /tmp/opencode/ffnprofile --remote-debugging-port=9225 \
  http://127.0.0.1:8787/index.html &
sleep 18
agent-browser --session ffn --cdp 9225 eval 'JSON.stringify({state:window.__state,results:window.__results})'

# present / screenshot(headed は Xvfb 上で)
Xvfb :99 -screen 0 1280x720x24 -nolisten tcp &
DISPLAY=:99 agent-browser --session hb --webgpu --headed open http://127.0.0.1:8787/present-test.html
DISPLAY=:99 agent-browser --session hb screenshot /tmp/opencode/wasm-spike/hb.png
```

### 7.6 追加検証後も残る未検証

- 物理 GPU(AMD/NVIDIA/Intel 実機)での Chrome/Edge WebGPU、実ディスプレイ compositor での present、Windows/macOS/mobile。
- 現行 Firefox 162 の WebGPU(Linux では pref 次第で有効化可能だが、CDP 廃止のため agent-browser 0.36.0 では未計測)。Safari(macOS+iOS 実機)は Linux では実行不可。
- Firefox Nightly 139 の SAB ビュー `writeBuffer/writeTexture` 非対応が現行 Firefox で解消されているか(バージョン差)。
- Chrome の SwiftShader 以外の WebGPU アダプタ採用条件(実 GPU / 外部セマフォ対応の llvmpipe 等)と性能差。
