import { GPU_CANVAS_FORMAT_TOKEN, GPU_CANVAS_SRGB_FORMAT_TOKEN } from "../../shared/gpu-pipeline.ts"
import type {
  GpuBindGroupDesc,
  GpuBindGroupEntryDesc,
  GpuBlendFactor,
  GpuBlendOperation,
  GpuColorTargetDesc,
  GpuDepthStencilDesc,
  GpuPrimitiveTopology,
  GpuRenderPipelineDesc,
  GpuSamplerDesc,
  GpuVertexAttributeDesc,
  GpuVertexBufferLayoutDesc,
} from "../../shared/gpu-pipeline.ts"
import {
  D3DRS_ALPHABLENDENABLE,
  D3DRS_BLENDOP,
  D3DRS_BLENDOPALPHA,
  D3DRS_COLORWRITEENABLE,
  D3DRS_CULLMODE,
  D3DRS_DESTBLEND,
  D3DRS_DESTBLENDALPHA,
  D3DRS_SEPARATEALPHABLENDENABLE,
  D3DRS_SRCBLEND,
  D3DRS_SRCBLENDALPHA,
  D3DRS_SRGBWRITEENABLE,
  D3DRS_ZENABLE,
  D3DRS_ZFUNC,
  D3DRS_ZWRITEENABLE,
  D3DSAMP_ADDRESSU,
  D3DSAMP_ADDRESSV,
  D3DSAMP_ADDRESSW,
  D3DSAMP_MAGFILTER,
  D3DSAMP_MAXANISOTROPY,
  D3DSAMP_MAXMIPLEVEL,
  D3DSAMP_MINFILTER,
  D3DSAMP_MIPFILTER,
  D3DBLENDOP_ADD,
  D3DBLENDOP_MAX,
  D3DBLENDOP_MIN,
  D3DBLENDOP_REVSUBTRACT,
  D3DBLENDOP_SUBTRACT,
  D3DBLEND_BLENDFACTOR,
  D3DBLEND_BOTHINVSRCALPHA,
  D3DBLEND_BOTHSRCALPHA,
  D3DBLEND_DESTALPHA,
  D3DBLEND_DESTCOLOR,
  D3DBLEND_INVBLENDFACTOR,
  D3DBLEND_INVDESTALPHA,
  D3DBLEND_INVDESTCOLOR,
  D3DBLEND_INVSRCALPHA,
  D3DBLEND_INVSRCCOLOR,
  D3DBLEND_ONE,
  D3DBLEND_SRCALPHA,
  D3DBLEND_SRCALPHASAT,
  D3DBLEND_SRCCOLOR,
  D3DBLEND_ZERO,
  D3DCMP_ALWAYS,
  D3DCMP_EQUAL,
  D3DCMP_GREATER,
  D3DCMP_GREATEREQUAL,
  D3DCMP_LESS,
  D3DCMP_LESSEQUAL,
  D3DCMP_NEVER,
  D3DCMP_NOTEQUAL,
  D3DCULL_CCW,
  D3DCULL_CW,
  D3DCULL_NONE,
  D3DPRIM_LINELIST,
  D3DPRIM_LINESTRIP,
  D3DPRIM_POINTLIST,
  D3DPRIM_TRIANGLEFAN,
  D3DPRIM_TRIANGLELIST,
  D3DPRIM_TRIANGLESTRIP,
  D3DTADDRESS_BORDER,
  D3DTADDRESS_CLAMP,
  D3DTADDRESS_MIRROR,
  D3DTADDRESS_MIRRORONCE,
  D3DTADDRESS_WRAP,
  D3DTEXF_ANISOTROPIC,
  D3DTEXF_LINEAR,
  D3DTEXF_NONE,
} from "./constants.ts"
import type { D3DVertexElement9 } from "./structs.ts"
import type {
  D3D9ConstantBindingSpec,
  D3D9ShaderProgramSource,
  D3D9VertexInputOverride,
} from "./shader.ts"
import { declTypeToVertexFormat, vertexInputLocation } from "./shader.ts"

