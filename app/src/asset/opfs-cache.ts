import type { AssetManifest } from "../shared/manifest"

const CACHE_SCHEMA_VERSION = 1
const CACHE_ROOT = "portal2web-assets-v1"
const OBJECTS_DIR = "objects"
const META_FILE = "cache-meta.json"

interface CacheMetaFile {
  readonly schemaVersion: number
  readonly release: string
  readonly verified: Record<string, { readonly size: number }>
}

export interface CacheInitResult {
  readonly readyShas: ReadonlyArray<string>
  readonly cacheHits: number
  readonly removedEntries: number
  readonly storageUsageBytes: number
  readonly storageQuotaBytes: number
}

export interface CacheStorageStats {
  readonly usageBytes: number
  readonly quotaBytes: number
}

function isNotFound(error: unknown): boolean {
  return error instanceof DOMException && error.name === "NotFoundError"
}

function writeAll(handle: FileSystemSyncAccessHandle, data: Uint8Array, at: number): void {
  let offset = 0
  while (offset < data.byteLength) {
    const written = handle.write(data.subarray(offset), { at: at + offset })
    if (written <= 0) {
      throw new Error("OPFS write returned 0 bytes")
    }
    offset += written
  }
}

function readAll(handle: FileSystemSyncAccessHandle): Uint8Array {
  const size = handle.getSize()
  const buffer = new Uint8Array(size)
  let offset = 0
  while (offset < size) {
    const read = handle.read(buffer.subarray(offset), { at: offset })
    if (read <= 0) {
      break
    }
    offset += read
  }
  return offset === size ? buffer : buffer.subarray(0, offset)
}

async function listObjectNames(dir: FileSystemDirectoryHandle): Promise<Array<string>> {
  const names: Array<string> = []
  for await (const name of dir.keys()) {
    names.push(name)
  }
  return names
}

export async function readStorageStats(): Promise<CacheStorageStats> {
  if (!navigator.storage?.estimate) {
    return { usageBytes: 0, quotaBytes: 0 }
  }
  try {
    const estimate = await navigator.storage.estimate()
    return { usageBytes: estimate.usage ?? 0, quotaBytes: estimate.quota ?? 0 }
  } catch {
    return { usageBytes: 0, quotaBytes: 0 }
  }
}

/**
 * OPFS-only content-addressed object cache. Every byte the game reads lives in
 * OPFS under portal2web-assets-v1/objects/<sha256>. No in-memory memfs is used.
 * FileSystemSyncAccessHandle is only available in workers, which is where this
 * class is constructed.
 */
export class OpfsAssetCache {
  private root!: FileSystemDirectoryHandle
  private objects!: FileSystemDirectoryHandle
  private readonly verified = new Map<string, number>()
  private readonly readHandles = new Map<string, FileSystemSyncAccessHandle>()
  private release = ""
  private metaWriteQueue: Promise<void> = Promise.resolve()

  async open(): Promise<void> {
    if (!navigator.storage?.getDirectory) {
      throw new Error("OPFS navigator.storage.getDirectory() is unavailable in this worker")
    }
    const originRoot = await navigator.storage.getDirectory()
    this.root = await originRoot.getDirectoryHandle(CACHE_ROOT, { create: true })
    this.objects = await this.root.getDirectoryHandle(OBJECTS_DIR, { create: true })
  }

  async initialize(manifest: AssetManifest): Promise<CacheInitResult> {
    const expectedSizes = new Map<string, number>()
    for (const entry of [...manifest.wasm, ...manifest.assets]) {
      expectedSizes.set(entry.sha256, entry.size)
    }

    const existingNames = await listObjectNames(this.objects)
    const meta = await this.readMeta()
    let removedEntries = 0

    if (!meta || meta.schemaVersion !== CACHE_SCHEMA_VERSION) {
      // Unknown cache layout: drop everything rather than trusting stale bytes.
      for (const name of existingNames) {
        await this.removeEntryRaw(name)
        removedEntries++
      }
      this.verified.clear()
    } else {
      for (const [sha, record] of Object.entries(meta.verified)) {
        this.verified.set(sha, record.size)
      }
      const existingSet = new Set(existingNames)
      for (const name of existingNames) {
        const recordedSize = this.verified.get(name)
        const expectedSize = expectedSizes.get(name)
        if (
          recordedSize === undefined ||
          expectedSize === undefined ||
          recordedSize !== expectedSize
        ) {
          await this.removeEntryRaw(name)
          this.verified.delete(name)
          removedEntries++
        }
      }
      for (const sha of this.verified.keys()) {
        if (!existingSet.has(sha)) {
          this.verified.delete(sha)
        }
      }
    }

    // Keep only objects referenced by the current manifest. This invalidates
    // stale releases and frees quota; content-addressed hashes may be reused.
    for (const sha of this.verified.keys()) {
      if (!expectedSizes.has(sha)) {
        await this.removeEntryIfPresent(sha)
        this.verified.delete(sha)
        removedEntries++
      }
    }

    this.release = manifest.release
    await this.persistMeta()
    await this.tryPersistStorage()

    const ready = [...this.verified.keys()].filter((sha) => expectedSizes.has(sha))
    const storage = await readStorageStats()
    return {
      readyShas: ready,
      cacheHits: ready.length,
      removedEntries,
      storageUsageBytes: storage.usageBytes,
      storageQuotaBytes: storage.quotaBytes,
    }
  }

