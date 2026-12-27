const MAGIC = 0x47_50_55_43
const VERSION = 1

export const GPU_COMMAND_CACHE_LINE_BYTES = 64
export const GPU_COMMAND_HEAD_OFFSET = 0
export const GPU_COMMAND_TAIL_OFFSET = 64
export const GPU_COMMAND_SEQUENCE_OFFSET = 128
export const GPU_COMMAND_STATUS_OFFSET = 192
const [COMP_OFF, COMP_SLOTS, COMP_STRIDE] = [256, 32, 4]

export const GPU_COMMAND_RING_OFFSET = 1024
export const GPU_COMMAND_CAPACITY = 256
const REC_U32 = 16
export const GPU_COMMAND_DATA_OFFSET =
  GPU_COMMAND_RING_OFFSET + GPU_COMMAND_CAPACITY * REC_U32 * 4
export const GPU_COMMAND_DATA_BYTES = 4 * 1024 * 1024
const BUF_BYTES = GPU_COMMAND_DATA_OFFSET + GPU_COMMAND_DATA_BYTES

const [HEAD_I, TAIL_I, SEQ_I, STAT_I, RING_I] = [0, 16, 32, 48, 256]
const [ST_MAGIC, ST_VER, ST_CAP, ST_READY, ST_BACKEND, ST_SHARED, ST_FRAMES] = [
  0, 1, 2, 3, 4, 5, 6,
]
const ST_FRAME_ID = 7
export const GPU_STATUS_PRODUCER_LOCK = 8

export type GpuBackendName = "none" | "webgpu" | "2d" | "error"
const BACKENDS: ReadonlyArray<GpuBackendName> = [
  "none",
  "webgpu",
  "2d",
  "error",
]

export const GPU_OP_CLEAR = 1
export const GPU_OP_RESIZE = 2
export const GPU_OP_CREATE_BUFFER = 3
export const GPU_OP_WRITE_BUFFER = 4
export const GPU_OP_CREATE_TEXTURE = 5
export const GPU_OP_WRITE_TEXTURE = 6
export const GPU_OP_DRAW = 7
export const GPU_OP_PRESENT = 8
export const GPU_OP_DESTROY_RESOURCE = 9
export const GPU_OP_MAP_READBACK = 10
export const GPU_OP_ON_SUBMITTED_WORK_DONE = 11
export const GPU_OP_COPY_BUFFER = 12
export const GPU_OP_CREATE_SHADER_MODULE = 13
export const GPU_OP_CREATE_RENDER_PIPELINE = 14
export const GPU_OP_CREATE_SAMPLER = 15
export const GPU_OP_CREATE_BIND_GROUP = 16
export const GPU_OP_DRAW_PRIMITIVES = 17

export const GPU_BUFFER_USAGE_COPY_SRC = 0x04
export const GPU_BUFFER_USAGE_COPY_DST = 0x08
export const GPU_BUFFER_USAGE_INDEX = 0x10
export const GPU_BUFFER_USAGE_VERTEX = 0x20
export const GPU_BUFFER_USAGE_UNIFORM = 0x40

export const GPU_TEXTURE_FORMAT_RGBA8_UNORM = 0
export const GPU_TEXTURE_FORMAT_BGRA8_UNORM = 1
export const GPU_TEXTURE_FORMAT_R8_UNORM = 2
export const GPU_TEXTURE_FORMAT_RG8_UNORM = 3
export const GPU_TEXTURE_FORMAT_R16_FLOAT = 4
export const GPU_TEXTURE_FORMAT_RG16_FLOAT = 5
export const GPU_TEXTURE_FORMAT_RGBA16_FLOAT = 6
export const GPU_TEXTURE_FORMAT_R32_FLOAT = 7
export const GPU_TEXTURE_FORMAT_RG32_FLOAT = 8
export const GPU_TEXTURE_FORMAT_RGBA32_FLOAT = 9
export const GPU_TEXTURE_FORMAT_DEPTH24_PLUS = 10
export const GPU_TEXTURE_FORMAT_DEPTH32_FLOAT = 11
export const GPU_TEXTURE_FORMAT_DEPTH24_PLUS_STENCIL8 = 12
export const GPU_TEXTURE_FORMAT_BGRA8_UNORM_SRGB = 13
export const GPU_TEXTURE_FORMAT_RGBA8_UNORM_SRGB = 14
export const GPU_TEXTURE_FORMAT_RGB10A2_UNORM = 15
export const GPU_TEXTURE_FORMAT_DEPTH16_UNORM = 16
export const GPU_TEXTURE_FORMAT_BC1_RGBA_UNORM = 17
export const GPU_TEXTURE_FORMAT_BC2_RGBA_UNORM = 20
export const GPU_TEXTURE_FORMAT_BC3_RGBA_UNORM = 18

