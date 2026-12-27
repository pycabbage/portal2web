import type { HostAllocator, WasmMemory } from "../sdl/memory.ts"
import { SteamInterfaces } from "./interfaces.ts"
import type { SteamInterfaceObject, SteamInterfacesOptions } from "./interfaces.ts"
import { SteamLocalStore } from "./store.ts"

export const STEAM_SYMBOLS = [
  "SteamAPI_GetHSteamPipe",
  "SteamAPI_GetHSteamUser",
  "SteamAPI_GetSteamInstallPath",
  "SteamAPI_InitSafe",
  "SteamAPI_RegisterCallResult",
  "SteamAPI_RegisterCallback",
  "SteamAPI_RestartAppIfNecessary",
  "SteamAPI_RunCallbacks",
  "SteamAPI_SetMiniDumpComment",
  "SteamAPI_SetTryCatchCallbacks",
  "SteamAPI_Shutdown",
  "SteamAPI_UnregisterCallResult",
  "SteamAPI_UnregisterCallback",
  "SteamAPI_UseBreakpadCrashHandler",
  "SteamAPI_WriteMiniDump",
  "SteamGameServer_GetHSteamPipe",
  "SteamGameServer_GetHSteamUser",
  "SteamGameServer_GetIPCCallCount",
  "SteamGameServer_RunCallbacks",
  "SteamGameServer_Shutdown",
  "SteamInternal_ContextInit",
  "SteamInternal_CreateInterface",
  "SteamInternal_FindOrCreateGameServerInterface",
  "SteamInternal_FindOrCreateUserInterface",
  "SteamInternal_GameServer_Init",
] as const

export type SteamSymbol = (typeof STEAM_SYMBOLS)[number]
export type SteamImport = (...args: Array<number>) => number | void

export interface SteamShimOptions {
  readonly memory: WasmMemory
  readonly allocator: HostAllocator
  readonly store?: SteamLocalStore
  readonly resolveTrampoline?: SteamInterfacesOptions["resolveTrampoline"]
  readonly onUnknownInterface?: (version: string) => void
  readonly onRunCallbacks?: () => void
}

const arg = (args: Array<number>, index: number): number => args[index] ?? 0

export class SteamShim {
  private readonly memory: WasmMemory
  private readonly allocator: HostAllocator
  private readonly store: SteamLocalStore
  private readonly contextPtr: number
  private readonly callbacks = new Set<number>()
  private readonly callResults = new Map<number, number>()
  private readonly strings = new Map<string, number>()
  private readonly onRunCallbacks?: () => void
  private initialized = false
  private gameServerInitialized = false
  private miniDumpCount = 0
  private miniDumpComment = ""
  private breakpadEnabled = false
  private callbackRuns = 0
  private lastRestartAppId = 0
  private tryCatchArgs: ReadonlyArray<number> = []
  readonly interfaces: SteamInterfaces
  readonly imports: Record<SteamSymbol, SteamImport>

  constructor(options: SteamShimOptions) {
    this.memory = options.memory
    this.allocator = options.allocator
    this.store = options.store ?? new SteamLocalStore()
    this.onRunCallbacks = options.onRunCallbacks
    this.contextPtr = options.allocator.alloc(64)
    for (let offset = 0; offset < 64; offset += 4) {
      this.memory.setU32(this.contextPtr + offset, 0)
    }
    this.interfaces = new SteamInterfaces({
      memory: options.memory,
      allocator: options.allocator,
      store: this.store,
      resolveTrampoline: options.resolveTrampoline,
      onUnknownInterface: options.onUnknownInterface,
    })
    this.imports = this.createImports()
  }

  private stringPtr(value: string): number {
    const cached = this.strings.get(value)
    if (cached !== undefined) {
      return cached
    }
    const bytes = new TextEncoder().encode(value)
    const ptr = this.allocator.alloc(bytes.byteLength + 1)
    this.memory.writeBytes(ptr, bytes)
    this.memory.setU8(ptr + bytes.byteLength, 0)
    this.strings.set(value, ptr)
    return ptr
  }

  private readVersion(ptr: number): string {
    return this.memory.readCString(ptr, 256)
  }

