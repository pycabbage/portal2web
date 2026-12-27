import {
  GPU_TEXTURE_FORMAT_BGRA8_UNORM as BGRA8,
  GPU_TEXTURE_FORMAT_BGRA8_UNORM_SRGB as BGRA8_SRGB,
  GPU_TEXTURE_FORMAT_RGBA8_UNORM as RGBA8,
  GPU_TEXTURE_FORMAT_RGBA8_UNORM_SRGB as RGBA8_SRGB,
} from "../../shared/gpu-command.ts"

export interface D3D9FormatInfo {
  readonly name: string
  readonly webgpu: GPUTextureFormat | null
  readonly gpuCode: number | null
  readonly bytesPerPixel: number
  readonly blockBytes?: number
  readonly blockWidth?: number
  readonly blockHeight?: number
  readonly depth?: boolean
  readonly approximate?: boolean
}

const [A, D, B8, B16] = [1, 2, 4, 8]
// id,name,webgpu,gpuCode,bpp,flags(1=approx,2=depth,4=bc8,8=bc16)
const SPEC =
  "20,R8G8B8,rgba8unorm,0,3,1;21,A8R8G8B8,bgra8unorm,1,4;22,X8R8G8B8,bgra8unorm,1,4;" +
  "23,R5G6B5,rgba8unorm,0,2,1;24,X1R5G5B5,rgba8unorm,0,2,1;25,A1R5G5B5,rgba8unorm,0,2,1;" +
  "26,A4R4G4B4,rgba8unorm,0,2,1;28,A8,r8unorm,2,1,1;30,X4R4G4B4,rgba8unorm,0,2,1;" +
  "31,A2B10G10R10,rgb10a2unorm,15,4;32,A8B8G8R8,rgba8unorm,0,4;33,X8B8G8R8,rgba8unorm,0,4;" +
  "34,G16R16,rg16float,5,4,1;35,A2R10G10B10,rgb10a2unorm,15,4,1;" +
  "36,A16B16G16R16,rgba16float,6,8,1;50,L8,r8unorm,2,1,1;51,A8L8,rg8unorm,3,2,1;" +
  "60,V8U8,rg8unorm,3,2,1;63,Q8W8V8U8,rgba8unorm,0,4,1;64,V16U16,rg16float,5,4,1;" +
  "70,D16_LOCKABLE,depth16unorm,16,2,2;71,D32,depth32float,11,4,2;" +
  "75,D24S8,depth24plus-stencil8,12,4,2;77,D24X8,depth24plus,10,4,2;" +
  "80,D16,depth16unorm,16,2,2;81,L16,r16float,4,2,1;82,D32F_LOCKABLE,depth32float,11,4,2;" +
  "83,D24FS8,depth24plus-stencil8,12,4,2;84,D32_LOCKABLE,depth32float,11,4,2;" +
  "100,VERTEXDATA,,,-0;101,INDEX16,,,2;102,INDEX32,,,4;111,R16F,r16float,4,2;" +
  "112,G16R16F,rg16float,5,4;113,A16B16G16R16F,rgba16float,6,8;114,R32F,r32float,7,4;" +
  "115,G32R32F,rg32float,8,8;116,A32B32G32R32F,rgba32float,9,16;" +
  "827611204,DXT1,bc1-rgba-unorm,17,0,4;844388420,DXT2,bc2-rgba-unorm,20,0,9;" +
  "861165636,DXT3,bc2-rgba-unorm,20,0,9;877942852,DXT4,bc3-rgba-unorm,18,0,9;" +
  "894720068,DXT5,bc3-rgba-unorm,18,0,9"

const WGPU_SET = new Set<GPUTextureFormat>([
  "rgba8unorm",
  "bgra8unorm",
  "r8unorm",
  "rg8unorm",
  "r16float",
  "rg16float",
  "rgba16float",
  "r32float",
  "rg32float",
  "rgba32float",
  "depth24plus",
  "depth32float",
  "depth24plus-stencil8",
  "rgb10a2unorm",
  "depth16unorm",
  "bc1-rgba-unorm",
  "bc2-rgba-unorm",
  "bc3-rgba-unorm",
])

function toWgpu(s: string): GPUTextureFormat | null {
  for (const f of WGPU_SET) {
    if (f === s) {
      return f
    }
  }
  return null
}

const TABLE: Record<number, D3D9FormatInfo> = {}
for (const row of SPEC.split(";")) {
  const [id, name = "", wf = "", gc = "", bpp = "0", fl = "0"] = row.split(",")
  const f = Number(fl)
  const blockBytes = f & B8 ? 8 : f & B16 ? 16 : undefined
  TABLE[Number(id)] = {
    name,
    webgpu: wf ? toWgpu(wf) : null,
    gpuCode: gc ? Number(gc) : null,
    bytesPerPixel: Math.abs(Number(bpp)),
    ...(blockBytes ? { blockBytes, blockWidth: 4, blockHeight: 4 } : null),
    ...(f & D ? { depth: true } : null),
    ...(f & A ? { approximate: true } : null),
  }
}

export function formatInfo(fmt: number): D3D9FormatInfo | undefined {
  return TABLE[fmt >>> 0]
}

export function isDepthFormat(fmt: number): boolean {
  return TABLE[fmt >>> 0]?.depth === true
}

export function gpuFormatCode(fmt: number): number | null {
  return TABLE[fmt >>> 0]?.gpuCode ?? null
}

export function webgpuFormatOf(fmt: number): GPUTextureFormat | null {
  return TABLE[fmt >>> 0]?.webgpu ?? null
}

export function surfacePitch(fmt: number, w: number): number {
  const info = TABLE[fmt >>> 0]
  if (!info) {
    return w * 4
  }
  return info.blockBytes && info.blockWidth
    ? Math.max(1, Math.ceil(w / info.blockWidth)) * info.blockBytes
    : Math.max(1, w) * info.bytesPerPixel
}

export function surfaceByteSize(fmt: number, w: number, h: number): number {
  const info = TABLE[fmt >>> 0]
  const rows =
    info?.blockBytes && info.blockHeight
      ? Math.max(1, Math.ceil(h / info.blockHeight))
      : Math.max(1, h)
  return surfacePitch(fmt, w) * rows
}

export function packD3DColorToGpuRgba(c: number): number {
  const v = c >>> 0
  return (
    ((((v >>> 16) & 0xff) << 24) |
      (((v >>> 8) & 0xff) << 16) |
      ((v & 0xff) << 8) |
      ((v >>> 24) & 0xff)) >>>
    0
  )
}

export function srgbVariantOfGpuCode(code: number): number | null {
  return code === BGRA8 ? BGRA8_SRGB : code === RGBA8 ? RGBA8_SRGB : null
}
