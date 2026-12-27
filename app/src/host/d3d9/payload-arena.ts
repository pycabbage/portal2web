import type { GpuCommandRecorder } from "../../shared/gpu-command.ts"
import type { D3D9SharedState } from "./shared.ts"

interface PendingAllocation {
  readonly seq: number
  readonly offset: number
  readonly length: number
}

interface FreeBlock {
  offset: number
  length: number
}

/**
 * Bump/free-list allocator for GPU_SPACE_ARENA payloads. Blocks are registered
 * with the logical ring sequence of the command that references them and are
 * reclaimed once the Render Worker consumer advances head past that sequence.
 *
 * When constructed with a D3D9SharedState, allocator metadata lives in the
 * cross-Worker SAB and every reserve/write/reclaim runs under the recorder's
 * shared producer lock (reentrant, so callers may wrap payload writes and the
 * matching push in one withProducerLock transaction).
 */
export class GpuPayloadArena {
  private readonly recorder: GpuCommandRecorder
  private readonly sharedState?: D3D9SharedState
  private top = 0
  private freeBlocks: Array<FreeBlock> = []
  private pending: Array<PendingAllocation> = []

  constructor(recorder: GpuCommandRecorder, sharedState?: D3D9SharedState) {
    this.recorder = recorder
    this.sharedState = sharedState
  }

  private mergeAndTrimFreeBlocks(): void {
    if (this.freeBlocks.length > 1) {
      this.freeBlocks.sort((a, b) => a.offset - b.offset)
      const merged: Array<FreeBlock> = []
      for (const block of this.freeBlocks) {
        const last = merged.at(-1)
        if (last && last.offset + last.length === block.offset) {
          last.length += block.length
        } else {
          merged.push({ ...block })
        }
      }
      this.freeBlocks = merged
    }
    while (this.top > 0) {
      const tailBlock = this.freeBlocks.find((block) => block.offset + block.length === this.top)
      if (!tailBlock) {
        break
      }
      this.top = tailBlock.offset
      this.freeBlocks = this.freeBlocks.filter((block) => block !== tailBlock)
    }
  }

  private reclaimLocal(): void {
    const head = this.recorder.head
    if (this.pending.length > 0) {
      const remaining: Array<PendingAllocation> = []
      let freed = false
      for (const allocation of this.pending) {
        if (allocation.seq < head) {
          this.freeBlocks.push({ offset: allocation.offset, length: allocation.length })
          freed = true
        } else {
          remaining.push(allocation)
        }
      }
      this.pending = remaining
      if (freed || this.freeBlocks.length > 1) {
        this.mergeAndTrimFreeBlocks()
      }
    }
    // Only reset the bump pointer when the ring is fully drained AND no
    // allocations remain pending for the unpushed record at tail. A record
    // may reserve multiple payloads before push (seq === tail), so resetting
    // unconditionally would discard those blocks and alias their offsets.
    if (head === this.recorder.tail && this.pending.length === 0) {
      this.top = 0
      this.freeBlocks = []
    }
  }

  private reserveLocal(length: number): { offset: number; length: number } {
    const seq = this.recorder.tail
    const size = Math.max(0, length | 0)
    if (size === 0) {
      return { offset: 0, length: 0 }
    }
    this.reclaimLocal()
    for (let index = 0; index < this.freeBlocks.length; index += 1) {
      const block = this.freeBlocks[index]
      if (block.length >= size) {
        const offset = block.offset
        if (block.length === size) {
          this.freeBlocks.splice(index, 1)
        } else {
          block.offset += size
          block.length -= size
        }
        this.pending.push({ seq, offset, length: size })
        return { offset, length: size }
      }
    }
    if (this.top + size > this.recorder.data.byteLength) {
      throw new RangeError(
        `gpu command payload arena exhausted: need ${size} bytes, top=${this.top}/${this.recorder.data.byteLength}`
      )
    }
    const offset = this.top
    this.top += size
    this.pending.push({ seq, offset, length: size })
    return { offset, length: size }
  }

  private reserveLocked(length: number): { offset: number; length: number } {
    if (this.sharedState) {
      const tail = this.recorder.tail
      const head = this.recorder.head
      return this.sharedState.reserveArena(length, tail, head, tail)
    }
    return this.reserveLocal(length)
  }

  private reclaimLocked(): void {
    if (this.sharedState) {
      this.sharedState.reclaimArena(this.recorder.head, this.recorder.tail)
      return
    }
    this.reclaimLocal()
  }

  /** Reclaims consumed blocks; safe to call under an outer producer lock. */
  reclaim(): void {
    this.recorder.withProducerLock(() => {
      this.reclaimLocked()
    })
  }

  /** Reserves length bytes for the next ring record (recorder.tail). */
  reserve(length: number): { offset: number; length: number } {
    return this.recorder.withProducerLock(() => this.reserveLocked(length))
  }

  write(bytes: Uint8Array): { offset: number; length: number } {
    return this.recorder.withProducerLock(() => {
      const allocation = this.reserveLocked(bytes.byteLength)
      if (bytes.byteLength > 0) {
        this.recorder.writeArena(allocation.offset, bytes)
      }
      return allocation
    })
  }
}
