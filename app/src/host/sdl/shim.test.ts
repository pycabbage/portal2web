import { describe, expect, it } from "vitest"
import { SdlShim } from "./shim.ts"
import { SDL_SYMBOLS, sdlSupportOf } from "./symbols.ts"
import { WasmMemory, createBumpAllocator } from "./memory.ts"
import { SdlSharedState, createSdlSharedBuffer } from "./sab.ts"
import {
  SDL_AUDIO_SPEC_BYTES,
  SDL_DISPLAY_MODE_BYTES,
  SDL_EVENT_BYTES,
  SDL_WINDOWEVENT,
  eventType,
  makeWindowEvent,
  readAudioSpec,
  readDisplayMode,
  writeAudioSpec,
} from "./structs.ts"

const num = (value: number | void): number => (typeof value === "number" ? value : 0)

function setup() {
  const wasmMemory = new WebAssembly.Memory({ initial: 2 })
  const memory = new WasmMemory(wasmMemory)
  const shared = new SdlSharedState(createSdlSharedBuffer())
  const allocator = createBumpAllocator(memory, 4096, 96 * 1024)
  const events: Array<string> = []
  const cursors: Array<unknown> = []
  const rumble: Array<Array<number>> = []
  const swaps: Array<number> = []
  const glContexts: Array<number> = []
  const clipboardWrites: Array<string> = []
  let watchedEvent = ""
  let audioPcm: Uint8Array | null = null
  const shim = new SdlShim({
    memory,
    shared,
    allocator,
    readFile: (path) =>
      path === "cursor.bmp"
        ? (() => {
            const bmp = new Uint8Array(58)
            const view = new DataView(bmp.buffer)
            bmp[0] = 0x42
            bmp[1] = 0x4d
            view.setUint32(10, 54, true)
            view.setUint32(14, 40, true)
            view.setInt32(18, 1, true)
            view.setInt32(22, 1, true)
            view.setUint16(26, 1, true)
            view.setUint16(28, 24, true)
            bmp.set([1, 2, 3], 54)
            return bmp
          })()
        : null,
    glProcResolver: (name) => (name === "glGetString" ? 0x12_34_56 : 0),
    invokeEventWatch: (_filter, _userdata, eventPtr) => {
      watchedEvent = String(eventType(memory.readBytes(eventPtr, SDL_EVENT_BYTES)))
      return 1
    },
    invokeAudioCallback: (_callback, _userdata, pcmPtr, length) => {
      const bytes = new Uint8Array(length)
      for (let index = 0; index < length; index += 1) {
        bytes[index] = index & 0xff
      }
      memory.writeBytes(pcmPtr, bytes)
      audioPcm = bytes
    },
    callbacks: {
      onTitle: (title) => events.push(`title:${title}`),
      onWindowUpdate: (id, width, height) => events.push(`size:${id}:${width}x${height}`),
      onFullscreen: (id, enabled) => events.push(`fullscreen:${id}:${enabled}`),
      onCursorChanged: (cursor) => cursors.push(cursor),
      onClipboardText: (text) => clipboardWrites.push(text),
      onRelativeMouseMode: (enabled) => events.push(`relative:${enabled}`),
      onWarpMouse: (x, y) => events.push(`warp:${x},${y}`),
      onRumble: (instanceId, strength, duration) => rumble.push([instanceId, strength, duration]),
      onSwapWindow: (windowPtr) => swaps.push(windowPtr),
      onGLContext: (windowPtr) => glContexts.push(windowPtr),
    },
  })
  const writeString = (value: string): number => {
    const ptr = allocator.alloc(value.length + 1)
    memory.writeCString(ptr, value)
    return ptr
  }
  return {
    shim,
    memory,
    shared,
    allocator,
    writeString,
    events,
    cursors,
    rumble,
    swaps,
    glContexts,
    clipboardWrites,
    watchedEvent: () => watchedEvent,
    audioPcm: () => audioPcm,
  }
}

