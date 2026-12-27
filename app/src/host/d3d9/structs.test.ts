import { describe, expect, it } from "vitest"
import { WasmMemory } from "../sdl/memory.ts"
import {
  D3DFMT_A8B8G8R8,
  D3DFMT_A8R8G8B8,
  D3DFMT_D24S8,
  D3DFMT_DXT5,
  D3DFMT_INDEX16,
  D3DFMT_R16F,
  D3DFMT_X8R8G8B8,
} from "./constants.ts"
import {
  formatInfo,
  gpuFormatCode,
  packD3DColorToGpuRgba,
  surfaceByteSize,
  surfacePitch,
  webgpuFormatOf,
} from "./formats.ts"
import {
  D3DCAPS9_BYTES,
  D3DCAPS9_OFFSETS,
  D3DLIGHT9_BYTES,
  D3DMATERIAL9_BYTES,
  D3DPRESENT_PARAMETERS_BYTES,
  D3DSURFACE_DESC_BYTES,
  D3DVERTEXELEMENT9_BYTES,
  D3DVIEWPORT9_BYTES,
  readCaps,
  readLight9,
  readMaterial9,
  readPresentParameters,
  readSurfaceDesc,
  readVertexElement9,
  readViewport,
  writeCaps,
  writeLight9,
  writeMaterial9,
  writePresentParameters,
  writeSurfaceDesc,
  writeVertexElement9,
  writeViewport,
  DEFAULT_D3D9_CAPS,
  DEFAULT_LIGHT9,
  DEFAULT_MATERIAL9,
  DEFAULT_PRESENT_PARAMETERS,
} from "./structs.ts"

