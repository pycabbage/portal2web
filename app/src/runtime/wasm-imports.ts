import { WasmMemory, createBumpAllocator } from "../host/sdl/memory.ts"
import type { HostAllocator, WasmBufferSource } from "../host/sdl/memory.ts"
import { isSharedArrayBuffer } from "./wasm-helpers.ts"

/**
 * Generic binding layer for lifted wasm imports.
 *
 * Lifted modules emit every external function as:
 *   (import "env" "<symbol>" (func (param i32 esp) (result i32 eax)))
 * where cdecl arguments live at memory[esp+4..]. This module resolves that
 * table once per WebAssembly.Module and builds the per-instance import object
 * from a precomputed table (runtime-threads exports -> SDL/Steam shims ->
 * host libc shims -> explicit host dispatch). Unresolved imports are listed
 * and fail at boot unless the caller opts into trap stubs.
 */

export type HostCdeclFunction = (esp: number, ctx: HostImportContext) => number | void
export type HostDirectFunction = (...args: Array<number>) => number | void

export interface HostImportContext {
  readonly memory: WebAssembly.Memory
  readonly view: WasmMemory
  readonly readArg: (esp: number, index: number) => number
  readonly readU32: (ptr: number) => number
  readonly writeU32: (ptr: number, value: number) => void
  readonly readU64: (ptr: number) => bigint
  readonly writeU64: (ptr: number, value: bigint) => void
  readonly clockNs: (clockId: number) => bigint
}

export type ImportSourceKind = "memory" | "runtime" | "host" | "sdl" | "steam" | "stub"

export interface WasmImportBinding {
  readonly module: string
  readonly name: string
  readonly kind: ImportSourceKind
  /** Direct JS shim function (SDL/Steam); wrapped with cdecl argument decoding. */
  readonly direct?: HostDirectFunction
  readonly argCount?: number
  /** Host cdecl handler (receives esp, reads args through the shared memory view). */
  readonly handler?: HostCdeclFunction
  readonly stubReason?: string
}

export interface UnresolvedWasmImport {
  readonly module: string
  readonly name: string
  readonly kind: string
}

export interface WasmImportPlan {
  readonly module: WebAssembly.Module
  readonly bindings: ReadonlyArray<WasmImportBinding>
  readonly unresolved: ReadonlyArray<UnresolvedWasmImport>
  readonly runtimeSymbols: ReadonlyArray<string>
}

export class UnresolvedWasmImportsError extends Error {
  readonly unresolved: ReadonlyArray<UnresolvedWasmImport>

  constructor(unresolved: ReadonlyArray<UnresolvedWasmImport>) {
    const list = unresolved.map((item) => `${item.module}.${item.name} (${item.kind})`).join(", ")
    super(`unresolved wasm imports (${unresolved.length}): ${list}`)
    this.name = "UnresolvedWasmImportsError"
    this.unresolved = unresolved
  }
}

export interface WasmImportResolverOptions {
  readonly runtimeExportNames?: ReadonlySet<string>
  readonly sdlImports?: Readonly<Record<string, HostDirectFunction>>
  readonly steamImports?: Readonly<Record<string, HostDirectFunction>>
  readonly hostFunctions?: Readonly<Record<string, HostCdeclFunction>>
  readonly hostDirectFunctions?: Readonly<
    Record<string, { readonly fn: HostDirectFunction; readonly argCount: number }>
  >
  readonly cdeclArgCounts?: Readonly<Record<string, number>>
  readonly unresolvedPolicy?: "error" | "stub"
  readonly onUnresolvedCall?: (item: UnresolvedWasmImport) => void
  readonly clockNs?: (clockId: number) => bigint
  readonly defaultStackSize?: number
  readonly includeHostLibcShims?: boolean
  readonly hostAllocator?: HostAllocator
}

export interface InstantiateImportOptions {
  readonly memory: WebAssembly.Memory
  readonly runtimeExports?: Readonly<Record<string, WebAssembly.ExportValue>>
  readonly allocator?: HostAllocator
}