export interface VertexStreamState {
  readonly vbPtr: number
  readonly offset: number
  readonly stride: number
}

export interface ConstantBufferSizes {
  readonly vsFloat?: number
  readonly vsBool?: number
  readonly vsInt?: number
  readonly psFloat?: number
  readonly psBool?: number
  readonly psInt?: number
}

export interface ConstantBufferHandles {
  readonly vsFloat: number
  readonly vsBool: number
  readonly vsInt: number
  readonly psFloat: number
  readonly psBool: number
  readonly psInt: number
  /** Optional binding sizes in bytes; emitted on bind group entries when present. */
  readonly sizes?: ConstantBufferSizes
}

export interface PipelineBuildInput {
  readonly topology: GpuPrimitiveTopology
  readonly program: D3D9ShaderProgramSource
  readonly vertexModuleHandle: number
  readonly fragmentModuleHandle: number
  readonly vertexEntryPoint: string
  readonly fragmentEntryPoint: string
  readonly elements: ReadonlyArray<D3DVertexElement9>
  readonly streams: ReadonlyMap<number, VertexStreamState>
  readonly renderStates: ReadonlyMap<number, number>
  readonly indexFormat: "uint16" | "uint32" | null
}

export interface BuiltPipeline {
  readonly descriptor: GpuRenderPipelineDesc
  readonly key: string
  readonly warnings: ReadonlyArray<string>
}

export function primitiveTopologyOf(primitiveType: number): GpuPrimitiveTopology | null {
  switch (primitiveType) {
    case D3DPRIM_POINTLIST:
      return "point-list"
    case D3DPRIM_LINELIST:
      return "line-list"
    case D3DPRIM_LINESTRIP:
      return "line-strip"
    case D3DPRIM_TRIANGLELIST:
      return "triangle-list"
    case D3DPRIM_TRIANGLESTRIP:
      return "triangle-strip"
    case D3DPRIM_TRIANGLEFAN:
      // WebGPU has no triangle-fan topology; shim currently skips fan draws.
      return null
    default:
      return null
  }
}

export function vertexCountFor(primitiveType: number, primitiveCount: number): number {
  switch (primitiveType) {
    case D3DPRIM_POINTLIST:
      return primitiveCount
    case D3DPRIM_LINELIST:
      return primitiveCount * 2
    case D3DPRIM_LINESTRIP:
      return primitiveCount + 1
    case D3DPRIM_TRIANGLELIST:
      return primitiveCount * 3
    case D3DPRIM_TRIANGLESTRIP:
    case D3DPRIM_TRIANGLEFAN:
      return primitiveCount + 2
    default:
      return 0
  }
}

export function indexCountFor(primitiveType: number, primitiveCount: number): number {
  return vertexCountFor(primitiveType, primitiveCount)
}

function blendFactorOf(value: number): GpuBlendFactor {
  switch (value) {
    case D3DBLEND_ZERO:
      return "zero"
    case D3DBLEND_ONE:
      return "one"
    case D3DBLEND_SRCCOLOR:
      return "src"
    case D3DBLEND_INVSRCCOLOR:
      return "one-minus-src"
    case D3DBLEND_SRCALPHA:
      return "src-alpha"
    case D3DBLEND_INVSRCALPHA:
      return "one-minus-src-alpha"
    case D3DBLEND_DESTALPHA:
      return "dst-alpha"
    case D3DBLEND_INVDESTALPHA:
      return "one-minus-dst-alpha"
    case D3DBLEND_DESTCOLOR:
      return "dst"
    case D3DBLEND_INVDESTCOLOR:
      return "one-minus-dst"
    case D3DBLEND_SRCALPHASAT:
      return "src-alpha-saturated"
    case D3DBLEND_BLENDFACTOR:
      return "constant"
    case D3DBLEND_INVBLENDFACTOR:
      return "one-minus-constant"
    case D3DBLEND_BOTHSRCALPHA:
      return "src-alpha"
    case D3DBLEND_BOTHINVSRCALPHA:
      return "one-minus-src-alpha"
    default:
      return "one"
  }
}

