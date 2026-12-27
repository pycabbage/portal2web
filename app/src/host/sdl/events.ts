import type { WasmMemory } from "./memory.ts"
import { SDL_EVENT_BYTES } from "./structs.ts"
import type { SdlSharedState } from "./sab.ts"
import { SDL_HDR_EVENT_HEAD } from "./sab.ts"

export type EventWatchInvoker = (filter: number, userdata: number, eventPtr: number) => number

export interface SdlEventQueueOptions {
  readonly shared: SdlSharedState
  readonly memory: WasmMemory
  readonly scratchPtr: number
  readonly invokeEventWatch?: EventWatchInvoker
  readonly maxQueue?: number
}

export class SdlEventQueue {
  private readonly shared: SdlSharedState
  private readonly memory: WasmMemory
  private readonly scratchPtr: number
  private readonly invokeEventWatch?: EventWatchInvoker
  private readonly maxQueue: number
  private readonly queue: Array<Uint8Array> = []
  private readonly watches: Array<{ filter: number; userdata: number }> = []

  constructor(options: SdlEventQueueOptions) {
    this.shared = options.shared
    this.memory = options.memory
    this.scratchPtr = options.scratchPtr
    this.invokeEventWatch = options.invokeEventWatch
    this.maxQueue = options.maxQueue ?? 512
  }

  private notifyWatches(event: Uint8Array): void {
    if (!this.invokeEventWatch || this.watches.length === 0) {
      return
    }
    this.memory.writeBytes(this.scratchPtr, event)
    for (const watch of this.watches.slice()) {
      this.invokeEventWatch(watch.filter, watch.userdata, this.scratchPtr)
    }
  }

  private enqueue(event: Uint8Array, notify: boolean): boolean {
    if (this.queue.length >= this.maxQueue) {
      return false
    }
    const copy = event.slice()
    this.queue.push(copy)
    if (notify) {
      this.notifyWatches(copy)
    }
    return true
  }

  pushFromMemory(eventPtr: number): number {
    if (eventPtr === 0) {
      return 0
    }
    const event = this.memory.readBytes(eventPtr, SDL_EVENT_BYTES)
    this.drainShared()
    return this.enqueue(event, true) ? 1 : 0
  }

  drainShared(): void {
    while (this.queue.length < this.maxQueue) {
      const event = this.shared.popEvent()
      if (!event) {
        return
      }
      this.enqueue(event, true)
    }
  }

  poll(eventPtr: number): number {
    this.drainShared()
    if (this.queue.length === 0) {
      return 0
    }
    if (eventPtr !== 0) {
      const event = this.queue.shift()
      if (!event) {
        return 0
      }
      this.memory.writeBytes(eventPtr, event)
    }
    return 1
  }

  waitEventTimeout(eventPtr: number, timeoutMs: number): number {
    if (this.poll(eventPtr) !== 0) {
      return 1
    }
    if (timeoutMs <= 0) {
      return 0
    }
    const deadline = Date.now() + timeoutMs
    while (true) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        return 0
      }
      const observedHead = Atomics.load(this.shared.header, SDL_HDR_EVENT_HEAD)
      const headerChanged = this.shared.header[SDL_HDR_EVENT_HEAD] !== observedHead
      if (!headerChanged) {
        this.shared.waitForEventChange(observedHead, Math.min(remaining, 50))
      }
      if (this.poll(eventPtr) !== 0) {
        return 1
      }
    }
  }

  addWatch(filter: number, userdata: number): void {
    if (filter === 0) {
      return
    }
    this.watches.push({ filter, userdata })
  }

  delWatch(filter: number, userdata: number): void {
    const index = this.watches.findIndex(
      (watch) => watch.filter === filter && watch.userdata === userdata
    )
    if (index >= 0) {
      this.watches.splice(index, 1)
    }
  }

  watchCount(): number {
    return this.watches.length
  }
}
