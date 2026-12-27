import {
  GPU_TEXTURE_FORMAT_BC1_RGBA_UNORM,
  GPU_TEXTURE_FORMAT_BC3_RGBA_UNORM,
  GPU_TEXTURE_FORMAT_BGRA8_UNORM,
  GPU_TEXTURE_FORMAT_BGRA8_UNORM_SRGB,
  GPU_TEXTURE_FORMAT_DEPTH16_UNORM,
  GPU_TEXTURE_FORMAT_DEPTH24_PLUS,
  GPU_TEXTURE_FORMAT_DEPTH24_PLUS_STENCIL8,
  GPU_TEXTURE_FORMAT_DEPTH32_FLOAT,
  GPU_TEXTURE_FORMAT_R16_FLOAT,
  GPU_TEXTURE_FORMAT_R32_FLOAT,
  GPU_TEXTURE_FORMAT_R8_UNORM,
  GPU_TEXTURE_FORMAT_RG8_UNORM,
  GPU_TEXTURE_FORMAT_RG16_FLOAT,
  GPU_TEXTURE_FORMAT_RG32_FLOAT,
  GPU_TEXTURE_FORMAT_RGBA16_FLOAT,
  GPU_TEXTURE_FORMAT_RGBA32_FLOAT,
  GPU_TEXTURE_FORMAT_RGBA8_UNORM,
  GPU_TEXTURE_FORMAT_RGBA8_UNORM_SRGB,
  GPU_TEXTURE_FORMAT_RGB10A2_UNORM,
} from "../../shared/gpu-command.ts"
import {
  D3DFMT_A16B16G16R16,
  D3DFMT_A16B16G16R16F,
  D3DFMT_A1R5G5B5,
  D3DFMT_A2B10G10R10,
  D3DFMT_A2R10G10B10,
  D3DFMT_A32B32G32R32F,
  D3DFMT_A4R4G4B4,
  D3DFMT_A8,
  D3DFMT_A8B8G8R8,
  D3DFMT_A8L8,
  D3DFMT_A8R8G8B8,
  D3DFMT_D16,
  D3DFMT_D16_LOCKABLE,
  D3DFMT_D24FS8,
  D3DFMT_D24S8,
  D3DFMT_D24X8,
  D3DFMT_D32,
  D3DFMT_D32F_LOCKABLE,
  D3DFMT_D32_LOCKABLE,
  D3DFMT_DXT1,
  D3DFMT_DXT2,
  D3DFMT_DXT3,
  D3DFMT_DXT4,
  D3DFMT_DXT5,
  D3DFMT_G16R16,
  D3DFMT_G16R16F,
  D3DFMT_G32R32F,
  D3DFMT_INDEX16,
  D3DFMT_INDEX32,
  D3DFMT_L16,
  D3DFMT_L8,
  D3DFMT_Q8W8V8U8,
  D3DFMT_R16F,
  D3DFMT_R32F,
  D3DFMT_R5G6B5,
  D3DFMT_R8G8B8,
  D3DFMT_V16U16,
  D3DFMT_V8U8,
  D3DFMT_VERTEXDATA,
  D3DFMT_X1R5G5B5,
  D3DFMT_X4R4G4B4,
  D3DFMT_X8B8G8R8,
  D3DFMT_X8R8G8B8,
} from "./constants.ts"

export interface D3D9FormatInfo {
  readonly name: string
  /** WebGPU format string, or null when WebGPU has no direct equivalent. */
  readonly webgpu: string | null
  /** Format code sent on GPU_OP_CREATE_TEXTURE (0/1 preserve CP3 semantics). */
  readonly gpuCode: number | null
  /** Tightly packed bytes per pixel for uncompressed formats (0 = compressed/block). */
  readonly bytesPerPixel: number
  readonly blockBytes?: number
  readonly blockWidth?: number
  readonly blockHeight?: number
  readonly depth?: boolean
  readonly srgb?: boolean
  /** True when the WebGPU format is not an exact match and conversion is required. */
  readonly approximate?: boolean
}

