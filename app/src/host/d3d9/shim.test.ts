import { describe, expect, it } from "vitest"
import {
  GPU_OP_CLEAR,
  GPU_OP_CREATE_BIND_GROUP,
  GPU_OP_CREATE_RENDER_PIPELINE,
  GPU_OP_CREATE_SAMPLER,
  GPU_OP_CREATE_SHADER_MODULE,
  GPU_OP_DESTROY_RESOURCE,
  GPU_OP_DRAW_PRIMITIVES,
  GPU_OP_PRESENT,
  GPU_OP_RESIZE,
  GPU_OP_WRITE_BUFFER,
  GPU_OP_WRITE_TEXTURE,
  GPU_SPACE_ARENA,
  GpuCommandRingConsumer,
  createGpuCommandBuffer,
} from "../../shared/gpu-command.ts"
import type { GpuCommandDescriptor } from "../../shared/gpu-command.ts"
import { decodeGpuDescriptor } from "../../shared/gpu-pipeline.ts"
import type {
  GpuBindGroupDesc,
  GpuDrawPrimitivesDesc,
  GpuRenderPipelineDesc,
} from "../../shared/gpu-pipeline.ts"
import { WasmMemory, createBumpAllocator } from "../sdl/memory.ts"
import {
  D3D9_MAX_PIXEL_SHADER_CONST,
  D3D9_MAX_VERTEX_SHADER_CONST,
  D3DDEVTYPE_HAL,
  D3DERR_DEVICELOST,
  D3DERR_DEVICENOTRESET,
  D3DERR_INVALIDCALL,
  D3DERR_MOREDATA,
  D3DERR_NOTAVAILABLE,
  D3DFMT_A8B8G8R8,
  D3DFMT_A8R8G8B8,
  D3DFMT_D24S8,
  D3DFMT_INDEX16,
  D3DPOOL_DEFAULT,
  D3DPOOL_MANAGED,
  D3DPOOL_SYSTEMMEM,
  D3DPRIM_TRIANGLEFAN,
  D3DPRIM_TRIANGLELIST,
  D3DRS_CULLMODE,
  D3DCULL_NONE,
  D3DTEXF_LINEAR,
  D3DTADDRESS_CLAMP,
  D3DSAMP_MAGFILTER,
  D3DSAMP_MINFILTER,
  D3DSAMP_ADDRESSU,
  D3DSAMP_ADDRESSV,
  D3DCLEAR_TARGET,
  D3DQUERYTYPE_EVENT,
  D3DISSUE_END,
  E_NOINTERFACE,
  E_NOTIMPL,
  S_OK,
} from "./constants.ts"
import { packD3DColorToGpuRgba } from "./formats.ts"
import {
  D3D9_INTERFACE_METHODS,
  D3D9_SLOTS,
  IDIRECT3DDEVICE9_METHODS,
  IDIRECT3D9_METHODS,
} from "./interfaces.ts"
import { D3D9ShaderLibrary, shaderKeyOf } from "./shader.ts"
import { D3D9Shim } from "./shim.ts"
import {
  D3DADAPTER_IDENTIFIER9_BYTES,
  D3DCAPS9_BYTES,
  D3DDEVICE_CREATION_PARAMETERS_BYTES,
  D3DLOCKED_RECT_BYTES,
  D3DPRESENT_PARAMETERS_BYTES,
  D3DSURFACE_DESC_BYTES,
  D3DVERTEXELEMENT9_BYTES,
  D3DVIEWPORT9_BYTES,
  readCaps,
  readDisplayMode,
  readLockedRect,
  readPresentParameters,
  readSurfaceDesc,
  writePresentParameters,
  writeVertexElement9,
} from "./structs.ts"

const DEMO_VS = `
struct VsIn {
  @location(0) pos: vec2<f32>,
  @location(5) uv: vec2<f32>,
}
struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
}
@vertex
fn vs_main(in: VsIn) -> VsOut {
  var out: VsOut;
  out.pos = vec4<f32>(in.pos, 0.0, 1.0);
  out.uv = in.uv;
  return out;
}
`

const DEMO_FS = `
struct FsIn {
  @location(0) uv: vec2<f32>,
}
@group(0) @binding(0) var<uniform> tint: vec4<f32>;
@group(1) @binding(0) var tex: texture_2d<f32>;
@group(1) @binding(1) var samp: sampler;
@fragment
fn fs_main(in: FsIn) -> @location(0) vec4<f32> {
  let c = textureSample(tex, samp, in.uv);
  return c * tint;
}
`

function setup(options?: { readonly withProgram?: boolean }) {
  const memory = new WasmMemory(new WebAssembly.Memory({ initial: 64 }))
  const allocator = createBumpAllocator(memory, 4096, 2_000_000)
  const gpuCommands = createGpuCommandBuffer()
  const stubs: Array<string> = []
  const logs: Array<string> = []
  const resolverCalls: Array<{ interfaceName: string; slot: number; methodName: string }> = []
  const shaderLibrary = new D3D9ShaderLibrary()
  const shim = new D3D9Shim({
    memory,
    allocator,
    gpuCommands,
    width: 320,
    height: 240,
    shaderLibrary,
    resolveTrampoline: (interfaceName, slot, methodName) => {
      resolverCalls.push({ interfaceName, slot, methodName })
      return (0x70_00_00_00 + slot * 4) >>> 0
    },
    onStub: (record) => stubs.push(`${record.interfaceName}.${record.methodName}:${record.reason}`),
    onLog: (message) => logs.push(message),
  })
  if (options?.withProgram !== false) {
    shaderLibrary.registerVertexShader(shaderKeyOf(vsBytecode()), {
      wgsl: DEMO_VS,
      entryPoint: "vs_main",
    })
    shaderLibrary.registerPixelShader(shaderKeyOf(psBytecode()), {
      wgsl: DEMO_FS,
      entryPoint: "fs_main",
      constants: { group: 0, floatBinding: 0, floatRegisters: 1 },
      samplers: [{ stage: 0, group: 1, textureBinding: 0, samplerBinding: 1 }],
    })
  }
  const writeString = (value: string): number => {
    const bytes = new TextEncoder().encode(value)
    const ptr = allocator.alloc(bytes.byteLength + 1)
    memory.writeBytes(ptr, bytes)
    memory.setU8(ptr + bytes.byteLength, 0)
    return ptr
  }
  return {
    memory,
    allocator,
    gpuCommands,
    shim,
    stubs,
    logs,
    resolverCalls,
    shaderLibrary,
    writeString,
  }
}

function vsBytecode(): Uint8Array {
  return new Uint8Array(new Uint32Array([0xff_fe_02_00, 0x00_00_ff_ff]).buffer)
}

function psBytecode(): Uint8Array {
  return new Uint8Array(new Uint32Array([0xff_ff_02_00, 0x00_00_ff_ff]).buffer)
}

function drainCommands(buffer: SharedArrayBuffer) {
  const consumer = new GpuCommandRingConsumer(buffer)
  const commands: Array<{ descriptor: GpuCommandDescriptor; payload?: Uint8Array }> = []
  const arena = new Uint8Array(buffer, 1708 + 0) // overwritten below with real offset
  void arena
  const dataOffset = 1024 + 256 * 64
  consumer.drain((descriptor) => {
    const copy: GpuCommandDescriptor = { ...descriptor }
    let payloadLength = 0
    let payloadOffset = 0
    let space = GPU_SPACE_ARENA
    if (
      descriptor.opcode === GPU_OP_CREATE_SHADER_MODULE ||
      descriptor.opcode === GPU_OP_CREATE_RENDER_PIPELINE ||
      descriptor.opcode === GPU_OP_CREATE_SAMPLER ||
      descriptor.opcode === GPU_OP_CREATE_BIND_GROUP ||
      descriptor.opcode === GPU_OP_DRAW_PRIMITIVES
    ) {
      payloadOffset = descriptor.a
      payloadLength = descriptor.b
      space = descriptor.c
    } else if (descriptor.opcode === GPU_OP_WRITE_BUFFER) {
      payloadOffset = descriptor.b
      payloadLength = descriptor.c
      space = descriptor.d
    } else if (descriptor.opcode === GPU_OP_WRITE_TEXTURE) {
      payloadOffset = descriptor.a
      payloadLength = descriptor.b
      space = descriptor.g
    }
    if (payloadLength > 0 && space === GPU_SPACE_ARENA) {
      const payload = new Uint8Array(buffer, dataOffset + payloadOffset, payloadLength).slice()
      commands.push({ descriptor: copy, payload })
    } else {
      commands.push({ descriptor: copy })
    }
  })
  return commands
}

