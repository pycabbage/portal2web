/**
 * SAB-resident GPU command ring (design 11 §4.1 / §4.2).
 *
 * Fixed-size descriptors reference payload bytes in shared memory
 * (space 0 = the staging arena inside this SAB, space 1 = the shared wasm
 * WebAssembly.Memory).  GPU objects never cross the ring: only stable numeric
 * handle IDs do, and the Render Worker keeps the real GPUBuffer/GPUTexture
 * references in its own realm.
 *
 * Cache-line layout (64 B lines):
 *   0x000 head       (consumer-owned, Render Worker)   -> line 0
 *   0x040 tail       (producer-owned, Recorder)        -> line 1
 *   0x080 sequence   (producer bump + futex wake)      -> line 2
 *   0x0c0 status     (magic/version/capabilities)      -> line 3
 *   0x100 completions (32 slots, futex per slot)
 *   0x400 ring records (256 * 64 B)
 *   0x4400 data staging arena (256 KiB)
 */

export const GPU_COMMAND_MAGIC = 0x47_50_55_43 // "GPUC"
export const GPU_COMMAND_VERSION = 1

export const GPU_COMMAND_CACHE_LINE_BYTES = 64
export const GPU_COMMAND_HEAD_OFFSET = 0
export const GPU_COMMAND_TAIL_OFFSET = GPU_COMMAND_CACHE_LINE_BYTES
export const GPU_COMMAND_SEQUENCE_OFFSET = GPU_COMMAND_CACHE_LINE_BYTES * 2
export const GPU_COMMAND_STATUS_OFFSET = GPU_COMMAND_CACHE_LINE_BYTES * 3

export const GPU_COMMAND_COMPLETION_OFFSET = 256
export const GPU_COMMAND_COMPLETION_SLOTS = 32
export const GPU_COMMAND_COMPLETION_STRIDE = 4 // ints (16 bytes)
export const GPU_COMMAND_COMPLETION_BYTES =
  GPU_COMMAND_COMPLETION_SLOTS * GPU_COMMAND_COMPLETION_STRIDE * 4

export const GPU_COMMAND_RING_OFFSET = 1024
export const GPU_COMMAND_CAPACITY = 256
export const GPU_COMMAND_RECORD_U32 = 16
export const GPU_COMMAND_RECORD_BYTES = GPU_COMMAND_RECORD_U32 * 4
export const GPU_COMMAND_RING_BYTES = GPU_COMMAND_CAPACITY * GPU_COMMAND_RECORD_BYTES
export const GPU_COMMAND_DATA_OFFSET = GPU_COMMAND_RING_OFFSET + GPU_COMMAND_RING_BYTES
export const GPU_COMMAND_DATA_BYTES = 256 * 1024
export const GPU_COMMAND_BUFFER_BYTES = GPU_COMMAND_DATA_OFFSET + GPU_COMMAND_DATA_BYTES

const HEAD_INDEX = GPU_COMMAND_HEAD_OFFSET / 4
const TAIL_INDEX = GPU_COMMAND_TAIL_OFFSET / 4
const SEQUENCE_INDEX = GPU_COMMAND_SEQUENCE_OFFSET / 4
const STATUS_INDEX = GPU_COMMAND_STATUS_OFFSET / 4
const RING_BASE_INDEX = GPU_COMMAND_RING_OFFSET / 4

export const GPU_STATUS_MAGIC = 0
export const GPU_STATUS_VERSION = 1
export const GPU_STATUS_CAPACITY = 2
export const GPU_STATUS_RENDERER_READY = 3
export const GPU_STATUS_BACKEND = 4
export const GPU_STATUS_SHARED_UPLOAD = 5
export const GPU_STATUS_PRESENTED_FRAMES = 6
export const GPU_STATUS_LAST_FRAME_ID = 7
/** Multi-producer recorder lock (0 = free, 1 = held); lives in the status line. */
export const GPU_STATUS_PRODUCER_LOCK = 8
export const GPU_STATUS_INTS = 16

