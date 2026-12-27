import { sha256Hex } from "../shared/sha256.ts"
import { parseManifest } from "../shared/manifest.ts"
import { WasmMemory } from "../host/sdl/memory.ts"
import type { HostCdeclFunction, HostImportContext } from "./wasm-imports.ts"
import type { WasmAssetSource } from "./wasm-loader.ts"

const enc = new TextEncoder()

export function uleb(v: number): Array<number> {
  let n = v >>> 0
  const out: Array<number> = []
  do {
    const b = n & 0x7f
    n >>>= 7
    out.push(n ? b | 0x80 : b)
  } while (n)
  return out
}

export function sleb(v: number): Array<number> {
  let n = v | 0
  const out: Array<number> = []
  for (;;) {
    const b = n & 0x7f
    n >>= 7
    const done = (n === 0 && !(b & 0x40)) || (n === -1 && Boolean(b & 0x40))
    out.push(done ? b : b | 0x80)
    if (done) {
      return out
    }
  }
}

function wName(s: string): Array<number> {
  const b = [...enc.encode(s)]
  return [...uleb(b.length), ...b]
}
function wSec(id: number, items: ReadonlyArray<Array<number>>): Array<number> {
  const p = [...uleb(items.length), ...items.flat()]
  return [id, ...uleb(p.length), ...p]
}

export function buildWasm(spec: {
  readonly minPages?: number
  readonly maxPages?: number
  readonly imports?: ReadonlyArray<string>
  readonly globals?: ReadonlyArray<string>
  readonly fns: ReadonlyArray<
    readonly [string, number, number, ReadonlyArray<number>]
  >
}): Uint8Array {
  const keys = new Map<string, number>()
  const types: Array<Array<number>> = []
  function typeFor(p: number, r: number): number {
    const k = `${p}:${r}`
    const hit = keys.get(k)
    if (hit !== undefined) {
      return hit
    }
    const idx = types.length
    keys.set(k, idx)
    types.push([
      0x60,
      ...uleb(p),
      ...Array.from({ length: p }, () => 0x7f),
      ...uleb(r),
      ...Array.from({ length: r }, () => 0x7f),
    ])
    return idx
  }
  typeFor(1, 1)
  const imps: Array<Array<number>> = [
    [
      ...wName("env"),
      ...wName("memory"),
      2,
      3,
      ...uleb(spec.minPages ?? 1),
      ...uleb(spec.maxPages ?? 65_536),
    ],
    ...(spec.imports ?? []).map((n) => [
      ...wName("env"),
      ...wName(n),
      0,
      ...uleb(typeFor(1, 1)),
    ]),
  ]
  const globals = spec.globals ?? []
  const impN = (spec.imports ?? []).length
  const fnTypes = spec.fns.map(([, p, r]) => typeFor(p, r))
  const chunks = [
    wSec(1, types),
    wSec(2, imps),
    wSec(
      3,
      fnTypes.map((i) => [...uleb(i)])
    ),
    ...(globals.length
      ? [
          wSec(
            6,
            globals.map(() => [0x7f, 1, 0x41, 0, 0x0b])
          ),
        ]
      : []),
    wSec(7, [
      ...spec.fns.map(([n], i) => [...wName(n), 0, ...uleb(impN + i)]),
      ...globals.map((g, i) => [...wName(g), 3, ...uleb(i)]),
    ]),
    wSec(
      10,
      spec.fns.map(([, , , body]) => {
        const b = [0, ...body, 0x0b]
        return [...uleb(b.length), ...b]
      })
    ),
  ]
  return new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...chunks.flat()])
}

export function i32(v: number): Array<number> {
  return [0x41, ...sleb(v)]
}
export function load32(a: number): Array<number> {
  return [...i32(a), 0x28, 2, 0]
}
export function store32(a: number, v: Array<number>): Array<number> {
  return [...i32(a), ...v, 0x36, 2, 0]
}
export function cdecl(
  frame: number,
  idx: number,
  args: ReadonlyArray<Array<number>>
): Array<number> {
  return [
    ...store32(frame, i32(0)),
    ...args.flatMap((v, i) => store32(frame + 4 + i * 4, v)),
    ...i32(frame),
    0x10,
    ...uleb(idx),
  ]
}