function blendOperationOf(value: number): GpuBlendOperation {
  switch (value) {
    case D3DBLENDOP_SUBTRACT:
      return "subtract"
    case D3DBLENDOP_REVSUBTRACT:
      return "reverse-subtract"
    case D3DBLENDOP_MIN:
      return "min"
    case D3DBLENDOP_MAX:
      return "max"
    case D3DBLENDOP_ADD:
    default:
      return "add"
  }
}

function colorTargetOf(renderStates: ReadonlyMap<number, number>): GpuColorTargetDesc {
  const writeMask = (renderStates.get(D3DRS_COLORWRITEENABLE) ?? 0xf) & 0xf
  // SRGBWRITEENABLE selects an sRGB canvas view (minimal write-path support).
  const format =
    (renderStates.get(D3DRS_SRGBWRITEENABLE) ?? 0) !== 0
      ? GPU_CANVAS_SRGB_FORMAT_TOKEN
      : GPU_CANVAS_FORMAT_TOKEN
  if ((renderStates.get(D3DRS_ALPHABLENDENABLE) ?? 0) === 0) {
    return { format, writeMask }
  }
  const srcColor = renderStates.get(D3DRS_SRCBLEND) ?? D3DBLEND_ONE
  const dstColor = renderStates.get(D3DRS_DESTBLEND) ?? D3DBLEND_ZERO
  const opColor = renderStates.get(D3DRS_BLENDOP) ?? D3DBLENDOP_ADD
  const separate = (renderStates.get(D3DRS_SEPARATEALPHABLENDENABLE) ?? 0) !== 0
  const srcAlpha = separate ? (renderStates.get(D3DRS_SRCBLENDALPHA) ?? D3DBLEND_ONE) : srcColor
  const dstAlpha = separate ? (renderStates.get(D3DRS_DESTBLENDALPHA) ?? D3DBLEND_ZERO) : dstColor
  const opAlpha = separate ? (renderStates.get(D3DRS_BLENDOPALPHA) ?? D3DBLENDOP_ADD) : opColor
  return {
    format,
    writeMask,
    blend: {
      color: {
        srcFactor: blendFactorOf(srcColor),
        dstFactor: blendFactorOf(dstColor),
        operation: blendOperationOf(opColor),
      },
      alpha: {
        srcFactor: blendFactorOf(srcAlpha),
        dstFactor: blendFactorOf(dstAlpha),
        operation: blendOperationOf(opAlpha),
      },
    },
  }
}

function cullModeOf(renderStates: ReadonlyMap<number, number>): "none" | "front" | "back" {
  switch (renderStates.get(D3DRS_CULLMODE) ?? D3DCULL_CCW) {
    case D3DCULL_NONE:
      return "none"
    case D3DCULL_CW:
      return "front"
    case D3DCULL_CCW:
    default:
      return "back"
  }
}

