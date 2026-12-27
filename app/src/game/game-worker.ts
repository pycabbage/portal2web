import type {
  AssetPortToGameMessage,
  GameWorkerToMainMessage,
  ToGameWorkerMessage,
} from "../shared/protocol"
import { SharedReadControl } from "../shared/protocol"
import type { AssetManifest } from "../shared/manifest"
import { GpuCommandRecorder } from "../shared/gpu-command"
import { SdlSharedState } from "../host/sdl/sab"
import { SdlShim } from "../host/sdl/shim"
import { SteamShim } from "../host/steam/shim"
import { D3D9Shim } from "../host/d3d9/shim"
import { D3D9SharedState, createD3D9SharedBuffer } from "../host/d3d9/shared"
import {
  registerCp3D3D9DrawShaders,
  usesCp3D3D9DrawFixtureShaders,
} from "../host/d3d9/fixture-shaders"
import { D3D9ShaderLibrary } from "../host/d3d9/shader"
import {
  D3D9VcsShaderProvider,
  VCS_SHADER_INDEX_LOGICAL_PATH,
} from "../host/d3d9/shader-registry"
import { WasmMemory } from "../host/sdl/memory"
import browserWorkerUrl from "../runtime/browser-worker.ts?worker&url"
import { browserWorkerAdapter } from "../runtime/browser-adapter"
import { bootWasmFromManifest } from "../runtime/wasm-boot"
import type { WasmRuntimeBootResult } from "../runtime/wasm-boot"
import { WorkerAssetFS } from "./asset-fs"
import { errorMessage as errMsg } from "../runtime/wasm-helpers"
import {
  createRealHostBridge,
  probeRealInterfaces,
  REAL_RELEASE,
} from "../../real-bridge.ts"

function post(m: GameWorkerToMainMessage): void {
  postMessage(m)
}

let control: SharedReadControl | null = null
let port: MessagePort | null = null
let fs: WorkerAssetFS | null = null
let manifest: AssetManifest | null = null
let boot: WasmRuntimeBootResult | null = null
let rec: GpuCommandRecorder | null = null
let gpu: SharedArrayBuffer | null = null
let sdl: SdlSharedState | null = null
let sdlBuf: SharedArrayBuffer | null = null
let d3d9Buf: SharedArrayBuffer | null = null
let d3d9: D3D9Shim | null = null
let booted = false
let booting = false
let timeoutMs = 600_000
let frameW = 1280
let frameH = 720
let autorun = false

async function bootWasm(
  assetFS: WorkerAssetFS,
  mf: AssetManifest,
  gpuCommands: SharedArrayBuffer
): Promise<string> {
  const targets = mf.wasm.filter(
    (e) => e.role !== "runtime" && e.id !== "runtime-threads"
  ).length
  const poolSize = targets
    ? mf.release === REAL_RELEASE
      ? 0
      : Math.max(1, Math.min(4, (navigator.hardwareConcurrency ?? 4) - 2))
    : 0
  const curD3d9 = d3d9Buf ?? createD3D9SharedBuffer()
  d3d9Buf = curD3d9
  const fixtureShaders = usesCp3D3D9DrawFixtureShaders(mf.release)
  const vcs = assetFS.has(VCS_SHADER_INDEX_LOGICAL_PATH)
    ? new D3D9VcsShaderProvider({ reader: assetFS })
    : null
  const shaderLibrary =
    fixtureShaders || vcs
      ? (vcs?.createShaderLibrary() ?? new D3D9ShaderLibrary())
      : undefined
  if (shaderLibrary && fixtureShaders) {
    registerCp3D3D9DrawShaders(shaderLibrary)
  }
  boot = await bootWasmFromManifest({
    manifest: mf,
    assetFS,
    poolSize,
    workerScript: browserWorkerUrl,
    workerAdapter: browserWorkerAdapter,
    sdlShared: sdlBuf ?? undefined,
    gpuCommands,
    d3d9Shared: curD3d9,
    d3d9Width: frameW,
    d3d9Height: frameH,
    d3d9FixtureShaders: fixtureShaders,
    hostHeapBytes: 64 * 1024 * 1024,
    unresolvedPolicy: "stub",
    hostImportFactory: ({ memory, allocator }) => {
      const view = new WasmMemory(memory)
      d3d9 = new D3D9Shim({
        memory: view,
        allocator,
        gpuCommands,
        sharedState: new D3D9SharedState(curD3d9),
        shaderLibrary,
        width: frameW,
        height: frameH,
      })
      const hostFunctions = createRealHostBridge({ view, allocator, d3d9 })
      return sdl && sdlBuf
        ? {
            sdlImports: new SdlShim({ memory: view, shared: sdl, allocator })
              .imports,
            steamImports: new SteamShim({ memory: view, allocator }).imports,
            sdlShared: sdlBuf,
            hostFunctions,
          }
        : { hostFunctions }
    },
  })
  if (boot.status === "ready" && boot.layout) {
    post({ type: "wasmMemory", memory: boot.layout.memory })
    if (mf.release === REAL_RELEASE && boot.host) {
      const probed = probeRealInterfaces(boot.host, boot.layout)
      return `wasm=ready targets=${boot.targetModules.length} ${probed}`
    }
    return `wasm=ready targets=${boot.targetModules.length}`
  }
  return "wasm=empty"
}