export const GPU_BACKEND_NONE = 0
export const GPU_BACKEND_WEBGPU = 1
export const GPU_BACKEND_2D = 2
export const GPU_BACKEND_ERROR = 3

export type GpuBackendName = "none" | "webgpu" | "2d" | "error"

export const GPU_SHARED_UNKNOWN = 0
export const GPU_SHARED_SUPPORTED = 1
export const GPU_SHARED_COPY_FALLBACK = 2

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
/** D3D9 shim additions (design 12): payload handle points at a UTF-8 WGSL module. */
export const GPU_OP_CREATE_SHADER_MODULE = 13
/** Payload handle points at a UTF-8 JSON GpuRenderPipelineDesc. */
export const GPU_OP_CREATE_RENDER_PIPELINE = 14
/** Payload handle points at a UTF-8 JSON GpuSamplerDesc. */
export const GPU_OP_CREATE_SAMPLER = 15
/** Payload handle points at a UTF-8 JSON GpuBindGroupDesc. */
export const GPU_OP_CREATE_BIND_GROUP = 16
/** Payload handle points at a UTF-8 JSON GpuDrawPrimitivesDesc. */
export const GPU_OP_DRAW_PRIMITIVES = 17

/** GPUBufferUsage-compatible numeric flags (Recorder never touches WebGPU enums). */
export const GPU_BUFFER_USAGE_MAP_READ = 0x01
export const GPU_BUFFER_USAGE_MAP_WRITE = 0x02
export const GPU_BUFFER_USAGE_COPY_SRC = 0x04
export const GPU_BUFFER_USAGE_COPY_DST = 0x08
export const GPU_BUFFER_USAGE_INDEX = 0x10
export const GPU_BUFFER_USAGE_VERTEX = 0x20
export const GPU_BUFFER_USAGE_UNIFORM = 0x40
export const GPU_BUFFER_USAGE_STORAGE = 0x80
export const GPU_BUFFER_USAGE_INDIRECT = 0x1_00
export const GPU_BUFFER_USAGE_QUERY_RESOLVE = 0x2_00

/** GPUTextureFormat codes used by CREATE_TEXTURE.c. Codes 0/1 are the CP3 values. */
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
export const GPU_TEXTURE_FORMAT_BC3_RGBA_UNORM = 18
export const GPU_TEXTURE_FORMAT_BC5_RG_UNORM = 19

export const GPU_SPACE_ARENA = 0
export const GPU_SPACE_WASM_MEMORY = 1

export const GPU_COMPLETION_IDLE = 0
export const GPU_COMPLETION_PENDING = 1
export const GPU_COMPLETION_DONE = 2
export const GPU_COMPLETION_ERROR = 3

