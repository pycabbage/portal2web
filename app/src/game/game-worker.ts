import type {
  AssetPortToGameMessage,
  GameWorkerToMainMessage,
  PerfStats,
  ToGameWorkerMessage,
} from "../shared/protocol"
import { SharedReadControl } from "../shared/protocol"
import { SdlSharedState } from "../host/sdl/sab"
import { AssetFSError, WorkerAssetFS } from "./asset-fs"
import { createWorkerRenderer } from "./renderer"
import type { WorkerRenderer } from "./renderer"

function postToMain(message: GameWorkerToMainMessage): void {
  self.postMessage(message)
}

let control: SharedReadControl | null = null
let assetPort: MessagePort | null = null
let assetFS: WorkerAssetFS | null = null
let renderer: WorkerRenderer | null = null
let booted = false
let booting = false
let readTimeoutMs = 600_000
let canvasRef: OffscreenCanvas | null = null
let sdlShared: SdlSharedState | null = null

function setGameState(message: GameWorkerToMainMessage): void {
  postToMain(message)
}

async function bootGame(): Promise<void> {
  if (booted || booting) {
    return
  }
  if (!canvasRef || !control) {
    setGameState({ type: "state", state: "error", message: "missing canvas/control" })
    return
  }
  booting = true
  try {
    renderer = await createWorkerRenderer(canvasRef, (perf: PerfStats) => {
      postToMain({ type: "perf", perf })
    })
    renderer.start()
    booted = true
    booting = false
    setGameState({
      type: "state",
      state: "running",
      message: `backend=${renderer.backend} device=${renderer.deviceLabel ?? "n/a"}`,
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
      canvasRef = message.canvas
      sdlShared = message.sdlShared ? new SdlSharedState(message.sdlShared) : null
      renderer?.resize(canvasRef.width || 1280, canvasRef.height || 720)
      sdlShared?.publishDisplay({ width: canvasRef.width || 1280, height: canvasRef.height || 720 })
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
      sdlShared?.publishDisplay({ width: message.width, height: message.height })
      renderer?.resize(message.width, message.height)
      if (!renderer && canvasRef) {
        canvasRef.width = message.width
        canvasRef.height = message.height
      }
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
      assetPort?.close()
      return
    }
  }
})
