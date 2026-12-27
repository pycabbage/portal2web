import type { SdlHostCallbacks } from "./callbacks.ts"
import { SdlAudio } from "./audio.ts"
import type { AudioCallbackInvoker } from "./audio.ts"
import { SdlClipboard } from "./clipboard.ts"
import { SdlEventQueue } from "./events.ts"
import type { EventWatchInvoker } from "./events.ts"
import { SdlGamepads } from "./gamepad.ts"
import { SdlGl } from "./gl.ts"
import { SdlInput } from "./input.ts"
import type { HostAllocator, WasmMemory } from "./memory.ts"
import type { SdlSharedState } from "./sab.ts"
import { SdlSurfaces } from "./surface.ts"
import { SDL_SYMBOLS } from "./symbols.ts"
import type { SdlSymbol } from "./symbols.ts"
import { SdlVulkan } from "./vulkan.ts"
import { SdlWindows } from "./window.ts"

export type SdlImport = (...args: Array<number>) => number | void

export interface SdlShimOptions {
  readonly memory: WasmMemory
  readonly shared: SdlSharedState
  readonly allocator: HostAllocator
  readonly readFile?: (path: string) => Uint8Array | null
  readonly glProcResolver?: (name: string) => number
  readonly invokeEventWatch?: EventWatchInvoker
  readonly invokeAudioCallback?: AudioCallbackInvoker
  readonly callbacks?: Partial<Omit<SdlHostCallbacks, "setError">>
}

const SUBSYSTEM_BITS: ReadonlyArray<number> = [
  0x1, 0x10, 0x20, 0x2_00, 0x40_00, 0x10_00, 0x20_00, 0x80_00,
]

const readArg = (args: Array<number>, index: number): number => args[index] ?? 0

export class SdlShim {
  private readonly memory: WasmMemory
  private readonly allocator: HostAllocator
  private readonly callbacks: SdlHostCallbacks
  private readonly errorPtr: number
  private readonly persistentStrings = new Map<string, number>()
  private readonly subsystemRefs = new Map<number, number>()
  private readonly hints = new Map<string, string>()
  private readonly surfaces: SdlSurfaces
  private readonly windows: SdlWindows
  private readonly events: SdlEventQueue
  private readonly input: SdlInput
  private readonly clipboard: SdlClipboard
  private readonly audio: SdlAudio
  private readonly gl: SdlGl
  private readonly vulkan: SdlVulkan
  private readonly gamepads: SdlGamepads
  readonly imports: Record<SdlSymbol, SdlImport>

  constructor(options: SdlShimOptions) {
    this.memory = options.memory
    this.allocator = options.allocator
    this.errorPtr = options.allocator.alloc(512)
    this.memory.writeCString(this.errorPtr, "")
    this.callbacks = {
      ...options.callbacks,
      setError: (message: string) => this.setError(message),
    }
    this.surfaces = new SdlSurfaces({
      memory: this.memory,
      callbacks: this.callbacks,
      readFile: options.readFile,
    })
    this.windows = new SdlWindows({
      memory: this.memory,
      shared: options.shared,
      callbacks: this.callbacks,
      surfaces: this.surfaces,
    })
    this.events = new SdlEventQueue({
      shared: options.shared,
      memory: this.memory,
      scratchPtr: options.allocator.alloc(56),
      invokeEventWatch: options.invokeEventWatch,
    })
    this.input = new SdlInput({
      memory: this.memory,
      shared: options.shared,
      callbacks: this.callbacks,
    })
    this.clipboard = new SdlClipboard({
      memory: this.memory,
      allocator: options.allocator,
      shared: options.shared,
      callbacks: this.callbacks,
    })
    this.audio = new SdlAudio({
      memory: this.memory,
      shared: options.shared,
      allocator: options.allocator,
      callbacks: this.callbacks,
      driverPtr: this.stringPtr("webaudio"),
      invokeAudioCallback: options.invokeAudioCallback,
    })
    this.gl = new SdlGl({
      memory: this.memory,
      callbacks: this.callbacks,
      hasWindow: (windowPtr) => this.windows.hasWindow(windowPtr),
      glProcResolver: options.glProcResolver,
    })
    this.vulkan = new SdlVulkan({
      memory: this.memory,
      allocator: options.allocator,
      callbacks: this.callbacks,
      hasWindow: (windowPtr) => this.windows.hasWindow(windowPtr),
    })
    this.gamepads = new SdlGamepads({
      memory: this.memory,
      shared: options.shared,
      callbacks: this.callbacks,
      allocator: options.allocator,
    })
    this.imports = this.createImports()
  }