export interface GpuCommandDescriptor {
  /** Logical ring sequence number (monotonic, not wrapped). */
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

export function createGpuCommandBuffer(): SharedArrayBuffer {
  const buffer = new SharedArrayBuffer(GPU_COMMAND_BUFFER_BYTES)
  const ints = new Int32Array(buffer)
  Atomics.store(ints, HEAD_INDEX, 0)
  Atomics.store(ints, TAIL_INDEX, 0)
  Atomics.store(ints, SEQUENCE_INDEX, 0)
  Atomics.store(ints, STATUS_INDEX + GPU_STATUS_MAGIC, GPU_COMMAND_MAGIC | 0)
  Atomics.store(ints, STATUS_INDEX + GPU_STATUS_VERSION, GPU_COMMAND_VERSION)
  Atomics.store(ints, STATUS_INDEX + GPU_STATUS_CAPACITY, GPU_COMMAND_CAPACITY)
  return buffer
}

function assertGpuCommandBuffer(buffer: SharedArrayBuffer): Int32Array {
  if (buffer.byteLength < GPU_COMMAND_BUFFER_BYTES) {
    throw new Error(
      `gpu command buffer is too small: ${buffer.byteLength} < ${GPU_COMMAND_BUFFER_BYTES}`
    )
  }
  const ints = new Int32Array(buffer)
  const magic = Atomics.load(ints, STATUS_INDEX + GPU_STATUS_MAGIC) >>> 0
  const version = Atomics.load(ints, STATUS_INDEX + GPU_STATUS_VERSION)
  const capacity = Atomics.load(ints, STATUS_INDEX + GPU_STATUS_CAPACITY)
  if (magic !== GPU_COMMAND_MAGIC || version !== GPU_COMMAND_VERSION) {
    throw new Error(
      `gpu command buffer magic/version mismatch: 0x${magic.toString(16)}/v${version}`
    )
  }
  if (capacity !== GPU_COMMAND_CAPACITY) {
    throw new Error(`gpu command buffer capacity mismatch: ${capacity}`)
  }
  return ints
}

function recordIndex(logicalSequence: number): number {
  return (logicalSequence % GPU_COMMAND_CAPACITY) * GPU_COMMAND_RECORD_U32 + RING_BASE_INDEX
}

export class GpuCommandRecorder {
  readonly buffer: SharedArrayBuffer
  /** Shared payload staging arena referenced by GPU_SPACE_ARENA descriptors. */
  readonly data: Uint8Array
  private readonly ints: Int32Array
  private readonly uints: Uint32Array
  private readonly waitTimeoutMs: number
  private producerLockDepth = 0

  constructor(buffer: SharedArrayBuffer, options?: { readonly waitTimeoutMs?: number }) {
    this.buffer = buffer
    this.ints = assertGpuCommandBuffer(buffer)
    this.uints = new Uint32Array(buffer)
    this.data = new Uint8Array(buffer, GPU_COMMAND_DATA_OFFSET, GPU_COMMAND_DATA_BYTES)
    this.waitTimeoutMs = options?.waitTimeoutMs ?? 1000
  }

  get tail(): number {
    return Atomics.load(this.ints, TAIL_INDEX)
  }

  get head(): number {
    return Atomics.load(this.ints, HEAD_INDEX)
  }

  get sequence(): number {
    return Atomics.load(this.ints, SEQUENCE_INDEX)
  }

  get isProducerLockHeld(): boolean {
    return this.producerLockDepth > 0
  }

  private acquireProducerLock(): void {
    const lockIndex = STATUS_INDEX + GPU_STATUS_PRODUCER_LOCK
    let spins = 0
    while (true) {
      if (Atomics.compareExchange(this.ints, lockIndex, 0, 1) === 0) {
        return
      }
      spins += 1
      if (spins < 32) {
        continue
      }
      try {
        // Workers may wait on the lock word with a tiny timeout. Browsers
        // disallow Atomics.wait on the main thread; fall back to a bounded
        // busy spin in that case.
        Atomics.wait(this.ints, lockIndex, 1, 1)
      } catch {
        const until = Date.now() + 1
        while (Date.now() < until) {
          // Main-thread fallback backoff.
        }
      }
    }
  }

  private releaseProducerLock(): void {
    const lockIndex = STATUS_INDEX + GPU_STATUS_PRODUCER_LOCK
    Atomics.store(this.ints, lockIndex, 0)
    Atomics.notify(this.ints, lockIndex)
  }

  /**
   * Runs fn while holding the shared producer lock. The lock is reentrant for
   * this recorder instance so callers can make payload reservation + command
   * push atomic as one transaction.
   */
  withProducerLock<T>(fn: () => T): T {
    if (this.producerLockDepth > 0) {
      this.producerLockDepth += 1
      try {
        return fn()
      } finally {
        this.producerLockDepth -= 1
      }
    }
    this.acquireProducerLock()
    this.producerLockDepth = 1
    try {
      return fn()
    } finally {
      this.producerLockDepth = 0
      this.releaseProducerLock()
    }
  }

