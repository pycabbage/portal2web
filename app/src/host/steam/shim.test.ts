import { describe, expect, it } from "vitest"
import { WasmMemory, allocCString, createBumpAllocator } from "../sdl/memory.ts"
import { SteamShim } from "./shim.ts"

function num(v: number | void): number {
  return typeof v === "number" ? v : 0
}

describe("SteamShim", () => {
  it("exports 25 symbols, ISteam* vtables and UserStats", () => {
    const memory = new WasmMemory(new WebAssembly.Memory({ initial: 2 }))
    const alloc = createBumpAllocator(memory, 4096, 96 * 1024)
    const shim = new SteamShim({
      memory,
      allocator: alloc,
      resolveTrampoline: (_v, i) => 0x80_00_00 + i,
    })
    function str(s: string): number {
      return allocCString(memory, alloc, s)
    }
    const imp = shim.imports
    expect(Object.keys(imp)).toHaveLength(25)
    const cPtr = num(imp.SteamInternal_CreateInterface(str("SteamClient020")))
    expect([
      imp.SteamAPI_InitSafe(),
      imp.SteamAPI_RestartAppIfNecessary(620),
      imp.SteamAPI_GetHSteamPipe(),
      imp.SteamGameServer_GetHSteamPipe(),
      imp.SteamInternal_ContextInit(0),
      memory.readCString(num(imp.SteamAPI_GetSteamInstallPath())),
      shim.interfaces.lookup(cPtr)?.methodCount,
      imp.SteamInternal_CreateInterface(str("NotSteam")),
    ]).toEqual([1, 0, 1, 2, shim.contextPtr, "/portal2web", 37, 0])

    shim.interfaces.registerSpec("SteamUserStats001", {
      methods: "SetAchievement GetAchievement SetStat GetStat".split(" "),
    })
    const sp = num(
      imp.SteamInternal_FindOrCreateUserInterface(1, str("SteamUserStats001"))
    )
    const [ach, stat, out] = [str("A"), str("S"), alloc.alloc(4)]
    expect([
      shim.interfaces.dispatch(sp, 0, [ach]),
      shim.interfaces.dispatch(sp, 1, [ach, out]),
      memory.u8(out),
      shim.interfaces.dispatch(sp, 2, [stat, 42]),
      shim.interfaces.dispatch(sp, 3, [stat, out]),
      memory.i32(out),
    ]).toEqual([1, 1, 1, 1, 1, 42])
  })
})
