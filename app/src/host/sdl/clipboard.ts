import type { HostAllocator, WasmMemory } from "./memory.ts"
import type { SdlSharedState } from "./sab.ts"
import { SDL_CLIPBOARD_SEQ } from "./sab.ts"
import type { SdlHostCallbacks } from "./callbacks.ts"

export class SdlClipboard {
  private readonly memory: WasmMemory
  private readonly allocator: HostAllocator
  private readonly shared: SdlSharedState
  private readonly callbacks: SdlHostCallbacks
  private localText = ""
  private mirrorSeq = 0

  constructor(options: {
    memory: WasmMemory
    allocator: HostAllocator
    shared: SdlSharedState
    callbacks: SdlHostCallbacks
  }) {
    this.memory = options.memory
    this.allocator = options.allocator
    this.shared = options.shared
    this.callbacks = options.callbacks
    this.mirrorSeq = Atomics.load(this.shared.clipboardMeta, SDL_CLIPBOARD_SEQ)
  }

  private syncMirror(): void {
    const seq = Atomics.load(this.shared.clipboardMeta, SDL_CLIPBOARD_SEQ)
    if (seq !== this.mirrorSeq) {
      this.mirrorSeq = seq
      this.localText = this.shared.readClipboardMirror()
    }
  }

  setText(textPtr: number): number {
    if (textPtr === 0) {
      this.callbacks.setError("SDL_SetClipboardText: NULL text")
      return -1
    }
    const text = this.memory.readCString(textPtr, 65_536)
    this.localText = text
    this.shared.publishClipboard(text)
    this.mirrorSeq = Atomics.load(this.shared.clipboardMeta, SDL_CLIPBOARD_SEQ)
    this.callbacks.onClipboardText?.(text)
    return 0
  }

  getText(): number {
    this.syncMirror()
    const bytes = new TextEncoder().encode(this.localText)
    const ptr = this.allocator.alloc(bytes.byteLength + 1)
    this.memory.writeBytes(ptr, bytes)
    this.memory.setU8(ptr + bytes.byteLength, 0)
    return ptr
  }

  hasText(): number {
    this.syncMirror()
    return this.localText.length > 0 ? 1 : 0
  }

  free(ptr: number): void {
    if (ptr !== 0) {
      this.allocator.free(ptr)
    }
  }
}
