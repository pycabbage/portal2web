import type { WasmModuleEntry } from "../shared/manifest.ts"
import { sha256Hex } from "../shared/sha256.ts"
import type { SharedRuntimeLayout } from "./shared-memory-layout.ts"

/** Minimal AssetFS surface needed by the CP2 wasm loader (sync SAB reads). */
export interface WasmAssetSource {
  readWasmSync(wasmId: string, offset?: number, length?: number): Uint8Array
  wasmSize(wasmId: string): number
  readMemoryImageSync?(wasmId: string, offset?: number, length?: number): Uint8Array
  memoryImageSize?(wasmId: string): number
}

export interface LoadedWasmModule {
  readonly entry: WasmModuleEntry
  readonly module: WebAssembly.Module
  readonly byteLength: number
  readonly sha256: string
  readonly readMs: number
  readonly verifyMs: number
  readonly compileMs: number
  readonly fromCache: boolean
}

export interface LoadedMemoryImage {
  readonly entry: WasmModuleEntry
  readonly bytes: Uint8Array
  readonly offset: number
  readonly sha256: string
  readonly readMs: number
  readonly verifyMs: number
}

export type WasmCompileFunction = (bytes: Uint8Array) => Promise<WebAssembly.Module>
export type WasmStreamingCompileFunction = (response: Response) => Promise<WebAssembly.Module>

export interface WasmModuleLoaderOptions {
  /** Overrides the whole compile path (used by tests). */
  readonly compile?: WasmCompileFunction
  /** Plain fallback compiler when streaming is preferred/fails. */
  readonly plainCompile?: WasmCompileFunction
  /** Injectable WebAssembly.compileStreaming implementation (tests). */
  readonly streamingCompile?: WasmStreamingCompileFunction
  /** Injectable streaming Response factory (tests). */
  readonly createStreamingResponse?: (bytes: Uint8Array) => Response
  /**
   * Use WebAssembly.compileStreaming(new Response(bytes)) when supported.
   * Defaults to WebAssembly.compile since AssetFS returns already-buffered
   * bytes (SHA-256 verification requires the bytes anyway).
   */
  readonly preferStreaming?: boolean
  /** Fall back to WebAssembly.compile when streaming compilation throws. Default true. */
  readonly fallbackOnStreamingError?: boolean
  readonly onStreamingFallback?: (error: unknown) => void
  readonly verifyHash?: (bytes: Uint8Array) => Promise<string>
}

export class WasmIntegrityError extends Error {
  readonly expectedSha256: string
  readonly actualSha256: string

  constructor(message: string, expectedSha256: string, actualSha256: string) {
    super(message)
    this.name = "WasmIntegrityError"
    this.expectedSha256 = expectedSha256
    this.actualSha256 = actualSha256
  }
}

export class WasmLoaderError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "WasmLoaderError"
  }
}

export async function compileWasmOnce(
  bytes: Uint8Array,
  options?: {
    readonly preferStreaming?: boolean
    readonly compile?: WasmCompileFunction
    readonly streamingCompile?: WasmStreamingCompileFunction
    readonly createStreamingResponse?: (bytes: Uint8Array) => Response
    readonly fallbackCompile?: WasmCompileFunction
    readonly fallbackOnStreamingError?: boolean
    readonly onStreamingFallback?: (error: unknown) => void
  }
): Promise<WebAssembly.Module> {
  if (options?.compile) {
    return options.compile(bytes)
  }
  const streamingCompile =
    options?.streamingCompile ??
    (typeof WebAssembly.compileStreaming === "function"
      ? WebAssembly.compileStreaming.bind(WebAssembly)
      : undefined)
  if (
    options?.preferStreaming === true &&
    streamingCompile &&
    (options.createStreamingResponse !== undefined || typeof Response === "function")
  ) {
    try {
      let response: Response
      if (options.createStreamingResponse) {
        response = options.createStreamingResponse(bytes)
      } else {
        const copy = new Uint8Array(bytes.byteLength)
        copy.set(bytes)
        response = new Response(copy, {
          headers: { "Content-Type": "application/wasm" },
        })
      }
      return await streamingCompile(response)
    } catch (error) {
      if (options.fallbackOnStreamingError === false) {
        throw error
      }
      options.onStreamingFallback?.(error)
    }
  }
  if (options?.fallbackCompile) {
    return options.fallbackCompile(bytes)
  }
  return WebAssembly.compile(bytes)
}

