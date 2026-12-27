import { describe, expect, it } from "vitest"
import {
  clampViewportToTarget,
  computeGpuTextureWriteLayout,
  gpuTextureFormatLayout,
  srgbVariantOfFormat,
} from "./render-executor.ts"

describe("render helpers", () => {
  it("aligns texture uploads and clamps viewport bounds", () => {
    const rgba = gpuTextureFormatLayout(0)
    const upload = rgba && computeGpuTextureWriteLayout(rgba, 3, 2)
    expect([
      upload?.bytesPerRow,
      upload?.requiresStaging,
      srgbVariantOfFormat("bgra8unorm"),
    ]).toEqual([256, true, "bgra8unorm-srgb"])
    expect(
      clampViewportToTarget(
        { x: -4, y: 300, width: 400, height: 4, minDepth: -1, maxDepth: 2 },
        320,
        240
      )
    ).toMatchObject({
      x: 0,
      y: 239,
      width: 320,
      height: 1,
      minDepth: 0,
      maxDepth: 1,
    })
  })
})