export const GPU_SPACE_ARENA = 0
export const GPU_SPACE_WASM_MEMORY = 1

export const GPU_CLEAR_COLOR = 1
export const GPU_CLEAR_DEPTH = 2
export const GPU_CLEAR_STENCIL = 4

const [COMP_PENDING, COMP_DONE, COMP_ERROR] = [1, 2, 3]

export interface GpuCommandDescriptor {
  readonly sequence: number
  readonly opcode: number
  readonly handle: number
  readonly a: number
  readonly b: number
  readonly c: number
  readonly d: number
  readonly e: number
  readonly f: number
  readonly g: number
  readonly h: number
}

export interface GpuCommandStatus {
  readonly ready: boolean
  readonly backend: GpuBackendName
  readonly sharedBufferSourceSupported: boolean | null
  readonly presentedFrames: number
  readonly lastFrameId: number
}

export interface GpuClearOptions {
  readonly flags?: number
  readonly colorHandle?: number
  readonly colorLevel?: number
  readonly depthHandle?: number
  readonly depthLevel?: number
  readonly depthBits?: number
  readonly stencil?: number
}

export function createGpuCommandBuffer(): SharedArrayBuffer {
  const buf = new SharedArrayBuffer(BUF_BYTES)
  const ints = new Int32Array(buf)
  Atomics.store(ints, STAT_I + ST_MAGIC, MAGIC | 0)
  Atomics.store(ints, STAT_I + ST_VER, VERSION)
  Atomics.store(ints, STAT_I + ST_CAP, GPU_COMMAND_CAPACITY)
  return buf
}

function assertBuf(buf: SharedArrayBuffer): Int32Array {
  if (buf.byteLength < BUF_BYTES) {
    throw new Error(`gpu command buffer is too small: ${buf.byteLength}`)
  }
  const ints = new Int32Array(buf)
  const magic = Atomics.load(ints, STAT_I + ST_MAGIC) >>> 0
  const ver = Atomics.load(ints, STAT_I + ST_VER)
  const cap = Atomics.load(ints, STAT_I + ST_CAP)
  if (magic !== MAGIC || ver !== VERSION || cap !== GPU_COMMAND_CAPACITY) {
    throw new Error("gpu command buffer magic/version/capacity mismatch")
  }
  return ints
}

function recIdx(seq: number): number {
  return (seq % GPU_COMMAND_CAPACITY) * REC_U32 + RING_I
}

export class GpuCommandRecorder {
  readonly buffer: SharedArrayBuffer
  readonly data: Uint8Array
  private readonly ints: Int32Array
  private readonly uints: Uint32Array
  private readonly waitMs: number
  private lockDepth = 0

  constructor(
    buffer: SharedArrayBuffer,
    options?: { readonly waitTimeoutMs?: number }
  ) {
    this.buffer = buffer
    this.ints = assertBuf(buffer)
    this.uints = new Uint32Array(buffer)
    this.data = new Uint8Array(
      buffer,
      GPU_COMMAND_DATA_OFFSET,
      GPU_COMMAND_DATA_BYTES
    )
    this.waitMs = options?.waitTimeoutMs ?? 1000
  }

  get tail(): number {
    return Atomics.load(this.ints, TAIL_I)
  }

  get head(): number {
    return Atomics.load(this.ints, HEAD_I)
  }

  get sequence(): number {
    return Atomics.load(this.ints, SEQ_I)
  }

