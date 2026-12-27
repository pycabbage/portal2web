import type { HostAllocator, WasmMemory } from "../sdl/memory.ts"
import type { SteamLocalStore } from "./store.ts"

export const STEAM_SAFE_METHOD_SLOTS = 64

export const STEAM_INTERFACE_METHOD_COUNTS: Readonly<Record<string, number>> = {
  SteamClient: 37,
  SteamUser: 33,
  SteamFriends: 80,
  SteamUtils: 39,
  SteamApps: 30,
  SteamUserStats: 55,
  SteamRemoteStorage: 59,
  SteamMatchmaking: 38,
  SteamMatchmakingServers: 12,
  SteamGameServer: 45,
  SteamGameServerStats: 12,
  SteamNetworking: 12,
  SteamScreenshots: 9,
  SteamHTTP: 8,
  SteamUGC: 102,
  SteamInventory: 42,
}

export interface SteamInterfaceSpec {
  readonly methods?: ReadonlyArray<string>
  readonly methodCount?: number
  readonly defaults?: Readonly<Record<string, number>>
}

export interface SteamInterfaceObject {
  readonly ptr: number
  readonly vtablePtr: number
  readonly version: string
  readonly methodCount: number
}

export interface SteamTrampolineResolver {
  (version: string, methodIndex: number, methodName: string): number
}

export interface SteamInterfacesOptions {
  readonly memory: WasmMemory
  readonly allocator: HostAllocator
  readonly store?: SteamLocalStore
  readonly resolveTrampoline?: SteamTrampolineResolver
  readonly onUnknownInterface?: (version: string) => void
}

const TRUE_METHODS = new Set<string>([
  "BLoggedOn",
  "BIsSubscribedApp",
  "BIsSubscribed",
  "BIsAppInstalled",
  "RequestCurrentStats",
  "StoreStats",
  "SetAchievement",
  "ClearAchievement",
])

/**
 * Host-side representation of ISteam* vtables. Object layout: [vtablePtr, 0].
 * Method slots are filled with wasm trampoline indices supplied by the host.
 */
export class SteamInterfaces {
  private readonly memory: WasmMemory
  private readonly allocator: HostAllocator
  private readonly store?: SteamLocalStore
  private readonly resolveTrampoline?: SteamTrampolineResolver
  private readonly onUnknownInterface?: (version: string) => void
  private readonly specs = new Map<string, SteamInterfaceSpec>()
  private readonly objects = new Map<string, SteamInterfaceObject>()
  private readonly strings = new Map<string, number>()

  constructor(options: SteamInterfacesOptions) {
    this.memory = options.memory
    this.allocator = options.allocator
    this.store = options.store
    this.resolveTrampoline = options.resolveTrampoline
    this.onUnknownInterface = options.onUnknownInterface
  }

  registerSpec(version: string, spec: SteamInterfaceSpec): void {
    this.specs.set(version, spec)
  }

  private inferMethodCount(version: string): number {
    const family = version.replace(/\d+$/, "")
    for (const [prefix, count] of Object.entries(STEAM_INTERFACE_METHOD_COUNTS)) {
      if (family === prefix) {
        return count
      }
    }
    return STEAM_SAFE_METHOD_SLOTS
  }

  private specFor(version: string): Required<SteamInterfaceSpec> {
    const spec = this.specs.get(version)
    if (!spec) {
      return {
        methods: [],
        methodCount: this.inferMethodCount(version),
        defaults: {},
      }
    }
    return {
      methods: spec.methods ?? [],
      methodCount: spec.methodCount ?? Math.max(spec.methods?.length ?? 0, 64),
      defaults: spec.defaults ?? {},
    }
  }

  stringPtr(text: string): number {
    const cached = this.strings.get(text)
    if (cached !== undefined) {
      return cached
    }
    const bytes = new TextEncoder().encode(text)
    const ptr = this.allocator.alloc(bytes.byteLength + 1)
    this.memory.writeBytes(ptr, bytes)
    this.memory.setU8(ptr + bytes.byteLength, 0)
    this.strings.set(text, ptr)
    return ptr
  }