  private stringPtr(value: string): number {
    const cached = this.persistentStrings.get(value)
    if (cached !== undefined) {
      return cached
    }
    const bytes = new TextEncoder().encode(value)
    const ptr = this.allocator.alloc(bytes.byteLength + 1)
    this.memory.writeBytes(ptr, bytes)
    this.memory.setU8(ptr + bytes.byteLength, 0)
    this.persistentStrings.set(value, ptr)
    return ptr
  }

  private setError(message: string): void {
    this.memory.writeCString(this.errorPtr, message, 512)
  }

  private getError(): number {
    return this.errorPtr
  }

  private initSubSystem(flags: number): number {
    for (const bit of SUBSYSTEM_BITS) {
      if ((flags & bit) !== 0) {
        this.subsystemRefs.set(bit, (this.subsystemRefs.get(bit) ?? 0) + 1)
      }
    }
    return 0
  }

  private wasInit(flags: number): number {
    let mask = 0
    for (const bit of SUBSYSTEM_BITS) {
      if ((this.subsystemRefs.get(bit) ?? 0) > 0) {
        mask |= bit
      }
    }
    return (flags === 0 ? mask : mask & flags) >>> 0
  }

  private quitSubSystem(flags: number): void {
    for (const bit of SUBSYSTEM_BITS) {
      if ((flags & bit) !== 0) {
        const next = (this.subsystemRefs.get(bit) ?? 0) - 1
        if (next <= 0) {
          this.subsystemRefs.delete(bit)
        } else {
          this.subsystemRefs.set(bit, next)
        }
      }
    }
  }

  private setHint(namePtr: number, valuePtr: number): number {
    const name = this.memory.readCString(namePtr, 256)
    if (name.length > 0) {
      this.hints.set(name, this.memory.readCString(valuePtr, 1024))
    }
    return 1
  }

  hint(name: string): string | undefined {
    return this.hints.get(name)
  }

  toImportObject(moduleName = "env"): Record<string, Record<string, SdlImport>> {
    return { [moduleName]: this.imports }
  }

  pumpAudio(): number {
    return this.audio.pump()
  }

  audioRing(): ReturnType<SdlAudio["ringState"]> {
    return this.audio.ringState()
  }