  writeArena(offset: number, bytes: Uint8Array): void {
    if (offset < 0 || offset + bytes.byteLength > this.data.byteLength) {
      throw new RangeError(
        `gpu arena write out of bounds: [${offset}, ${offset + bytes.byteLength}) > ${this.data.byteLength}`
      )
    }
    this.data.set(bytes, offset)
  }

  recordClear(rgba: number): void {
    this.push(GPU_OP_CLEAR, 0, rgba >>> 0)
  }

  recordResize(width: number, height: number): void {
    this.push(GPU_OP_RESIZE, 0, Math.max(1, width | 0), Math.max(1, height | 0))
  }

  recordCreateBuffer(handle: number, size: number, usage: number): void {
    this.push(GPU_OP_CREATE_BUFFER, handle >>> 0, Math.max(4, size >>> 0), usage >>> 0)
  }

  recordWriteBuffer(
    handle: number,
    bufferOffset: number,
    sourceOffset: number,
    byteLength: number,
    space: number = GPU_SPACE_ARENA
  ): void {
    this.push(
      GPU_OP_WRITE_BUFFER,
      handle >>> 0,
      bufferOffset >>> 0,
      sourceOffset >>> 0,
      byteLength >>> 0,
      space >>> 0
    )
  }

  recordCreateTexture(
    handle: number,
    width: number,
    height: number,
    format: number = 0,
    mipLevels: number = 1
  ): void {
    this.push(
      GPU_OP_CREATE_TEXTURE,
      handle >>> 0,
      Math.max(1, width | 0),
      Math.max(1, height | 0),
      format >>> 0,
      Math.max(1, mipLevels | 0)
    )
  }

  recordWriteTexture(
    handle: number,
    sourceOffset: number,
    byteLength: number,
    x: number,
    y: number,
    width: number,
    height: number,
    space: number = GPU_SPACE_ARENA
  ): void {
    this.push(
      GPU_OP_WRITE_TEXTURE,
      handle >>> 0,
      sourceOffset >>> 0,
      byteLength >>> 0,
      x | 0,
      y | 0,
      Math.max(1, width | 0),
      Math.max(1, height | 0),
      space >>> 0
    )
  }

  recordDraw(vertexBufferHandle: number, vertexCount: number): void {
    this.push(GPU_OP_DRAW, vertexBufferHandle >>> 0, Math.max(0, vertexCount | 0))
  }

  recordPresent(frameId: number = 0): void {
    this.push(GPU_OP_PRESENT, 0, frameId >>> 0)
  }

  recordDestroyResource(handle: number): void {
    this.push(GPU_OP_DESTROY_RESOURCE, handle >>> 0)
  }

  recordMapReadback(
    bufferHandle: number,
    completionSlot: number,
    bufferOffset: number,
    size: number,
    arenaDestinationOffset: number
  ): void {
    this.push(
      GPU_OP_MAP_READBACK,
      bufferHandle >>> 0,
      completionSlot >>> 0,
      bufferOffset >>> 0,
      size >>> 0,
      arenaDestinationOffset >>> 0
    )
  }

  recordOnSubmittedWorkDone(completionSlot: number): void {
    this.push(GPU_OP_ON_SUBMITTED_WORK_DONE, 0, completionSlot >>> 0)
  }

  recordCopyBuffer(
    sourceHandle: number,
    sourceOffset: number,
    destinationHandle: number,
    destinationOffset: number,
    size: number
  ): void {
    this.push(
      GPU_OP_COPY_BUFFER,
      sourceHandle >>> 0,
      sourceOffset >>> 0,
      destinationHandle >>> 0,
      destinationOffset >>> 0,
      size >>> 0
    )
  }

  recordCreateShaderModule(
    handle: number,
    sourceOffset: number,
    byteLength: number,
    space: number = GPU_SPACE_ARENA
  ): void {
    this.push(
      GPU_OP_CREATE_SHADER_MODULE,
      handle >>> 0,
      sourceOffset >>> 0,
      byteLength >>> 0,
      space >>> 0
    )
  }

