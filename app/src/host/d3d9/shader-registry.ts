import {
  D3D9ShaderLibrary,
  rewriteVcsStageBindings,
  shaderKeyOf,
} from "./shader.ts"
import type { D3D9ShaderStageSource } from "./shader.ts"

export const VCS_SHADER_INDEX_LOGICAL_PATH = "p2w/shaders/vcs/index.vcsidx"
export const VCS_INDEX_FLAG_UNSUPPORTED = 1
const VCS_INDEX_FLAG_WARNINGS = 2
const HDR = 64
const ENT = 52
const MAX_WGSL = 64 * 1024 * 1024
const PROFILES = [
  "vs_1_1",
  "ps_1_1",
  "vs_2_0",
  "ps_2_0",
  "ps_2_b",
  "vs_3_0",
  "ps_3_0",
] as const
const utf8 = new TextDecoder("utf-8", { fatal: true })

export interface SyncAssetReader {
  readFileSync(
    logicalPath: string,
    offset?: number,
    length?: number
  ): Uint8Array
}

function hexDigest(k: string): Uint8Array | null {
  if (!/^[0-9a-fA-F]{64}$/.test(k)) {
    return null
  }
  const out = new Uint8Array(32)
  for (let i = 0; i < 32; i += 1) {
    out[i] = Number.parseInt(k.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

function cmp32(a: Uint8Array, ao: number, b: Uint8Array, bo: number): number {
  for (let i = 0; i < 32; i += 1) {
    const d = (a[ao + i] ?? 0) - (b[bo + i] ?? 0)
    if (d !== 0) {
      return d
    }
  }
  return 0
}

function extLen(bytes: Uint8Array, pos: { v: number }, base: number): number {
  let n = base
  if (n !== 15) {
    return n
  }
  for (;;) {
    if (pos.v >= bytes.byteLength) {
      throw new Error("LZ4 length truncated")
    }
    const extra = bytes[pos.v] ?? 0
    pos.v += 1
    n += extra
    if (extra !== 255) {
      return n
    }
  }
}

function decompressWgsl(bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength < 4) {
    throw new Error("WGSL entry truncated")
  }
  const rawLen = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(
    0,
    true
  )
  if (rawLen > MAX_WGSL) {
    throw new Error(`WGSL raw length ${rawLen} too large`)
  }
  const out = new Uint8Array(rawLen)
  const end = bytes.byteLength
  const pos = { v: 4 }
  let op = 0
  while (pos.v < end) {
    const tok = bytes[pos.v] ?? 0
    pos.v += 1
    const lit = extLen(bytes, pos, tok >>> 4)
    if (pos.v + lit > end || op + lit > rawLen) {
      throw new Error("LZ4 literal OOB")
    }
    out.set(bytes.subarray(pos.v, pos.v + lit), op)
    pos.v += lit
    op += lit
    if (pos.v === end) {
      break
    }
    if (pos.v + 2 > end) {
      throw new Error("LZ4 offset truncated")
    }
    const off = (bytes[pos.v] ?? 0) | ((bytes[pos.v + 1] ?? 0) << 8)
    pos.v += 2
    if (off === 0 || off > op) {
      throw new Error(`LZ4 bad offset ${off}`)
    }
    const mlen = extLen(bytes, pos, tok & 0x0f) + 4
    if (op + mlen > rawLen) {
      throw new Error("LZ4 match OOB")
    }
    for (let i = 0; i < mlen; i += 1) {
      out[op + i] = out[op - off + i] ?? 0
    }
    op += mlen
  }
  if (op !== rawLen) {
    throw new Error(`LZ4 size mismatch: ${op} != ${rawLen}`)
  }
  return out
}

function readStr(bytes: Uint8Array, pos: { v: number }, limit: number): string {
  if (pos.v + 2 > limit) {
    throw new Error("index string truncated")
  }
  const n = (bytes[pos.v] ?? 0) | ((bytes[pos.v + 1] ?? 0) << 8)
  pos.v += 2
  if (pos.v + n > limit) {
    throw new Error("index string OOB")
  }
  const s = utf8.decode(bytes.subarray(pos.v, pos.v + n))
  pos.v += n
  return s
}

class ParsedVcsIndex {
  readonly bytes: Uint8Array
  readonly view: DataView
  readonly entryCount: number
  readonly entriesOff: number
  readonly sources: ReadonlyArray<string>
  readonly packs: ReadonlyArray<{
    readonly path: string
    readonly size: number
  }>

  constructor(bytes: Uint8Array) {
    this.bytes = bytes
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    this.view = v
    if (
      bytes.byteLength < HDR ||
      utf8.decode(bytes.subarray(0, 8)) !== "P2WVCIDX" ||
      v.getUint32(8, true) !== 1 ||
      v.getUint32(12, true) !== HDR
    ) {
      throw new Error("invalid vcs index header")
    }
    const [eCnt, pCnt, sCnt, sOff, pOff, eOff, total] = [
      v.getUint32(20, true),
      v.getUint32(24, true),
      v.getUint32(28, true),
      v.getUint32(32, true),
      v.getUint32(36, true),
      v.getUint32(40, true),
      v.getUint32(44, true),
    ]
    if (
      total !== bytes.byteLength ||
      sOff < HDR ||
      pOff < sOff ||
      eOff < pOff ||
      eOff + eCnt * ENT !== total
    ) {
      throw new Error("index layout mismatch")
    }
    const cur = { v: sOff }
    const sources: Array<string> = []
    for (let i = 0; i < sCnt; i += 1) {
      sources.push(readStr(bytes, cur, pOff))
    }
    if (cur.v !== pOff) {
      throw new Error("source table mismatch")
    }
    const packs: Array<{ path: string; size: number }> = []
    for (let i = 0; i < pCnt; i += 1) {
      const path = readStr(bytes, cur, eOff)
      if (!path || cur.v + 4 > eOff) {
        throw new Error("bad pack entry")
      }
      packs.push({ path, size: v.getUint32(cur.v, true) })
      cur.v += 4
    }
    if (cur.v !== eOff) {
      throw new Error("pack table mismatch")
    }
    for (let i = 0; i < eCnt; i += 1) {
      const o = eOff + i * ENT
      const pk = packs[v.getUint32(o + 40, true)]
      if (
        (i > 0 && cmp32(bytes, o - ENT, bytes, o) >= 0) ||
        (bytes[o + 48] ?? 0) > 1 ||
        (bytes[o + 49] ?? 0) >= PROFILES.length ||
        v.getUint32(o + 44, true) >= sources.length ||
        !pk ||
        v.getUint32(o + 32, true) + v.getUint32(o + 36, true) > pk.size
      ) {
        throw new Error(`invalid index entry ${i}`)
      }
    }
    this.entryCount = eCnt
    this.entriesOff = eOff
    this.sources = sources
    this.packs = packs
  }

  find(digest: Uint8Array): number {
    let [lo, hi] = [0, this.entryCount - 1]
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1
      const c = cmp32(digest, 0, this.bytes, this.entriesOff + mid * ENT)
      if (c === 0) {
        return mid
      }
      if (c < 0) {
        hi = mid - 1
      } else {
        lo = mid + 1
      }
    }
    return -1
  }
}

export class D3D9VcsShaderProvider {
  private readonly reader?: SyncAssetReader
  private readonly indexPath: string
  private readonly allowUnsupported: boolean
  private readonly rawIndex?: Uint8Array
  private index: ParsedVcsIndex | null = null
  private attempted = false
  private readonly cache = {
    vertex: new Map<string, D3D9ShaderStageSource>(),
    pixel: new Map<string, D3D9ShaderStageSource>(),
  }
  private readonly diag = {
    lookups: 0,
    cacheHits: 0,
    resolved: 0,
    missing: 0,
    stageMismatch: 0,
    unsupported: 0,
    warnings: 0,
    packErrors: 0,
    invalidIndex: 0,
  }
  private lastError: string | null = null

  constructor(opts: {
    readonly reader?: SyncAssetReader
    readonly indexBytes?: Uint8Array
    readonly indexLogicalPath?: string
    readonly allowUnsupported?: boolean
  }) {
    if (!opts.reader && !opts.indexBytes) {
      throw new Error("D3D9VcsShaderProvider requires reader or indexBytes")
    }
    this.reader = opts.reader
    this.rawIndex = opts.indexBytes
    this.indexPath = opts.indexLogicalPath ?? VCS_SHADER_INDEX_LOGICAL_PATH
    this.allowUnsupported = opts.allowUnsupported === true
  }

  get diagnostics() {
    return {
      ...this.diag,
      lastError: this.lastError,
      indexLoaded: this.index !== null,
      indexEntries: this.index?.entryCount ?? 0,
    }
  }

  preload(): boolean {
    if (this.index || this.attempted) {
      return this.index !== null
    }
    this.attempted = true
    try {
      const b = this.rawIndex ?? this.reader?.readFileSync(this.indexPath)
      if (!b) {
        throw new Error("no reader for shader index")
      }
      this.index = new ParsedVcsIndex(b)
      return true
    } catch (error) {
      this.diag.invalidIndex += 1
      this.lastError = error instanceof Error ? error.message : String(error)
      return false
    }
  }

  resolveVertexShader(
    k: string,
    bc?: Uint8Array
  ): D3D9ShaderStageSource | null {
    return this.resolveStage("vertex", k, bc)
  }

  resolvePixelShader(k: string, bc?: Uint8Array): D3D9ShaderStageSource | null {
    return this.resolveStage("pixel", k, bc)
  }

  private resolveStage(
    stage: "vertex" | "pixel",
    k: string,
    bc?: Uint8Array
  ): D3D9ShaderStageSource | null {
    this.diag.lookups += 1
    const key = k || (bc ? shaderKeyOf(bc) : "")
    const hit = this.cache[stage].get(key)
    if (hit) {
      this.diag.cacheHits += 1
      return hit
    }
    if (!this.preload() || !this.index) {
      return null
    }
    const dig = hexDigest(key)
    const idx = dig ? this.index.find(dig) : -1
    if (idx < 0) {
      this.diag.missing += 1
      return null
    }
    const o = this.index.entriesOff + idx * ENT
    const v = this.index.view
    const [off, len, pid, sid] = [
      v.getUint32(o + 32, true),
      v.getUint32(o + 36, true),
      v.getUint32(o + 40, true),
      v.getUint32(o + 44, true),
    ]
    const sc = this.index.bytes[o + 48] ?? 0
    const pc = this.index.bytes[o + 49] ?? 0
    const fl = v.getUint16(o + 50, true)
    if (sc !== (stage === "vertex" ? 0 : 1)) {
      this.diag.stageMismatch += 1
      return null
    }
    if (fl & VCS_INDEX_FLAG_UNSUPPORTED) {
      this.diag.unsupported += 1
      if (!this.allowUnsupported) {
        this.lastError = `shader ${key.slice(0, 12)} unsupported`
        return null
      }
    }
    if (fl & VCS_INDEX_FLAG_WARNINGS) {
      this.diag.warnings += 1
    }
    const pack = this.index.packs[pid]
    if (!pack || off + len > pack.size) {
      this.diag.packErrors += 1
      this.lastError = `pack ${pid} range OOB`
      return null
    }
    try {
      const comp = this.reader?.readFileSync(pack.path, off, len)
      if (!comp || comp.byteLength !== len) {
        throw new Error("short/missing pack read")
      }
      const res = rewriteVcsStageBindings(stage, {
        wgsl: utf8.decode(decompressWgsl(comp)),
        entryPoint: "main",
        label: `vcs:${stage}:${PROFILES[pc] ?? "unknown"}:${this.index.sources[sid] ?? "unknown"}`,
      })
      this.cache[stage].set(key, res)
      this.diag.resolved += 1
      return res
    } catch (error) {
      this.diag.packErrors += 1
      this.lastError = error instanceof Error ? error.message : String(error)
      return null
    }
  }

  createShaderLibrary(): D3D9ShaderLibrary {
    return new D3D9ShaderLibrary({
      resolveVertexShader: (k, b) => this.resolveVertexShader(k, b),
      resolvePixelShader: (k, b) => this.resolvePixelShader(k, b),
    })
  }
}
