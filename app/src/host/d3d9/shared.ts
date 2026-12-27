/**
 * Cross-Worker D3D9 host shared state (SAB).
 *
 * Mirrors app/src/host/sdl/sab.ts validation/layout conventions. The handle
 * table holds creation-time metadata and refcounts so a Worker with fresh
 * local Maps can adopt objects created in another Worker. Device state mutated
 * after creation (render states, streams, shader bindings, constants, etc.) is
 * intentionally per-Worker local for now; creation/present parameters and
 * resource properties are shared.
 */

import { GPU_COMMAND_DATA_BYTES } from "../../shared/gpu-command.ts"
import type { D3D9ShaderStageSource } from "./shader.ts"
import { D3D9_INTERFACE_NAMES } from "./interfaces.ts"
import type { D3D9InterfaceName } from "./interfaces.ts"

export const D3D9_SHARED_MAGIC = 0x44_33_44_39 // "D3D9"
export const D3D9_SHARED_VERSION = 1

const align4 = (value: number): number => (value + 3) & ~3
const align64 = (value: number): number => (value + 63) & ~63

export const D3D9_SHARED_HEADER_BYTES = 1024
export const D3D9_SHARED_HDR_MAGIC = 0
export const D3D9_SHARED_HDR_VERSION = 1

// Atomics each start on their own cache line (64 B) inside the header.
export const D3D9_SHARED_NEXT_HANDLE_OFFSET = 64
export const D3D9_SHARED_NEXT_FRAME_ID_OFFSET = 128
export const D3D9_SHARED_PRESENT_COUNT_OFFSET = 192
export const D3D9_SHARED_ARENA_TOP_OFFSET = 256
export const D3D9_SHARED_ARENA_FREE_COUNT_OFFSET = 320
export const D3D9_SHARED_ARENA_PENDING_COUNT_OFFSET = 384
export const D3D9_SHARED_SHADER_HEAP_TOP_OFFSET = 448
export const D3D9_SHARED_SHADER_REGISTRY_COUNT_OFFSET = 512
export const D3D9_SHARED_FLAGS_OFFSET = 576
export const D3D9_SHARED_LAST_FRAME_ID_OFFSET = 640
export const D3D9_SHARED_SCRATCH_OFFSET = 704

const NEXT_HANDLE_INDEX = D3D9_SHARED_NEXT_HANDLE_OFFSET / 4
const NEXT_FRAME_ID_INDEX = D3D9_SHARED_NEXT_FRAME_ID_OFFSET / 4
const PRESENT_COUNT_INDEX = D3D9_SHARED_PRESENT_COUNT_OFFSET / 4
const ARENA_TOP_INDEX = D3D9_SHARED_ARENA_TOP_OFFSET / 4
const ARENA_FREE_COUNT_INDEX = D3D9_SHARED_ARENA_FREE_COUNT_OFFSET / 4
const ARENA_PENDING_COUNT_INDEX = D3D9_SHARED_ARENA_PENDING_COUNT_OFFSET / 4
const SHADER_HEAP_TOP_INDEX = D3D9_SHARED_SHADER_HEAP_TOP_OFFSET / 4
const SHADER_REGISTRY_COUNT_INDEX = D3D9_SHARED_SHADER_REGISTRY_COUNT_OFFSET / 4
const LAST_FRAME_ID_INDEX = D3D9_SHARED_LAST_FRAME_ID_OFFSET / 4

export const D3D9_ARENA_MAX_FREE_BLOCKS = 1024
export const D3D9_ARENA_MAX_PENDING_ALLOCATIONS = 4096
export const D3D9_SHARED_ARENA_FREE_OFFSET = D3D9_SHARED_HEADER_BYTES
export const D3D9_SHARED_ARENA_FREE_BYTES = D3D9_ARENA_MAX_FREE_BLOCKS * 2 * 4
export const D3D9_SHARED_ARENA_PENDING_OFFSET = align64(
  D3D9_SHARED_ARENA_FREE_OFFSET + D3D9_SHARED_ARENA_FREE_BYTES
)
export const D3D9_SHARED_ARENA_PENDING_BYTES = D3D9_ARENA_MAX_PENDING_ALLOCATIONS * 3 * 4

export const D3D9_SHADER_REGISTRY_CAPACITY = 512
export const D3D9_SHADER_REGISTRY_STRIDE_WORDS = 8
export const D3D9_SHARED_SHADER_REGISTRY_OFFSET = align64(
  D3D9_SHARED_ARENA_PENDING_OFFSET + D3D9_SHARED_ARENA_PENDING_BYTES
)
export const D3D9_SHARED_SHADER_REGISTRY_BYTES =
  D3D9_SHADER_REGISTRY_CAPACITY * D3D9_SHADER_REGISTRY_STRIDE_WORDS * 4

export const D3D9_SHARED_HEAP_OFFSET = align64(
  D3D9_SHARED_SHADER_REGISTRY_OFFSET + D3D9_SHARED_SHADER_REGISTRY_BYTES
)
export const D3D9_SHARED_HEAP_BYTES = 2 * 1024 * 1024

