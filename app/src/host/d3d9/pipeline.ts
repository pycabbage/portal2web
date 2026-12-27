import {
  GPU_CANVAS_FORMAT_TOKEN,
  GPU_CANVAS_SRGB_FORMAT_TOKEN,
} from "../../shared/gpu-pipeline.ts"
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
  GpuStencilFaceDesc,
  GpuVertexAttributeDesc,
  GpuVertexBufferLayoutDesc,
} from "../../shared/gpu-pipeline.ts"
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
  readonly sizes?: ConstantBufferSizes
}

export type GpuDepthCompare = NonNullable<GpuDepthStencilDesc["depthCompare"]>
type StencilOp = NonNullable<GpuStencilFaceDesc["failOp"]>

const TOPOS: ReadonlyArray<GpuPrimitiveTopology | null> = [
  null,
  "point-list",
  "line-list",
  "line-strip",
  "triangle-list",
  "triangle-strip",
  "triangle-list",
]
const BLEND_TABLE: Record<number, GpuBlendFactor> = {
  1: "zero",
  2: "one",
  3: "src",
  4: "one-minus-src",
  5: "src-alpha",
  6: "one-minus-src-alpha",
  7: "dst-alpha",
  8: "one-minus-dst-alpha",
  9: "dst",
  10: "one-minus-dst",
  11: "src-alpha-saturated",
  12: "src-alpha",
  13: "one-minus-src-alpha",
  14: "constant",
  15: "one-minus-constant",
}
const BLEND_OPS: ReadonlyArray<GpuBlendOperation> = [
  "add",
  "add",
  "subtract",
  "reverse-subtract",
  "min",
  "max",
]
const CULLS: ReadonlyArray<"none" | "front" | "back"> = [
  "back",
  "none",
  "front",
  "back",
]
const CMPS: ReadonlyArray<GpuDepthCompare> = [
  "less-equal",
  "never",
  "less",
  "equal",
  "less-equal",
  "greater",
  "not-equal",
  "greater-equal",
  "always",
]
const SOPS: ReadonlyArray<StencilOp> = [
  "keep",
  "keep",
  "zero",
  "replace",
  "increment-clamp",
  "decrement-clamp",
  "invert",
  "increment-wrap",
  "decrement-wrap",
]
const ADDRS: ReadonlyArray<"clamp-to-edge" | "repeat" | "mirror-repeat"> = [
  "clamp-to-edge",
  "repeat",
  "mirror-repeat",
  "clamp-to-edge",
  "clamp-to-edge",
  "mirror-repeat",
]

export function primitiveTopologyOf(t: number): GpuPrimitiveTopology | null {
  return TOPOS[t] ?? null
}

export function vertexCountFor(t: number, n: number): number {
  return t === 1
    ? n
    : t === 2
      ? n * 2
      : t === 3
        ? n + 1
        : t === 4
          ? n * 3
          : t === 5 || t === 6
            ? n + 2
            : 0
}

export function indexCountFor(t: number, n: number): number {
  return t === 6 ? n * 3 : vertexCountFor(t, n)
}

export function depthCompareOf(zfunc: number): GpuDepthCompare {
  return CMPS[zfunc] ?? "less-equal"
}

function rs(m: ReadonlyMap<number, number>, k: number, def: number): number {
  return m.get(k) ?? def
}

function colorTargetOf(
  s: ReadonlyMap<number, number>,
  target?: GPUTextureFormat | null
): GpuColorTargetDesc {
  const writeMask = rs(s, 168, 0xf) & 0xf
  const srgb = rs(s, 194, 0) !== 0
  let format: GpuColorTargetDesc["format"] =
    target ?? (srgb ? GPU_CANVAS_SRGB_FORMAT_TOKEN : GPU_CANVAS_FORMAT_TOKEN)
  if (target && srgb) {
    format =
      target === "bgra8unorm"
        ? "bgra8unorm-srgb"
        : target === "rgba8unorm"
          ? "rgba8unorm-srgb"
          : target
  }
  if (rs(s, 27, 0) === 0) {
    return { format, writeMask }
  }
  const [sc, dc, oc, sep] = [
    rs(s, 19, 2),
    rs(s, 20, 1),
    rs(s, 171, 1),
    rs(s, 206, 0) !== 0,
  ]
  const [sa, da, oa] = sep
    ? [rs(s, 207, 2), rs(s, 208, 1), rs(s, 209, 1)]
    : [sc, dc, oc]
  return {
    format,
    writeMask,
    blend: {
      color: {
        srcFactor: BLEND_TABLE[sc] ?? "one",
        dstFactor: BLEND_TABLE[dc] ?? "one",
        operation: BLEND_OPS[oc] ?? "add",
      },
      alpha: {
        srcFactor: BLEND_TABLE[sa] ?? "one",
        dstFactor: BLEND_TABLE[da] ?? "one",
        operation: BLEND_OPS[oa] ?? "add",
      },
    },
  }
}