describe("D3D9 i386 struct layouts", () => {
  it("round-trips D3DPRESENT_PARAMETERS (56 B)", () => {
    expect(D3DPRESENT_PARAMETERS_BYTES).toBe(56)
    const memory = new WasmMemory(new WebAssembly.Memory({ initial: 1 }))
    const ptr = 64
    writePresentParameters(memory, ptr, {
      backBufferWidth: 1280,
      backBufferHeight: 720,
      backBufferFormat: D3DFMT_A8R8G8B8,
      backBufferCount: 2,
      multiSampleType: 4,
      multiSampleQuality: 1,
      swapEffect: 1,
      hDeviceWindow: 0x12_34,
      windowed: 1,
      enableAutoDepthStencil: 1,
      autoDepthStencilFormat: D3DFMT_D24S8,
      flags: 0,
      fullScreenRefreshRateInHz: 60,
      presentationInterval: 1,
    })
    expect(readPresentParameters(memory, ptr)).toMatchObject({
      backBufferWidth: 1280,
      backBufferHeight: 720,
      backBufferFormat: D3DFMT_A8R8G8B8,
      backBufferCount: 2,
      multiSampleType: 4,
      multiSampleQuality: 1,
      hDeviceWindow: 0x12_34,
      enableAutoDepthStencil: 1,
      autoDepthStencilFormat: D3DFMT_D24S8,
      fullScreenRefreshRateInHz: 60,
    })
    expect(DEFAULT_PRESENT_PARAMETERS.backBufferFormat).toBe(D3DFMT_A8R8G8B8)
  })

  it("pins D3DCAPS9 offsets and round-trips version caps", () => {
    expect(D3DCAPS9_BYTES).toBe(300)
    expect(D3DCAPS9_OFFSETS.maxTextureWidth).toBe(0x58)
    expect(D3DCAPS9_OFFSETS.maxStreams).toBe(0xbc)
    expect(D3DCAPS9_OFFSETS.vertexShaderVersion).toBe(0xc4)
    expect(D3DCAPS9_OFFSETS.pixelShaderVersion).toBe(0xcc)
    expect(D3DCAPS9_OFFSETS.ps20Caps).toBe(0x1_08)
    expect(D3DCAPS9_OFFSETS.miscCaps).toBe(0x1_28)
    const memory = new WasmMemory(new WebAssembly.Memory({ initial: 1 }))
    const ptr = 64
    writeCaps(memory, ptr, DEFAULT_D3D9_CAPS)
    const caps = readCaps(memory, ptr)
    expect(caps.vertexShaderVersion >>> 0).toBe(0xff_fe_03_00)
    expect(caps.pixelShaderVersion >>> 0).toBe(0xff_ff_03_00)
    expect(caps.maxVertexShaderConst).toBe(256)
    expect(caps.maxSimultaneousTextures).toBe(16)
    expect(caps.ps20NumInstructionSlots).toBe(512)
  })

  it("round-trips D3DVIEWPORT9, D3DLIGHT9, D3DMATERIAL9 and D3DSURFACE_DESC", () => {
    const memory = new WasmMemory(new WebAssembly.Memory({ initial: 1 }))
    const viewportPtr = 64
    writeViewport(memory, viewportPtr, {
      x: 1,
      y: 2,
      width: 320,
      height: 200,
      minZ: 0.25,
      maxZ: 0.75,
    })
    expect(readViewport(memory, viewportPtr)).toEqual({
      x: 1,
      y: 2,
      width: 320,
      height: 200,
      minZ: 0.25,
      maxZ: 0.75,
    })
    expect(D3DVIEWPORT9_BYTES).toBe(24)

    const lightPtr = 128
    writeLight9(memory, lightPtr, DEFAULT_LIGHT9)
    expect(readLight9(memory, lightPtr)).toMatchObject({
      type: 1,
      diffuse: [1, 1, 1, 1],
      direction: [0, 0, 1],
      attenuation0: 1,
    })
    expect(D3DLIGHT9_BYTES).toBe(104)

    const materialPtr = 256
    writeMaterial9(memory, materialPtr, DEFAULT_MATERIAL9)
    expect(readMaterial9(memory, materialPtr)).toMatchObject({
      diffuse: [1, 1, 1, 1],
      ambient: [0, 0, 0, 1],
      power: 0,
    })
    expect(D3DMATERIAL9_BYTES).toBe(68)

    const descPtr = 384
    writeSurfaceDesc(memory, descPtr, {
      format: D3DFMT_A8R8G8B8,
      type: 1,
      usage: 0,
      pool: 0,
      multiSampleType: 0,
      multiSampleQuality: 0,
      width: 640,
      height: 480,
    })
    expect(readSurfaceDesc(memory, descPtr)).toMatchObject({
      format: D3DFMT_A8R8G8B8,
      type: 1,
      width: 640,
      height: 480,
    })
    expect(D3DSURFACE_DESC_BYTES).toBe(32)
  })

  it("encodes D3DVERTEXELEMENT9 (8 B) with i386 field offsets", () => {
    const memory = new WasmMemory(new WebAssembly.Memory({ initial: 1 }))
    const ptr = 64
    writeVertexElement9(memory, ptr, {
      stream: 1,
      offset: 12,
      type: 2,
      method: 0,
      usage: 5,
      usageIndex: 3,
    })
    expect([...memory.readBytes(ptr, D3DVERTEXELEMENT9_BYTES)]).toEqual([1, 0, 12, 0, 2, 0, 5, 3])
    expect(readVertexElement9(memory, ptr)).toMatchObject({
      stream: 1,
      offset: 12,
      type: 2,
      usage: 5,
      usageIndex: 3,
    })
  })

  it("maps D3DFORMAT to WebGPU formats and handles D3DCOLOR packing", () => {
    expect(webgpuFormatOf(D3DFMT_A8R8G8B8)).toBe("bgra8unorm")
    expect(webgpuFormatOf(D3DFMT_X8R8G8B8)).toBe("bgra8unorm")
    expect(webgpuFormatOf(D3DFMT_A8B8G8R8)).toBe("rgba8unorm")
    expect(webgpuFormatOf(D3DFMT_R16F)).toBe("r16float")
    expect(webgpuFormatOf(D3DFMT_D24S8)).toBe("depth24plus-stencil8")
    expect(webgpuFormatOf(D3DFMT_DXT5)).toBe("bc3-rgba-unorm")
    expect(gpuFormatCode(D3DFMT_A8R8G8B8)).toBe(1)
    expect(gpuFormatCode(D3DFMT_A8B8G8R8)).toBe(0)
    expect(formatInfo(D3DFMT_INDEX16)).toMatchObject({ bytesPerPixel: 2 })
    expect(surfacePitch(D3DFMT_A8R8G8B8, 4)).toBe(16)
    expect(surfaceByteSize(D3DFMT_A8R8G8B8, 4, 2)).toBe(32)
    expect(surfacePitch(D3DFMT_DXT5, 8)).toBe(32)
    expect(packD3DColorToGpuRgba(0xff_1a_2b_4a)).toBe(0x1a_2b_4a_ff)
    expect(packD3DColorToGpuRgba(0x80_11_22_33)).toBe(0x11_22_33_80)
  })
})
