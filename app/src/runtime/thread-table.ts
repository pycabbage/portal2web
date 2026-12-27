import {
  asThreadState,
  RuntimeError,
  ThreadDescField,
  THREAD_DESC_SIZE,
  ThreadState,
} from "./abi.ts"
import type { ThreadStateValue } from "./abi.ts"
import { assertBlockingWaitAllowed } from "./wasm-helpers.ts"

export interface ThreadDescSnapshot {
  readonly slot: number
  readonly tid: number
  readonly state: ThreadStateValue
  readonly entryAddr: number
  readonly arg: number
  readonly stackBase: number
  readonly stackSize: number
  readonly stackTop: number
  readonly tlsBlock: number
  readonly tlsSize: number
  readonly fsBase: number
  readonly gsBase: number
  readonly detach: number
  readonly exited: number
  readonly result: number
  readonly joinFutex: number
  readonly namePtr: number
  readonly serviceStackTop: number
  readonly tlsTp: number
}

export type ThreadJoinResult =
  | { readonly status: "ok"; readonly result: number }
  | { readonly status: "error"; readonly code: number }
  | { readonly status: "timeout" }

/**
 * TypeScript view of the shared ThreadDesc table. The wasm runtime performs
 * the pthread_create/join/detach state transitions on the same table; these
 * mirror helpers are used by the Worker idle loop (STARTING->RUNNING) and by
 * host-side coordination/tests.
 */
export class ThreadTable {
  readonly ints: Int32Array
  readonly descBase: number
  readonly descCount: number
  readonly descStride: number
  readonly strideWords: number

  constructor(
    buffer: SharedArrayBuffer,
    descBase: number,
    descCount: number,
    descStride = THREAD_DESC_SIZE
  ) {
    if (descStride % 4 !== 0) {
      throw new Error(`descStride must be 4-byte aligned: ${descStride}`)
    }
    this.ints = new Int32Array(buffer)
    this.descBase = descBase
    this.descCount = descCount
    this.descStride = descStride
    this.strideWords = descStride / 4
  }

  private baseWord(slot: number): number {
    return this.descBase / 4 + slot * this.strideWords
  }

  private fieldWord(slot: number, byteOffset: number): number {
    return this.baseWord(slot) + byteOffset / 4
  }

  read(slot: number): ThreadDescSnapshot {
    if (slot < 0 || slot >= this.descCount) {
      throw new Error(`invalid thread slot: ${slot}`)
    }
    const b = this.baseWord(slot)
    const state = asThreadState(Atomics.load(this.ints, b + ThreadDescField.state / 4))
    return {
      slot,
      tid: Atomics.load(this.ints, b + ThreadDescField.tid / 4) >>> 0,
      state,
      entryAddr: Atomics.load(this.ints, b + ThreadDescField.entryAddr / 4) >>> 0,
      arg: Atomics.load(this.ints, b + ThreadDescField.arg / 4) >>> 0,
      stackBase: Atomics.load(this.ints, b + ThreadDescField.stackBase / 4) >>> 0,
      stackSize: Atomics.load(this.ints, b + ThreadDescField.stackSize / 4) >>> 0,
      stackTop: Atomics.load(this.ints, b + ThreadDescField.stackTop / 4) >>> 0,
      tlsBlock: Atomics.load(this.ints, b + ThreadDescField.tlsBlock / 4) >>> 0,
      tlsSize: Atomics.load(this.ints, b + ThreadDescField.tlsSize / 4) >>> 0,
      fsBase: Atomics.load(this.ints, b + ThreadDescField.fsBase / 4) >>> 0,
      gsBase: Atomics.load(this.ints, b + ThreadDescField.gsBase / 4) >>> 0,
      detach: Atomics.load(this.ints, b + ThreadDescField.detach / 4) >>> 0,
      exited: Atomics.load(this.ints, b + ThreadDescField.exited / 4) >>> 0,
      result: Atomics.load(this.ints, b + ThreadDescField.result / 4) | 0,
      joinFutex: Atomics.load(this.ints, b + ThreadDescField.joinFutex / 4) >>> 0,
      namePtr: Atomics.load(this.ints, b + ThreadDescField.namePtr / 4) >>> 0,
      serviceStackTop: Atomics.load(this.ints, b + ThreadDescField.serviceStackTop / 4) >>> 0,
      tlsTp: Atomics.load(this.ints, b + ThreadDescField.tlsTp / 4) >>> 0,
    }
  }