  isInitialized(): boolean {
    return this.initialized
  }

  isGameServerInitialized(): boolean {
    return this.gameServerInitialized
  }

  lastAppId(): number {
    return this.lastRestartAppId
  }

  callbackCount(): number {
    return this.callbacks.size
  }

  callResultCount(): number {
    return this.callResults.size
  }

  runCallbackCount(): number {
    return this.callbackRuns
  }

  dumpCount(): number {
    return this.miniDumpCount
  }

  dumpComment(): string {
    return this.miniDumpComment
  }

  isBreakpadEnabled(): boolean {
    return this.breakpadEnabled
  }

  lastTryCatchArgs(): ReadonlyArray<number> {
    return this.tryCatchArgs
  }

  contextInitPtr(): number {
    return this.contextPtr
  }

  interfaceObject(version: string): SteamInterfaceObject | undefined {
    const ptr = this.interfaces.create("client", version)
    return ptr === 0 ? undefined : this.interfaces.lookup(ptr)
  }

  toImportObject(moduleName = "env"): Record<string, Record<string, SteamImport>> {
    return { [moduleName]: this.imports }
  }

  private createImports(): Record<SteamSymbol, SteamImport> {
    return {
      SteamAPI_GetHSteamPipe: () => 1,
      SteamAPI_GetHSteamUser: () => 1,
      SteamAPI_GetSteamInstallPath: () => this.stringPtr("/portal2web"),
      SteamAPI_InitSafe: () => {
        this.initialized = true
        return 1
      },
      SteamAPI_RegisterCallResult: (...x) => {
        this.callResults.set(arg(x, 0), arg(x, 1))
      },
      SteamAPI_RegisterCallback: (...x) => {
        this.callbacks.add(arg(x, 0))
      },
      SteamAPI_RestartAppIfNecessary: (...x) => {
        this.lastRestartAppId = arg(x, 0)
        return 0
      },
      SteamAPI_RunCallbacks: () => {
        this.callbackRuns += 1
        this.onRunCallbacks?.()
      },
      SteamAPI_SetMiniDumpComment: (...x) => {
        this.miniDumpComment = this.memory.readCString(arg(x, 0), 256)
      },
      SteamAPI_SetTryCatchCallbacks: (...x) => {
        this.tryCatchArgs = [arg(x, 0), arg(x, 1), arg(x, 2)]
      },
      SteamAPI_Shutdown: () => {
        this.initialized = false
      },
      SteamAPI_UnregisterCallResult: (...x) => {
        this.callResults.delete(arg(x, 0))
      },
      SteamAPI_UnregisterCallback: (...x) => {
        this.callbacks.delete(arg(x, 0))
      },
      SteamAPI_UseBreakpadCrashHandler: (...x) => {
        this.breakpadEnabled = true
        void x
      },
      SteamAPI_WriteMiniDump: (...x) => {
        this.miniDumpCount += 1
        void x
      },
      SteamGameServer_GetHSteamPipe: () => 2,
      SteamGameServer_GetHSteamUser: () => 2,
      SteamGameServer_GetIPCCallCount: () => 0,
      SteamGameServer_RunCallbacks: () => {},
      SteamGameServer_Shutdown: () => {
        this.gameServerInitialized = false
      },
      SteamInternal_ContextInit: (...x) => {
        const context = arg(x, 0)
        return context !== 0 ? context : this.contextPtr
      },
      SteamInternal_CreateInterface: (...x) => {
        const version = this.readVersion(arg(x, 0))
        return version ? this.interfaces.create("client", version) : 0
      },
      SteamInternal_FindOrCreateGameServerInterface: (...x) =>
        this.interfaces.create("gameServer", this.readVersion(arg(x, 1))),
      SteamInternal_FindOrCreateUserInterface: (...x) =>
        this.interfaces.create("user", this.readVersion(arg(x, 1))),
      SteamInternal_GameServer_Init: (...x) => {
        void x
        this.gameServerInitialized = true
        return 1
      },
    }
  }
}

export function createSteamImports(options: SteamShimOptions): Record<SteamSymbol, SteamImport> {
  return new SteamShim(options).imports
}

export { STEAM_SYMBOLS as STEAM_API_SYMBOLS }