function buildVertexBuffers(
  els: ReadonlyArray<D3DVertexElement9>,
  streams: ReadonlyMap<number, VertexStreamState>,
  ovs: ReadonlyArray<D3D9VertexInputOverride> | undefined
): Array<GpuVertexBufferLayoutDesc> {
  const ovMap = new Map<string, D3D9VertexInputOverride>()
  for (const ov of ovs ?? []) {
    ovMap.set(`${ov.usage}:${ov.usageIndex}`, ov)
  }
  const bySt = new Map<number, Array<GpuVertexAttributeDesc>>()
  let maxS = -1
  for (const el of els) {
    const ov = ovMap.get(`${el.usage}:${el.usageIndex}`)
    const format = ov?.format ?? declTypeToVertexFormat(el.type)
    if (!format || el.stream > 7 || !streams.has(el.stream)) {
      continue
    }
    const list = bySt.get(el.stream) ?? []
    list.push({
      shaderLocation:
        ov?.shaderLocation ?? vertexInputLocation(el.usage, el.usageIndex),
      offset: el.offset,
      format,
    })
    bySt.set(el.stream, list)
    maxS = Math.max(maxS, el.stream)
  }
  const out: Array<GpuVertexBufferLayoutDesc> = []
  for (let s = 0; s <= maxS; s += 1) {
    const attrs = bySt.get(s)
    if (!attrs || attrs.length === 0) {
      out.push({ arrayStride: 4, attributes: [] })
      continue
    }
    attrs.sort((a, b) => a.offset - b.offset)
    out.push({
      arrayStride: Math.max(4, streams.get(s)?.stride ?? 4),
      stepMode: "vertex",
      attributes: attrs,
    })
  }
  return out
}

function depthStencilOf(
  s: ReadonlyMap<number, number>,
  format: GPUTextureFormat
): GpuDepthStencilDesc | undefined {
  if (rs(s, 7, 1) === 0) {
    return undefined
  }
  const face: GpuStencilFaceDesc = {
    compare: depthCompareOf(rs(s, 56, 8)),
    failOp: SOPS[rs(s, 53, 1)] ?? "keep",
    depthFailOp: SOPS[rs(s, 54, 1)] ?? "keep",
    passOp: SOPS[rs(s, 55, 1)] ?? "keep",
  }
  return {
    format,
    depthWriteEnabled: rs(s, 14, 1) !== 0,
    depthCompare: depthCompareOf(rs(s, 23, 4)),
    ...(rs(s, 52, 0) !== 0
      ? {
          stencilFront: face,
          stencilBack: face,
          stencilReadMask: rs(s, 58, 0xff) & 0xff,
          stencilWriteMask: rs(s, 59, 0xff) & 0xff,
        }
      : null),
  }
}

export function buildPipelineDescriptor(input: {
  readonly colorFormat?: GPUTextureFormat | null
  readonly depthFormat?: GPUTextureFormat | null
  readonly topology: GpuPrimitiveTopology
  readonly program: D3D9ShaderProgramSource
  readonly vertexModuleHandle: number
  readonly fragmentModuleHandle: number
  readonly vertexEntryPoint: string
  readonly fragmentEntryPoint: string
  readonly elements: ReadonlyArray<D3DVertexElement9>
  readonly streams: ReadonlyMap<number, VertexStreamState>
  readonly renderStates: ReadonlyMap<number, number>
  readonly indexFormat?: "uint16" | "uint32" | null
}): { readonly descriptor: GpuRenderPipelineDesc; readonly key: string } {
  const strip =
    input.topology === "line-strip" || input.topology === "triangle-strip"
  const descriptor: GpuRenderPipelineDesc = {
    vertex: {
      module: input.vertexModuleHandle,
      entryPoint: input.vertexEntryPoint,
    },
    fragment: {
      module: input.fragmentModuleHandle,
      entryPoint: input.fragmentEntryPoint,
    },
    vertexBuffers: buildVertexBuffers(
      input.elements,
      input.streams,
      input.program.vertex.vertexInputs
    ),
    colorTargets: [colorTargetOf(input.renderStates, input.colorFormat)],
    primitive: {
      topology: input.topology,
      stripIndexFormat: strip ? (input.indexFormat ?? "uint32") : undefined,
      cullMode: CULLS[rs(input.renderStates, 22, 3)] ?? "back",
      frontFace: "cw",
    },
    depthStencil: depthStencilOf(
      input.renderStates,
      input.depthFormat ?? "depth24plus"
    ),
    multisample: { count: 1 },
  }
  return { descriptor, key: JSON.stringify(descriptor) }
}

function flt(v: number | undefined): "nearest" | "linear" {
  return v === 2 || v === 3 ? "linear" : "nearest"
}