function buildVertexBuffers(
  elements: ReadonlyArray<D3DVertexElement9>,
  streams: ReadonlyMap<number, VertexStreamState>,
  overrides: ReadonlyArray<D3D9VertexInputOverride> | undefined,
  warnings: Array<string>
): Array<GpuVertexBufferLayoutDesc> {
  const overrideMap = new Map<string, D3D9VertexInputOverride>()
  for (const override of overrides ?? []) {
    overrideMap.set(`${override.usage}:${override.usageIndex}`, override)
  }
  const attributesByStream = new Map<number, Array<GpuVertexAttributeDesc>>()
  let maxStream = -1
  for (const element of elements) {
    const override = overrideMap.get(`${element.usage}:${element.usageIndex}`)
    const format = override?.format ?? declTypeToVertexFormat(element.type)
    if (!format) {
      warnings.push(`unsupported D3DDECLTYPE ${element.type} on usage ${element.usage}`)
      continue
    }
    const stream = element.stream
    if (stream > 7) {
      warnings.push(`vertex stream ${stream} exceeds WebGPU maxVertexBuffers=8`)
      continue
    }
    const streamState = streams.get(stream)
    if (!streamState) {
      warnings.push(`vertex declaration references unbound stream ${stream}`)
      continue
    }
    const location =
      override?.shaderLocation ?? vertexInputLocation(element.usage, element.usageIndex)
    const list = attributesByStream.get(stream) ?? []
    list.push({ shaderLocation: location, offset: element.offset, format })
    attributesByStream.set(stream, list)
    maxStream = Math.max(maxStream, stream)
  }
  const buffers: Array<GpuVertexBufferLayoutDesc> = []
  for (let stream = 0; stream <= maxStream; stream += 1) {
    const attributes = attributesByStream.get(stream)
    if (!attributes || attributes.length === 0) {
      buffers.push({ arrayStride: 4, attributes: [] })
      continue
    }
    attributes.sort((a, b) => a.offset - b.offset)
    const streamState = streams.get(stream)
    if (!streamState || streamState.stride <= 0) {
      warnings.push(`vertex stream ${stream} has invalid stride`)
    }
    buffers.push({
      arrayStride: Math.max(4, streamState?.stride ?? 4),
      stepMode: "vertex",
      attributes,
    })
  }
  return buffers
}

export type GpuDepthCompare = NonNullable<GpuDepthStencilDesc["depthCompare"]>

export function depthCompareOf(zfunc: number): GpuDepthCompare {
  switch (zfunc) {
    case D3DCMP_NEVER:
      return "never"
    case D3DCMP_LESS:
      return "less"
    case D3DCMP_EQUAL:
      return "equal"
    case D3DCMP_LESSEQUAL:
      return "less-equal"
    case D3DCMP_GREATER:
      return "greater"
    case D3DCMP_NOTEQUAL:
      return "not-equal"
    case D3DCMP_GREATEREQUAL:
      return "greater-equal"
    case D3DCMP_ALWAYS:
      return "always"
    default:
      return "less-equal"
  }
}

function depthStencilOf(
  renderStates: ReadonlyMap<number, number>
): GpuDepthStencilDesc | undefined {
  if ((renderStates.get(D3DRS_ZENABLE) ?? 1) === 0) {
    return undefined
  }
  return {
    format: "depth24plus",
    depthWriteEnabled: (renderStates.get(D3DRS_ZWRITEENABLE) ?? 1) !== 0,
    depthCompare: depthCompareOf(renderStates.get(D3DRS_ZFUNC) ?? D3DCMP_LESSEQUAL),
  }
}

export function buildPipelineDescriptor(input: PipelineBuildInput): BuiltPipeline {
  const warnings: Array<string> = []
  const renderStates = input.renderStates
  const vertexBuffers = buildVertexBuffers(
    input.elements,
    input.streams,
    input.program.vertex.vertexInputs,
    warnings
  )
  const colorTarget = colorTargetOf(renderStates)
  const depthStencil = depthStencilOf(renderStates)
  const descriptor: GpuRenderPipelineDesc = {
    vertex: { module: input.vertexModuleHandle, entryPoint: input.vertexEntryPoint },
    fragment: { module: input.fragmentModuleHandle, entryPoint: input.fragmentEntryPoint },
    vertexBuffers,
    colorTargets: [colorTarget],
    primitive: {
      topology: input.topology,
      stripIndexFormat:
        input.topology === "line-strip" || input.topology === "triangle-strip"
          ? (input.indexFormat ?? "uint32")
          : undefined,
      cullMode: cullModeOf(renderStates),
      frontFace: "cw",
    },
    depthStencil,
    multisample: { count: 1 },
  }
  return { descriptor, key: JSON.stringify(descriptor), warnings }
}

