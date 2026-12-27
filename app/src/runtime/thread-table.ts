import {
  asThreadState,
  JobQueueField as JQ,
  RuntimeError,
  ThreadDescField as F,
  THREAD_DESC_SIZE,
  ThreadState as S,
} from "./abi.ts"
import type { ThreadStateValue } from "./abi.ts"
import { assertBlockingWaitAllowed } from "./wasm-helpers.ts"

export class SharedJobQueue {
  readonly ints: Int32Array
  readonly tailIndex: number
  readonly headIndex: number
  readonly stopIndex: number
  readonly cellBase: number
  readonly capacity: number
  readonly mask: number

  constructor(buf: SharedArrayBuffer, base: number, cap: number) {
    if (!Number.isInteger(cap) || cap < 2 || (cap & (cap - 1)) !== 0) {
      throw new Error(`invalid job queue capacity: ${cap}`)
    }
    this.ints = new Int32Array(buf)
    this.tailIndex = (base + JQ.tail) / 4
    this.headIndex = (base + JQ.head) / 4
    this.stopIndex = (base + JQ.stop) / 4
    this.cellBase = (base + JQ.headerBytes) / 4
    this.capacity = cap
    this.mask = cap - 1
  }

  private claim(idx: number, delta: number): readonly [number, number] | null {
    for (;;) {
      const pos = Atomics.load(this.ints, idx) >>> 0
      const cell = this.cellBase + (pos & this.mask) * 2
      const diff =
        ((Atomics.load(this.ints, cell) >>> 0) - ((pos + delta) >>> 0)) | 0
      if (diff < 0) {
        return null
      }
      if (
        diff === 0 &&
        Atomics.compareExchange(this.ints, idx, pos | 0, (pos + 1) | 0) ===
          (pos | 0)
      ) {
        return [pos, cell]
      }
    }
  }

  observedTail(): number {
    return Atomics.load(this.ints, this.tailIndex) >>> 0
  }
  enqueue(payload: number): boolean {
    const c = this.claim(this.tailIndex, 0)
    if (!c) {
      return false
    }
    Atomics.store(this.ints, c[1] + 1, payload | 0)
    Atomics.store(this.ints, c[1], (c[0] + 1) | 0)
    Atomics.notify(this.ints, this.tailIndex, 1)
    return true
  }
  dequeue(): number {
    const c = this.claim(this.headIndex, 1)
    if (!c) {
      return -1
    }
    const val = Atomics.load(this.ints, c[1] + 1) >>> 0
    Atomics.store(this.ints, c[1], (c[0] + this.capacity) | 0)
    return val
  }
  waitOnTail(tail: number, ms: number): string {
    assertBlockingWaitAllowed("SharedJobQueue.waitOnTail")
    return Atomics.wait(this.ints, this.tailIndex, tail | 0, ms)
  }
  isStopped(): boolean {
    return Atomics.load(this.ints, this.stopIndex) !== 0
  }
  requestStop(): void {
    Atomics.store(this.ints, this.stopIndex, 1)
    Atomics.notify(this.ints, this.tailIndex, Number.MAX_SAFE_INTEGER)
  }
}

export interface ThreadDescSnapshot {
  readonly slot: number
  readonly tid: number
  readonly state: ThreadStateValue
  readonly entryAddr: number
  readonly arg: number
  readonly stackTop: number
  readonly detach: number
  readonly result: number
  readonly serviceStackTop: number
  readonly tlsTp: number
}

export type ThreadJoinResult =
  | { readonly status: "ok"; readonly result: number }
  | { readonly status: "error"; readonly code: number }
  | { readonly status: "timeout" }

export class ThreadTable {
  readonly ints: Int32Array
  readonly descBase: number
  readonly descCount: number
  readonly strideWords: number

  constructor(
    buf: SharedArrayBuffer,
    descBase: number,
    descCount: number,
    stride = THREAD_DESC_SIZE
  ) {
    if (stride % 4 !== 0) {
      throw new Error(`descStride must be 4-byte aligned: ${stride}`)
    }
    this.ints = new Int32Array(buf)
    this.descBase = descBase
    this.descCount = descCount
    this.strideWords = stride / 4
  }

