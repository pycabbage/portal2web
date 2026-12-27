import { Sha256 } from "../../shared/sha256.ts"
import type { GpuVertexFormat } from "../../shared/gpu-pipeline.ts"
import type { WasmMemory } from "../sdl/memory.ts"

export interface D3D9VertexInputOverride {
  readonly usage: number
  readonly usageIndex: number
  readonly shaderLocation: number
  readonly format?: GpuVertexFormat
}

export interface D3D9ConstantBindingSpec {
  readonly group: number
  readonly floatBinding?: number
  readonly floatRegisters?: number
  readonly boolBinding?: number
  readonly boolRegisters?: number
  readonly intBinding?: number
  readonly intRegisters?: number
}

export interface D3D9SamplerBindingSpec {
  readonly stage: number
  readonly group: number
  readonly textureBinding: number
  readonly samplerBinding: number
}

export interface D3D9ShaderStageSource {
  readonly wgsl: string
  readonly entryPoint?: string
  readonly label?: string
  readonly constants?: D3D9ConstantBindingSpec
  readonly samplers?: ReadonlyArray<D3D9SamplerBindingSpec>
  readonly vertexInputs?: ReadonlyArray<D3D9VertexInputOverride>
}

export interface D3D9ShaderProgramSource {
  readonly vertex: D3D9ShaderStageSource
  readonly fragment: D3D9ShaderStageSource
  readonly label?: string
}

export interface D3D9ConvertedShaderPair {
  readonly vertexKey?: string
  readonly pixelKey?: string
  readonly vertexBytecode?: Uint8Array
  readonly pixelBytecode?: Uint8Array
  readonly vertex: D3D9ShaderStageSource
  readonly fragment: D3D9ShaderStageSource
  readonly label?: string
  readonly rewriteVcsBindings?: boolean
}

export interface D3D9ShaderLibraryOptions {
  readonly resolveVertexShader?: (
    key: string,
    bc?: Uint8Array
  ) => D3D9ShaderStageSource | null
  readonly resolvePixelShader?: (
    key: string,
    bc?: Uint8Array
  ) => D3D9ShaderStageSource | null
  readonly resolveProgram?: (
    vk: string,
    pk: string,
    v: D3D9ShaderStageSource | null,
    f: D3D9ShaderStageSource | null
  ) => D3D9ShaderProgramSource | null
}

export function shaderKeyOf(bytecode: Uint8Array): string {
  return new Sha256().update(bytecode).digestHex()
}

export function measureD3D9ShaderBytecode(
  mem: WasmMemory,
  ptr: number,
  maxDwords = 65_536
): {
  readonly bytes: Uint8Array
  readonly dwordLength: number
  readonly version: number
} | null {
  if (ptr === 0) {
    return null
  }
  const version = mem.u32(ptr)
  const isSm1 = (version & 0xff_00) === 0x01_00
  let cur = ptr + 4
  let dwords = 1
  const end = Math.min(mem.byteLength, ptr + maxDwords * 4)
  while (cur + 4 <= end && dwords < maxDwords) {
    const tok = mem.u32(cur)
    dwords += 1
    cur += 4
    if (tok === 0x00_00_ff_ff) {
      return {
        bytes: mem.readBytes(ptr, dwords * 4),
        dwordLength: dwords,
        version,
      }
    }
    const adv =
      (tok & 0xff_ff) === 0xff_fe
        ? Math.min((tok >>> 16) & 0x7f_ff, maxDwords - dwords)
        : isSm1
          ? 0
          : (tok >>> 24) & 0x0f
    cur += adv * 4
    dwords += adv
  }
  return null
}

const USAGE_LOC = [0, 1, 2, 3, 4, -1, 13, 14, 12, 12, 15] as const

export function vertexInputLocation(usage: number, idx: number): number {
  return usage === 5 ? 5 + (idx & 7) : (USAGE_LOC[usage] ?? 12)
}

const DECL_FORMATS: ReadonlyArray<GpuVertexFormat> = [
  "float32",
  "float32x2",
  "float32x3",
  "float32x4",
  "unorm8x4",
  "uint8x4",
  "sint16x2",
  "sint16x4",
  "unorm8x4",
  "unorm16x2",
  "unorm16x4",
  "uint16x2",
  "uint16x4",
  "unorm10-10-10-2",
  "float16x2",
  "float16x4",
]

export function declTypeToVertexFormat(t: number): GpuVertexFormat | null {
  return DECL_FORMATS[t] ?? null
}

