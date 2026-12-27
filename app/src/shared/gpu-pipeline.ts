export type GpuVertexFormat = GPUVertexFormat
export type GpuPrimitiveTopology = GPUPrimitiveTopology
export type GpuBlendFactor = GPUBlendFactor
export type GpuBlendOperation = GPUBlendOperation

export interface GpuVertexAttributeDesc {
  readonly shaderLocation: number
  readonly offset: number
  readonly format: GpuVertexFormat
}

export interface GpuVertexBufferLayoutDesc {
  readonly arrayStride: number
  readonly stepMode?: GPUVertexStepMode
  readonly attributes: ReadonlyArray<GpuVertexAttributeDesc>
}

interface GpuBlendComp {
  readonly srcFactor: GpuBlendFactor
  readonly dstFactor: GpuBlendFactor
  readonly operation: GpuBlendOperation
}

export interface GpuColorTargetDesc {
  readonly format: "canvas" | "canvas-srgb" | GPUTextureFormat
  readonly blend?: {
    readonly color: GpuBlendComp
    readonly alpha: GpuBlendComp
  }
  readonly writeMask?: number
}

export interface GpuStencilFaceDesc {
  readonly compare?: GPUCompareFunction
  readonly failOp?: GPUStencilOperation
  readonly depthFailOp?: GPUStencilOperation
  readonly passOp?: GPUStencilOperation
}

export interface GpuDepthStencilDesc {
  readonly format: GPUTextureFormat
  readonly depthWriteEnabled?: boolean
  readonly depthCompare?: GPUCompareFunction
  readonly stencilFront?: GpuStencilFaceDesc
  readonly stencilBack?: GpuStencilFaceDesc
  readonly stencilReadMask?: number
  readonly stencilWriteMask?: number
}

export interface GpuRenderPipelineDesc {
  readonly label?: string
  readonly vertex: { readonly module: number; readonly entryPoint: string }
  readonly fragment?: { readonly module: number; readonly entryPoint: string }
  readonly vertexBuffers: ReadonlyArray<GpuVertexBufferLayoutDesc>
  readonly colorTargets: ReadonlyArray<GpuColorTargetDesc>
  readonly primitive?: {
    readonly topology: GpuPrimitiveTopology
    readonly stripIndexFormat?: GPUIndexFormat
    readonly cullMode?: GPUCullMode
    readonly frontFace?: GPUFrontFace
  }
  readonly depthStencil?: GpuDepthStencilDesc | null
  readonly multisample?: { readonly count: number }
}

export interface GpuSamplerDesc {
  readonly label?: string
  readonly addressModeU?: GPUAddressMode
  readonly addressModeV?: GPUAddressMode
  readonly addressModeW?: GPUAddressMode
  readonly magFilter?: GPUFilterMode
  readonly minFilter?: GPUFilterMode
  readonly mipmapFilter?: GPUMipmapFilterMode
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
  readonly dimension?: GPUTextureViewDimension
  readonly viewFormat?: GPUTextureFormat
  readonly baseMipLevel?: number
  readonly mipLevelCount?: number
}

export interface GpuBindGroupDesc {
  readonly label?: string
  readonly pipeline: number
  readonly group: number
  readonly entries: ReadonlyArray<GpuBindGroupEntryDesc>
}

export interface GpuRenderTargetRef {
  readonly handle: number
  readonly level?: number
}

export interface GpuDrawPrimitivesDesc {
  readonly pipeline: number
  readonly renderTargets?: ReadonlyArray<GpuRenderTargetRef>
  readonly depthStencilTarget?: GpuRenderTargetRef | null
  readonly stencilReference?: number
  readonly vertexBuffers: ReadonlyArray<{
    readonly slot: number
    readonly handle: number
    readonly offset?: number
    readonly size?: number
  }>
  readonly indexBuffer?: {
    readonly handle: number
    readonly format: GPUIndexFormat
    readonly offset?: number
    readonly size?: number
  }
  readonly bindGroups: ReadonlyArray<{
    readonly index: number
    readonly handle: number
  }>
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

function isGpuDescriptor<T>(v: unknown): v is T {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

export function decodeGpuDescriptor<T>(bytes: Uint8Array): T {
  const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes.slice()))
  if (!isGpuDescriptor<T>(parsed)) {
    throw new Error("gpu descriptor payload must be a JSON object")
  }
  return parsed
}
