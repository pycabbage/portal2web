import type { WasmModuleEntry } from "../shared/manifest.ts"
import { sha256Hex } from "../shared/sha256.ts"
import type { SharedRuntimeLayout } from "./shared-memory-layout.ts"

export interface WasmAssetSource {
  readWasmSync(wasmId: string, offset?: number, length?: number): Uint8Array
  wasmSize(wasmId: string): number
  readMemoryImageSync?(
    wasmId: string,
    offset?: number,
    length?: number
  ): Uint8Array
  memoryImageSize?(wasmId: string): number
}

export interface LoadedWasmModule {
  readonly entry: WasmModuleEntry
  readonly module: WebAssembly.Module
  readonly byteLength: number
  readonly sha256: string
  readonly fromCache: boolean
}

export interface LoadedMemoryImage {
  readonly entry: WasmModuleEntry
  readonly bytes: Uint8Array
  readonly offset: number
  readonly sha256: string
}

export interface WasmCompileOptions {
  readonly compile?: (bytes: Uint8Array) => Promise<WebAssembly.Module>
  readonly fallbackCompile?: (bytes: Uint8Array) => Promise<WebAssembly.Module>
  readonly streamingCompile?: (resp: Response) => Promise<WebAssembly.Module>
  readonly preferStreaming?: boolean
  readonly fallbackOnStreamingError?: boolean
  readonly onStreamingFallback?: (error: unknown) => void
}

export class WasmIntegrityError extends Error {
  readonly expectedSha256: string
  readonly actualSha256: string
  constructor(msg: string, expectedSha256: string, actualSha256: string) {
    super(msg)
    this.name = "WasmIntegrityError"
    this.expectedSha256 = expectedSha256
    this.actualSha256 = actualSha256
  }
}

export async function compileWasmOnce(
  bytes: Uint8Array,
  o?: WasmCompileOptions
): Promise<WebAssembly.Module> {
  if (o?.compile) {
    return o.compile(bytes)
  }
  const stream =
    o?.streamingCompile ??
    (typeof WebAssembly.compileStreaming === "function"
      ? WebAssembly.compileStreaming.bind(WebAssembly)
      : undefined)
  if (o?.preferStreaming && stream && typeof Response === "function") {
    try {
      return await stream(
        new Response(new Uint8Array(bytes), {
          headers: { "Content-Type": "application/wasm" },
        })
      )
    } catch (error) {
      if (o.fallbackOnStreamingError === false) {
        throw error
      }
      o.onStreamingFallback?.(error)
    }
  }
  return (o?.fallbackCompile ?? WebAssembly.compile)(bytes)
}

function cached<T>(
  map: Map<string, Promise<T>>,
  key: string,
  fn: () => Promise<T>
): Promise<T> {
  const hit = map.get(key)
  if (hit) {
    return hit
  }
  const p = fn()
  map.set(key, p)
  return p.catch((error: unknown) => {
    map.delete(key)
    throw error
  })
}

export class WasmModuleLoader {
  private readonly src: WasmAssetSource
  private readonly compile: (b: Uint8Array) => Promise<WebAssembly.Module>
  private readonly mods = new Map<string, Promise<LoadedWasmModule>>()
  private readonly imgs = new Map<string, Promise<LoadedMemoryImage>>()
  readonly stats = { modulesCompiled: 0, memoryImagesLoaded: 0 }

  constructor(src: WasmAssetSource, opts: WasmCompileOptions = {}) {
    this.src = src
    this.compile = opts.compile ?? ((b) => compileWasmOnce(b, opts))
  }

  private async verify(
    lbl: string,
    size: number,
    sha: string,
    read: () => Uint8Array,
    declared?: number
  ): Promise<Uint8Array> {
    if (declared !== undefined && declared !== size) {
      throw new WasmIntegrityError(`${lbl}: size mismatch`, sha, "")
    }
    const bytes = read()
    if (bytes.byteLength !== size) {
      throw new WasmIntegrityError(`${lbl}: read size mismatch`, sha, "")
    }
    const actual = await sha256Hex(bytes)
    if (actual !== sha) {
      throw new WasmIntegrityError(`${lbl}: sha256 mismatch`, sha, actual)
    }
    return bytes
  }

  loadModule(entry: WasmModuleEntry): Promise<LoadedWasmModule> {
    const key = `${entry.id}:${entry.sha256}`
    const hit = this.mods.get(key)
    if (hit) {
      return hit.then((m) => ({ ...m, fromCache: true }))
    }
    return cached(this.mods, key, async () => {
      const bytes = await this.verify(
        `wasm ${entry.id}`,
        entry.size,
        entry.sha256,
        () => this.src.readWasmSync(entry.id, 0, entry.size),
        this.src.wasmSize(entry.id)
      )
      const module = await this.compile(bytes)
      this.stats.modulesCompiled += 1
      return {
        entry,
        module,
        byteLength: bytes.byteLength,
        sha256: entry.sha256,
        fromCache: false,
      }
    })
  }

  loadMemoryImage(entry: WasmModuleEntry): Promise<LoadedMemoryImage> {
    const img = entry.memoryImage
    const src = this.src
    if (!img || typeof src.readMemoryImageSync !== "function") {
      return Promise.reject(new Error(`wasm ${entry.id}: missing memoryImage`))
    }
    return cached(
      this.imgs,
      `${entry.id}:${img.sha256}:${img.offset ?? 0}`,
      async () => {
        const bytes = await this.verify(
          `wasm ${entry.id} memoryImage`,
          img.size,
          img.sha256,
          () => {
            if (!src.readMemoryImageSync) {
              throw new Error(`wasm ${entry.id}: missing memoryImage reader`)
            }
            return src.readMemoryImageSync(entry.id, 0, img.size)
          },
          this.src.memoryImageSize?.(entry.id)
        )
        this.stats.memoryImagesLoaded += 1
        return { entry, bytes, offset: img.offset ?? 0, sha256: img.sha256 }
      }
    )
  }
}

export class SharedMemoryImageWriter {
  private readonly ranges: Array<{ id: string; start: number; end: number }> =
    []
  private readonly layout: SharedRuntimeLayout
  constructor(layout: SharedRuntimeLayout) {
    this.layout = layout
  }

  write(image: LoadedMemoryImage): void {
    const start = image.offset
    const end = start + image.bytes.byteLength
    if (
      !Number.isInteger(start) ||
      start < 0 ||
      end > this.layout.staticImageBytes ||
      end > this.layout.totalBytes
    ) {
      throw new Error(`memory image ${image.entry.id} out of bounds`)
    }
    for (const r of this.ranges) {
      if (start < r.end && r.start < end) {
        throw new Error(`memory image collision: ${image.entry.id} vs ${r.id}`)
      }
    }
    new Uint8Array(this.layout.buffer).set(image.bytes, start)
    this.ranges.push({ id: image.entry.id, start, end })
  }
}
