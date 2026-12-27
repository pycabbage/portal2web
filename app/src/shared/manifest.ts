import { Schema } from "effect"

export const MANIFEST_SCHEMA_VERSION = 1

const Sha256Hex = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))
const RelativeKey = Schema.String.check(
  Schema.isPattern(
    /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._~!$&'()*+,;=:@%/-]+$/
  )
)
const LogicalPath = Schema.String.check(
  Schema.isPattern(/^(?!\/)(?!.*(?:^|\/)\.{1,2}(?:\/|$))[^\\]+$/)
)
const Priority = Schema.Literals(["critical", "background"])
const NonNegInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const TdataHex = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{2})*$/))
const HexAddress = Schema.String.check(Schema.isPattern(/^0x[0-9a-fA-F]+$/))
const ModuleAddress = Schema.Union([NonNegInt, HexAddress])

export const WasmDataInitSchema = Schema.Literals([
  "active",
  "host-image-once",
  "passive-once",
])

export const TlsModuleSchema = Schema.Struct({
  moduleId: NonNegInt,
  tpOffset: Schema.Int,
  tdata: Schema.optionalKey(TdataHex),
  tdataSize: Schema.optionalKey(NonNegInt),
  tbssSize: Schema.optionalKey(NonNegInt),
  align: Schema.optionalKey(NonNegInt),
  tdataPtr: Schema.optionalKey(NonNegInt),
})

export const WasmLinkedModuleSchema = Schema.Struct({
  name: Schema.optionalKey(Schema.NonEmptyString),
  path: Schema.optionalKey(Schema.NonEmptyString),
  loadBase: Schema.optionalKey(NonNegInt),
  imageOffset: Schema.optionalKey(NonNegInt),
  imageSize: Schema.optionalKey(NonNegInt),
  imageEnd: Schema.optionalKey(ModuleAddress),
  tlsModuleId: Schema.optionalKey(NonNegInt),
  ctors: Schema.optionalKey(Schema.Array(ModuleAddress)),
  tls: Schema.optionalKey(TlsModuleSchema),
})

export const WasmMemoryImageSchema = Schema.Struct({
  key: RelativeKey,
  size: NonNegInt,
  sha256: Sha256Hex,
  priority: Priority,
  offset: Schema.optionalKey(NonNegInt),
})

export const WasmModuleSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  key: RelativeKey,
  size: NonNegInt,
  sha256: Sha256Hex,
  priority: Priority,
  abi: Schema.NonEmptyString,
  imports: Schema.optionalKey(Schema.Array(Schema.String)),
  role: Schema.optionalKey(Schema.Literals(["runtime", "lifted"])),
  initialPages: Schema.optionalKey(NonNegInt),
  maxPages: Schema.optionalKey(NonNegInt),
  dataInit: Schema.optionalKey(WasmDataInitSchema),
  initFlagAddr: Schema.optionalKey(NonNegInt),
  tls: Schema.optionalKey(TlsModuleSchema),
  modules: Schema.optionalKey(Schema.Array(WasmLinkedModuleSchema)),
  tlsModules: Schema.optionalKey(Schema.Array(TlsModuleSchema)),
  memoryImage: Schema.optionalKey(WasmMemoryImageSchema),
  entryExport: Schema.optionalKey(Schema.NonEmptyString),
  ctorsExport: Schema.optionalKey(Schema.NonEmptyString),
  memoryInitExport: Schema.optionalKey(Schema.NonEmptyString),
})

export const AssetEntrySchema = Schema.Struct({
  logicalPath: LogicalPath,
  key: RelativeKey,
  size: NonNegInt,
  sha256: Sha256Hex,
  priority: Priority,
})

export const AssetManifestSchema = Schema.Struct({
  schemaVersion: Schema.Literal(MANIFEST_SCHEMA_VERSION),
  release: Schema.NonEmptyString,
  wasm: Schema.Array(WasmModuleSchema),
  assets: Schema.Array(AssetEntrySchema),
  tlsModules: Schema.optionalKey(Schema.Array(TlsModuleSchema)),
})

