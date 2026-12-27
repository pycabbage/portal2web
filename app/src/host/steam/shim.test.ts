import { describe, expect, it } from "vitest"
import { WasmMemory, createBumpAllocator } from "../sdl/memory.ts"
import { STEAM_SYMBOLS, SteamShim } from "./shim.ts"
import { MemorySteamBackend, SteamLocalStore } from "./store.ts"

const num = (value: number | void): number => (typeof value === "number" ? value : 0)

function setup() {
  const memory = new WasmMemory(new WebAssembly.Memory({ initial: 2 }))
  const allocator = createBumpAllocator(memory, 4096, 96 * 1024)
  const backend = new MemorySteamBackend()
  const store = new SteamLocalStore(backend)
  const trampolines: Array<{ version: string; index: number; name: string }> = []
  const unknown: Array<string> = []
  const shim = new SteamShim({
    memory,
    allocator,
    store,
    resolveTrampoline: (version, index, name) => {
      trampolines.push({ version, index, name })
      return 0x80_00_00 + index
    },
    onUnknownInterface: (version) => unknown.push(version),
  })
  const writeString = (value: string): number => {
    const bytes = new TextEncoder().encode(value)
    const ptr = allocator.alloc(bytes.byteLength + 1)
    memory.writeBytes(ptr, bytes)
    memory.setU8(ptr + bytes.byteLength, 0)
    return ptr
  }
  return { shim, memory, allocator, store, backend, trampolines, unknown, writeString }
}

