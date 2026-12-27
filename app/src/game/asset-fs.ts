import { buildManifestIndex, normalizeLogicalPath } from "../shared/manifest"
import type { AssetManifest } from "../shared/manifest"
import {
  READ_ERROR_DOWNLOAD_FAILED,
  READ_ERROR_IO,
  READ_ERROR_UNKNOWN_PATH,
  SYNC_IO_CHUNK_BYTES,
} from "../shared/protocol"
import type { SharedReadControl, GamePortToAssetMessage } from "../shared/protocol"

export class AssetFSError extends Error {
  readonly code: number

  constructor(message: string, code: number) {
    super(message)
    this.name = "AssetFSError"
    this.code = code
  }
}

function describeReadError(code: number): string {
  switch (code) {
    case READ_ERROR_UNKNOWN_PATH:
      return "path is not in manifest"
    case READ_ERROR_DOWNLOAD_FAILED:
      return "asset download failed"
    case READ_ERROR_IO:
      return "OPFS read failed"
    default:
      return `read failed (code ${code})`
  }
}

/**
 * Game Worker side of the OPFS AssetFS. Reads are synchronous and block on a
 * SharedArrayBuffer futex (Atomics.wait); the Asset Worker serves the request
 * from OPFS (FileSystemSyncAccessHandle) and prioritizes missing objects in the
 * download queue as on-demand fetches.
 */
export class WorkerAssetFS {
  private readonly index
  private readonly ready: Set<string>
  private readonly control: SharedReadControl
  private readonly assetPort: MessagePort
  private readonly timeoutMs: number
  private requestId = 0

  constructor(options: {
    readonly manifest: AssetManifest
    readonly readyShas: ReadonlyArray<string>
    readonly control: SharedReadControl
    readonly assetPort: MessagePort
    readonly timeoutMs: number
  }) {
    this.index = buildManifestIndex(options.manifest)
    this.ready = new Set(options.readyShas)
    this.control = options.control
    this.assetPort = options.assetPort
    this.timeoutMs = options.timeoutMs
  }

  markReady(sha256: string): void {
    this.ready.add(sha256)
  }

  has(logicalPath: string): boolean {
    return this.index.assetByPath.has(normalizeLogicalPath(logicalPath))
  }

  assetSize(logicalPath: string): number {
    const entry = this.index.assetByPath.get(normalizeLogicalPath(logicalPath))
    if (!entry) {
      throw new AssetFSError(`asset not found: ${logicalPath}`, READ_ERROR_UNKNOWN_PATH)
    }
    return entry.size
  }

  listAssetPaths(): ReadonlyArray<string> {
    return this.index.manifest.assets.map((asset) => asset.logicalPath)
  }

  findSmallestBackgroundAsset(): string | null {
    let best: { logicalPath: string; size: number } | null = null
    for (const asset of this.index.manifest.assets) {
      if (asset.priority !== "background") {
        continue
      }
      if (!best || asset.size < best.size) {
        best = { logicalPath: asset.logicalPath, size: asset.size }
      }
    }
    return best?.logicalPath ?? null
  }

  findFirstCriticalAsset(): string | null {
    const entry = this.index.manifest.assets.find((asset) => asset.priority === "critical")
    return entry?.logicalPath ?? null
  }

  findFirstCriticalWasm(): string | null {
    const entry = this.index.manifest.wasm.find((wasm) => wasm.priority === "critical")
    return entry?.id ?? null
  }

  wasmSize(wasmId: string): number {
    const entry = this.index.wasmById.get(wasmId)
    if (!entry) {
      throw new AssetFSError(`wasm not found: ${wasmId}`, READ_ERROR_UNKNOWN_PATH)
    }
    return entry.size
  }

  readFileSync(logicalPath: string, offset = 0, length?: number): Uint8Array {
    const entry = this.index.assetByPath.get(normalizeLogicalPath(logicalPath))
    if (!entry) {
      throw new AssetFSError(`asset not found: ${logicalPath}`, READ_ERROR_UNKNOWN_PATH)
    }
    const dest = new Uint8Array(this.clampLength(entry.size, offset, length))
    if (dest.byteLength === 0) {
      return dest
    }
    return this.readInto(entry, "asset", entry.logicalPath, offset, dest, 0, dest.byteLength)
  }

