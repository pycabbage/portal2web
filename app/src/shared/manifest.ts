import { Schema } from "effect"

/**
 * Manifest contract v1 between the lifter output (dist/) and the app.
 *
 * Logical paths are canonical POSIX-ish paths relative to the game asset root:
 * forward slashes, no leading slash, no "." / ".." segments. R2 keys are
 * relative object keys below ASSET_BASE_URL. Priority "critical" means "needed
 * to start the game"; everything else is background-fetched after boot.
 */
export const MANIFEST_SCHEMA_VERSION = 1

const Sha256Hex = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))

const RelativeKey = Schema.String.check(
  Schema.isPattern(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._~!$&'()*+,;=:@%/-]+$/)
)

const LogicalPath = Schema.String.check(
  Schema.isPattern(/^(?!\/)(?!.*(?:^|\/)\.{1,2}(?:\/|$))[^\\]+$/)
)

const Priority = Schema.Literals(["critical", "background"])

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** Shared-memory data initialization mode for a wasm module (CP2 / design 11 §3.2). */
export const WasmDataInitSchema = Schema.Literals(["active", "host-image-once", "passive-once"])

const TdataHex = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{2})*$/))

/**
 * Optional fixed per-module TLS layout (lifter meta.tls). moduleId is the
 * runtime TLS module index (0-based; runtime-threads indexes tls_tpoff[moduleId]).
 * tdata is a lowercase hex string; tdataSize defaults to tdata bytes / 2.
 */
export const TlsModuleSchema = Schema.Struct({
  moduleId: NonNegativeInt,
  tpOffset: Schema.Int,
  tdata: Schema.optionalKey(TdataHex),
  tdataSize: Schema.optionalKey(NonNegativeInt),
  tbssSize: Schema.optionalKey(NonNegativeInt),
  align: Schema.optionalKey(NonNegativeInt),
})

/**
 * Optional memory image for DataInitMode::HostImageOnce. The host fetches the
 * blob through AssetFS, verifies size + SHA-256 and writes it into the single
 * shared memory once before any Worker instantiates the module.
 */
export const WasmMemoryImageSchema = Schema.Struct({
  key: RelativeKey,
  size: NonNegativeInt,
  sha256: Sha256Hex,
  priority: Priority,
  offset: Schema.optionalKey(NonNegativeInt),
})

export const WasmModuleSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  key: RelativeKey,
  size: NonNegativeInt,
  sha256: Sha256Hex,
  priority: Priority,
  abi: Schema.NonEmptyString,
  imports: Schema.optionalKey(Schema.Array(Schema.String)),
  /** "runtime" marks runtime-threads.wasm; default is a lifted target module. */
  role: Schema.optionalKey(Schema.Literals(["runtime", "lifted"])),
  /** Shared linear memory minimum/maximum pages declared to the lifter. */
  initialPages: Schema.optionalKey(NonNegativeInt),
  maxPages: Schema.optionalKey(NonNegativeInt),
  /** Defaults to "active" when omitted (legacy non-shared manifests). */
  dataInit: Schema.optionalKey(WasmDataInitSchema),
  /** Atomic init-flag address for dataInit="passive-once" (4-byte aligned). */
  initFlagAddr: Schema.optionalKey(NonNegativeInt),
  /** Fixed TLS module layout for runtime thread-local storage allocation. */
  tls: Schema.optionalKey(TlsModuleSchema),
  memoryImage: Schema.optionalKey(WasmMemoryImageSchema),
  /** Optional boot exports; defaults are run/__init_memory_once/none. */
  entryExport: Schema.optionalKey(Schema.NonEmptyString),
  ctorsExport: Schema.optionalKey(Schema.NonEmptyString),
  memoryInitExport: Schema.optionalKey(Schema.NonEmptyString),
})

export const AssetEntrySchema = Schema.Struct({
  logicalPath: LogicalPath,
  key: RelativeKey,
  size: NonNegativeInt,
  sha256: Sha256Hex,
  priority: Priority,
})

export const AssetManifestSchema = Schema.Struct({
  schemaVersion: Schema.Literal(MANIFEST_SCHEMA_VERSION),
  release: Schema.NonEmptyString,
  wasm: Schema.Array(WasmModuleSchema),
  assets: Schema.Array(AssetEntrySchema),
})

