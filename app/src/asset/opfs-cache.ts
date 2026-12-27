const CREATE = { create: true }

function safeClose(h: FileSystemSyncAccessHandle, flush = false): void {
  try {
    if (flush) {
      h.flush()
    }
  } catch {
    // Best effort.
  }
  try {
    h.close()
  } catch {
    // Already closed.
  }
}

export class OpfsAssetCache {
  private objects!: FileSystemDirectoryHandle
  private readonly reads = new Map<string, FileSystemSyncAccessHandle>()

  async initialize(
    objectsBySha: ReadonlyMap<string, { readonly size: number }>
  ): Promise<ReadonlyArray<string>> {
    const origin = await navigator.storage?.getDirectory?.()
    if (!origin) {
      throw new Error("OPFS storage is unavailable in this worker")
    }
    const root = await origin.getDirectoryHandle("portal2web-assets-v1", CREATE)
    this.objects = await root.getDirectoryHandle("objects", CREATE)
    const ready: Array<string> = []
    for await (const name of this.objects.keys()) {
      const size = objectsBySha.get(name)?.size
      const fh =
        size === undefined ? null : await this.objects.getFileHandle(name)
      if (fh && (await fh.getFile()).size === size) {
        ready.push(name)
      } else {
        await this.removeObject(name)
      }
    }
    await navigator.storage?.persist?.().catch(() => undefined)
    return ready
  }

  async writeStream(
    sha: string,
    maxSize: number,
    body: ReadableStream<Uint8Array> | null,
    onChunk: (slice: Uint8Array) => void
  ): Promise<number> {
    this.closeRead(sha)
    const h = await (
      await this.objects.getFileHandle(sha, CREATE)
    ).createSyncAccessHandle()
    let written = 0
    try {
      h.truncate(0)
      for await (const chunk of body ?? []) {
        if (written + chunk.byteLength > maxSize) {
          throw new Error(`exceeds size ${maxSize}`)
        }
        for (let off = 0; off < chunk.byteLength;) {
          const part = chunk.subarray(off)
          const n = h.write(part, { at: written })
          if (n <= 0) {
            throw new Error("OPFS write returned 0 bytes")
          }
          onChunk(part.subarray(0, n))
          written += n
          off += n
        }
      }
      return written
    } finally {
      safeClose(h, true)
    }
  }

  async removeObject(sha: string): Promise<void> {
    this.closeRead(sha)
    await this.objects.removeEntry(sha).catch(() => undefined)
  }

  async readRange(sha: string, off: number, len: number): Promise<Uint8Array> {
    if (len <= 0) {
      return new Uint8Array(0)
    }
    let h = this.reads.get(sha)
    if (!h) {
      h = await (await this.objects.getFileHandle(sha)).createSyncAccessHandle()
      this.reads.set(sha, h)
    }
    const buf = new Uint8Array(len)
    let got = 0
    while (got < len) {
      const n = h.read(buf.subarray(got), { at: off + got })
      if (n <= 0) {
        break
      }
      got += n
    }
    return got === len ? buf : buf.subarray(0, got)
  }

  closeAllReadHandles(): void {
    this.reads.forEach((h) => safeClose(h))
    this.reads.clear()
  }

  private closeRead(sha: string): void {
    const h = this.reads.get(sha)
    if (h) {
      this.reads.delete(sha)
      safeClose(h)
    }
  }
}