export const D3D9_HANDLE_CAPACITY = 4096
export const D3D9_HANDLE_STRIDE_WORDS = 96
export const D3D9_HANDLE_STRIDE_BYTES = D3D9_HANDLE_STRIDE_WORDS * 4
export const D3D9_SHARED_HANDLE_TABLE_OFFSET = align64(
  D3D9_SHARED_HEAP_OFFSET + D3D9_SHARED_HEAP_BYTES
)
export const D3D9_SHARED_HANDLE_TABLE_BYTES = D3D9_HANDLE_CAPACITY * D3D9_HANDLE_STRIDE_BYTES

export const D3D9_SURFACE_MAP_CAPACITY = 2048
export const D3D9_SURFACE_MAP_STRIDE_WORDS = 4
export const D3D9_SHARED_SURFACE_MAP_OFFSET = align64(
  D3D9_SHARED_HANDLE_TABLE_OFFSET + D3D9_SHARED_HANDLE_TABLE_BYTES
)
export const D3D9_SHARED_SURFACE_MAP_BYTES =
  D3D9_SURFACE_MAP_CAPACITY * D3D9_SURFACE_MAP_STRIDE_WORDS * 4

export const D3D9_SHARED_BYTES = align64(
  D3D9_SHARED_SURFACE_MAP_OFFSET + D3D9_SHARED_SURFACE_MAP_BYTES
)

const HANDLE_INTERFACE_WORD = 0
const HANDLE_ACTIVE_WORD = 1
const HANDLE_REFCOUNT_WORD = 2
const HANDLE_FIELD_BASE_WORD = 3

export const D3D9_HANDLE_FIELDS = {
  resourceType: 0,
  devicePtr: 1,
  deviceHandle: 2,
  gpuHandle: 3,
  width: 4,
  height: 5,
  levels: 6,
  format: 7,
  usage: 8,
  pool: 9,
  size: 10,
  fvf: 11,
  indexFormat: 12,
  bytesPerIndex: 13,
  shadow: 14,
  shadowSize: 15,
  lockActive: 16,
  lockOffset: 17,
  lockSize: 18,
  lockX: 19,
  lockY: 20,
  lockWidth: 21,
  lockHeight: 22,
  lockPitch: 23,
  lockFlags: 24,
  texturePtr: 25,
  textureHandle: 26,
  level: 27,
  ownTexture: 28,
  isBackBuffer: 29,
  containerPtr: 30,
  swapChainPtr: 31,
  bytecodePtr: 32,
  bytecodeLen: 33,
  vertexElementPtr: 34,
  vertexElementCount: 35,
  queryType: 36,
  queryIssueCount: 37,
  queryBeginCount: 38,
  shaderStage: 39,
  keyPtr: 40,
  keyLen: 41,
  sourcePtr: 42,
  sourceLen: 43,
  moduleRecorded: 44,
  shaderSourceRegistered: 45,
  priority: 46,
  multiSampleType: 47,
  multiSampleQuality: 48,
  d3d9Ptr: 49,
  adapterOrdinal: 50,
  deviceType: 51,
  focusWindow: 52,
  behaviorFlags: 53,
  presentWidth: 54,
  presentHeight: 55,
  presentFormat: 56,
  presentCount: 57,
  presentSwapEffect: 58,
  presentWindowed: 59,
  presentMultiSampleType: 60,
  presentMultiSampleQuality: 61,
  presentHDeviceWindow: 62,
  presentEnableAutoDepthStencil: 63,
  presentAutoDepthStencilFormat: 64,
  presentFlags: 65,
  presentFullScreenRefreshRateInHz: 66,
  presentPresentationInterval: 67,
  backBufferPtr: 68,
  wasmPtr: 69,
  vsFloatHandle: 70,
  vsBoolHandle: 71,
  vsIntHandle: 72,
  psFloatHandle: 73,
  psBoolHandle: 74,
  psIntHandle: 75,
  dummyTextureHandle: 76,
  vsFloatSize: 77,
  psFloatSize: 78,
  boolSize: 79,
  intSize: 80,
  frameId: 81,
  adapter: 82,
  lod: 83,
  autoGenFilterType: 84,
} as const

export type D3D9HandleNumericField = keyof typeof D3D9_HANDLE_FIELDS

function isHandleFieldName(value: string): value is D3D9HandleNumericField {
  return Object.hasOwn(D3D9_HANDLE_FIELDS, value)
}

const HANDLE_FIELD_NAMES = Object.keys(D3D9_HANDLE_FIELDS).filter(isHandleFieldName)