/** SDL cdecl parameter counts matching app/src/host/sdl/shim.ts. */
export const SDL_CDECL_ARG_COUNTS: Readonly<Record<string, number>> = {
  SDL_AddEventWatch: 2,
  SDL_CloseAudioDevice: 1,
  SDL_CreateColorCursor: 3,
  SDL_CreateSystemCursor: 1,
  SDL_CreateWindow: 6,
  SDL_DelEventWatch: 2,
  SDL_DestroyWindow: 1,
  SDL_FreeCursor: 1,
  SDL_FreeSurface: 1,
  SDL_GL_CreateContext: 1,
  SDL_GL_DeleteContext: 1,
  SDL_GL_GetProcAddress: 1,
  SDL_GL_LoadLibrary: 1,
  SDL_GL_MakeCurrent: 2,
  SDL_GL_SetAttribute: 2,
  SDL_GL_SetSwapInterval: 1,
  SDL_GL_SwapWindow: 1,
  SDL_GL_UnloadLibrary: 0,
  SDL_GameControllerClose: 1,
  SDL_GameControllerGetJoystick: 1,
  SDL_GameControllerOpen: 1,
  SDL_GetClipboardText: 0,
  SDL_GetClosestDisplayMode: 3,
  SDL_GetCurrentAudioDriver: 0,
  SDL_GetCurrentDisplayMode: 2,
  SDL_GetCurrentVideoDriver: 0,
  SDL_GetDesktopDisplayMode: 2,
  SDL_GetDisplayBounds: 2,
  SDL_GetDisplayMode: 3,
  SDL_GetError: 0,
  SDL_GetMouseState: 2,
  SDL_GetNumVideoDisplays: 0,
  SDL_GetWindowDisplayIndex: 1,
  SDL_GetWindowDisplayMode: 2,
  SDL_GetWindowGrab: 1,
  SDL_GetWindowID: 1,
  SDL_GetWindowSize: 3,
  SDL_HapticClose: 1,
  SDL_HapticOpenFromJoystick: 1,
  SDL_HapticRumbleInit: 1,
  SDL_HapticRumblePlay: 3,
  SDL_HasClipboardText: 0,
  SDL_HideWindow: 1,
  SDL_Init: 1,
  SDL_InitSubSystem: 1,
  SDL_IsGameController: 1,
  SDL_JoystickClose: 1,
  SDL_JoystickGetDeviceGUID: 2,
  SDL_JoystickGetGUIDString: 6,
  SDL_JoystickInstanceID: 1,
  SDL_JoystickNameForIndex: 1,
  SDL_JoystickOpen: 1,
  SDL_LoadBMP_RW: 2,
  SDL_NumJoysticks: 0,
  SDL_OpenAudioDevice: 5,
  SDL_PauseAudioDevice: 2,
  SDL_PollEvent: 1,
  SDL_PushEvent: 1,
  SDL_QuitSubSystem: 1,
  SDL_RWFromFile: 2,
  SDL_RaiseWindow: 1,
  SDL_SetClipboardText: 1,
  SDL_SetCursor: 1,
  SDL_SetHint: 2,
  SDL_SetModState: 1,
  SDL_SetRelativeMouseMode: 1,
  SDL_SetWindowBordered: 2,
  SDL_SetWindowDisplayMode: 2,
  SDL_SetWindowFullscreen: 2,
  SDL_SetWindowGammaRamp: 4,
  SDL_SetWindowGrab: 2,
  SDL_SetWindowIcon: 2,
  SDL_SetWindowPosition: 3,
  SDL_SetWindowSize: 3,
  SDL_SetWindowTitle: 2,
  SDL_ShowCursor: 1,
  SDL_ShowWindow: 1,
  SDL_Vulkan_CreateSurface: 3,
  SDL_Vulkan_GetInstanceExtensions: 3,
  SDL_WaitEventTimeout: 2,
  SDL_WarpMouseInWindow: 3,
  SDL_WasInit: 1,
  SDL_free: 1,
}

/** Steam API cdecl parameter counts matching app/src/host/steam/shim.ts. */
export const STEAM_CDECL_ARG_COUNTS: Readonly<Record<string, number>> = {
  SteamAPI_GetHSteamPipe: 0,
  SteamAPI_GetHSteamUser: 0,
  SteamAPI_GetSteamInstallPath: 0,
  SteamAPI_InitSafe: 0,
  SteamAPI_RegisterCallResult: 2,
  SteamAPI_RegisterCallback: 1,
  SteamAPI_RestartAppIfNecessary: 1,
  SteamAPI_RunCallbacks: 0,
  SteamAPI_SetMiniDumpComment: 1,
  SteamAPI_SetTryCatchCallbacks: 3,
  SteamAPI_Shutdown: 0,
  SteamAPI_UnregisterCallResult: 1,
  SteamAPI_UnregisterCallback: 1,
  SteamAPI_UseBreakpadCrashHandler: 0,
  SteamAPI_WriteMiniDump: 0,
  SteamGameServer_GetHSteamPipe: 0,
  SteamGameServer_GetHSteamUser: 0,
  SteamGameServer_GetIPCCallCount: 0,
  SteamGameServer_RunCallbacks: 0,
  SteamGameServer_Shutdown: 0,
  SteamInternal_ContextInit: 1,
  SteamInternal_CreateInterface: 1,
  SteamInternal_FindOrCreateGameServerInterface: 2,
  SteamInternal_FindOrCreateUserInterface: 2,
  SteamInternal_GameServer_Init: 0,
}

export const CLOCK_REALTIME = 0
export const CLOCK_MONOTONIC = 1

function defaultClockNs(clockId: number): bigint {
  if (clockId === CLOCK_REALTIME) {
    return BigInt(Date.now()) * 1_000_000n
  }
  return BigInt(Math.floor(performance.now() * 1_000_000))
}

function createHostContext(
  memory: WebAssembly.Memory,
  clockNs: (clockId: number) => bigint
): HostImportContext {
  const view = new WasmMemory(memory)
  const readArg = (esp: number, index: number): number => {
    const ptr = (esp + 4 + index * 4) >>> 0
    return view.u32(ptr)
  }
  return {
    memory,
    view,
    readArg,
    readU32: (ptr: number) => view.u32(ptr),
    writeU32: (ptr: number, value: number) => view.setU32(ptr, value),
    readU64: (ptr: number): bigint => {
      const low = BigInt(view.u32(ptr))
      const high = BigInt(view.u32(ptr + 4))
      return (high << 32n) | low
    },
    writeU64: (ptr: number, value: bigint): void => {
      view.setU32(ptr, Number(value & 0xff_ff_ff_ffn))
      view.setU32(ptr + 4, Number((value >> 32n) & 0xff_ff_ff_ffn))
    },
    clockNs,
  }
}

/**
 * Host libc shims needed by lifted Source modules that CP1 runtime-threads does
 * not (yet) export or that need host time. runtime-threads exports always win
 * if both provide a symbol.
 */
const hostLibcDecoder = new TextDecoder()

function hostBytesOf(ctx: HostImportContext): Uint8Array {
  return new Uint8Array(ctx.memory.buffer)
}

function hostCheckRange(buf: Uint8Array, ptr: number, len: number): void {
  const p = ptr >>> 0
  const l = len >>> 0
  if (p + l > buf.byteLength) {
    throw new RangeError(`host libc access out of bounds: ptr=0x${p.toString(16)} len=${l}`)
  }
}

