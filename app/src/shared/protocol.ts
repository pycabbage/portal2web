import type { AssetManifest, ManifestPriority } from "./manifest"

/** Fetch scheduling priority: game on-demand reads preempt boot, boot preempts background. */
export type FetchPriority = "onDemand" | "boot" | "background"

export const PRIORITY_ORDER: ReadonlyArray<FetchPriority> = ["onDemand", "boot", "background"]

export function priorityRank(priority: FetchPriority): number {
  switch (priority) {
    case "onDemand":
      return 0
    case "boot":
      return 1
    case "background":
      return 2
  }
}

export function isHigherPriority(a: FetchPriority, b: FetchPriority): boolean {
  return priorityRank(a) < priorityRank(b)
}

export function manifestPriorityToFetchPriority(priority: ManifestPriority): FetchPriority {
  return priority === "critical" ? "boot" : "background"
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
  /** GPU upload path chosen by the Render Worker feature probe (V12 §7.3). */
  readonly uploadMode?: "shared" | "copy" | "n/a"
}

export type GameState = "booting" | "running" | "error"

export interface WorkerInitConfig {
  readonly assetBaseUrl: string
  readonly maxConcurrency?: number
  readonly readTimeoutMs?: number
  /** Explicit opt-in (`?autorun=1`) to invoke the lifted target entry after wasm boot. */
  readonly autorun?: boolean
}

// ---- SharedArrayBuffer control block ----
// Int32 header:
//   [0] bootState (0 loading, 1 ready, 2 error)
// Fixed request slots (shared by on-demand completion and sync reads):
//   state (0 idle, 1 pending, 2 ready, 3 error), errorCode, resultBytes, reserved
// Followed by a shared byte region used as the sync-read transfer buffer.

export const CONTROL_HEADER_INTS = 8
export const CONTROL_SLOTS = 64
export const CONTROL_SLOT_STRIDE = 4
export const CONTROL_BOOT_STATE_INDEX = 0
export const SYNC_IO_CHUNK_BYTES = 1024 * 1024
export const CONTROL_DATA_BYTE_OFFSET =
  (CONTROL_HEADER_INTS + CONTROL_SLOTS * CONTROL_SLOT_STRIDE) * 4
export const CONTROL_BUFFER_BYTES = CONTROL_DATA_BYTE_OFFSET + SYNC_IO_CHUNK_BYTES

export const BOOT_STATE_LOADING = 0
export const BOOT_STATE_READY = 1
export const BOOT_STATE_ERROR = 2

export const REQUEST_STATE_IDLE = 0
export const REQUEST_STATE_PENDING = 1
export const REQUEST_STATE_READY = 2
export const REQUEST_STATE_ERROR = 3

export const READ_ERROR_UNKNOWN_PATH = 1
export const READ_ERROR_DOWNLOAD_FAILED = 2
export const READ_ERROR_IO = 3
export const READ_ERROR_BAD_REQUEST = 4

export function createSharedControlBuffer(): SharedArrayBuffer {
  return new SharedArrayBuffer(CONTROL_BUFFER_BYTES)
}

export type WaitRequestResult =
  | { readonly status: "ready"; readonly bytes: number }
  | { readonly status: "error"; readonly errorCode: number }
  | { readonly status: "timeout" }

export class SharedReadControl {
  private readonly ints: Int32Array
  readonly dataBytes: Uint8Array

  constructor(buffer: SharedArrayBuffer) {
    if (buffer.byteLength < CONTROL_BUFFER_BYTES) {
      throw new Error("shared control buffer is too small")
    }
    this.ints = new Int32Array(buffer, 0, CONTROL_HEADER_INTS + CONTROL_SLOTS * CONTROL_SLOT_STRIDE)
    this.dataBytes = new Uint8Array(buffer, CONTROL_DATA_BYTE_OFFSET, SYNC_IO_CHUNK_BYTES)
  }

  private slotOffset(requestId: number): number {
    const slot = ((requestId % CONTROL_SLOTS) + CONTROL_SLOTS) % CONTROL_SLOTS
    return CONTROL_HEADER_INTS + slot * CONTROL_SLOT_STRIDE
  }