const ZERO_HANDLE_FIELDS: Record<D3D9HandleNumericField, number> = {
  resourceType: 0,
  devicePtr: 0,
  deviceHandle: 0,
  gpuHandle: 0,
  width: 0,
  height: 0,
  levels: 0,
  format: 0,
  usage: 0,
  pool: 0,
  size: 0,
  fvf: 0,
  indexFormat: 0,
  bytesPerIndex: 0,
  shadow: 0,
  shadowSize: 0,
  lockActive: 0,
  lockOffset: 0,
  lockSize: 0,
  lockX: 0,
  lockY: 0,
  lockWidth: 0,
  lockHeight: 0,
  lockPitch: 0,
  lockFlags: 0,
  texturePtr: 0,
  textureHandle: 0,
  level: 0,
  ownTexture: 0,
  isBackBuffer: 0,
  containerPtr: 0,
  swapChainPtr: 0,
  bytecodePtr: 0,
  bytecodeLen: 0,
  vertexElementPtr: 0,
  vertexElementCount: 0,
  queryType: 0,
  queryIssueCount: 0,
  queryBeginCount: 0,
  shaderStage: 0,
  keyPtr: 0,
  keyLen: 0,
  sourcePtr: 0,
  sourceLen: 0,
  moduleRecorded: 0,
  shaderSourceRegistered: 0,
  priority: 0,
  multiSampleType: 0,
  multiSampleQuality: 0,
  d3d9Ptr: 0,
  adapterOrdinal: 0,
  deviceType: 0,
  focusWindow: 0,
  behaviorFlags: 0,
  presentWidth: 0,
  presentHeight: 0,
  presentFormat: 0,
  presentCount: 0,
  presentSwapEffect: 0,
  presentWindowed: 0,
  presentMultiSampleType: 0,
  presentMultiSampleQuality: 0,
  presentHDeviceWindow: 0,
  presentEnableAutoDepthStencil: 0,
  presentAutoDepthStencilFormat: 0,
  presentFlags: 0,
  presentFullScreenRefreshRateInHz: 0,
  presentPresentationInterval: 0,
  backBufferPtr: 0,
  wasmPtr: 0,
  vsFloatHandle: 0,
  vsBoolHandle: 0,
  vsIntHandle: 0,
  psFloatHandle: 0,
  psBoolHandle: 0,
  psIntHandle: 0,
  dummyTextureHandle: 0,
  vsFloatSize: 0,
  psFloatSize: 0,
  boolSize: 0,
  intSize: 0,
  frameId: 0,
  adapter: 0,
  lod: 0,
  autoGenFilterType: 0,
}

export type D3D9HandleMetadata = {
  interfaceName: D3D9InterfaceName
  active: boolean
  refCount: number
} & Record<D3D9HandleNumericField, number>

export type D3D9HandleMetadataPatch = Partial<Omit<D3D9HandleMetadata, "active">>

export interface D3D9ArenaAllocation {
  readonly offset: number
  readonly length: number
}

export interface D3D9ShaderRegistration {
  readonly keyPtr: number
  readonly keyLen: number
  readonly sourcePtr: number
  readonly sourceLen: number
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

function encodeInterfaceName(interfaceName: D3D9InterfaceName): number {
  const index = D3D9_INTERFACE_NAMES.indexOf(interfaceName)
  if (index < 0) {
    throw new Error(`unknown D3D9 interface name: ${interfaceName}`)
  }
  return index + 1
}

function hashString(value: string): number {
  let hash = 0x81_1c_9d_c5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01_00_01_93) >>> 0
  }
  return hash | 0
}

interface ShaderSourceJsonCandidate {
  wgsl?: unknown
  entryPoint?: unknown
  label?: unknown
  constants?: unknown
  samplers?: unknown
  vertexInputs?: unknown
}

function isShaderSourceJsonCandidate(value: unknown): value is ShaderSourceJsonCandidate {
  return typeof value === "object" && value !== null
}

function isShaderStageSource(value: unknown): value is D3D9ShaderStageSource {
  if (!isShaderSourceJsonCandidate(value) || typeof value.wgsl !== "string") {
    return false
  }
  if (value.entryPoint !== undefined && typeof value.entryPoint !== "string") {
    return false
  }
  if (value.label !== undefined && typeof value.label !== "string") {
    return false
  }
  if (
    value.constants !== undefined &&
    (typeof value.constants !== "object" || value.constants === null)
  ) {
    return false
  }
  if (value.samplers !== undefined && !Array.isArray(value.samplers)) {
    return false
  }
  if (value.vertexInputs !== undefined && !Array.isArray(value.vertexInputs)) {
    return false
  }
  return true
}

function parseShaderSourceJson(value: string): D3D9ShaderStageSource | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return null
  }
  if (!isShaderStageSource(parsed)) {
    return null
  }
  return parsed
}

export function createD3D9SharedBuffer(): SharedArrayBuffer {
  const buffer = new SharedArrayBuffer(D3D9_SHARED_BYTES)
  const header = new Int32Array(buffer, 0, D3D9_SHARED_HEADER_BYTES / 4)
  Atomics.store(header, D3D9_SHARED_HDR_MAGIC, D3D9_SHARED_MAGIC | 0)
  Atomics.store(header, D3D9_SHARED_HDR_VERSION, D3D9_SHARED_VERSION)
  Atomics.store(header, NEXT_HANDLE_INDEX, 1)
  return buffer
}

interface FreeBlock {
  offset: number
  length: number
}

