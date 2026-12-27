import { describe, expect, it, vi } from "vitest"
import { ConfigField, RuntimeError, ThreadDescField, ThreadState } from "./abi.ts"
import { assertBlockingWaitAllowed } from "./wasm-helpers.ts"
import { SharedJobQueue } from "./shared-job-queue.ts"
import { createSharedRuntimeLayout } from "./shared-memory-layout.ts"
import { ThreadTable } from "./thread-table.ts"
import { computeTlsLayout } from "./tls-layout.ts"

describe("runtime TLS layout", () => {
  it("computes variant II negative TPOFFs matching the wasm runtime", () => {
    const layout = computeTlsLayout([
      { tdata: new Uint8Array(8), tbssSize: 16, align: 16 },
      { tdata: new Uint8Array(4), tbssSize: 8, align: 16 },
    ])
    expect(layout.modules.map((module) => module.tpoff)).toEqual([-48, -16])
    expect(layout.totalModulesBytes).toBe(64)
    expect(layout.slotStride).toBe(384)
  })

  it("rejects non-power-of-two alignment", () => {
    expect(() => computeTlsLayout([{ tbssSize: 4, align: 24 }])).toThrow()
  })
})

describe("shared job queue", () => {
  it("enqueues/dequeues across ring wrap-around", () => {
    const buffer = new SharedArrayBuffer(32 + 4 * 8)
    const queue = new SharedJobQueue(buffer, 0, 4)
    const ints = new Int32Array(buffer, 32)
    for (let index = 0; index < 4; index += 1) {
      Atomics.store(ints, index * 2, index)
    }
    for (let round = 0; round < 3; round += 1) {
      for (let value = 0; value < 4; value += 1) {
        expect(queue.enqueue(value + round * 10)).toBe(true)
      }
      expect(queue.enqueue(99)).toBe(false)
      for (let value = 0; value < 4; value += 1) {
        expect(queue.dequeue()).toBe(value + round * 10)
      }
      expect(queue.dequeue()).toBe(-1)
    }
  })
})

describe("ThreadTable", () => {
  it("mirrors beginRun/finish/join/detach transitions", () => {
    const buffer = new SharedArrayBuffer(1024)
    const ints = new Int32Array(buffer)
    const table = new ThreadTable(buffer, 256, 4, 128)
    const base = 256 / 4 + 128 / 4
    Atomics.store(ints, 256 / 4 + 0, 1)
    Atomics.store(ints, 256 / 4 + ThreadDescField.state / 4, ThreadState.RUNNING)
    Atomics.store(ints, base + 0, 7)
    Atomics.store(ints, base + ThreadDescField.state / 4, ThreadState.STARTING)
    expect(table.beginRun(1)).toBe(true)
    expect(table.state(1)).toBe(ThreadState.RUNNING)
    expect(table.finish(1, 0x12_34)).toBe(true)
    expect(table.state(1)).toBe(ThreadState.EXITED)
    expect(table.joinWait(7, 100)).toEqual({ status: "ok", result: 0x12_34 })
    expect(table.state(1)).toBe(ThreadState.FREE)

    Atomics.store(ints, base + 0, 8)
    Atomics.store(ints, base + ThreadDescField.state / 4, ThreadState.STARTING)
    expect(table.beginRun(1)).toBe(true)
    expect(table.detach(8)).toBe(true)
    expect(table.finish(1, 0)).toBe(true)
    expect(table.state(1)).toBe(ThreadState.FREE)
    expect(table.joinWait(8, 100)).toEqual({ status: "error", code: RuntimeError.ESRCH })
  })
})

describe("shared runtime layout", () => {
  it("allocates shared memory, stacks, TLS slots and config", () => {
    const layout = createSharedRuntimeLayout({
      poolSize: 2,
      maxThreads: 4,
      stackSize: 64 * 1024,
      serviceStackSize: 16 * 1024,
      tlsModules: [{ tdata: new Uint8Array([1, 2, 3, 4]), tbssSize: 8, align: 16 }],
      userAreaSize: 4096,
    })
    expect(layout.memory.buffer).toBe(layout.buffer)
    expect(layout.slotStacks).toHaveLength(4)
    expect(layout.slotTls).toHaveLength(4)
    const stack0 = layout.slotStacks[0]
    const stack1 = layout.slotStacks[1]
    expect(stack0).toBeDefined()
    expect(stack1).toBeDefined()
    if (stack0 && stack1) {
      expect(stack1.stackBase - stack0.stackBase).toBe(94_208)
      expect(stack1.stackBase).toBeGreaterThan(stack0.serviceStackTop + 4096)
    }
    expect(layout.bootstrapStackTops).toHaveLength(2)
    expect(layout.buffer.byteLength).toBeGreaterThanOrEqual(layout.totalBytes)
    const configWord = layout.configPtr / 4
    expect(layout.ints[configWord + ConfigField.defaultStackSize / 4]).toBe(64 * 1024)
    expect(layout.ints[configWord + ConfigField.maxStackSize / 4]).toBe(64 * 1024)
  })
})

describe("browser main-thread wait guard", () => {
  it("rejects blocking waits when window+document exist, but allows Node/Worker", () => {
    expect(() => assertBlockingWaitAllowed("test")).not.toThrow()
    vi.stubGlobal("window", {})
    vi.stubGlobal("document", {})
    try {
      expect(() => assertBlockingWaitAllowed("test")).toThrow(/browser main thread/)
      expect(() => assertBlockingWaitAllowed("test")).toThrow(/dedicated Worker/)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
