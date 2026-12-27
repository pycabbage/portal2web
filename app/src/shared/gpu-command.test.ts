import { describe, expect, it } from "vitest"
import {
  GPU_COMMAND_CAPACITY,
  GPU_COMMAND_CACHE_LINE_BYTES,
  GPU_COMMAND_HEAD_OFFSET,
  GPU_COMMAND_SEQUENCE_OFFSET,
  GPU_COMMAND_TAIL_OFFSET,
  GPU_OP_CLEAR,
  GPU_OP_PRESENT,
  GpuCommandRecorder,
  GpuCommandRingConsumer,
  createGpuCommandBuffer,
} from "./gpu-command.ts"

describe("gpu command ring", () => {
  it("preserves FIFO order, backpressure and producer locking", () => {
    expect([
      GPU_COMMAND_HEAD_OFFSET,
      GPU_COMMAND_TAIL_OFFSET,
      GPU_COMMAND_SEQUENCE_OFFSET,
    ]).toEqual([0, GPU_COMMAND_CACHE_LINE_BYTES, 128])
    const buf = createGpuCommandBuffer()
    const recorder = new GpuCommandRecorder(buf, { waitTimeoutMs: 5 })
    const consumer = new GpuCommandRingConsumer(buf)
    recorder.recordClear(7)
    recorder.recordPresent(2)
    const ops: Array<number> = []
    expect(consumer.drain((d) => ops.push(d.opcode))).toBe(2)
    expect(ops).toEqual([GPU_OP_CLEAR, GPU_OP_PRESENT])
    for (let i = 0; i < GPU_COMMAND_CAPACITY; i++) {
      recorder.recordPresent(i)
    }
    expect(() => recorder.recordPresent(999)).toThrow(/full/)
    consumer.drain(() => {}, 1)
    expect(() => recorder.recordPresent(999)).not.toThrow()
  })
})