function addressModeOf(value: number): "clamp-to-edge" | "repeat" | "mirror-repeat" {
  // WebGPU has no border-color address mode; D3DTADDRESS_BORDER approximates
  // to clamp-to-edge. MIRRORONCE approximates to mirror-repeat.
  switch (value) {
    case D3DTADDRESS_WRAP:
      return "repeat"
    case D3DTADDRESS_MIRROR:
    case D3DTADDRESS_MIRRORONCE:
      return "mirror-repeat"
    case D3DTADDRESS_CLAMP:
    case D3DTADDRESS_BORDER:
    default:
      return "clamp-to-edge"
  }
}

function filterOf(value: number | undefined): "nearest" | "linear" {
  // WebGPU models anisotropic minification/magnification as linear sampling
  // with maxAnisotropy > 1; D3DTEXF_ANISOTROPIC is not a distinct filter kind.
  if (value === D3DTEXF_LINEAR || value === D3DTEXF_ANISOTROPIC) {
    return "linear"
  }
  return "nearest"
}

export function buildSamplerDescriptor(states: ReadonlyMap<number, number>): {
  descriptor: GpuSamplerDesc
  key: string
} {
  const mag = filterOf(states.get(D3DSAMP_MAGFILTER))
  const min = filterOf(states.get(D3DSAMP_MINFILTER))
  const mipFilterState = states.get(D3DSAMP_MIPFILTER) ?? D3DTEXF_NONE
  const mipmapDisabled = mipFilterState === D3DTEXF_NONE
  const mip = mipmapDisabled ? "nearest" : filterOf(mipFilterState)
  const requestedAniso = states.get(D3DSAMP_MAXANISOTROPY) ?? 1
  const maxAnisotropy =
    min === "linear" && mag === "linear" && Number.isFinite(requestedAniso) && requestedAniso > 1
      ? Math.min(16, requestedAniso | 0)
      : 1
  const requestedMaxMip = states.get(D3DSAMP_MAXMIPLEVEL) ?? 0
  const maxMipLevel =
    Number.isFinite(requestedMaxMip) && requestedMaxMip > 0
      ? Math.min(32, Math.floor(requestedMaxMip))
      : 0
  // D3D9 MAXMIPLEVEL is the index of the largest (finest) map allowed, which
  // corresponds to WebGPU's minimum LOD clamp. MIPFILTER=NONE pins sampling to
  // that level instead of blending mipmaps.
  // D3DSAMP_MIPMAPLODBIAS has no GPUSamplerDescriptor equivalent (WebGPU
  // requires textureSampleBias in WGSL), so it is currently ignored.
  const lodMinClamp = maxMipLevel
  const lodMaxClamp = mipmapDisabled ? maxMipLevel : 32
  const descriptor: GpuSamplerDesc = {
    addressModeU: addressModeOf(states.get(D3DSAMP_ADDRESSU) ?? D3DTADDRESS_WRAP),
    addressModeV: addressModeOf(states.get(D3DSAMP_ADDRESSV) ?? D3DTADDRESS_WRAP),
    addressModeW: addressModeOf(states.get(D3DSAMP_ADDRESSW) ?? D3DTADDRESS_WRAP),
    magFilter: mag,
    minFilter: min,
    mipmapFilter: mip,
    lodMinClamp,
    lodMaxClamp,
    maxAnisotropy,
  }
  return { descriptor, key: JSON.stringify(descriptor) }
}

export interface BindGroupBuildInput {
  readonly pipelineHandle: number
  readonly program: D3D9ShaderProgramSource
  readonly constantBuffers: ConstantBufferHandles
  /** Optional constant-buffer sizes in bytes (shim already tracks these). */
  readonly constantBufferSizes?: ConstantBufferSizes
  readonly resolveSamplerHandle: (stage: number) => number
  readonly resolveTextureHandle: (
    stage: number
  ) => { handle: number; dimension?: "2d" | "cube" | "3d" } | null
  readonly fallbackTextureHandle: number
}