  state(slot: number): ThreadStateValue {
    return asThreadState(Atomics.load(this.ints, this.fieldWord(slot, ThreadDescField.state)))
  }

  findByTid(tid: number): number {
    if (tid === 0) {
      return -1
    }
    for (let slot = 0; slot < this.descCount; slot += 1) {
      const base = this.baseWord(slot)
      const state = Atomics.load(this.ints, base + ThreadDescField.state / 4)
      if (state === ThreadState.FREE) {
        continue
      }
      if (Atomics.load(this.ints, base + ThreadDescField.tid / 4) >>> 0 === tid) {
        return slot
      }
    }
    return -1
  }

  /** STARTING -> RUNNING transition performed when a Worker picks a job. */
  beginRun(slot: number): boolean {
    const stateIndex = this.fieldWord(slot, ThreadDescField.state)
    return (
      Atomics.compareExchange(this.ints, stateIndex, ThreadState.STARTING, ThreadState.RUNNING) ===
      ThreadState.STARTING
    )
  }

  /** RUNNING/STARTING -> EXITED plus join/detach reaping (TS mirror). */
  finish(slot: number, result: number): boolean {
    const stateIndex = this.fieldWord(slot, ThreadDescField.state)
    const state = Atomics.load(this.ints, stateIndex)
    if (state === ThreadState.EXITED) {
      return false
    }
    Atomics.store(this.ints, this.fieldWord(slot, ThreadDescField.result), result | 0)
    Atomics.store(this.ints, this.fieldWord(slot, ThreadDescField.exited), 1)
    Atomics.store(this.ints, stateIndex, ThreadState.EXITED)
    const joinIndex = this.fieldWord(slot, ThreadDescField.joinFutex)
    Atomics.store(this.ints, joinIndex, 1)
    Atomics.notify(this.ints, joinIndex, Number.MAX_SAFE_INTEGER)
    if (Atomics.load(this.ints, this.fieldWord(slot, ThreadDescField.detach)) !== 0) {
      Atomics.compareExchange(this.ints, stateIndex, ThreadState.EXITED, ThreadState.FREE)
    }
    return true
  }

  detach(tid: number): boolean {
    const slot = this.findByTid(tid)
    if (slot < 0) {
      return false
    }
    Atomics.store(this.ints, this.fieldWord(slot, ThreadDescField.detach), 1)
    const stateIndex = this.fieldWord(slot, ThreadDescField.state)
    if (Atomics.load(this.ints, stateIndex) === ThreadState.EXITED) {
      Atomics.compareExchange(this.ints, stateIndex, ThreadState.EXITED, ThreadState.FREE)
    }
    return true
  }

  joinWait(tid: number, timeoutMs = 0): ThreadJoinResult {
    assertBlockingWaitAllowed("ThreadTable.joinWait")
    if (tid === 0) {
      return { status: "error", code: RuntimeError.ESRCH }
    }
    const slot = this.findByTid(tid)
    if (slot < 0) {
      return { status: "error", code: RuntimeError.ESRCH }
    }
    if (Atomics.load(this.ints, this.fieldWord(slot, ThreadDescField.detach)) !== 0) {
      return { status: "error", code: RuntimeError.EINVAL }
    }
    const base = this.baseWord(slot)
    const stateIndex = base + ThreadDescField.state / 4
    const joinIndex = base + ThreadDescField.joinFutex / 4
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Number.POSITIVE_INFINITY
    for (;;) {
      const state = Atomics.load(this.ints, stateIndex)
      if (state === ThreadState.EXITED) {
        const result = Atomics.load(this.ints, base + ThreadDescField.result / 4) | 0
        if (
          Atomics.compareExchange(this.ints, stateIndex, ThreadState.EXITED, ThreadState.FREE) ===
          ThreadState.EXITED
        ) {
          return { status: "ok", result }
        }
        continue
      }
      if (state === ThreadState.FREE) {
        return { status: "error", code: RuntimeError.ESRCH }
      }
      const remaining = deadline === Number.POSITIVE_INFINITY ? 30_000 : deadline - Date.now()
      if (remaining <= 0) {
        return { status: "timeout" }
      }
      Atomics.wait(this.ints, joinIndex, 0, Math.min(remaining, 30_000))
    }
  }

  snapshot(): ReadonlyArray<ThreadDescSnapshot> {
    const result: Array<ThreadDescSnapshot> = []
    for (let slot = 0; slot < this.descCount; slot += 1) {
      result.push(this.read(slot))
    }
    return result
  }
}