const FORMAT_TABLE: Readonly<Record<number, D3D9FormatInfo>> = {
  [D3DFMT_R8G8B8]: {
    name: "R8G8B8",
    webgpu: "rgba8unorm",
    gpuCode: GPU_TEXTURE_FORMAT_RGBA8_UNORM,
    // Packed 24-bit source; shim's UnlockRect upload path currently only
    // supports 4-byte-per-pixel formats (note: shim side).
    bytesPerPixel: 3,
    approximate: true,
  },
  [D3DFMT_A8R8G8B8]: {
    name: "A8R8G8B8",
    webgpu: "bgra8unorm",
    gpuCode: GPU_TEXTURE_FORMAT_BGRA8_UNORM,
    bytesPerPixel: 4,
  },
  [D3DFMT_X8R8G8B8]: {
    name: "X8R8G8B8",
    webgpu: "bgra8unorm",
    gpuCode: GPU_TEXTURE_FORMAT_BGRA8_UNORM,
    bytesPerPixel: 4,
  },
  [D3DFMT_R5G6B5]: {
    name: "R5G6B5",
    webgpu: "rgba8unorm",
    gpuCode: GPU_TEXTURE_FORMAT_RGBA8_UNORM,
    bytesPerPixel: 2,
    approximate: true,
  },
  [D3DFMT_X1R5G5B5]: {
    name: "X1R5G5B5",
    webgpu: "rgba8unorm",
    gpuCode: GPU_TEXTURE_FORMAT_RGBA8_UNORM,
    bytesPerPixel: 2,
    approximate: true,
  },
  [D3DFMT_A1R5G5B5]: {
    name: "A1R5G5B5",
    webgpu: "rgba8unorm",
    gpuCode: GPU_TEXTURE_FORMAT_RGBA8_UNORM,
    bytesPerPixel: 2,
    approximate: true,
  },
  [D3DFMT_A4R4G4B4]: {
    name: "A4R4G4B4",
    webgpu: "rgba8unorm",
    gpuCode: GPU_TEXTURE_FORMAT_RGBA8_UNORM,
    bytesPerPixel: 2,
    approximate: true,
  },
  [D3DFMT_X4R4G4B4]: {
    name: "X4R4G4B4",
    webgpu: "rgba8unorm",
    gpuCode: GPU_TEXTURE_FORMAT_RGBA8_UNORM,
    bytesPerPixel: 2,
    approximate: true,
  },
  [D3DFMT_A2B10G10R10]: {
    name: "A2B10G10R10",
    webgpu: "rgb10a2unorm",
    gpuCode: GPU_TEXTURE_FORMAT_RGB10A2_UNORM,
    bytesPerPixel: 4,
  },
  [D3DFMT_A2R10G10B10]: {
    name: "A2R10G10B10",
    webgpu: "rgb10a2unorm",
    gpuCode: GPU_TEXTURE_FORMAT_RGB10A2_UNORM,
    bytesPerPixel: 4,
    approximate: true,
  },
  [D3DFMT_A8B8G8R8]: {
    name: "A8B8G8R8",
    webgpu: "rgba8unorm",
    gpuCode: GPU_TEXTURE_FORMAT_RGBA8_UNORM,
    bytesPerPixel: 4,
  },
  [D3DFMT_X8B8G8R8]: {
    name: "X8B8G8R8",
    webgpu: "rgba8unorm",
    gpuCode: GPU_TEXTURE_FORMAT_RGBA8_UNORM,
    bytesPerPixel: 4,
  },
  [D3DFMT_A8]: {
    name: "A8",
    webgpu: "r8unorm",
    gpuCode: GPU_TEXTURE_FORMAT_R8_UNORM,
    // Alpha-only: WebGPU has no alpha8 format; sampled as (A,0,0,1).
    bytesPerPixel: 1,
    approximate: true,
  },
  [D3DFMT_L8]: {
    name: "L8",
    webgpu: "r8unorm",
    gpuCode: GPU_TEXTURE_FORMAT_R8_UNORM,
    // Luminance: WebGPU has no luminance format; sampled as (L,0,0,1)
    // instead of D3D9 (L,L,L,1) unless the shader swizzles.
    bytesPerPixel: 1,
    approximate: true,
  },
  [D3DFMT_A8L8]: {
    name: "A8L8",
    webgpu: "rg8unorm",
    gpuCode: GPU_TEXTURE_FORMAT_RG8_UNORM,
    // D3D9 stores (L,A) while WebGPU samples (R,G)=(L,A); no swizzle format.
    bytesPerPixel: 2,
    approximate: true,
  },
  [D3DFMT_L16]: {
    name: "L16",
    webgpu: "r16float",
    gpuCode: GPU_TEXTURE_FORMAT_R16_FLOAT,
    // WebGPU has no 16-bit unorm color format; nearest is r16float.
    bytesPerPixel: 2,
    approximate: true,
  },
  [D3DFMT_G16R16]: {
    name: "G16R16",
    webgpu: "rg16float",
    gpuCode: GPU_TEXTURE_FORMAT_RG16_FLOAT,
    // WebGPU has no 16-bit unorm color format; nearest is rg16float.
    bytesPerPixel: 4,
    approximate: true,
  },
  [D3DFMT_A16B16G16R16]: {
    name: "A16B16G16R16",
    webgpu: "rgba16float",
    gpuCode: GPU_TEXTURE_FORMAT_RGBA16_FLOAT,
    // WebGPU has no 16-bit unorm color format; nearest is rgba16float.
    bytesPerPixel: 8,
    approximate: true,
  },
  [D3DFMT_R16F]: {
    name: "R16F",
    webgpu: "r16float",
    gpuCode: GPU_TEXTURE_FORMAT_R16_FLOAT,
    bytesPerPixel: 2,
  },
  [D3DFMT_G16R16F]: {
    name: "G16R16F",
    webgpu: "rg16float",
    gpuCode: GPU_TEXTURE_FORMAT_RG16_FLOAT,
    bytesPerPixel: 4,
  },
  [D3DFMT_A16B16G16R16F]: {
    name: "A16B16G16R16F",
    webgpu: "rgba16float",
    gpuCode: GPU_TEXTURE_FORMAT_RGBA16_FLOAT,
    bytesPerPixel: 8,
  },
  [D3DFMT_R32F]: {
    name: "R32F",
    webgpu: "r32float",
    gpuCode: GPU_TEXTURE_FORMAT_R32_FLOAT,
    bytesPerPixel: 4,
  },
  [D3DFMT_G32R32F]: {
    name: "G32R32F",
    webgpu: "rg32float",
    gpuCode: GPU_TEXTURE_FORMAT_RG32_FLOAT,
    bytesPerPixel: 8,
  },
  [D3DFMT_A32B32G32R32F]: {
    name: "A32B32G32R32F",
    webgpu: "rgba32float",
    gpuCode: GPU_TEXTURE_FORMAT_RGBA32_FLOAT,
    bytesPerPixel: 16,
  },
  [D3DFMT_DXT1]: {
    name: "DXT1",
    webgpu: "bc1-rgba-unorm",
    gpuCode: GPU_TEXTURE_FORMAT_BC1_RGBA_UNORM,
    bytesPerPixel: 0,
    blockBytes: 8,
    blockWidth: 4,
    blockHeight: 4,
  },
  [D3DFMT_DXT2]: {
    name: "DXT2",
    webgpu: "bc3-rgba-unorm",
    gpuCode: GPU_TEXTURE_FORMAT_BC3_RGBA_UNORM,
    bytesPerPixel: 0,
    blockBytes: 16,
    blockWidth: 4,
    blockHeight: 4,
    approximate: true,
  },
  [D3DFMT_DXT3]: {
    name: "DXT3",
    webgpu: "bc3-rgba-unorm",
    gpuCode: GPU_TEXTURE_FORMAT_BC3_RGBA_UNORM,
    bytesPerPixel: 0,
    blockBytes: 16,
    blockWidth: 4,
    blockHeight: 4,
    approximate: true,
  },
  [D3DFMT_DXT4]: {
    name: "DXT4",
    webgpu: "bc3-rgba-unorm",
    gpuCode: GPU_TEXTURE_FORMAT_BC3_RGBA_UNORM,
    bytesPerPixel: 0,
    blockBytes: 16,
    blockWidth: 4,
    blockHeight: 4,
    approximate: true,
  },
  [D3DFMT_DXT5]: {
    name: "DXT5",
    webgpu: "bc3-rgba-unorm",
    gpuCode: GPU_TEXTURE_FORMAT_BC3_RGBA_UNORM,
    bytesPerPixel: 0,
    blockBytes: 16,
    blockWidth: 4,
    blockHeight: 4,
    approximate: true,
  },
  [D3DFMT_D16_LOCKABLE]: {
    name: "D16_LOCKABLE",
    webgpu: "depth16unorm",
    gpuCode: GPU_TEXTURE_FORMAT_DEPTH16_UNORM,
    bytesPerPixel: 2,
    depth: true,
  },
  [D3DFMT_D16]: {
    name: "D16",
    webgpu: "depth16unorm",
    gpuCode: GPU_TEXTURE_FORMAT_DEPTH16_UNORM,
    bytesPerPixel: 2,
    depth: true,
  },
  [D3DFMT_D32]: {
    name: "D32",
    webgpu: "depth32float",
    gpuCode: GPU_TEXTURE_FORMAT_DEPTH32_FLOAT,
    bytesPerPixel: 4,
    depth: true,
  },
  [D3DFMT_D32F_LOCKABLE]: {
    name: "D32F_LOCKABLE",
    webgpu: "depth32float",
    gpuCode: GPU_TEXTURE_FORMAT_DEPTH32_FLOAT,
    bytesPerPixel: 4,
    depth: true,
  },
  [D3DFMT_D32_LOCKABLE]: {
    name: "D32_LOCKABLE",
    webgpu: "depth32float",
    gpuCode: GPU_TEXTURE_FORMAT_DEPTH32_FLOAT,
    bytesPerPixel: 4,
    depth: true,
  },
  [D3DFMT_D24S8]: {
    name: "D24S8",
    webgpu: "depth24plus-stencil8",
    gpuCode: GPU_TEXTURE_FORMAT_DEPTH24_PLUS_STENCIL8,
    bytesPerPixel: 4,
    depth: true,
  },
  [D3DFMT_D24X8]: {
    name: "D24X8",
    webgpu: "depth24plus",
    gpuCode: GPU_TEXTURE_FORMAT_DEPTH24_PLUS,
    bytesPerPixel: 4,
    depth: true,
  },
  [D3DFMT_D24FS8]: {
    name: "D24FS8",
    webgpu: "depth24plus-stencil8",
    gpuCode: GPU_TEXTURE_FORMAT_DEPTH24_PLUS_STENCIL8,
    bytesPerPixel: 4,
    depth: true,
  },
  [D3DFMT_V8U8]: {
    name: "V8U8",
    webgpu: "rg8unorm",
    gpuCode: GPU_TEXTURE_FORMAT_RG8_UNORM,
    // Signed bump values (-128..127) approximate as unorm (0..1).
    bytesPerPixel: 2,
    approximate: true,
  },
  [D3DFMT_Q8W8V8U8]: {
    name: "Q8W8V8U8",
    webgpu: "rgba8unorm",
    gpuCode: GPU_TEXTURE_FORMAT_RGBA8_UNORM,
    // D3D9 channel order is Q(alpha),W,V,U; WebGPU samples as R,G,B,A.
    bytesPerPixel: 4,
    approximate: true,
  },
  [D3DFMT_V16U16]: {
    name: "V16U16",
    webgpu: "rg16float",
    gpuCode: GPU_TEXTURE_FORMAT_RG16_FLOAT,
    // WebGPU has no 16-bit unorm color format; nearest is rg16float.
    bytesPerPixel: 4,
    approximate: true,
  },
  [D3DFMT_INDEX16]: {
    name: "INDEX16",
    webgpu: null,
    gpuCode: null,
    bytesPerPixel: 2,
  },
  [D3DFMT_INDEX32]: {
    name: "INDEX32",
    webgpu: null,
    gpuCode: null,
    bytesPerPixel: 4,
  },
  [D3DFMT_VERTEXDATA]: {
    name: "VERTEXDATA",
    webgpu: null,
    gpuCode: null,
    bytesPerPixel: 0,
  },
}

