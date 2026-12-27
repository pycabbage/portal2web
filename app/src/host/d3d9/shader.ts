import { Sha256 } from "../../shared/sha256.ts"
import type { GpuVertexFormat } from "../../shared/gpu-pipeline.ts"
import type { WasmMemory } from "../sdl/memory.ts"
import {
  D3DDECLTYPE_D3DCOLOR,
  D3DDECLTYPE_DEC3N,
  D3DDECLTYPE_FLOAT16_2,
  D3DDECLTYPE_FLOAT16_4,
  D3DDECLTYPE_FLOAT1,
  D3DDECLTYPE_FLOAT2,
  D3DDECLTYPE_FLOAT3,
  D3DDECLTYPE_FLOAT4,
  D3DDECLTYPE_SHORT2,
  D3DDECLTYPE_SHORT4,
  D3DDECLTYPE_UBYTE4,
  D3DDECLTYPE_UBYTE4N,
  D3DDECLTYPE_USHORT2,
  D3DDECLTYPE_USHORT2N,
  D3DDECLTYPE_USHORT4,
  D3DDECLTYPE_USHORT4N,
} from "./constants.ts"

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
  /** D3D9 sampler stage (0..15). */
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

/**
 * Interface for VCS -> WGSL conversion results (graphics/vcs-core or an
 * on-demand provider). Keys are SHA-256 hex digests of the DX9 token stream,
 * or caller-chosen logical keys passed to CreateVertexShader/CreatePixelShader
 * lookup in tests.
 */
export interface D3D9ConvertedShaderPair {
  readonly vertexKey?: string
  readonly pixelKey?: string
  readonly vertexBytecode?: Uint8Array
  readonly pixelBytecode?: Uint8Array
  readonly vertex: D3D9ShaderStageSource
  readonly fragment: D3D9ShaderStageSource
  readonly label?: string
  /** Apply the vcs2wgsl r1 binding split (VS group 0, PS group 2, samplers group 1). */
  readonly rewriteVcsBindings?: boolean
}

export interface D3D9ShaderLibraryOptions {
  readonly resolveVertexShader?: (
    key: string,
    bytecode?: Uint8Array
  ) => D3D9ShaderStageSource | null
  readonly resolvePixelShader?: (key: string, bytecode?: Uint8Array) => D3D9ShaderStageSource | null
  readonly resolveProgram?: (
    vertexKey: string,
    pixelKey: string,
    vertex: D3D9ShaderStageSource | null,
    fragment: D3D9ShaderStageSource | null
  ) => D3D9ShaderProgramSource | null
}

export function shaderKeyOf(bytecode: Uint8Array): string {
  return new Sha256().update(bytecode).digestHex()
}

export function shaderKeyOfString(value: string): string {
  return shaderKeyOf(new TextEncoder().encode(value))
}

export interface MeasuredShaderBytecode {
  readonly bytes: Uint8Array
  readonly dwordLength: number
  readonly version: number
}

/**
 * Measures a D3D9 shader token stream in wasm memory up to and including the
 * 0x0000ffff END token. SM2/SM3 instructions encode their operand dword count
 * in bits 24..27; COMMENT (0xfffe) encodes payload length in bits 16..30.
 */
export function measureD3D9ShaderBytecode(
  memory: WasmMemory,
  ptr: number,
  maxDwords = 65_536
): MeasuredShaderBytecode | null {
  if (ptr === 0) {
    return null
  }
  const version = memory.u32(ptr)
  const isSm1 = (version & 0xff_00) === 0x01_00
  let cursor = ptr + 4
  let dwords = 1
  const hardEnd = Math.min(memory.byteLength, ptr + maxDwords * 4)
  while (cursor + 4 <= hardEnd && dwords < maxDwords) {
    const token = memory.u32(cursor)
    dwords += 1
    cursor += 4
    if (token === 0x00_00_ff_ff) {
      const bytes = memory.readBytes(ptr, dwords * 4)
      return { bytes, dwordLength: dwords, version }
    }
    if ((token & 0xff_ff) === 0xff_fe) {
      const commentDwords = (token >>> 16) & 0x7f_ff
      const advance = Math.min(commentDwords, maxDwords - dwords)
      cursor += advance * 4
      dwords += advance
      continue
    }
    // SM1.1 instructions have no length field: scan for END.
    const opcodeWordLength = isSm1 ? -1 : (token >>> 24) & 0x0f
    if (opcodeWordLength >= 0) {
      const advance = opcodeWordLength
      cursor += advance * 4
      dwords += advance
    }
  }
  return null
}

