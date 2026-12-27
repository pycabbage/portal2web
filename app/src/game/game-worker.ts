import type {
  AssetPortToGameMessage,
  GameWorkerToMainMessage,
  ToGameWorkerMessage,
} from "../shared/protocol"
import { SharedReadControl } from "../shared/protocol"
import type { AssetManifest } from "../shared/manifest"
import { SdlSharedState } from "../host/sdl/sab"
import { SdlShim } from "../host/sdl/shim"
import { SteamShim } from "../host/steam/shim"
import { D3D9Shim } from "../host/d3d9/shim"
import { D3D9SharedState, createD3D9SharedBuffer } from "../host/d3d9/shared"
import {
  createCp3D3D9DrawShaderLibrary,
  usesCp3D3D9DrawFixtureShaders,
} from "../host/d3d9/fixture-shaders"
import { WasmMemory } from "../host/sdl/memory"
import browserWorkerUrl from "../runtime/browser-worker.ts?worker&url"
import { browserWorkerAdapter } from "../runtime/browser-adapter"
import { bootWasmFromManifest } from "../runtime/wasm-boot"
import type { WasmRuntimeBootResult } from "../runtime/wasm-boot"
import { AssetFSError, WorkerAssetFS } from "./asset-fs"
import { createGameRenderRecorder } from "./renderer"
import type { GameRenderRecorder } from "./renderer"

function postToMain(message: GameWorkerToMainMessage): void {
  self.postMessage(message)
}

let control: SharedReadControl | null = null
let assetPort: MessagePort | null = null
let assetFS: WorkerAssetFS | null = null
let manifest: AssetManifest | null = null
let wasmBoot: WasmRuntimeBootResult | null = null
let renderer: GameRenderRecorder | null = null
let booted = false
let booting = false
let readTimeoutMs = 600_000
let gpuCommands: SharedArrayBuffer | null = null
let sdlShared: SdlSharedState | null = null
let sdlSharedBuffer: SharedArrayBuffer | null = null
let d3d9Shared: SharedArrayBuffer | null = null
let d3d9Shim: D3D9Shim | null = null
let frameWidth = 1280
let frameHeight = 720
let autorunEnabled = false
let rendererError: string | null = null

function setGameState(message: GameWorkerToMainMessage): void {
  postToMain(message)
}