  private lock(): void {
    const idx = STAT_I + GPU_STATUS_PRODUCER_LOCK
    for (let spins = 0; ; spins += 1) {
      if (Atomics.compareExchange(this.ints, idx, 0, 1) === 0) {
        return
      }
      if (spins < 32) {
        continue
      }
      try {
        Atomics.wait(this.ints, idx, 1, 1)
      } catch {
        const until = Date.now() + 1
        while (Date.now() < until) {
          // Main-thread fallback backoff.
        }
      }
    }
  }

  withProducerLock<T>(fn: () => T): T {
    if (this.lockDepth === 0) {
      this.lock()
    }
    this.lockDepth += 1
    try {
      return fn()
    } finally {
      this.lockDepth -= 1
      if (this.lockDepth === 0) {
        const idx = STAT_I + GPU_STATUS_PRODUCER_LOCK
        Atomics.store(this.ints, idx, 0)
        Atomics.notify(this.ints, idx)
      }
    }
  }

  writeArena(offset: number, bytes: Uint8Array): void {
    if (offset < 0 || offset + bytes.byteLength > this.data.byteLength) {
      throw new RangeError(`gpu arena write out of bounds: ${offset}`)
    }
    this.data.set(bytes, offset)
  }

  private payloadOp(op: number) {
    return (h: number, off: number, len: number, sp = GPU_SPACE_ARENA): void =>
      this.push(op, h, off, len, sp)
  }

  readonly recordCreateShaderModule = this.payloadOp(
    GPU_OP_CREATE_SHADER_MODULE
  )
  readonly recordCreateRenderPipeline = this.payloadOp(
    GPU_OP_CREATE_RENDER_PIPELINE
  )
  readonly recordCreateSampler = this.payloadOp(GPU_OP_CREATE_SAMPLER)
  readonly recordCreateBindGroup = this.payloadOp(GPU_OP_CREATE_BIND_GROUP)
  readonly recordDrawPrimitives = this.payloadOp(GPU_OP_DRAW_PRIMITIVES)

  recordClear(rgba: number, o?: GpuClearOptions): void {
    this.push(
      GPU_OP_CLEAR,
      0,
      rgba,
      o?.flags,
      o?.colorHandle,
      o?.colorLevel,
      o?.depthHandle,
      o?.depthLevel,
      o?.depthBits,
      o?.stencil
    )
  }

  recordResize(w: number, h: number): void {
    this.push(GPU_OP_RESIZE, 0, Math.max(1, w | 0), Math.max(1, h | 0))
  }

  recordCreateBuffer(h: number, sz: number, usage: number): void {
    this.push(GPU_OP_CREATE_BUFFER, h, Math.max(4, sz >>> 0), usage)
  }

  recordWriteBuffer(
    h: number,
    bOff: number,
    sOff: number,
    len: number,
    sp = GPU_SPACE_ARENA
  ): void {
    this.push(GPU_OP_WRITE_BUFFER, h, bOff, sOff, len, sp)
  }

  recordCreateTexture(h: number, w: number, h0: number, f = 0, m = 1): void {
    this.push(
      GPU_OP_CREATE_TEXTURE,
      h,
      Math.max(1, w | 0),
      Math.max(1, h0 | 0),
      f,
      Math.max(1, m | 0)
    )
  }

  recordWriteTexture(
    h: number,
    sOff: number,
    len: number,
    x: number,
    y: number,
    w: number,
    h0: number,
    sp = GPU_SPACE_ARENA,
    mip = 0
  ): void {
    this.push(
      GPU_OP_WRITE_TEXTURE,
      h,
      sOff,
      len,
      x | 0,
      y | 0,
      Math.max(1, w | 0),
      Math.max(1, h0 | 0),
      sp,
      mip
    )
  }

  recordDraw(vb: number, count: number): void {
    this.push(GPU_OP_DRAW, vb, Math.max(0, count | 0))
  }

  recordPresent(frameId = 0): void {
    this.push(GPU_OP_PRESENT, 0, frameId)
  }

  recordDestroyResource(h: number): void {
    this.push(GPU_OP_DESTROY_RESOURCE, h)
  }