  recordCreateRenderPipeline(
    handle: number,
    descriptorOffset: number,
    descriptorLength: number,
    space: number = GPU_SPACE_ARENA
  ): void {
    this.push(
      GPU_OP_CREATE_RENDER_PIPELINE,
      handle >>> 0,
      descriptorOffset >>> 0,
      descriptorLength >>> 0,
      space >>> 0
    )
  }

  recordCreateSampler(
    handle: number,
    descriptorOffset: number,
    descriptorLength: number,
    space: number = GPU_SPACE_ARENA
  ): void {
    this.push(
      GPU_OP_CREATE_SAMPLER,
      handle >>> 0,
      descriptorOffset >>> 0,
      descriptorLength >>> 0,
      space >>> 0
    )
  }

  recordCreateBindGroup(
    handle: number,
    descriptorOffset: number,
    descriptorLength: number,
    space: number = GPU_SPACE_ARENA
  ): void {
    this.push(
      GPU_OP_CREATE_BIND_GROUP,
      handle >>> 0,
      descriptorOffset >>> 0,
      descriptorLength >>> 0,
      space >>> 0
    )
  }

  recordDrawPrimitives(
    pipelineHandle: number,
    descriptorOffset: number,
    descriptorLength: number,
    space: number = GPU_SPACE_ARENA
  ): void {
    this.push(
      GPU_OP_DRAW_PRIMITIVES,
      pipelineHandle >>> 0,
      descriptorOffset >>> 0,
      descriptorLength >>> 0,
      space >>> 0
    )
  }

  private waitForSpace(): void {
    const deadline =
      this.waitTimeoutMs > 0 ? Date.now() + this.waitTimeoutMs : Number.POSITIVE_INFINITY
    while (true) {
      const tail = Atomics.load(this.ints, TAIL_INDEX)
      const head = Atomics.load(this.ints, HEAD_INDEX)
      if (tail - head < GPU_COMMAND_CAPACITY) {
        return
      }
      const remaining = deadline === Number.POSITIVE_INFINITY ? 30_000 : deadline - Date.now()
      if (remaining <= 0) {
        throw new Error("gpu command ring is full (consumer stalled)")
      }
      Atomics.wait(this.ints, HEAD_INDEX, head, Math.min(remaining, 30_000))
    }
  }

  private push(
    opcode: number,
    handle: number,
    a = 0,
    b = 0,
    c = 0,
    d = 0,
    e = 0,
    f = 0,
    g = 0,
    h = 0
  ): void {
    this.withProducerLock(() => {
      this.waitForSpace()
      const tail = Atomics.load(this.ints, TAIL_INDEX)
      const base = recordIndex(tail)
      this.uints[base + 0] = opcode >>> 0
      this.uints[base + 1] = handle >>> 0
      this.uints[base + 2] = a >>> 0
      this.uints[base + 3] = b >>> 0
      this.uints[base + 4] = c >>> 0
      this.uints[base + 5] = d >>> 0
      this.uints[base + 6] = e >>> 0
      this.uints[base + 7] = f >>> 0
      this.uints[base + 8] = g >>> 0
      this.uints[base + 9] = h >>> 0
      // Release: descriptor fields are written before the tail becomes visible.
      Atomics.store(this.ints, TAIL_INDEX, tail + 1)
      Atomics.add(this.ints, SEQUENCE_INDEX, 1)
      Atomics.notify(this.ints, SEQUENCE_INDEX)
    })
  }
}

export class GpuCommandRingConsumer {
  readonly buffer: SharedArrayBuffer
  private readonly ints: Int32Array
  private readonly uints: Uint32Array

  constructor(buffer: SharedArrayBuffer) {
    this.buffer = buffer
    this.ints = assertGpuCommandBuffer(buffer)
    this.uints = new Uint32Array(buffer)
  }