interface PendingAllocation {
  seq: number
  offset: number
  length: number
}

export class D3D9SharedState {
  readonly buffer: SharedArrayBuffer
  readonly header: Int32Array
  private readonly int32: Int32Array
  private readonly heap: Uint8Array
  private readonly arenaFree: Int32Array
  private readonly arenaPending: Int32Array
  private readonly shaderRegistry: Int32Array
  private readonly surfaceMap: Int32Array

  constructor(buffer: SharedArrayBuffer) {
    if (buffer.byteLength < D3D9_SHARED_BYTES) {
      throw new Error(
        `D3D9 shared buffer is too small: ${buffer.byteLength} < ${D3D9_SHARED_BYTES}`
      )
    }
    this.buffer = buffer
    this.header = new Int32Array(buffer, 0, D3D9_SHARED_HEADER_BYTES / 4)
    const magic = this.header[D3D9_SHARED_HDR_MAGIC] >>> 0
    const version = this.header[D3D9_SHARED_HDR_VERSION]
    if (magic === 0) {
      Atomics.store(this.header, D3D9_SHARED_HDR_MAGIC, D3D9_SHARED_MAGIC | 0)
      Atomics.store(this.header, D3D9_SHARED_HDR_VERSION, D3D9_SHARED_VERSION)
      Atomics.store(this.header, NEXT_HANDLE_INDEX, 1)
    } else if (magic !== D3D9_SHARED_MAGIC || version !== D3D9_SHARED_VERSION) {
      throw new Error(
        `D3D9 shared buffer magic/version mismatch: 0x${magic.toString(16)}/v${version}`
      )
    }
    this.int32 = new Int32Array(buffer)
    this.heap = new Uint8Array(buffer, D3D9_SHARED_HEAP_OFFSET, D3D9_SHARED_HEAP_BYTES)
    this.arenaFree = new Int32Array(
      buffer,
      D3D9_SHARED_ARENA_FREE_OFFSET,
      D3D9_ARENA_MAX_FREE_BLOCKS * 2
    )
    this.arenaPending = new Int32Array(
      buffer,
      D3D9_SHARED_ARENA_PENDING_OFFSET,
      D3D9_ARENA_MAX_PENDING_ALLOCATIONS * 3
    )
    this.shaderRegistry = new Int32Array(
      buffer,
      D3D9_SHARED_SHADER_REGISTRY_OFFSET,
      D3D9_SHADER_REGISTRY_CAPACITY * D3D9_SHADER_REGISTRY_STRIDE_WORDS
    )
    this.surfaceMap = new Int32Array(
      buffer,
      D3D9_SHARED_SURFACE_MAP_OFFSET,
      D3D9_SURFACE_MAP_CAPACITY * D3D9_SURFACE_MAP_STRIDE_WORDS
    )
  }

  allocHandle(): number {
    const handle = Atomics.add(this.header, NEXT_HANDLE_INDEX, 1) >>> 0
    if (handle === 0) {
      throw new Error("D3D9 shared handle counter wrapped")
    }
    return handle
  }

  get nextHandle(): number {
    return Atomics.load(this.header, NEXT_HANDLE_INDEX) >>> 0
  }

  nextFrameId(): number {
    return (Atomics.add(this.header, NEXT_FRAME_ID_INDEX, 1) + 1) >>> 0
  }

  recordFramePresented(frameId?: number): void {
    if (frameId !== undefined) {
      Atomics.store(this.header, LAST_FRAME_ID_INDEX, frameId | 0)
    }
    Atomics.add(this.header, PRESENT_COUNT_INDEX, 1)
  }

  get lastFrameId(): number {
    return Atomics.load(this.header, LAST_FRAME_ID_INDEX) >>> 0
  }

  get presentedFrames(): number {
    return Atomics.load(this.header, PRESENT_COUNT_INDEX) >>> 0
  }

  private handleBaseWord(handle: number): number {
    if (!Number.isInteger(handle) || handle < 1) {
      throw new RangeError(`invalid D3D9 shared handle: ${handle}`)
    }
    const slot = (handle - 1) % D3D9_HANDLE_CAPACITY
    return D3D9_SHARED_HANDLE_TABLE_OFFSET / 4 + slot * D3D9_HANDLE_STRIDE_WORDS
  }

  private writeHandleFields(baseWord: number, patch: D3D9HandleMetadataPatch): void {
    if (patch.interfaceName !== undefined) {
      Atomics.store(
        this.int32,
        baseWord + HANDLE_INTERFACE_WORD,
        encodeInterfaceName(patch.interfaceName)
      )
    }
    if (patch.refCount !== undefined) {
      Atomics.store(this.int32, baseWord + HANDLE_REFCOUNT_WORD, patch.refCount | 0)
    }
    for (const field of HANDLE_FIELD_NAMES) {
      const value = patch[field]
      if (value !== undefined) {
        this.int32[baseWord + HANDLE_FIELD_BASE_WORD + D3D9_HANDLE_FIELDS[field]] = value | 0
      }
    }
  }

