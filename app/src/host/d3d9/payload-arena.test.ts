import { describe, expect, it } from "vitest"
import {
  GPU_SPACE_ARENA,
  GpuCommandRecorder,
  GpuCommandRingConsumer,
  createGpuCommandBuffer,
} from "../../shared/gpu-command.ts"
import { GpuPayloadArena } from "./payload-arena.ts"

describe("GpuPayloadArena", () => {
  it("keeps multiple allocations before a single push at distinct offsets", () => {
    const buffer = createGpuCommandBuffer()
    const recorder = new GpuCommandRecorder(buffer)
    const arena = new GpuPayloadArena(recorder)
    const firstBytes = new Uint8Array(64).fill(0x11)
    const secondBytes = new Uint8Array(64).fill(0x22)
    const first = arena.write(firstBytes)
    const second = arena.write(secondBytes)
    expect(first.offset).toBe(0)
    expect(second.offset).toBe(64)
    expect(recorder.data.slice(first.offset, first.offset + first.length)).toEqual(firstBytes)
    expect(recorder.data.slice(second.offset, second.offset + second.length)).toEqual(secondBytes)
  })

  it("reclaims consumed payloads without dropping an unpushed tail allocation at head===tail", () => {
    const buffer = createGpuCommandBuffer()
    const recorder = new GpuCommandRecorder(buffer)
    const consumer = new GpuCommandRingConsumer(buffer)
    const arena = new GpuPayloadArena(recorder)

    const first = arena.write(new Uint8Array(32).fill(0xaa))
    recorder.recordWriteBuffer(1, 0, first.offset, first.length, GPU_SPACE_ARENA)
    // Reserved for the next record (seq 1) but not pushed yet.
    const pending = arena.reserve(32)
    const pendingBytes = new Uint8Array(32).fill(0xbb)
    recorder.writeArena(pending.offset, pendingBytes)
    expect(pending.offset).toBe(first.offset + first.length)

    consumer.drain(() => {})
    expect(consumer.head).toBe(1)
    expect(consumer.tail).toBe(1)

    // head === tail, but pending (seq 1) is still referenced by a future record.
    const reused = arena.reserve(16)
    expect(reused.offset).toBe(first.offset)
    expect(recorder.data.slice(pending.offset, pending.offset + pending.length)).toEqual(
      pendingBytes
    )

    recorder.recordCreateBuffer(2, 32, 0x40)
    recorder.recordCreateBuffer(3, 16, 0x40)
    consumer.drain(() => {})
    const fresh = arena.write(new Uint8Array(8).fill(0xcc))
    expect(fresh.offset).toBe(0)
  })
})
