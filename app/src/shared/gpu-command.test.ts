import { Worker } from "node:worker_threads"
import { describe, expect, it } from "vitest"
import {
  GPU_COMMAND_CACHE_LINE_BYTES,
  GPU_COMMAND_CAPACITY,
  GPU_COMMAND_DATA_OFFSET,
  GPU_COMMAND_HEAD_OFFSET,
  GPU_COMMAND_RING_OFFSET,
  GPU_COMMAND_SEQUENCE_OFFSET,
  GPU_COMMAND_STATUS_OFFSET,
  GPU_COMMAND_TAIL_OFFSET,
  GPU_STATUS_PRODUCER_LOCK,
  GPU_OP_CLEAR,
  GPU_OP_CREATE_BUFFER,
  GPU_OP_DRAW,
  GPU_OP_PRESENT,
  GPU_OP_WRITE_BUFFER,
  GPU_SPACE_ARENA,
  GpuCommandRecorder,
  GpuCommandRingConsumer,
  GpuCompletionTable,
  createGpuCommandBuffer,
  readGpuCommandStatus,
  writeGpuRendererStatus,
} from "./gpu-command.ts"
import { prepareUploadView } from "./gpu-upload.ts"
import { createD3D9SharedBuffer } from "../host/d3d9/shared.ts"

describe("gpu command ring layout", () => {
  it("separates head/tail/sequence on distinct 64-byte cache lines", () => {
    const lines = [GPU_COMMAND_HEAD_OFFSET, GPU_COMMAND_TAIL_OFFSET, GPU_COMMAND_SEQUENCE_OFFSET]
    expect(lines).toEqual([0, 64, 128])
    for (const offset of lines) {
      expect(offset % GPU_COMMAND_CACHE_LINE_BYTES).toBe(0)
    }
    expect(
      new Set(lines.map((offset) => Math.floor(offset / GPU_COMMAND_CACHE_LINE_BYTES))).size
    ).toBe(3)
  })
})

describe("gpu command ring recorder/consumer", () => {
  it("round-trips fixed descriptors FIFO and releases head", () => {
    const buffer = createGpuCommandBuffer()
    const recorder = new GpuCommandRecorder(buffer)
    const consumer = new GpuCommandRingConsumer(buffer)

    recorder.recordCreateBuffer(7, 128, 0x20)
    recorder.recordWriteBuffer(7, 16, 0, 64, GPU_SPACE_ARENA)
    recorder.recordClear(0x1f_40_73_ff)
    recorder.recordDraw(7, 3)
    recorder.recordPresent(42)

    expect(consumer.tail).toBe(5)
    expect(consumer.head).toBe(0)
    expect(consumer.sequence).toBe(5)
    const first = consumer.peek()
    expect(first).toMatchObject({
      sequence: 0,
      opcode: GPU_OP_CREATE_BUFFER,
      handle: 7,
      a: 128,
      b: 0x20,
    })
    expect(first?.sequence).toBe(0)

    const seen: Array<number> = []
    const processed = consumer.drain((descriptor) => {
      seen.push(descriptor.opcode)
      if (descriptor.opcode === GPU_OP_CLEAR) {
        expect(descriptor.a).toBe(0x1f_40_73_ff)
      }
      if (descriptor.opcode === GPU_OP_WRITE_BUFFER) {
        expect(descriptor).toMatchObject({ handle: 7, a: 16, b: 0, c: 64, d: GPU_SPACE_ARENA })
      }
      if (descriptor.opcode === GPU_OP_PRESENT) {
        expect(descriptor.a).toBe(42)
      }
    })
    expect(processed).toBe(5)
    expect(seen).toEqual([
      GPU_OP_CREATE_BUFFER,
      GPU_OP_WRITE_BUFFER,
      GPU_OP_CLEAR,
      GPU_OP_DRAW,
      GPU_OP_PRESENT,
    ])
    expect(consumer.head).toBe(5)
    expect(consumer.hasCommands()).toBe(false)
    expect(consumer.peek()).toBeNull()
  })

  it("wraps around monotonically after a full ring cycle", () => {
    const buffer = createGpuCommandBuffer()
    const recorder = new GpuCommandRecorder(buffer)
    const consumer = new GpuCommandRingConsumer(buffer)

    for (let round = 0; round < 3; round += 1) {
      let emitted = 0
      let drained = 0
      for (let index = 0; index < GPU_COMMAND_CAPACITY + 7; index += 1) {
        recorder.recordPresent(round * 1000 + index)
        if (index % 17 === 0) {
          drained += consumer.drain((descriptor) => {
            expect(descriptor.opcode).toBe(GPU_OP_PRESENT)
            expect(descriptor.a).toBe(round * 1000 + emitted)
            emitted += 1
          })
        }
      }
      drained += consumer.drain((descriptor) => {
        expect(descriptor.a).toBe(round * 1000 + emitted)
        emitted += 1
      })
      expect(drained).toBe(GPU_COMMAND_CAPACITY + 7)
      expect(emitted).toBe(GPU_COMMAND_CAPACITY + 7)
      expect(consumer.head).toBe(consumer.tail)
    }
  })

  it("applies backpressure when full and wakes after consumer release", () => {
    const buffer = createGpuCommandBuffer()
    const recorder = new GpuCommandRecorder(buffer, { waitTimeoutMs: 5 })
    const consumer = new GpuCommandRingConsumer(buffer)
    for (let index = 0; index < GPU_COMMAND_CAPACITY; index += 1) {
      recorder.recordPresent(index)
    }
    expect(() => recorder.recordPresent(9999)).toThrow(/full/)
    expect(consumer.drain(() => {}, 1)).toBe(1)
    expect(() => recorder.recordPresent(9999)).not.toThrow()
    expect(consumer.drain(() => {})).toBe(GPU_COMMAND_CAPACITY)
    expect(consumer.head).toBe(consumer.tail)
  })

  it("validates magic/version/capacity", () => {
    const tooSmall = new SharedArrayBuffer(64)
    expect(() => new GpuCommandRecorder(tooSmall)).toThrow(/too small/)
    const buffer = createGpuCommandBuffer()
    const ints = new Int32Array(buffer)
    ints[GPU_COMMAND_RING_OFFSET / 4] = 0
    Atomics.store(ints, (3 * 64) / 4, 0)
    expect(() => new GpuCommandRingConsumer(buffer)).toThrow(/magic\/version/)
  })
})

