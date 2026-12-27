import {
  ConfigField,
  JobQueueField,
  KeyTableField,
  RUNTIME_CONFIG_MAGIC,
  RUNTIME_CONFIG_VERSION,
  THREAD_DESC_SIZE,
  ThreadDescField,
  TlsModuleDescField,
} from "./abi.ts"
import { computeTlsLayout, normalizeTlsAlign } from "./tls-layout.ts"
import { requireSharedArrayBuffer } from "./wasm-helpers.ts"
import type { TlsLayout, TlsModuleSpec } from "./tls-layout.ts"

export const DEFAULT_LAYOUT_BASE = 8 * 1024 * 1024
export const DEFAULT_MAX_MEMORY_BYTES = 2 * 1024 * 1024 * 1024
export const DEFAULT_MAX_THREADS = 16
export const DEFAULT_STACK_SIZE = 1024 * 1024
export const DEFAULT_SERVICE_STACK_SIZE = 64 * 1024
export const DEFAULT_USER_AREA_SIZE = 256 * 1024
export const GUARD_BYTES = 4096
export const SCRATCH_SLOT_BYTES = 64
export const MAX_SHARED_PAGES = 65_536
export const WASM_PAGE_BYTES = 65_536

export interface SharedRuntimeLayoutOptions {
  readonly poolSize: number
  readonly maxThreads?: number
  readonly stackSize?: number
  readonly serviceStackSize?: number
  readonly tlsModules?: ReadonlyArray<TlsModuleSpec>
  readonly userAreaSize?: number
  /** Reserved heap region (alias for userAreaSize when userAreaSize is unset). */
  readonly heapBytes?: number
  readonly layoutBase?: number
  readonly maxMemoryBytes?: number
  readonly initialPages?: number
  readonly maxPages?: number
  readonly jobQueueCapacity?: number
  /** Lifted ELF image size occupying [0, staticImageBytes); must fit below layoutBase. */
  readonly staticImageBytes?: number
  /** Optional shared host-shim allocation arena (strings/SDL/Steam objects). */
  readonly hostHeapBytes?: number
}

export interface SharedMemoryRegion {
  readonly name: string
  readonly start: number
  readonly end: number
}

export interface SlotStackLayout {
  readonly blockBase: number
  readonly stackBase: number
  readonly stackSize: number
  readonly stackTop: number
  readonly serviceStackTop: number
}

export interface SlotTlsLayout {
  readonly block: number
  readonly size: number
}

export interface SharedRuntimeLayout {
  readonly memory: WebAssembly.Memory
  readonly buffer: SharedArrayBuffer
  readonly ints: Int32Array
  readonly configPtr: number
  readonly descBase: number
  readonly descCount: number
  readonly descStride: number
  readonly jobQueueBase: number
  readonly jobQueueCapacity: number
  readonly keysBase: number
  readonly userBase: number
  readonly userAreaSize: number
  readonly scratchBase: number
  readonly mainScratchOffset: number
  readonly workerScratchOffsets: ReadonlyArray<number>
  readonly bootstrapStackTops: ReadonlyArray<number>
  readonly slotStacks: ReadonlyArray<SlotStackLayout>
  readonly slotTls: ReadonlyArray<SlotTlsLayout>
  readonly tlsLayout: TlsLayout
  readonly totalBytes: number
  readonly initialPages: number
  readonly maximumPages: number
  readonly staticImageBytes: number
  readonly hostHeapBase: number
  readonly hostHeapSize: number
  readonly regions: ReadonlyArray<SharedMemoryRegion>
}

export function assertNoRegionOverlap(regions: ReadonlyArray<SharedMemoryRegion>): void {
  const sorted = [...regions].sort((a, b) => a.start - b.start)
  for (let index = 1; index < sorted.length; index += 1) {
    const previous = sorted[index - 1]
    const current = sorted[index]
    if (!previous || !current) {
      continue
    }
    if (current.start < previous.end) {
      throw new Error(
        `shared memory layout collision: ${current.name} [0x${current.start.toString(16)}, 0x${current.end.toString(16)}) overlaps ${previous.name} [0x${previous.start.toString(16)}, 0x${previous.end.toString(16)})`
      )
    }
  }
}

const alignUp = (value: number, align: number): number => Math.ceil(value / align) * align

const nextPowerOfTwo = (value: number): number => {
  let result = 1
  while (result < value) {
    result *= 2
  }
  return result
}