  initHandle(
    handle: number,
    metadata: D3D9HandleMetadataPatch & { readonly interfaceName: D3D9InterfaceName }
  ): void {
    const baseWord = this.handleBaseWord(handle)
    if (Atomics.load(this.int32, baseWord + HANDLE_ACTIVE_WORD) === 1) {
      throw new RangeError(
        `D3D9 shared handle table slot collision for handle ${handle} (capacity ${D3D9_HANDLE_CAPACITY})`
      )
    }
    Atomics.store(this.int32, baseWord + HANDLE_ACTIVE_WORD, 0)
    for (let word = 0; word < D3D9_HANDLE_STRIDE_WORDS; word += 1) {
      this.int32[baseWord + word] = 0
    }
    const patch: D3D9HandleMetadataPatch = {
      ...metadata,
      refCount: metadata.refCount ?? 1,
      gpuHandle: metadata.gpuHandle ?? handle,
    }
    this.writeHandleFields(baseWord, patch)
    Atomics.store(this.int32, baseWord + HANDLE_ACTIVE_WORD, 1)
  }

  readHandle(handle: number): D3D9HandleMetadata | null {
    if (!Number.isInteger(handle) || handle < 1) {
      return null
    }
    const baseWord = this.handleBaseWord(handle)
    if (Atomics.load(this.int32, baseWord + HANDLE_ACTIVE_WORD) !== 1) {
      return null
    }
    const interfaceId = Atomics.load(this.int32, baseWord + HANDLE_INTERFACE_WORD)
    const interfaceName = D3D9_INTERFACE_NAMES[interfaceId - 1]
    if (!interfaceName) {
      return null
    }
    const metadata: D3D9HandleMetadata = {
      ...ZERO_HANDLE_FIELDS,
      interfaceName,
      active: true,
      refCount: Atomics.load(this.int32, baseWord + HANDLE_REFCOUNT_WORD),
    }
    for (const field of HANDLE_FIELD_NAMES) {
      metadata[field] =
        this.int32[baseWord + HANDLE_FIELD_BASE_WORD + D3D9_HANDLE_FIELDS[field]] | 0
    }
    return metadata
  }

  updateHandle(handle: number, patch: D3D9HandleMetadataPatch): D3D9HandleMetadata {
    const baseWord = this.handleBaseWord(handle)
    if (Atomics.load(this.int32, baseWord + HANDLE_ACTIVE_WORD) !== 1) {
      throw new Error(`D3D9 shared handle ${handle} is not active`)
    }
    this.writeHandleFields(baseWord, patch)
    const updated = this.readHandle(handle)
    if (!updated) {
      throw new Error(`D3D9 shared handle ${handle} is not active`)
    }
    return updated
  }

  clearHandle(handle: number): void {
    if (!Number.isInteger(handle) || handle < 1) {
      return
    }
    const baseWord = this.handleBaseWord(handle)
    Atomics.store(this.int32, baseWord + HANDLE_ACTIVE_WORD, 0)
    Atomics.store(this.int32, baseWord + HANDLE_INTERFACE_WORD, 0)
    Atomics.store(this.int32, baseWord + HANDLE_REFCOUNT_WORD, 0)
    for (let word = HANDLE_FIELD_BASE_WORD; word < D3D9_HANDLE_STRIDE_WORDS; word += 1) {
      this.int32[baseWord + word] = 0
    }
  }

  addRefHandle(handle: number): number {
    if (!Number.isInteger(handle) || handle < 1) {
      return 0
    }
    const baseWord = this.handleBaseWord(handle)
    if (Atomics.load(this.int32, baseWord + HANDLE_ACTIVE_WORD) !== 1) {
      return 0
    }
    return Atomics.add(this.int32, baseWord + HANDLE_REFCOUNT_WORD, 1) + 1
  }

  /** Returns the remaining shared refCount; 0 clears and returns the entry. */
  releaseHandle(handle: number): number {
    if (!Number.isInteger(handle) || handle < 1) {
      return 0
    }
    const baseWord = this.handleBaseWord(handle)
    if (Atomics.load(this.int32, baseWord + HANDLE_ACTIVE_WORD) !== 1) {
      return 0
    }
    const remaining = Atomics.sub(this.int32, baseWord + HANDLE_REFCOUNT_WORD, 1) - 1
    if (remaining <= 0) {
      this.clearHandle(handle)
      return 0
    }
    return remaining
  }

  private mergeAndTrimFreeBlocks(blocks: ReadonlyArray<FreeBlock>): {
    blocks: Array<FreeBlock>
    top: number
  } {
    const sorted = [...blocks].sort((a, b) => a.offset - b.offset)
    const merged: Array<FreeBlock> = []
    for (const block of sorted) {
      const last = merged.at(-1)
      if (last && last.offset + last.length === block.offset) {
        last.length += block.length
      } else {
        merged.push({ offset: block.offset, length: block.length })
      }
    }
    let top = Atomics.load(this.header, ARENA_TOP_INDEX) >>> 0
    while (top > 0) {
      const tailIndex = merged.findIndex((block) => block.offset + block.length === top)
      if (tailIndex < 0) {
        break
      }
      const tailBlock = merged[tailIndex]
      if (!tailBlock) {
        break
      }
      top = tailBlock.offset
      merged.splice(tailIndex, 1)
    }
    return { blocks: merged, top }
  }

