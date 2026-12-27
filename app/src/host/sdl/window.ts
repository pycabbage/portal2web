import type { SdlCursorDescriptor, SdlHostCallbacks } from "./callbacks.ts"
import type { DecodedSurface } from "./image.ts"
import type { WasmMemory } from "./memory.ts"
import type { SdlDisplayMode, SdlRect } from "./structs.ts"
import {
  readDisplayMode,
  writeDisplayMode,
  writeRect,
  SDL_PIXELFORMAT_RGB888,
  SDL_EVENT_WINDOW_ID_OFFSET,
} from "./structs.ts"
import type { SdlSharedState } from "./sab.ts"
import { SYSTEM_CURSOR_CSS } from "./image.ts"
import type { SdlSurfaces } from "./surface.ts"

export const SDL_WINDOW_FULLSCREEN = 0x00_00_00_01
export const SDL_WINDOW_OPENGL = 0x00_00_00_02
export const SDL_WINDOW_HIDDEN = 0x00_00_00_08
export const SDL_WINDOW_BORDERLESS = 0x00_00_00_10
export const SDL_WINDOW_RESIZABLE = 0x00_00_00_20
export const SDL_WINDOW_VULKAN = 0x10_00_00_00

export interface SdlWindowState {
  readonly ptr: number
  readonly id: number
  title: string
  x: number
  y: number
  width: number
  height: number
  readonly flags: number
  displayIndex: number
  fullscreen: boolean
  bordered: boolean
  grabbed: boolean
  visible: boolean
  mode: SdlDisplayMode
}

interface CursorState {
  readonly css?: string
  readonly hotX: number
  readonly hotY: number
  readonly surface?: DecodedSurface
}

export class SdlWindows {
  private readonly memory: WasmMemory
  private readonly shared: SdlSharedState
  private readonly callbacks: SdlHostCallbacks
  private readonly surfaces: SdlSurfaces
  private readonly windows = new Map<number, SdlWindowState>()
  private readonly cursors = new Map<number, CursorState>()
  private currentCursor = 0
  private nextWindow = 1
  private nextCursor = 1

  constructor(options: {
    memory: WasmMemory
    shared: SdlSharedState
    callbacks: SdlHostCallbacks
    surfaces: SdlSurfaces
  }) {
    this.memory = options.memory
    this.shared = options.shared
    this.callbacks = options.callbacks
    this.surfaces = options.surfaces
  }

  private displayMode(): SdlDisplayMode {
    const state = this.shared.readDisplayState()
    return {
      format: SDL_PIXELFORMAT_RGB888,
      w: state.width,
      h: state.height,
      refreshRate: state.refreshRate,
      driverData: 0,
    }
  }

  createWindow(
    titlePtr: number,
    x: number,
    y: number,
    w: number,
    h: number,
    flags: number
  ): number {
    if (w <= 0 || h <= 0) {
      this.callbacks.setError("SDL_CreateWindow: width and height must be positive")
      return 0
    }
    const id = this.nextWindow++
    const ptr = 0x10_00_00 + id * 16
    const state: SdlWindowState = {
      ptr,
      id,
      title: titlePtr === 0 ? "" : this.memory.readCString(titlePtr),
      x,
      y,
      width: w,
      height: h,
      flags,
      displayIndex: 0,
      fullscreen: (flags & (SDL_WINDOW_FULLSCREEN | 0x10_01)) !== 0,
      bordered: (flags & SDL_WINDOW_BORDERLESS) === 0,
      grabbed: false,
      visible: (flags & SDL_WINDOW_HIDDEN) === 0,
      mode: this.displayMode(),
    }
    this.windows.set(ptr, state)
    return ptr
  }

  destroyWindow(windowPtr: number): void {
    this.windows.delete(windowPtr)
  }

  hasWindow(windowPtr: number): boolean {
    return this.windows.has(windowPtr)
  }

  window(windowPtr: number): SdlWindowState | undefined {
    return this.windows.get(windowPtr)
  }

  getWindowID(windowPtr: number): number {
    return this.windows.get(windowPtr)?.id ?? 0
  }