async function bootGame(): Promise<void> {
  if (booted || booting) {
    return
  }
  if (!control || !gpuCommands || !renderer) {
    setGameState({ type: "state", state: "error", message: "missing control/gpuCommands" })
    return
  }
  booting = true
  try {
    let wasmSummary = "wasm=none"
    if (assetFS && manifest) {
      const targetCount = manifest.wasm.filter(
        (entry) => entry.role !== "runtime" && entry.id !== "runtime-threads"
      ).length
      const poolSize =
        targetCount > 0
          ? Math.max(1, Math.min(4, (globalThis.navigator?.hardwareConcurrency ?? 4) - 2))
          : 0
      const currentSdlShared = sdlShared
      const currentSdlBuffer = sdlSharedBuffer ?? undefined
      const currentGpuCommands = gpuCommands
      const currentD3d9Shared = d3d9Shared ?? createD3D9SharedBuffer()
      d3d9Shared = currentD3d9Shared
      const currentWidth = frameWidth
      const currentHeight = frameHeight
      const fixtureShaders = usesCp3D3D9DrawFixtureShaders(manifest.release)
      wasmBoot = await bootWasmFromManifest({
        manifest,
        assetFS,
        poolSize,
        workerScript: browserWorkerUrl,
        workerAdapter: browserWorkerAdapter,
        sdlShared: currentSdlBuffer,
        gpuCommands: currentGpuCommands,
        d3d9Shared: currentD3d9Shared,
        d3d9Width: currentWidth,
        d3d9Height: currentHeight,
        d3d9FixtureShaders: fixtureShaders,
        hostImportFactory: currentGpuCommands
          ? ({ memory, allocator }) => {
              const view = new WasmMemory(memory)
              const d3d9 = new D3D9Shim({
                memory: view,
                allocator,
                gpuCommands: currentGpuCommands,
                sharedState: new D3D9SharedState(currentD3d9Shared),
                shaderLibrary: fixtureShaders ? createCp3D3D9DrawShaderLibrary() : undefined,
                width: currentWidth,
                height: currentHeight,
              })
              d3d9Shim = d3d9
              const hostFunctions = d3d9.toCdeclHostImports()
              if (!currentSdlShared || !currentSdlBuffer) {
                return { hostFunctions }
              }
              const sdlImports = new SdlShim({
                memory: view,
                shared: currentSdlShared,
                allocator,
              }).imports
              const steamImports = new SteamShim({ memory: view, allocator }).imports
              return {
                sdlImports,
                steamImports,
                sdlShared: currentSdlBuffer,
                hostFunctions,
              }
            }
          : undefined,
      })
      wasmSummary =
        wasmBoot.status === "ready"
          ? `wasm=ready targets=${wasmBoot.targetModules.length} pool=${poolSize} init=${
              wasmBoot.init?.memoryInitCalled ? "once" : "none"
            }`
          : "wasm=empty"
      // Share the booted shared wasm memory with the Render Worker (control
      // plane forward via main; no pixels involved) for GPU_SPACE_WASM_MEMORY
      // uploads.
      if (wasmBoot.status === "ready" && wasmBoot.layout) {
        postToMain({ type: "wasmMemory", memory: wasmBoot.layout.memory })
      }
    }
    // Explicit `?autorun=1` opt-in launches the lifted target entry after
    // boot so normal/browser boot tests keep the previous behavior. Errors
    // (including Worker-pool job errors and command-ring failures) surface as
    // an error state instead of being swallowed.
    let autorunSummary = ""
    if (autorunEnabled && wasmBoot?.status === "ready" && wasmBoot.host) {
      try {
        const result = wasmBoot.host.callLiftedEntry()
        const workerErrors = wasmBoot.host.workerErrors
        if (workerErrors.length > 0) {
          throw new Error(
            workerErrors
              .map((entry) => `worker${entry.workerId}#${entry.slot}: ${entry.message}`)
              .join("; ")
          )
        }
        const presented = d3d9Shim?.sharedState?.presentedFrames ?? 0
        const stubs = d3d9Shim?.stubCallCount() ?? 0
        autorunSummary = ` autorun=ok eax=${result.eax} esp=${result.esp >>> 0} presented=${presented} stubs=${stubs}`
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        booting = false
        setGameState({ type: "state", state: "error", message: `autorun failed: ${reason}` })
        return
      }
    } else if (autorunEnabled) {
      autorunSummary = " autorun=skipped(no-wasm-target)"
    }
    // When a lifted target is present the D3D9 shim owns the GPU command
    // ring; keep the demo renderer idle so CLEAR/PRESENT records are not
    // interleaved with (and handle IDs not colliding with) lifted frames.
    if (!wasmBoot || wasmBoot.status !== "ready") {
      renderer.start()
      if (rendererError) {
        booting = false
        setGameState({
          type: "state",
          state: "error",
          message: `gpu command ring: ${rendererError}`,
        })
        return
      }
    }
    const asyncSelfTest = renderer.asyncSelfTestResult() ?? "n/a"
    booted = true
    booting = false
    setGameState({
      type: "state",
      state: "running",
      message: `render=command-ring async=${asyncSelfTest} ${wasmSummary}${autorunSummary}`,
    })

    // Demonstrate the synchronous OPFS read path once at boot without sending
    // pixels or file bytes to main.
    if (assetFS) {
      const criticalAsset = assetFS.findFirstCriticalAsset()
      const criticalWasm = criticalAsset ? null : assetFS.findFirstCriticalWasm()
      if (criticalAsset || criticalWasm) {
        const started = performance.now()
        const label = criticalAsset ?? `wasm:${criticalWasm ?? ""}`
        try {
          const bytes = criticalAsset
            ? assetFS.readFileSync(criticalAsset, 0, Math.min(32, assetFS.assetSize(criticalAsset)))
            : assetFS.readWasmSync(
                criticalWasm ?? "",
                0,
                Math.min(32, assetFS.wasmSize(criticalWasm ?? ""))
              )
          postToMain({
            type: "probeResult",
            logicalPath: label,
            bytes: bytes.byteLength,
            elapsedMs: Math.round((performance.now() - started) * 100) / 100,
            preview: new TextDecoder().decode(bytes).replaceAll(/[^\u0020-\u007e]/g, "."),
          })
        } catch (error) {
          postToMain({
            type: "probeResult",
            logicalPath: label,
            bytes: 0,
            elapsedMs: Math.round((performance.now() - started) * 100) / 100,
            preview: "",
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
    }
  } catch (error) {
    booting = false
    const message = error instanceof Error ? error.message : String(error)
    setGameState({ type: "state", state: "error", message })
  }
}

function handleAssetMessage(message: AssetPortToGameMessage): void {
  switch (message.type) {
    case "manifest": {
      if (!control || !assetPort) {
        setGameState({ type: "state", state: "error", message: "asset channel not initialized" })
        return
      }
      manifest = message.manifest
      assetFS = new WorkerAssetFS({
        manifest: message.manifest,
        readyShas: message.readyShas,
        control,
        assetPort,
        timeoutMs: readTimeoutMs,
      })
      return
    }
    case "objectReady": {
      assetFS?.markReady(message.sha256)
      return
    }
    case "objectError": {
      console.warn(`asset download failed sha=${message.sha256}: ${message.message}`)
      return
    }
    case "bootReady": {
      void bootGame()
      return
    }
    case "bootError":
    case "fatal": {
      setGameState({ type: "state", state: "error", message: message.message })
      return
    }
  }
}

function respondProbe(logicalPath: string, length: number, onDemand: boolean): void {
  if (!assetFS) {
    postToMain({
      type: "probeResult",
      logicalPath,
      bytes: 0,
      elapsedMs: 0,
      preview: "",
      error: "manifest not loaded yet",
    })
    return
  }
  const target = onDemand ? (assetFS.findSmallestBackgroundAsset() ?? logicalPath) : logicalPath
  const started = performance.now()
  try {
    const size = assetFS.assetSize(target)
    const bytes = assetFS.readFileSync(target, 0, Math.min(length, size))
    postToMain({
      type: "probeResult",
      logicalPath: target,
      bytes: bytes.byteLength,
      elapsedMs: Math.round((performance.now() - started) * 100) / 100,
      preview: new TextDecoder().decode(bytes).replaceAll(/[^\u0020-\u007e]/g, "."),
    })
  } catch (error) {
    postToMain({
      type: "probeResult",
      logicalPath: target,
      bytes: 0,
      elapsedMs: Math.round((performance.now() - started) * 100) / 100,
      preview: "",
      error:
        error instanceof AssetFSError
          ? error.message
          : error instanceof Error
            ? error.message
            : String(error),
    })
  }
}

self.addEventListener("message", (event: MessageEvent<ToGameWorkerMessage>) => {
  const message = event.data
  switch (message.type) {
    case "init": {
      control = new SharedReadControl(message.control)
      assetPort = message.assetPort
      gpuCommands = message.gpuCommands
      sdlSharedBuffer = message.sdlShared ?? null
      sdlShared = message.sdlShared ? new SdlSharedState(message.sdlShared) : null
      d3d9Shared = createD3D9SharedBuffer()
      autorunEnabled = message.config.autorun === true
      rendererError = null
      renderer?.destroy()
      renderer = createGameRenderRecorder(message.gpuCommands, {
        onError: (error) => {
          const reason = error instanceof Error ? error.message : String(error)
          rendererError = reason
          console.error("Game Worker GPU Recorder failed:", error)
          setGameState({ type: "state", state: "error", message: `gpu command ring: ${reason}` })
        },
      })
      const initialWidth = Math.max(1, message.width || 1280)
      const initialHeight = Math.max(1, message.height || 720)
      frameWidth = initialWidth
      frameHeight = initialHeight
      renderer.resize(initialWidth, initialHeight)
      sdlShared?.publishDisplay({ width: initialWidth, height: initialHeight })
      readTimeoutMs = message.config.readTimeoutMs ?? 600_000
      const currentPort = assetPort
      currentPort.onmessage = (portEvent: MessageEvent<AssetPortToGameMessage>) => {
        handleAssetMessage(portEvent.data)
      }
      currentPort.start()
      setGameState({ type: "state", state: "booting" })
      return
    }
    case "resize": {
      frameWidth = Math.max(1, message.width || 1280)
      frameHeight = Math.max(1, message.height || 720)
      sdlShared?.publishDisplay({ width: message.width, height: message.height })
      renderer?.resize(message.width, message.height)
      return
    }
    case "probeAsset": {
      respondProbe(message.logicalPath, message.length ?? 64, false)
      return
    }
    case "probeOnDemand": {
      if (!assetFS) {
        postToMain({
          type: "probeResult",
          logicalPath: "",
          bytes: 0,
          elapsedMs: 0,
          preview: "",
          error: "manifest not loaded yet",
        })
        return
      }
      const target = assetFS.findSmallestBackgroundAsset()
      if (!target) {
        postToMain({
          type: "probeResult",
          logicalPath: "",
          bytes: 0,
          elapsedMs: 0,
          preview: "",
          error: "no background asset in manifest",
        })
        return
      }
      respondProbe(target, message.length ?? 64, true)
      return
    }
    case "destroy": {
      renderer?.destroy()
      renderer = null
      if (d3d9Shim) {
        d3d9Shim = null
      }
      d3d9Shared = null
      gpuCommands = null
      void wasmBoot?.host?.shutdown()
      assetPort?.close()
      return
    }
  }
})