  private readFreeBlocks(count: number): Array<FreeBlock> {
    const blocks: Array<FreeBlock> = []
    for (let index = 0; index < count; index += 1) {
      blocks.push({
        offset: this.arenaFree[index * 2] ?? 0,
        length: this.arenaFree[index * 2 + 1] ?? 0,
      })
    }
    return blocks
  }

  private writeFreeBlocks(blocks: ReadonlyArray<FreeBlock>): void {
    for (let index = 0; index < blocks.length; index += 1) {
      const block = blocks[index]
      if (!block) {
        continue
      }
      this.arenaFree[index * 2] = block.offset | 0
      this.arenaFree[index * 2 + 1] = block.length | 0
    }
    Atomics.store(this.header, ARENA_FREE_COUNT_INDEX, blocks.length)
  }

  reclaimArena(head: number, tail: number): void {
    const pendingCount = Atomics.load(this.header, ARENA_PENDING_COUNT_INDEX)
    if (pendingCount > 0) {
      const freeCount = Atomics.load(this.header, ARENA_FREE_COUNT_INDEX)
      const freeBlocks = this.readFreeBlocks(freeCount)
      const remainingPending: Array<PendingAllocation> = []
      let freed = false
      for (let index = 0; index < pendingCount; index += 1) {
        const allocation: PendingAllocation = {
          seq: this.arenaPending[index * 3] ?? 0,
          offset: this.arenaPending[index * 3 + 1] ?? 0,
          length: this.arenaPending[index * 3 + 2] ?? 0,
        }
        if (allocation.seq < head) {
          freeBlocks.push({ offset: allocation.offset, length: allocation.length })
          freed = true
        } else {
          remainingPending.push(allocation)
        }
      }
      let nextFreeBlocks = freeBlocks
      let nextTop = Atomics.load(this.header, ARENA_TOP_INDEX) >>> 0
      if (freed || freeBlocks.length > 1) {
        const merged = this.mergeAndTrimFreeBlocks(freeBlocks)
        if (merged.blocks.length > D3D9_ARENA_MAX_FREE_BLOCKS) {
          throw new RangeError(
            `D3D9 shared arena free block table overflow: ${merged.blocks.length} > ${D3D9_ARENA_MAX_FREE_BLOCKS}`
          )
        }
        nextFreeBlocks = merged.blocks
        nextTop = merged.top
      }
      for (let index = 0; index < remainingPending.length; index += 1) {
        const allocation = remainingPending[index]
        if (!allocation) {
          continue
        }
        this.arenaPending[index * 3] = allocation.seq | 0
        this.arenaPending[index * 3 + 1] = allocation.offset | 0
        this.arenaPending[index * 3 + 2] = allocation.length | 0
      }
      Atomics.store(this.header, ARENA_PENDING_COUNT_INDEX, remainingPending.length)
      this.writeFreeBlocks(nextFreeBlocks)
      Atomics.store(this.header, ARENA_TOP_INDEX, nextTop)
    }
    if (head === tail && Atomics.load(this.header, ARENA_PENDING_COUNT_INDEX) === 0) {
      Atomics.store(this.header, ARENA_TOP_INDEX, 0)
      Atomics.store(this.header, ARENA_FREE_COUNT_INDEX, 0)
    }
  }

  /**
   * Reserves bytes for a ring record. Caller must hold the recorder producer
   * lock. sequence is the recorder tail observed while holding that lock.
   */
  reserveArena(length: number, sequence: number, head: number, tail: number): D3D9ArenaAllocation {
    const size = Math.max(0, length | 0)
    if (size === 0) {
      return { offset: 0, length: 0 }
    }
    this.reclaimArena(head, tail)
    const pendingCount = Atomics.load(this.header, ARENA_PENDING_COUNT_INDEX)
    if (pendingCount >= D3D9_ARENA_MAX_PENDING_ALLOCATIONS) {
      throw new RangeError(
        `D3D9 shared arena pending allocation table overflow: ${pendingCount} >= ${D3D9_ARENA_MAX_PENDING_ALLOCATIONS}`
      )
    }
    const freeCount = Atomics.load(this.header, ARENA_FREE_COUNT_INDEX)
    for (let index = 0; index < freeCount; index += 1) {
      const offset = this.arenaFree[index * 2] ?? 0
      const blockLength = this.arenaFree[index * 2 + 1] ?? 0
      if (blockLength >= size) {
        if (blockLength === size) {
          for (let move = index; move < freeCount - 1; move += 1) {
            this.arenaFree[move * 2] = this.arenaFree[(move + 1) * 2] ?? 0
            this.arenaFree[move * 2 + 1] = this.arenaFree[(move + 1) * 2 + 1] ?? 0
          }
          Atomics.store(this.header, ARENA_FREE_COUNT_INDEX, freeCount - 1)
        } else {
          this.arenaFree[index * 2] = offset + size
          this.arenaFree[index * 2 + 1] = blockLength - size
        }
        this.arenaPending[pendingCount * 3] = sequence | 0
        this.arenaPending[pendingCount * 3 + 1] = offset | 0
        this.arenaPending[pendingCount * 3 + 2] = size | 0
        Atomics.store(this.header, ARENA_PENDING_COUNT_INDEX, pendingCount + 1)
        return { offset, length: size }
      }
    }
    const top = Atomics.load(this.header, ARENA_TOP_INDEX) >>> 0
    if (top + size > GPU_COMMAND_DATA_BYTES) {
      throw new RangeError(
        `gpu command payload arena exhausted: need ${size} bytes, top=${top}/${GPU_COMMAND_DATA_BYTES}`
      )
    }
    this.arenaPending[pendingCount * 3] = sequence | 0
    this.arenaPending[pendingCount * 3 + 1] = top | 0
    this.arenaPending[pendingCount * 3 + 2] = size | 0
    Atomics.store(this.header, ARENA_PENDING_COUNT_INDEX, pendingCount + 1)
    Atomics.store(this.header, ARENA_TOP_INDEX, top + size)
    return { offset: top, length: size }
  }

