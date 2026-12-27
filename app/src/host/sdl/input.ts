import type { SdlHostCallbacks } from "./callbacks.ts"
import type { WasmMemory } from "./memory.ts"
import type { SdlSharedState } from "./sab.ts"
import {
  SDL_INPUT_FLAGS,
  SDL_INPUT_FLAG_CURSOR_VISIBLE,
  SDL_INPUT_FLAG_RELATIVE_MOUSE,
  SDL_INPUT_MOD,
} from "./sab.ts"

export class SdlInput {
  private readonly memory: WasmMemory
  private readonly shared: SdlSharedState
  private readonly callbacks: SdlHostCallbacks

  constructor(options: {
    memory: WasmMemory
    shared: SdlSharedState
    callbacks: SdlHostCallbacks
  }) {
    this.memory = options.memory
    this.shared = options.shared
    this.callbacks = options.callbacks
  }

  getMouseState(xPtr: number, yPtr: number): number {
    const state = this.shared.readInputState()
    if (xPtr !== 0) {
      this.memory.setI32(xPtr, state.mouseX)
    }
    if (yPtr !== 0) {
      this.memory.setI32(yPtr, state.mouseY)
    }
    return state.buttons >>> 0
  }

  warpMouseInWindow(windowPtr: number, x: number, y: number): void {
    if (windowPtr === 0) {
      return
    }
    this.shared.publishInputState({ mouseX: x, mouseY: y })
    this.callbacks.onWarpMouse?.(x, y)
  }

  showCursor(toggle: number): number {
    const flags = Atomics.load(this.shared.input, SDL_INPUT_FLAGS)
    const visible = toggle < 0 ? (flags & SDL_INPUT_FLAG_CURSOR_VISIBLE) !== 0 : toggle !== 0
    const next = visible
      ? flags | SDL_INPUT_FLAG_CURSOR_VISIBLE
      : flags & ~SDL_INPUT_FLAG_CURSOR_VISIBLE
    this.shared.publishInputState({ flags: next })
    return visible ? 1 : 0
  }

  setRelativeMouseMode(enabled: number): number {
    const flags = Atomics.load(this.shared.input, SDL_INPUT_FLAGS)
    const active = enabled !== 0
    const next = active
      ? flags | SDL_INPUT_FLAG_RELATIVE_MOUSE
      : flags & ~SDL_INPUT_FLAG_RELATIVE_MOUSE
    this.shared.publishInputState({ flags: next })
    this.callbacks.onRelativeMouseMode?.(active)
    return 0
  }

  setModState(mod: number): void {
    Atomics.store(this.shared.input, SDL_INPUT_MOD, mod | 0)
  }

  isCursorVisible(): boolean {
    return (Atomics.load(this.shared.input, SDL_INPUT_FLAGS) & SDL_INPUT_FLAG_CURSOR_VISIBLE) !== 0
  }
}
