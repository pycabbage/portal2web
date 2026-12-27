import type { AssetManifest } from "../shared/manifest.ts"
import { KEY_VALUES_BYTES, TCB_SIZE } from "./abi.ts"

export interface TlsModuleSpec {
  readonly tdata?: Uint8Array
  readonly tdataSize?: number
  readonly tbssSize?: number
  readonly align?: number
  /** Optional metadata from the manifest; used for consistency checks. */
  readonly moduleId?: number
  readonly tpOffset?: number
}

export interface TlsModuleLayout {
  readonly index: number
  readonly align: number
  readonly tdataSize: number
  readonly tbssSize: number
  /** Negative offset from the thread pointer (i386 variant II TPOFF). */
  readonly tpoff: number
}

export interface TlsLayout {
  readonly modules: ReadonlyArray<TlsModuleLayout>
  readonly totalModulesBytes: number
  readonly slotStride: number
  readonly slotAlign: number
}

const alignUp = (value: number, align: number): number => Math.ceil(value / align) * align

export function normalizeTlsAlign(align: number | undefined): number {
  const raw = align ?? 16
  if (!Number.isInteger(raw) || raw <= 0) {
    throw new Error(`invalid TLS alignment: ${String(align)}`)
  }
  // Match runtime_threads.c normalized_tls_align(): clamp to [16, 64].
  const value = raw < 16 ? 16 : raw > 64 ? 64 : raw
  if ((value & (value - 1)) !== 0) {
    throw new Error(`TLS alignment must be a power of two: ${raw}`)
  }
  return value
}

/**
 * Compute the fixed i386 variant II TLS layout used by the runtime:
 *   [module N ... module 1][TCB][key values]
 * with tp pointing at the TCB and each module addressed by a negative TPOFF.
 * Must match the validation in runtime/threads/src/runtime_threads.c.
 */
export function computeTlsLayout(specs: ReadonlyArray<TlsModuleSpec>, slotAlign = 64): TlsLayout {
  const modules: Array<TlsModuleLayout> = []
  let cursor = 0
  for (let index = specs.length - 1; index >= 0; index -= 1) {
    const spec = specs[index]
    if (!spec) {
      continue
    }
    const align = normalizeTlsAlign(spec.align)
    const tdataSize = spec.tdataSize ?? spec.tdata?.byteLength ?? 0
    const tbssSize = spec.tbssSize ?? 0
    if (tdataSize < 0 || tbssSize < 0) {
      throw new Error("TLS sizes must be non-negative")
    }
    cursor = alignUp(cursor + tdataSize + tbssSize, align)
    modules[index] = { index, align, tdataSize, tbssSize, tpoff: -cursor }
  }
  const totalModulesBytes = alignUp(cursor, slotAlign)
  const slotStride = alignUp(totalModulesBytes + TCB_SIZE + KEY_VALUES_BYTES, slotAlign)
  return { modules, totalModulesBytes, slotStride, slotAlign }
}

function decodeHexBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/.test(hex)) {
    throw new Error("tls.tdata must be an even-length lowercase hex string")
  }
  const bytes = new Uint8Array(hex.length / 2)
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16)
  }
  return bytes
}

/**
 * Build the fixed TLS layout passed to runtime-threads from manifest v1
 * per-module `tls` entries. The computed variant-II TPOFF must match the
 * tp_offset baked into the lifted wasm relocations.
 */
export function tlsModulesFromManifest(manifest: AssetManifest): ReadonlyArray<TlsModuleSpec> {
  const withTls = manifest.wasm.filter((entry) => entry.tls !== undefined)
  if (withTls.length === 0) {
    return []
  }
  const indexed: Array<TlsModuleSpec | undefined> = []
  for (const entry of withTls) {
    const tls = entry.tls
    if (!tls) {
      continue
    }
    if (tls.moduleId >= withTls.length) {
      throw new Error(
        `wasm ${entry.id}: tls.moduleId ${tls.moduleId} out of range for ${withTls.length} TLS modules`
      )
    }
    if (indexed[tls.moduleId] !== undefined) {
      throw new Error(`duplicate tls.moduleId ${tls.moduleId}`)
    }
    const tdata = decodeHexBytes(tls.tdata ?? "")
    const tdataSize = tls.tdataSize ?? tdata.byteLength
    if (tdataSize !== tdata.byteLength) {
      throw new Error(`wasm ${entry.id}: tls.tdataSize does not match tdata hex length`)
    }
    indexed[tls.moduleId] = {
      tdata,
      tdataSize,
      tbssSize: tls.tbssSize ?? 0,
      align: tls.align,
      moduleId: tls.moduleId,
      tpOffset: tls.tpOffset,
    }
  }
  const specs: Array<TlsModuleSpec> = []
  for (let index = 0; index < withTls.length; index += 1) {
    const spec = indexed[index]
    if (spec === undefined) {
      throw new Error(`manifest tls.moduleId values must cover 0..${withTls.length - 1}`)
    }
    specs.push(spec)
  }
  const layout = computeTlsLayout(specs)
  for (const entry of withTls) {
    const tls = entry.tls
    if (!tls) {
      continue
    }
    const computed = layout.modules[tls.moduleId]?.tpoff
    if (computed !== tls.tpOffset) {
      throw new Error(
        `wasm ${entry.id}: manifest tls.tpOffset ${tls.tpOffset} does not match computed variant-II TPOFF ${computed} (check tdata/tbss/align/moduleId)`
      )
    }
  }
  return specs
}