  beginRequest(requestId: number): number {
    const offset = this.slotOffset(requestId)
    Atomics.store(this.ints, offset + 2, 0)
    Atomics.store(this.ints, offset + 1, 0)
    Atomics.store(this.ints, offset, REQUEST_STATE_PENDING)
    return offset
  }

  completeRequest(
    requestId: number,
    result:
      | { readonly status: "ready"; readonly bytes?: number }
      | { readonly status: "error"; readonly errorCode: number }
  ): void {
    const offset = this.slotOffset(requestId)
    if (result.status === "ready") {
      Atomics.store(this.ints, offset + 2, result.bytes ?? 0)
      Atomics.store(this.ints, offset + 1, 0)
      Atomics.store(this.ints, offset, REQUEST_STATE_READY)
    } else {
      Atomics.store(this.ints, offset + 2, 0)
      Atomics.store(this.ints, offset + 1, result.errorCode)
      Atomics.store(this.ints, offset, REQUEST_STATE_ERROR)
    }
    Atomics.notify(this.ints, offset, 1)
  }

  waitRequest(requestId: number, timeoutMs: number): WaitRequestResult {
    const offset = this.slotOffset(requestId)
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Number.POSITIVE_INFINITY
    while (true) {
      const state = Atomics.load(this.ints, offset)
      if (state === REQUEST_STATE_READY) {
        return { status: "ready", bytes: Atomics.load(this.ints, offset + 2) }
      }
      if (state === REQUEST_STATE_ERROR) {
        return { status: "error", errorCode: Atomics.load(this.ints, offset + 1) }
      }
      const remaining = deadline === Number.POSITIVE_INFINITY ? 30_000 : deadline - Date.now()
      if (remaining <= 0) {
        return { status: "timeout" }
      }
      const slice = Math.min(remaining, 30_000)
      const waited = Atomics.wait(this.ints, offset, REQUEST_STATE_PENDING, slice)
      if (waited === "timed-out" && Date.now() >= deadline) {
        return { status: "timeout" }
      }
    }
  }

  setBootState(state: number): void {
    Atomics.store(this.ints, CONTROL_BOOT_STATE_INDEX, state)
    Atomics.notify(this.ints, CONTROL_BOOT_STATE_INDEX, Number.MAX_SAFE_INTEGER)
  }

  getBootState(): number {
    return Atomics.load(this.ints, CONTROL_BOOT_STATE_INDEX)
  }

  waitForBoot(timeoutMs: number, signal?: AbortSignal): number {
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Number.POSITIVE_INFINITY
    while (true) {
      const state = this.getBootState()
      if (state !== BOOT_STATE_LOADING) {
        return state
      }
      if (signal?.aborted) {
        return this.getBootState()
      }
      const remaining = deadline === Number.POSITIVE_INFINITY ? 30_000 : deadline - Date.now()
      if (remaining <= 0) {
        return this.getBootState()
      }
      Atomics.wait(
        this.ints,
        CONTROL_BOOT_STATE_INDEX,
        BOOT_STATE_LOADING,
        Math.min(remaining, 30_000)
      )
    }
  }
}

// ---- Message protocol ----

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
      /** SAB GPU command ring shared with the Render Worker (Recorder side). */
      readonly gpuCommands: SharedArrayBuffer
      readonly width: number
      readonly height: number
      /** SDL2/Steam host shim SAB (event/input/audio/gamepad/clipboard). */
      readonly sdlShared?: SharedArrayBuffer
    }
  | { readonly type: "resize"; readonly width: number; readonly height: number }
  | { readonly type: "probeAsset"; readonly logicalPath: string; readonly length?: number }
  | { readonly type: "probeOnDemand"; readonly length?: number }
  | { readonly type: "destroy" }

export type AssetPortToGameMessage =
  | {
      readonly type: "manifest"
      readonly manifest: AssetManifest
      readonly readyShas: ReadonlyArray<string>
    }
  | { readonly type: "objectReady"; readonly sha256: string }
  | { readonly type: "objectError"; readonly sha256: string; readonly message: string }
  | { readonly type: "bootReady" }
  | { readonly type: "bootError"; readonly message: string }
  | { readonly type: "fatal"; readonly message: string }

export type GamePortToAssetMessage = {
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
  | { readonly type: "state"; readonly state: GameState; readonly message?: string }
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
