import type { AssetManifest, WasmTlsModuleEntry } from "../shared/manifest.ts"
import {
  ConfigField as C,
  JobQueueField as JQ,
  KEY_VALUES_BYTES,
  KeyTableField,
  RUNTIME_CONFIG_MAGIC,
  RUNTIME_CONFIG_VERSION,
  TCB_SIZE,
  THREAD_DESC_SIZE,
  ThreadDescField as TD,
  TlsModuleDescField as TLS,
} from "./abi.ts"
import { alignUp, requireSharedArrayBuffer } from "./wasm-helpers.ts"

export const DEFAULT_LAYOUT_BASE = 8 * 1024 * 1024
const [GUARD, SCRATCH, PAGE] = [4096, 64, 65_536]

export interface TlsModuleSpec {
  readonly tdata?: Uint8Array
  readonly tdataSize?: number
  readonly tbssSize?: number
  readonly align?: number
  readonly moduleId?: number
  readonly tpOffset?: number
}

export interface TlsLayout {
  readonly modules: ReadonlyArray<{
    readonly index: number
    readonly align: number
    readonly tdataSize: number
    readonly tbssSize: number
    readonly tpoff: number
  }>
  readonly totalModulesBytes: number
  readonly slotStride: number
  readonly slotAlign: number
}

export interface LayoutSizingOptions {
  readonly maxThreads?: number
  readonly stackSize?: number
  readonly serviceStackSize?: number
  readonly tlsModules?: ReadonlyArray<TlsModuleSpec>
  readonly userAreaSize?: number
  readonly heapBytes?: number
  readonly layoutBase?: number
  readonly maxMemoryBytes?: number
  readonly initialPages?: number
  readonly maxPages?: number
  readonly jobQueueCapacity?: number
  readonly staticImageBytes?: number
  readonly hostHeapBytes?: number
}

export interface SharedRuntimeLayoutOptions extends LayoutSizingOptions {
  readonly poolSize: number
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
  readonly userBase: number
  readonly mainScratchOffset: number
  readonly workerScratchOffsets: ReadonlyArray<number>
  readonly bootstrapStackTops: ReadonlyArray<number>
  readonly slotStacks: ReadonlyArray<{
    readonly stackBase: number
    readonly stackSize: number
    readonly stackTop: number
    readonly serviceStackTop: number
  }>
  readonly slotTls: ReadonlyArray<{
    readonly block: number
    readonly size: number
  }>
  readonly tlsLayout: TlsLayout
  readonly totalBytes: number
  readonly initialPages: number
  readonly maximumPages: number
  readonly staticImageBytes: number
  readonly hostHeapBase: number
  readonly hostHeapSize: number
}

export function normalizeTlsAlign(align: number | undefined): number {
  const raw = align ?? 16
  if (!Number.isInteger(raw) || raw <= 0) {
    throw new Error(`invalid TLS alignment: ${String(align)}`)
  }
  const v = Math.max(16, Math.min(64, raw))
  if ((v & (v - 1)) !== 0) {
    throw new Error(`TLS alignment must be a power of two: ${raw}`)
  }
  return v
}

export function computeTlsLayout(
  specs: ReadonlyArray<TlsModuleSpec>,
  slotAlign = 64
): TlsLayout {
  const modules: Array<{
    readonly index: number
    readonly align: number
    readonly tdataSize: number
    readonly tbssSize: number
    readonly tpoff: number
  }> = []
  let cursor = 0
  for (let i = specs.length - 1; i >= 0; i -= 1) {
    const s = specs[i]
    if (!s) {
      continue
    }
    const align = normalizeTlsAlign(s.align)
    const [td, tb] = [s.tdataSize ?? s.tdata?.byteLength ?? 0, s.tbssSize ?? 0]
    if (td < 0 || tb < 0) {
      throw new Error("TLS sizes must be non-negative")
    }
    cursor = alignUp(cursor + td + tb, align)
    modules[i] = {
      index: i,
      align,
      tdataSize: td,
      tbssSize: tb,
      tpoff: -cursor,
    }
  }
  const totalModulesBytes = alignUp(cursor, slotAlign)
  const slotStride = alignUp(
    totalModulesBytes + TCB_SIZE + KEY_VALUES_BYTES,
    slotAlign
  )
  return { modules, totalModulesBytes, slotStride, slotAlign }
}

function decodeHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/.test(hex)) {
    throw new Error("tls.tdata must be even-length lowercase hex")
  }
  return Uint8Array.from({ length: hex.length / 2 }, (_v, i) =>
    Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  )
}

function tlsSig(t: WasmTlsModuleEntry): string {
  return [
    t.moduleId,
    t.tpOffset,
    t.tdata ?? "",
    t.tdataSize ?? "",
    t.tbssSize ?? "",
    t.align ?? "",
  ].join("|")
}

