import type { HostAllocator, WasmMemory } from "../sdl/memory.ts"
import { allocCString } from "../sdl/memory.ts"

const IFACE_COUNTS: Readonly<Record<string, number>> = Object.fromEntries(
  (
    "SteamClient:37 SteamUser:33 SteamFriends:80 SteamUtils:39 SteamApps:30 " +
    "SteamUserStats:55 SteamRemoteStorage:59 SteamMatchmaking:38 " +
    "SteamMatchmakingServers:12 SteamGameServer:45 SteamGameServerStats:12 " +
    "SteamNetworking:12 SteamScreenshots:9 SteamHTTP:8 SteamUGC:102 " +
    "SteamInventory:42"
  )
    .split(" ")
    .map((e): [string, number] => [e.split(":")[0], Number(e.split(":")[1])])
)

const TRUE_METHODS = new Set(
  (
    "BLoggedOn BIsSubscribedApp BIsSubscribed BIsAppInstalled " +
    "RequestCurrentStats StoreStats SetAchievement ClearAchievement"
  ).split(" ")
)

export type SteamImport = (...args: Array<number>) => number | void

export interface SteamInterfaceSpec {
  readonly methods?: ReadonlyArray<string>
  readonly methodCount?: number
  readonly defaults?: Readonly<Record<string, number>>
}

export interface SteamShimOptions {
  readonly memory: WasmMemory
  readonly allocator: HostAllocator
  readonly resolveTrampoline?: (v: string, i: number, m: string) => number
  readonly onRunCallbacks?: () => void
}

function noop(): void {}
function ret(v: number): () => number {
  return () => v
}

/** Host-side ISteam* vtable objects: [vtablePtr, 0]. */
export class SteamInterfaces {
  private readonly opts: SteamShimOptions
  private readonly specs = new Map<string, SteamInterfaceSpec>()
  private readonly objects = new Map<
    string,
    { ptr: number; vtablePtr: number; version: string; methodCount: number }
  >()
  private readonly strings = new Map<string, number>()
  readonly achievements = new Map<string, boolean>()
  readonly stats = new Map<string, number>()

  constructor(options: SteamShimOptions) {
    this.opts = options
  }

  registerSpec(version: string, spec: SteamInterfaceSpec): void {
    this.specs.set(version, spec)
  }

  private specFor(version: string): Required<SteamInterfaceSpec> {
    const s = this.specs.get(version)
    return {
      methods: s?.methods ?? [],
      methodCount:
        s?.methodCount ?? IFACE_COUNTS[version.replace(/\d+$/, "")] ?? 64,
      defaults: s?.defaults ?? {},
    }
  }

  stringPtr(text: string): number {
    let p = this.strings.get(text)
    if (p === undefined) {
      p = allocCString(this.opts.memory, this.opts.allocator, text)
      this.strings.set(text, p)
    }
    return p
  }

  create(kind: "client" | "user" | "gameServer", version: string): number {
    if (!version.startsWith("Steam")) {
      return 0
    }
    const key = `${kind}:${version}`
    const hit = this.objects.get(key)
    if (hit) {
      return hit.ptr
    }
    const spec = this.specFor(version)
    const { memory, allocator, resolveTrampoline } = this.opts
    const vtablePtr = allocator.alloc(spec.methodCount * 4)
    for (let i = 0; i < spec.methodCount; i += 1) {
      memory.setU32(
        vtablePtr + i * 4,
        resolveTrampoline?.(version, i, spec.methods[i] ?? `method_${i}`) ?? 0
      )
    }
    const ptr = allocator.alloc(8)
    memory.setU32(ptr, vtablePtr)
    memory.setU32(ptr + 4, 0)
    const obj = { ptr, vtablePtr, version, methodCount: spec.methodCount }
    this.objects.set(key, obj)
    this.objects.set(`ptr:${ptr}`, obj)
    return ptr
  }

  lookup(ptr: number) {
    return this.objects.get(`ptr:${ptr}`)
  }

