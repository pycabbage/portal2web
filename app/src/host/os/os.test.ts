import { describe, expect, it } from "vitest"
import { createBumpAllocator } from "../sdl/memory.ts"
import { callShim, makeHostCtx } from "../../runtime/test-utils.ts"
import { createHostOsProvider } from "./index.ts"

describe("host OS file bridge", () => {
  it("reads normalized AssetFS paths into wasm memory", () => {
    const ctx = makeHostCtx(
      new WebAssembly.Memory({ initial: 2, maximum: 4, shared: true })
    )
    const data = new Uint8Array([1, 2, 3, 4])
    const { imports } = createHostOsProvider({
      allocator: createBumpAllocator(ctx.view, 0x40_00, 0x2_00_00),
      fs: {
        readFileSync: (p) => {
          if (p !== "portal2/maps/a.bsp") {
            throw new Error(p)
          }
          return data
        },
      },
    })
    function put(p: number, s: string): number {
      ctx.view.bytes.set(new TextEncoder().encode(`${s}\0`), p)
      return p
    }
    function call(name: string, ...args: Array<number>): number {
      return callShim(imports, ctx, 0x1_00, name, ...args)
    }
    const fd = call("open", put(0x3_00, "C:/Portal 2/portal2/maps/a.bsp"), 0)
    expect([
      call("read", fd, 0x8_00, 3),
      ctx.view.bytes.slice(0x8_00, 0x8_03),
    ]).toEqual([3, new Uint8Array([1, 2, 3])])
  })
})