  get arenaTop(): number {
    return Atomics.load(this.header, ARENA_TOP_INDEX) >>> 0
  }

  get arenaFreeBlockCount(): number {
    return Atomics.load(this.header, ARENA_FREE_COUNT_INDEX)
  }

  get arenaPendingCount(): number {
    return Atomics.load(this.header, ARENA_PENDING_COUNT_INDEX)
  }

  allocSharedBytes(bytes: Uint8Array): { offset: number; length: number } {
    const size = bytes.byteLength
    if (size === 0) {
      return { offset: 0, length: 0 }
    }
    let top = Atomics.load(this.header, SHADER_HEAP_TOP_INDEX) >>> 0
    while (true) {
      const offset = align4(top)
      const end = offset + size
      if (end > D3D9_SHARED_HEAP_BYTES) {
        throw new RangeError(
          `D3D9 shared heap exhausted: need ${size} bytes, top=${offset}/${D3D9_SHARED_HEAP_BYTES}`
        )
      }
      if (Atomics.compareExchange(this.header, SHADER_HEAP_TOP_INDEX, top, end) === top) {
        this.heap.set(bytes, offset)
        return { offset, length: size }
      }
      top = Atomics.load(this.header, SHADER_HEAP_TOP_INDEX) >>> 0
    }
  }

  writeSharedString(value: string): { offset: number; length: number } {
    return this.allocSharedBytes(textEncoder.encode(value))
  }

  readSharedBytes(offset: number, length: number): Uint8Array {
    if (length === 0) {
      return new Uint8Array(0)
    }
    if (!Number.isInteger(offset) || offset < 0 || offset + length > D3D9_SHARED_HEAP_BYTES) {
      throw new RangeError(
        `D3D9 shared heap read out of bounds: [${offset}, ${offset + length}) > ${D3D9_SHARED_HEAP_BYTES}`
      )
    }
    return this.heap.slice(offset, offset + length)
  }

  readSharedString(offset: number, length: number): string {
    return textDecoder.decode(this.readSharedBytes(offset, length))
  }

  readShaderSource(offset: number, length: number): D3D9ShaderStageSource | null {
    if (length === 0) {
      return null
    }
    return parseShaderSourceJson(this.readSharedString(offset, length))
  }

  private shaderRegistryEntry(
    stageCode: number,
    hash: number,
    key: string
  ): {
    baseWord: number
    keyPtr: number
    keyLen: number
    sourcePtr: number
    sourceLen: number
  } | null {
    for (let slot = 0; slot < D3D9_SHADER_REGISTRY_CAPACITY; slot += 1) {
      const baseWord = slot * D3D9_SHADER_REGISTRY_STRIDE_WORDS
      if (Atomics.load(this.shaderRegistry, baseWord) !== 1) {
        continue
      }
      if (
        Atomics.load(this.shaderRegistry, baseWord + 1) !== stageCode ||
        Atomics.load(this.shaderRegistry, baseWord + 2) !== hash
      ) {
        continue
      }
      const keyPtr = Atomics.load(this.shaderRegistry, baseWord + 3) >>> 0
      const keyLen = Atomics.load(this.shaderRegistry, baseWord + 4) >>> 0
      if (this.readSharedString(keyPtr, keyLen) !== key) {
        continue
      }
      return {
        baseWord,
        keyPtr,
        keyLen,
        sourcePtr: Atomics.load(this.shaderRegistry, baseWord + 5) >>> 0,
        sourceLen: Atomics.load(this.shaderRegistry, baseWord + 6) >>> 0,
      }
    }
    return null
  }

