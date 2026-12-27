import { describe, expect, it } from "vitest"
import { computeTlsLayout } from "./shared-memory-layout"

describe("CP2 lifted TLS layout", () => {
  it("keeps initialized and zero-fill data aligned", () => {
    const layout = computeTlsLayout([
      { tdata: new Uint8Array([1, 2, 3, 4]), tbssSize: 12, align: 8 },
    ])
    expect(layout.modules[0]).toMatchObject({ tdataSize: 4, tbssSize: 12 })
    expect(layout.modules[0]?.tpoff).toBeLessThanOrEqual(-16)
  })
})
