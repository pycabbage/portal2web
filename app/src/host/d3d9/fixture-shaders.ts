import { D3D9ShaderLibrary, shaderKeyOf } from "./shader.ts"

export const CP3_D3D9_DRAW_RELEASE = "cp3-d3d9-draw"

export const CP3_D3D9_DRAW_VS = `
struct VsIn { @location(0) pos: vec2<f32>, @location(5) uv: vec2<f32> }
struct VsOut { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32> }
@vertex fn vs_main(i: VsIn) -> VsOut {
  return VsOut(vec4<f32>(i.pos, 0.0, 1.0), i.uv);
}
`

export const CP3_D3D9_DRAW_PS = `
struct FsIn { @location(0) uv: vec2<f32> }
@group(0) @binding(0) var<uniform> tint: vec4<f32>;
@group(1) @binding(0) var tex: texture_2d<f32>;
@group(1) @binding(1) var samp: sampler;
@fragment fn fs_main(i: FsIn) -> @location(0) vec4<f32> {
  return textureSample(tex, samp, i.uv) * tint;
}
`

export function usesCp3D3D9DrawFixtureShaders(
  release: string | undefined
): boolean {
  return release === CP3_D3D9_DRAW_RELEASE
}

export function registerCp3D3D9DrawShaders(
  library: D3D9ShaderLibrary
): D3D9ShaderLibrary {
  const vs = new Uint8Array(
    new Uint32Array([0xff_fe_02_00, 0x00_00_ff_ff]).buffer
  )
  const ps = new Uint8Array(
    new Uint32Array([0xff_ff_02_00, 0x00_00_ff_ff]).buffer
  )
  library.registerVertexShader(shaderKeyOf(vs), {
    wgsl: CP3_D3D9_DRAW_VS,
    entryPoint: "vs_main",
  })
  library.registerPixelShader(shaderKeyOf(ps), {
    wgsl: CP3_D3D9_DRAW_PS,
    entryPoint: "fs_main",
    constants: { group: 0, floatBinding: 0, floatRegisters: 1 },
    samplers: [{ stage: 0, group: 1, textureBinding: 0, samplerBinding: 1 }],
  })
  return library
}

export function createCp3D3D9DrawShaderLibrary(): D3D9ShaderLibrary {
  return registerCp3D3D9DrawShaders(new D3D9ShaderLibrary())
}