  registerShaderSource(
    stage: "vertex" | "pixel",
    key: string,
    source: D3D9ShaderStageSource
  ): D3D9ShaderRegistration {
    const stageCode = stage === "vertex" ? 1 : 2
    const hash = hashString(key)
    const existing = this.shaderRegistryEntry(stageCode, hash, key)
    if (existing) {
      return {
        keyPtr: existing.keyPtr,
        keyLen: existing.keyLen,
        sourcePtr: existing.sourcePtr,
        sourceLen: existing.sourceLen,
      }
    }
    let baseWord = -1
    for (let slot = 0; slot < D3D9_SHADER_REGISTRY_CAPACITY; slot += 1) {
      const candidate = slot * D3D9_SHADER_REGISTRY_STRIDE_WORDS
      if (
        Atomics.load(this.shaderRegistry, candidate) === 0 &&
        Atomics.compareExchange(this.shaderRegistry, candidate, 0, 2) === 0
      ) {
        baseWord = candidate
        break
      }
    }
    if (baseWord < 0) {
      throw new RangeError(
        `D3D9 shared shader registry exhausted: capacity ${D3D9_SHADER_REGISTRY_CAPACITY}`
      )
    }
    try {
      const keyAllocation = this.writeSharedString(key)
      const sourceBytes = textEncoder.encode(JSON.stringify(source))
      const sourceAllocation = this.allocSharedBytes(sourceBytes)
      Atomics.store(this.shaderRegistry, baseWord + 1, stageCode)
      Atomics.store(this.shaderRegistry, baseWord + 2, hash)
      Atomics.store(this.shaderRegistry, baseWord + 3, keyAllocation.offset | 0)
      Atomics.store(this.shaderRegistry, baseWord + 4, keyAllocation.length | 0)
      Atomics.store(this.shaderRegistry, baseWord + 5, sourceAllocation.offset | 0)
      Atomics.store(this.shaderRegistry, baseWord + 6, sourceAllocation.length | 0)
      Atomics.store(this.shaderRegistry, baseWord, 1)
      Atomics.add(this.header, SHADER_REGISTRY_COUNT_INDEX, 1)
      return {
        keyPtr: keyAllocation.offset,
        keyLen: keyAllocation.length,
        sourcePtr: sourceAllocation.offset,
        sourceLen: sourceAllocation.length,
      }
    } catch (error) {
      Atomics.store(this.shaderRegistry, baseWord, 0)
      throw error
    }
  }

  findShaderSource(stage: "vertex" | "pixel", key: string): D3D9ShaderStageSource | null {
    const stageCode = stage === "vertex" ? 1 : 2
    const existing = this.shaderRegistryEntry(stageCode, hashString(key), key)
    if (!existing) {
      return null
    }
    return this.readShaderSource(existing.sourcePtr, existing.sourceLen)
  }

  get shaderRegistryCount(): number {
    return Atomics.load(this.header, SHADER_REGISTRY_COUNT_INDEX)
  }

  registerTextureSurface(textureHandle: number, level: number, surfacePtr: number): void {
    let freeSlot = -1
    for (let slot = 0; slot < D3D9_SURFACE_MAP_CAPACITY; slot += 1) {
      const base = slot * D3D9_SURFACE_MAP_STRIDE_WORDS
      if (Atomics.load(this.surfaceMap, base) !== 1) {
        if (freeSlot < 0) {
          freeSlot = base
        }
        continue
      }
      if (
        this.surfaceMap[base + 1] >>> 0 === textureHandle >>> 0 &&
        (this.surfaceMap[base + 2] | 0) === (level | 0)
      ) {
        this.surfaceMap[base + 3] = surfacePtr | 0
        return
      }
    }
    if (freeSlot < 0) {
      throw new RangeError(
        `D3D9 shared texture surface table exhausted: capacity ${D3D9_SURFACE_MAP_CAPACITY}`
      )
    }
    this.surfaceMap[freeSlot + 1] = textureHandle | 0
    this.surfaceMap[freeSlot + 2] = level | 0
    this.surfaceMap[freeSlot + 3] = surfacePtr | 0
    Atomics.store(this.surfaceMap, freeSlot, 1)
  }

  lookupTextureSurface(textureHandle: number, level: number): number | null {
    for (let slot = 0; slot < D3D9_SURFACE_MAP_CAPACITY; slot += 1) {
      const base = slot * D3D9_SURFACE_MAP_STRIDE_WORDS
      if (Atomics.load(this.surfaceMap, base) !== 1) {
        continue
      }
      if (
        this.surfaceMap[base + 1] >>> 0 === textureHandle >>> 0 &&
        (this.surfaceMap[base + 2] | 0) === (level | 0)
      ) {
        return this.surfaceMap[base + 3] >>> 0
      }
    }
    return null
  }

  clearTextureSurfaces(textureHandle: number): void {
    for (let slot = 0; slot < D3D9_SURFACE_MAP_CAPACITY; slot += 1) {
      const base = slot * D3D9_SURFACE_MAP_STRIDE_WORDS
      if (
        Atomics.load(this.surfaceMap, base) === 1 &&
        this.surfaceMap[base + 1] >>> 0 === textureHandle >>> 0
      ) {
        Atomics.store(this.surfaceMap, base, 0)
      }
    }
  }
}