function hostReadCString(buf: Uint8Array, ptr: number): string {
  const p = ptr >>> 0
  if (p === 0 || p >= buf.byteLength) {
    return ""
  }
  let end = p
  while (end < buf.byteLength && buf[end] !== 0) {
    end += 1
  }
  return hostLibcDecoder.decode(buf.subarray(p, end))
}

function hostStrLength(buf: Uint8Array, ptr: number): number {
  const p = ptr >>> 0
  if (p === 0 || p >= buf.byteLength) {
    return 0
  }
  let end = p
  while (end < buf.byteLength && buf[end] !== 0) {
    end += 1
  }
  return end - p
}

function hostCompareStrings(a: string, b: string, max: number): number {
  const limit = Math.min(max, Math.max(a.length, b.length))
  for (let index = 0; index < limit; index += 1) {
    const av = index < a.length ? a.charCodeAt(index) : 0
    const bv = index < b.length ? b.charCodeAt(index) : 0
    if (av !== bv) {
      return av < bv ? -1 : 1
    }
  }
  return 0
}

function hostNoop(): number {
  return 0
}

function hostFail(): number {
  return -1
}

function writeNul(ptr: number, ctx: HostImportContext): void {
  const buf = hostBytesOf(ctx)
  const p = ptr >>> 0
  if (p < buf.byteLength) {
    buf[p] = 0
  }
}

