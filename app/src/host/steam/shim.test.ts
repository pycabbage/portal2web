import { describe, expect, it } from "vitest"
import { WasmMemory, allocCString, createBumpAllocator } from "../sdl/memory.ts"
import { SteamShim } from "./shim.ts"

describe("Steam shim", () => {
  it("creates interfaces and dispatches UserStats calls", () => {
    const memory = new WasmMemory(new WebAssembly.Memory({ initial: 2 }))
    const allocator = createBumpAllocator(memory, 4096, 96 * 1024)
    const shim = new SteamShim({ memory, allocator })
    function str(s: string): number {
      return allocCString(memory, allocator, s)
    }
    const api = shim.imports
    const client = api.SteamInternal_CreateInterface(str("SteamClient020"))
    expect(shim.interfaces.lookup(Number(client))?.methodCount).toBe(37)
    shim.interfaces.registerSpec("SteamUserStats001", {
      methods: ["SetAchievement", "GetAchievement"],
    })
    const stats = Number(
      api.SteamInternal_FindOrCreateUserInterface(1, str("SteamUserStats001"))
    )
    const achievement = str("A")
    const out = allocator.alloc(4)
    expect([
      shim.interfaces.dispatch(stats, 0, [achievement]),
      shim.interfaces.dispatch(stats, 1, [achievement, out]),
      memory.u8(out),
    ]).toEqual([1, 1, 1])
  })
})
