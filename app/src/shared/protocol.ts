import type { AssetManifest } from "./manifest"

export type FetchPriority = "onDemand" | "boot" | "background"

export function priorityRank(priority: FetchPriority): number {
  return priority === "onDemand" ? 0 : priority === "boot" ? 1 : 2
}

export function isHigherPriority(a: FetchPriority, b: FetchPriority): boolean {
  return priorityRank(a) < priorityRank(b)
}

export interface ActiveDownloadStats {
  readonly sha256: string
  readonly key: string
  readonly logicalPath?: string
  readonly priority: FetchPriority
  readonly size: number
  readonly written: number
  readonly attempts: number
}

export interface FailedDownloadStats {
  readonly sha256: string
  readonly key: string
  readonly message: string
}

export interface DownloadStats {
  readonly release: string | null
  readonly bootState: "loading" | "downloading-critical" | "ready" | "error"
  readonly bootError: string | null
  readonly objectsTotal: number
  readonly objectsCompleted: number
  readonly criticalTotal: number
  readonly criticalCompleted: number
  readonly backgroundTotal: number
  readonly backgroundCompleted: number
  readonly bytesTotal: number
  readonly bytesCompleted: number
  readonly bytesInFlight: number
  readonly cacheHits: number
  readonly onDemandReads: number
  readonly active: ReadonlyArray<ActiveDownloadStats>
  readonly failed: ReadonlyArray<FailedDownloadStats>
  readonly queued: Record<FetchPriority, number>
  readonly storageUsageBytes: number
  readonly storageQuotaBytes: number
  readonly updatedAt: number
}

export interface PerfStats {
  readonly backend: "webgpu" | "2d" | "none"
  readonly fps: number
  readonly frameMs: number
  readonly frames: number
  readonly width: number
  readonly height: number
  readonly deviceLabel: string | null
  readonly uploadMode?: "shared" | "copy" | "n/a"
}

export type GameState = "booting" | "running" | "error"

export interface WorkerInitConfig {
  readonly assetBaseUrl: string
  readonly maxConcurrency?: number
  readonly readTimeoutMs?: number
  readonly autorun?: boolean
}

const [HDR_INTS, SLOTS, STRIDE] = [8, 64, 4]
const DATA_OFF = (HDR_INTS + SLOTS * STRIDE) * 4
export const SYNC_IO_CHUNK_BYTES = 1024 * 1024
const BUF_BYTES = DATA_OFF + SYNC_IO_CHUNK_BYTES

export const BOOT_STATE_LOADING = 0
export const BOOT_STATE_READY = 1
export const BOOT_STATE_ERROR = 2

const [REQ_PENDING, REQ_READY, REQ_ERROR] = [1, 2, 3]

export const READ_ERROR_UNKNOWN_PATH = 1
export const READ_ERROR_DOWNLOAD_FAILED = 2
export const READ_ERROR_IO = 3
export const READ_ERROR_BAD_REQUEST = 4

export function createSharedControlBuffer(): SharedArrayBuffer {
  return new SharedArrayBuffer(BUF_BYTES)
}

export type WaitRequestResult =
  | { readonly status: "ready"; readonly bytes: number }
  | { readonly status: "error"; readonly errorCode: number }
  | { readonly status: "timeout" }

export class SharedReadControl {
  private readonly ints: Int32Array
  readonly dataBytes: Uint8Array

  constructor(buffer: SharedArrayBuffer) {
    if (buffer.byteLength < BUF_BYTES) {
      throw new Error("shared control buffer is too small")
    }
    this.ints = new Int32Array(buffer, 0, HDR_INTS + SLOTS * STRIDE)
    this.dataBytes = new Uint8Array(buffer, DATA_OFF, SYNC_IO_CHUNK_BYTES)
  }

  private slotOffset(id: number): number {
    return HDR_INTS + (((id % SLOTS) + SLOTS) % SLOTS) * STRIDE
  }

  beginRequest(requestId: number): number {
    const off = this.slotOffset(requestId)
    Atomics.store(this.ints, off + 2, 0)
    Atomics.store(this.ints, off + 1, 0)
    Atomics.store(this.ints, off, REQ_PENDING)
    return off
  }

  completeRequest(
    requestId: number,
    result:
      | { readonly status: "ready"; readonly bytes?: number }
      | { readonly status: "error"; readonly errorCode: number }
  ): void {
    const off = this.slotOffset(requestId)
    const ok = result.status === "ready"
    Atomics.store(this.ints, off + 2, ok ? (result.bytes ?? 0) : 0)
    Atomics.store(this.ints, off + 1, ok ? 0 : result.errorCode)
    Atomics.store(this.ints, off, ok ? REQ_READY : REQ_ERROR)
    Atomics.notify(this.ints, off, 1)
  }