export function createHostLibcShims(options?: {
  readonly clockNs?: (clockId: number) => bigint
  readonly defaultStackSize?: number
  readonly allocator?: HostAllocator
}): Record<string, HostCdeclFunction> {
  const clockNs = options?.clockNs ?? defaultClockNs
  const defaultStackSize = options?.defaultStackSize ?? 1024 * 1024
  const allocator = options?.allocator
  const allocationSizes = new Map<number, number>()
  let errnoPtr = 0
  const PTHREAD_ATTR_BYTES = 36
  const allocBytes = (size: number): number => {
    if (!allocator) {
      return 0
    }
    const requested = Math.max(1, size)
    const ptr = allocator.alloc(requested) >>> 0
    if (ptr !== 0) {
      allocationSizes.set(ptr, requested)
    }
    return ptr
  }
  const freeBytes = (ptr: number): void => {
    const p = ptr >>> 0
    if (p === 0) {
      return
    }
    allocationSizes.delete(p)
    allocator?.free(p)
  }
  const noop = hostNoop
  const failInt = hostFail
  let strerrorPtr = 0
  let nextDlHandle = 0x10_00
  const timeValue = (): number => {
    const ns = clockNs(CLOCK_REALTIME)
    return Number((ns / 1_000_000_000n) & 0xff_ff_ff_ffn)
  }
  return {
    clock_gettime: (esp, ctx) => {
      const clockId = ctx.readArg(esp, 0) >>> 0
      const tp = ctx.readArg(esp, 1) >>> 0
      const ns = clockNs(clockId)
      const sec = ns >= 0n ? ns / 1_000_000_000n : 0n
      const nsec = ns >= 0n ? ns % 1_000_000_000n : 0n
      if (tp !== 0) {
        ctx.writeU32(tp, Number(sec & 0xff_ff_ff_ffn))
        ctx.writeU32(tp + 4, Number(nsec))
      }
      return 0
    },
    gettimeofday: (esp, ctx) => {
      const tv = ctx.readArg(esp, 0) >>> 0
      const tz = ctx.readArg(esp, 1) >>> 0
      const ns = clockNs(CLOCK_REALTIME)
      if (tv !== 0) {
        ctx.writeU32(tv, Number((ns / 1_000_000_000n) & 0xff_ff_ff_ffn))
        ctx.writeU32(tv + 4, Number((ns % 1_000_000_000n) / 1000n))
      }
      if (tz !== 0) {
        ctx.writeU32(tz, 0)
        ctx.writeU32(tz + 4, 0)
      }
      return 0
    },
    time: (esp, ctx) => {
      const seconds = timeValue()
      const out = ctx.readArg(esp, 0) >>> 0
      if (out !== 0) {
        ctx.writeU32(out, seconds)
      }
      return seconds
    },
    pthread_attr_init: (esp, ctx) => {
      const attr = ctx.readArg(esp, 0) >>> 0
      if (attr !== 0) {
        for (let offset = 0; offset < PTHREAD_ATTR_BYTES; offset += 4) {
          ctx.writeU32(attr + offset, 0)
        }
        ctx.writeU32(attr, defaultStackSize)
      }
      return 0
    },
    pthread_attr_destroy: noop,
    pthread_attr_setdetachstate: noop,
    pthread_attr_setstack: (esp, ctx) => {
      const attr = ctx.readArg(esp, 0) >>> 0
      const size = ctx.readArg(esp, 2) >>> 0
      if (attr !== 0) {
        ctx.writeU32(attr, size)
      }
      return 0
    },
    pthread_condattr_init: noop,
    pthread_condattr_destroy: noop,
    pthread_condattr_setclock: noop,
    pthread_attr_setstacksize: (esp, ctx) => {
      const attr = ctx.readArg(esp, 0) >>> 0
      const size = ctx.readArg(esp, 1) >>> 0
      if (attr !== 0) {
        ctx.writeU32(attr, size)
      }
      return 0
    },
    pthread_attr_getstacksize: (esp, ctx) => {
      const attr = ctx.readArg(esp, 0) >>> 0
      const out = ctx.readArg(esp, 1) >>> 0
      if (out !== 0) {
        ctx.writeU32(out, attr !== 0 ? ctx.readU32(attr) : defaultStackSize)
      }
      return 0
    },
    sched_yield: noop,
    nanosleep: noop,
    usleep: noop,
    sleep: noop,
    // ---- memory / string / heap libc subset needed by lifted ELF code ----
    memcpy: (esp, ctx) => {
      const dst = ctx.readArg(esp, 0) >>> 0
      const src = ctx.readArg(esp, 1) >>> 0
      const len = ctx.readArg(esp, 2) >>> 0
      const buf = hostBytesOf(ctx)
      hostCheckRange(buf, dst, len)
      hostCheckRange(buf, src, len)
      for (let index = 0; index < len; index += 1) {
        buf[dst + index] = buf[src + index]
      }
      return dst | 0
    },
    memmove: (esp, ctx) => {
      const dst = ctx.readArg(esp, 0) >>> 0
      const src = ctx.readArg(esp, 1) >>> 0
      const len = ctx.readArg(esp, 2) >>> 0
      const buf = hostBytesOf(ctx)
      hostCheckRange(buf, dst, len)
      hostCheckRange(buf, src, len)
      if (dst < src || dst >= src + len) {
        for (let index = 0; index < len; index += 1) {
          buf[dst + index] = buf[src + index]
        }
      } else {
        for (let index = len; index > 0; index -= 1) {
          buf[dst + index - 1] = buf[src + index - 1]
        }
      }
      return dst | 0
    },
    memset: (esp, ctx) => {
      const dst = ctx.readArg(esp, 0) >>> 0
      const value = ctx.readArg(esp, 1) & 0xff
      const len = ctx.readArg(esp, 2) >>> 0
      const buf = hostBytesOf(ctx)
      hostCheckRange(buf, dst, len)
      buf.fill(value, dst, dst + len)
      return dst | 0
    },
    bzero: (esp, ctx) => {
      const dst = ctx.readArg(esp, 0) >>> 0
      const len = ctx.readArg(esp, 1) >>> 0
      const buf = hostBytesOf(ctx)
      hostCheckRange(buf, dst, len)
      buf.fill(0, dst, dst + len)
      return 0
    },
    memcmp: (esp, ctx) => {
      const a = ctx.readArg(esp, 0) >>> 0
      const b = ctx.readArg(esp, 1) >>> 0
      const len = ctx.readArg(esp, 2) >>> 0
      const buf = hostBytesOf(ctx)
      hostCheckRange(buf, a, len)
      hostCheckRange(buf, b, len)
      for (let index = 0; index < len; index += 1) {
        const av = buf[a + index]
        const bv = buf[b + index]
        if (av !== bv) {
          return av < bv ? -1 : 1
        }
      }
      return 0
    },
    memchr: (esp, ctx) => {
      const ptr = ctx.readArg(esp, 0) >>> 0
      const value = ctx.readArg(esp, 1) & 0xff
      const len = ctx.readArg(esp, 2) >>> 0
      const buf = hostBytesOf(ctx)
      hostCheckRange(buf, ptr, len)
      for (let index = 0; index < len; index += 1) {
        if (buf[ptr + index] === value) {
          return (ptr + index) | 0
        }
      }
      return 0
    },
    strlen: (esp, ctx) => hostStrLength(hostBytesOf(ctx), ctx.readArg(esp, 0)) | 0,
    strnlen: (esp, ctx) => {
      const buf = hostBytesOf(ctx)
      const ptr = ctx.readArg(esp, 0) >>> 0
      const max = ctx.readArg(esp, 1) >>> 0
      hostCheckRange(buf, ptr, Math.min(max, buf.byteLength - ptr))
      let len = 0
      while (len < max && ptr + len < buf.byteLength && buf[ptr + len] !== 0) {
        len += 1
      }
      return len | 0
    },
    strcmp: (esp, ctx) => {
      const buf = hostBytesOf(ctx)
      return (
        hostCompareStrings(
          hostReadCString(buf, ctx.readArg(esp, 0)),
          hostReadCString(buf, ctx.readArg(esp, 1)),
          Number.MAX_SAFE_INTEGER
        ) | 0
      )
    },
    strncmp: (esp, ctx) => {
      const buf = hostBytesOf(ctx)
      return (
        hostCompareStrings(
          hostReadCString(buf, ctx.readArg(esp, 0)),
          hostReadCString(buf, ctx.readArg(esp, 1)),
          ctx.readArg(esp, 2) >>> 0
        ) | 0
      )
    },
    strcasecmp: (esp, ctx) => {
      const buf = hostBytesOf(ctx)
      return (
        hostCompareStrings(
          hostReadCString(buf, ctx.readArg(esp, 0)).toLowerCase(),
          hostReadCString(buf, ctx.readArg(esp, 1)).toLowerCase(),
          Number.MAX_SAFE_INTEGER
        ) | 0
      )
    },
    strncasecmp: (esp, ctx) => {
      const buf = hostBytesOf(ctx)
      return (
        hostCompareStrings(
          hostReadCString(buf, ctx.readArg(esp, 0)).toLowerCase(),
          hostReadCString(buf, ctx.readArg(esp, 1)).toLowerCase(),
          ctx.readArg(esp, 2) >>> 0
        ) | 0
      )
    },
    strcpy: (esp, ctx) => {
      const dst = ctx.readArg(esp, 0) >>> 0
      const src = ctx.readArg(esp, 1) >>> 0
      const buf = hostBytesOf(ctx)
      const value = hostReadCString(buf, src)
      hostCheckRange(buf, dst, value.length + 1)
      for (let index = 0; index < value.length; index += 1) {
        buf[dst + index] = value.charCodeAt(index) & 0xff
      }
      buf[dst + value.length] = 0
      return dst | 0
    },
    stpcpy: (esp, ctx) => {
      const dst = ctx.readArg(esp, 0) >>> 0
      const src = ctx.readArg(esp, 1) >>> 0
      const buf = hostBytesOf(ctx)
      const value = hostReadCString(buf, src)
      hostCheckRange(buf, dst, value.length + 1)
      for (let index = 0; index < value.length; index += 1) {
        buf[dst + index] = value.charCodeAt(index) & 0xff
      }
      buf[dst + value.length] = 0
      return (dst + value.length) | 0
    },
    strncpy: (esp, ctx) => {
      const dst = ctx.readArg(esp, 0) >>> 0
      const src = ctx.readArg(esp, 1) >>> 0
      const count = ctx.readArg(esp, 2) >>> 0
      const buf = hostBytesOf(ctx)
      hostCheckRange(buf, dst, count)
      let index = 0
      for (; index < count && src + index < buf.byteLength; index += 1) {
        const value = buf[src + index]
        buf[dst + index] = value
        if (value === 0) {
          break
        }
      }
      if (index < count && (src + index >= buf.byteLength || buf[src + index] === 0)) {
        buf.fill(0, dst + index, dst + count)
      }
      return dst | 0
    },
    strcat: (esp, ctx) => {
      const dst = ctx.readArg(esp, 0) >>> 0
      const src = ctx.readArg(esp, 1) >>> 0
      const buf = hostBytesOf(ctx)
      const dstLen = hostStrLength(buf, dst)
      const value = hostReadCString(buf, src)
      hostCheckRange(buf, dst, dstLen + value.length + 1)
      for (let index = 0; index < value.length; index += 1) {
        buf[dst + dstLen + index] = value.charCodeAt(index) & 0xff
      }
      buf[dst + dstLen + value.length] = 0
      return dst | 0
    },
    strncat: (esp, ctx) => {
      const dst = ctx.readArg(esp, 0) >>> 0
      const src = ctx.readArg(esp, 1) >>> 0
      const count = ctx.readArg(esp, 2) >>> 0
      const buf = hostBytesOf(ctx)
      const dstLen = hostStrLength(buf, dst)
      const value = hostReadCString(buf, src).slice(0, count)
      hostCheckRange(buf, dst, dstLen + value.length + 1)
      for (let index = 0; index < value.length; index += 1) {
        buf[dst + dstLen + index] = value.charCodeAt(index) & 0xff
      }
      buf[dst + dstLen + value.length] = 0
      return dst | 0
    },
    strchr: (esp, ctx) => {
      const buf = hostBytesOf(ctx)
      const ptr = ctx.readArg(esp, 0) >>> 0
      const needle = ctx.readArg(esp, 1) & 0xff
      const s = hostReadCString(buf, ptr)
      const index = s.indexOf(String.fromCharCode(needle))
      return index < 0 ? 0 : (ptr + index) | 0
    },
    strrchr: (esp, ctx) => {
      const buf = hostBytesOf(ctx)
      const ptr = ctx.readArg(esp, 0) >>> 0
      const needle = ctx.readArg(esp, 1) & 0xff
      const s = hostReadCString(buf, ptr)
      const index = s.lastIndexOf(String.fromCharCode(needle))
      return index < 0 ? 0 : (ptr + index) | 0
    },
    strstr: (esp, ctx) => {
      const buf = hostBytesOf(ctx)
      const hay = ctx.readArg(esp, 0) >>> 0
      const needle = ctx.readArg(esp, 1) >>> 0
      const index = hostReadCString(buf, hay).indexOf(hostReadCString(buf, needle))
      return index < 0 ? 0 : (hay + index) | 0
    },
    strcasestr: (esp, ctx) => {
      const buf = hostBytesOf(ctx)
      const hay = ctx.readArg(esp, 0) >>> 0
      const needle = ctx.readArg(esp, 1) >>> 0
      const index = hostReadCString(buf, hay)
        .toLowerCase()
        .indexOf(hostReadCString(buf, needle).toLowerCase())
      return index < 0 ? 0 : (hay + index) | 0
    },
    strpbrk: (esp, ctx) => {
      const buf = hostBytesOf(ctx)
      const hay = ctx.readArg(esp, 0) >>> 0
      const accept = hostReadCString(buf, ctx.readArg(esp, 1))
      const value = hostReadCString(buf, hay)
      for (let index = 0; index < value.length; index += 1) {
        if (accept.includes(value[index] ?? "")) {
          return (hay + index) | 0
        }
      }
      return 0
    },
    strdup: (esp, ctx) => {
      const buf = hostBytesOf(ctx)
      const value = hostReadCString(buf, ctx.readArg(esp, 0))
      const ptr = allocBytes(value.length + 1)
      if (ptr === 0) {
        return 0
      }
      hostCheckRange(buf, ptr, value.length + 1)
      for (let index = 0; index < value.length; index += 1) {
        buf[ptr + index] = value.charCodeAt(index) & 0xff
      }
      buf[ptr + value.length] = 0
      return ptr | 0
    },
    strtol: (esp, ctx) => {
      const buf = hostBytesOf(ctx)
      const value = hostReadCString(buf, ctx.readArg(esp, 0)).trimStart()
      const endptr = ctx.readArg(esp, 1) >>> 0
      const baseArg = ctx.readArg(esp, 2) >>> 0
      const base = baseArg === 0 ? 10 : Math.max(2, Math.min(36, baseArg))
      let index = 0
      let sign = 1
      if (value[0] === "-") {
        sign = -1
        index = 1
      } else if (value[0] === "+") {
        index = 1
      }
      let result = 0
      for (; index < value.length; index += 1) {
        const digit = Number.parseInt(value[index] ?? "", base)
        if (Number.isNaN(digit)) {
          break
        }
        result = result * base + digit
      }
      if (endptr !== 0) {
        const ptr = ctx.readArg(esp, 0) >>> 0
        ctx.writeU32(endptr, (ptr + index) >>> 0)
      }
      return (sign * result) | 0
    },
    strtod: (esp, ctx) => {
      const buf = hostBytesOf(ctx)
      const value = Number.parseFloat(hostReadCString(buf, ctx.readArg(esp, 0)).trimStart())
      return Number.isNaN(value) ? 0 : value
    },
    tolower: (esp, ctx) => {
      const c = ctx.readArg(esp, 0) & 0xff
      return c >= 65 && c <= 90 ? c + 32 : c
    },
    toupper: (esp, ctx) => {
      const c = ctx.readArg(esp, 0) & 0xff
      return c >= 97 && c <= 122 ? c - 32 : c
    },
    malloc: (esp, ctx) => allocBytes(ctx.readArg(esp, 0) >>> 0) | 0,
    free: (esp, ctx) => {
      freeBytes(ctx.readArg(esp, 0))
      return 0
    },
    calloc: (esp, ctx) => {
      const count = ctx.readArg(esp, 0) >>> 0
      const size = ctx.readArg(esp, 1) >>> 0
      const total = count * size
      if (total > 0xff_ff_ff_ff) {
        return 0
      }
      const ptr = allocBytes(total)
      if (ptr !== 0 && total > 0) {
        const buf = hostBytesOf(ctx)
        hostCheckRange(buf, ptr, total)
        buf.fill(0, ptr, ptr + total)
      }
      return ptr | 0
    },
    realloc: (esp, ctx) => {
      const oldPtr = ctx.readArg(esp, 0) >>> 0
      const size = ctx.readArg(esp, 1) >>> 0
      if (oldPtr === 0) {
        return allocBytes(size) | 0
      }
      if (size === 0) {
        freeBytes(oldPtr)
        return 0
      }
      const oldSize = allocationSizes.get(oldPtr) ?? 0
      const next = allocBytes(size)
      if (next === 0) {
        return 0
      }
      const copySize = Math.min(oldSize, size)
      if (copySize > 0) {
        const buf = hostBytesOf(ctx)
        hostCheckRange(buf, oldPtr, copySize)
        hostCheckRange(buf, next, copySize)
        buf.copyWithin(next, oldPtr, oldPtr + copySize)
      }
      freeBytes(oldPtr)
      return next | 0
    },
    malloc_usable_size: (esp, ctx) => allocationSizes.get(ctx.readArg(esp, 0) >>> 0) ?? 0,
    __errno_location: () => {
      if (errnoPtr === 0) {
        errnoPtr = allocBytes(4)
      }
      return errnoPtr | 0
    },
    abort: () => {
      throw new Error("host libc abort() called")
    },
    _exit: (esp) => {
      throw new Error(`host libc _exit(${esp})`)
    },
    __stack_chk_fail: () => {
      throw new Error("host libc __stack_chk_fail")
    },
    __cxa_atexit: noop,
    __cxa_finalize: noop,
    __gmon_start__: noop,
    _ITM_RU1: noop,
    _ITM_RU4: noop,
    _ITM_addUserCommitAction: noop,
    _ITM_memcpyRnWt: noop,
    _ITM_memcpyRtWn: noop,
    _ZGTtdlPv: noop,
    _ZGTtnaj: noop,
    // Minimal dynamic-loader model: dlopen returns a non-NULL pseudo handle so
    // callers follow their handle!=NULL path, while dlsym still returns NULL
    // (no cross-module symbol table is available yet). Returned handles must
    // not be dereferenced; dlclose simply succeeds.
    dlopen: () => {
      const handle = nextDlHandle
      nextDlHandle = (nextDlHandle + 1) >>> 0
      return handle
    },
    dlmopen: () => {
      const handle = nextDlHandle
      nextDlHandle = (nextDlHandle + 1) >>> 0
      return handle
    },
    dlsym: noop,
    dlclose: noop,
    dlerror: noop,
    dladdr: (esp, ctx) => {
      const info = ctx.readArg(esp, 1)
      if (info !== 0) {
        const buf = hostBytesOf(ctx)
        const p = info >>> 0
        if (p + 16 <= buf.byteLength) {
          buf.fill(0, p, p + 16)
        }
      }
      return 0
    },
    dl_iterate_phdr: noop,
    syscall: noop,
    srand: noop,
    rand: noop,
    getppid: noop,
    alarm: noop,
    gettext: (esp, ctx) => ctx.readArg(esp, 0) | 0,
    getenv: noop,
    printf: noop,
    fprintf: noop,
    // Formatting shims do not format yet, but always NUL-terminate the output
    // buffer so callers never consume uninitialized bytes as a C string.
    sprintf: (esp, ctx) => {
      writeNul(ctx.readArg(esp, 0), ctx)
      return 0
    },
    snprintf: (esp, ctx) => {
      const dst = ctx.readArg(esp, 0)
      const size = ctx.readArg(esp, 1) >>> 0
      if (size > 0) {
        writeNul(dst, ctx)
      }
      return 0
    },
    vsnprintf: (esp, ctx) => {
      const dst = ctx.readArg(esp, 0)
      const size = ctx.readArg(esp, 1) >>> 0
      if (size > 0) {
        writeNul(dst, ctx)
      }
      return 0
    },
    vasprintf: (esp, ctx) => {
      const strp = ctx.readArg(esp, 0)
      if (strp !== 0) {
        ctx.writeU32(strp, 0)
      }
      return -1
    },
    vfprintf: noop,
    __fprintf_chk: noop,
    __printf_chk: noop,
    __sprintf_chk: (esp, ctx) => {
      writeNul(ctx.readArg(esp, 0), ctx)
      return 0
    },
    __snprintf_chk: (esp, ctx) => {
      const dst = ctx.readArg(esp, 0)
      const size = ctx.readArg(esp, 1) >>> 0
      if (size > 0) {
        writeNul(dst, ctx)
      }
      return 0
    },
    __vsprintf_chk: (esp, ctx) => {
      writeNul(ctx.readArg(esp, 0), ctx)
      return 0
    },
    __vsnprintf_chk: (esp, ctx) => {
      const dst = ctx.readArg(esp, 0)
      const size = ctx.readArg(esp, 1) >>> 0
      if (size > 0) {
        writeNul(dst, ctx)
      }
      return 0
    },
    clearerr: noop,
    setbuf: noop,
    rewind: noop,
    ungetc: failInt,
    putchar: noop,
    getchar: failInt,
    vsprintf: (esp, ctx) => {
      writeNul(ctx.readArg(esp, 0), ctx)
      return 0
    },
    __isoc99_sscanf: noop,
    __isoc99_fscanf: noop,
    sscanf: noop,
    puts: noop,
    fputs: noop,
    fputc: noop,
    fgetc: failInt,
    getc: failInt,
    putc: noop,
    fgets: noop,
    fread: noop,
    fwrite: noop,
    fopen: noop,
    fopen64: noop,
    freopen: noop,
    fclose: noop,
    fdopen: noop,
    feof: () => 1,
    ferror: noop,
    fflush: noop,
    fseek: failInt,
    ftell: failInt,
    fileno: failInt,
    setvbuf: noop,
    popen: noop,
    pclose: failInt,
    asctime: noop,
    asctime_r: noop,
    ctime_r: noop,
    gmtime: noop,
    gmtime_r: noop,
    localtime: noop,
    localtime_r: noop,
    timegm: noop,
    ioctl: failInt,
    chdir: failInt,
    getcwd: noop,
    open: failInt,
    open64: failInt,
    creat: failInt,
    read: failInt,
    write: failInt,
    close: failInt,
    lseek: failInt,
    ftruncate: failInt,
    access: failInt,
    chmod: failInt,
    chown: failInt,
    lchown: failInt,
    symlink: failInt,
    link: failInt,
    mount: failInt,
    unlink: failInt,
    mkfifo: failInt,
    rename: failInt,
    utime: failInt,
    utimes: failInt,
    realpath: noop,
    mkdir: failInt,
    rmdir: failInt,
    opendir: noop,
    closedir: noop,
    readdir: noop,
    scandir: failInt,
    readlink: failInt,
    pathconf: failInt,
    sysconf: (esp, ctx) => {
      const name = ctx.readArg(esp, 0) | 0
      if (name === 30) {
        return 4096
      } // _SC_PAGESIZE
      if (name === 84) {
        return 4
      } // _SC_NPROCESSORS_ONLN
      if (name === 85) {
        return 65_536
      } // _SC_PHYS_PAGES (256 MiB / 4 KiB)
      return -1
    },
    getrusage: (esp, ctx) => {
      const usage = ctx.readArg(esp, 1)
      if (usage !== 0) {
        const buf = hostBytesOf(ctx)
        const p = usage >>> 0
        if (p + 72 <= buf.byteLength) {
          buf.fill(0, p, p + 72)
        }
      }
      return 0
    },
    mmap: () => -1,
    munmap: noop,
    mprotect: noop,
    madvise: noop,
    strerror: (esp, ctx) => {
      if (strerrorPtr === 0) {
        strerrorPtr = allocBytes(48)
      }
      if (strerrorPtr === 0) {
        return 0
      }
      const errnum = ctx.readArg(esp, 0) | 0
      const message =
        errnum === 1
          ? "Operation not permitted"
          : errnum === 2
            ? "No such file or directory"
            : errnum === 12
              ? "Cannot allocate memory"
              : errnum === 13
                ? "Permission denied"
                : errnum === 22
                  ? "Invalid argument"
                  : errnum === 38
                    ? "Function not implemented"
                    : "Unknown error"
      const buf = hostBytesOf(ctx)
      hostCheckRange(buf, strerrorPtr, message.length + 1)
      for (let index = 0; index < message.length; index += 1) {
        buf[strerrorPtr + index] = message.charCodeAt(index) & 0xff
      }
      buf[strerrorPtr + message.length] = 0
      return strerrorPtr | 0
    },
    __xstat: failInt,
    __lxstat: failInt,
    __xstat64: failInt,
    __lxstat64: failInt,
    __xmknod: failInt,
  }
}