function setupDevice(context: ReturnType<typeof setup>, width = 320, height = 240) {
  const d3d9 = context.shim.direct3DCreate9(32)
  const presentPtr = context.allocator.alloc(D3DPRESENT_PARAMETERS_BYTES)
  writePresentParameters(context.memory, presentPtr, {
    backBufferWidth: width,
    backBufferHeight: height,
    backBufferFormat: D3DFMT_A8R8G8B8,
    backBufferCount: 1,
    multiSampleType: 0,
    multiSampleQuality: 0,
    swapEffect: 1,
    hDeviceWindow: 0,
    windowed: 1,
    enableAutoDepthStencil: 0,
    autoDepthStencilFormat: 0,
    flags: 0,
    fullScreenRefreshRateInHz: 0,
    presentationInterval: 0,
  })
  const outDevice = context.allocator.alloc(4)
  const hr = context.shim.invokeMethod(
    "IDirect3D9",
    d3d9,
    "CreateDevice",
    0,
    D3DDEVTYPE_HAL,
    0,
    0,
    presentPtr,
    outDevice
  )
  expect(hr).toBe(S_OK)
  const device = context.memory.u32(outDevice)
  expect(device).not.toBe(0)
  drainCommands(context.gpuCommands)
  return { d3d9, device, presentPtr }
}

function createVertexDeclarationForDemo(context: ReturnType<typeof setup>, device: number): number {
  const elements = context.allocator.alloc(D3DVERTEXELEMENT9_BYTES * 3)
  writeVertexElement9(context.memory, elements, {
    stream: 0,
    offset: 0,
    type: 1, // FLOAT2
    method: 0,
    usage: 0, // POSITION
    usageIndex: 0,
  })
  writeVertexElement9(context.memory, elements + 8, {
    stream: 0,
    offset: 8,
    type: 1, // FLOAT2
    method: 0,
    usage: 5, // TEXCOORD
    usageIndex: 0,
  })
  writeVertexElement9(context.memory, elements + 16, {
    stream: 0xff,
    offset: 0,
    type: 0,
    method: 0,
    usage: 0,
    usageIndex: 0,
  })
  const out = context.allocator.alloc(4)
  const hr = context.shim.invokeMethod(
    "IDirect3DDevice9",
    device,
    "CreateVertexDeclaration",
    elements,
    out
  )
  expect(hr).toBe(S_OK)
  return context.memory.u32(out)
}

function fillBuffer(
  context: ReturnType<typeof setup>,
  device: number,
  bufferPtr: number,
  bytes: Uint8Array
) {
  const out = context.allocator.alloc(4)
  const hr = context.shim.invokeMethod(
    "IDirect3DDevice9",
    device,
    "SetRenderState",
    D3DRS_CULLMODE,
    D3DCULL_NONE
  )
  expect(hr).toBe(S_OK)
  const lockHr = context.shim.invokeCom(
    bufferPtr,
    D3D9_SLOTS.IDirect3DVertexBuffer9.Lock,
    0,
    0,
    out,
    0
  )
  expect(lockHr).toBe(S_OK)
  context.memory.writeBytes(context.memory.u32(out), bytes)
  expect(context.shim.invokeCom(bufferPtr, D3D9_SLOTS.IDirect3DVertexBuffer9.Unlock)).toBe(S_OK)
}