describe("gpu command ring producer lock", () => {
  it("is reentrant, visible in the status line, and released on throw", () => {
    const buffer = createGpuCommandBuffer()
    const recorder = new GpuCommandRecorder(buffer)
    const ints = new Int32Array(buffer)
    const lockIndex = GPU_COMMAND_STATUS_OFFSET / 4 + GPU_STATUS_PRODUCER_LOCK
    expect(Atomics.load(ints, lockIndex)).toBe(0)
    recorder.withProducerLock(() => {
      expect(recorder.isProducerLockHeld).toBe(true)
      expect(Atomics.load(ints, lockIndex)).toBe(1)
      recorder.recordPresent(1)
      recorder.withProducerLock(() => {
        expect(Atomics.load(ints, lockIndex)).toBe(1)
        recorder.recordPresent(2)
      })
      expect(Atomics.load(ints, lockIndex)).toBe(1)
    })
    expect(recorder.isProducerLockHeld).toBe(false)
    expect(Atomics.load(ints, lockIndex)).toBe(0)
    expect(recorder.tail).toBe(2)
    expect(() =>
      recorder.withProducerLock(() => {
        throw new Error("boom")
      })
    ).toThrow("boom")
    expect(Atomics.load(ints, lockIndex)).toBe(0)
    expect(recorder.isProducerLockHeld).toBe(false)
    recorder.recordPresent(3)
    const consumer = new GpuCommandRingConsumer(buffer)
    expect(consumer.drain(() => {})).toBe(3)
  })

  it("serializes two concurrent worker producers with shared arena payloads", async () => {
    const buffer = createGpuCommandBuffer()
    const sharedBuffer = createD3D9SharedBuffer()
    const count = 100
    const gpuCommandUrl = new URL("./gpu-command.ts", import.meta.url).href
    const sharedUrl = new URL("../host/d3d9/shared.ts", import.meta.url).href
    const arenaUrl = new URL("../host/d3d9/payload-arena.ts", import.meta.url).href
    const payloadLength = 24
    const workerCode = `
      const { parentPort, workerData } = require("node:worker_threads")
      ;(async () => {
        const { GpuCommandRecorder, GPU_SPACE_ARENA } = await import(workerData.gpuCommandUrl)
        const { D3D9SharedState } = await import(workerData.sharedUrl)
        const { GpuPayloadArena } = await import(workerData.arenaUrl)
        const recorder = new GpuCommandRecorder(workerData.commandBuffer, { waitTimeoutMs: 5000 })
        const shared = new D3D9SharedState(workerData.sharedBuffer)
        const arena = new GpuPayloadArena(recorder, shared)
        for (let index = 0; index < workerData.count; index += 1) {
          recorder.withProducerLock(() => {
            const payload = new Uint8Array(workerData.payloadLength)
            payload[0] = workerData.producerId
            payload[1] = index & 0xff
            payload[2] = (index >> 8) & 0xff
            for (let offset = 3; offset < payload.length; offset += 1) {
              payload[offset] = (workerData.producerId * 37 + index * 13 + offset) & 0xff
            }
            const allocation = arena.write(payload)
            recorder.recordWriteBuffer(
              0x100 + workerData.producerId,
              index,
              allocation.offset,
              allocation.length,
              GPU_SPACE_ARENA
            )
          })
        }
        parentPort.postMessage({ ok: true, producerId: workerData.producerId })
      })().catch((error) => {
        parentPort.postMessage({ ok: false, error: String((error && error.stack) || error) })
      })
    `
    const workers = [1, 2].map(
      (producerId) =>
        new Worker(workerCode, {
          eval: true,
          workerData: {
            commandBuffer: buffer,
            sharedBuffer,
            count,
            producerId,
            payloadLength,
            gpuCommandUrl,
            sharedUrl,
            arenaUrl,
          },
        })
    )
    try {
      const results = await Promise.all(
        workers.map(
          (worker) =>
            new Promise<{ ok: boolean; producerId: number; error?: string }>((resolve, reject) => {
              worker.once("message", resolve)
              worker.once("error", reject)
            })
        )
      )
      for (const result of results) {
        expect(result.ok, result.error).toBe(true)
      }
    } finally {
      await Promise.all(workers.map((worker) => worker.terminate()))
    }
    const consumer = new GpuCommandRingConsumer(buffer)
    expect(consumer.tail).toBe(count * 2)
    expect(consumer.sequence).toBe(count * 2)
    const seen = new Map<string, Uint8Array>()
    const ranges: Array<[number, number]> = []
    let expectedSequence = 0
    const drained = consumer.drain((descriptor) => {
      expect(descriptor.sequence).toBe(expectedSequence)
      expectedSequence += 1
      expect(descriptor.opcode).toBe(GPU_OP_WRITE_BUFFER)
      expect(descriptor.d).toBe(GPU_SPACE_ARENA)
      const producerId = descriptor.handle - 0x1_00
      expect(producerId === 1 || producerId === 2).toBe(true)
      const key = `${producerId}:${descriptor.a}`
      expect(seen.has(key)).toBe(false)
      const payload = new Uint8Array(
        buffer,
        GPU_COMMAND_DATA_OFFSET + descriptor.b,
        descriptor.c
      ).slice()
      expect(payload.byteLength).toBe(payloadLength)
      seen.set(key, payload)
      ranges.push([descriptor.b, descriptor.b + descriptor.c])
    })
    expect(drained).toBe(count * 2)
    expect(seen.size).toBe(count * 2)
    expect(consumer.head).toBe(consumer.tail)
    ranges.sort((a, b) => a[0] - b[0])
    for (let index = 1; index < ranges.length; index += 1) {
      expect(ranges[index][0]).toBeGreaterThanOrEqual(ranges[index - 1][1])
    }
    const distinctPayloads = new Set<string>()
    for (const producerId of [1, 2]) {
      for (let index = 0; index < count; index += 1) {
        const payload = seen.get(`${producerId}:${index}`)
        expect(payload).toBeDefined()
        if (!payload) {
          continue
        }
        const expected = new Uint8Array(payloadLength)
        expected[0] = producerId
        expected[1] = index & 0xff
        expected[2] = (index >> 8) & 0xff
        for (let offset = 3; offset < expected.length; offset += 1) {
          expected[offset] = (producerId * 37 + index * 13 + offset) & 0xff
        }
        expect(payload).toEqual(expected)
        distinctPayloads.add([...payload].join(","))
      }
    }
    expect(distinctPayloads.size).toBe(count * 2)
  })
})

