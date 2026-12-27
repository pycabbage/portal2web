import type { SdlHostCallbacks } from "./callbacks.ts"
import type { WasmMemory } from "./memory.ts"

export class SdlGl {
  private readonly memory: WasmMemory
  private readonly callbacks: SdlHostCallbacks
  private readonly hasWindow: (windowPtr: number) => boolean
  private readonly glProcResolver?: (name: string) => number
  private readonly attributes = new Map<number, number>()
  private readonly contexts = new Map<number, number>()
  private loaded = false
  private currentContext = 0
  private swapInterval = 0
  private nextContext = 1

  constructor(options: {
    memory: WasmMemory
    callbacks: SdlHostCallbacks
    hasWindow: (windowPtr: number) => boolean
    glProcResolver?: (name: string) => number
  }) {
    this.memory = options.memory
    this.callbacks = options.callbacks
    this.hasWindow = options.hasWindow
    this.glProcResolver = options.glProcResolver
  }

  loadLibrary(pathPtr: number): number {
    void pathPtr
    this.loaded = true
    return 0
  }

  unloadLibrary(): void {
    this.loaded = false
    this.contexts.clear()
    this.currentContext = 0
  }

  getProcAddress(namePtr: number): number {
    if (!this.loaded) {
      this.callbacks.setError("SDL_GL_GetProcAddress: GL library is not loaded")
      return 0
    }
    const name = this.memory.readCString(namePtr, 256)
    const proc = this.glProcResolver?.(name) ?? 0
    if (proc === 0) {
      this.callbacks.setError(`SDL_GL_GetProcAddress: missing ${name}`)
    }
    return proc
  }

  setAttribute(attribute: number, value: number): number {
    this.attributes.set(attribute, value)
    return 0
  }

  createContext(windowPtr: number): number {
    if (!this.hasWindow(windowPtr)) {
      this.callbacks.setError("SDL_GL_CreateContext: invalid window")
      return 0
    }
    const token = 0x40_00_00 + this.nextContext++
    this.contexts.set(token, windowPtr)
    this.currentContext = token
    this.callbacks.onGLContext?.(windowPtr)
    return token
  }

  deleteContext(contextPtr: number): void {
    if (contextPtr === 0) {
      return
    }
    this.contexts.delete(contextPtr)
    if (this.currentContext === contextPtr) {
      this.currentContext = 0
    }
  }

  makeCurrent(windowPtr: number, contextPtr: number): number {
    if (windowPtr !== 0 && !this.hasWindow(windowPtr)) {
      return -1
    }
    if (contextPtr !== 0 && !this.contexts.has(contextPtr)) {
      return -1
    }
    this.currentContext = contextPtr
    return 0
  }

  setSwapInterval(interval: number): number {
    this.swapInterval = interval
    return 0
  }

  swapWindow(windowPtr: number): void {
    if (this.hasWindow(windowPtr)) {
      this.callbacks.onSwapWindow?.(windowPtr)
    }
  }

  state(): { loaded: boolean; currentContext: number; swapInterval: number } {
    return {
      loaded: this.loaded,
      currentContext: this.currentContext,
      swapInterval: this.swapInterval,
    }
  }

  attribute(attribute: number): number {
    return this.attributes.get(attribute) ?? 0
  }
}
