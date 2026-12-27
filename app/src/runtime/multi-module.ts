import type {
  AssetManifest,
  WasmLinkedModuleEntry,
  WasmModuleEntry,
} from "../shared/manifest.ts"
import { parseCodeAddress } from "../shared/manifest.ts"
import { DEFAULT_LAYOUT_BASE } from "./shared-memory-layout.ts"
import { alignUp } from "./wasm-helpers.ts"

export interface AddressRange {
  readonly start: number
  readonly end: number
}

export interface NormalizedLinkedModule {
  readonly index: number
  readonly name: string
  readonly path?: string
  readonly loadBase: number
  readonly imageOffset: number
  readonly imageSize: number
  readonly imageStart: number
  readonly imageEnd: number
  readonly tlsModuleId?: number
  readonly ctors: ReadonlyArray<number>
}

export function isRuntimeWasmEntry(
  e: WasmModuleEntry,
  rtId = "runtime-threads"
): boolean {
  return e.role === "runtime" || e.id === rtId
}

export function selectTargetEntries(
  m: AssetManifest,
  targetId?: string,
  rtId = "runtime-threads"
): ReadonlyArray<WasmModuleEntry> {
  return m.wasm.filter(
    (e) => !isRuntimeWasmEntry(e, rtId) && (!targetId || e.id === targetId)
  )
}

function normalizeMod(
  mod: WasmLinkedModuleEntry,
  index: number,
  entry: WasmModuleEntry
): NormalizedLinkedModule {
  const mem = entry.memoryImage
  const mStart = mem?.offset ?? 0
  const rawEnd =
    mod.imageEnd === undefined ? undefined : parseCodeAddress(mod.imageEnd)
  const loadBase = mod.loadBase ?? (mem ? mStart : 0) + (mod.imageOffset ?? 0)
  const imageOffset =
    mod.imageOffset ??
    (mem && mod.loadBase !== undefined ? mod.loadBase - mStart : 0)
  const imageSize =
    mod.imageSize ??
    (rawEnd !== undefined
      ? rawEnd - loadBase
      : mem
        ? mem.size - imageOffset
        : undefined)
  if (imageSize === undefined || imageSize < 0) {
    throw new Error(`wasm ${entry.id}: module ${index} missing image bounds`)
  }
  const imageEnd = loadBase + imageSize
  if (
    (rawEnd !== undefined && rawEnd !== imageEnd) ||
    (mem && (loadBase < mStart || imageEnd > mStart + mem.size))
  ) {
    throw new Error(`wasm ${entry.id}: module ${index} image bounds mismatch`)
  }
  const ctors = (mod.ctors ?? []).map((v) => {
    const p = parseCodeAddress(v)
    if (p === undefined) {
      throw new Error(`wasm ${entry.id}: invalid ctor`)
    }
    return p
  })
  return {
    index,
    name: mod.name ?? `module${index}`,
    path: mod.path,
    loadBase,
    imageOffset,
    imageSize,
    imageStart: loadBase,
    imageEnd,
    tlsModuleId: mod.tlsModuleId ?? mod.tls?.moduleId,
    ctors,
  }
}

export function normalizeTargetModules(
  entry: WasmModuleEntry
): ReadonlyArray<NormalizedLinkedModule> {
  if (!entry.modules?.length) {
    const [start, size] = [
      entry.memoryImage?.offset ?? 0,
      entry.memoryImage?.size ?? 0,
    ]
    return [
      {
        index: 0,
        name: entry.id,
        loadBase: start,
        imageOffset: 0,
        imageSize: size,
        imageStart: start,
        imageEnd: start + size,
        tlsModuleId: entry.tls?.moduleId,
        ctors: [],
      },
    ]
  }
  const mods = entry.modules.map((m, i) => normalizeMod(m, i, entry))
  for (let i = 0; i < mods.length; i += 1) {
    for (let j = i + 1; j < mods.length; j += 1) {
      const [a, b] = [mods[i], mods[j]]
      if (a && b && a.imageStart < b.imageEnd && b.imageStart < a.imageEnd) {
        throw new Error(`wasm ${entry.id}: overlapping module images`)
      }
    }
  }
  return mods
}

export function normalizeTargetEntries(
  entries: ReadonlyArray<WasmModuleEntry>
) {
  return entries.map((entry) => ({
    id: entry.id,
    entry,
    modules: normalizeTargetModules(entry),
  }))
}

export function moduleAddressRanges(
  mods: ReadonlyArray<NormalizedLinkedModule>
): ReadonlyArray<AddressRange> {
  return mods.flatMap((m) =>
    m.imageEnd > m.imageStart ? [{ start: m.imageStart, end: m.imageEnd }] : []
  )
}

export function rangeContains(
  ranges: ReadonlyArray<AddressRange>,
  addr: number
): boolean {
  const v = addr >>> 0
  return !ranges.length || ranges.some((r) => v >= r.start && v < r.end)
}

export function resolveManifestMemoryConfig(
  entries: ReadonlyArray<WasmModuleEntry>
) {
  let initialPages: number | undefined
  let maxPages: number | undefined
  let staticImageBytes = 0
  for (const e of entries) {
    if (e.initialPages !== undefined) {
      initialPages = Math.max(initialPages ?? 0, e.initialPages)
    }
    if (e.maxPages !== undefined) {
      maxPages = Math.max(maxPages ?? 0, e.maxPages)
    }
    if (e.memoryImage) {
      staticImageBytes = Math.max(
        staticImageBytes,
        (e.memoryImage.offset ?? 0) + e.memoryImage.size
      )
    }
    for (const m of normalizeTargetModules(e)) {
      staticImageBytes = Math.max(staticImageBytes, m.imageEnd)
    }
  }
  if ((initialPages ?? 0) > (maxPages ?? Infinity)) {
    throw new Error(`manifest memory: ${initialPages} > ${maxPages}`)
  }
  return { initialPages, maxPages, staticImageBytes }
}

export function alignLayoutBase(staticImageBytes: number): number {
  return Math.max(DEFAULT_LAYOUT_BASE, alignUp(staticImageBytes, 65_536))
}