  private createImports(): Record<SdlSymbol, SdlImport> {
    return {
      SDL_AddEventWatch: (...x) => this.events.addWatch(readArg(x, 0), readArg(x, 1)),
      SDL_CloseAudioDevice: (...x) => this.audio.close(readArg(x, 0)),
      SDL_CreateColorCursor: (...x) =>
        this.windows.createColorCursor(readArg(x, 0), readArg(x, 1), readArg(x, 2)),
      SDL_CreateSystemCursor: (...x) => this.windows.createSystemCursor(readArg(x, 0)),
      SDL_CreateWindow: (...x) =>
        this.windows.createWindow(
          readArg(x, 0),
          readArg(x, 1),
          readArg(x, 2),
          readArg(x, 3),
          readArg(x, 4),
          readArg(x, 5)
        ),
      SDL_DelEventWatch: (...x) => this.events.delWatch(readArg(x, 0), readArg(x, 1)),
      SDL_DestroyWindow: (...x) => this.windows.destroyWindow(readArg(x, 0)),
      SDL_FreeCursor: (...x) => this.windows.freeCursor(readArg(x, 0)),
      SDL_FreeSurface: (...x) => this.surfaces.freeSurface(readArg(x, 0)),
      SDL_GL_CreateContext: (...x) => this.gl.createContext(readArg(x, 0)),
      SDL_GL_DeleteContext: (...x) => this.gl.deleteContext(readArg(x, 0)),
      SDL_GL_GetProcAddress: (...x) => this.gl.getProcAddress(readArg(x, 0)),
      SDL_GL_LoadLibrary: (...x) => this.gl.loadLibrary(readArg(x, 0)),
      SDL_GL_MakeCurrent: (...x) => this.gl.makeCurrent(readArg(x, 0), readArg(x, 1)),
      SDL_GL_SetAttribute: (...x) => this.gl.setAttribute(readArg(x, 0), readArg(x, 1)),
      SDL_GL_SetSwapInterval: (...x) => this.gl.setSwapInterval(readArg(x, 0)),
      SDL_GL_SwapWindow: (...x) => this.gl.swapWindow(readArg(x, 0)),
      SDL_GL_UnloadLibrary: () => this.gl.unloadLibrary(),
      SDL_GameControllerClose: (...x) => this.gamepads.gameControllerClose(readArg(x, 0)),
      SDL_GameControllerGetJoystick: (...x) =>
        this.gamepads.gameControllerGetJoystick(readArg(x, 0)),
      SDL_GameControllerOpen: (...x) => this.gamepads.gameControllerOpen(readArg(x, 0)),
      SDL_GetClipboardText: () => this.clipboard.getText(),
      SDL_GetClosestDisplayMode: (...x) =>
        this.windows.getClosestDisplayMode(readArg(x, 0), readArg(x, 1), readArg(x, 2)),
      SDL_GetCurrentAudioDriver: () => this.audio.currentDriver(),
      SDL_GetCurrentDisplayMode: (...x) =>
        this.windows.getCurrentDisplayMode(readArg(x, 0), readArg(x, 1)),
      SDL_GetCurrentVideoDriver: () => this.stringPtr("portal2web"),
      SDL_GetDesktopDisplayMode: (...x) =>
        this.windows.getDesktopDisplayMode(readArg(x, 0), readArg(x, 1)),
      SDL_GetDisplayBounds: (...x) => this.windows.getDisplayBounds(readArg(x, 0), readArg(x, 1)),
      SDL_GetDisplayMode: (...x) =>
        this.windows.getDisplayMode(readArg(x, 0), readArg(x, 1), readArg(x, 2)),
      SDL_GetError: () => this.getError(),
      SDL_GetMouseState: (...x) => this.input.getMouseState(readArg(x, 0), readArg(x, 1)),
      SDL_GetNumVideoDisplays: () => this.windows.getNumVideoDisplays(),
      SDL_GetWindowDisplayIndex: (...x) => this.windows.getWindowDisplayIndex(readArg(x, 0)),
      SDL_GetWindowDisplayMode: (...x) =>
        this.windows.getWindowDisplayMode(readArg(x, 0), readArg(x, 1)),
      SDL_GetWindowGrab: (...x) => this.windows.getWindowGrab(readArg(x, 0)),
      SDL_GetWindowID: (...x) => this.windows.getWindowID(readArg(x, 0)),
      SDL_GetWindowSize: (...x) =>
        this.windows.getWindowSize(readArg(x, 0), readArg(x, 1), readArg(x, 2)),
      SDL_HapticClose: (...x) => this.gamepads.hapticClose(readArg(x, 0)),
      SDL_HapticOpenFromJoystick: (...x) => this.gamepads.hapticOpenFromJoystick(readArg(x, 0)),
      SDL_HapticRumbleInit: (...x) => this.gamepads.hapticRumbleInit(readArg(x, 0)),
      SDL_HapticRumblePlay: (...x) =>
        this.gamepads.hapticRumblePlay(readArg(x, 0), readArg(x, 1), readArg(x, 2)),
      SDL_HasClipboardText: () => this.clipboard.hasText(),
      SDL_HideWindow: (...x) => this.windows.hideWindow(readArg(x, 0)),
      SDL_Init: (...x) => this.initSubSystem(readArg(x, 0)),
      SDL_InitSubSystem: (...x) => this.initSubSystem(readArg(x, 0)),
      SDL_IsGameController: (...x) => this.gamepads.isGameController(readArg(x, 0)),
      SDL_JoystickClose: (...x) => this.gamepads.joystickClose(readArg(x, 0)),
      SDL_JoystickGetDeviceGUID: (...x) =>
        this.gamepads.joystickGetDeviceGUID(readArg(x, 0), readArg(x, 1)),
      SDL_JoystickGetGUIDString: (...x) =>
        this.gamepads.joystickGetGUIDString(
          readArg(x, 0),
          readArg(x, 1),
          readArg(x, 2),
          readArg(x, 3),
          readArg(x, 4),
          readArg(x, 5)
        ),
      SDL_JoystickInstanceID: (...x) => this.gamepads.joystickInstanceID(readArg(x, 0)),
      SDL_JoystickNameForIndex: (...x) => this.gamepads.joystickNameForIndex(readArg(x, 0)),
      SDL_JoystickOpen: (...x) => this.gamepads.joystickOpen(readArg(x, 0)),
      SDL_LoadBMP_RW: (...x) => this.surfaces.loadBmpRw(readArg(x, 0), readArg(x, 1)),
      SDL_NumJoysticks: () => this.gamepads.numJoysticks(),
      SDL_OpenAudioDevice: (...x) =>
        this.audio.open(readArg(x, 0), readArg(x, 1), readArg(x, 2), readArg(x, 3), readArg(x, 4)),
      SDL_PauseAudioDevice: (...x) => this.audio.pause(readArg(x, 0), readArg(x, 1)),
      SDL_PollEvent: (...x) => this.events.poll(readArg(x, 0)),
      SDL_PushEvent: (...x) => this.events.pushFromMemory(readArg(x, 0)),
      SDL_QuitSubSystem: (...x) => this.quitSubSystem(readArg(x, 0)),
      SDL_RWFromFile: (...x) => this.surfaces.rwFromFile(readArg(x, 0), readArg(x, 1)),
      SDL_RaiseWindow: (...x) => this.windows.raiseWindow(readArg(x, 0)),
      SDL_SetClipboardText: (...x) => this.clipboard.setText(readArg(x, 0)),
      SDL_SetCursor: (...x) => this.windows.setCursor(readArg(x, 0)),
      SDL_SetHint: (...x) => this.setHint(readArg(x, 0), readArg(x, 1)),
      SDL_SetModState: (...x) => this.input.setModState(readArg(x, 0)),
      SDL_SetRelativeMouseMode: (...x) => this.input.setRelativeMouseMode(readArg(x, 0)),
      SDL_SetWindowBordered: (...x) => this.windows.setWindowBordered(readArg(x, 0), readArg(x, 1)),
      SDL_SetWindowDisplayMode: (...x) =>
        this.windows.setWindowDisplayMode(readArg(x, 0), readArg(x, 1)),
      SDL_SetWindowFullscreen: (...x) =>
        this.windows.setWindowFullscreen(readArg(x, 0), readArg(x, 1)),
      SDL_SetWindowGammaRamp: (...x) =>
        this.windows.setWindowGammaRamp(readArg(x, 0), readArg(x, 1), readArg(x, 2), readArg(x, 3)),
      SDL_SetWindowGrab: (...x) => this.windows.setWindowGrab(readArg(x, 0), readArg(x, 1)),
      SDL_SetWindowIcon: (...x) => this.windows.setWindowIcon(readArg(x, 0), readArg(x, 1)),
      SDL_SetWindowPosition: (...x) =>
        this.windows.setWindowPosition(readArg(x, 0), readArg(x, 1), readArg(x, 2)),
      SDL_SetWindowSize: (...x) =>
        this.windows.setWindowSize(readArg(x, 0), readArg(x, 1), readArg(x, 2)),
      SDL_SetWindowTitle: (...x) => this.windows.setWindowTitle(readArg(x, 0), readArg(x, 1)),
      SDL_ShowCursor: (...x) => this.input.showCursor(readArg(x, 0)),
      SDL_ShowWindow: (...x) => this.windows.showWindow(readArg(x, 0)),
      SDL_Vulkan_CreateSurface: (...x) =>
        this.vulkan.createSurface(readArg(x, 0), readArg(x, 1), readArg(x, 2)),
      SDL_Vulkan_GetInstanceExtensions: (...x) =>
        this.vulkan.getInstanceExtensions(readArg(x, 0), readArg(x, 1), readArg(x, 2)),
      SDL_WaitEventTimeout: (...x) => this.events.waitEventTimeout(readArg(x, 0), readArg(x, 1)),
      SDL_WarpMouseInWindow: (...x) =>
        this.input.warpMouseInWindow(readArg(x, 0), readArg(x, 1), readArg(x, 2)),
      SDL_WasInit: (...x) => this.wasInit(readArg(x, 0)),
      SDL_free: (...x) => this.clipboard.free(readArg(x, 0)),
    }
  }
}

export { SDL_SYMBOLS }
export type { SdlSymbol }