export function buildRtWasm(min = 1, max = 65_536): Uint8Array {
  return buildWasm({
    minPages: min,
    maxPages: max,
    globals: ["esp", "eax", "__stack_pointer"],
    fns: [
      "p2w_runtime_init",
      "p2w_runtime_attach",
      "p2w_runtime_version",
      "p2w_thread_begin",
      "p2w_thread_finish",
    ].map((n) => [n, 1, 1, i32(n === "p2w_runtime_version" ? 1 : 0)] as const),
  })
}

export interface MutableAssetSource extends WasmAssetSource {
  putWasm(id: string, bytes: Uint8Array): void
  putImage(id: string, bytes: Uint8Array): void
}

function getSlice(
  m: Map<string, Uint8Array>,
  id: string,
  off: number,
  len?: number
): Uint8Array {
  const b = m.get(id)
  if (!b) {
    throw new Error(`missing asset ${id}`)
  }
  return b.slice(
    off,
    len === undefined ? b.byteLength : Math.min(off + len, b.byteLength)
  )
}

export function makeSource(): MutableAssetSource {
  const [wasm, imgs] = [
    new Map<string, Uint8Array>(),
    new Map<string, Uint8Array>(),
  ]
  return {
    putWasm: (id, b) => wasm.set(id, b),
    putImage: (id, b) => imgs.set(id, b),
    readWasmSync: (id, off = 0, len) => getSlice(wasm, id, off, len),
    wasmSize: (id) => getSlice(wasm, id, 0).byteLength,
    readMemoryImageSync: (id, off = 0, len) => getSlice(imgs, id, off, len),
    memoryImageSize: (id) => getSlice(imgs, id, 0).byteLength,
  }
}

export async function wasmMeta(
  id: string,
  data: Uint8Array,
  role: "runtime" | "lifted" = "lifted"
) {
  return {
    id,
    key: `wasm/${id}.wasm`,
    size: data.byteLength,
    sha256: await sha256Hex(data),
    priority: "critical" as const,
    abi: "wasm32",
    role,
  }
}

export async function imageMeta(id: string, data: Uint8Array, offset: number) {
  return {
    key: `wasm/${id}.mem`,
    size: data.byteLength,
    sha256: await sha256Hex(data),
    priority: "critical" as const,
    offset,
  }
}

export function makeManifest(release: string, wasm: ReadonlyArray<object>) {
  return parseManifest({ schemaVersion: 1, release, wasm, assets: [] })
}

export function makeHostCtx(
  memory: WebAssembly.Memory,
  clockNs: (clockId: number) => bigint = () => 0n
): HostImportContext {
  const view = new WasmMemory(memory)
  return {
    memory,
    view,
    readArg: (esp, i) => view.u32(esp + 4 + i * 4),
    readU32: (p) => view.u32(p),
    writeU32: (p, v) => view.setU32(p, v),
    readU64: (p) => BigInt(view.u32(p)) | (BigInt(view.u32(p + 4)) << 32n),
    writeU64: (p, v) => {
      view.setU32(p, Number(v & 0xff_ff_ff_ffn))
      view.setU32(p + 4, Number((v >> 32n) & 0xff_ff_ff_ffn))
    },
    clockNs,
  }
}

export function callShim(
  shims: Readonly<Record<string, HostCdeclFunction>>,
  ctx: HostImportContext,
  frame: number,
  name: string,
  ...args: Array<number>
): number {
  args.forEach((v, i) => ctx.writeU32(frame + 4 + i * 4, v))
  const res = shims[name]?.(frame, ctx)
  return typeof res === "number" ? res : 0
}

export const SMALL_BOOT = {
  maxThreads: 4,
  stackSize: 64 * 1024,
  serviceStackSize: 16 * 1024,
  userAreaSize: 4096,
} as const