export type ManifestPriority = "critical" | "background"
export type WasmDataInitMode = typeof WasmDataInitSchema.Type
export type WasmTlsModuleEntry = typeof TlsModuleSchema.Type
export type WasmLinkedModuleEntry = typeof WasmLinkedModuleSchema.Type
export type WasmModuleEntry = typeof WasmModuleSchema.Type
export type AssetEntry = typeof AssetEntrySchema.Type
export type AssetManifest = typeof AssetManifestSchema.Type

export class ManifestValidationError extends Error {
  readonly issues: ReadonlyArray<string>
  constructor(message: string, issues: ReadonlyArray<string> = []) {
    super(message)
    this.name = "ManifestValidationError"
    this.issues = issues
  }
}

export interface ManifestObject {
  readonly sha256: string
  readonly size: number
  readonly key: string
  readonly priority: ManifestPriority
  readonly logicalPaths: ReadonlyArray<string>
  readonly wasmIds: ReadonlyArray<string>
  readonly memoryImageIds: ReadonlyArray<string>
}

export interface ManifestIndex {
  readonly manifest: AssetManifest
  readonly wasmById: ReadonlyMap<string, WasmModuleEntry>
  readonly assetByPath: ReadonlyMap<string, AssetEntry>
  readonly objectsBySha: ReadonlyMap<string, ManifestObject>
  readonly criticalShas: ReadonlyArray<string>
  readonly backgroundShas: ReadonlyArray<string>
  readonly shaToLogicalPaths: ReadonlyMap<string, ReadonlyArray<string>>
}

const TLS_MAP: ReadonlyArray<readonly [string, string]> = [
  ["module_id", "moduleId"],
  ["tp_offset", "tpOffset"],
  ["tdata_hex", "tdata"],
  ["tdata_size", "tdataSize"],
  ["tbss_size", "tbssSize"],
  ["tls_align", "align"],
  ["tdata_ptr", "tdataPtr"],
]
const MOD_MAP: ReadonlyArray<readonly [string, string]> = [
  ["load_base", "loadBase"],
  ["image_offset", "imageOffset"],
  ["image_size", "imageSize"],
  ["image_end", "imageEnd"],
  ["tls_module_id", "tlsModuleId"],
]

interface RawRec {
  [key: string]: RawVal
}
type RawVal =
  | string
  | number
  | boolean
  | null
  | undefined
  | Array<RawVal>
  | RawRec

function isRec(v: unknown): v is RawRec {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}
function isArr(v: RawVal): v is Array<RawVal> {
  return Array.isArray(v)
}
function rename(
  v: RawVal,
  map: ReadonlyArray<readonly [string, string]>
): RawVal {
  if (!isRec(v)) {
    return v
  }
  const o: RawRec = { ...v }
  for (const [from, to] of map) {
    if (o[to] === undefined && o[from] !== undefined) {
      o[to] = o[from]
    }
  }
  return o
}
function canonTlsList(o: RawRec): void {
  if (o.tls_modules !== undefined && o.tlsModules === undefined) {
    o.tlsModules = o.tls_modules
  }
  if (isArr(o.tlsModules)) {
    o.tlsModules = o.tlsModules.map((t) => rename(t, TLS_MAP))
  }
}
function canonTlsField(o: RawRec): void {
  if (o.tls !== undefined && o.tls !== null) {
    o.tls = rename(o.tls, TLS_MAP)
  } else {
    delete o.tls
  }
}
function canonInput(input: unknown): RawVal {
  if (!isRec(input)) {
    return typeof input === "string" ||
      typeof input === "number" ||
      typeof input === "boolean"
      ? input
      : null
  }
  const out: RawRec = { ...input }
  canonTlsList(out)
  if (isArr(out.wasm)) {
    out.wasm = out.wasm.map((e): RawVal => {
      if (!isRec(e)) {
        return e
      }
      const w: RawRec = { ...e }
      canonTlsField(w)
      canonTlsList(w)
      if (isArr(w.modules)) {
        w.modules = w.modules.map((m): RawVal => {
          const r = rename(m, MOD_MAP)
          if (!isRec(r)) {
            return r
          }
          canonTlsField(r)
          if (r.tlsModuleId === null) {
            delete r.tlsModuleId
          }
          return r
        })
      }
      return w
    })
  }
  return out
}