  recordMapReadback(
    h: number,
    slot: number,
    bOff: number,
    sz: number,
    dOff: number
  ): void {
    this.push(GPU_OP_MAP_READBACK, h, slot, bOff, sz, dOff)
  }

  recordCopyBuffer(
    src: number,
    sOff: number,
    dst: number,
    dOff: number,
    sz: number
  ): void {
    this.push(GPU_OP_COPY_BUFFER, src, sOff, dst, dOff, sz)
  }

  private waitForSpace(): void {
    const end = this.waitMs > 0 ? Date.now() + this.waitMs : Infinity
    for (;;) {
      const [tail, head] = [this.tail, this.head]
      if (tail - head < GPU_COMMAND_CAPACITY) {
        return
      }
      const rem = end === Infinity ? 30_000 : end - Date.now()
      if (rem <= 0) {
        throw new Error("gpu command ring is full (consumer stalled)")
      }
      Atomics.wait(this.ints, HEAD_I, head, Math.min(rem, 30_000))
    }
  }

  private push(
    op: number,
    handle: number,
    ...args: Array<number | undefined>
  ): void {
    this.withProducerLock(() => {
      this.waitForSpace()
      const tail = this.tail
      const base = recIdx(tail)
      this.uints[base] = op >>> 0
      this.uints[base + 1] = handle >>> 0
      for (let i = 0; i < 8; i += 1) {
        this.uints[base + 2 + i] = (args[i] ?? 0) >>> 0
      }
      Atomics.store(this.ints, TAIL_I, tail + 1)
      Atomics.add(this.ints, SEQ_I, 1)
      Atomics.notify(this.ints, SEQ_I)
    })
  }
}

export class GpuCommandRingConsumer {
  readonly buffer: SharedArrayBuffer
  private readonly ints: Int32Array
  private readonly uints: Uint32Array

  constructor(buffer: SharedArrayBuffer) {
    this.buffer = buffer
    this.ints = assertBuf(buffer)
    this.uints = new Uint32Array(buffer)
  }

  get head(): number {
    return Atomics.load(this.ints, HEAD_I)
  }

  get tail(): number {
    return Atomics.load(this.ints, TAIL_I)
  }

  get sequence(): number {
    return Atomics.load(this.ints, SEQ_I)
  }

  hasCommands(): boolean {
    return this.head !== this.tail
  }

  peek(): GpuCommandDescriptor | null {
    const [tail, head] = [this.tail, this.head]
    if (head === tail) {
      return null
    }
    const [u, b] = [this.uints, recIdx(head)]
    return {
      sequence: head,
      opcode: u[b] ?? 0,
      handle: u[b + 1] ?? 0,
      a: u[b + 2] ?? 0,
      b: u[b + 3] ?? 0,
      c: u[b + 4] ?? 0,
      d: u[b + 5] ?? 0,
      e: u[b + 6] ?? 0,
      f: u[b + 7] ?? 0,
      g: u[b + 8] ?? 0,
      h: u[b + 9] ?? 0,
    }
  }

  release(): void {
    Atomics.store(this.ints, HEAD_I, this.head + 1)
    Atomics.notify(this.ints, HEAD_I)
  }

  drain(
    handler: (descriptor: GpuCommandDescriptor) => void,
    maxRecords = Infinity
  ): number {
    let n = 0
    for (; n < maxRecords; n += 1) {
      const desc = this.peek()
      if (!desc) {
        break
      }
      try {
        handler(desc)
      } finally {
        this.release()
      }
    }
    return n
  }

  waitForSequence(observed: number, timeoutMs: number): string {
    if (this.sequence !== observed) {
      return "not-equal"
    }
    if (timeoutMs <= 0) {
      return "timed-out"
    }
    try {
      return Atomics.wait(this.ints, SEQ_I, observed, timeoutMs)
    } catch {
      return "timed-out"
    }
  }
}

export interface GpuCompletionResult {
  readonly status: "done" | "error" | "timeout"
  readonly value?: number
  readonly errorCode?: number
}

export class GpuCompletionTable {
  private readonly ints: Int32Array

