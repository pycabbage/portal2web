import { JobQueueField } from "./abi.ts"
import { assertBlockingWaitAllowed } from "./wasm-helpers.ts"

/**
 * Shared-memory MPMC job queue shared between wasm producers (pthread_create
 * enqueues a ThreadDesc slot index) and Worker consumers (Atomics.wait/notify
 * on the tail futex word). Uses the Vyukov bounded ring protocol.
 */
export class SharedJobQueue {
  readonly ints: Int32Array
  readonly tailIndex: number
  readonly headIndex: number
  readonly capacityIndex: number
  readonly maskIndex: number
  readonly stopIndex: number
  readonly cellBase: number
  readonly capacity: number
  readonly mask: number

  constructor(buffer: SharedArrayBuffer, baseOffset: number, capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 2 || (capacity & (capacity - 1)) !== 0) {
      throw new Error(`invalid job queue capacity: ${capacity}`)
    }
    this.ints = new Int32Array(buffer)
    this.tailIndex = (baseOffset + JobQueueField.tail) / 4
    this.headIndex = (baseOffset + JobQueueField.head) / 4
    this.capacityIndex = (baseOffset + JobQueueField.capacity) / 4
    this.maskIndex = (baseOffset + JobQueueField.mask) / 4
    this.stopIndex = (baseOffset + JobQueueField.stop) / 4
    this.cellBase = (baseOffset + JobQueueField.headerBytes) / 4
    this.capacity = capacity
    this.mask = capacity - 1
  }

  observedTail(): number {
    return Atomics.load(this.ints, this.tailIndex) >>> 0
  }

  enqueue(payload: number): boolean {
    let pos = Atomics.load(this.ints, this.tailIndex) >>> 0
    for (;;) {
      const cellIndex = this.cellBase + (pos & this.mask) * 2
      const seq = Atomics.load(this.ints, cellIndex) >>> 0
      const diff = (seq - pos) | 0
      if (diff === 0) {
        const expected = pos | 0
        if (
          Atomics.compareExchange(this.ints, this.tailIndex, expected, (pos + 1) | 0) === expected
        ) {
          break
        }
        pos = Atomics.load(this.ints, this.tailIndex) >>> 0
      } else if (diff < 0) {
        return false
      } else {
        pos = Atomics.load(this.ints, this.tailIndex) >>> 0
      }
    }
    const cellIndex = this.cellBase + (pos & this.mask) * 2
    Atomics.store(this.ints, cellIndex + 1, payload | 0)
    Atomics.store(this.ints, cellIndex, (pos + 1) | 0)
    Atomics.notify(this.ints, this.tailIndex, 1)
    return true
  }

  /** Returns a ThreadDesc slot index, or -1 when the queue is empty. */
  dequeue(): number {
    for (;;) {
      const pos = Atomics.load(this.ints, this.headIndex) >>> 0
      const cellIndex = this.cellBase + (pos & this.mask) * 2
      const seq = Atomics.load(this.ints, cellIndex) >>> 0
      const diff = (seq - ((pos + 1) >>> 0)) | 0
      if (diff === 0) {
        const expected = pos | 0
        if (
          Atomics.compareExchange(this.ints, this.headIndex, expected, (pos + 1) | 0) === expected
        ) {
          const payload = Atomics.load(this.ints, cellIndex + 1) >>> 0
          Atomics.store(this.ints, cellIndex, (pos + this.capacity) | 0)
          return payload
        }
      } else if (diff < 0) {
        return -1
      }
    }
  }

  waitOnTail(observedTail: number, timeoutMs: number): string {
    assertBlockingWaitAllowed("SharedJobQueue.waitOnTail")
    return Atomics.wait(this.ints, this.tailIndex, observedTail | 0, timeoutMs)
  }

  isStopped(): boolean {
    return Atomics.load(this.ints, this.stopIndex) !== 0
  }

  requestStop(): void {
    Atomics.store(this.ints, this.stopIndex, 1)
    Atomics.notify(this.ints, this.tailIndex, Number.MAX_SAFE_INTEGER)
  }
}