export function rewriteVcsStageBindings(
  stage: "vertex" | "pixel",
  src: D3D9ShaderStageSource
): D3D9ShaderStageSource {
  const group = stage === "vertex" ? 0 : 2
  const f = /var<uniform>\s+cbuf\s*:\s*array<vec4<f32>,\s*(\d+)>/.exec(src.wgsl)
  const b = /var<uniform>\s+bbuf\s*:\s*array<vec4<u32>,\s*(\d+)>/.exec(src.wgsl)
  const i = /var<uniform>\s+ibuf\s*:\s*array<vec4<i32>,\s*(\d+)>/.exec(src.wgsl)
  const constants: D3D9ConstantBindingSpec | undefined =
    f || b || i
      ? {
          group,
          floatBinding: f ? 0 : undefined,
          floatRegisters: f ? Number(f[1]) : undefined,
          boolBinding: b ? 1 : undefined,
          boolRegisters: b ? Number(b[1]) : undefined,
          intBinding: i ? 2 : undefined,
          intRegisters: i ? Number(i[1]) : undefined,
        }
      : undefined
  const seen = new Set<number>()
  const samplers: Array<D3D9SamplerBindingSpec> = []
  for (const m of src.wgsl.matchAll(/var\s+tex_s(\d+)\s*:/g)) {
    const s = Number(m[1])
    if (!seen.has(s)) {
      seen.add(s)
      samplers.push({
        stage: s,
        group: 1,
        textureBinding: s,
        samplerBinding: 16 + s,
      })
    }
  }
  samplers.sort((a, c) => a.stage - c.stage)
  const wgsl =
    group === 0
      ? src.wgsl
      : src.wgsl
          .replaceAll("@group(0)", `@group(${group})`)
          .replaceAll(/\b(cbuf|bbuf|ibuf)\b/g, (n) => `ps_${n}`)
  return {
    ...src,
    wgsl,
    constants: src.constants ?? constants,
    samplers: src.samplers ?? (samplers.length > 0 ? samplers : undefined),
  }
}

export class D3D9ShaderLibrary {
  private readonly vs = new Map<string, D3D9ShaderStageSource>()
  private readonly ps = new Map<string, D3D9ShaderStageSource>()
  private readonly progs = new Map<string, D3D9ShaderProgramSource>()
  private readonly opts: D3D9ShaderLibraryOptions

  constructor(opts?: D3D9ShaderLibraryOptions) {
    this.opts = opts ?? {}
  }

  registerVertexShader(k: string, s: D3D9ShaderStageSource): void {
    this.vs.set(k, s)
  }

  registerPixelShader(k: string, s: D3D9ShaderStageSource): void {
    this.ps.set(k, s)
  }

  registerProgram(vk: string, pk: string, p: D3D9ShaderProgramSource): void {
    this.progs.set(`${vk}|${pk}`, p)
  }

  registerConvertedPair(pair: D3D9ConvertedShaderPair): {
    vertexKey: string
    pixelKey: string
  } {
    const vk =
      pair.vertexKey ??
      (pair.vertexBytecode ? shaderKeyOf(pair.vertexBytecode) : "")
    const pk =
      pair.pixelKey ??
      (pair.pixelBytecode ? shaderKeyOf(pair.pixelBytecode) : "")
    if (!vk || !pk) {
      throw new Error(
        "registerConvertedPair requires vertex and pixel keys/bytecode"
      )
    }
    const rw =
      pair.rewriteVcsBindings ??
      (pair.vertex.wgsl.includes("generated by vcs2wgsl") ||
        pair.fragment.wgsl.includes("generated by vcs2wgsl"))
    const vertex = rw
      ? rewriteVcsStageBindings("vertex", pair.vertex)
      : pair.vertex
    const fragment = rw
      ? rewriteVcsStageBindings("pixel", pair.fragment)
      : pair.fragment
    this.vs.set(vk, vertex)
    this.ps.set(pk, fragment)
    if (pair.label) {
      this.progs.set(`${vk}|${pk}`, { vertex, fragment, label: pair.label })
    }
    return { vertexKey: vk, pixelKey: pk }
  }

  resolveVertexShader(
    k: string,
    bc?: Uint8Array
  ): D3D9ShaderStageSource | null {
    return this.vs.get(k) ?? this.opts.resolveVertexShader?.(k, bc) ?? null
  }

  resolvePixelShader(k: string, bc?: Uint8Array): D3D9ShaderStageSource | null {
    return this.ps.get(k) ?? this.opts.resolvePixelShader?.(k, bc) ?? null
  }

  resolveProgram(
    vk: string,
    pk: string,
    vs?: D3D9ShaderStageSource | null,
    fs?: D3D9ShaderStageSource | null
  ): D3D9ShaderProgramSource | null {
    const reg = this.progs.get(`${vk}|${pk}`)
    if (reg) {
      return reg
    }
    const v = vs ?? this.resolveVertexShader(vk)
    const f = fs ?? this.resolvePixelShader(pk)
    return (
      this.opts.resolveProgram?.(vk, pk, v, f) ??
      (v && f ? { vertex: v, fragment: f } : null)
    )
  }

  stageCounts(): { vertex: number; pixel: number; programs: number } {
    return {
      vertex: this.vs.size,
      pixel: this.ps.size,
      programs: this.progs.size,
    }
  }
}
