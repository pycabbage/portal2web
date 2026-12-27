import type { HostAllocator, WasmMemory } from "./memory.ts"
import { allocCString } from "./memory.ts"
import {
  AudioRing,
  SDL_AUDIO_S16LSB,
  SDL_EVENT_BYTES,
  SDL_PIXELFORMAT_RGB888,
  SDL_SAB,
} from "./sab.ts"
import type { SdlSharedState } from "./sab.ts"

export type SdlImport = (...args: Array<number>) => number | void

export interface SdlShimOptions {
  readonly memory: WasmMemory
  readonly shared: SdlSharedState
  readonly allocator: HostAllocator
  readonly glProcResolver?: (name: string) => number
  readonly invokeAudioCallback?: (
    cb: number,
    u: number,
    p: number,
    len: number
  ) => void
  readonly onRumble?: (id: number, strength: number, ms: number) => void
}

const VK_EXTS = ["VK_KHR_surface", "VK_KHR_portal2web_surface"]
const ZERO_GUID = new Uint8Array(16)
const SCRATCH = 16_384
const NOOPS = (
  "SDL_ShowWindow SDL_HideWindow SDL_RaiseWindow SDL_SetWindowPosition " +
  "SDL_SetWindowBordered SDL_SetWindowTitle SDL_SetWindowIcon SDL_SetCursor " +
  "SDL_GL_SwapWindow SDL_FreeCursor SDL_FreeSurface SDL_GL_DeleteContext " +
  "SDL_GL_UnloadLibrary SDL_JoystickClose SDL_GameControllerClose " +
  "SDL_HapticClose SDL_AddEventWatch SDL_DelEventWatch " +
  "SDL_JoystickGetGUIDString"
).split(" ")
const OK0 = (
  "SDL_GL_SetAttribute SDL_GL_SetSwapInterval SDL_GL_LoadLibrary " +
  "SDL_GL_MakeCurrent SDL_SetWindowGammaRamp SDL_GetWindowDisplayIndex " +
  "SDL_SetWindowDisplayMode SDL_SetWindowFullscreen SDL_RWFromFile " +
  "SDL_LoadBMP_RW"
).split(" ")

function noop(): void {}
function ok0(): number {
  return 0
}
function fmtBytes(fmt: number): number {
  const bits = fmt & 0xff
  return bits === 8 ? 1 : bits === 32 ? 4 : 2
}

export class SdlShim {
  private readonly pumpFn: () => number
  readonly imports: Record<string, SdlImport>