describe("SteamShim", () => {
  it("exports exactly the 25 required Steam symbols", () => {
    expect(STEAM_SYMBOLS).toHaveLength(25)
    const { shim } = setup()
    expect(Object.keys(shim.imports).sort()).toEqual([...STEAM_SYMBOLS].sort())
    expect(shim.toImportObject("steam").steam).toBe(shim.imports)
    expect(STEAM_SYMBOLS).toContain("SteamInternal_CreateInterface")
    expect(STEAM_SYMBOLS).toContain("SteamGameServer_GetHSteamPipe")
  })

  it("provides safe init, callback and crash-handler stubs", () => {
    const { shim, memory, writeString } = setup()
    expect(shim.imports.SteamAPI_InitSafe()).toBe(1)
    expect(shim.isInitialized()).toBe(true)
    expect(shim.imports.SteamAPI_RestartAppIfNecessary(620)).toBe(0)
    expect(shim.lastAppId()).toBe(620)
    expect(shim.imports.SteamAPI_GetHSteamPipe()).toBe(1)
    expect(shim.imports.SteamAPI_GetHSteamUser()).toBe(1)
    expect(shim.imports.SteamGameServer_GetHSteamPipe()).toBe(2)
    expect(shim.imports.SteamGameServer_GetHSteamUser()).toBe(2)
    expect(shim.imports.SteamGameServer_GetIPCCallCount()).toBe(0)
    shim.imports.SteamAPI_RegisterCallback(0x11_11, 100)
    shim.imports.SteamAPI_RegisterCallResult(0x22_22, 0x33_33)
    expect(shim.callbackCount()).toBe(1)
    expect(shim.callResultCount()).toBe(1)
    shim.imports.SteamAPI_RunCallbacks()
    expect(shim.runCallbackCount()).toBe(1)
    shim.imports.SteamAPI_UnregisterCallback(0x11_11)
    shim.imports.SteamAPI_UnregisterCallResult(0x22_22)
    expect(shim.callbackCount()).toBe(0)
    expect(shim.callResultCount()).toBe(0)
    shim.imports.SteamAPI_SetMiniDumpComment(writeString("comment"))
    expect(shim.dumpComment()).toBe("comment")
    shim.imports.SteamAPI_UseBreakpadCrashHandler(0, 0, 0, 1, 0, 0, 0)
    expect(shim.isBreakpadEnabled()).toBe(true)
    shim.imports.SteamAPI_WriteMiniDump(1, 0, 2)
    expect(shim.dumpCount()).toBe(1)
    shim.imports.SteamAPI_SetTryCatchCallbacks(1, 2, 3)
    expect(shim.lastTryCatchArgs()).toEqual([1, 2, 3])
    const installPath = num(shim.imports.SteamAPI_GetSteamInstallPath())
    expect(memory.readCString(installPath)).toBe("/portal2web")
    shim.imports.SteamAPI_Shutdown()
    expect(shim.isInitialized()).toBe(false)
    expect(shim.imports.SteamInternal_GameServer_Init(0, 0, 0, 0, 0, 0)).toBe(1)
    expect(shim.isGameServerInitialized()).toBe(true)
    shim.imports.SteamGameServer_Shutdown()
    expect(shim.isGameServerInitialized()).toBe(false)
    const context = num(shim.imports.SteamInternal_ContextInit(0))
    expect(context).not.toBe(0)
    expect(shim.imports.SteamInternal_ContextInit(context)).toBe(context)
    expect(shim.contextInitPtr()).toBe(context)
  })

  it("builds fake ISteam* objects with wasm trampoline vtables", () => {
    const { shim, memory, unknown, trampolines, writeString } = setup()
    const versionPtr = writeString("SteamClient020")
    const clientPtr = num(shim.imports.SteamInternal_CreateInterface(versionPtr))
    expect(clientPtr).not.toBe(0)
    expect(shim.imports.SteamInternal_CreateInterface(versionPtr)).toBe(clientPtr)
    const object = shim.interfaces.lookup(clientPtr)
    expect(object?.version).toBe("SteamClient020")
    expect(object?.methodCount).toBe(37)
    const vtablePtr = memory.u32(clientPtr)
    expect(vtablePtr).toBe(object?.vtablePtr)
    expect(memory.u32(vtablePtr)).toBe(0x80_00_00)
    expect(memory.u32(vtablePtr + 4)).toBe(0x80_00_01)
    expect(shim.interfaces.readVtableEntry(clientPtr, 0)).toBe(0x80_00_00)
    expect(trampolines).toHaveLength(37)
    expect(trampolines[0]).toMatchObject({ version: "SteamClient020", index: 0 })

    const userVersion = writeString("SteamUser020")
    const userPtr = num(shim.imports.SteamInternal_FindOrCreateUserInterface(1, userVersion))
    expect(userPtr).not.toBe(0)
    expect(userPtr).not.toBe(clientPtr)
    expect(shim.interfaces.lookup(userPtr)?.version).toBe("SteamUser020")
    const serverVersion = writeString("SteamGameServer012")
    const serverPtr = num(
      shim.imports.SteamInternal_FindOrCreateGameServerInterface(2, serverVersion)
    )
    expect(serverPtr).not.toBe(0)
    expect(shim.interfaces.lookup(serverPtr)?.version).toBe("SteamGameServer012")

    const unknownPtr = num(shim.imports.SteamInternal_CreateInterface(writeString("SteamBogus001")))
    expect(unknownPtr).not.toBe(0)
    expect(shim.interfaces.lookup(unknownPtr)?.methodCount).toBe(64)
    expect(unknown).toContain("SteamBogus001")
    expect(shim.imports.SteamInternal_CreateInterface(writeString("NotSteam"))).toBe(0)
  })

  it("dispatches UserStats methods to the local store and safe defaults", () => {
    const { shim, memory, allocator, store, writeString } = setup()
    shim.interfaces.registerSpec("SteamUserStats001", {
      methods: [
        "RequestCurrentStats",
        "GetNumAchievements",
        "GetAchievementName",
        "SetAchievement",
        "GetAchievement",
        "StoreStats",
        "GetStat",
        "SetStat",
        "ResetAllStats",
      ],
    })
    const version = "SteamUserStats001"
    const ptr = num(shim.imports.SteamInternal_FindOrCreateUserInterface(1, writeString(version)))
    expect(shim.interfaces.dispatch(ptr, 0, [])).toBe(1)
    expect(shim.interfaces.dispatch(ptr, 5, [])).toBe(1)
    const achName = writeString("ACH_TEST")
    expect(shim.interfaces.dispatch(ptr, 3, [achName])).toBe(1)
    expect(store.hasAchievement("ACH_TEST")).toBe(true)
    const outBool = allocator.alloc(4)
    expect(shim.interfaces.dispatch(ptr, 4, [achName, outBool])).toBe(1)
    expect(memory.u8(outBool)).toBe(1)
    expect(shim.interfaces.dispatch(ptr, 1, [])).toBe(1)
    expect(memory.readCString(shim.interfaces.dispatch(ptr, 2, [0]))).toBe("ACH_TEST")
    const statName = writeString("STAT_COUNT")
    expect(shim.interfaces.dispatch(ptr, 7, [statName, 42])).toBe(1)
    const outInt = allocator.alloc(4)
    expect(shim.interfaces.dispatch(ptr, 6, [statName, outInt])).toBe(1)
    expect(memory.i32(outInt)).toBe(42)
    expect(shim.interfaces.dispatch(ptr, 8, [])).toBe(1)
    expect(store.getStat("STAT_COUNT")).toBe(0)

    shim.interfaces.registerSpec("SteamApps001", {
      methods: ["GetAppID", "GetCurrentGameLanguage"],
    })
    const apps = shim.interfaces.create("user", "SteamApps001")
    expect(shim.interfaces.dispatch(apps, 0, [])).toBe(620)
    const language = shim.interfaces.dispatch(apps, 1, [])
    expect(memory.readCString(language)).toBe("english")
  })

  it("persists achievements/stats through the json backend", async () => {
    const backend = new MemorySteamBackend()
    const store1 = new SteamLocalStore(backend)
    await store1.load()
    store1.setAchievement("A1", true)
    store1.setStat("S1", 7)
    expect(store1.isDirty()).toBe(true)
    await store1.flush()
    expect(store1.isDirty()).toBe(false)
    const store2 = new SteamLocalStore(backend)
    await store2.load()
    expect(store2.hasAchievement("A1")).toBe(true)
    expect(store2.hasAchievement("A2")).toBe(false)
    expect(store2.getStat("S1")).toBe(7)
    expect(store2.snapshot()).toEqual({ achievements: { A1: true }, stats: { S1: 7 } })
  })
})