export function tlsModulesFromManifest(
  manifest: AssetManifest
): ReadonlyArray<TlsModuleSpec> {
  const legacy: Array<WasmTlsModuleEntry> = []
  const ext = new Map<string, WasmTlsModuleEntry>()
  for (const e of manifest.wasm) {
    if (e.tls) {
      legacy.push(e.tls)
    }
    for (const t of e.tlsModules ?? []) {
      ext.set(tlsSig(t), t)
    }
    for (const m of e.modules ?? []) {
      if (m.tls) {
        ext.set(tlsSig(m.tls), m.tls)
      }
    }
  }
  for (const t of manifest.tlsModules ?? []) {
    ext.set(tlsSig(t), t)
  }
  const items = [
    ...legacy.map((tls) => ({ tls, leg: true })),
    ...[...ext.values()].map((tls) => ({ tls, leg: false })),
  ]
  if (!items.length) {
    return []
  }
  const indexed = new Map<number, TlsModuleSpec>()
  const sigById = new Map<number, string>()
  let maxId = 0
  for (const { tls, leg } of items) {
    if (tls.moduleId > 63 || tls.tpOffset > 0) {
      throw new Error(`invalid tls module ${tls.moduleId}`)
    }
    maxId = Math.max(maxId, tls.moduleId)
    const [sig, prev] = [tlsSig(tls), sigById.get(tls.moduleId)]
    if (prev !== undefined) {
      if (leg || prev !== sig) {
        throw new Error(`duplicate tls.moduleId ${tls.moduleId}`)
      }
      continue
    }
    sigById.set(tls.moduleId, sig)
    const tdata = decodeHex(tls.tdata ?? "")
    const tdataSize = tls.tdataSize ?? tdata.byteLength
    if (tdataSize !== tdata.byteLength) {
      throw new Error(`tls.tdataSize mismatch for module ${tls.moduleId}`)
    }
    indexed.set(tls.moduleId, {
      tdata,
      tdataSize,
      tbssSize: tls.tbssSize ?? 0,
      align: tls.align,
      moduleId: tls.moduleId,
      tpOffset: tls.tpOffset,
    })
  }
  if (
    legacy.length &&
    legacy
      .map((t) => t.moduleId)
      .sort((a, b) => a - b)
      .some((id, i) => id !== i)
  ) {
    throw new Error(`manifest tls.moduleId must cover 0..${legacy.length - 1}`)
  }
  const specs: Array<TlsModuleSpec> = Array.from(
    { length: maxId + 1 },
    (_v, i) =>
      indexed.get(i) ?? {
        tdata: new Uint8Array(0),
        tdataSize: 0,
        tbssSize: 0,
        align: 16,
        moduleId: i,
        tpOffset: 0,
      }
  )
  const layout = computeTlsLayout(specs)
  for (const { tls, leg } of items) {
    const computed = layout.modules[tls.moduleId]?.tpoff
    if (leg && computed !== tls.tpOffset) {
      throw new Error(
        `tls.tpOffset ${tls.tpOffset} does not match computed ${computed}`
      )
    }
  }
  return specs.map((s, i) => ({
    ...s,
    moduleId: i,
    tpOffset: layout.modules[i]?.tpoff ?? 0,
  }))
}

