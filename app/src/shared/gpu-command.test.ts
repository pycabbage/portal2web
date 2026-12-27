import { describe, expect, it } from "vitest"
import {
  GPU_COMMAND_CACHE_LINE_BYTES,
  GPU_COMMAND_CAPACITY,
  GPU_COMMAND_HEAD_OFFSET,
  GPU_COMMAND_SEQUENCE_OFFSET,
  GPU_COMMAND_STATUS_OFFSET,
  GPU_COMMAND_TAIL_OFFSET,
  GPU_OP_CLEAR,
  GPU_OP_CREATE_BUFFER,
  GPU_OP_DRAW,
  GPU_OP_PRESENT,
  GPU_OP_WRITE_BUFFER,
  GPU_SPACE_ARENA,
  GPU_STATUS_PRODUCER_LOCK,
  GpuCommandRecorder,
  GpuCommandRingConsumer,
  GpuCompletionTable,
  createGpuCommandBuffer,
  readGpuCommandStatus,
  writeGpuRendererStatus,
} from "./gpu-command.ts"
import { prepareUploadView } from "./gpu-upload.ts"

describe("gpu command ring", () => {
  it("keeps cache-line separation, FIFO wrap, backpressure & lock", () => {
    expect([
      GPU_COMMAND_HEAD_OFFSET,
      GPU_COMMAND_TAIL_OFFSET,
      GPU_COMMAND_SEQUENCE_OFFSET,
    ]).toEqual([0, GPU_COMMAND_CACHE_LINE_BYTES, 128])

    const buf = createGpuCommandBuffer()
    const rec = new GpuCommandRecorder(buf, { waitTimeoutMs: 5 })
    const con = new GpuCommandRingConsumer(buf)
    rec.recordCreateBuffer(7, 128, 0x20)
    rec.recordWriteBuffer(7, 16, 0, 64, GPU_SPACE_ARENA)
    rec.recordClear(0x1f_40_73_ff)
    rec.recordDraw(7, 3)
    rec.recordPresent(42)
    expect([con.tail, con.head, con.sequence]).toEqual([5, 0, 5])
    const ops: Array<number> = []
    expect(con.drain((d) => ops.push(d.opcode))).toBe(5)
    expect(ops).toEqual([
      GPU_OP_CREATE_BUFFER,
      GPU_OP_WRITE_BUFFER,
      GPU_OP_CLEAR,
      GPU_OP_DRAW,
      GPU_OP_PRESENT,
    ])
    expect(con.peek()).toBeNull()

    for (let i = 0; i < GPU_COMMAND_CAPACITY; i += 1) {
      rec.recordPresent(i)
    }
    expect(() => rec.recordPresent(999)).toThrow(/full/)
    expect(con.drain(() => {}, 1)).toBe(1)
    expect(() => rec.recordPresent(999)).not.toThrow()
    expect(con.drain(() => {})).toBe(GPU_COMMAND_CAPACITY)

    const lockIdx = GPU_COMMAND_STATUS_OFFSET / 4 + GPU_STATUS_PRODUCER_LOCK
    const ints = new Int32Array(buf)
    rec.withProducerLock(() => {
      expect(Atomics.load(ints, lockIdx)).toBe(1)
      rec.withProducerLock(() => rec.recordPresent(1))
    })
    expect(Atomics.load(ints, lockIdx)).toBe(0)
    expect(() =>
      rec.withProducerLock(() => {
        throw new Error("boom")
      })
    ).toThrow("boom")
    expect(Atomics.load(ints, lockIdx)).toBe(0)
    expect(() => new GpuCommandRecorder(new SharedArrayBuffer(64))).toThrow(
      /too small/
    )
  })

  it("handles completions, status & upload view fallback", () => {
    const buf = createGpuCommandBuffer()
    const tbl = new GpuCompletionTable(buf)
    tbl.begin(3)
    expect(tbl.wait(3, 1)).toEqual({ status: "timeout" })
    tbl.complete(3, 0, 0x12_34)
    expect(tbl.wait(3, 50)).toEqual({ status: "done", value: 0x12_34 })
    tbl.begin(4)
    tbl.fail(4, 7)
    expect(tbl.wait(4, 50)).toEqual({ status: "error", errorCode: 7, value: 0 })

    writeGpuRendererStatus(buf, {
      ready: true,
      backend: "webgpu",
      sharedBufferSourceSupported: false,
    })
    expect(readGpuCommandStatus(buf)).toEqual({
      ready: true,
      backend: "webgpu",
      sharedBufferSourceSupported: false,
      presentedFrames: 0,
      lastFrameId: 0,
    })

    const sab = new SharedArrayBuffer(8)
    const view = new Uint8Array(sab)
    view.set([1, 2, 3, 4])
    expect(prepareUploadView(view, true).copied).toBe(false)
    const copied = prepareUploadView(view, false)
    expect(copied.copied).toBe(true)
    expect([...copied.bytes.subarray(0, 4)]).toEqual([1, 2, 3, 4])
  })
})
