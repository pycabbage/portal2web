import { describe, expect, it } from "vitest"
import { ThreadDescField, ThreadState } from "./abi.ts"
import { SharedJobQueue, ThreadTable } from "./thread-table.ts"

describe("runtime primitives", () => {
  it("tests TLS layout, job queue, ThreadTable, layout & wait guard", () => {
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
  })
})