  constructor(buffer: SharedArrayBuffer) {
    this.ints = assertBuf(buffer)
  }

  private base(slot: number): number {
    if (!Number.isInteger(slot) || slot < 0 || slot >= COMP_SLOTS) {
      throw new RangeError(`invalid gpu completion slot: ${slot}`)
    }
    return COMP_OFF / 4 + slot * COMP_STRIDE
  }

  begin(slot: number): void {
    const b = this.base(slot)
    Atomics.store(this.ints, b + 1, 0)
    Atomics.store(this.ints, b + 2, 0)
    Atomics.store(this.ints, b, COMP_PENDING)
  }

  complete(slot: number, statusCode = 0, value = 0): void {
    const b = this.base(slot)
    Atomics.store(this.ints, b + 1, statusCode | 0)
    Atomics.store(this.ints, b + 2, value | 0)
    Atomics.store(this.ints, b, statusCode === 0 ? COMP_DONE : COMP_ERROR)
    Atomics.notify(this.ints, b)
  }

  fail(slot: number, errorCode = 1): void {
    this.complete(slot, errorCode | 0, 0)
  }

  state(slot: number): number {
    return Atomics.load(this.ints, this.base(slot))
  }

  wait(slot: number, timeoutMs: number): GpuCompletionResult {
    const b = this.base(slot)
    const end = timeoutMs > 0 ? Date.now() + timeoutMs : Infinity
    for (;;) {
      const st = Atomics.load(this.ints, b)
      if (st === COMP_DONE || st === COMP_ERROR) {
        const code = Atomics.load(this.ints, b + 1)
        const value = Atomics.load(this.ints, b + 2) >>> 0
        return code === 0 && st === COMP_DONE
          ? { status: "done", value }
          : { status: "error", errorCode: code || 1, value }
      }
      if (st !== COMP_PENDING) {
        return { status: "error", errorCode: 99 }
      }
      const rem = end === Infinity ? 30_000 : end - Date.now()
      if (rem <= 0) {
        return { status: "timeout" }
      }
      try {
        Atomics.wait(this.ints, b, COMP_PENDING, Math.min(rem, 30_000))
      } catch {
        return { status: "timeout" }
      }
    }
  }
}

export function writeGpuRendererStatus(
  buffer: SharedArrayBuffer,
  status: {
    readonly ready?: boolean
    readonly backend?: GpuBackendName
    readonly sharedBufferSourceSupported?: boolean | null
  }
): void {
  const ints = assertBuf(buffer)
  if (status.backend !== undefined) {
    Atomics.store(
      ints,
      STAT_I + ST_BACKEND,
      Math.max(0, BACKENDS.indexOf(status.backend))
    )
  }
  if (status.sharedBufferSourceSupported !== undefined) {
    const s = status.sharedBufferSourceSupported
    Atomics.store(ints, STAT_I + ST_SHARED, s === null ? 0 : s ? 1 : 2)
  }
  if (status.ready !== undefined) {
    Atomics.store(ints, STAT_I + ST_READY, status.ready ? 1 : 0)
  }
}

export function recordGpuPresentedFrame(
  buffer: SharedArrayBuffer,
  frameId: number
): void {
  const ints = assertBuf(buffer)
  Atomics.store(ints, STAT_I + ST_FRAME_ID, frameId | 0)
  Atomics.add(ints, STAT_I + ST_FRAMES, 1)
}

export function readGpuCommandStatus(
  buffer: SharedArrayBuffer
): GpuCommandStatus {
  const ints = assertBuf(buffer)
  const sc = Atomics.load(ints, STAT_I + ST_SHARED)
  return {
    ready: Atomics.load(ints, STAT_I + ST_READY) !== 0,
    backend: BACKENDS[Atomics.load(ints, STAT_I + ST_BACKEND)] ?? "none",
    sharedBufferSourceSupported: sc === 1 ? true : sc === 2 ? false : null,
    presentedFrames: Atomics.load(ints, STAT_I + ST_FRAMES) >>> 0,
    lastFrameId: Atomics.load(ints, STAT_I + ST_FRAME_ID) >>> 0,
  }
}