describe("D3D9 COM vtable and structs", () => {
  it("pins standard vtable sizes and key slots", () => {
    expect(IDIRECT3D9_METHODS).toHaveLength(16)
    expect(IDIRECT3DDEVICE9_METHODS).toHaveLength(117)
    expect(D3D9_INTERFACE_METHODS.IDirect3DDevice9[D3D9_SLOTS.IDirect3DDevice9.Present]).toBe(
      "Present"
    )
    expect(D3D9_INTERFACE_METHODS.IDirect3DDevice9[D3D9_SLOTS.IDirect3DDevice9.Clear]).toBe("Clear")
    expect(
      D3D9_INTERFACE_METHODS.IDirect3DDevice9[D3D9_SLOTS.IDirect3DDevice9.DrawIndexedPrimitive]
    ).toBe("DrawIndexedPrimitive")
    expect(
      D3D9_INTERFACE_METHODS.IDirect3DDevice9[D3D9_SLOTS.IDirect3DDevice9.SetStreamSource]
    ).toBe("SetStreamSource")
    expect(D3D9_INTERFACE_METHODS.IDirect3DDevice9[D3D9_SLOTS.IDirect3DDevice9.CreateQuery]).toBe(
      "CreateQuery"
    )
    expect(D3D9_INTERFACE_METHODS.IDirect3D9[D3D9_SLOTS.IDirect3D9.CreateDevice]).toBe(
      "CreateDevice"
    )
    expect(D3D9_INTERFACE_METHODS.IDirect3DTexture9[17]).toBe("GetLevelDesc")
    expect(D3D9_INTERFACE_METHODS.IDirect3DTexture9[18]).toBe("GetSurfaceLevel")
    expect(D3D9_INTERFACE_METHODS.IDirect3DSurface9[13]).toBe("LockRect")
    expect(D3D9_INTERFACE_METHODS.IDirect3DVertexBuffer9[11]).toBe("Lock")
  })

  it("builds wasm-side [vtablePtr, ...] objects with resolver-provided slots", () => {
    const context = setup()
    const d3d9 = context.shim.direct3DCreate9(32)
    expect(d3d9).not.toBe(0)
    const vtablePtr = context.memory.u32(d3d9)
    expect(vtablePtr).not.toBe(0)
    expect(context.memory.u32(d3d9 + 4)).toBe(context.shim.om.lookup(d3d9)?.handle)
    expect(context.memory.u32(vtablePtr + D3D9_SLOTS.IDirect3D9.CreateDevice * 4)).toBe(
      0x70_00_00_00 + D3D9_SLOTS.IDirect3D9.CreateDevice * 4
    )
    expect(
      context.resolverCalls.some(
        (call) => call.interfaceName === "IDirect3D9" && call.methodName === "CreateDevice"
      )
    ).toBe(true)
    expect(context.shim.invokeCom(d3d9, 1)).toBe(2)
    expect(context.shim.invokeCom(d3d9, 2)).toBe(1)
    expect(context.shim.invokeCom(d3d9, 2)).toBe(0)
  })

  it("keeps signature constants and struct sizes pinned", () => {
    const context = setup()
    expect(D3DPRESENT_PARAMETERS_BYTES).toBe(56)
    expect(D3DDEVICE_CREATION_PARAMETERS_BYTES).toBe(16)
    expect(D3DCAPS9_BYTES).toBe(300)
    expect(D3DADAPTER_IDENTIFIER9_BYTES).toBe(1580)
    expect(D3DVIEWPORT9_BYTES).toBe(24)
    expect(D3DSURFACE_DESC_BYTES).toBe(32)
    expect(D3DVERTEXELEMENT9_BYTES).toBe(8)
    expect(D3DLOCKED_RECT_BYTES).toBe(8)
    const presentPtr = context.allocator.alloc(D3DPRESENT_PARAMETERS_BYTES)
    writePresentParameters(context.memory, presentPtr, {
      backBufferWidth: 800,
      backBufferHeight: 600,
      backBufferFormat: D3DFMT_A8R8G8B8,
      backBufferCount: 2,
      multiSampleType: 0,
      multiSampleQuality: 0,
      swapEffect: 1,
      hDeviceWindow: 0,
      windowed: 1,
      enableAutoDepthStencil: 0,
      autoDepthStencilFormat: 0,
      flags: 0,
      fullScreenRefreshRateInHz: 0,
      presentationInterval: 0,
    })
    expect(readPresentParameters(context.memory, presentPtr)).toMatchObject({
      backBufferWidth: 800,
      backBufferHeight: 600,
      backBufferCount: 2,
    })
    expect(D3D9_MAX_VERTEX_SHADER_CONST).toBe(256)
    expect(D3D9_MAX_PIXEL_SHADER_CONST).toBe(224)
  })

  it("decodes i386 cdecl this-first and thiscall stack layouts", () => {
    const context = setup()
    const { device } = setupDevice(context)
    const esp = context.allocator.alloc(64)
    // cdecl: [retaddr, this, arg0, arg1]
    context.memory.setU32(esp, 0xde_ad_be_ef)
    context.memory.setU32(esp + 4, device)
    context.memory.setU32(esp + 8, 7) // ZENABLE
    context.memory.setU32(esp + 12, 0)
    const outGet = context.allocator.alloc(4)
    context.memory.setU32(esp + 8, 168) // COLORWRITEENABLE
    context.memory.setU32(esp + 12, outGet)
    expect(context.shim.dispatchEsp(esp, D3D9_SLOTS.IDirect3DDevice9.SetRenderState)).toBe(S_OK)
    // MSVC thiscall adapter: [retaddr, args...] with this in ecx
    context.memory.setU32(esp, 0x12_34)
    context.memory.setU32(esp + 4, D3DRS_CULLMODE)
    context.memory.setU32(esp + 8, D3DCULL_NONE)
    expect(
      context.shim.dispatchThiscallEsp(device, esp, D3D9_SLOTS.IDirect3DDevice9.SetRenderState)
    ).toBe(S_OK)
  })

  it("handles adapter capability queries from verification/04 surface", () => {
    const context = setup()
    const d3d9 = context.shim.direct3DCreate9(32)
    const outCaps = context.allocator.alloc(D3DCAPS9_BYTES)
    expect(
      context.shim.invokeCom(d3d9, D3D9_SLOTS.IDirect3D9.GetDeviceCaps, 0, D3DDEVTYPE_HAL, outCaps)
    ).toBe(S_OK)
    const caps = readCaps(context.memory, outCaps)
    expect(caps.vertexShaderVersion >>> 0).toBe(0xff_fe_03_00)
    expect(caps.pixelShaderVersion >>> 0).toBe(0xff_ff_03_00)
    expect(caps.maxTextureWidth).toBeGreaterThanOrEqual(4096)
    expect(caps.maxStreams).toBe(8)
    const ident = context.allocator.alloc(D3DADAPTER_IDENTIFIER9_BYTES)
    expect(
      context.shim.invokeCom(d3d9, D3D9_SLOTS.IDirect3D9.GetAdapterIdentifier, 0, 0, ident)
    ).toBe(S_OK)
    expect(context.memory.readCString(ident, 64)).toBe("portal2web")
    const mode = context.allocator.alloc(16)
    expect(context.shim.invokeCom(d3d9, D3D9_SLOTS.IDirect3D9.GetAdapterDisplayMode, 0, mode)).toBe(
      S_OK
    )
    expect(readDisplayMode(context.memory, mode)).toMatchObject({
      width: 320,
      height: 240,
      format: D3DFMT_A8R8G8B8,
    })
    expect(context.shim.invokeCom(d3d9, D3D9_SLOTS.IDirect3D9.GetAdapterCount)).toBe(1)
    expect(
      context.shim.invokeCom(
        d3d9,
        D3D9_SLOTS.IDirect3D9.CheckDeviceFormat,
        0,
        D3DDEVTYPE_HAL,
        D3DFMT_A8R8G8B8,
        0,
        3,
        D3DFMT_A8R8G8B8
      )
    ).toBe(S_OK)
    expect(
      context.shim.invokeCom(
        d3d9,
        D3D9_SLOTS.IDirect3D9.CheckDeviceFormat,
        0,
        D3DDEVTYPE_HAL,
        D3DFMT_A8R8G8B8,
        0,
        3,
        123_456
      )
    ).toBe(D3DERR_NOTAVAILABLE)
    const quality = context.allocator.alloc(4)
    expect(
      context.shim.invokeCom(
        d3d9,
        D3D9_SLOTS.IDirect3D9.CheckDeviceMultiSampleType,
        0,
        D3DDEVTYPE_HAL,
        D3DFMT_A8R8G8B8,
        1,
        0,
        quality
      )
    ).toBe(S_OK)
    expect(context.memory.u32(quality)).toBe(1)
    expect(
      context.shim.invokeCom(
        d3d9,
        D3D9_SLOTS.IDirect3D9.CheckDeviceMultiSampleType,
        0,
        D3DDEVTYPE_HAL,
        D3DFMT_A8R8G8B8,
        1,
        2,
        quality
      )
    ).toBe(D3DERR_NOTAVAILABLE)
  })
})

