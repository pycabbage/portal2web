import { describe, expect, it } from "vitest"
import {
  D3DSAMP_ADDRESSU,
  D3DSAMP_MAGFILTER,
  D3DSAMP_MAXANISOTROPY,
  D3DSAMP_MAXMIPLEVEL,
  D3DSAMP_MINFILTER,
  D3DSAMP_MIPFILTER,
  D3DTADDRESS_CLAMP,
  D3DTADDRESS_BORDER,
  D3DCMP_ALWAYS,
  D3DCMP_EQUAL,
  D3DCMP_GREATER,
  D3DCMP_GREATEREQUAL,
  D3DCMP_LESS,
  D3DCMP_LESSEQUAL,
  D3DCMP_NEVER,
  D3DCMP_NOTEQUAL,
  D3DRS_ZENABLE,
  D3DRS_ZFUNC,
  D3DRS_ZWRITEENABLE,
  D3DTEXF_ANISOTROPIC,
  D3DTEXF_LINEAR,
  D3DTEXF_NONE,
} from "./constants.ts"
import {
  buildBindGroupRequests,
  buildPipelineDescriptor,
  buildSamplerDescriptor,
  depthCompareOf,
} from "./pipeline.ts"
import type { D3D9ShaderProgramSource } from "./shader.ts"

function pipelineInput(renderStates: ReadonlyMap<number, number>) {
  return {
    topology: "triangle-list" as const,
    program: {
      vertex: { wgsl: "" },
      fragment: { wgsl: "" },
    } satisfies D3D9ShaderProgramSource,
    vertexModuleHandle: 1,
    fragmentModuleHandle: 2,
    vertexEntryPoint: "vs",
    fragmentEntryPoint: "fs",
    elements: [],
    streams: new Map(),
    renderStates,
    indexFormat: null,
  }
}

describe("D3D9 pipeline translation", () => {
  it("maps all D3D9 depth compare functions to WebGPU depthCompare", () => {
    expect(depthCompareOf(D3DCMP_NEVER)).toBe("never")
    expect(depthCompareOf(D3DCMP_LESS)).toBe("less")
    expect(depthCompareOf(D3DCMP_EQUAL)).toBe("equal")
    expect(depthCompareOf(D3DCMP_LESSEQUAL)).toBe("less-equal")
    expect(depthCompareOf(D3DCMP_GREATER)).toBe("greater")
    expect(depthCompareOf(D3DCMP_NOTEQUAL)).toBe("not-equal")
    expect(depthCompareOf(D3DCMP_GREATEREQUAL)).toBe("greater-equal")
    expect(depthCompareOf(D3DCMP_ALWAYS)).toBe("always")
    expect(depthCompareOf(999)).toBe("less-equal")
  })

  it("emits depthStencil from ZENABLE/ZWRITEENABLE/ZFUNC and includes it in the cache key", () => {
    const disabled = buildPipelineDescriptor(pipelineInput(new Map([[D3DRS_ZENABLE, 0]])))
    expect(disabled.descriptor.depthStencil).toBeUndefined()

    const enabled = buildPipelineDescriptor(
      pipelineInput(
        new Map([
          [D3DRS_ZENABLE, 1],
          [D3DRS_ZWRITEENABLE, 0],
          [D3DRS_ZFUNC, D3DCMP_GREATER],
        ])
      )
    )
    expect(enabled.descriptor.depthStencil).toEqual({
      format: "depth24plus",
      depthWriteEnabled: false,
      depthCompare: "greater",
    })

    const changed = buildPipelineDescriptor(
      pipelineInput(
        new Map([
          [D3DRS_ZENABLE, 1],
          [D3DRS_ZWRITEENABLE, 1],
          [D3DRS_ZFUNC, D3DCMP_EQUAL],
        ])
      )
    )
    expect(changed.descriptor.depthStencil).toEqual({
      format: "depth24plus",
      depthWriteEnabled: true,
      depthCompare: "equal",
    })
    expect(changed.key).not.toBe(enabled.key)
    expect(changed.key).not.toBe(disabled.key)
  })

  it("maps sampler MAXMIPLEVEL/MIPFILTER and anisotropic filters", () => {
    const disabledMips = buildSamplerDescriptor(
      new Map([
        [D3DSAMP_MIPFILTER, D3DTEXF_NONE],
        [D3DSAMP_MAXMIPLEVEL, 3],
      ])
    )
    expect(disabledMips.descriptor).toMatchObject({
      mipmapFilter: "nearest",
      lodMinClamp: 3,
      lodMaxClamp: 3,
    })

    const linearMips = buildSamplerDescriptor(
      new Map([
        [D3DSAMP_MIPFILTER, D3DTEXF_LINEAR],
        [D3DSAMP_MAXMIPLEVEL, 2],
        [D3DSAMP_MAGFILTER, D3DTEXF_ANISOTROPIC],
        [D3DSAMP_MINFILTER, D3DTEXF_ANISOTROPIC],
        [D3DSAMP_MAXANISOTROPY, 8],
        [D3DSAMP_ADDRESSU, D3DTADDRESS_BORDER],
      ])
    )
    expect(linearMips.descriptor).toMatchObject({
      magFilter: "linear",
      minFilter: "linear",
      mipmapFilter: "linear",
      maxAnisotropy: 8,
      addressModeU: "clamp-to-edge",
      lodMinClamp: 2,
      lodMaxClamp: 32,
    })
    expect(linearMips.key).not.toBe(disabledMips.key)
    expect(
      buildSamplerDescriptor(new Map([[D3DSAMP_ADDRESSU, D3DTADDRESS_CLAMP]])).descriptor
    ).toMatchObject({ addressModeU: "clamp-to-edge", lodMinClamp: 0, lodMaxClamp: 0 })
  })

  it("emits constant buffer binding sizes when supplied", () => {
    const program: D3D9ShaderProgramSource = {
      vertex: { wgsl: "", constants: { group: 0, floatBinding: 0 } },
      fragment: { wgsl: "", constants: { group: 2, floatBinding: 0 } },
    }
    const constantBuffers = {
      vsFloat: 10,
      vsBool: 11,
      vsInt: 12,
      psFloat: 13,
      psBool: 14,
      psInt: 15,
    }
    const requests = buildBindGroupRequests({
      pipelineHandle: 50,
      program,
      constantBuffers,
      constantBufferSizes: { vsFloat: 4096, psFloat: 3584 },
      resolveSamplerHandle: () => 0,
      resolveTextureHandle: () => null,
      fallbackTextureHandle: 99,
    })
    const vertex = requests.find((request) => request.group === 0)
    const fragment = requests.find((request) => request.group === 2)
    expect(vertex?.descriptor.entries[0]).toEqual({
      binding: 0,
      kind: "buffer",
      handle: 10,
      size: 4096,
    })
    expect(fragment?.descriptor.entries[0]).toEqual({
      binding: 0,
      kind: "buffer",
      handle: 13,
      size: 3584,
    })
  })
})
