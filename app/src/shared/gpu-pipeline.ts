/**
 * JSON descriptor contracts for the D3D9 shim command extensions (design 12).
 *
 * The descriptors are serialized as UTF-8 JSON in the shared wasm memory or
 * the GPU command staging arena and referenced by the fixed-size ring records
 * added in gpu-command.ts (CREATE_SHADER_MODULE / CREATE_RENDER_PIPELINE /
 * CREATE_SAMPLER / CREATE_BIND_GROUP / DRAW_PRIMITIVES). Only string/number
 * values cross the ring.
 */

export type GpuVertexFormat =
  | "uint8x2"
  | "uint8x4"
  | "sint8x2"
  | "sint8x4"
  | "unorm8x2"
  | "unorm8x4"
  | "snorm8x2"
  | "snorm8x4"
  | "uint16x2"
  | "uint16x4"
  | "sint16x2"
  | "sint16x4"
  | "unorm16x2"
  | "unorm16x4"
  | "snorm16x2"
  | "snorm16x4"
  | "float16x2"
  | "float16x4"
  | "float32"
  | "float32x2"
  | "float32x3"
  | "float32x4"
  | "uint32"
  | "uint32x2"
  | "uint32x3"
  | "uint32x4"
  | "sint32"
  | "sint32x2"
  | "sint32x3"
  | "sint32x4"
  | "unorm10-10-10-2"

export type GpuPrimitiveTopology =
  | "point-list"
  | "line-list"
  | "line-strip"
  | "triangle-list"
  | "triangle-strip"

export type GpuBlendFactor =
  | "zero"
  | "one"
  | "src"
  | "one-minus-src"
  | "src-alpha"
  | "one-minus-src-alpha"
  | "dst"
  | "one-minus-dst"
  | "dst-alpha"
  | "one-minus-dst-alpha"
  | "src-alpha-saturated"
  | "constant"
  | "one-minus-constant"

export type GpuBlendOperation = "add" | "subtract" | "reverse-subtract" | "min" | "max"

export interface GpuVertexAttributeDesc {
  readonly shaderLocation: number
  readonly offset: number
  readonly format: GpuVertexFormat
}

export interface GpuVertexBufferLayoutDesc {
  readonly arrayStride: number
  readonly stepMode?: "vertex" | "instance"
  readonly attributes: ReadonlyArray<GpuVertexAttributeDesc>
}

export interface GpuColorTargetDesc {
  /**
   * `"canvas"` is replaced with the Render Worker's preferred canvas format,
   * `"canvas-srgb"` with its sRGB view variant (if supported by the canvas).
   */
  readonly format: "canvas" | "canvas-srgb" | GPUTextureFormat
  readonly blend?: {
    readonly color: {
      readonly srcFactor: GpuBlendFactor
      readonly dstFactor: GpuBlendFactor
      readonly operation: GpuBlendOperation
    }
    readonly alpha: {
      readonly srcFactor: GpuBlendFactor
      readonly dstFactor: GpuBlendFactor
      readonly operation: GpuBlendOperation
    }
  }
  readonly writeMask?: number
}

export interface GpuDepthStencilDesc {
  readonly format: GPUTextureFormat
  readonly depthWriteEnabled?: boolean
  readonly depthCompare?:
    | "never"
    | "less"
    | "equal"
    | "less-equal"
    | "greater"
    | "not-equal"
    | "greater-equal"
    | "always"
}

export interface GpuRenderPipelineDesc {
  readonly label?: string
  readonly vertex: { readonly module: number; readonly entryPoint: string }
  readonly fragment?: { readonly module: number; readonly entryPoint: string }
  readonly vertexBuffers: ReadonlyArray<GpuVertexBufferLayoutDesc>
  readonly colorTargets: ReadonlyArray<GpuColorTargetDesc>
  readonly primitive?: {
    readonly topology: GpuPrimitiveTopology
    readonly stripIndexFormat?: "uint16" | "uint32"
    readonly cullMode?: "none" | "front" | "back"
    readonly frontFace?: "ccw" | "cw"
  }
  readonly depthStencil?: GpuDepthStencilDesc | null
  readonly multisample?: { readonly count: number }
}

export interface GpuSamplerDesc {
  readonly label?: string
  readonly addressModeU?: "clamp-to-edge" | "repeat" | "mirror-repeat"
  readonly addressModeV?: "clamp-to-edge" | "repeat" | "mirror-repeat"
  readonly addressModeW?: "clamp-to-edge" | "repeat" | "mirror-repeat"
  readonly magFilter?: "nearest" | "linear"
  readonly minFilter?: "nearest" | "linear"
  readonly mipmapFilter?: "nearest" | "linear"
  readonly lodMinClamp?: number
  readonly lodMaxClamp?: number
  readonly maxAnisotropy?: number
  readonly compare?: never
}

export interface GpuBindGroupEntryDesc {
  readonly binding: number
  readonly kind: "buffer" | "texture" | "sampler"
  readonly handle: number
  readonly offset?: number
  readonly size?: number
  readonly dimension?: "1d" | "2d" | "2d-array" | "cube" | "cube-array" | "3d"
  readonly viewFormat?: GPUTextureFormat
  readonly baseMipLevel?: number
  readonly mipLevelCount?: number
}

export interface GpuBindGroupDesc {
  readonly label?: string
  /** Pipeline handle whose auto layout provides the bind group layout. */
  readonly pipeline: number
  readonly group: number
  readonly entries: ReadonlyArray<GpuBindGroupEntryDesc>
}

export interface GpuDrawPrimitivesDesc {
  readonly pipeline: number
  readonly vertexBuffers: ReadonlyArray<{
    readonly slot: number
    readonly handle: number
    readonly offset?: number
    readonly size?: number
  }>
  readonly indexBuffer?: {
    readonly handle: number
    readonly format: "uint16" | "uint32"
    readonly offset?: number
    readonly size?: number
  }
  readonly bindGroups: ReadonlyArray<{ readonly index: number; readonly handle: number }>
  readonly draw:
    | {
        readonly kind: "non-indexed"
        readonly vertexCount: number
        readonly instanceCount?: number
        readonly firstVertex?: number
        readonly firstInstance?: number
      }
    | {
        readonly kind: "indexed"
        readonly indexCount: number
        readonly instanceCount?: number
        readonly firstIndex?: number
        readonly baseVertex?: number
        readonly firstInstance?: number
      }
  readonly viewport?: {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
    readonly minDepth?: number
    readonly maxDepth?: number
  }
  readonly scissor?: {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
  }
}

export const GPU_CANVAS_FORMAT_TOKEN = "canvas"
export const GPU_CANVAS_SRGB_FORMAT_TOKEN = "canvas-srgb"

export function encodeGpuDescriptor(descriptor: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(descriptor))
}

function isGpuDescriptor<T>(value: unknown): value is T {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function decodeGpuDescriptor<T>(bytes: Uint8Array): T {
  // TextDecoder.decode rejects SharedArrayBuffer-backed views in Chrome; copy
  // the small descriptor payload before decoding.
  const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes.slice()))
  if (!isGpuDescriptor<T>(parsed)) {
    throw new Error("gpu descriptor payload must be a JSON object")
  }
  return parsed
}