export function createSharedRuntimeLayout(
  o: SharedRuntimeLayoutOptions
): SharedRuntimeLayout {
  const { poolSize } = o
  const maxThreads = o.maxThreads ?? 16
  const stackSize = o.stackSize ?? 1024 * 1024
  const svcStack = o.serviceStackSize ?? 64 * 1024
  if (
    !Number.isInteger(poolSize) ||
    poolSize < 0 ||
    !Number.isInteger(maxThreads) ||
    maxThreads < 1 ||
    stackSize < 16_384 ||
    svcStack < 4096
  ) {
    throw new Error("invalid shared runtime layout sizing")
  }
  let defCap = 8
  while (defCap < maxThreads * 2) {
    defCap *= 2
  }
  const jobQueueCapacity = o.jobQueueCapacity ?? defCap
  if (
    !Number.isInteger(jobQueueCapacity) ||
    jobQueueCapacity < Math.max(2, maxThreads) ||
    (jobQueueCapacity & (jobQueueCapacity - 1)) !== 0
  ) {
    throw new Error(`invalid jobQueueCapacity: ${jobQueueCapacity}`)
  }

  const tlsModules = o.tlsModules ?? []
  const tlsLayout = computeTlsLayout(tlsModules)
  const userSize = alignUp(o.userAreaSize ?? o.heapBytes ?? 256 * 1024, 64)
  const staticImageBytes = alignUp(o.staticImageBytes ?? 0, 1)
  const layoutBase = alignUp(o.layoutBase ?? DEFAULT_LAYOUT_BASE, 4096)
  if (staticImageBytes > layoutBase) {
    throw new Error(`layout collision at 0x${layoutBase.toString(16)}`)
  }
  const stackStride = alignUp(GUARD * 3 + stackSize + svcStack, 64)
  const bootStride = alignUp(svcStack, 64)
  const scratchSlots = poolSize + 4
  const hostHeapSize = alignUp(o.hostHeapBytes ?? 0, 64)

  let tlsTplBytes = 0
  const relTpl = tlsModules.map((s) => {
    const len = s.tdata?.byteLength ?? 0
    if (!len) {
      return -1
    }
    const off = alignUp(tlsTplBytes, 16)
    tlsTplBytes = off + len
    return off
  })

  let cursor = layoutBase
  function alloc(size: number, align: number): number {
    const start = alignUp(cursor, align)
    cursor = start + size
    return start
  }
  const configPtr = alloc(C.size, 128)
  const jobQueueBase = alloc(
    JQ.headerBytes + jobQueueCapacity * JQ.cellSize,
    64
  )
  const descBase = alloc(maxThreads * THREAD_DESC_SIZE, 128)
  const tlsDescBase = alloc(tlsModules.length * TLS.size, 16)
  const tlsTpoffBase = alloc(tlsModules.length * 4, 16)
  const tlsTplBase = alloc(tlsTplBytes, 16)
  const stackBase0 = alloc(maxThreads * stackStride, 64)
  const tlsSlotBase = alloc(maxThreads * tlsLayout.slotStride, 64)
  const keysBase = alloc(KeyTableField.bytes, 64)
  const scratchBase = alloc(scratchSlots * SCRATCH, 64)
  const bootBase = alloc(poolSize * bootStride, 64)
  const userBase = alloc(userSize, 64)
  const hostHeapBase = alloc(hostHeapSize ? hostHeapSize + 64 : 0, 64)

  const totalBytes = alignUp(cursor, PAGE)
  const maxBytes = Math.min(
    o.maxMemoryBytes ?? 2 * 1024 * 1024 * 1024,
    PAGE * PAGE
  )
  const maximumPages = o.maxPages ?? Math.floor(maxBytes / PAGE)
  const initialPages = Math.max(
    Math.ceil(totalBytes / PAGE),
    o.initialPages ?? 0
  )
  if (initialPages > maximumPages || maximumPages > PAGE || initialPages < 1) {
    throw new Error(`layout ${initialPages} pages > ${maximumPages}`)
  }

  const memory = new WebAssembly.Memory({
    initial: initialPages,
    maximum: maximumPages,
    shared: true,
  })
  const buffer = requireSharedArrayBuffer(memory.buffer)
  const [ints, bytes] = [new Int32Array(buffer), new Uint8Array(buffer)]

  tlsModules.forEach((spec, i) => {
    const tdata = spec.tdata
    const tdSz = spec.tdataSize ?? tdata?.byteLength ?? 0
    const rel = relTpl[i] ?? -1
    const addr = rel >= 0 ? tlsTplBase + rel : 0
    if (tdata?.byteLength) {
      if (tdSz !== tdata.byteLength) {
        throw new Error("tdataSize must match tdata.byteLength")
      }
      bytes.set(tdata, addr)
    }
    ints.set(
      [addr, tdSz, spec.tbssSize ?? 0, normalizeTlsAlign(spec.align)],
      (tlsDescBase + i * TLS.size) / 4
    )
    ints[tlsTpoffBase / 4 + i] = tlsLayout.modules[i]?.tpoff ?? 0
  })

  const slotStacks = Array.from({ length: maxThreads }, (_v, s) => {
    const stackBase = stackBase0 + s * stackStride + GUARD
    const stackTop = stackBase + stackSize
    const serviceStackTop = stackTop + GUARD + svcStack
    const tlsBlock = tlsSlotBase + s * tlsLayout.slotStride
    const b = (descBase + s * THREAD_DESC_SIZE) / 4
    ints.set(
      [stackBase, stackSize, stackTop, tlsBlock, tlsLayout.slotStride],
      b + TD.stackBase / 4
    )
    ints[b + TD.serviceStackTop / 4] = serviceStackTop
    return { stackBase, stackSize, stackTop, serviceStackTop }
  })
  const slotTls = Array.from({ length: maxThreads }, (_v, s) => ({
    block: tlsSlotBase + s * tlsLayout.slotStride,
    size: tlsLayout.slotStride,
  }))

  ints.set(
    [
      RUNTIME_CONFIG_MAGIC | 0,
      RUNTIME_CONFIG_VERSION,
      descBase,
      maxThreads,
      THREAD_DESC_SIZE,
      jobQueueBase,
      jobQueueCapacity,
      tlsDescBase,
      tlsModules.length,
      tlsTpoffBase,
      tlsLayout.totalModulesBytes,
      tlsSlotBase,
      tlsLayout.slotStride,
      keysBase,
      2,
      1,
      scratchBase,
      userBase,
      0,
      stackSize,
      stackSize,
    ],
    configPtr / 4
  )
  ints[(jobQueueBase + JQ.capacity) / 4] = jobQueueCapacity
  ints[(jobQueueBase + JQ.mask) / 4] = jobQueueCapacity - 1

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
    userBase,
    mainScratchOffset: scratchBase + (scratchSlots - 1) * SCRATCH,
    workerScratchOffsets: Array.from(
      { length: poolSize },
      (_v, i) => scratchBase + i * SCRATCH
    ),
    bootstrapStackTops: Array.from(
      { length: poolSize },
      (_v, i) => bootBase + (i + 1) * bootStride
    ),
    slotStacks,
    slotTls,
    tlsLayout,
    totalBytes,
    initialPages,
    maximumPages,
    staticImageBytes,
    hostHeapBase,
    hostHeapSize,
  }
}