describe("gpu command ring cross-thread futex wait/notify", () => {
  it("parks the consumer on sequence and wakes on producer notify", async () => {
    const buffer = createGpuCommandBuffer()
    const recorder = new GpuCommandRecorder(buffer)
    const workerCode = `
      const { parentPort, workerData } = require("node:worker_threads")
      const ints = new Int32Array(workerData.buffer)
      const uints = new Uint32Array(workerData.buffer)
      const headIndex = workerData.headIndex
      const tailIndex = workerData.tailIndex
      const seqIndex = workerData.seqIndex
      const ringBase = workerData.ringBase
      const recordU32 = workerData.recordU32
      const capacity = workerData.capacity
      const seen = []
      while (seen.length < 3) {
        const seq = Atomics.load(ints, seqIndex)
        const head = Atomics.load(ints, headIndex)
        const tail = Atomics.load(ints, tailIndex)
        if (head === tail) {
          Atomics.wait(ints, seqIndex, seq, 2000)
          continue
        }
        const base = ringBase + (head % capacity) * recordU32
        const opcode = uints[base]
        const a = uints[base + 2]
        Atomics.store(ints, headIndex, head + 1)
        seen.push([opcode, a])
      }
      parentPort.postMessage(seen)
    `
    const worker = new Worker(workerCode, {
      eval: true,
      workerData: {
        buffer,
        headIndex: GPU_COMMAND_HEAD_OFFSET / 4,
        tailIndex: GPU_COMMAND_TAIL_OFFSET / 4,
        seqIndex: GPU_COMMAND_SEQUENCE_OFFSET / 4,
        ringBase: GPU_COMMAND_RING_OFFSET / 4,
        recordU32: 16,
        capacity: GPU_COMMAND_CAPACITY,
      },
    })
    const result = new Promise<Array<[number, number]>>((resolve, reject) => {
      worker.once("message", (value: Array<[number, number]>) => resolve(value))
      worker.once("error", reject)
    })
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20)
    })
    recorder.recordClear(0x11_22_33_ff)
    recorder.recordDraw(1, 3)
    recorder.recordPresent(7)
    const seen = await result
    await worker.terminate()
    expect(seen).toEqual([
      [GPU_OP_CLEAR, 0x11_22_33_ff],
      [GPU_OP_DRAW, 3],
      [GPU_OP_PRESENT, 7],
    ])
  })
})