  readWasmSync(wasmId: string, offset = 0, length?: number): Uint8Array {
    const entry = this.index.wasmById.get(wasmId)
    if (!entry) {
      throw new AssetFSError(`wasm module not found: ${wasmId}`, READ_ERROR_UNKNOWN_PATH)
    }
    const dest = new Uint8Array(this.clampLength(entry.size, offset, length))
    if (dest.byteLength === 0) {
      return dest
    }
    return this.readInto(entry, "wasm", wasmId, offset, dest, 0, dest.byteLength)
  }

  memoryImageSize(wasmId: string): number {
    const entry = this.index.wasmById.get(wasmId)
    if (!entry) {
      throw new AssetFSError(`wasm module not found: ${wasmId}`, READ_ERROR_UNKNOWN_PATH)
    }
    if (!entry.memoryImage) {
      throw new AssetFSError(`wasm ${wasmId} has no memoryImage`, READ_ERROR_UNKNOWN_PATH)
    }
    return entry.memoryImage.size
  }

  readMemoryImageSync(wasmId: string, offset = 0, length?: number): Uint8Array {
    const entry = this.index.wasmById.get(wasmId)
    if (!entry) {
      throw new AssetFSError(`wasm module not found: ${wasmId}`, READ_ERROR_UNKNOWN_PATH)
    }
    const image = entry.memoryImage
    if (!image) {
      throw new AssetFSError(`wasm ${wasmId} has no memoryImage`, READ_ERROR_UNKNOWN_PATH)
    }
    const dest = new Uint8Array(this.clampLength(image.size, offset, length))
    if (dest.byteLength === 0) {
      return dest
    }
    return this.readInto(image, "memoryImage", image.sha256, offset, dest, 0, dest.byteLength)
  }

  readFileInto(
    logicalPath: string,
    offset: number,
    destination: Uint8Array,
    destinationOffset = 0,
    length?: number
  ): number {
    const entry = this.index.assetByPath.get(normalizeLogicalPath(logicalPath))
    if (!entry) {
      throw new AssetFSError(`asset not found: ${logicalPath}`, READ_ERROR_UNKNOWN_PATH)
    }
    const actualLength = Math.min(
      this.clampLength(entry.size, offset, length),
      destination.byteLength - destinationOffset
    )
    if (actualLength <= 0) {
      return 0
    }
    const result = this.readInto(
      entry,
      "asset",
      entry.logicalPath,
      offset,
      destination,
      destinationOffset,
      actualLength
    )
    return result.byteLength
  }

  private clampLength(size: number, offset: number, length?: number): number {
    if (!Number.isInteger(offset) || offset < 0) {
      throw new AssetFSError(`invalid read offset: ${offset}`, READ_ERROR_IO)
    }
    if (offset >= size) {
      return 0
    }
    if (length === undefined) {
      return size - offset
    }
    if (!Number.isInteger(length) || length < 0) {
      throw new AssetFSError(`invalid read length: ${length}`, READ_ERROR_IO)
    }
    return Math.min(length, size - offset)
  }

  private readInto(
    entry: { readonly sha256: string; readonly size: number },
    kind: "asset" | "wasm" | "memoryImage",
    id: string,
    offset: number,
    destination: Uint8Array,
    destinationOffset: number,
    length: number
  ): Uint8Array {
    let completed = 0
    const view = destination.subarray(destinationOffset, destinationOffset + length)
    while (completed < length) {
      const chunkLength = Math.min(SYNC_IO_CHUNK_BYTES, length - completed)
      const requestId = ++this.requestId
      this.control.beginRequest(requestId)
      const message: GamePortToAssetMessage = {
        type: "syncRead",
        requestId,
        kind,
        id,
        offset: offset + completed,
        length: chunkLength,
      }
      this.assetPort.postMessage(message)
      const result = this.control.waitRequest(requestId, this.timeoutMs)
      if (result.status === "timeout") {
        throw new AssetFSError(
          `timed out waiting for ${kind}:${id} @${offset + completed} (sha ${entry.sha256.slice(0, 12)}…)`,
          READ_ERROR_IO
        )
      }
      if (result.status === "error") {
        throw new AssetFSError(
          `${kind}:${id} @${offset + completed}: ${describeReadError(result.errorCode)}`,
          result.errorCode
        )
      }
      if (result.bytes > 0) {
        const received = Math.min(result.bytes, chunkLength, this.control.dataBytes.byteLength)
        view.set(this.control.dataBytes.subarray(0, received), completed)
        completed += received
        if (received < chunkLength) {
          break
        }
      } else {
        break
      }
    }
    return destination.subarray(destinationOffset, destinationOffset + completed)
  }
}