async function bootGame(): Promise<void> {
  if (booted || booting || !control || !gpu) {
    return
  }
  booting = true
  try {
    const summary =
      fs && manifest ? await bootWasm(fs, manifest, gpu) : "wasm=none"
    let extra = ""
    if (autorun && boot?.status === "ready" && boot.host) {
      const res = boot.host.callLiftedEntry()
      if (boot.host.workerErrors.length > 0) {
        throw new Error(boot.host.workerErrors.map((e) => e.message).join("; "))
      }
      extra = ` autorun=ok eax=${res.eax} presented=${
        d3d9?.sharedState?.presentedFrames ?? 0
      }`
    }
    if (boot?.status !== "ready") {
      rec?.recordClear(0x1a_2b_4a_ff)
      rec?.recordPresent(1)
    }
    booted = true
    post({ type: "state", state: "running", message: `${summary}${extra}` })
  } catch (error) {
    post({ type: "state", state: "error", message: errMsg(error) })
  } finally {
    booting = false
  }
}

addEventListener("message", (event: MessageEvent<ToGameWorkerMessage>) => {
  const m = event.data
  if (m.type === "init") {
    control = new SharedReadControl(m.control)
    port = m.assetPort
    gpu = m.gpuCommands
    sdlBuf = m.sdlShared ?? null
    sdl = m.sdlShared ? new SdlSharedState(m.sdlShared) : null
    d3d9Buf = createD3D9SharedBuffer()
    autorun = m.config.autorun === true
    rec = new GpuCommandRecorder(m.gpuCommands)
    frameW = Math.max(1, m.width || 1280)
    frameH = Math.max(1, m.height || 720)
    rec.recordResize(frameW, frameH)
    sdl?.publishDisplay({ width: frameW, height: frameH })
    timeoutMs = m.config.readTimeoutMs ?? 600_000
    port.onmessage = (e: MessageEvent<AssetPortToGameMessage>) => {
      const a = e.data
      if (a.type === "manifest" && control && port) {
        manifest = a.manifest
        fs = new WorkerAssetFS({
          manifest: a.manifest,
          control,
          assetPort: port,
          timeoutMs,
        })
      } else if (a.type === "bootReady") {
        void bootGame()
      } else if (a.type === "bootError" || a.type === "fatal") {
        post({ type: "state", state: "error", message: a.message })
      }
    }
    port.start()
    post({ type: "state", state: "booting" })
  } else if (m.type === "resize") {
    frameW = Math.max(1, m.width || 1280)
    frameH = Math.max(1, m.height || 720)
    sdl?.publishDisplay({ width: m.width, height: m.height })
    rec?.recordResize(m.width, m.height)
  } else if (m.type === "probeOnDemand") {
    const target = fs?.findSmallestBackgroundAsset() ?? ""
    try {
      if (!fs || !target) {
        throw new Error("no asset")
      }
      const bytes = fs.readFileSync(
        target,
        0,
        Math.min(m.length ?? 64, fs.assetSize(target))
      )
      post({
        type: "probeResult",
        logicalPath: target,
        bytes: bytes.byteLength,
        preview: new TextDecoder().decode(bytes),
      })
    } catch (error) {
      post({
        type: "probeResult",
        logicalPath: target,
        bytes: 0,
        preview: "",
        error: errMsg(error),
      })
    }
  } else if (m.type === "destroy") {
    rec = null
    d3d9 = null
    gpu = null
    void boot?.host?.shutdown()
    port?.close()
  }
})