export function createSharedRuntimeLayout(
  options: SharedRuntimeLayoutOptions
): SharedRuntimeLayout {
  const poolSize = options.poolSize
  if (!Number.isInteger(poolSize) || poolSize < 0) {
    throw new Error(`invalid poolSize: ${poolSize}`)
  }
  const maxThreads = options.maxThreads ?? DEFAULT_MAX_THREADS
  if (!Number.isInteger(maxThreads) || maxThreads < 1) {
    throw new Error(`invalid maxThreads: ${maxThreads}`)
  }
  const stackSize = options.stackSize ?? DEFAULT_STACK_SIZE
  const serviceStackSize = options.serviceStackSize ?? DEFAULT_SERVICE_STACK_SIZE
  if (stackSize < 16_384 || serviceStackSize < 4096) {
    throw new Error("stackSize must be >= 16KiB and serviceStackSize >= 4KiB")
  }
  const tlsModules = options.tlsModules ?? []
  const tlsLayout = computeTlsLayout(tlsModules)
  const userAreaSize = alignUp(
    options.userAreaSize ?? options.heapBytes ?? DEFAULT_USER_AREA_SIZE,
    64
  )
  const staticImageBytes = alignUp(options.staticImageBytes ?? 0, 1)
  const layoutBase = alignUp(options.layoutBase ?? DEFAULT_LAYOUT_BASE, 4096)
  if (staticImageBytes > layoutBase) {
    throw new Error(
      `shared memory layout collision: static image [0x0, 0x${staticImageBytes.toString(16)}) overlaps runtime layout at 0x${layoutBase.toString(16)}; raise layoutBase or lower the image size`
    )
  }
  const maxMemoryBytes = Math.min(
    options.maxMemoryBytes ?? DEFAULT_MAX_MEMORY_BYTES,
    MAX_SHARED_PAGES * WASM_PAGE_BYTES
  )
  const maxPagesOption = options.maxPages
  if (
    maxPagesOption !== undefined &&
    (!Number.isInteger(maxPagesOption) || maxPagesOption < 1 || maxPagesOption > MAX_SHARED_PAGES)
  ) {
    throw new Error(`invalid maxPages: ${maxPagesOption}`)
  }
  if (
    options.initialPages !== undefined &&
    (!Number.isInteger(options.initialPages) || options.initialPages < 1)
  ) {
    throw new Error(`invalid initialPages: ${options.initialPages}`)
  }
  const jobQueueCapacity = options.jobQueueCapacity ?? nextPowerOfTwo(Math.max(maxThreads * 2, 8))
  if (
    !Number.isInteger(jobQueueCapacity) ||
    jobQueueCapacity < 2 ||
    (jobQueueCapacity & (jobQueueCapacity - 1)) !== 0 ||
    jobQueueCapacity < maxThreads
  ) {
    throw new Error(`invalid jobQueueCapacity: ${jobQueueCapacity}`)
  }

  const stackStride = alignUp(
    GUARD_BYTES + stackSize + GUARD_BYTES + serviceStackSize + GUARD_BYTES,
    64
  )
  const tlsTemplateAlign = 16
  let tlsTemplatesSize = 0
  for (const spec of tlsModules) {
    const tdata = spec.tdata
    if (tdata && tdata.byteLength > 0) {
      tlsTemplatesSize = alignUp(tlsTemplatesSize, tlsTemplateAlign) + tdata.byteLength
    }
  }
  const bootstrapStackStride = alignUp(serviceStackSize, 64)
  const scratchSlots = poolSize + 4

  let cursor = layoutBase
  const configPtr = alignUp(cursor, 128)
  cursor = configPtr + ConfigField.size
  const jobQueueBase = alignUp(cursor, 64)
  cursor = jobQueueBase + JobQueueField.headerBytes + jobQueueCapacity * JobQueueField.cellSize
  const descBase = alignUp(cursor, 128)
  cursor = descBase + maxThreads * THREAD_DESC_SIZE
  const tlsDescBase = alignUp(cursor, 16)
  cursor = tlsDescBase + tlsModules.length * TlsModuleDescField.size
  const tlsTpoffBase = alignUp(cursor, 16)
  cursor = tlsTpoffBase + tlsModules.length * 4
  const tlsTemplatesBase = alignUp(cursor, 16)
  const templateOffsets: Array<number> = []
  let templateCursor = 0
  for (const spec of tlsModules) {
    const tdata = spec.tdata
    if (tdata && tdata.byteLength > 0) {
      templateCursor = alignUp(templateCursor, tlsTemplateAlign)
      templateOffsets.push(tlsTemplatesBase + templateCursor)
      templateCursor += tdata.byteLength
    } else {
      templateOffsets.push(0)
    }
  }
  cursor = tlsTemplatesBase + tlsTemplatesSize
  const stackRegionBase = alignUp(cursor, 64)
  cursor = stackRegionBase + maxThreads * stackStride
  const tlsSlotRegionBase = alignUp(cursor, 64)
  cursor = tlsSlotRegionBase + maxThreads * tlsLayout.slotStride
  const keysBase = alignUp(cursor, 64)
  cursor = keysBase + KeyTableField.bytes
  const scratchBase = alignUp(cursor, 64)
  cursor = scratchBase + scratchSlots * SCRATCH_SLOT_BYTES
  const bootstrapStackBase = alignUp(cursor, 64)
  cursor = bootstrapStackBase + poolSize * bootstrapStackStride
  const userBase = alignUp(cursor, 64)
  cursor = userBase + userAreaSize
  const hostHeapSize = alignUp(options.hostHeapBytes ?? 0, 64)
  const hostHeapBase = alignUp(cursor, 64)
  cursor = hostHeapBase + hostHeapSize + (hostHeapSize > 0 ? 64 : 0)
  const totalBytes = alignUp(cursor, WASM_PAGE_BYTES)
  const maximumPages =
    maxPagesOption ??
    Math.floor(Math.min(maxMemoryBytes, MAX_SHARED_PAGES * WASM_PAGE_BYTES) / WASM_PAGE_BYTES)
  const requiredInitialPages = Math.ceil(totalBytes / WASM_PAGE_BYTES)
  const initialPages = Math.max(requiredInitialPages, options.initialPages ?? 0)
  if (initialPages > maximumPages) {
    throw new Error(
      `runtime layout requires ${initialPages} pages, exceeds maximum ${maximumPages} pages`
    )
  }
  const regions: Array<SharedMemoryRegion> = []
  const recordRegion = (name: string, start: number, end: number): void => {
    if (end > start) {
      regions.push({ name, start, end })
    }
  }
  if (staticImageBytes > 0) {
    recordRegion("staticImage", 0, staticImageBytes)
  }
  recordRegion("config", configPtr, configPtr + ConfigField.size)
  recordRegion(
    "jobQueue",
    jobQueueBase,
    jobQueueBase + JobQueueField.headerBytes + jobQueueCapacity * JobQueueField.cellSize
  )
  recordRegion("threadDescs", descBase, descBase + maxThreads * THREAD_DESC_SIZE)
  recordRegion("tlsDescs", tlsDescBase, tlsDescBase + tlsModules.length * TlsModuleDescField.size)
  recordRegion("tlsTpoff", tlsTpoffBase, tlsTpoffBase + tlsModules.length * 4)
  recordRegion("tlsTemplates", tlsTemplatesBase, tlsTemplatesBase + tlsTemplatesSize)
  recordRegion("stacks", stackRegionBase, stackRegionBase + maxThreads * stackStride)
  recordRegion("tlsSlots", tlsSlotRegionBase, tlsSlotRegionBase + maxThreads * tlsLayout.slotStride)
  recordRegion("keys", keysBase, keysBase + KeyTableField.bytes)
  recordRegion("scratch", scratchBase, scratchBase + scratchSlots * SCRATCH_SLOT_BYTES)
  recordRegion(
    "bootstrapStacks",
    bootstrapStackBase,
    bootstrapStackBase + poolSize * bootstrapStackStride
  )
  recordRegion("heap", userBase, userBase + userAreaSize)
  if (hostHeapSize > 0) {
    recordRegion("hostHeap", hostHeapBase, hostHeapBase + 64 + hostHeapSize)
  }
  assertNoRegionOverlap(regions)

  const memory = new WebAssembly.Memory({
    initial: initialPages,
    maximum: maximumPages,
    shared: true,
  })
  const buffer = requireSharedArrayBuffer(memory.buffer)
  const ints = new Int32Array(buffer)
  const bytes = new Uint8Array(buffer)

  // Write TLS templates and module descriptors.
  for (let index = 0; index < tlsModules.length; index += 1) {
    const spec = tlsModules[index]
    if (!spec) {
      continue
    }
    const tdata = spec.tdata
    const tdataSize = spec.tdataSize ?? tdata?.byteLength ?? 0
    const tbssSize = spec.tbssSize ?? 0
    const align = normalizeTlsAlign(spec.align)
    const templateAddr = templateOffsets[index] ?? 0
    if (tdata && tdata.byteLength > 0) {
      if (tdataSize !== tdata.byteLength) {
        throw new Error("tdataSize must match tdata.byteLength")
      }
      bytes.set(tdata, templateAddr)
    }
    const descOffset = tlsDescBase + index * TlsModuleDescField.size
    ints[descOffset / 4 + TlsModuleDescField.tdataAddr / 4] = templateAddr
    ints[descOffset / 4 + TlsModuleDescField.tdataSize / 4] = tdataSize
    ints[descOffset / 4 + TlsModuleDescField.tbssSize / 4] = tbssSize
    ints[descOffset / 4 + TlsModuleDescField.align / 4] = align
    const moduleLayout = tlsLayout.modules[index]
    ints[tlsTpoffBase / 4 + index] = moduleLayout?.tpoff ?? 0
  }

  // Static per-slot stack/TLS allocation metadata.
  const slotStacks: Array<SlotStackLayout> = []
  const slotTls: Array<SlotTlsLayout> = []
  for (let slot = 0; slot < maxThreads; slot += 1) {
    const blockBase = stackRegionBase + slot * stackStride
    const stackBase = blockBase + GUARD_BYTES
    const stackTop = stackBase + stackSize
    const serviceStackTop = stackTop + GUARD_BYTES + serviceStackSize
    slotStacks.push({ blockBase, stackBase, stackSize, stackTop, serviceStackTop })
    const tlsBlock = tlsSlotRegionBase + slot * tlsLayout.slotStride
    slotTls.push({ block: tlsBlock, size: tlsLayout.slotStride })
    const descOffset = descBase + slot * THREAD_DESC_SIZE
    const baseInt = descOffset / 4
    ints[baseInt + ThreadDescField.stackBase / 4] = stackBase
    ints[baseInt + ThreadDescField.stackSize / 4] = stackSize
    ints[baseInt + ThreadDescField.stackTop / 4] = stackTop
    ints[baseInt + ThreadDescField.tlsBlock / 4] = tlsBlock
    ints[baseInt + ThreadDescField.tlsSize / 4] = tlsLayout.slotStride
    ints[baseInt + ThreadDescField.serviceStackTop / 4] = serviceStackTop
  }

  // Config struct.
  const c = configPtr / 4
  ints[c + ConfigField.magic / 4] = RUNTIME_CONFIG_MAGIC | 0
  ints[c + ConfigField.version / 4] = RUNTIME_CONFIG_VERSION
  ints[c + ConfigField.descBase / 4] = descBase
  ints[c + ConfigField.descCount / 4] = maxThreads
  ints[c + ConfigField.descStride / 4] = THREAD_DESC_SIZE
  ints[c + ConfigField.jobqBase / 4] = jobQueueBase
  ints[c + ConfigField.jobqCapacity / 4] = jobQueueCapacity
  ints[c + ConfigField.tlsDescBase / 4] = tlsDescBase
  ints[c + ConfigField.tlsDescCount / 4] = tlsModules.length
  ints[c + ConfigField.tlsTpoffBase / 4] = tlsTpoffBase
  ints[c + ConfigField.tlsTotal / 4] = tlsLayout.totalModulesBytes
  ints[c + ConfigField.tlsSlotBase / 4] = tlsSlotRegionBase
  ints[c + ConfigField.tlsSlotStride / 4] = tlsLayout.slotStride
  ints[c + ConfigField.keysBase / 4] = keysBase
  ints[c + ConfigField.nextTid / 4] = 2
  ints[c + ConfigField.mainTid / 4] = 1
  ints[c + ConfigField.scratchBase / 4] = scratchBase
  ints[c + ConfigField.userBase / 4] = userBase
  ints[c + ConfigField.defaultStackSize / 4] = stackSize
  ints[c + ConfigField.maxStackSize / 4] = stackSize
  ints[c + ConfigField.unalignedLock / 4] = 0

  const jq = jobQueueBase / 4
  ints[jq + JobQueueField.capacity / 4] = jobQueueCapacity
  ints[jq + JobQueueField.mask / 4] = jobQueueCapacity - 1

  const workerScratchOffsets: Array<number> = []
  for (let worker = 0; worker < poolSize; worker += 1) {
    workerScratchOffsets.push(scratchBase + worker * SCRATCH_SLOT_BYTES)
  }
  const mainScratchOffset = scratchBase + (scratchSlots - 1) * SCRATCH_SLOT_BYTES

  const bootstrapStackTops: Array<number> = []
  for (let worker = 0; worker < poolSize; worker += 1) {
    bootstrapStackTops.push(bootstrapStackBase + (worker + 1) * bootstrapStackStride)
  }

  return {
    memory,
    buffer,
    ints,
    configPtr,
    descBase,
    descCount: maxThreads,
    descStride: THREAD_DESC_SIZE,
    jobQueueBase,
    jobQueueCapacity,
    keysBase,
    userBase,
    userAreaSize,
    scratchBase,
    mainScratchOffset,
    workerScratchOffsets,
    bootstrapStackTops,
    slotStacks,
    slotTls,
    tlsLayout,
    totalBytes,
    initialPages,
    maximumPages,
    staticImageBytes,
    hostHeapBase,
    hostHeapSize,
    regions,
  }
}