/**
 * Fetches wasm blobs through AssetFS's synchronous SAB read path, verifies the
 * manifest size and SHA-256, and compiles each module exactly once. The
 * resulting WebAssembly.Module is cloneable and shared with every Worker.
 */
export class WasmModuleLoader {
  private readonly source: WasmAssetSource
  private readonly compile: WasmCompileFunction
  private readonly verifyHash: (bytes: Uint8Array) => Promise<string>
  private readonly moduleCache = new Map<string, Promise<LoadedWasmModule>>()
  private readonly imageCache = new Map<string, Promise<LoadedMemoryImage>>()
  readonly stats = {
    modulesLoaded: 0,
    modulesCompiled: 0,
    moduleCacheHits: 0,
    memoryImagesLoaded: 0,
    bytesRead: 0,
  }

  constructor(source: WasmAssetSource, options: WasmModuleLoaderOptions = {}) {
    this.source = source
    this.verifyHash = options.verifyHash ?? sha256Hex
    const preferStreaming = options.preferStreaming === true
    this.compile =
      options.compile ??
      ((bytes) =>
        compileWasmOnce(bytes, {
          preferStreaming,
          streamingCompile: options.streamingCompile,
          createStreamingResponse: options.createStreamingResponse,
          fallbackCompile: options.plainCompile,
          fallbackOnStreamingError: options.fallbackOnStreamingError,
          onStreamingFallback: options.onStreamingFallback,
        }))
  }

  loadModule(entry: WasmModuleEntry): Promise<LoadedWasmModule> {
    const key = `${entry.id}:${entry.sha256}`
    const existing = this.moduleCache.get(key)
    if (existing) {
      return existing.then((loaded) => ({ ...loaded, fromCache: true }))
    }
    const loadPromise = this.loadModuleUncached(entry)
    this.moduleCache.set(key, loadPromise)
    return loadPromise.catch((error: unknown) => {
      this.moduleCache.delete(key)
      throw error
    })
  }

  private async loadModuleUncached(entry: WasmModuleEntry): Promise<LoadedWasmModule> {
    const readStarted = performance.now()
    const declaredSize = this.source.wasmSize(entry.id)
    if (declaredSize !== entry.size) {
      throw new WasmIntegrityError(
        `wasm ${entry.id}: AssetFS size ${declaredSize} != manifest size ${entry.size}`,
        entry.sha256,
        ""
      )
    }
    const bytes = this.source.readWasmSync(entry.id, 0, entry.size)
    const readMs = performance.now() - readStarted
    if (bytes.byteLength !== entry.size) {
      throw new WasmIntegrityError(
        `wasm ${entry.id}: read ${bytes.byteLength} bytes, expected ${entry.size}`,
        entry.sha256,
        ""
      )
    }
    this.stats.bytesRead += bytes.byteLength
    const verifyStarted = performance.now()
    const actualSha = await this.verifyHash(bytes)
    const verifyMs = performance.now() - verifyStarted
    if (actualSha !== entry.sha256) {
      throw new WasmIntegrityError(
        `wasm ${entry.id}: sha256 mismatch (expected ${entry.sha256}, got ${actualSha})`,
        entry.sha256,
        actualSha
      )
    }
    const compileStarted = performance.now()
    const module = await this.compile(bytes)
    const compileMs = performance.now() - compileStarted
    this.stats.modulesLoaded += 1
    this.stats.modulesCompiled += 1
    return {
      entry,
      module,
      byteLength: bytes.byteLength,
      sha256: actualSha,
      readMs,
      verifyMs,
      compileMs,
      fromCache: false,
    }
  }

