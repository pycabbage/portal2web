import { describe, expect, it } from "vitest"
import { packD3DColorToGpuRgba } from "./formats.ts"

describe("D3D9 runtime color bridge", () => {
  it("swizzles ARGB into GPU RGBA", () => {
    for (const [d3d, rgba] of [
      [0xff_00_ff_00, 0x00_ff_00_ff],
      [0x80_11_22_33, 0x11_22_33_80],
    ] as const) {
      expect(packD3DColorToGpuRgba(d3d)).toBe(rgba)
    }
  })
})