export function vertexInputLocation(usage: number, usageIndex: number): number {
  switch (usage) {
    case 0:
      return 0
    case 1:
      return 1
    case 2:
      return 2
    case 3:
      return 3
    case 4:
      return 4
    case 5:
      return 5 + (usageIndex & 0x7)
    case 6:
      return 13
    case 7:
      return 14
    case 10:
      return 15
    default:
      return 12
  }
}

export function declTypeToVertexFormat(declType: number): GpuVertexFormat | null {
  switch (declType) {
    case D3DDECLTYPE_FLOAT1:
      return "float32"
    case D3DDECLTYPE_FLOAT2:
      return "float32x2"
    case D3DDECLTYPE_FLOAT3:
      return "float32x3"
    case D3DDECLTYPE_FLOAT4:
      return "float32x4"
    case D3DDECLTYPE_D3DCOLOR:
      return "unorm8x4"
    case D3DDECLTYPE_UBYTE4:
      return "uint8x4"
    case D3DDECLTYPE_SHORT2:
      return "sint16x2"
    case D3DDECLTYPE_SHORT4:
      return "sint16x4"
    case D3DDECLTYPE_UBYTE4N:
      return "unorm8x4"
    case D3DDECLTYPE_USHORT2N:
      return "unorm16x2"
    case D3DDECLTYPE_USHORT4N:
      return "unorm16x4"
    case D3DDECLTYPE_USHORT2:
      return "uint16x2"
    case D3DDECLTYPE_USHORT4:
      return "uint16x4"
    case D3DDECLTYPE_DEC3N:
      return "unorm10-10-10-2"
    case D3DDECLTYPE_FLOAT16_2:
      return "float16x2"
    case D3DDECLTYPE_FLOAT16_4:
      return "float16x4"
    default:
      return null
  }
}

function extractConstantSpec(wgsl: string, group: number): D3D9ConstantBindingSpec | undefined {
  const floatMatch = /var<uniform>\s+cbuf\s*:\s*array<vec4<f32>,\s*(\d+)>/.exec(wgsl)
  const boolMatch = /var<uniform>\s+bbuf\s*:\s*array<vec4<u32>,\s*(\d+)>/.exec(wgsl)
  const intMatch = /var<uniform>\s+ibuf\s*:\s*array<vec4<i32>,\s*(\d+)>/.exec(wgsl)
  if (!floatMatch && !boolMatch && !intMatch) {
    return undefined
  }
  return {
    group,
    floatBinding: floatMatch ? 0 : undefined,
    floatRegisters: floatMatch ? Number(floatMatch[1]) : undefined,
    boolBinding: boolMatch ? 1 : undefined,
    boolRegisters: boolMatch ? Number(boolMatch[1]) : undefined,
    intBinding: intMatch ? 2 : undefined,
    intRegisters: intMatch ? Number(intMatch[1]) : undefined,
  }
}

function extractSamplerSpecs(wgsl: string, group: number): ReadonlyArray<D3D9SamplerBindingSpec> {
  const samplers: Array<D3D9SamplerBindingSpec> = []
  const pattern = /var\s+tex_s(\d+)\s*:/g
  const seen = new Set<number>()
  let match = pattern.exec(wgsl)
  while (match) {
    const stage = Number(match[1])
    if (!seen.has(stage)) {
      seen.add(stage)
      samplers.push({
        stage,
        group,
        textureBinding: stage,
        samplerBinding: 16 + stage,
      })
    }
    match = pattern.exec(wgsl)
  }
  samplers.sort((a, b) => a.stage - b.stage)
  return samplers
}

function splitVcsStageBindings(
  stage: D3D9ShaderStageSource,
  targetGroup: number,
  prefix: string
): D3D9ShaderStageSource {
  const constants = extractConstantSpec(stage.wgsl, targetGroup)
  const samplers = extractSamplerSpecs(stage.wgsl, 1)
  let wgsl = stage.wgsl
  if (targetGroup !== 0) {
    wgsl = wgsl.replaceAll("@group(0)", `@group(${targetGroup})`)
    wgsl = wgsl.replaceAll(/\b(cbuf|bbuf|ibuf)\b/g, (name) => `${prefix}${name}`)
  }
  return {
    ...stage,
    wgsl,
    constants: stage.constants ?? constants,
    samplers: stage.samplers ?? (samplers.length > 0 ? samplers : undefined),
  }
}

function looksLikeVcsWgsl(wgsl: string): boolean {
  return wgsl.includes("generated by vcs2wgsl")
}

