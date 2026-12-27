import { describe, expect, it } from "vitest"
import {
  UNKNOWN_TEXTURE_FORMAT_FALLBACK,
  clampScissorRectToTarget,
  clampViewportToTarget,
  computeGpuTextureWriteLayout,
  gpuTextureFormatLayout,
  srgbVariantOfFormat,
} from "./render-executor.ts"

describe("render executor pure helpers", () => {
  it("computes texture write layout, format lookup & viewport/scissor clamping", () => {
    const rgba8 = gpuTextureFormatLayout(0)
    const bc1 = gpuTextureFormatLayout(17)
    expect(rgba8 && computeGpuTextureWriteLayout(rgba8, 3, 2)).toEqual({
      bytesPerRow: 256,
      rowsPerImage: 2,
      tightBytesPerRow: 12,
      tightByteLength: 24,
      requiresStaging: true,
    })
    expect(
      rgba8 && computeGpuTextureWriteLayout(rgba8, 64, 2)?.requiresStaging
    ).toBe(false)
    expect(bc1 && computeGpuTextureWriteLayout(bc1, 8, 8)).toMatchObject({
      bytesPerRow: 256,
      rowsPerImage: 2,
      requiresStaging: true,
    })
    expect(
      bc1 && computeGpuTextureWriteLayout(bc1, 4, 4)?.requiresStaging
    ).toBe(false)
    expect(gpuTextureFormatLayout(10)).toMatchObject({
      format: "depth24plus",
      depth: true,
    })
    expect(gpuTextureFormatLayout(999)).toBeNull()
    expect(UNKNOWN_TEXTURE_FORMAT_FALLBACK).toBe("rgba8unorm")
    expect(srgbVariantOfFormat("bgra8unorm")).toBe("bgra8unorm-srgb")
    expect(srgbVariantOfFormat("r8unorm")).toBeNull()
    expect(
      clampViewportToTarget(
        {
          x: -20,
          y: 500,
          width: 1000,
          height: 1000,
          minDepth: -1,
          maxDepth: 4,
        },
        320,
        240
      )
    ).toEqual({ x: 0, y: 239, width: 320, height: 1, minDepth: 0, maxDepth: 1 })
    expect(
      clampViewportToTarget(
        {
          x: 319.9,
          y: 10.2,
          width: 0,
          height: Number.NaN,
          minDepth: 2,
          maxDepth: -0.5,
        },
        320,
        240
      )
    ).toEqual({ x: 319, y: 10, width: 1, height: 1, minDepth: 0, maxDepth: 1 })
    expect(
      clampScissorRectToTarget(
        { x: 700, y: 500, width: 0, height: 0 },
        640,
        480
      )
    ).toEqual({
      x: 639,
      y: 479,
      width: 1,
      height: 1,
    })
  })
})