  waitRequest(requestId: number, timeoutMs: number): WaitRequestResult {
    const off = this.slotOffset(requestId)
    const end = timeoutMs > 0 ? Date.now() + timeoutMs : Infinity
    for (;;) {
      const st = Atomics.load(this.ints, off)
      if (st === REQ_READY) {
        return { status: "ready", bytes: Atomics.load(this.ints, off + 2) }
      }
      if (st === REQ_ERROR) {
        return { status: "error", errorCode: Atomics.load(this.ints, off + 1) }
      }
      const rem = end === Infinity ? 30_000 : end - Date.now()
      if (rem <= 0) {
        return { status: "timeout" }
      }
      const w = Atomics.wait(this.ints, off, REQ_PENDING, Math.min(rem, 30_000))
      if (w === "timed-out" && Date.now() >= end) {
        return { status: "timeout" }
      }
    }
  }

  setBootState(state: number): void {
    Atomics.store(this.ints, 0, state)
    Atomics.notify(this.ints, 0, Number.MAX_SAFE_INTEGER)
  }

  getBootState(): number {
    return Atomics.load(this.ints, 0)
  }

  waitForBoot(timeoutMs: number, signal?: AbortSignal): number {
    const end = timeoutMs > 0 ? Date.now() + timeoutMs : Infinity
    for (;;) {
      const st = this.getBootState()
      const rem = end === Infinity ? 30_000 : end - Date.now()
      if (st !== BOOT_STATE_LOADING || signal?.aborted || rem <= 0) {
        return st
      }
      Atomics.wait(this.ints, 0, BOOT_STATE_LOADING, Math.min(rem, 30_000))
    }
  }
}

export type SyncReadKind = "asset" | "wasm" | "memoryImage"

export type ToAssetWorkerMessage =
  | {
      readonly type: "init"
      readonly config: WorkerInitConfig
      readonly control: SharedArrayBuffer
      readonly assetPort: MessagePort
    }
  | { readonly type: "destroy" }

export type ToGameWorkerMessage =
  | {
      readonly type: "init"
      readonly config: WorkerInitConfig
      readonly control: SharedArrayBuffer
      readonly assetPort: MessagePort
      readonly gpuCommands: SharedArrayBuffer
      readonly width: number
      readonly height: number
      readonly sdlShared?: SharedArrayBuffer
    }
  | { readonly type: "resize"; readonly width: number; readonly height: number }
  | {
      readonly type: "probeAsset"
      readonly logicalPath: string
      readonly length?: number
    }
  | { readonly type: "probeOnDemand"; readonly length?: number }
  | { readonly type: "destroy" }

export type AssetPortToGameMessage =
  | {
      readonly type: "manifest"
      readonly manifest: AssetManifest
      readonly readyShas: ReadonlyArray<string>
    }
  | { readonly type: "objectReady"; readonly sha256: string }
  | {
      readonly type: "objectError"
      readonly sha256: string
      readonly message: string
    }
  | { readonly type: "bootReady" }
  | { readonly type: "bootError"; readonly message: string }
  | { readonly type: "fatal"; readonly message: string }

export interface GamePortToAssetMessage {
  readonly type: "syncRead"
  readonly requestId: number
  readonly kind: SyncReadKind
  readonly id: string
  readonly offset: number
  readonly length: number
}

export type AssetWorkerToMainMessage =
  | { readonly type: "ready"; readonly release: string }
  | { readonly type: "stats"; readonly stats: DownloadStats }
  | { readonly type: "fatal"; readonly message: string }

export type ToRenderWorkerMessage =
  | {
      readonly type: "init"
      readonly canvas: OffscreenCanvas
      readonly gpuCommands: SharedArrayBuffer
      readonly width: number
      readonly height: number
    }
  | { readonly type: "attachMemory"; readonly memory: WebAssembly.Memory }
  | { readonly type: "destroy" }

export type RenderWorkerToMainMessage =
  | {
      readonly type: "state"
      readonly state: GameState
      readonly backend?: PerfStats["backend"]
      readonly deviceLabel?: string | null
      readonly uploadMode?: "shared" | "copy" | "n/a"
      readonly message?: string
    }
  | { readonly type: "perf"; readonly perf: PerfStats }

export type GameWorkerToMainMessage =
  | {
      readonly type: "state"
      readonly state: GameState
      readonly message?: string
    }
  | { readonly type: "perf"; readonly perf: PerfStats }
  | { readonly type: "wasmMemory"; readonly memory: WebAssembly.Memory }
  | {
      readonly type: "probeResult"
      readonly logicalPath: string
      readonly bytes: number
      readonly elapsedMs: number
      readonly preview: string
      readonly error?: string
    }