export class D3D9ShaderLibrary {
  private readonly vertexStages = new Map<string, D3D9ShaderStageSource>()
  private readonly pixelStages = new Map<string, D3D9ShaderStageSource>()
  private readonly programs = new Map<string, D3D9ShaderProgramSource>()
  private readonly options: D3D9ShaderLibraryOptions

  constructor(options?: D3D9ShaderLibraryOptions) {
    this.options = options ?? {}
  }

  private programKey(vertexKey: string, pixelKey: string): string {
    return `${vertexKey}|${pixelKey}`
  }

  registerVertexShader(key: string, source: D3D9ShaderStageSource): void {
    this.vertexStages.set(key, source)
  }

  registerPixelShader(key: string, source: D3D9ShaderStageSource): void {
    this.pixelStages.set(key, source)
  }

  registerProgram(vertexKey: string, pixelKey: string, program: D3D9ShaderProgramSource): void {
    this.programs.set(this.programKey(vertexKey, pixelKey), program)
  }

  /**
   * Accepts a VCS conversion result. When vcs2wgsl r1 output is detected the
   * fragment stage is re-bound to group(2) with ps_cbuf/ps_bbuf/ps_ibuf so VS
   * and PS constant register files can be uploaded independently.
   */
  registerConvertedPair(pair: D3D9ConvertedShaderPair): { vertexKey: string; pixelKey: string } {
    const vertexKey =
      pair.vertexKey ?? (pair.vertexBytecode ? shaderKeyOf(pair.vertexBytecode) : undefined)
    const pixelKey =
      pair.pixelKey ?? (pair.pixelBytecode ? shaderKeyOf(pair.pixelBytecode) : undefined)
    if (!vertexKey || !pixelKey) {
      throw new Error(
        "registerConvertedPair requires vertexKey/vertexBytecode and pixelKey/pixelBytecode"
      )
    }
    const shouldRewrite =
      pair.rewriteVcsBindings ??
      (looksLikeVcsWgsl(pair.vertex.wgsl) || looksLikeVcsWgsl(pair.fragment.wgsl))
    let vertexStage = pair.vertex
    let fragmentStage = pair.fragment
    if (shouldRewrite) {
      vertexStage = splitVcsStageBindings(pair.vertex, 0, "vs_")
      fragmentStage = splitVcsStageBindings(pair.fragment, 2, "ps_")
    }
    this.vertexStages.set(vertexKey, vertexStage)
    this.pixelStages.set(pixelKey, fragmentStage)
    if (pair.label) {
      this.programs.set(this.programKey(vertexKey, pixelKey), {
        vertex: vertexStage,
        fragment: fragmentStage,
        label: pair.label,
      })
    }
    return { vertexKey, pixelKey }
  }

  resolveVertexShader(key: string, bytecode?: Uint8Array): D3D9ShaderStageSource | null {
    const registered = this.vertexStages.get(key)
    if (registered) {
      return registered
    }
    return this.options.resolveVertexShader?.(key, bytecode) ?? null
  }

  resolvePixelShader(key: string, bytecode?: Uint8Array): D3D9ShaderStageSource | null {
    const registered = this.pixelStages.get(key)
    if (registered) {
      return registered
    }
    return this.options.resolvePixelShader?.(key, bytecode) ?? null
  }

  resolveProgram(
    vertexKey: string,
    pixelKey: string,
    vertex?: D3D9ShaderStageSource | null,
    fragment?: D3D9ShaderStageSource | null
  ): D3D9ShaderProgramSource | null {
    const registered = this.programs.get(this.programKey(vertexKey, pixelKey))
    if (registered) {
      return registered
    }
    const fromCallback = this.options.resolveProgram?.(
      vertexKey,
      pixelKey,
      vertex ?? this.resolveVertexShader(vertexKey),
      fragment ?? this.resolvePixelShader(pixelKey)
    )
    if (fromCallback) {
      return fromCallback
    }
    const resolvedVertex = vertex ?? this.resolveVertexShader(vertexKey)
    const resolvedFragment = fragment ?? this.resolvePixelShader(pixelKey)
    if (!resolvedVertex || !resolvedFragment) {
      return null
    }
    return { vertex: resolvedVertex, fragment: resolvedFragment }
  }

  stageCounts(): { vertex: number; pixel: number; programs: number } {
    return {
      vertex: this.vertexStages.size,
      pixel: this.pixelStages.size,
      programs: this.programs.size,
    }
  }
}