  get head(): number {
    return Atomics.load(this.ints, HEAD_INDEX)
  }

  get tail(): number {
    return Atomics.load(this.ints, TAIL_INDEX)
  }

  get sequence(): number {
    return Atomics.load(this.ints, SEQUENCE_INDEX)
  }

  hasCommands(): boolean {
    // Acquire load of tail paired with producer's release store.
    return Atomics.load(this.ints, HEAD_INDEX) !== Atomics.load(this.ints, TAIL_INDEX)
  }

  peek(): GpuCommandDescriptor | null {
    const tail = Atomics.load(this.ints, TAIL_INDEX)
    const head = Atomics.load(this.ints, HEAD_INDEX)
    if (head === tail) {
      return null
    }
    const base = recordIndex(head)
    return {
      sequence: head,
      opcode: this.uints[base + 0] ?? 0,
      handle: this.uints[base + 1] ?? 0,
      a: this.uints[base + 2] ?? 0,
      b: this.uints[base + 3] ?? 0,
      c: this.uints[base + 4] ?? 0,
      d: this.uints[base + 5] ?? 0,
      e: this.uints[base + 6] ?? 0,
      f: this.uints[base + 7] ?? 0,
      g: this.uints[base + 8] ?? 0,
      h: this.uints[base + 9] ?? 0,
    }
  }

  release(): void {
    const head = Atomics.load(this.ints, HEAD_INDEX)
    // Release store frees the slot for the producer.
    Atomics.store(this.ints, HEAD_INDEX, head + 1)
    Atomics.notify(this.ints, HEAD_INDEX)
  }

  drain(
    handler: (descriptor: GpuCommandDescriptor) => void,
    maxRecords = Number.POSITIVE_INFINITY
  ): number {
    let processed = 0
    while (processed < maxRecords) {
      const descriptor = this.peek()
      if (!descriptor) {
        break
      }
      try {
        handler(descriptor)
      } finally {
        this.release()
      }
      processed += 1
    }
    return processed
  }

