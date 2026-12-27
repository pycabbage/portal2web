import type { GpuCommandRecorder } from "../../shared/gpu-command.ts"
import { mergeAndTrimFreeBlocks } from "./shared.ts"
import type { ArenaFreeBlock, D3D9SharedState } from "./shared.ts"

interface PendingAlloc {
  readonly seq: number
  readonly offset: number
  readonly length: number
}

export class GpuPayloadArena {
  private readonly recorder: GpuCommandRecorder
  private readonly shared?: D3D9SharedState
  private top = 0
  private free: Array<ArenaFreeBlock> = []
  private pending: Array<PendingAlloc> = []

  constructor(recorder: GpuCommandRecorder, sharedState?: D3D9SharedState) {
    this.recorder = recorder
    this.shared = sharedState
  }

  private reclaimLocal(): void {
    const head = this.recorder.head
    if (this.pending.length > 0) {
      const keep: Array<PendingAlloc> = []
      let freed = false
      for (const a of this.pending) {
        if (a.seq < head) {
          this.free.push({ offset: a.offset, length: a.length })
          freed = true
        } else {
          keep.push(a)
        }
      }
      this.pending = keep
      if (freed || this.free.length > 1) {
        const m = mergeAndTrimFreeBlocks(this.free, this.top)
        this.free = m.blocks
        this.top = m.top
      }
    }
    if (head === this.recorder.tail && this.pending.length === 0) {
      this.top = 0
      this.free = []
    }
  }

  private reserveLocked(length: number): { offset: number; length: number } {
    const tail = this.recorder.tail
    if (this.shared) {
      return this.shared.reserveArena(length, tail, this.recorder.head, tail)
    }
    const size = Math.max(0, length | 0)
    if (size === 0) {
      return { offset: 0, length: 0 }
    }
    this.reclaimLocal()
    for (let i = 0; i < this.free.length; i += 1) {
      const b = this.free[i]
      if (b && b.length >= size) {
        const offset = b.offset
        if (b.length === size) {
          this.free.splice(i, 1)
        } else {
          b.offset += size
          b.length -= size
        }
        this.pending.push({ seq: tail, offset, length: size })
        return { offset, length: size }
      }
    }
    if (this.top + size > this.recorder.data.byteLength) {
      throw new RangeError(`gpu arena exhausted: need ${size}B`)
    }
    const offset = this.top
    this.top += size
    this.pending.push({ seq: tail, offset, length: size })
    return { offset, length: size }
  }

  reclaim(): void {
    this.recorder.withProducerLock(() => {
      if (this.shared) {
        this.shared.reclaimArena(this.recorder.head, this.recorder.tail)
      } else {
        this.reclaimLocal()
      }
    })
  }

  reserve(length: number): { offset: number; length: number } {
    return this.recorder.withProducerLock(() => this.reserveLocked(length))
  }

  write(bytes: Uint8Array): { offset: number; length: number } {
    return this.recorder.withProducerLock(() => {
      const alloc = this.reserveLocked(bytes.byteLength)
      if (bytes.byteLength > 0) {
        this.recorder.writeArena(alloc.offset, bytes)
      }
      return alloc
    })
  }
}
