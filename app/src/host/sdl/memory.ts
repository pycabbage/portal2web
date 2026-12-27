export type WasmBufferSource =
  | WebAssembly.Memory
  | ArrayBuffer
  | SharedArrayBuffer

export interface HostAllocator {
  alloc(size: number): number
  free(ptr: number): void
}

const enc = new TextEncoder()
const dec = new TextDecoder()

/** Refreshable view over WebAssembly.Memory (handles memory.grow). */
export class WasmMemory {
  private readonly src: WasmBufferSource
  private buf: ArrayBufferLike | null = null
  private u8a: Uint8Array | null = null
  private dv: DataView | null = null

  constructor(source: WasmBufferSource) {
    this.src = source
  }

  get buffer(): ArrayBufferLike {
    return "buffer" in this.src ? this.src.buffer : this.src
  }

  get byteLength(): number {
    return this.buffer.byteLength
  }

  private sync(): { b: Uint8Array; v: DataView } {
    const buf = this.buffer
    if (buf !== this.buf || !this.u8a || !this.dv) {
      this.buf = buf
      this.u8a = new Uint8Array(buf)
      this.dv = new DataView(buf)
    }
    return { b: this.u8a, v: this.dv }
  }

  get bytes(): Uint8Array {
    return this.sync().b
  }

  get view(): DataView {
    return this.sync().v
  }

  private at(p: number, sz: number): DataView {
    if (!Number.isInteger(p) || p < 0 || p + sz > this.byteLength) {
      throw new RangeError(`wasm OOB: 0x${p.toString(16)} +${sz}`)
    }
    return this.view
  }

  u8(p: number): number {
    return this.at(p, 1).getUint8(p)
  }

  u16(p: number): number {
    return this.at(p, 2).getUint16(p, true)
  }

  u32(p: number): number {
    return this.at(p, 4).getUint32(p, true)
  }

  i32(p: number): number {
    return this.at(p, 4).getInt32(p, true)
  }

  f32(p: number): number {
    return this.at(p, 4).getFloat32(p, true)
  }

  setU8(p: number, v: number): void {
    this.at(p, 1).setUint8(p, v & 0xff)
  }

  setU16(p: number, v: number): void {
    this.at(p, 2).setUint16(p, v & 0xff_ff, true)
  }

  setU32(p: number, v: number): void {
    this.at(p, 4).setUint32(p, v >>> 0, true)
  }

  setI32(p: number, v: number): void {
    this.at(p, 4).setInt32(p, v | 0, true)
  }

  writeBytes(p: number, b: Uint8Array): void {
    this.at(p, b.byteLength)
    this.bytes.set(b, p)
  }

  readBytes(p: number, len: number): Uint8Array {
    this.at(p, len)
    return this.bytes.slice(p, p + len)
  }

  readCString(p: number, max = 4096): string {
    if (!p) {
      return ""
    }
    this.at(p, 1)
    const s = this.bytes.subarray(p, Math.min(this.byteLength, p + max))
    const nul = s.indexOf(0)
    return dec.decode(nul === -1 ? s : s.subarray(0, nul))
  }

  writeCString(p: number, val: string, max = 4096): number {
    if (!p) {
      return 0
    }
    const b = enc.encode(val)
    const n = Math.min(b.length, Math.max(0, max - 1))
    this.at(p, n + 1)
    this.bytes.set(b.subarray(0, n), p)
    this.bytes[p + n] = 0
    return n
  }
}

export interface BumpAllocator extends HostAllocator {
  readonly allocations: Map<number, number>
  reset(): void
}

export function createBumpAllocator(
  memory: WasmMemory,
  start: number,
  size: number
): BumpAllocator {
  let off = start
  const end = start + size
  const allocations = new Map<number, number>()
  return {
    allocations,
    alloc(req) {
      const sz = (Math.max(1, req) + 7) & ~7
      const ptr = (off + 7) & ~7
      if (ptr < start || ptr + sz > end || ptr + sz > memory.byteLength) {
        throw new RangeError("host bump allocator OOM")
      }
      off = ptr + sz
      allocations.set(ptr, req)
      return ptr
    },
    free: (p) => {
      allocations.delete(p)
    },
    reset: () => {
      off = start
      allocations.clear()
    },
  }
}

export function encodeUtf8(v: string): Uint8Array {
  return enc.encode(v)
}

export function decodeUtf8(b: Uint8Array): string {
  return dec.decode(b)
}

export function allocCString(
  m: WasmMemory,
  a: HostAllocator,
  v: string
): number {
  const b = enc.encode(v)
  const p = a.alloc(b.byteLength + 1)
  m.writeBytes(p, b)
  m.setU8(p + b.byteLength, 0)
  return p
}