  private w(slot: number, off: number): number {
    return (this.descBase + off) / 4 + slot * this.strideWords
  }
  private ld(slot: number, off: number): number {
    return Atomics.load(this.ints, this.w(slot, off))
  }
  private st(slot: number, off: number, val: number): void {
    Atomics.store(this.ints, this.w(slot, off), val)
  }
  private casState(slot: number, exp: number, next: number): boolean {
    return (
      Atomics.compareExchange(this.ints, this.w(slot, F.state), exp, next) ===
      exp
    )
  }

  read(slot: number): ThreadDescSnapshot {
    if (slot < 0 || slot >= this.descCount) {
      throw new Error(`invalid thread slot: ${slot}`)
    }
    return {
      slot,
      tid: this.ld(slot, F.tid) >>> 0,
      state: asThreadState(this.ld(slot, F.state)),
      entryAddr: this.ld(slot, F.entryAddr) >>> 0,
      arg: this.ld(slot, F.arg) >>> 0,
      stackTop: this.ld(slot, F.stackTop) >>> 0,
      detach: this.ld(slot, F.detach) >>> 0,
      result: this.ld(slot, F.result) | 0,
      serviceStackTop: this.ld(slot, F.serviceStackTop) >>> 0,
      tlsTp: this.ld(slot, F.tlsTp) >>> 0,
    }
  }

  state(slot: number): ThreadStateValue {
    return asThreadState(this.ld(slot, F.state))
  }

  findByTid(tid: number): number {
    if (!tid) {
      return -1
    }
    for (let s = 0; s < this.descCount; s += 1) {
      if (this.ld(s, F.state) !== S.FREE && this.ld(s, F.tid) >>> 0 === tid) {
        return s
      }
    }
    return -1
  }

  beginRun(slot: number): boolean {
    return this.casState(slot, S.STARTING, S.RUNNING)
  }

  finish(slot: number, result: number): boolean {
    if (this.ld(slot, F.state) === S.EXITED) {
      return false
    }
    this.st(slot, F.result, result | 0)
    this.st(slot, F.exited, 1)
    this.st(slot, F.state, S.EXITED)
    const jIdx = this.w(slot, F.joinFutex)
    Atomics.store(this.ints, jIdx, 1)
    Atomics.notify(this.ints, jIdx, Number.MAX_SAFE_INTEGER)
    if (this.ld(slot, F.detach)) {
      this.casState(slot, S.EXITED, S.FREE)
    }
    return true
  }

  detach(tid: number): boolean {
    const slot = this.findByTid(tid)
    if (slot < 0) {
      return false
    }
    this.st(slot, F.detach, 1)
    if (this.ld(slot, F.state) === S.EXITED) {
      this.casState(slot, S.EXITED, S.FREE)
    }
    return true
  }

  joinWait(tid: number, timeoutMs = 0): ThreadJoinResult {
    assertBlockingWaitAllowed("ThreadTable.joinWait")
    const slot = this.findByTid(tid)
    if (slot < 0) {
      return { status: "error", code: RuntimeError.ESRCH }
    }
    if (this.ld(slot, F.detach)) {
      return { status: "error", code: RuntimeError.EINVAL }
    }
    const jIdx = this.w(slot, F.joinFutex)
    const end = timeoutMs > 0 ? Date.now() + timeoutMs : Infinity
    for (;;) {
      const st = this.ld(slot, F.state)
      if (st === S.EXITED) {
        const res = this.ld(slot, F.result) | 0
        if (this.casState(slot, S.EXITED, S.FREE)) {
          return { status: "ok", result: res }
        }
        continue
      }
      if (st === S.FREE) {
        return { status: "error", code: RuntimeError.ESRCH }
      }
      const rem = end === Infinity ? 30_000 : end - Date.now()
      if (rem <= 0) {
        return { status: "timeout" }
      }
      Atomics.wait(this.ints, jIdx, 0, Math.min(rem, 30_000))
    }
  }

  snapshot(): ReadonlyArray<ThreadDescSnapshot> {
    return Array.from({ length: this.descCount }, (_v, s) => this.read(s))
  }
}