  isVerified(sha256: string): boolean {
    return this.verified.has(sha256)
  }

  async openWriteHandle(sha256: string): Promise<FileSystemSyncAccessHandle> {
    await this.closeReadHandle(sha256)
    const fileHandle = await this.objects.getFileHandle(sha256, { create: true })
    return fileHandle.createSyncAccessHandle()
  }

  async markVerified(sha256: string, size: number): Promise<void> {
    this.verified.set(sha256, size)
    await this.persistMeta()
  }

  async removeObject(sha256: string): Promise<void> {
    await this.closeReadHandle(sha256)
    await this.removeEntryIfPresent(sha256)
    if (this.verified.delete(sha256)) {
      await this.persistMeta()
    }
  }

  async readRange(sha256: string, offset: number, length: number): Promise<Uint8Array> {
    if (length <= 0) {
      return new Uint8Array(0)
    }
    const handle = await this.getReadHandle(sha256)
    const buffer = new Uint8Array(length)
    let total = 0
    while (total < length) {
      const read = handle.read(buffer.subarray(total), { at: offset + total })
      if (read <= 0) {
        break
      }
      total += read
    }
    return total === length ? buffer : buffer.subarray(0, total)
  }

  closeAllReadHandles(): void {
    for (const handle of this.readHandles.values()) {
      try {
        handle.close()
      } catch {
        // Already closed.
      }
    }
    this.readHandles.clear()
  }

  private async getReadHandle(sha256: string): Promise<FileSystemSyncAccessHandle> {
    const existing = this.readHandles.get(sha256)
    if (existing) {
      return existing
    }
    const fileHandle = await this.objects.getFileHandle(sha256)
    const handle = await fileHandle.createSyncAccessHandle()
    this.readHandles.set(sha256, handle)
    return handle
  }

  private async closeReadHandle(sha256: string): Promise<void> {
    const existing = this.readHandles.get(sha256)
    if (!existing) {
      return
    }
    this.readHandles.delete(sha256)
    try {
      existing.close()
    } catch {
      // Already closed.
    }
  }

  private async removeEntryIfPresent(name: string): Promise<void> {
    try {
      await this.objects.removeEntry(name)
    } catch (error) {
      if (!isNotFound(error)) {
        throw error
      }
    }
  }

  private async removeEntryRaw(name: string): Promise<void> {
    try {
      await this.objects.removeEntry(name)
    } catch (error) {
      if (!isNotFound(error)) {
        throw error
      }
    }
  }

  private async readMeta(): Promise<CacheMetaFile | null> {
    try {
      const fileHandle = await this.root.getFileHandle(META_FILE)
      const handle = await fileHandle.createSyncAccessHandle()
      try {
        const bytes = readAll(handle)
        const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes))
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          "schemaVersion" in parsed &&
          "release" in parsed &&
          "verified" in parsed &&
          typeof parsed.schemaVersion === "number" &&
          typeof parsed.release === "string" &&
          typeof parsed.verified === "object" &&
          parsed.verified !== null
        ) {
          const verified: Record<string, { readonly size: number }> = {}
          for (const [sha, record] of Object.entries(parsed.verified)) {
            const recordValue: unknown = record
            if (
              typeof recordValue !== "object" ||
              recordValue === null ||
              !("size" in recordValue)
            ) {
              continue
            }
            const size: unknown = recordValue.size
            if (typeof size === "number") {
              verified[sha] = { size }
            }
          }
          return { schemaVersion: parsed.schemaVersion, release: parsed.release, verified }
        }
        return null
      } finally {
        handle.close()
      }
    } catch (error) {
      if (isNotFound(error)) {
        return null
      }
      return null
    }
  }

  private persistMeta(): Promise<void> {
    const run = async () => {
      const payload: CacheMetaFile = {
        schemaVersion: CACHE_SCHEMA_VERSION,
        release: this.release,
        verified: Object.fromEntries(
          [...this.verified.entries()].map(([sha, size]) => [sha, { size }])
        ),
      }
      const bytes = new TextEncoder().encode(JSON.stringify(payload))
      const fileHandle = await this.root.getFileHandle(META_FILE, { create: true })
      const handle = await fileHandle.createSyncAccessHandle()
      try {
        handle.truncate(0)
        writeAll(handle, bytes, 0)
        handle.flush()
      } finally {
        handle.close()
      }
    }
    const next = this.metaWriteQueue.then(run, run)
    this.metaWriteQueue = next.catch(() => undefined)
    return next
  }

  private async tryPersistStorage(): Promise<void> {
    try {
      if (navigator.storage?.persist) {
        await navigator.storage.persist()
      }
    } catch {
      // Best-effort; quota stats still drive the overlay.
    }
  }
}
