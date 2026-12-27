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
  it("computes texture upload row layout with format pixel/block sizes and 256B staging", () => {
    const rgba8 = gpuTextureFormatLayout(0)
    expect(rgba8).not.toBeNull()
    if (!rgba8) {
      return
    }
    expect(computeGpuTextureWriteLayout(rgba8, 3, 2)).toEqual({
      bytesPerRow: 256,
      rowsPerImage: 2,
      tightBytesPerRow: 12,
      tightByteLength: 24,
      requiresStaging: true,
    })
    expect(computeGpuTextureWriteLayout(rgba8, 64, 2)).toEqual({
      bytesPerRow: 256,
      rowsPerImage: 2,
      tightBytesPerRow: 256,
      tightByteLength: 512,
      requiresStaging: false,
    })
    expect(computeGpuTextureWriteLayout(rgba8, 3, 1)).toEqual({
      bytesPerRow: 12,
      rowsPerImage: 1,
      tightBytesPerRow: 12,
      tightByteLength: 12,
      requiresStaging: false,
    })

    const r8 = gpuTextureFormatLayout(2)
    expect(r8).not.toBeNull()
    if (!r8) {
      return
    }
    expect(computeGpuTextureWriteLayout(r8, 5, 2)).toEqual({
      bytesPerRow: 256,
      rowsPerImage: 2,
      tightBytesPerRow: 5,
      tightByteLength: 10,
      requiresStaging: true,
    })

    const bc1 = gpuTextureFormatLayout(17)
    expect(bc1).not.toBeNull()
    if (!bc1) {
      return
    }
    expect(bc1).toMatchObject({
      format: "bc1-rgba-unorm",
      bytesPerBlock: 8,
      blockWidth: 4,
      blockHeight: 4,
      requiresBcFeature: true,
    })
    expect(computeGpuTextureWriteLayout(bc1, 8, 8)).toEqual({
      bytesPerRow: 256,
      rowsPerImage: 2,
      tightBytesPerRow: 16,
      tightByteLength: 32,
      requiresStaging: true,
    })
    // Single block row does not require 256-byte row alignment.
    expect(computeGpuTextureWriteLayout(bc1, 4, 4)).toEqual({
      bytesPerRow: 8,
      rowsPerImage: 1,
      tightBytesPerRow: 8,
      tightByteLength: 8,
      requiresStaging: false,
    })
  })

  it("validates known format codes and exposes explicit fallback metadata", () => {
    expect(gpuTextureFormatLayout(0)?.format).toBe("rgba8unorm")
    expect(gpuTextureFormatLayout(10)).toMatchObject({ format: "depth24plus", depth: true })
    expect(gpuTextureFormatLayout(999)).toBeNull()
    expect(UNKNOWN_TEXTURE_FORMAT_FALLBACK).toBe("rgba8unorm")
    expect(srgbVariantOfFormat("bgra8unorm")).toBe("bgra8unorm-srgb")
    expect(srgbVariantOfFormat("rgba8unorm")).toBe("rgba8unorm-srgb")
    expect(srgbVariantOfFormat("r8unorm")).toBeNull()
  })

  it("clamps viewport and scissor rectangles to target bounds and depth range", () => {
    expect(
      clampViewportToTarget(
        { x: -20, y: 500, width: 1000, height: 1000, minDepth: -1, maxDepth: 4 },
        320,
        240
      )
    ).toEqual({
      x: 0,
      y: 239,
      width: 320,
      height: 1,
      minDepth: 0,
      maxDepth: 1,
    })
    expect(
      clampViewportToTarget(
        { x: 319.9, y: 10.2, width: 0, height: Number.NaN, minDepth: 2, maxDepth: -0.5 },
        320,
        240
      )
    ).toEqual({
      x: 319,
      y: 10,
      width: 1,
      height: 1,
      minDepth: 0,
      maxDepth: 1,
    })
    expect(clampScissorRectToTarget({ x: -5, y: -6, width: 999, height: 999 }, 640, 480)).toEqual({
      x: 0,
      y: 0,
      width: 640,
      height: 480,
    })
    expect(clampScissorRectToTarget({ x: 700, y: 500, width: 0, height: 0 }, 640, 480)).toEqual({
      x: 639,
      y: 479,
      width: 1,
      height: 1,
    })
  })
})