  showWindow(windowPtr: number): void {
    const window = this.windows.get(windowPtr)
    if (window) {
      window.visible = true
      this.callbacks.onWindowUpdate?.(window.id, window.width, window.height)
    }
  }

  hideWindow(windowPtr: number): void {
    const window = this.windows.get(windowPtr)
    if (window) {
      window.visible = false
    }
  }

  raiseWindow(windowPtr: number): void {
    const window = this.windows.get(windowPtr)
    if (window) {
      this.callbacks.onWindowUpdate?.(window.id, window.width, window.height)
    }
  }

  setWindowTitle(windowPtr: number, titlePtr: number): void {
    const window = this.windows.get(windowPtr)
    if (!window) {
      return
    }
    window.title = titlePtr === 0 ? "" : this.memory.readCString(titlePtr)
    this.callbacks.onTitle?.(window.title)
  }

  setWindowIcon(windowPtr: number, surfacePtr: number): void {
    if (!this.windows.has(windowPtr)) {
      return
    }
    const surface = this.surfaces.getSurface(surfacePtr)
    if (surface) {
      this.callbacks.onIcon?.(surface)
    }
  }

  setWindowPosition(windowPtr: number, x: number, y: number): void {
    const window = this.windows.get(windowPtr)
    if (window) {
      window.x = x
      window.y = y
    }
  }

  setWindowSize(windowPtr: number, w: number, h: number): void {
    const window = this.windows.get(windowPtr)
    if (!window || w <= 0 || h <= 0) {
      return
    }
    window.width = w
    window.height = h
    this.callbacks.onWindowUpdate?.(window.id, w, h)
  }

  getWindowSize(windowPtr: number, wPtr: number, hPtr: number): void {
    const window = this.windows.get(windowPtr)
    const width = window?.width ?? 0
    const height = window?.height ?? 0
    if (wPtr !== 0) {
      this.memory.setI32(wPtr, width)
    }
    if (hPtr !== 0) {
      this.memory.setI32(hPtr, height)
    }
  }

  setWindowDisplayMode(windowPtr: number, modePtr: number): number {
    const window = this.windows.get(windowPtr)
    if (!window || modePtr === 0) {
      this.callbacks.setError("SDL_SetWindowDisplayMode: invalid window or mode")
      return -1
    }
    window.mode = readDisplayMode(this.memory.view, modePtr)
    return 0
  }

  getWindowDisplayMode(windowPtr: number, modePtr: number): number {
    const window = this.windows.get(windowPtr)
    if (!window || modePtr === 0) {
      return -1
    }
    writeDisplayMode(this.memory.view, modePtr, window.mode)
    return 0
  }

  setWindowFullscreen(windowPtr: number, flags: number): number {
    const window = this.windows.get(windowPtr)
    if (!window) {
      return -1
    }
    window.fullscreen = flags !== 0
    this.callbacks.onFullscreen?.(window.id, window.fullscreen)
    return 0
  }

  setWindowBordered(windowPtr: number, bordered: number): void {
    const window = this.windows.get(windowPtr)
    if (window) {
      window.bordered = bordered !== 0
    }
  }

  setWindowGrab(windowPtr: number, grabbed: number): void {
    const window = this.windows.get(windowPtr)
    if (window) {
      window.grabbed = grabbed !== 0
    }
  }

  getWindowGrab(windowPtr: number): number {
    return this.windows.get(windowPtr)?.grabbed ? 1 : 0
  }

  setWindowGammaRamp(windowPtr: number, redPtr: number, greenPtr: number, bluePtr: number): number {
    if (!this.windows.has(windowPtr)) {
      return -1
    }
    for (const ptr of [redPtr, greenPtr, bluePtr]) {
      if (ptr !== 0) {
        this.memory.u16(ptr)
      }
    }
    return 0
  }

  getWindowDisplayIndex(windowPtr: number): number {
    return this.windows.get(windowPtr)?.displayIndex ?? -1
  }

  getNumVideoDisplays(): number {
    return this.shared.readDisplayState().count
  }