export function buildSamplerDescriptor(s: ReadonlyMap<number, number>): {
  descriptor: GpuSamplerDesc
  key: string
} {
  const [mag, min] = [flt(s.get(5)), flt(s.get(6))]
  const mipS = s.get(7) ?? 0
  const aniso = s.get(10) ?? 1
  const reqMip = s.get(9) ?? 0
  const maxMip =
    Number.isFinite(reqMip) && reqMip > 0 ? Math.min(32, Math.floor(reqMip)) : 0
  const descriptor: GpuSamplerDesc = {
    addressModeU: ADDRS[s.get(1) ?? 1] ?? "clamp-to-edge",
    addressModeV: ADDRS[s.get(2) ?? 1] ?? "clamp-to-edge",
    addressModeW: ADDRS[s.get(3) ?? 1] ?? "clamp-to-edge",
    magFilter: mag,
    minFilter: min,
    mipmapFilter: mipS === 0 ? "nearest" : flt(mipS),
    lodMinClamp: maxMip,
    lodMaxClamp: mipS === 0 ? maxMip : 32,
    maxAnisotropy:
      min === "linear" &&
      mag === "linear" &&
      Number.isFinite(aniso) &&
      aniso > 1
        ? Math.min(16, aniso | 0)
        : 1,
  }
  return { descriptor, key: JSON.stringify(descriptor) }
}

function constEntries(
  spec: D3D9ConstantBindingSpec,
  vs: boolean,
  b: ConstantBufferHandles,
  sz: ConstantBufferSizes | undefined
): Array<GpuBindGroupEntryDesc> {
  const s = sz ?? b.sizes
  const slots: ReadonlyArray<
    readonly [number | undefined, number, number | undefined]
  > = [
    [
      spec.floatBinding,
      vs ? b.vsFloat : b.psFloat,
      vs ? s?.vsFloat : s?.psFloat,
    ],
    [spec.boolBinding, vs ? b.vsBool : b.psBool, vs ? s?.vsBool : s?.psBool],
    [spec.intBinding, vs ? b.vsInt : b.psInt, vs ? s?.vsInt : s?.psInt],
  ]
  const out: Array<GpuBindGroupEntryDesc> = []
  for (const [binding, handle, size] of slots) {
    if (binding !== undefined) {
      out.push(
        size !== undefined && Number.isFinite(size) && size > 0
          ? { binding, kind: "buffer", handle, size: Math.floor(size) }
          : { binding, kind: "buffer", handle }
      )
    }
  }
  return out
}

export function buildBindGroupRequests(input: {
  readonly pipelineHandle: number
  readonly program: D3D9ShaderProgramSource
  readonly constantBuffers: ConstantBufferHandles
  readonly constantBufferSizes?: ConstantBufferSizes
  readonly resolveSamplerHandle: (stage: number) => number
  readonly resolveTextureHandle: (
    stage: number
  ) => { handle: number; dimension?: "2d" | "cube" | "3d" } | null
  readonly fallbackTextureHandle: number
}): Array<{
  readonly group: number
  readonly descriptor: GpuBindGroupDesc
  readonly cacheKey: string
}> {
  const byGroup = new Map<number, Map<number, GpuBindGroupEntryDesc>>()
  function put(g: number, entries: ReadonlyArray<GpuBindGroupEntryDesc>): void {
    const map = byGroup.get(g) ?? new Map<number, GpuBindGroupEntryDesc>()
    for (const e of entries) {
      map.set(e.binding, e)
    }
    byGroup.set(g, map)
  }
  for (const [stage, vs] of [
    [input.program.vertex, true],
    [input.program.fragment, false],
  ] as const) {
    if (stage.constants) {
      put(
        stage.constants.group,
        constEntries(
          stage.constants,
          vs,
          input.constantBuffers,
          input.constantBufferSizes
        )
      )
    }
    for (const s of stage.samplers ?? []) {
      const tex = input.resolveTextureHandle(s.stage)
      put(s.group, [
        {
          binding: s.textureBinding,
          kind: "texture",
          handle: tex?.handle ?? input.fallbackTextureHandle,
          dimension: tex?.dimension ?? "2d",
        },
        {
          binding: s.samplerBinding,
          kind: "sampler",
          handle: input.resolveSamplerHandle(s.stage),
        },
      ])
    }
  }
  const out: Array<{
    group: number
    descriptor: GpuBindGroupDesc
    cacheKey: string
  }> = []
  for (const [group, map] of byGroup) {
    const descriptor: GpuBindGroupDesc = {
      pipeline: input.pipelineHandle,
      group,
      entries: [...map.values()].sort((a, b) => a.binding - b.binding),
    }
    out.push({ group, descriptor, cacheKey: JSON.stringify(descriptor) })
  }
  return out
}
