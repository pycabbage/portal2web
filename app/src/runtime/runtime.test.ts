import { describe, expect, it, vi } from "vitest"
import { RuntimeError, ThreadDescField, ThreadState } from "./abi.ts"
import { assertBlockingWaitAllowed } from "./wasm-helpers.ts"
import { SharedJobQueue } from "./shared-job-queue.ts"
import {
  computeTlsLayout,
  createSharedRuntimeLayout,
} from "./shared-memory-layout.ts"
import { ThreadTable } from "./thread-table.ts"

describe("runtime primitives", () => {
  it("tests TLS layout, job queue, ThreadTable, layout & wait guard", () => {
    const tls = computeTlsLayout([
      { tdata: new Uint8Array(8), tbssSize: 16, align: 16 },
      { tdata: new Uint8Array(4), tbssSize: 8, align: 16 },
    ])
    expect(tls.modules.map((m) => m.tpoff)).toEqual([-48, -16])

    const qBuf = new SharedArrayBuffer(64)
    const q = new SharedJobQueue(qBuf, 0, 4)
    const qInts = new Int32Array(qBuf, 32)
    for (let i = 0; i < 4; i += 1) {
      Atomics.store(qInts, i * 2, i)
    }
    expect([q.enqueue(10), q.dequeue(), q.dequeue()]).toEqual([true, 10, -1])

    const tBuf = new SharedArrayBuffer(1024)
    const tInts = new Int32Array(tBuf)
    const table = new ThreadTable(tBuf, 256, 4, 128)
    Atomics.store(tInts, (256 + 128) / 4, 7)
    Atomics.store(
      tInts,
      (256 + 128 + ThreadDescField.state) / 4,
      ThreadState.STARTING
    )
    expect([table.beginRun(1), table.finish(1, 0x12_34)]).toEqual([true, true])
    expect(table.joinWait(7, 100)).toEqual({ status: "ok", result: 0x12_34 })
    expect(table.joinWait(99, 10)).toEqual({
      status: "error",
      code: RuntimeError.ESRCH,
    })

    const l = createSharedRuntimeLayout({
      poolSize: 2,
      maxThreads: 4,
      stackSize: 64 * 1024,
      serviceStackSize: 16 * 1024,
    })
    expect([l.slotStacks.length, l.bootstrapStackTops.length]).toEqual([4, 2])

    vi.stubGlobal("document", {})
    try {
      expect(() => assertBlockingWaitAllowed("test")).toThrow(/main thread/)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