  getDisplayBounds(displayIndex: number, rectPtr: number): number {
    const state = this.shared.readDisplayState()
    if (displayIndex < 0 || displayIndex >= state.count || rectPtr === 0) {
      return -1
    }
    const rect: SdlRect = {
      x: state.x,
      y: state.y,
      w: state.width,
      h: state.height,
    }
    writeRect(this.memory.view, rectPtr, rect)
    return 0
  }

  getDesktopDisplayMode(displayIndex: number, modePtr: number): number {
    const state = this.shared.readDisplayState()
    if (displayIndex < 0 || displayIndex >= state.count || modePtr === 0) {
      return -1
    }
    writeDisplayMode(this.memory.view, modePtr, this.displayMode())
    return 0
  }

  getCurrentDisplayMode(displayIndex: number, modePtr: number): number {
    return this.getDesktopDisplayMode(displayIndex, modePtr)
  }

  getDisplayMode(displayIndex: number, modeIndex: number, modePtr: number): number {
    if (modeIndex !== 0) {
      return -1
    }
    return this.getDesktopDisplayMode(displayIndex, modePtr)
  }

  getClosestDisplayMode(displayIndex: number, modePtr: number, closestPtr: number): number {
    const state = this.shared.readDisplayState()
    if (displayIndex < 0 || displayIndex >= state.count || closestPtr === 0) {
      return 0
    }
    const requested =
      modePtr === 0 ? this.displayMode() : readDisplayMode(this.memory.view, modePtr)
    const mode: SdlDisplayMode = {
      format: requested.format === 0 ? SDL_PIXELFORMAT_RGB888 : requested.format,
      w: requested.w > 0 ? requested.w : state.width,
      h: requested.h > 0 ? requested.h : state.height,
      refreshRate: requested.refreshRate > 0 ? requested.refreshRate : state.refreshRate,
      driverData: 0,
    }
    writeDisplayMode(this.memory.view, closestPtr, mode)
    return closestPtr
  }

  createSystemCursor(id: number): number {
    if (!Number.isInteger(id) || id < 0 || id >= SYSTEM_CURSOR_CSS.length) {
      this.callbacks.setError(`SDL_CreateSystemCursor: invalid cursor id ${id}`)
      return 0
    }
    const ptr = 0x20_00_00 + this.nextCursor++ * 16
    this.cursors.set(ptr, { css: SYSTEM_CURSOR_CSS[id], hotX: 0, hotY: 0 })
    return ptr
  }

  createColorCursor(surfacePtr: number, hotX: number, hotY: number): number {
    const surface = this.surfaces.getSurface(surfacePtr)
    if (!surface) {
      this.callbacks.setError("SDL_CreateColorCursor: invalid surface")
      return 0
    }
    const ptr = 0x20_00_00 + this.nextCursor++ * 16
    this.cursors.set(ptr, { surface, hotX, hotY })
    return ptr
  }

  freeCursor(cursorPtr: number): void {
    this.cursors.delete(cursorPtr)
    if (this.currentCursor === cursorPtr) {
      this.currentCursor = 0
    }
  }

  setCursor(cursorPtr: number): void {
    if (cursorPtr !== 0 && !this.cursors.has(cursorPtr)) {
      this.callbacks.setError("SDL_SetCursor: invalid cursor")
      return
    }
    this.currentCursor = cursorPtr
    const cursor = cursorPtr === 0 ? undefined : this.cursors.get(cursorPtr)
    const descriptor: SdlCursorDescriptor = cursor
      ? {
          css: cursor.css,
          hotX: cursor.hotX,
          hotY: cursor.hotY,
          surface: cursor.surface ?? undefined,
        }
      : { css: "default" }
    this.callbacks.onCursorChanged?.(descriptor)
  }

  cursorState(): { current: number; count: number } {
    return { current: this.currentCursor, count: this.cursors.size }
  }

  windowsList(): ReadonlyArray<SdlWindowState> {
    return [...this.windows.values()]
  }

  getWindowIdOffset(): number {
    return SDL_EVENT_WINDOW_ID_OFFSET
  }
}