  waitForSequence(observedSequence: number, timeoutMs: number): string {
    if (Atomics.load(this.ints, SEQUENCE_INDEX) !== observedSequence) {
      return "not-equal"
    }
    if (timeoutMs <= 0) {
      return "timed-out"
    }
    try {
      return Atomics.wait(this.ints, SEQUENCE_INDEX, observedSequence, timeoutMs)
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
    this.ints = assertGpuCommandBuffer(buffer)
  }

  private base(slot: number): number {
    if (!Number.isInteger(slot) || slot < 0 || slot >= GPU_COMMAND_COMPLETION_SLOTS) {
      throw new RangeError(`invalid gpu completion slot: ${slot}`)
    }
    return GPU_COMMAND_COMPLETION_OFFSET / 4 + slot * GPU_COMMAND_COMPLETION_STRIDE
  }

  reset(slot: number): void {
    Atomics.store(this.ints, this.base(slot), GPU_COMPLETION_IDLE)
  }

  begin(slot: number): void {
    const base = this.base(slot)
    Atomics.store(this.ints, base + 1, 0)
    Atomics.store(this.ints, base + 2, 0)
    Atomics.store(this.ints, base, GPU_COMPLETION_PENDING)
  }

  complete(slot: number, statusCode: number = 0, value: number = 0): void {
    const base = this.base(slot)
    Atomics.store(this.ints, base + 1, statusCode | 0)
    Atomics.store(this.ints, base + 2, value | 0)
    Atomics.store(this.ints, base, statusCode === 0 ? GPU_COMPLETION_DONE : GPU_COMPLETION_ERROR)
    Atomics.notify(this.ints, base)
  }

  fail(slot: number, errorCode: number = 1): void {
    this.complete(slot, errorCode | 0, 0)
  }

  state(slot: number): number {
    return Atomics.load(this.ints, this.base(slot))
  }

  wait(slot: number, timeoutMs: number): GpuCompletionResult {
    const base = this.base(slot)
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Number.POSITIVE_INFINITY
    while (true) {
      const state = Atomics.load(this.ints, base)
      if (state === GPU_COMPLETION_DONE || state === GPU_COMPLETION_ERROR) {
        const statusCode = Atomics.load(this.ints, base + 1)
        const value = Atomics.load(this.ints, base + 2) >>> 0
        return statusCode === 0 && state === GPU_COMPLETION_DONE
          ? { status: "done", value }
          : { status: "error", errorCode: statusCode || 1, value }
      }
      if (state !== GPU_COMPLETION_PENDING) {
        return { status: "error", errorCode: 99 }
      }
      const remaining = deadline === Number.POSITIVE_INFINITY ? 30_000 : deadline - Date.now()
      if (remaining <= 0) {
        return { status: "timeout" }
      }
      try {
        Atomics.wait(this.ints, base, GPU_COMPLETION_PENDING, Math.min(remaining, 30_000))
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
  const ints = assertGpuCommandBuffer(buffer)
  if (status.backend !== undefined) {
    const code =
      status.backend === "webgpu"
        ? GPU_BACKEND_WEBGPU
        : status.backend === "2d"
          ? GPU_BACKEND_2D
          : status.backend === "error"
            ? GPU_BACKEND_ERROR
            : GPU_BACKEND_NONE
    Atomics.store(ints, STATUS_INDEX + GPU_STATUS_BACKEND, code)
  }
  if (status.sharedBufferSourceSupported !== undefined) {
    const code =
      status.sharedBufferSourceSupported === null
        ? GPU_SHARED_UNKNOWN
        : status.sharedBufferSourceSupported
          ? GPU_SHARED_SUPPORTED
          : GPU_SHARED_COPY_FALLBACK
    Atomics.store(ints, STATUS_INDEX + GPU_STATUS_SHARED_UPLOAD, code)
  }
  if (status.ready !== undefined) {
    Atomics.store(ints, STATUS_INDEX + GPU_STATUS_RENDERER_READY, status.ready ? 1 : 0)
  }
}

export function recordGpuPresentedFrame(buffer: SharedArrayBuffer, frameId: number): void {
  const ints = assertGpuCommandBuffer(buffer)
  Atomics.store(ints, STATUS_INDEX + GPU_STATUS_LAST_FRAME_ID, frameId | 0)
  Atomics.add(ints, STATUS_INDEX + GPU_STATUS_PRESENTED_FRAMES, 1)
}

export function readGpuCommandStatus(buffer: SharedArrayBuffer): GpuCommandStatus {
  const ints = assertGpuCommandBuffer(buffer)
  const ready = Atomics.load(ints, STATUS_INDEX + GPU_STATUS_RENDERER_READY) !== 0
  const backendCode = Atomics.load(ints, STATUS_INDEX + GPU_STATUS_BACKEND)
  const backend: GpuBackendName =
    backendCode === GPU_BACKEND_WEBGPU
      ? "webgpu"
      : backendCode === GPU_BACKEND_2D
        ? "2d"
        : backendCode === GPU_BACKEND_ERROR
          ? "error"
          : "none"
  const sharedCode = Atomics.load(ints, STATUS_INDEX + GPU_STATUS_SHARED_UPLOAD)
  const sharedBufferSourceSupported =
    sharedCode === GPU_SHARED_SUPPORTED
      ? true
      : sharedCode === GPU_SHARED_COPY_FALLBACK
        ? false
        : null
  return {
    ready,
    backend,
    sharedBufferSourceSupported,
    presentedFrames: Atomics.load(ints, STATUS_INDEX + GPU_STATUS_PRESENTED_FRAMES) >>> 0,
    lastFrameId: Atomics.load(ints, STATUS_INDEX + GPU_STATUS_LAST_FRAME_ID) >>> 0,
  }
}
