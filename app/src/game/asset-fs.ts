import { buildManifestIndex, normalizeLogicalPath } from "../shared/manifest"
import type { AssetManifest } from "../shared/manifest"
import { SYNC_IO_CHUNK_BYTES } from "../shared/protocol"
import type { SharedReadControl, SyncReadKind } from "../shared/protocol"

/** Game Worker side of the OPFS AssetFS (blocks via SAB Atomics.wait). */
export class WorkerAssetFS {
  private readonly index
  private readonly control: SharedReadControl
  private readonly assetPort: MessagePort
  private readonly timeoutMs: number
  private requestId = 0

  constructor(opts: {
    readonly manifest: AssetManifest
    readonly control: SharedReadControl
    readonly assetPort: MessagePort
    readonly timeoutMs: number
  }) {
    this.index = buildManifestIndex(opts.manifest)
    this.control = opts.control
    this.assetPort = opts.assetPort
    this.timeoutMs = opts.timeoutMs
  }

  has(path: string): boolean {
    return this.index.assetByPath.has(normalizeLogicalPath(path))
  }

  private entry(kind: SyncReadKind, id: string): { size: number; id: string } {
    if (kind === "asset") {
      const asset = this.index.assetByPath.get(normalizeLogicalPath(id))
      if (!asset) {
        throw new Error(`asset not found: ${id}`)
      }
      return { size: asset.size, id: asset.logicalPath }
    }
    const w = this.index.wasmById.get(id)
    if (!w) {
      throw new Error(`wasm not found: ${id}`)
    }
    if (kind === "wasm") {
      return { size: w.size, id }
    }
    const image = w.memoryImage
    if (!image) {
      throw new Error(`wasm ${id} has no memoryImage`)
    }
    return { size: image.size, id: image.sha256 }
  }

  assetSize(path: string): number {
    return this.entry("asset", path).size
  }
  wasmSize(id: string): number {
    return this.entry("wasm", id).size
  }
  memoryImageSize(id: string): number {
    return this.entry("memoryImage", id).size
  }

  findSmallestBackgroundAsset(): string | null {
    const bg = this.index.manifest.assets.filter(
      (a) => a.priority === "background"
    )
    return bg.length
      ? bg.reduce((a, b) => (b.size < a.size ? b : a)).logicalPath
      : null
  }

  readFileSync(path: string, offset = 0, length?: number): Uint8Array {
    return this.readSlice("asset", path, offset, length)
  }
  readWasmSync(id: string, offset = 0, length?: number): Uint8Array {
    return this.readSlice("wasm", id, offset, length)
  }
  readMemoryImageSync(id: string, offset = 0, length?: number): Uint8Array {
    return this.readSlice("memoryImage", id, offset, length)
  }

  private readSlice(
    kind: SyncReadKind,
    rawId: string,
    offset: number,
    length?: number
  ): Uint8Array {
    const { size, id } = this.entry(kind, rawId)
    const rem = Math.max(0, size - offset)
    const total = length === undefined ? rem : Math.min(length, rem)
    const dest = new Uint8Array(total)
    let done = 0
    while (done < total) {
      const chunk = Math.min(SYNC_IO_CHUNK_BYTES, total - done)
      const requestId = ++this.requestId
      this.control.beginRequest(requestId)
      this.assetPort.postMessage({
        type: "syncRead",
        requestId,
        kind,
        id,
        offset: offset + done,
        length: chunk,
      })
      const res = this.control.waitRequest(requestId, this.timeoutMs)
      if (res.status !== "ready") {
        throw new Error(`${kind}:${id} @${offset + done}: ${res.status}`)
      }
      const got = Math.min(res.bytes, chunk, this.control.dataBytes.byteLength)
      if (got <= 0) {
        break
      }
      dest.set(this.control.dataBytes.subarray(0, got), done)
      done += got
      if (got < chunk) {
        break
      }
    }
    return dest.subarray(0, done)
  }
}