export type ManifestPriority = "critical" | "background"
export type WasmDataInitMode = typeof WasmDataInitSchema.Type
export type WasmTlsModuleEntry = typeof TlsModuleSchema.Type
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

const decodeManifest = Schema.decodeUnknownSync(AssetManifestSchema)

/** Canonicalize a game-side path for manifest lookup (case-insensitive, slash-normalized). */
export function normalizeLogicalPath(input: string): string {
  let path = input.replaceAll("\\", "/")
  // Strip a Windows-style drive prefix if a shim passes one through.
  path = path.replace(/^[A-Za-z]:\//, "")
  path = path.replace(/^\/+/, "")
  const parts: Array<string> = []
  for (const part of path.split("/")) {
    if (part === "" || part === ".") {
      continue
    }
    if (part === "..") {
      parts.pop()
      continue
    }
    parts.push(part)
  }
  return parts.join("/").toLowerCase()
}

export function parseManifest(input: unknown): AssetManifest {
  let decoded: AssetManifest
  try {
    decoded = decodeManifest(input)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new ManifestValidationError(`invalid manifest: ${message}`, [message])
  }
  const issues: Array<string> = []
  const seenPaths = new Map<string, string>()
  const seenWasmIds = new Set<string>()
  const shaSizes = new Map<string, number>()

  const seenTlsModuleIds = new Map<number, string>()
  const noteObjectSize = (sha256: string, size: number): void => {
    const knownSize = shaSizes.get(sha256)
    if (knownSize !== undefined && knownSize !== size) {
      issues.push(`conflicting size for sha256 ${sha256}`)
    }
    shaSizes.set(sha256, size)
  }

  for (const wasm of decoded.wasm) {
    if (seenWasmIds.has(wasm.id)) {
      issues.push(`duplicate wasm id: ${wasm.id}`)
    }
    seenWasmIds.add(wasm.id)
    noteObjectSize(wasm.sha256, wasm.size)
    if (wasm.initialPages !== undefined && wasm.initialPages <= 0) {
      issues.push(`wasm ${wasm.id}: initialPages must be > 0`)
    }
    if (wasm.maxPages !== undefined) {
      if (wasm.maxPages <= 0 || wasm.maxPages > 65_536) {
        issues.push(`wasm ${wasm.id}: maxPages must be in 1..65536`)
      }
    }
    if (
      wasm.initialPages !== undefined &&
      wasm.maxPages !== undefined &&
      wasm.initialPages > wasm.maxPages
    ) {
      issues.push(`wasm ${wasm.id}: initialPages exceeds maxPages`)
    }
    if (wasm.dataInit === "passive-once") {
      if (wasm.initFlagAddr === undefined) {
        issues.push(`wasm ${wasm.id}: passive-once requires initFlagAddr`)
      } else if (wasm.initFlagAddr % 4 !== 0) {
        issues.push(`wasm ${wasm.id}: initFlagAddr must be 4-byte aligned`)
      }
    } else if (wasm.initFlagAddr !== undefined) {
      issues.push(`wasm ${wasm.id}: initFlagAddr requires passive-once dataInit`)
    }
    if (wasm.memoryImage !== undefined) {
      if (wasm.dataInit !== "host-image-once") {
        issues.push(`wasm ${wasm.id}: memoryImage requires host-image-once dataInit`)
      }
      noteObjectSize(wasm.memoryImage.sha256, wasm.memoryImage.size)
    }
    if (wasm.tls !== undefined) {
      const tls = wasm.tls
      const duplicate = seenTlsModuleIds.get(tls.moduleId)
      if (duplicate !== undefined) {
        issues.push(`duplicate TLS moduleId ${tls.moduleId}: ${wasm.id} vs ${duplicate}`)
      }
      seenTlsModuleIds.set(tls.moduleId, wasm.id)
      if (tls.tpOffset > 0) {
        issues.push(`wasm ${wasm.id}: tls.tpOffset must be <= 0`)
      }
      if (tls.align !== undefined) {
        if (tls.align <= 0 || tls.align > 64 || (tls.align & (tls.align - 1)) !== 0) {
          issues.push(`wasm ${wasm.id}: tls.align must be a power of two in 1..64`)
        }
      }
      const tdataBytes = (tls.tdata?.length ?? 0) / 2
      if (tls.tdataSize !== undefined && tls.tdataSize !== tdataBytes) {
        issues.push(`wasm ${wasm.id}: tls.tdataSize does not match tdata hex length`)
      }
    }
  }
  const tlsModuleIds = [...seenTlsModuleIds.keys()].sort((a, b) => a - b)
  for (let index = 0; index < tlsModuleIds.length; index += 1) {
    if (tlsModuleIds[index] !== index) {
      issues.push(
        `tls.moduleId values must be contiguous 0..${tlsModuleIds.length - 1} (got ${tlsModuleIds.join(",")})`
      )
      break
    }
  }

  for (const asset of decoded.assets) {
    const normalized = normalizeLogicalPath(asset.logicalPath)
    if (normalized === "") {
      issues.push("logicalPath resolves to an empty path")
    }
    const duplicate = seenPaths.get(normalized)
    if (duplicate !== undefined) {
      issues.push(`duplicate logicalPath (case-insensitive): ${asset.logicalPath} vs ${duplicate}`)
    }
    seenPaths.set(normalized, asset.logicalPath)
    const knownSize = shaSizes.get(asset.sha256)
    if (knownSize !== undefined && knownSize !== asset.size) {
      issues.push(`conflicting size for sha256 ${asset.sha256}`)
    }
    noteObjectSize(asset.sha256, asset.size)
  }

  if (issues.length > 0) {
    throw new ManifestValidationError(`invalid manifest: ${issues[0]}`, issues)
  }
  return decoded
}

export function parseManifestJson(text: string): AssetManifest {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    throw new ManifestValidationError(`manifest is not valid JSON: ${String(error)}`)
  }
  return parseManifest(value)
}

