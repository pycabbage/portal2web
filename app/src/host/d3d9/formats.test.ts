import { describe, expect, it } from "vitest"
import {
  GPU_TEXTURE_FORMAT_BGRA8_UNORM,
  GPU_TEXTURE_FORMAT_BGRA8_UNORM_SRGB,
  GPU_TEXTURE_FORMAT_RGBA8_UNORM,
  GPU_TEXTURE_FORMAT_RGBA8_UNORM_SRGB,
} from "../../shared/gpu-command.ts"
import {
  D3DFMT_A16B16G16R16,
  D3DFMT_A8L8,
  D3DFMT_G16R16,
  D3DFMT_L16,
  D3DFMT_L8,
  D3DFMT_Q8W8V8U8,
  D3DFMT_R8G8B8,
  D3DFMT_V16U16,
  D3DFMT_V8U8,
} from "./constants.ts"
import {
  formatInfo,
  packD3DColorToGpuRgba,
  srgbVariantOfGpuCode,
  surfaceByteSize,
  surfacePitch,
} from "./formats.ts"

describe("D3D9 format mapping", () => {
  it("documents approximate 16-bit unorm and luminance/swizzle mappings", () => {
    for (const format of [D3DFMT_L16, D3DFMT_G16R16, D3DFMT_A16B16G16R16, D3DFMT_V16U16]) {
      const info = formatInfo(format)
      expect(info?.webgpu).toMatch(/16float$/)
      expect(info?.approximate).toBe(true)
    }
    for (const format of [D3DFMT_L8, D3DFMT_A8L8, D3DFMT_V8U8, D3DFMT_Q8W8V8U8]) {
      expect(formatInfo(format)?.approximate).toBe(true)
    }
    expect(formatInfo(D3DFMT_L8)).toMatchObject({ webgpu: "r8unorm", bytesPerPixel: 1 })
    expect(formatInfo(D3DFMT_A8L8)).toMatchObject({ webgpu: "rg8unorm", bytesPerPixel: 2 })
    expect(formatInfo(D3DFMT_R8G8B8)).toMatchObject({
      webgpu: "rgba8unorm",
      bytesPerPixel: 3,
      approximate: true,
    })
    expect(surfacePitch(D3DFMT_R8G8B8, 5)).toBe(15)
    expect(surfaceByteSize(D3DFMT_R8G8B8, 5, 2)).toBe(30)
  })

  it("exposes sRGB GPU format code variants for executor/shim use", () => {
    expect(srgbVariantOfGpuCode(GPU_TEXTURE_FORMAT_BGRA8_UNORM)).toBe(
      GPU_TEXTURE_FORMAT_BGRA8_UNORM_SRGB
    )
    expect(srgbVariantOfGpuCode(GPU_TEXTURE_FORMAT_RGBA8_UNORM)).toBe(
      GPU_TEXTURE_FORMAT_RGBA8_UNORM_SRGB
    )
    expect(srgbVariantOfGpuCode(GPU_TEXTURE_FORMAT_RGBA8_UNORM_SRGB)).toBeNull()
  })

  it("packs D3DCOLOR into GPU CLEAR RGBA byte order", () => {
    expect(packD3DColorToGpuRgba(0xff_1a_2b_4a)).toBe(0x1a_2b_4a_ff)
  })
})