describe("gpu completion table", () => {
  it("writes async results and wakes waiters", () => {
    const buffer = createGpuCommandBuffer()
    const table = new GpuCompletionTable(buffer)
    table.begin(3)
    expect(table.state(3)).toBe(1)
    expect(table.wait(3, 1)).toEqual({ status: "timeout" })
    table.complete(3, 0, 0x12_34)
    expect(table.wait(3, 100)).toEqual({ status: "done", value: 0x12_34 })
    table.begin(4)
    table.fail(4, 7)
    expect(table.wait(4, 100)).toEqual({ status: "error", errorCode: 7, value: 0 })
  })
})

describe("gpu command buffer status", () => {
  it("round-trips renderer capabilities for Recorder capability queries", () => {
    const buffer = createGpuCommandBuffer()
    expect(readGpuCommandStatus(buffer)).toMatchObject({
      ready: false,
      backend: "none",
      sharedBufferSourceSupported: null,
      presentedFrames: 0,
    })
    writeGpuRendererStatus(buffer, {
      ready: true,
      backend: "webgpu",
      sharedBufferSourceSupported: false,
    })
    expect(readGpuCommandStatus(buffer)).toEqual({
      ready: true,
      backend: "webgpu",
      sharedBufferSourceSupported: false,
      presentedFrames: 0,
      lastFrameId: 0,
    })
  })
})

describe("gpu upload view fallback", () => {
  it("passes SAB view zero-copy when supported and copies when unsupported", () => {
    const sab = new SharedArrayBuffer(16)
    const view = new Uint8Array(sab)
    view.set([1, 2, 3, 4, 5, 6, 7, 8])

    const direct = prepareUploadView(view, true)
    expect(direct.copied).toBe(false)
    expect(direct.bytes.buffer).toBe(sab)

    const copied = prepareUploadView(view, false)
    expect(copied.copied).toBe(true)
    expect(copied.bytes.buffer).not.toBe(sab)
    expect(Object.prototype.toString.call(copied.bytes.buffer)).toBe("[object ArrayBuffer]")
    expect([...copied.bytes.subarray(0, 8)]).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
  })
})
