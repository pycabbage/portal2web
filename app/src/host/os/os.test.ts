import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { createBumpAllocator } from "../sdl/memory.ts"
import { bootWasmFromManifest } from "../../runtime/wasm-boot.ts"
import {
  callShim,
  imageMeta,
  makeHostCtx,
  makeManifest,
  makeSource,
  wasmMeta,
} from "../../runtime/test-utils.ts"
import { createHostOsImports, createHostOsProvider } from "./index.ts"

describe("host os provider", () => {
  it("handles AssetFS fds, heap, mmap, env, dl, format, qsort, math", () => {
    const mem = new WebAssembly.Memory({ initial: 4, maximum: 8, shared: true })
    const ctx = makeHostCtx(mem)
    const data = new Uint8Array([1, 2, 3, 4, 5])
    const { imports } = createHostOsProvider({
      allocator: createBumpAllocator(ctx.view, 0x40_00, 0x2_00_00),
      fs: {
        readFileSync: (p, o = 0, n) => {
          if (p !== "portal2/maps/a.bsp") {
            throw new Error(p)
          }
          return data.slice(o, n === undefined ? undefined : o + n)
        },
      },
      env: { GAME: "portal2" },
      resolveSymbol: (n) => (n === "CreateInterface" ? 0x12_34 : 0),
      invokeCdecl: (_f, a) => ctx.view.i32(a[0] ?? 0) - ctx.view.i32(a[1] ?? 0),
    })
    function put(p: number, s: string): number {
      ctx.view.bytes.set(new TextEncoder().encode(`${s}\0`), p)
      return p
    }
    function call(name: string, ...args: Array<number>): number {
      return callShim(imports, ctx, 0x1_00, name, ...args)
    }
    const fd = call("open", put(0x3_00, "C:/Portal 2/portal2/maps/a.bsp"), 0)
    expect(call("read", fd, 0x8_00, 2)).toBe(2)
    expect(
      call("fopen", put(0x3_60, "portal2/maps/a.bsp"), put(0x3_a0, "r"))
    ).not.toBe(0)
    const f = put(0x4_20, "%s:%d:%x")
    expect(call("snprintf", 0x5_00, 16, f, put(0x4_30, "ab"), 7, 255)).toBe(7)
    const [inp, sf] = [put(0x4_60, "42 hi"), put(0x4_70, "%d %s")]
    expect(call("sscanf", inp, sf, 0x6_00, 0x6_20)).toBe(2)
  })
})

const root = fileURLToPath(new URL("../../../../", import.meta.url))
const rtPath = `${root}runtime/threads/build/runtime-threads.wasm`
const t0Path = `${root}dist/fixtures/libtier0-tls-host.wasm`

describe.skipIf(!existsSync(rtPath) || !existsSync(t0Path))(
  "host os lifted boot",
  () => {
    it("boots libtier0 fixture without unresolved imports", async () => {
      const rt = new Uint8Array(readFileSync(rtPath))
      const t0 = new Uint8Array(readFileSync(t0Path))
      const img = new Uint8Array(
        readFileSync(`${root}dist/fixtures/libtier0-host.mem`)
      )
      const src = makeSource()
      src.putWasm("runtime-threads", rt)
      src.putWasm("t0", t0)
      src.putImage("t0", img)
      const manifest = makeManifest("os", [
        await wasmMeta("runtime-threads", rt, "runtime"),
        {
          ...(await wasmMeta("t0", t0)),
          dataInit: "host-image-once",
          tls: { moduleId: 0, tpOffset: -32, tbssSize: 20, align: 4 },
          memoryImage: await imageMeta("t0", img, 0),
        },
      ])
      const res = await bootWasmFromManifest({
        manifest,
        assetFS: src,
        poolSize: 0,
        stackSize: 65_536,
        serviceStackSize: 16_384,
        hostImportFactory: ({ allocator }) => ({
          hostFunctions: createHostOsImports({ allocator }),
        }),
      })
      expect(res.unresolvedImports).toEqual([])
    })
  }
)