  constructor(options: SdlShimOptions) {
    const { memory, shared, allocator, glProcResolver, invokeAudioCallback } =
      options
    const errPtr = allocator.alloc(64)
    const audioScratch = allocator.alloc(SCRATCH)
    memory.writeCString(errPtr, "")
    const strs = new Map<string, number>()
    const queue: Array<Uint8Array> = []
    const ring = new AudioRing(shared)
    let subMask = 0
    let nextId = 1
    let win = { ptr: 0, id: 0, w: 1280, h: 720, grab: false }
    let audioDev: {
      id: number
      fb: number
      size: number
      cb: number
      ud: number
      paused: boolean
    } | null = null

    function strPtr(v: string): number {
      let p = strs.get(v)
      if (p === undefined) {
        p = allocCString(memory, allocator, v)
        strs.set(v, p)
      }
      return p
    }
    const vkExtPtrs = VK_EXTS.map(strPtr)
    const audioDriver = strPtr("webaudio")

    this.pumpFn = () => {
      if (
        !audioDev ||
        audioDev.paused ||
        !audioDev.cb ||
        !invokeAudioCallback
      ) {
        return 0
      }
      const c = shared.audioControl
      const free = Math.max(
        0,
        shared.audioData.byteLength - (Atomics.load(c, 0) - Atomics.load(c, 1))
      )
      const chunk =
        Math.floor(
          Math.min(free, audioDev.size || SCRATCH, SCRATCH) / audioDev.fb
        ) * audioDev.fb
      if (chunk <= 0) {
        return 0
      }
      invokeAudioCallback(audioDev.cb, audioDev.ud, audioScratch, chunk)
      const n = ring.write(memory.readBytes(audioScratch, chunk))
      if (n > 0) {
        ring.setFlags(true, false)
      }
      return n
    }

    function writeMode(mp: number): number {
      if (!mp) {
        return -1
      }
      const s = shared.readDisplayState()
      ;[SDL_PIXELFORMAT_RGB888, s.width, s.height, s.refreshRate, 0].forEach(
        (n, i) => memory.setI32(mp + i * 4, n)
      )
      return 0
    }
    function displayMode(_i = 0, mp = 0): number {
      return writeMode(mp)
    }
    function initSubsystem(f = 0): number {
      subMask |= f
      return 0
    }
    function poll(p = 0): number {
      let ev = shared.popEvent()
      while (ev && queue.length < 512) {
        queue.push(ev)
        ev = shared.popEvent()
      }
      const next = p ? queue.shift() : queue[0]
      if (!next) {
        return 0
      }
      if (p) {
        memory.writeBytes(p, next)
      }
      return 1
    }
    function setFlag(bit: number, on: boolean): void {
      const f = Atomics.load(shared.input, 8)
      shared.publishInputState({ flags: on ? f | bit : f & ~bit })
    }
    function padAt(i: number) {
      const s = shared.readGamepadSlot(i)
      return s?.connected ? s : null
    }

    const imports: Record<string, SdlImport> = {
      SDL_OpenAudioDevice: (_d = 0, cap = 0, desPtr = 0, obtPtr = 0) => {
        if (cap || !desPtr) {
          return 0
        }
        const v = memory.view
        const freq = v.getInt32(desPtr, true) || 48_000
        const format = v.getUint16(desPtr + 4, true) || SDL_AUDIO_S16LSB
        const channels = v.getUint8(desPtr + 6) === 2 ? 2 : 1
        const samples = v.getUint16(desPtr + 8, true) || 1024
        const fb = fmtBytes(format) * channels
        const size = samples * fb
        const cb = v.getUint32(desPtr + 16, true)
        const ud = v.getUint32(desPtr + 20, true)
        audioDev = { id: nextId++, fb, size, cb, ud, paused: true }
        ring.configure(fb, freq, channels)
        ring.setFlags(false, true)
        if (obtPtr) {
          v.setInt32(obtPtr, freq, true)
          v.setUint16(obtPtr + 4, format, true)
          v.setUint8(obtPtr + 6, channels)
          v.setUint16(obtPtr + 8, samples, true)
          v.setUint32(obtPtr + 12, size, true)
          v.setUint32(obtPtr + 16, cb, true)
          v.setUint32(obtPtr + 20, ud, true)
        }
        return audioDev.id
      },
      SDL_CloseAudioDevice: (id = 0) => {
        if (audioDev?.id === id) {
          audioDev = null
          ring.setFlags(false, true)
        }
      },
      SDL_PauseAudioDevice: (id = 0, on = 0) => {
        if (audioDev?.id === id) {
          audioDev.paused = on !== 0
          ring.setFlags(!audioDev.paused, audioDev.paused)
        }
      },
      SDL_GetCurrentAudioDriver: () => audioDriver,
      SDL_CreateWindow: (_t = 0, _x = 0, _y = 0, w = 1280, h = 720) => {
        const id = nextId++
        win = { ptr: 0x10_00_00 + id * 16, id, w, h, grab: false }
        return win.ptr
      },
      SDL_DestroyWindow: () => {
        win.ptr = 0
      },
      SDL_GetWindowID: (p = 0) => (p === win.ptr ? win.id : 0),
      SDL_SetWindowSize: (p = 0, w = 0, h = 0) => {
        if (p === win.ptr && w > 0 && h > 0) {
          win.w = w
          win.h = h
        }
      },
      SDL_GetWindowSize: (p = 0, wp = 0, hp = 0) => {
        if (wp) {
          memory.setI32(wp, p === win.ptr ? win.w : 0)
        }
        if (hp) {
          memory.setI32(hp, p === win.ptr ? win.h : 0)
        }
      },
      SDL_GetWindowDisplayMode: (_p = 0, mp = 0) => writeMode(mp),
      SDL_GetDesktopDisplayMode: displayMode,
      SDL_GetCurrentDisplayMode: displayMode,
      SDL_GetDisplayMode: (_i = 0, mi = 0, mp = 0) =>
        mi === 0 ? writeMode(mp) : -1,
      SDL_GetClosestDisplayMode: (_i = 0, _mp = 0, cp = 0) =>
        writeMode(cp) === 0 ? cp : 0,
      SDL_SetWindowGrab: (_p = 0, g = 0) => {
        win.grab = g !== 0
      },
      SDL_GetWindowGrab: () => (win.grab ? 1 : 0),
      SDL_GetNumVideoDisplays: () => shared.readDisplayState().count,
      SDL_GetDisplayBounds: (_i = 0, rp = 0) => {
        if (!rp) {
          return -1
        }
        const s = shared.readDisplayState()
        ;[s.x, s.y, s.width, s.height].forEach((n, i) =>
          memory.setI32(rp + i * 4, n)
        )
        return 0
      },
      SDL_CreateSystemCursor: (id = 0) => 0x20_00_00 + id,
      SDL_CreateColorCursor: (sp = 0) => (sp ? 0x20_00_00 : 0),
      SDL_GL_GetProcAddress: (np = 0) =>
        np ? (glProcResolver?.(memory.readCString(np, 256)) ?? 0) : 0,
      SDL_GL_CreateContext: (wp = 0) =>
        wp === win.ptr ? 0x40_00_00 + nextId++ : 0,
      SDL_Vulkan_GetInstanceExtensions: (wp = 0, cp = 0, np = 0) => {
        if (wp !== win.ptr || !cp) {
          return 0
        }
        if (np) {
          for (
            let i = 0;
            i < Math.min(memory.u32(cp), VK_EXTS.length);
            i += 1
          ) {
            memory.setU32(np + i * 4, vkExtPtrs[i])
          }
        }
        memory.setU32(cp, VK_EXTS.length)
        return 1
      },
      SDL_Vulkan_CreateSurface: (wp = 0, _inst = 0, sp = 0) => {
        if (wp !== win.ptr || !sp) {
          return 0
        }
        memory.setU32(sp, 0x70_00 + nextId++)
        return 1
      },
      SDL_GetCurrentVideoDriver: () => strPtr("portal2web"),
      SDL_GetError: () => errPtr,
      SDL_Init: initSubsystem,
      SDL_InitSubSystem: initSubsystem,
      SDL_QuitSubSystem: (f = 0) => {
        subMask &= ~f
      },
      SDL_WasInit: (f = 0) => (f ? subMask & f : subMask) >>> 0,
      SDL_SetHint: () => 1,
      SDL_PollEvent: poll,
      SDL_PushEvent: (p = 0) => {
        if (!p || queue.length >= 512) {
          return 0
        }
        queue.push(memory.readBytes(p, SDL_EVENT_BYTES))
        return 1
      },
      SDL_WaitEventTimeout: (p = 0) => poll(p),
      SDL_GetMouseState: (xp = 0, yp = 0) => {
        const s = shared.readInputState()
        if (xp) {
          memory.setI32(xp, s.mouseX)
        }
        if (yp) {
          memory.setI32(yp, s.mouseY)
        }
        return s.buttons >>> 0
      },
      SDL_SetModState: (m = 0) => {
        Atomics.store(shared.input, 7, m | 0)
      },
      SDL_SetRelativeMouseMode: (on = 0) => {
        setFlag(1, on !== 0)
        return 0
      },
      SDL_ShowCursor: (t = 0) => {
        const vis = t < 0 ? (Atomics.load(shared.input, 8) & 2) !== 0 : t !== 0
        setFlag(2, vis)
        return vis ? 1 : 0
      },
      SDL_WarpMouseInWindow: (w = 0, x = 0, y = 0) => {
        if (w) {
          shared.publishInputState({ mouseX: x, mouseY: y })
        }
      },
      SDL_GetClipboardText: () =>
        allocCString(memory, allocator, shared.readClipboardMirror()),
      SDL_HasClipboardText: () => (shared.readClipboardMirror() ? 1 : 0),
      SDL_SetClipboardText: (p = 0) => {
        if (!p) {
          return -1
        }
        shared.publishClipboard(memory.readCString(p, 65_536))
        return 0
      },
      SDL_free: (p = 0) => {
        if (p) {
          allocator.free(p)
        }
      },
      SDL_NumJoysticks: () =>
        Array.from({ length: SDL_SAB.padMax }, (_, i) => padAt(i)).filter(
          Boolean
        ).length,
      SDL_IsGameController: (i = 0) => (padAt(i) ? 1 : 0),
      SDL_JoystickNameForIndex: (i = 0) =>
        padAt(i) ? strPtr(padAt(i)?.name || "Web Gamepad") : 0,
      SDL_JoystickOpen: (i = 0) => (padAt(i) ? 0x30_00_00 + i : 0),
      SDL_JoystickInstanceID: (j = 0) =>
        padAt(j - 0x30_00_00)?.instanceId ?? -1,
      SDL_JoystickGetDeviceGUID: (sret = 0, i = 0) => {
        memory.writeBytes(sret, (padAt(i)?.guid ?? ZERO_GUID).subarray(0, 16))
        return sret
      },
      SDL_GameControllerOpen: (i = 0) => (padAt(i) ? 0x32_00_00 + i : 0),
      SDL_GameControllerGetJoystick: (c = 0) => (c ? c - 0x2_00_00 : 0),
      SDL_HapticOpenFromJoystick: (j = 0) =>
        padAt(j - 0x30_00_00) ? j + 0x4_00_00 : 0,
      SDL_HapticRumbleInit: (h = 0) => (padAt(h - 0x34_00_00) ? 0 : -1),
      SDL_HapticRumblePlay: (h = 0, str = 0, ms = 0) => {
        const pad = padAt(h - 0x34_00_00)
        if (!pad) {
          return -1
        }
        options.onRumble?.(
          pad.instanceId,
          Math.max(0, Math.min(1, Number.isFinite(str) ? str : 0)),
          Math.max(0, ms >>> 0)
        )
        return 0
      },
    }
    for (const k of NOOPS) {
      imports[k] = noop
    }
    for (const k of OK0) {
      imports[k] = ok0
    }
    this.imports = imports
  }

  pumpAudio(): number {
    return this.pumpFn()
  }
}