  dispatch(ptr: number, index: number, args: ReadonlyArray<number>): number {
    const obj = this.lookup(ptr)
    if (!obj) {
      return 0
    }
    const spec = this.specFor(obj.version)
    const m = spec.methods[index] ?? `method_${index}`
    if (m in spec.defaults) {
      return spec.defaults[m] ?? 0
    }
    const { memory } = this.opts
    const [a0 = 0, a1 = 0] = args
    const s0 = memory.readCString(a0, 256)
    if (m === "SetAchievement" || m === "ClearAchievement") {
      this.achievements.set(s0, m === "SetAchievement")
      return 1
    }
    if (m === "GetAchievement") {
      if (a1) {
        memory.setU8(a1, this.achievements.get(s0) ? 1 : 0)
      }
      return 1
    }
    if (/^SetStat(Int|Float)?$/.test(m)) {
      this.stats.set(s0, a1)
      return 1
    }
    if (/^GetStat(Int|Float)?$/.test(m)) {
      if (a1) {
        memory.setI32(a1, (this.stats.get(s0) ?? 0) | 0)
      }
      return 1
    }
    if (m === "GetAppID") {
      return 620
    }
    if (m.includes("Language")) {
      return this.stringPtr("english")
    }
    return TRUE_METHODS.has(m) ? 1 : 0
  }
}

const STATIC_SYMS: ReadonlyArray<readonly [SteamImport, string]> = [
  [ret(0), "SteamAPI_RestartAppIfNecessary SteamGameServer_GetIPCCallCount"],
  [
    ret(1),
    "SteamAPI_GetHSteamPipe SteamAPI_GetHSteamUser SteamAPI_InitSafe SteamInternal_GameServer_Init",
  ],
  [ret(2), "SteamGameServer_GetHSteamPipe SteamGameServer_GetHSteamUser"],
  [
    noop,
    "SteamAPI_SetMiniDumpComment SteamAPI_SetTryCatchCallbacks SteamAPI_Shutdown SteamAPI_UseBreakpadCrashHandler SteamAPI_WriteMiniDump SteamGameServer_RunCallbacks SteamGameServer_Shutdown",
  ],
]

export class SteamShim {
  readonly contextPtr: number
  readonly callbacks = new Set<number>()
  readonly callResults = new Map<number, number>()
  readonly interfaces: SteamInterfaces
  readonly imports: Record<string, SteamImport>

  constructor(options: SteamShimOptions) {
    const { memory, allocator } = options
    this.contextPtr = allocator.alloc(64)
    memory.writeBytes(this.contextPtr, new Uint8Array(64))
    const ifaces = new SteamInterfaces(options)
    this.interfaces = ifaces
    function ver(p: number): string {
      return memory.readCString(p, 256)
    }
    const imports: Record<string, SteamImport> = {
      SteamAPI_GetSteamInstallPath: () => ifaces.stringPtr("/portal2web"),
      SteamAPI_RegisterCallResult: (a = 0, b = 0) => {
        this.callResults.set(a, b)
      },
      SteamAPI_UnregisterCallResult: (a = 0) => {
        this.callResults.delete(a)
      },
      SteamAPI_RegisterCallback: (a = 0) => {
        this.callbacks.add(a)
      },
      SteamAPI_UnregisterCallback: (a = 0) => {
        this.callbacks.delete(a)
      },
      SteamAPI_RunCallbacks: () => {
        options.onRunCallbacks?.()
      },
      SteamInternal_ContextInit: (ctx = 0) => ctx || this.contextPtr,
      SteamInternal_CreateInterface: (vp = 0) =>
        ver(vp) ? ifaces.create("client", ver(vp)) : 0,
      SteamInternal_FindOrCreateGameServerInterface: (_u = 0, vp = 0) =>
        ifaces.create("gameServer", ver(vp)),
      SteamInternal_FindOrCreateUserInterface: (_u = 0, vp = 0) =>
        ifaces.create("user", ver(vp)),
    }
    for (const [fn, names] of STATIC_SYMS) {
      for (const k of names.split(" ")) {
        imports[k] = fn
      }
    }
    this.imports = imports
  }
}