export function parseCodeAddress(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 0 && value <= 0xff_ff_ff_ff
      ? value
      : undefined
  }
  if (typeof value === "string" && /^0x[0-9a-fA-F]+$/.test(value)) {
    const p = Number.parseInt(value, 16)
    return p >= 0 && p <= 0xff_ff_ff_ff ? p : undefined
  }
  return undefined
}

const decodeManifest = Schema.decodeUnknownSync(AssetManifestSchema)

function tlsSig(t: WasmTlsModuleEntry): string {
  return [
    t.moduleId,
    t.tpOffset,
    t.tdata ?? "",
    t.tdataSize ?? "",
    t.tbssSize ?? "",
    t.align ?? "",
    t.tdataPtr ?? "",
  ].join("|")
}

export function normalizeLogicalPath(input: string): string {
  const path = input
    .replaceAll("\\", "/")
    .replace(/^[A-Za-z]:\//, "")
    .replace(/^\/+/, "")
  const parts: Array<string> = []
  for (const p of path.split("/")) {
    if (p === "..") {
      parts.pop()
    } else if (p && p !== ".") {
      parts.push(p)
    }
  }
  return parts.join("/").toLowerCase()
}

export function parseManifest(input: unknown): AssetManifest {
  let decoded: AssetManifest
  try {
    decoded = decodeManifest(canonInput(input))
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    throw new ManifestValidationError(`invalid manifest: ${msg}`, [msg])
  }
  const issues: Array<string> = []
  function check(bad: boolean, msg: string): void {
    if (bad) {
      issues.push(msg)
    }
  }
  const seenPaths = new Map<string, string>()
  const seenWasm = new Set<string>()
  const shaSizes = new Map<string, number>()
  const legacyTls = new Map<number, string>()
  const extTls = new Map<number, string>()
  const imgKeys = new Map<string, string>()

  function checkTls(t: WasmTlsModuleEntry, lbl: string, legacy: boolean): void {
    check(!legacy && t.moduleId > 63, `${lbl}: tls.moduleId must be <= 63`)
    check(t.tpOffset > 0, `${lbl}: tls.tpOffset must be <= 0`)
    const a = t.align
    check(
      a !== undefined && (a <= 0 || a > 64 || (a & (a - 1)) !== 0),
      `${lbl}: tls.align must be power of two in 1..64`
    )
    check(
      t.tdataSize !== undefined && t.tdataSize !== (t.tdata?.length ?? 0) / 2,
      `${lbl}: tls.tdataSize mismatch`
    )
    if (legacy) {
      const dup = legacyTls.get(t.moduleId)
      check(dup !== undefined, `duplicate TLS moduleId ${t.moduleId}: ${lbl}`)
      legacyTls.set(t.moduleId, lbl)
    } else {
      const [sig, prev] = [tlsSig(t), extTls.get(t.moduleId)]
      check(
        prev !== undefined && prev !== sig,
        `duplicate TLS moduleId ${t.moduleId}: ${lbl}`
      )
      extTls.set(t.moduleId, sig)
    }
  }

  function noteSize(sha: string, size: number): void {
    const prev = shaSizes.get(sha)
    check(prev !== undefined && prev !== size, `conflicting size for ${sha}`)
    shaSizes.set(sha, size)
  }

  for (const w of decoded.wasm) {
    const pfx = `wasm ${w.id}`
    check(seenWasm.has(w.id), `duplicate wasm id: ${w.id}`)
    seenWasm.add(w.id)
    noteSize(w.sha256, w.size)
    check(w.initialPages === 0, `${pfx}: initialPages must be > 0`)
    check(
      w.maxPages !== undefined && (w.maxPages <= 0 || w.maxPages > 65_536),
      `${pfx}: maxPages must be in 1..65536`
    )
    check(
      (w.initialPages ?? 0) > (w.maxPages ?? Infinity),
      `${pfx}: initialPages exceeds maxPages`
    )
    if (w.dataInit === "passive-once") {
      check(w.initFlagAddr === undefined, `${pfx}: missing initFlagAddr`)
      check(
        w.initFlagAddr !== undefined && w.initFlagAddr % 4 !== 0,
        `${pfx}: initFlagAddr must be 4-byte aligned`
      )
    } else {
      check(
        w.initFlagAddr !== undefined,
        `${pfx}: initFlagAddr requires passive-once`
      )
    }
    if (w.memoryImage) {
      const img = w.memoryImage
      check(
        w.dataInit !== "host-image-once",
        `${pfx}: memoryImage requires host-image-once`
      )
      noteSize(img.sha256, img.size)
      const prevKey = imgKeys.get(img.sha256)
      check(
        prevKey !== undefined && prevKey !== img.key,
        `conflicting key for memoryImage ${img.sha256}`
      )
      imgKeys.set(img.sha256, img.key)
      check(
        w.maxPages !== undefined &&
          (img.offset ?? 0) + img.size > w.maxPages * 65_536,
        `${pfx}: memoryImage exceeds maxPages`
      )
    }
    if (w.tls) {
      checkTls(w.tls, pfx, true)
    }
    for (const [i, t] of (w.tlsModules ?? []).entries()) {
      checkTls(t, `${pfx} tlsModules[${i}]`, false)
    }
    const tlsIds = new Set<number>([
      ...(decoded.tlsModules ?? []).map((t) => t.moduleId),
      ...(w.tlsModules ?? []).map((t) => t.moduleId),
      ...(w.tls ? [w.tls.moduleId] : []),
    ])
    const ranges: Array<readonly [number, number]> = []
    const mStart = w.memoryImage?.offset ?? 0
    const mEnd = w.memoryImage ? mStart + w.memoryImage.size : 0
    for (const [i, m] of (w.modules ?? []).entries()) {
      const lbl = `${pfx} module ${m.name ?? i}`
      const pEnd =
        m.imageEnd === undefined ? undefined : parseCodeAddress(m.imageEnd)
      check(m.imageEnd !== undefined && pEnd === undefined, `${lbl}: bad end`)
      const start = m.loadBase ?? mStart + (m.imageOffset ?? 0)
      let sz =
        m.imageSize ??
        (pEnd !== undefined
          ? pEnd - start
          : w.memoryImage
            ? w.memoryImage.size - (m.imageOffset ?? 0)
            : undefined)
      if (sz === undefined || sz < 0) {
        issues.push(`${lbl}: invalid imageSize`)
        sz = 0
      }
      check(
        Math.max(m.loadBase ?? 0, m.imageOffset ?? 0, sz) > 0xff_ff_ff_ff,
        `${lbl}: u32 overflow`
      )
      if (w.memoryImage) {
        check(
          m.imageOffset !== undefined && mStart + m.imageOffset !== start,
          `${lbl}: loadBase mismatch`
        )
        check(start < mStart || start + sz > mEnd, `${lbl}: exceeds image`)
      }
      check(pEnd !== undefined && start + sz !== pEnd, `${lbl}: imageEnd`)
      ranges.push([start, start + sz])
      if (m.tls) {
        checkTls(m.tls, `${lbl} tls`, false)
        tlsIds.add(m.tls.moduleId)
        const tdSz = m.tls.tdataSize ?? (m.tls.tdata?.length ?? 0) / 2
        check(
          m.tls.tdataPtr !== undefined &&
            (m.tls.tdataPtr < start || m.tls.tdataPtr + tdSz > start + sz),
          `${lbl}: tls.tdataPtr exceeds module image`
        )
      }
      check(
        m.tlsModuleId !== undefined &&
          m.tls !== undefined &&
          m.tlsModuleId !== m.tls.moduleId,
        `${lbl}: tlsModuleId mismatch`
      )
      check(
        m.tlsModuleId !== undefined && !tlsIds.has(m.tlsModuleId),
        `${lbl}: tlsModuleId unknown`
      )
      for (const c of m.ctors ?? []) {
        const a = parseCodeAddress(c)
        check(a === undefined, `${lbl}: invalid ctor address`)
        check(
          a !== undefined && (a < start || a >= start + sz),
          `${lbl}: ctor outside module image`
        )
      }
    }
    for (let i = 0; i < ranges.length; i += 1) {
      for (let j = i + 1; j < ranges.length; j += 1) {
        const [a, b] = [ranges[i], ranges[j]]
        check(
          Boolean(a && b && a[0] < b[1] && b[0] < a[1]),
          `${pfx}: overlapping module images`
        )
      }
    }
  }

  for (const [i, t] of (decoded.tlsModules ?? []).entries()) {
    checkTls(t, `manifest tlsModules[${i}]`, false)
  }
  const ids = [...legacyTls.keys()].sort((a, b) => a - b)
  check(
    ids.some((id, i) => id !== i),
    `tls.moduleId values must be contiguous 0..${ids.length - 1}`
  )

  for (const asset of decoded.assets) {
    const norm = normalizeLogicalPath(asset.logicalPath)
    check(!norm, "logicalPath resolves to an empty path")
    check(seenPaths.has(norm), `duplicate logicalPath: ${asset.logicalPath}`)
    seenPaths.set(norm, asset.logicalPath)
    noteSize(asset.sha256, asset.size)
  }

  if (issues.length) {
    throw new ManifestValidationError(`invalid manifest: ${issues[0]}`, issues)
  }
  return decoded
}

export function parseManifestJson(text: string): AssetManifest {
  try {
    return parseManifest(JSON.parse(text))
  } catch (error) {
    if (error instanceof ManifestValidationError) {
      throw error
    }
    throw new ManifestValidationError(`manifest is not valid JSON: ${error}`)
  }
}

export function buildManifestIndex(manifest: AssetManifest): ManifestIndex {
  const wasmById = new Map<string, WasmModuleEntry>()
  const assetByPath = new Map<string, AssetEntry>()
  const shaToLogicalPaths = new Map<string, Array<string>>()
  const objects = new Map<
    string,
    {
      sha256: string
      size: number
      key: string
      priority: ManifestPriority
      logicalPaths: Array<string>
      wasmIds: Array<string>
      memoryImageIds: Array<string>
    }
  >()

  function getObj(
    sha256: string,
    size: number,
    key: string,
    priority: ManifestPriority
  ) {
    let o = objects.get(sha256)
    if (!o) {
      o = {
        sha256,
        size,
        key,
        priority,
        logicalPaths: [],
        wasmIds: [],
        memoryImageIds: [],
      }
      objects.set(sha256, o)
    } else if (priority === "critical") {
      o.priority = "critical"
    }
    return o
  }

  for (const w of manifest.wasm) {
    wasmById.set(w.id, w)
    getObj(w.sha256, w.size, w.key, w.priority).wasmIds.push(w.id)
    if (w.memoryImage) {
      const m = w.memoryImage
      getObj(m.sha256, m.size, m.key, m.priority).memoryImageIds.push(w.id)
    }
  }
  for (const a of manifest.assets) {
    assetByPath.set(normalizeLogicalPath(a.logicalPath), a)
    getObj(a.sha256, a.size, a.key, a.priority).logicalPaths.push(a.logicalPath)
    const list = shaToLogicalPaths.get(a.sha256) ?? []
    list.push(a.logicalPath)
    shaToLogicalPaths.set(a.sha256, list)
  }

  const criticalShas: Array<string> = []
  const backgroundShas: Array<string> = []
  for (const o of objects.values()) {
    ;(o.priority === "critical" ? criticalShas : backgroundShas).push(o.sha256)
  }
  return {
    manifest,
    wasmById,
    assetByPath,
    objectsBySha: objects,
    criticalShas,
    backgroundShas,
    shaToLogicalPaths,
  }
}
