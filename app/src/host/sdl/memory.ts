export type WasmBufferSource = WebAssembly.Memory | ArrayBuffer | SharedArrayBuffer

export interface HostAllocator {
  alloc(size: number): number
  free(ptr: number): void
}

function isWasmMemory(value: unknown): value is WebAssembly.Memory {
  return typeof value === "object" && value !== null && "buffer" in value && "grow" in value
}

function resolveBuffer(source: WasmBufferSource): ArrayBufferLike {
  if (isWasmMemory(source)) {
    return source.buffer
  }
  return source
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

/** A fresh view is created whenever the underlying WebAssembly.Memory grows. */
export class WasmMemory {
  private readonly source: WasmBufferSource
  private cachedBuffer: ArrayBufferLike | null = null
  private cachedBytes: Uint8Array | null = null
  private cachedView: DataView | null = null

  constructor(source: WasmBufferSource) {
    this.source = source
  }

  get buffer(): ArrayBufferLike {
    return resolveBuffer(this.source)
  }

  get byteLength(): number {
    return this.buffer.byteLength
  }

  private refresh(): ArrayBufferLike {
    const buffer = this.buffer
    if (buffer !== this.cachedBuffer) {
      this.cachedBuffer = buffer
      this.cachedBytes = new Uint8Array(buffer)
      this.cachedView = new DataView(buffer)
    }
    return buffer
  }

  get bytes(): Uint8Array {
    this.refresh()
    if (!this.cachedBytes) {
      throw new Error("wasm memory view is not initialized")
    }
    return this.cachedBytes
  }

  get view(): DataView {
    this.refresh()
    if (!this.cachedView) {
      throw new Error("wasm memory view is not initialized")
    }
    return this.cachedView
  }

  private check(ptr: number, size: number): void {
    if (!Number.isInteger(ptr) || ptr < 0 || ptr + size > this.byteLength) {
      throw new RangeError(
        `wasm memory access out of bounds: ptr=0x${ptr.toString(16)} size=${size}`
      )
    }
  }

  u8(ptr: number): number {
    this.check(ptr, 1)
    return this.view.getUint8(ptr)
  }

  i8(ptr: number): number {
    this.check(ptr, 1)
    return this.view.getInt8(ptr)
  }

  u16(ptr: number): number {
    this.check(ptr, 2)
    return this.view.getUint16(ptr, true)
  }

  i16(ptr: number): number {
    this.check(ptr, 2)
    return this.view.getInt16(ptr, true)
  }

  u32(ptr: number): number {
    this.check(ptr, 4)
    return this.view.getUint32(ptr, true)
  }

  i32(ptr: number): number {
    this.check(ptr, 4)
    return this.view.getInt32(ptr, true)
  }

  f32(ptr: number): number {
    this.check(ptr, 4)
    return this.view.getFloat32(ptr, true)
  }

  setU8(ptr: number, value: number): void {
    this.check(ptr, 1)
    this.view.setUint8(ptr, value & 0xff)
  }

  setU16(ptr: number, value: number): void {
    this.check(ptr, 2)
    this.view.setUint16(ptr, value & 0xff_ff, true)
  }

  setU32(ptr: number, value: number): void {
    this.check(ptr, 4)
    this.view.setUint32(ptr, value >>> 0, true)
  }

  setI32(ptr: number, value: number): void {
    this.check(ptr, 4)
    this.view.setInt32(ptr, value | 0, true)
  }

  writeBytes(ptr: number, bytes: Uint8Array): void {
    this.check(ptr, bytes.byteLength)
    this.bytes.set(bytes, ptr)
  }

  readBytes(ptr: number, length: number): Uint8Array {
    this.check(ptr, length)
    return this.bytes.slice(ptr, ptr + length)
  }

  readCString(ptr: number, maxBytes = 4096): string {
    if (ptr === 0) {
      return ""
    }
    const bytes = this.bytes
    this.check(ptr, 1)
    const limit = Math.min(bytes.length, ptr + maxBytes)
    let end = ptr
    while (end < limit && bytes[end] !== 0) {
      end += 1
    }
    return textDecoder.decode(bytes.subarray(ptr, end))
  }

  /** Writes a NUL-terminated UTF-8 string and returns the byte count (excluding NUL). */
  writeCString(ptr: number, value: string, maxBytes = 4096): number {
    if (ptr === 0) {
      return 0
    }
    const encoded = textEncoder.encode(value)
    const length = Math.min(encoded.length, Math.max(0, maxBytes - 1))
    this.check(ptr, length + 1)
    this.bytes.set(encoded.subarray(0, length), ptr)
    this.bytes[ptr + length] = 0
    return length
  }
}

export interface BumpAllocator extends HostAllocator {
  readonly allocations: Map<number, number>
  reset(): void
}

/** Host-side bump allocator for tests and fixed scratch buffers. */
export function createBumpAllocator(
  memory: WasmMemory,
  start: number,
  size: number
): BumpAllocator {
  let offset = start
  const end = start + size
  const allocations = new Map<number, number>()
  return {
    allocations,
    alloc(requested: number): number {
      const alignedSize = (Math.max(1, requested) + 7) & ~7
      const ptr = (offset + 7) & ~7
      if (ptr < start || ptr + alignedSize > end || ptr + alignedSize > memory.byteLength) {
        throw new RangeError("host bump allocator out of memory")
      }
      offset = ptr + alignedSize
      allocations.set(ptr, requested)
      return ptr
    },
    free(ptr: number): void {
      allocations.delete(ptr)
    },
    reset(): void {
      offset = start
      allocations.clear()
    },
  }
}

export function encodeUtf8(value: string): Uint8Array {
  return textEncoder.encode(value)
}

export function decodeUtf8(bytes: Uint8Array): string {
  return textDecoder.decode(bytes)
}