export function formatInfo(format: number): D3D9FormatInfo | undefined {
  return FORMAT_TABLE[format >>> 0]
}

export function formatName(format: number): string {
  return formatInfo(format)?.name ?? `D3DFMT(0x${(format >>> 0).toString(16)})`
}

export function isSupportedFormat(format: number): boolean {
  return (formatInfo(format)?.webgpu ?? null) !== null
}

export function isDepthFormat(format: number): boolean {
  return formatInfo(format)?.depth === true
}

export function gpuFormatCode(format: number): number | null {
  return formatInfo(format)?.gpuCode ?? null
}

export function webgpuFormatOf(format: number): string | null {
  return formatInfo(format)?.webgpu ?? null
}

/** Tightly packed row pitch (D3D9 lock pitch) for a surface level. */
export function surfacePitch(format: number, width: number): number {
  const info = formatInfo(format)
  if (!info) {
    return width * 4
  }
  if (info.blockBytes && info.blockWidth && info.blockHeight) {
    const blocksX = Math.max(1, Math.ceil(width / info.blockWidth))
    return blocksX * info.blockBytes
  }
  return Math.max(1, width) * info.bytesPerPixel
}

/** Total tightly packed byte size of a D3D9 surface level (including BC blocks). */
export function surfaceByteSize(format: number, width: number, height: number): number {
  const info = formatInfo(format)
  if (info?.blockBytes && info.blockWidth && info.blockHeight) {
    const blocksX = Math.max(1, Math.ceil(width / info.blockWidth))
    const blocksY = Math.max(1, Math.ceil(height / info.blockHeight))
    return blocksX * blocksY * info.blockBytes
  }
  return surfacePitch(format, width) * Math.max(1, height)
}

/**
 * D3DCOLOR (0xAARRGGBB) to the GPU CLEAR command's packed 0xRRGGBBAA layout.
 */
export function packD3DColorToGpuRgba(color: number): number {
  const value = color >>> 0
  const r = (value >>> 16) & 0xff
  const g = (value >>> 8) & 0xff
  const b = value & 0xff
  const a = (value >>> 24) & 0xff
  return ((r << 24) | (g << 16) | (b << 8) | a) >>> 0
}

export function d3dColorToFloatRgba(color: number): readonly [number, number, number, number] {
  const value = color >>> 0
  return [
    ((value >>> 16) & 0xff) / 255,
    ((value >>> 8) & 0xff) / 255,
    (value & 0xff) / 255,
    ((value >>> 24) & 0xff) / 255,
  ]
}

export function srgbVariantOfGpuCode(code: number): number | null {
  if (code === GPU_TEXTURE_FORMAT_BGRA8_UNORM) {
    return GPU_TEXTURE_FORMAT_BGRA8_UNORM_SRGB
  }
  if (code === GPU_TEXTURE_FORMAT_RGBA8_UNORM) {
    return GPU_TEXTURE_FORMAT_RGBA8_UNORM_SRGB
  }
  return null
}