  /** Load and verify a HostImageOnce memory image (written once before instantiate). */
  loadMemoryImage(entry: WasmModuleEntry): Promise<LoadedMemoryImage> {
    const image = entry.memoryImage
    if (!image) {
      return Promise.reject(new WasmLoaderError(`wasm ${entry.id} has no memoryImage`))
    }
    if (!this.source.readMemoryImageSync) {
      return Promise.reject(
        new WasmLoaderError(`AssetFS does not provide readMemoryImageSync for ${entry.id}`)
      )
    }
    const key = `${entry.id}:${image.sha256}:${image.offset ?? 0}`
    const existing = this.imageCache.get(key)
    if (existing) {
      return existing
    }
    const loadPromise = this.loadMemoryImageUncached(entry)
    this.imageCache.set(key, loadPromise)
    return loadPromise.catch((error: unknown) => {
      this.imageCache.delete(key)
      throw error
    })
  }

  private async loadMemoryImageUncached(entry: WasmModuleEntry): Promise<LoadedMemoryImage> {
    const image = entry.memoryImage
    if (!image) {
      throw new WasmLoaderError(`wasm ${entry.id} has no memoryImage`)
    }
    const readStarted = performance.now()
    if (this.source.memoryImageSize && this.source.memoryImageSize(entry.id) !== image.size) {
      throw new WasmIntegrityError(
        `wasm ${entry.id}: memoryImage AssetFS size mismatch`,
        image.sha256,
        ""
      )
    }
    const bytes = this.source.readMemoryImageSync?.(entry.id, 0, image.size)
    if (!bytes) {
      throw new WasmLoaderError(`AssetFS does not provide readMemoryImageSync for ${entry.id}`)
    }
    const readMs = performance.now() - readStarted
    if (bytes.byteLength !== image.size) {
      throw new WasmIntegrityError(
        `wasm ${entry.id}: memoryImage read ${bytes.byteLength} bytes, expected ${image.size}`,
        image.sha256,
        ""
      )
    }
    this.stats.bytesRead += bytes.byteLength
    const verifyStarted = performance.now()
    const actualSha = await this.verifyHash(bytes)
    const verifyMs = performance.now() - verifyStarted
    if (actualSha !== image.sha256) {
      throw new WasmIntegrityError(
        `wasm ${entry.id}: memoryImage sha256 mismatch (expected ${image.sha256}, got ${actualSha})`,
        image.sha256,
        actualSha
      )
    }
    this.stats.memoryImagesLoaded += 1
    return {
      entry,
      bytes,
      offset: image.offset ?? 0,
      sha256: actualSha,
      readMs,
      verifyMs,
    }
  }
}

export interface MemoryImageRange {
  readonly id: string
  readonly start: number
  readonly end: number
}

/**
 * Writes verified HostImageOnce blobs into shared memory once, checking that
 * each write stays inside the static-image window and never overlaps another.
 */
export class SharedMemoryImageWriter {
  private readonly ranges: Array<MemoryImageRange> = []
  private readonly layout: SharedRuntimeLayout

  constructor(layout: SharedRuntimeLayout) {
    this.layout = layout
  }

  write(image: LoadedMemoryImage): MemoryImageRange {
    const start = image.offset
    const end = start + image.bytes.byteLength
    if (!Number.isInteger(start) || start < 0) {
      throw new Error(`invalid memory image offset: ${start}`)
    }
    if (end > this.layout.staticImageBytes) {
      throw new Error(
        `memory image ${image.entry.id} [0x${start.toString(16)}, 0x${end.toString(16)}) exceeds static image window [0x0, 0x${this.layout.staticImageBytes.toString(16)})`
      )
    }
    if (end > this.layout.totalBytes) {
      throw new Error(`memory image ${image.entry.id} exceeds shared memory size`)
    }
    for (const range of this.ranges) {
      if (start < range.end && range.start < end) {
        throw new Error(
          `memory image collision: ${image.entry.id} overlaps ${range.id} at [0x${range.start.toString(16)}, 0x${range.end.toString(16)})`
        )
      }
    }
    const bytes = new Uint8Array(this.layout.buffer)
    bytes.set(image.bytes, start)
    const range = { id: image.entry.id, start, end }
    this.ranges.push(range)
    return range
  }

  get writtenRanges(): ReadonlyArray<MemoryImageRange> {
    return this.ranges
  }
}