function wrapDirectCdecl(
  name: string,
  direct: HostDirectFunction,
  argCount: number
): HostCdeclFunction {
  return (esp, ctx) => {
    const args = new Array<number>(argCount)
    for (let index = 0; index < argCount; index += 1) {
      args[index] = ctx.readArg(esp, index)
    }
    try {
      return direct(...args) ?? 0
    } catch (error) {
      throw new Error(
        `wasm import env.${name} failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      )
    }
  }
}

export class WasmImportResolver {
  private readonly options: WasmImportResolverOptions
  private readonly cache = new WeakMap<WebAssembly.Module, WasmImportPlan>()

  constructor(options: WasmImportResolverOptions = {}) {
    this.options = options
  }

  plan(module: WebAssembly.Module): WasmImportPlan {
    const cached = this.cache.get(module)
    if (cached) {
      return cached
    }
    const runtimeNames = this.options.runtimeExportNames ?? new Set<string>()
    const hostFunctions: Record<string, HostCdeclFunction> = {}
    if (this.options.includeHostLibcShims !== false) {
      Object.assign(
        hostFunctions,
        createHostLibcShims({
          clockNs: this.options.clockNs,
          defaultStackSize: this.options.defaultStackSize,
          allocator: this.options.hostAllocator,
        })
      )
    }
    Object.assign(hostFunctions, this.options.hostFunctions ?? {})
    const cdeclArgCounts: Record<string, number> = {
      ...SDL_CDECL_ARG_COUNTS,
      ...STEAM_CDECL_ARG_COUNTS,
      ...this.options.cdeclArgCounts,
    }
    const bindings: Array<WasmImportBinding> = []
    const unresolved: Array<UnresolvedWasmImport> = []
    const runtimeSymbols = new Set<string>()
    for (const descriptor of WebAssembly.Module.imports(module)) {
      const { module: importModule, name, kind } = descriptor
      if (kind === "memory") {
        if (importModule === "env" && name === "memory") {
          bindings.push({ module: importModule, name, kind: "memory" })
        } else {
          unresolved.push({ module: importModule, name, kind })
        }
        continue
      }
      if (kind !== "function") {
        unresolved.push({ module: importModule, name, kind })
        continue
      }
      if (runtimeNames.has(name)) {
        bindings.push({ module: importModule, name, kind: "runtime" })
        runtimeSymbols.add(name)
        continue
      }
      const hostFn = hostFunctions[name]
      if (hostFn) {
        bindings.push({ module: importModule, name, kind: "host", handler: hostFn })
        continue
      }
      const hostDirect = this.options.hostDirectFunctions?.[name]
      if (hostDirect) {
        bindings.push({
          module: importModule,
          name,
          kind: "host",
          handler: wrapDirectCdecl(name, hostDirect.fn, hostDirect.argCount),
        })
        continue
      }
      const sdl = this.options.sdlImports?.[name]
      if (sdl) {
        const argCount = cdeclArgCounts[name] ?? 0
        bindings.push({
          module: importModule,
          name,
          kind: "sdl",
          direct: sdl,
          argCount,
          handler: wrapDirectCdecl(name, sdl, argCount),
        })
        continue
      }
      const steam = this.options.steamImports?.[name]
      if (steam) {
        const argCount = cdeclArgCounts[name] ?? 0
        bindings.push({
          module: importModule,
          name,
          kind: "steam",
          direct: steam,
          argCount,
          handler: wrapDirectCdecl(name, steam, argCount),
        })
        continue
      }
      unresolved.push({ module: importModule, name, kind })
      if ((this.options.unresolvedPolicy ?? "error") === "stub") {
        bindings.push({
          module: importModule,
          name,
          kind: "stub",
          stubReason: "unresolved at boot (trap stub)",
        })
      }
    }
    if (unresolved.length > 0 && (this.options.unresolvedPolicy ?? "error") === "error") {
      throw new UnresolvedWasmImportsError(unresolved)
    }
    const plan: WasmImportPlan = {
      module,
      bindings,
      unresolved,
      runtimeSymbols: [...runtimeSymbols],
    }
    this.cache.set(module, plan)
    return plan
  }

  instantiateImportObject(
    plan: WasmImportPlan,
    options: InstantiateImportOptions
  ): Record<string, Record<string, WebAssembly.ImportValue>> {
    const memory = options.memory
    if (!isSharedArrayBuffer(memory.buffer)) {
      throw new Error("wasm loader requires a shared WebAssembly.Memory")
    }
    const ctx = createHostContext(memory, this.options.clockNs ?? defaultClockNs)
    const result: Record<string, Record<string, WebAssembly.ImportValue>> = {}
    for (const binding of plan.bindings) {
      const targetModule = result[binding.module] ?? {}
      result[binding.module] = targetModule
      if (binding.kind === "memory") {
        targetModule[binding.name] = memory
        continue
      }
      if (binding.kind === "runtime") {
        const value = options.runtimeExports?.[binding.name]
        if (typeof value !== "function") {
          throw new Error(
            `wasm import ${binding.module}.${binding.name} is marked runtime but missing from runtime exports`
          )
        }
        targetModule[binding.name] = value
        continue
      }
      if (binding.kind === "stub") {
        const unresolved = { module: binding.module, name: binding.name, kind: "function" }
        targetModule[binding.name] = () => {
          this.options.onUnresolvedCall?.(unresolved)
          throw new Error(
            `unresolved wasm import called: ${binding.module}.${binding.name} (trap stub)`
          )
        }
        continue
      }
      const handler = binding.handler
      if (!handler) {
        throw new Error(`missing handler for wasm import ${binding.module}.${binding.name}`)
      }
      targetModule[binding.name] = (esp: number) => {
        const value = handler(esp | 0, ctx)
        return typeof value === "number" ? value | 0 : 0
      }
    }
    return result
  }
}

export function createWasmImportResolver(
  options: WasmImportResolverOptions = {}
): WasmImportResolver {
  return new WasmImportResolver(options)
}

export function runtimeExportNameSet(module: WebAssembly.Module): Set<string> {
  const names = new Set<string>()
  for (const entry of WebAssembly.Module.exports(module)) {
    if (entry.kind === "function") {
      names.add(entry.name)
    }
  }
  return names
}

export function createSharedHostAllocator(
  source: WasmBufferSource,
  base: number,
  size: number
): HostAllocator {
  const memory = new WasmMemory(source)
  return createBumpAllocator(memory, base, size)
}

/**
 * Process-wide atomic bump allocator over the shared host-heap region. Safe to
 * call from the Game Worker and every pool Worker concurrently (SDL/Steam shims
 * allocate strings and trampoline objects in shared linear memory).
 */
export function createSharedAtomicHostAllocator(layout: {
  readonly buffer: SharedArrayBuffer
  readonly hostHeapBase: number
  readonly hostHeapSize: number
}): HostAllocator {
  const metadataInt = layout.hostHeapBase / 4
  const start = layout.hostHeapBase + 64
  const end = start + layout.hostHeapSize
  if (layout.hostHeapSize <= 0) {
    throw new Error("shared host heap is not configured in the layout")
  }
  const ints = new Int32Array(layout.buffer)
  const memory = new WasmMemory(layout.buffer)
  return {
    alloc(requested: number): number {
      const alignedSize = (Math.max(1, requested) + 7) & ~7
      const old = Atomics.add(ints, metadataInt, alignedSize) >>> 0
      const ptr = (start + old + 7) & ~7
      if (ptr < start || ptr + alignedSize > end || ptr + alignedSize > memory.byteLength) {
        throw new RangeError("shared host allocator out of memory")
      }
      return ptr
    },
    free(): void {
      // Bump allocator: strings/trampolines live for the process lifetime.
    },
  }
}