describe("D3D9 device, resources and recorder", () => {
  it("creates a device, back buffer, caps and Present/Reset records", () => {
    const context = setup()
    const { d3d9, device, presentPtr } = setupDevice(context)
    const outCaps = context.allocator.alloc(D3DCAPS9_BYTES)
    expect(context.shim.invokeMethod("IDirect3DDevice9", device, "GetDeviceCaps", outCaps)).toBe(
      S_OK
    )
    expect(readCaps(context.memory, outCaps).maxAnisotropy).toBe(16)
    const creation = context.allocator.alloc(D3DDEVICE_CREATION_PARAMETERS_BYTES)
    expect(
      context.shim.invokeMethod("IDirect3DDevice9", device, "GetCreationParameters", creation)
    ).toBe(S_OK)
    expect(context.memory.u32(creation)).toBe(0)
    const outD3d = context.allocator.alloc(4)
    expect(context.shim.invokeMethod("IDirect3DDevice9", device, "GetDirect3D", outD3d)).toBe(S_OK)
    expect(context.memory.u32(outD3d)).toBe(d3d9)
    const outSurface = context.allocator.alloc(4)
    expect(
      context.shim.invokeMethod("IDirect3DDevice9", device, "GetBackBuffer", 0, 0, 0, outSurface)
    ).toBe(S_OK)
    const surfacePtr = context.memory.u32(outSurface)
    expect(surfacePtr).not.toBe(0)
    const descPtr = context.allocator.alloc(D3DSURFACE_DESC_BYTES)
    expect(context.shim.invokeCom(surfacePtr, D3D9_SLOTS.IDirect3DSurface9.GetDesc, descPtr)).toBe(
      S_OK
    )
    expect(readSurfaceDesc(context.memory, descPtr)).toMatchObject({
      width: 320,
      height: 240,
      format: D3DFMT_A8R8G8B8,
      type: 1,
    })
    expect(context.shim.invokeMethod("IDirect3DDevice9", device, "BeginScene")).toBe(S_OK)
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "Clear",
        0,
        0,
        D3DCLEAR_TARGET,
        0xff_1a_2b_4a,
        1,
        0
      )
    ).toBe(S_OK)
    expect(context.shim.invokeMethod("IDirect3DDevice9", device, "EndScene")).toBe(S_OK)
    expect(context.shim.invokeMethod("IDirect3DDevice9", device, "Present", 0, 0, 0, 0)).toBe(S_OK)
    const commands = drainCommands(context.gpuCommands)
    expect(commands.map((cmd) => cmd.descriptor.opcode)).toEqual([GPU_OP_CLEAR, GPU_OP_PRESENT])
    expect(commands[0]?.descriptor.a).toBe(packD3DColorToGpuRgba(0xff_1a_2b_4a))
    expect(commands[0]?.descriptor.a).toBe(0x1a_2b_4a_ff)
    expect(commands[1]?.descriptor.a).toBe(1)

    writePresentParameters(context.memory, presentPtr, {
      ...readPresentParameters(context.memory, presentPtr),
      backBufferWidth: 400,
      backBufferHeight: 300,
      backBufferFormat: D3DFMT_A8R8G8B8,
    })
    expect(context.shim.invokeMethod("IDirect3DDevice9", device, "Reset", presentPtr)).toBe(S_OK)
    const resetCommands = drainCommands(context.gpuCommands)
    expect(resetCommands.map((cmd) => cmd.descriptor.opcode)).toEqual([GPU_OP_RESIZE])
    expect(resetCommands[0]?.descriptor).toMatchObject({ a: 400, b: 300 })
    const outSurface2 = context.allocator.alloc(4)
    expect(
      context.shim.invokeMethod("IDirect3DDevice9", device, "GetBackBuffer", 0, 0, 0, outSurface2)
    ).toBe(S_OK)
    expect(
      context.shim.invokeCom(
        context.memory.u32(outSurface2),
        D3D9_SLOTS.IDirect3DSurface9.GetDesc,
        descPtr
      )
    ).toBe(S_OK)
    expect(readSurfaceDesc(context.memory, descPtr)).toMatchObject({ width: 400, height: 300 })
  })

  it("creates textures and records LockRect/UnlockRect dirty sub-rect uploads", () => {
    const context = setup()
    const { device } = setupDevice(context)
    const outTexture = context.allocator.alloc(4)
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "CreateTexture",
        4,
        4,
        1,
        0,
        D3DFMT_A8B8G8R8,
        D3DPOOL_MANAGED,
        outTexture,
        0
      )
    ).toBe(S_OK)
    const texture = context.memory.u32(outTexture)
    expect(texture).not.toBe(0)
    const outSurface = context.allocator.alloc(4)
    expect(
      context.shim.invokeCom(texture, D3D9_SLOTS.IDirect3DTexture9.GetSurfaceLevel, 0, outSurface)
    ).toBe(S_OK)
    const surface = context.memory.u32(outSurface)
    expect(surface).not.toBe(0)
    expect(context.shim.invokeCom(texture, D3D9_SLOTS.IDirect3DTexture9.GetLevelCount)).toBe(1)
    const surfaceDesc = context.allocator.alloc(D3DSURFACE_DESC_BYTES)
    expect(
      context.shim.invokeCom(texture, D3D9_SLOTS.IDirect3DTexture9.GetLevelDesc, 0, surfaceDesc)
    ).toBe(S_OK)
    expect(readSurfaceDesc(context.memory, surfaceDesc)).toMatchObject({
      width: 4,
      height: 4,
      format: D3DFMT_A8B8G8R8,
    })
    expect(context.shim.invokeCom(texture, D3D9_SLOTS.IDirect3DTexture9.GetType)).toBe(3)
    const locked = context.allocator.alloc(D3DLOCKED_RECT_BYTES)
    expect(
      context.shim.invokeCom(surface, D3D9_SLOTS.IDirect3DSurface9.LockRect, locked, 0, 0)
    ).toBe(S_OK)
    const lock = readLockedRect(context.memory, locked)
    expect(lock.pitch).toBe(16)
    expect(lock.bits).not.toBe(0)
    const full = new Uint8Array(64)
    for (let index = 0; index < full.length; index += 1) {
      full[index] = index & 0xff
    }
    context.memory.writeBytes(lock.bits, full)
    expect(context.shim.invokeCom(surface, D3D9_SLOTS.IDirect3DSurface9.UnlockRect)).toBe(S_OK)
    let commands = drainCommands(context.gpuCommands)
    const writeTexture = commands.find((cmd) => cmd.descriptor.opcode === GPU_OP_WRITE_TEXTURE)
    expect(writeTexture?.descriptor).toMatchObject({
      handle: context.shim.om.lookup(texture)?.handle,
      b: 64,
      c: 0,
      d: 0,
      e: 4,
      f: 4,
      g: GPU_SPACE_ARENA,
    })
    expect([...(writeTexture?.payload ?? [])]).toEqual([...full])

    // Sub-rect lock (x=1,y=1,w=2,h=2): UnlockRect packs tightly and uploads only that region.
    const rect = context.allocator.alloc(16)
    context.memory.setI32(rect, 1)
    context.memory.setI32(rect + 4, 1)
    context.memory.setI32(rect + 8, 3)
    context.memory.setI32(rect + 12, 3)
    expect(
      context.shim.invokeCom(surface, D3D9_SLOTS.IDirect3DSurface9.LockRect, locked, rect, 0)
    ).toBe(S_OK)
    const subLock = readLockedRect(context.memory, locked)
    expect(subLock.pitch).toBe(16)
    const row0 = new Uint8Array([1, 1, 1, 255, 2, 2, 2, 255])
    const row1 = new Uint8Array([3, 3, 3, 255, 4, 4, 4, 255])
    context.memory.writeBytes(subLock.bits, row0)
    context.memory.writeBytes(subLock.bits + 16, row1)
    expect(context.shim.invokeCom(surface, D3D9_SLOTS.IDirect3DSurface9.UnlockRect)).toBe(S_OK)
    commands = drainCommands(context.gpuCommands)
    expect(commands).toHaveLength(1)
    expect(commands[0]?.descriptor).toMatchObject({
      opcode: GPU_OP_WRITE_TEXTURE,
      b: 16,
      c: 1,
      d: 1,
      e: 2,
      f: 2,
    })
    expect([...(commands[0]?.payload ?? [])]).toEqual([...row0, ...row1])
    expect(context.shim.invokeCom(surface, D3D9_SLOTS.IDirect3DSurface9.UnlockRect)).toBe(
      D3DERR_INVALIDCALL
    )
    // pLockedRect is the first argument in d3d9.h; 0 there is invalid.
    expect(
      context.shim.invokeCom(surface, D3D9_SLOTS.IDirect3DSurface9.LockRect, 0, locked, 0)
    ).toBe(D3DERR_INVALIDCALL)
  })

  it("tracks vertex/index buffer Lock dirty ranges and Unlock uploads", () => {
    const context = setup()
    const { device } = setupDevice(context)
    const outVb = context.allocator.alloc(4)
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "CreateVertexBuffer",
        64,
        0,
        0,
        0,
        outVb,
        0
      )
    ).toBe(S_OK)
    const vb = context.memory.u32(outVb)
    const outPtr = context.allocator.alloc(4)
    expect(
      context.shim.invokeCom(vb, D3D9_SLOTS.IDirect3DVertexBuffer9.Lock, 16, 8, outPtr, 0)
    ).toBe(S_OK)
    const bits = context.memory.u32(outPtr)
    context.memory.writeBytes(bits, new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2]))
    expect(
      context.shim.invokeCom(vb, D3D9_SLOTS.IDirect3DVertexBuffer9.Lock, 0, 0, outPtr, 0)
    ).toBe(D3DERR_INVALIDCALL)
    expect(context.shim.invokeCom(vb, D3D9_SLOTS.IDirect3DVertexBuffer9.Unlock)).toBe(S_OK)
    let commands = drainCommands(context.gpuCommands)
    const writeBuffer = commands.find((cmd) => cmd.descriptor.opcode === GPU_OP_WRITE_BUFFER)
    expect(writeBuffer?.descriptor).toMatchObject({
      handle: context.shim.om.lookup(vb)?.handle,
      a: 16,
      c: 8,
      d: GPU_SPACE_ARENA,
    })
    expect([...(writeBuffer?.payload ?? [])]).toEqual([9, 8, 7, 6, 5, 4, 3, 2])

    const outIb = context.allocator.alloc(4)
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "CreateIndexBuffer",
        16,
        0,
        D3DFMT_INDEX16,
        0,
        outIb,
        0
      )
    ).toBe(S_OK)
    const ib = context.memory.u32(outIb)
    expect(context.shim.invokeCom(ib, D3D9_SLOTS.IDirect3DIndexBuffer9.Lock, 0, 0, outPtr, 0)).toBe(
      S_OK
    )
    const indexBytes = new Uint8Array(new Uint16Array([0, 1, 2]).buffer)
    context.memory.writeBytes(context.memory.u32(outPtr), indexBytes)
    expect(context.shim.invokeCom(ib, D3D9_SLOTS.IDirect3DIndexBuffer9.Unlock)).toBe(S_OK)
    commands = drainCommands(context.gpuCommands)
    expect(commands.some((cmd) => cmd.descriptor.opcode === GPU_OP_WRITE_BUFFER)).toBe(true)
  })

  it("releases cached texture surfaces and device-owned objects on destruction", () => {
    const context = setup()
    const { d3d9, device } = setupDevice(context)
    drainCommands(context.gpuCommands)

    const outTexture = context.allocator.alloc(4)
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "CreateTexture",
        2,
        2,
        1,
        0,
        D3DFMT_A8R8G8B8,
        D3DPOOL_MANAGED,
        outTexture,
        0
      )
    ).toBe(S_OK)
    const texture = context.memory.u32(outTexture)
    const textureHandle = context.shim.om.lookup(texture)?.handle ?? 0
    expect(textureHandle).not.toBe(0)
    const outSurface = context.allocator.alloc(4)
    expect(
      context.shim.invokeCom(texture, D3D9_SLOTS.IDirect3DTexture9.GetSurfaceLevel, 0, outSurface)
    ).toBe(S_OK)
    const surface = context.memory.u32(outSurface)
    const locked = context.allocator.alloc(D3DLOCKED_RECT_BYTES)
    expect(
      context.shim.invokeCom(surface, D3D9_SLOTS.IDirect3DSurface9.LockRect, locked, 0, 0)
    ).toBe(S_OK)
    expect(context.shim.invokeCom(surface, D3D9_SLOTS.IDirect3DSurface9.UnlockRect)).toBe(S_OK)
    // Releasing the app reference leaves the texture's implicit surface ref.
    expect(context.shim.invokeCom(surface, 2)).toBe(1)
    expect(context.shim.om.lookup(surface)).toBeDefined()

    const outVb = context.allocator.alloc(4)
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "CreateVertexBuffer",
        16,
        0,
        0,
        0,
        outVb,
        0
      )
    ).toBe(S_OK)
    const vb = context.memory.u32(outVb)
    const vbHandle = context.shim.om.lookup(vb)?.handle ?? 0
    expect(vbHandle).not.toBe(0)
    drainCommands(context.gpuCommands)

    expect(context.shim.invokeCom(texture, 2)).toBe(0)
    expect(context.shim.om.lookup(surface)).toBeUndefined()
    expect(context.shim.om.lookup(texture)).toBeUndefined()
    expect(context.shim.om.lookup(vb)).toBeDefined()

    // Device owns the swap chain/back buffer and un-released child resources.
    expect(context.shim.invokeCom(device, 2)).toBe(0)
    expect(context.shim.invokeCom(d3d9, 2)).toBe(0)
    expect(context.shim.om.allObjects()).toEqual([])
    const destroyed = drainCommands(context.gpuCommands)
      .filter((command) => command.descriptor.opcode === GPU_OP_DESTROY_RESOURCE)
      .map((command) => command.descriptor.handle)
    expect(destroyed).toContain(textureHandle)
    expect(destroyed).toContain(vbHandle)
  })

  it("records Clear + shader pipeline + UBO + texture bind group + indexed draw and caches pipelines", () => {
    const context = setup()
    const { device } = setupDevice(context)
    const vs = vsBytecode()
    const ps = psBytecode()
    const outVs = context.allocator.alloc(4)
    const outPs = context.allocator.alloc(4)
    const vsBytesPtr = context.allocator.alloc(vs.byteLength)
    const psBytesPtr = context.allocator.alloc(ps.byteLength)
    context.memory.writeBytes(vsBytesPtr, vs)
    context.memory.writeBytes(psBytesPtr, ps)
    expect(
      context.shim.invokeMethod("IDirect3DDevice9", device, "CreateVertexShader", vsBytesPtr, outVs)
    ).toBe(S_OK)
    expect(
      context.shim.invokeMethod("IDirect3DDevice9", device, "CreatePixelShader", psBytesPtr, outPs)
    ).toBe(S_OK)
    const vsPtr = context.memory.u32(outVs)
    const psPtr = context.memory.u32(outPs)
    const shaderCommands = drainCommands(context.gpuCommands)
    expect(shaderCommands.map((cmd) => cmd.descriptor.opcode)).toEqual([
      GPU_OP_CREATE_SHADER_MODULE,
      GPU_OP_CREATE_SHADER_MODULE,
    ])
    expect(new TextDecoder().decode(shaderCommands[0]?.payload)).toContain("fn vs_main")

    const outVb = context.allocator.alloc(4)
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "CreateVertexBuffer",
        64,
        0,
        0,
        0,
        outVb,
        0
      )
    ).toBe(S_OK)
    const vb = context.memory.u32(outVb)
    fillBuffer(
      context,
      device,
      vb,
      new Uint8Array(new Float32Array([0, 0.6, 0.5, 0, -0.6, -0.5, 0, 1, 0.6, -0.5, 1, 1]).buffer)
    )
    drainCommands(context.gpuCommands)
    const outIb = context.allocator.alloc(4)
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "CreateIndexBuffer",
        8,
        0,
        D3DFMT_INDEX16,
        0,
        outIb,
        0
      )
    ).toBe(S_OK)
    const ib = context.memory.u32(outIb)
    const outPtr = context.allocator.alloc(4)
    expect(context.shim.invokeCom(ib, D3D9_SLOTS.IDirect3DIndexBuffer9.Lock, 0, 0, outPtr, 0)).toBe(
      S_OK
    )
    context.memory.writeBytes(
      context.memory.u32(outPtr),
      new Uint8Array(new Uint16Array([0, 1, 2]).buffer)
    )
    expect(context.shim.invokeCom(ib, D3D9_SLOTS.IDirect3DIndexBuffer9.Unlock)).toBe(S_OK)
    drainCommands(context.gpuCommands)

    const outTex = context.allocator.alloc(4)
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "CreateTexture",
        1,
        1,
        1,
        0,
        D3DFMT_A8B8G8R8,
        D3DPOOL_MANAGED,
        outTex,
        0
      )
    ).toBe(S_OK)
    const texture = context.memory.u32(outTex)
    const outSurface = context.allocator.alloc(4)
    context.shim.invokeCom(texture, D3D9_SLOTS.IDirect3DTexture9.GetSurfaceLevel, 0, outSurface)
    const surface = context.memory.u32(outSurface)
    const locked = context.allocator.alloc(D3DLOCKED_RECT_BYTES)
    context.shim.invokeCom(surface, D3D9_SLOTS.IDirect3DSurface9.LockRect, locked, 0, 0)
    context.memory.writeBytes(
      readLockedRect(context.memory, locked).bits,
      new Uint8Array([255, 255, 255, 255])
    )
    context.shim.invokeCom(surface, D3D9_SLOTS.IDirect3DSurface9.UnlockRect)
    drainCommands(context.gpuCommands)

    const declaration = createVertexDeclarationForDemo(context, device)
    expect(
      context.shim.invokeMethod("IDirect3DDevice9", device, "SetVertexDeclaration", declaration)
    ).toBe(S_OK)
    expect(
      context.shim.invokeMethod("IDirect3DDevice9", device, "SetStreamSource", 0, vb, 0, 16)
    ).toBe(S_OK)
    expect(context.shim.invokeMethod("IDirect3DDevice9", device, "SetIndices", ib)).toBe(S_OK)
    expect(context.shim.invokeMethod("IDirect3DDevice9", device, "SetVertexShader", vsPtr)).toBe(
      S_OK
    )
    expect(context.shim.invokeMethod("IDirect3DDevice9", device, "SetPixelShader", psPtr)).toBe(
      S_OK
    )
    expect(context.shim.invokeMethod("IDirect3DDevice9", device, "SetTexture", 0, texture)).toBe(
      S_OK
    )
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "SetSamplerState",
        0,
        D3DSAMP_MAGFILTER,
        D3DTEXF_LINEAR
      )
    ).toBe(S_OK)
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "SetSamplerState",
        0,
        D3DSAMP_MINFILTER,
        D3DTEXF_LINEAR
      )
    ).toBe(S_OK)
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "SetSamplerState",
        0,
        D3DSAMP_ADDRESSU,
        D3DTADDRESS_CLAMP
      )
    ).toBe(S_OK)
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "SetSamplerState",
        0,
        D3DSAMP_ADDRESSV,
        D3DTADDRESS_CLAMP
      )
    ).toBe(S_OK)
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "SetRenderState",
        D3DRS_CULLMODE,
        D3DCULL_NONE
      )
    ).toBe(S_OK)
    const tintPtr = context.allocator.alloc(16)
    const tintView = new DataView(new ArrayBuffer(16))
    tintView.setFloat32(0, 0.25, true)
    tintView.setFloat32(4, 0.5, true)
    tintView.setFloat32(8, 0.75, true)
    tintView.setFloat32(12, 1, true)
    context.memory.writeBytes(tintPtr, new Uint8Array(tintView.buffer))
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "SetPixelShaderConstantF",
        0,
        tintPtr,
        1
      )
    ).toBe(S_OK)

    expect(context.shim.invokeMethod("IDirect3DDevice9", device, "BeginScene")).toBe(S_OK)
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "Clear",
        0,
        0,
        D3DCLEAR_TARGET,
        0xff_1a_2b_4a,
        1,
        0
      )
    ).toBe(S_OK)
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "DrawIndexedPrimitive",
        D3DPRIM_TRIANGLELIST,
        0,
        0,
        3,
        0,
        1
      )
    ).toBe(S_OK)
    expect(context.shim.invokeMethod("IDirect3DDevice9", device, "EndScene")).toBe(S_OK)
    expect(context.shim.invokeMethod("IDirect3DDevice9", device, "Present", 0, 0, 0, 0)).toBe(S_OK)
    const commands = drainCommands(context.gpuCommands)
    const opcodes = commands.map((cmd) => cmd.descriptor.opcode)
    expect(opcodes).toContain(GPU_OP_CLEAR)
    expect(opcodes).toContain(GPU_OP_CREATE_RENDER_PIPELINE)
    expect(opcodes).toContain(GPU_OP_CREATE_SAMPLER)
    expect(opcodes).toContain(GPU_OP_CREATE_BIND_GROUP)
    expect(opcodes).toContain(GPU_OP_DRAW_PRIMITIVES)
    expect(opcodes).toContain(GPU_OP_PRESENT)

    const pipelineCmd = commands.find(
      (cmd) => cmd.descriptor.opcode === GPU_OP_CREATE_RENDER_PIPELINE
    )
    const pipelineDesc = decodeGpuDescriptor<GpuRenderPipelineDesc>(
      pipelineCmd?.payload ?? new Uint8Array()
    )
    expect(pipelineDesc.vertex.module).toBe(context.shim.om.lookup(vsPtr)?.handle)
    expect(pipelineDesc.fragment?.module).toBe(context.shim.om.lookup(psPtr)?.handle)
    expect(pipelineDesc.primitive).toMatchObject({ topology: "triangle-list", cullMode: "none" })
    expect(pipelineDesc.colorTargets[0]).toMatchObject({ format: "canvas", writeMask: 15 })
    expect(pipelineDesc.vertexBuffers[0]).toMatchObject({
      arrayStride: 16,
      attributes: [
        { shaderLocation: 0, offset: 0, format: "float32x2" },
        { shaderLocation: 5, offset: 8, format: "float32x2" },
      ],
    })

    const bindGroupCmds = commands.filter(
      (cmd) => cmd.descriptor.opcode === GPU_OP_CREATE_BIND_GROUP
    )
    expect(bindGroupCmds).toHaveLength(2)
    const bindDescs = bindGroupCmds.map((cmd) =>
      decodeGpuDescriptor<GpuBindGroupDesc>(cmd.payload ?? new Uint8Array())
    )
    const constantsGroup = bindDescs.find((desc) => desc.group === 0)
    expect(constantsGroup?.entries[0]).toMatchObject({ binding: 0, kind: "buffer" })
    const samplerGroup = bindDescs.find((desc) => desc.group === 1)
    expect(samplerGroup?.entries).toEqual([
      {
        binding: 0,
        kind: "texture",
        handle: context.shim.om.lookup(texture)?.handle,
        dimension: "2d",
      },
      { binding: 1, kind: "sampler", handle: expect.any(Number) },
    ])
    const samplerCmd = commands.find((cmd) => cmd.descriptor.opcode === GPU_OP_CREATE_SAMPLER)
    expect(JSON.parse(new TextDecoder().decode(samplerCmd?.payload))).toMatchObject({
      magFilter: "linear",
      minFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    })

    const drawCmd = commands.find((cmd) => cmd.descriptor.opcode === GPU_OP_DRAW_PRIMITIVES)
    const drawDesc = decodeGpuDescriptor<GpuDrawPrimitivesDesc>(
      drawCmd?.payload ?? new Uint8Array()
    )
    expect(drawDesc.vertexBuffers).toEqual([
      { slot: 0, handle: context.shim.om.lookup(vb)?.handle, offset: 0 },
    ])
    expect(drawDesc.indexBuffer).toMatchObject({
      handle: context.shim.om.lookup(ib)?.handle,
      format: "uint16",
      offset: 0,
    })
    expect(drawDesc.bindGroups).toHaveLength(2)
    expect(drawDesc.draw).toEqual({ kind: "indexed", indexCount: 3, firstIndex: 0, baseVertex: 0 })
    expect(drawDesc.viewport).toMatchObject({ x: 0, y: 0, width: 320, height: 240 })

    // Second draw with identical state reuses pipeline, bind groups and sampler.
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "DrawIndexedPrimitive",
        D3DPRIM_TRIANGLELIST,
        0,
        0,
        3,
        0,
        1
      )
    ).toBe(S_OK)
    const second = drainCommands(context.gpuCommands)
    expect(second.map((cmd) => cmd.descriptor.opcode)).toEqual([GPU_OP_DRAW_PRIMITIVES])

    // SetIndices stores BaseVertexIndex; GetIndices writes it back and adds
    // SetIndices base + DrawIndexedPrimitive base (D3D9 semantics).
    expect(context.shim.invokeMethod("IDirect3DDevice9", device, "SetIndices", ib, 4)).toBe(S_OK)
    const outIb2 = context.allocator.alloc(4)
    const outBase = context.allocator.alloc(4)
    const ibRefCount = context.shim.om.lookup(ib)?.refCount ?? 0
    expect(
      context.shim.invokeMethod("IDirect3DDevice9", device, "GetIndices", outIb2, outBase)
    ).toBe(S_OK)
    expect(context.memory.u32(outIb2)).toBe(ib)
    expect(context.memory.u32(outBase)).toBe(4)
    expect(context.shim.om.lookup(ib)?.refCount).toBe(ibRefCount + 1)
    expect(context.shim.invokeMethod("IDirect3DDevice9", device, "GetIndices", 0, outBase)).toBe(
      S_OK
    )
    expect(context.shim.om.lookup(ib)?.refCount).toBe(ibRefCount + 1)
    expect(context.memory.u32(outBase)).toBe(4)
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "DrawIndexedPrimitive",
        D3DPRIM_TRIANGLELIST,
        2,
        0,
        3,
        0,
        1
      )
    ).toBe(S_OK)
    const withBase = drainCommands(context.gpuCommands)
    const withBaseDesc = decodeGpuDescriptor<GpuDrawPrimitivesDesc>(
      withBase.find((cmd) => cmd.descriptor.opcode === GPU_OP_DRAW_PRIMITIVES)?.payload ??
        new Uint8Array()
    )
    expect(withBaseDesc.draw).toMatchObject({ kind: "indexed", baseVertex: 6 })
  })

  it("stubs unimplemented methods safely with reasons and returns HRESULT failures", () => {
    const context = setup()
    const { device } = setupDevice(context)
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "DrawPrimitiveUP",
        D3DPRIM_TRIANGLELIST,
        1,
        0,
        16
      )
    ).toBe(S_OK)
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "DrawPrimitiveUP",
        D3DPRIM_TRIANGLELIST,
        1,
        0,
        16
      )
    ).toBe(S_OK)
    const outCube = context.allocator.alloc(4)
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "CreateCubeTexture",
        16,
        1,
        0,
        D3DFMT_A8R8G8B8,
        D3DPOOL_DEFAULT,
        outCube,
        0
      )
    ).toBe(D3DERR_NOTAVAILABLE)
    expect(context.memory.u32(outCube)).toBe(0)
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "DrawPrimitive",
        D3DPRIM_TRIANGLEFAN,
        0,
        1
      )
    ).toBe(S_OK)
    const records = context.shim.stubRecords()
    expect(
      records.some((record) => record.methodName === "DrawPrimitiveUP" && record.count === 2)
    ).toBe(true)
    expect(records.find((record) => record.methodName === "CreateCubeTexture")?.reason).toContain(
      "cube/volume"
    )
    expect(records.find((record) => record.methodName === "DrawPrimitive")?.reason).toContain(
      "TRIANGLEFAN"
    )
    expect(context.shim.invokeCom(device, 200)).toBe(E_NOTIMPL)
    expect(context.stubs.some((entry) => entry.includes("slot_200"))).toBe(true)
  })

  it("creates query objects and emulates GetData/Issue safely", () => {
    const context = setup()
    const { device } = setupDevice(context)
    const out = context.allocator.alloc(4)
    expect(
      context.shim.invokeMethod("IDirect3DDevice9", device, "CreateQuery", D3DQUERYTYPE_EVENT, out)
    ).toBe(S_OK)
    const query = context.memory.u32(out)
    expect(query).not.toBe(0)
    expect(context.shim.invokeCom(query, 4)).toBe(D3DQUERYTYPE_EVENT)
    expect(context.shim.invokeCom(query, 5)).toBe(4)
    expect(context.shim.invokeCom(query, 6, D3DISSUE_END)).toBe(S_OK)
    const dataPtr = context.allocator.alloc(4)
    expect(context.shim.invokeCom(query, 7, dataPtr, 4, 0)).toBe(S_OK)
    expect(context.memory.u32(dataPtr)).toBe(1)
    expect(context.shim.stubRecords().some((record) => record.methodName === "GetData")).toBe(true)
  })

  it("returns D3DERR_MOREDATA from GetFunction/GetDeclaration when the output buffer is small", () => {
    const context = setup()
    const { device } = setupDevice(context)
    const outVs = context.allocator.alloc(4)
    const vsBytes = vsBytecode()
    const bytecodePtr = context.allocator.alloc(vsBytes.byteLength)
    context.memory.writeBytes(bytecodePtr, vsBytes)
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "CreateVertexShader",
        bytecodePtr,
        outVs
      )
    ).toBe(S_OK)
    const shader = context.memory.u32(outVs)
    const sizePtr = context.allocator.alloc(4)
    expect(context.shim.invokeCom(shader, 4, 0, sizePtr)).toBe(S_OK)
    expect(context.memory.u32(sizePtr)).toBe(8)
    context.memory.setU32(sizePtr, 4)
    const small = context.allocator.alloc(4)
    expect(context.shim.invokeCom(shader, 4, small, sizePtr)).toBe(D3DERR_MOREDATA)
    context.memory.setU32(sizePtr, 8)
    const exact = context.allocator.alloc(8)
    expect(context.shim.invokeCom(shader, 4, exact, sizePtr)).toBe(S_OK)
    expect([...context.memory.readBytes(exact, 8)]).toEqual([...vsBytes])

    const decl = createVertexDeclarationForDemo(context, device)
    const declSize = context.allocator.alloc(4)
    context.memory.setU32(declSize, 8)
    const declOut = context.allocator.alloc(8)
    expect(context.shim.invokeCom(decl, 4, declOut, declSize)).toBe(D3DERR_MOREDATA)
    expect(context.memory.u32(declSize)).toBe(24)
  })
})