export function buildManifestIndex(manifest: AssetManifest): ManifestIndex {
  const wasmById = new Map<string, WasmModuleEntry>()
  const assetByPath = new Map<string, AssetEntry>()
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
  const shaToLogicalPaths = new Map<string, Array<string>>()

  const objectFor = (sha256: string, size: number, key: string, priority: ManifestPriority) => {
    const existing = objects.get(sha256)
    if (existing) {
      if (priority === "critical") {
        existing.priority = "critical"
      }
      return existing
    }
    const created = {
      sha256,
      size,
      key,
      priority,
      logicalPaths: [],
      wasmIds: [],
      memoryImageIds: [],
    }
    objects.set(sha256, created)
    return created
  }

  for (const wasm of manifest.wasm) {
    wasmById.set(wasm.id, wasm)
    const obj = objectFor(wasm.sha256, wasm.size, wasm.key, wasm.priority)
    obj.wasmIds.push(wasm.id)
    if (wasm.memoryImage) {
      const imageObj = objectFor(
        wasm.memoryImage.sha256,
        wasm.memoryImage.size,
        wasm.memoryImage.key,
        wasm.memoryImage.priority
      )
      imageObj.memoryImageIds.push(wasm.id)
    }
  }

  for (const asset of manifest.assets) {
    assetByPath.set(normalizeLogicalPath(asset.logicalPath), asset)
    const obj = objectFor(asset.sha256, asset.size, asset.key, asset.priority)
    obj.logicalPaths.push(asset.logicalPath)
    const paths = shaToLogicalPaths.get(asset.sha256) ?? []
    paths.push(asset.logicalPath)
    shaToLogicalPaths.set(asset.sha256, paths)
  }

  const criticalShas: Array<string> = []
  const backgroundShas: Array<string> = []
  for (const obj of objects.values()) {
    if (obj.priority === "critical") {
      criticalShas.push(obj.sha256)
    } else {
      backgroundShas.push(obj.sha256)
    }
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

export function assetEntryToDownloadObject(entry: WasmModuleEntry | AssetEntry): ManifestObject {
  return {
    sha256: entry.sha256,
    size: entry.size,
    key: entry.key,
    priority: entry.priority,
    logicalPaths: [],
    wasmIds: [],
    memoryImageIds: [],
  }
}