  create(kind: "client" | "user" | "gameServer", version: string): number {
    if (!version.startsWith("Steam")) {
      return 0
    }
    const key = `${kind}:${version}`
    const existing = this.objects.get(key)
    if (existing) {
      return existing.ptr
    }
    const spec = this.specFor(version)
    if (spec.methods.length === 0) {
      this.onUnknownInterface?.(version)
    }
    const vtablePtr = this.allocator.alloc(spec.methodCount * 4)
    for (let index = 0; index < spec.methodCount; index += 1) {
      const methodName = spec.methods[index] ?? `method_${index}`
      const trampoline = this.resolveTrampoline?.(version, index, methodName) ?? 0
      this.memory.setU32(vtablePtr + index * 4, trampoline)
    }
    const ptr = this.allocator.alloc(8)
    this.memory.setU32(ptr, vtablePtr)
    this.memory.setU32(ptr + 4, 0)
    const object: SteamInterfaceObject = {
      ptr,
      vtablePtr,
      version,
      methodCount: spec.methodCount,
    }
    this.objects.set(key, object)
    this.objects.set(`ptr:${ptr}`, object)
    return ptr
  }

  lookup(objectPtr: number): SteamInterfaceObject | undefined {
    return this.objects.get(`ptr:${objectPtr}`)
  }

  readVtableEntry(objectPtr: number, index: number): number {
    const object = this.lookup(objectPtr)
    if (!object || index < 0 || index >= object.methodCount) {
      return 0
    }
    return this.memory.u32(object.vtablePtr + index * 4)
  }

  methodNameFor(version: string, index: number): string {
    const spec = this.specFor(version)
    return spec.methods[index] ?? `method_${index}`
  }

  dispatchMethod(version: string, index: number, args: ReadonlyArray<number>): number {
    const spec = this.specFor(version)
    const methodName = spec.methods[index] ?? `method_${index}`
    if (methodName in spec.defaults) {
      return spec.defaults[methodName] ?? 0
    }
    return this.defaultResult(methodName, args)
  }

  dispatch(objectPtr: number, index: number, args: ReadonlyArray<number>): number {
    const object = this.lookup(objectPtr)
    if (!object) {
      return 0
    }
    return this.dispatchMethod(object.version, index, args)
  }

  private readString(ptr: number): string {
    return this.memory.readCString(ptr, 256)
  }

  private defaultResult(methodName: string, args: ReadonlyArray<number>): number {
    if (this.store) {
      if (methodName === "SetAchievement" || methodName === "ClearAchievement") {
        this.store.setAchievement(this.readString(args[0] ?? 0), methodName === "SetAchievement")
        return 1
      }
      if (methodName === "GetAchievement") {
        const name = this.readString(args[0] ?? 0)
        const outPtr = args[1] ?? 0
        const unlocked = this.store.hasAchievement(name)
        if (outPtr !== 0) {
          this.memory.setU8(outPtr, unlocked ? 1 : 0)
        }
        return 1
      }
      if (methodName === "GetNumAchievements") {
        return this.store.achievementCount()
      }
      if (methodName === "GetAchievementName") {
        const name = this.store.achievementName(args[0] ?? 0)
        return name ? this.stringPtr(name) : 0
      }
      if (
        methodName === "GetStat" ||
        methodName === "GetStatInt" ||
        methodName === "GetStatFloat"
      ) {
        const value = this.store.getStat(this.readString(args[0] ?? 0))
        const outPtr = args[1] ?? 0
        if (outPtr !== 0) {
          if (methodName === "GetStatFloat") {
            this.memory.view.setFloat32(outPtr, value, true)
          } else {
            this.memory.setI32(outPtr, value | 0)
          }
        }
        return 1
      }
      if (
        methodName === "SetStat" ||
        methodName === "SetStatInt" ||
        methodName === "SetStatFloat"
      ) {
        this.store.setStat(this.readString(args[0] ?? 0), args[1] ?? 0)
        return 1
      }
      if (methodName === "ResetAllStats") {
        for (const name of Object.keys(this.store.snapshot().stats)) {
          this.store.setStat(name, 0)
        }
        return 1
      }
    }
    if (methodName === "GetAppID") {
      return 620
    }
    if (methodName === "GetIPCCallCount") {
      return 0
    }
    if (methodName === "GetServerRealTime") {
      return Math.floor(Date.now() / 1000)
    }
    if (methodName.includes("Language")) {
      return this.stringPtr("english")
    }
    if (methodName === "GetPersonaName" || methodName.includes("Nickname")) {
      return this.stringPtr("Player")
    }
    if (TRUE_METHODS.has(methodName)) {
      return 1
    }
    return 0
  }
}