describe("D3D9 external call adapter and ABI fixes", () => {
  it("pins D3D9 HRESULT values, QueryInterface opcodes and null getter refcounts", () => {
    expect(D3DERR_INVALIDCALL >>> 0).toBe(0x88_76_08_6c)
    expect(D3DERR_NOTAVAILABLE >>> 0).toBe(0x88_76_08_6a)
    expect(D3DERR_MOREDATA >>> 0).toBe(0x88_76_08_66)
    expect(D3DERR_DEVICELOST >>> 0).toBe(0x88_76_08_68)
    expect(D3DERR_DEVICENOTRESET >>> 0).toBe(0x88_76_08_69)

    const context = setup()
    const { d3d9, device } = setupDevice(context)
    const before = context.shim.om.lookup(d3d9)?.refCount ?? 0
    expect(context.shim.invokeCom(d3d9, 0, 0, 0)).toBe(D3DERR_INVALIDCALL)
    expect(context.shim.om.lookup(d3d9)?.refCount).toBe(before)
    const out = context.allocator.alloc(4)
    expect(context.shim.invokeCom(d3d9, 0, 0, out)).toBe(S_OK)
    expect(context.memory.u32(out)).toBe(d3d9)
    expect(context.shim.om.lookup(d3d9)?.refCount).toBe(before + 1)

    const outTexture = context.allocator.alloc(4)
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "CreateTexture",
        1,
        1,
        1,
        0,
        D3DFMT_A8R8G8B8,
        D3DPOOL_MANAGED,
        outTexture,
        0
      )
    ).toBe(S_OK)
    const texture = context.memory.u32(outTexture)
    expect(context.shim.invokeMethod("IDirect3DDevice9", device, "SetTexture", 0, texture)).toBe(
      S_OK
    )
    const textureRefCount = context.shim.om.lookup(texture)?.refCount ?? 1
    expect(context.shim.invokeMethod("IDirect3DDevice9", device, "GetTexture", 0, 0)).toBe(S_OK)
    expect(context.shim.om.lookup(texture)?.refCount).toBe(textureRefCount)
    expect(context.shim.invokeMethod("IDirect3DDevice9", device, "GetTexture", 0, outTexture)).toBe(
      S_OK
    )
    expect(context.shim.om.lookup(texture)?.refCount).toBe(textureRefCount + 1)
    drainCommands(context.gpuCommands)
  })

  it("decodes __p2w_external_call ret/target/this/args and dispatches by this interface", () => {
    const context = setup()
    const { d3d9, device } = setupDevice(context)
    drainCommands(context.gpuCommands)
    const hostImports = context.shim.toCdeclHostImports()
    const importObject = context.shim.toCdeclImportObject()
    expect(importObject.env?.Direct3DCreate9).toBeTypeOf("function")
    expect(importObject.env?.__p2w_external_call).toBeTypeOf("function")

    // Standard cdecl Direct3DCreate9: [esp]=ret, [esp+4]=sdkVersion.
    const esp = context.allocator.alloc(64)
    context.memory.setU32(esp, 0x00_c0_ff_ee)
    context.memory.setU32(esp + 4, 32)
    const created = hostImports.Direct3DCreate9?.(esp) ?? 0
    expect(created).not.toBe(0)
    expect(context.shim.om.lookup(created)?.interfaceName).toBe("IDirect3D9")
    expect(hostImports.__p2w_external_call).toBeTypeOf("function")

    // The test resolver returns 0x70000000 + slot*4 for every interface, so
    // slot 4 collides between IDirect3D9 and IDirect3DDevice9; resolution must
    // pick the interface from the this pointer.
    const d3d9Vtable = context.memory.u32(d3d9)
    const deviceVtable = context.memory.u32(device)
    const d3d9Slot4 = context.memory.u32(d3d9Vtable + 4 * 4)
    const deviceSlot4 = context.memory.u32(deviceVtable + 4 * 4)
    expect(d3d9Slot4).toBe(0x70_00_00_10)
    expect(deviceSlot4).toBe(d3d9Slot4)

    context.memory.setU32(esp, 0x12_34_56_78)
    context.memory.setU32(esp + 4, d3d9Slot4)
    context.memory.setU32(esp + 8, d3d9)
    context.memory.setU32(esp + 12, 0)
    expect(hostImports.__p2w_external_call?.(esp)).toBe(1)

    context.memory.setU32(esp + 4, deviceSlot4)
    context.memory.setU32(esp + 8, device)
    expect(hostImports.__p2w_external_call?.(esp)).toBe(256 * 1024 * 1024)

    // Clear: args start at esp+12; arg3 (Color) at esp+24 is forwarded as D3DCOLOR.
    context.memory.setU32(esp, 0x00_c0_ff_ee)
    const clearTarget = context.memory.u32(deviceVtable + D3D9_SLOTS.IDirect3DDevice9.Clear * 4)
    context.memory.setU32(esp + 4, clearTarget)
    context.memory.setU32(esp + 8, device)
    context.memory.setU32(esp + 12, 0) // Count
    context.memory.setU32(esp + 16, 0) // pRects
    context.memory.setU32(esp + 20, D3DCLEAR_TARGET)
    context.memory.setU32(esp + 24, 0xff_00_ff_00)
    context.memory.setU32(esp + 28, 0x3f_80_00_00)
    context.memory.setU32(esp + 32, 0)
    expect(hostImports.__p2w_external_call?.(esp)).toBe(S_OK)
    const commands = drainCommands(context.gpuCommands)
    expect(commands.map((cmd) => cmd.descriptor.opcode)).toEqual([GPU_OP_CLEAR])
    expect(commands[0]?.descriptor.a).toBe(packD3DColorToGpuRgba(0xff_00_ff_00))
    expect(commands[0]?.descriptor.a).toBe(0x00_ff_00_ff)
  })

  it("handles unknown external targets and this pointers without throwing", () => {
    const context = setup()
    const { device } = setupDevice(context)
    const esp = context.allocator.alloc(64)
    const callExternal = context.shim.toCdeclHostImports().__p2w_external_call
    context.memory.setU32(esp, 0x12_34)
    context.memory.setU32(esp + 4, 0x6b_ad_f0_0d)
    context.memory.setU32(esp + 8, device)
    expect(callExternal?.(esp)).toBe(E_NOTIMPL)
    const record = context.shim.stubRecords().find((entry) => entry.methodName.includes("6badf00d"))
    expect(record?.reason).toContain("unknown external trampoline target")
    expect(record?.reason).toContain("0x6badf00d")

    const deviceVtable = context.memory.u32(device)
    const target = context.memory.u32(deviceVtable + D3D9_SLOTS.IDirect3DDevice9.Present * 4)
    context.memory.setU32(esp + 4, target)
    context.memory.setU32(esp + 8, 0xde_ad_be_ef)
    expect(callExternal?.(esp)).toBe(E_NOINTERFACE)
  })

  it("decodes the default 0x6d000000 trampoline range and resolves per interface", () => {
    const memory = new WasmMemory(new WebAssembly.Memory({ initial: 8 }))
    const allocator = createBumpAllocator(memory, 4096, 1024 * 1024)
    const shim = new D3D9Shim({ memory, allocator })
    const d3d9 = shim.direct3DCreate9(32)
    expect(shim.om.resolveTrampolineSlot(0x6d_00_00_10)).toEqual({
      interfaceName: "IDirect3D9",
      slot: D3D9_SLOTS.IDirect3D9.GetAdapterCount,
    })
    shim.om.vtableFor("IDirect3DDevice9")
    expect(shim.om.resolveTrampolineSlot(0x6d_00_10_44, "IDirect3DDevice9")).toEqual({
      interfaceName: "IDirect3DDevice9",
      slot: D3D9_SLOTS.IDirect3DDevice9.Present,
    })
    const esp = allocator.alloc(64)
    memory.setU32(esp, 0x10)
    memory.setU32(esp + 4, 0x6d_00_00_10)
    memory.setU32(esp + 8, d3d9)
    expect(shim.toCdeclHostImports().__p2w_external_call?.(esp)).toBe(1)
    expect(shim.om.trampolineSlot(0x6d_00_00_10)).toEqual({
      interfaceName: "IDirect3D9",
      slot: D3D9_SLOTS.IDirect3D9.GetAdapterCount,
    })
  })

  it("accepts d3d9.h output parameter positions for all Create* methods", () => {
    const context = setup()
    const { device } = setupDevice(context)

    const outRt = context.allocator.alloc(4)
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "CreateRenderTarget",
        4,
        4,
        D3DFMT_A8R8G8B8,
        0,
        0,
        0,
        outRt,
        0
      )
    ).toBe(S_OK)
    expect(context.memory.u32(outRt)).not.toBe(0)

    const outDepth = context.allocator.alloc(4)
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "CreateDepthStencilSurface",
        4,
        4,
        D3DFMT_D24S8,
        0,
        0,
        0,
        outDepth,
        0
      )
    ).toBe(S_OK)
    expect(context.memory.u32(outDepth)).not.toBe(0)

    const outOffscreen = context.allocator.alloc(4)
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "CreateOffscreenPlainSurface",
        4,
        4,
        D3DFMT_A8R8G8B8,
        D3DPOOL_SYSTEMMEM,
        outOffscreen,
        0
      )
    ).toBe(S_OK)
    expect(context.memory.u32(outOffscreen)).not.toBe(0)

    const outCube = context.allocator.alloc(4)
    context.memory.setU32(outCube, 0xde_ad_be_ef)
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "CreateCubeTexture",
        16,
        1,
        0,
        D3DFMT_A8R8G8B8,
        D3DPOOL_DEFAULT,
        outCube,
        0
      )
    ).toBe(D3DERR_NOTAVAILABLE)
    expect(context.memory.u32(outCube)).toBe(0)

    const outVolume = context.allocator.alloc(4)
    context.memory.setU32(outVolume, 0xde_ad_be_ef)
    expect(
      context.shim.invokeMethod(
        "IDirect3DDevice9",
        device,
        "CreateVolumeTexture",
        16,
        16,
        16,
        1,
        0,
        D3DFMT_A8R8G8B8,
        D3DPOOL_DEFAULT,
        outVolume,
        0
      )
    ).toBe(D3DERR_NOTAVAILABLE)
    expect(context.memory.u32(outVolume)).toBe(0)

    const outSwapChain = context.allocator.alloc(4)
    expect(
      context.shim.invokeMethod("IDirect3DDevice9", device, "GetSwapChain", 0, outSwapChain)
    ).toBe(S_OK)
    const swapChain = context.memory.u32(outSwapChain)
    const rasterStatus = context.allocator.alloc(8)
    // IDirect3DSwapChain9::GetRasterStatus slot 6 takes pRasterStatus at arg(0).
    expect(context.shim.invokeCom(swapChain, 6, rasterStatus)).toBe(S_OK)
    expect(context.memory.u32(rasterStatus)).toBe(1)
  })
})