describe("SdlShim", () => {
  it("exposes all 83 symbols with a support classification", () => {
    expect(SDL_SYMBOLS).toHaveLength(83)
    const { shim } = setup()
    expect(Object.keys(shim.imports).sort()).toEqual([...SDL_SYMBOLS].sort())
    for (const symbol of SDL_SYMBOLS) {
      expect(["implemented", "conditional", "stub"]).toContain(sdlSupportOf(symbol))
    }
    expect(sdlSupportOf("SDL_HapticRumblePlay")).toBe("stub")
    expect(sdlSupportOf("SDL_GL_CreateContext")).toBe("conditional")
    expect(sdlSupportOf("SDL_CreateWindow")).toBe("implemented")
    expect(shim.toImportObject("sdl").sdl).toBe(shim.imports)
  })

  it("handles core init, errors and hints", () => {
    const { shim, memory } = setup()
    const errorPtr = num(shim.imports.SDL_GetError())
    expect(memory.readCString(errorPtr)).toBe("")
    expect(shim.imports.SDL_Init(0x20)).toBe(0)
    expect(shim.imports.SDL_WasInit(0)).toBe(0x20)
    expect(shim.imports.SDL_InitSubSystem(0x10)).toBe(0)
    expect(shim.imports.SDL_WasInit(0x10)).toBe(0x10)
    shim.imports.SDL_QuitSubSystem(0x20)
    expect(shim.imports.SDL_WasInit(0)).toBe(0x10)
    const { shim: shim2, writeString } = setup()
    expect(shim2.imports.SDL_SetHint(writeString("SDL_VIDEO_X11_XRANDR"), writeString("1"))).toBe(1)
    expect(shim2.hint("SDL_VIDEO_X11_XRANDR")).toBe("1")
  })

  it("manages windows, displays, GL and Vulkan surface tokens", () => {
    const ctx = setup()
    const { shim, writeString, memory, events, swaps, glContexts } = ctx
    const title = writeString("Portal 2")
    const win = num(shim.imports.SDL_CreateWindow(title, 10, 20, 1280, 720, 0x10_00_00_08))
    expect(win).not.toBe(0)
    expect(shim.imports.SDL_GetWindowID(win)).toBeGreaterThan(0)
    expect(shim.imports.SDL_GetWindowGrab(win)).toBe(0)
    const wPtr = ctx.allocator.alloc(4)
    const hPtr = ctx.allocator.alloc(4)
    shim.imports.SDL_GetWindowSize(win, wPtr, hPtr)
    expect(memory.i32(wPtr)).toBe(1280)
    expect(memory.i32(hPtr)).toBe(720)
    shim.imports.SDL_SetWindowSize(win, 800, 600)
    expect(events).toContain("size:1:800x600")
    shim.imports.SDL_SetWindowTitle(win, writeString("New Title"))
    expect(events).toContain("title:New Title")
    expect(shim.imports.SDL_SetWindowFullscreen(win, 1)).toBe(0)
    expect(events).toContain("fullscreen:1:true")
    expect(shim.imports.SDL_SetWindowGammaRamp(win, 0, 0, 0)).toBe(0)
    expect(shim.imports.SDL_GetWindowDisplayIndex(win)).toBe(0)

    const numDisplays = num(shim.imports.SDL_GetNumVideoDisplays())
    expect(numDisplays).toBe(1)
    const rectPtr = ctx.allocator.alloc(16)
    expect(shim.imports.SDL_GetDisplayBounds(0, rectPtr)).toBe(0)
    expect(memory.i32(rectPtr + 8)).toBe(1280)
    const modePtr = ctx.allocator.alloc(SDL_DISPLAY_MODE_BYTES)
    expect(shim.imports.SDL_GetDesktopDisplayMode(0, modePtr)).toBe(0)
    expect(readDisplayMode(memory.view, modePtr).w).toBe(1280)
    expect(shim.imports.SDL_GetDisplayMode(0, 1, modePtr)).toBe(-1)
    const closestPtr = ctx.allocator.alloc(SDL_DISPLAY_MODE_BYTES)
    expect(shim.imports.SDL_GetClosestDisplayMode(0, modePtr, closestPtr)).toBe(closestPtr)
    expect(shim.imports.SDL_SetWindowDisplayMode(win, modePtr)).toBe(0)
    expect(shim.imports.SDL_GetWindowDisplayMode(win, closestPtr)).toBe(0)
    expect(memory.readCString(num(shim.imports.SDL_GetCurrentVideoDriver()))).toBe("portal2web")

    expect(shim.imports.SDL_GL_LoadLibrary(0)).toBe(0)
    expect(shim.imports.SDL_GL_SetAttribute(17, 2)).toBe(0)
    const glCtx = num(shim.imports.SDL_GL_CreateContext(win))
    expect(glCtx).not.toBe(0)
    expect(glContexts).toEqual([win])
    expect(shim.imports.SDL_GL_MakeCurrent(win, glCtx)).toBe(0)
    expect(shim.imports.SDL_GL_GetProcAddress(writeString("glGetString"))).toBe(0x12_34_56)
    expect(shim.imports.SDL_GL_GetProcAddress(writeString("missing"))).toBe(0)
    expect(memory.readCString(num(shim.imports.SDL_GetError()))).toContain("missing")
    expect(shim.imports.SDL_GL_SetSwapInterval(1)).toBe(0)
    shim.imports.SDL_GL_SwapWindow(win)
    expect(swaps).toEqual([win])
    shim.imports.SDL_GL_DeleteContext(glCtx)
    shim.imports.SDL_GL_UnloadLibrary()

    const countPtr = ctx.allocator.alloc(4)
    expect(shim.imports.SDL_Vulkan_GetInstanceExtensions(win, countPtr, 0)).toBe(1)
    const count = memory.u32(countPtr)
    expect(count).toBeGreaterThanOrEqual(1)
    const namesPtr = ctx.allocator.alloc(count * 4)
    memory.setU32(countPtr, count)
    expect(shim.imports.SDL_Vulkan_GetInstanceExtensions(win, countPtr, namesPtr)).toBe(1)
    expect(memory.readCString(memory.u32(namesPtr))).toBe("VK_KHR_surface")
    const surfacePtr = ctx.allocator.alloc(4)
    expect(shim.imports.SDL_Vulkan_CreateSurface(win, 0xa_bc, surfacePtr)).toBe(1)
    expect(memory.u32(surfacePtr)).not.toBe(0)

    shim.imports.SDL_DestroyWindow(win)
    expect(shim.imports.SDL_GetWindowDisplayIndex(win)).toBe(-1)
  })

  it("handles events, event watch, input, cursor, clipboard and BMP surfaces", () => {
    const ctx = setup()
    const { shim, memory, shared, allocator, writeString, cursors, events, clipboardWrites } = ctx
    const win = num(shim.imports.SDL_CreateWindow(writeString("w"), 0, 0, 640, 480, 8))
    const id = num(shim.imports.SDL_GetWindowID(win))
    const eventPtr = allocator.alloc(SDL_EVENT_BYTES)
    memory.writeBytes(eventPtr, makeWindowEvent({ windowID: id, event: 3, data1: 1, data2: 2 }))
    const watch = 0x90_00
    shim.imports.SDL_AddEventWatch(watch, 0x11_11)
    expect(shim.imports.SDL_PushEvent(eventPtr)).toBe(1)
    expect(ctx.watchedEvent()).toBe(String(SDL_WINDOWEVENT))
    const outPtr = allocator.alloc(SDL_EVENT_BYTES)
    expect(shim.imports.SDL_PollEvent(0)).toBe(1)
    expect(shim.imports.SDL_PollEvent(outPtr)).toBe(1)
    expect(eventType(memory.readBytes(outPtr, SDL_EVENT_BYTES))).toBe(SDL_WINDOWEVENT)
    expect(shim.imports.SDL_PollEvent(outPtr)).toBe(0)
    expect(shim.imports.SDL_WaitEventTimeout(outPtr, 0)).toBe(0)
    shim.imports.SDL_DelEventWatch(watch, 0x11_11)
    shared.pushEvent(makeWindowEvent({ windowID: id, event: 5 }))
    expect(shim.imports.SDL_PollEvent(outPtr)).toBe(1)
    shim.imports.SDL_SetModState(0x01_02)

    shared.publishInputState({ mouseX: 100, mouseY: 200, buttons: 5 })
    const xPtr = allocator.alloc(4)
    const yPtr = allocator.alloc(4)
    expect(shim.imports.SDL_GetMouseState(xPtr, yPtr)).toBe(5)
    expect(memory.i32(xPtr)).toBe(100)
    expect(memory.i32(yPtr)).toBe(200)
    shim.imports.SDL_WarpMouseInWindow(win, 7, 8)
    expect(events).toContain("warp:7,8")
    expect(shim.imports.SDL_SetRelativeMouseMode(1)).toBe(0)
    expect(events).toContain("relative:true")
    expect(shim.imports.SDL_ShowCursor(0)).toBe(0)
    expect(shim.imports.SDL_ShowCursor(-1)).toBe(0)
    expect(shim.imports.SDL_ShowCursor(1)).toBe(1)

    const systemCursor = num(shim.imports.SDL_CreateSystemCursor(11))
    expect(systemCursor).not.toBe(0)
    shim.imports.SDL_SetCursor(systemCursor)
    expect(cursors.at(-1)).toEqual({ css: "pointer", hotX: 0, hotY: 0, surface: undefined })
    expect(shim.imports.SDL_CreateSystemCursor(12)).toBe(0)

    const rw = num(shim.imports.SDL_RWFromFile(writeString("cursor.bmp"), writeString("rb")))
    const surface = num(shim.imports.SDL_LoadBMP_RW(rw, 1))
    expect(surface).not.toBe(0)
    const colorCursor = num(shim.imports.SDL_CreateColorCursor(surface, 1, 2))
    expect(colorCursor).not.toBe(0)
    shim.imports.SDL_SetWindowIcon(win, surface)
    shim.imports.SDL_SetCursor(colorCursor)
    expect(cursors.at(-1)).toMatchObject({ hotX: 1, hotY: 2 })
    shim.imports.SDL_FreeCursor(colorCursor)
    shim.imports.SDL_FreeCursor(systemCursor)
    shim.imports.SDL_FreeSurface(surface)

    expect(shim.imports.SDL_HasClipboardText()).toBe(0)
    expect(shim.imports.SDL_SetClipboardText(writeString("hello"))).toBe(0)
    expect(clipboardWrites).toEqual(["hello"])
    expect(shim.imports.SDL_HasClipboardText()).toBe(1)
    const clipPtr = num(shim.imports.SDL_GetClipboardText())
    expect(memory.readCString(clipPtr)).toBe("hello")
    shim.imports.SDL_free(clipPtr)
    shared.publishClipboard("mirror")
    const mirrorPtr = num(shim.imports.SDL_GetClipboardText())
    expect(memory.readCString(mirrorPtr)).toBe("mirror")
    shim.imports.SDL_free(mirrorPtr)
    expect(cursors.length).toBeGreaterThan(0)
  })

  it("pumps audio callbacks into the SAB PCM ring and handles gamepads/haptics", () => {
    const ctx = setup()
    const { shim, memory, shared, allocator, rumble } = ctx
    const desiredPtr = allocator.alloc(SDL_AUDIO_SPEC_BYTES)
    writeAudioSpec(memory.view, desiredPtr, {
      freq: 48_000,
      format: 0x80_10,
      channels: 2,
      silence: 0,
      samples: 512,
      padding: 0,
      size: 0,
      callback: 0x2c_8e_40,
      userdata: 0x99,
    })
    const obtainedPtr = allocator.alloc(SDL_AUDIO_SPEC_BYTES)
    const deviceId = num(shim.imports.SDL_OpenAudioDevice(0, 0, desiredPtr, obtainedPtr, 0))
    expect(deviceId).toBeGreaterThan(0)
    const obtained = readAudioSpec(memory.view, obtainedPtr)
    expect(obtained).toMatchObject({
      freq: 48_000,
      format: 0x80_10,
      channels: 2,
      samples: 512,
      callback: 0x2c_8e_40,
      userdata: 0x99,
    })
    expect(obtained.size).toBe(2048)
    expect(memory.readCString(num(shim.imports.SDL_GetCurrentAudioDriver()))).toBe("webaudio")
    shim.imports.SDL_PauseAudioDevice(deviceId, 0)
    const written = shim.pumpAudio()
    expect(written).toBe(2048)
    expect(ctx.audioPcm()?.byteLength).toBe(2048)
    expect(shim.audioRing().availableToRead()).toBe(2048)
    const out = new Uint8Array(2048)
    expect(shim.audioRing().read(out)).toBe(2048)
    expect(out[0]).toBe(0)
    expect(out[1]).toBe(1)
    shim.imports.SDL_PauseAudioDevice(deviceId, 1)
    expect(shim.pumpAudio()).toBe(0)
    shim.imports.SDL_CloseAudioDevice(deviceId)
    expect(shim.imports.SDL_OpenAudioDevice(0, 1, desiredPtr, 0, 0)).toBe(0)

    shared.writeGamepadSlot(0, {
      connected: true,
      instanceId: 12,
      buttonMask: 0x1,
      axes: [0, 32_767],
      guid: new Uint8Array(16).fill(0x0f),
      name: "Pad",
    })
    expect(shim.imports.SDL_NumJoysticks()).toBe(1)
    expect(shim.imports.SDL_IsGameController(0)).toBe(1)
    const namePtr = num(shim.imports.SDL_JoystickNameForIndex(0))
    expect(memory.readCString(namePtr)).toBe("Pad")
    const sretPtr = allocator.alloc(16)
    expect(shim.imports.SDL_JoystickGetDeviceGUID(sretPtr, 0)).toBe(sretPtr)
    expect([...memory.readBytes(sretPtr, 16)]).toEqual(new Array(16).fill(0x0f))
    const guidBuf = allocator.alloc(40)
    const word = 0x0f_0f_0f_0f
    shim.imports.SDL_JoystickGetGUIDString(word, word, word, word, guidBuf, 40)
    expect(memory.readCString(guidBuf)).toBe("0f".repeat(16))
    const joy = num(shim.imports.SDL_JoystickOpen(0))
    expect(shim.imports.SDL_JoystickInstanceID(joy)).toBe(12)
    expect(shim.imports.SDL_JoystickOpen(1)).toBe(0)
    const controller = num(shim.imports.SDL_GameControllerOpen(0))
    expect(shim.imports.SDL_GameControllerGetJoystick(controller)).not.toBe(0)
    const haptic = num(shim.imports.SDL_HapticOpenFromJoystick(joy))
    expect(haptic).not.toBe(0)
    expect(shim.imports.SDL_HapticRumbleInit(haptic)).toBe(0)
    expect(shim.imports.SDL_HapticRumblePlay(haptic, 0.5, 250)).toBe(0)
    expect(rumble).toEqual([[12, 0.5, 250]])
    shim.imports.SDL_HapticClose(haptic)
    shim.imports.SDL_GameControllerClose(controller)
    shim.imports.SDL_JoystickClose(joy)
  })
})