export interface BindGroupRequest {
  readonly group: number
  readonly descriptor: GpuBindGroupDesc
  readonly cacheKey: string
}

function constantEntries(
  spec: D3D9ConstantBindingSpec,
  target: "vertex" | "pixel",
  buffers: ConstantBufferHandles,
  sizes: ConstantBufferSizes | undefined
): Array<GpuBindGroupEntryDesc> {
  const entries: Array<GpuBindGroupEntryDesc> = []
  const pushBuffer = (binding: number, handle: number, size: number | undefined): void => {
    if (size !== undefined && Number.isFinite(size) && size > 0) {
      entries.push({ binding, kind: "buffer", handle, size: Math.floor(size) })
    } else {
      entries.push({ binding, kind: "buffer", handle })
    }
  }
  const resolvedSizes = sizes ?? buffers.sizes
  if (spec.floatBinding !== undefined) {
    const handle = target === "vertex" ? buffers.vsFloat : buffers.psFloat
    const size = target === "vertex" ? resolvedSizes?.vsFloat : resolvedSizes?.psFloat
    pushBuffer(spec.floatBinding, handle, size)
  }
  if (spec.boolBinding !== undefined) {
    const handle = target === "vertex" ? buffers.vsBool : buffers.psBool
    const size = target === "vertex" ? resolvedSizes?.vsBool : resolvedSizes?.psBool
    pushBuffer(spec.boolBinding, handle, size)
  }
  if (spec.intBinding !== undefined) {
    const handle = target === "vertex" ? buffers.vsInt : buffers.psInt
    const size = target === "vertex" ? resolvedSizes?.vsInt : resolvedSizes?.psInt
    pushBuffer(spec.intBinding, handle, size)
  }
  return entries
}

export function buildBindGroupRequests(input: BindGroupBuildInput): Array<BindGroupRequest> {
  const byGroup = new Map<number, Array<GpuBindGroupEntryDesc>>()
  const addEntries = (group: number, entries: Array<GpuBindGroupEntryDesc>): void => {
    const list = byGroup.get(group) ?? []
    list.push(...entries)
    byGroup.set(group, list)
  }
  const vertexConstants = input.program.vertex.constants
  if (vertexConstants) {
    addEntries(
      vertexConstants.group,
      constantEntries(vertexConstants, "vertex", input.constantBuffers, input.constantBufferSizes)
    )
  }
  const pixelConstants = input.program.fragment.constants
  if (pixelConstants) {
    addEntries(
      pixelConstants.group,
      constantEntries(pixelConstants, "pixel", input.constantBuffers, input.constantBufferSizes)
    )
  }
  for (const stageSource of [input.program.vertex, input.program.fragment]) {
    for (const sampler of stageSource.samplers ?? []) {
      const texture = input.resolveTextureHandle(sampler.stage)
      const samplerHandle = input.resolveSamplerHandle(sampler.stage)
      addEntries(sampler.group, [
        {
          binding: sampler.textureBinding,
          kind: "texture",
          handle: texture?.handle ?? input.fallbackTextureHandle,
          dimension: texture?.dimension ?? "2d",
        },
        {
          binding: sampler.samplerBinding,
          kind: "sampler",
          handle: samplerHandle,
        },
      ])
    }
  }
  const requests: Array<BindGroupRequest> = []
  for (const [group, entries] of byGroup) {
    const unique = new Map<number, GpuBindGroupEntryDesc>()
    for (const entry of entries) {
      unique.set(entry.binding, entry)
    }
    const sorted = [...unique.values()].sort((a, b) => a.binding - b.binding)
    const descriptor: GpuBindGroupDesc = {
      pipeline: input.pipelineHandle,
      group,
      entries: sorted,
    }
    requests.push({ group, descriptor, cacheKey: JSON.stringify(descriptor) })
  }
  return requests
}
