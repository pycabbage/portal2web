import { describe, expect, it } from "vitest"
import {
  GPU_COMMAND_DATA_OFFSET,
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
  GPU_TEXTURE_FORMAT_BGRA8_UNORM,
  GPU_TEXTURE_FORMAT_BGRA8_UNORM_SRGB,
  GpuCommandRingConsumer,
  createGpuCommandBuffer,
} from "../../shared/gpu-command.ts"
import type { GpuCommandDescriptor } from "../../shared/gpu-command.ts"
import { decodeGpuDescriptor } from "../../shared/gpu-pipeline.ts"
import type {
  GpuDrawPrimitivesDesc,
  GpuRenderPipelineDesc,
} from "../../shared/gpu-pipeline.ts"
import { WasmMemory, createBumpAllocator } from "../sdl/memory.ts"
import {
  D3D9_MAX_STREAMS,
  D3DCLEAR_STENCIL,
  D3DCLEAR_TARGET,
  D3DCLEAR_ZBUFFER,
  D3DDECLTYPE_FLOAT2,
  D3DDEVTYPE_HAL,
  D3DERR_INVALIDCALL,
  D3DFMT_A8R8G8B8,
  D3DFMT_D24S8,
  D3DFMT_DXT5,
  D3DFMT_INDEX16,
  D3DPOOL_DEFAULT,
  D3DPRIM_TRIANGLEFAN,
  D3DPRIM_TRIANGLELIST,
  S_OK,
} from "./constants.ts"
import {
  formatInfo,
  packD3DColorToGpuRgba,
  srgbVariantOfGpuCode,
  surfaceByteSize,
  surfacePitch,
} from "./formats.ts"
import { methodCountOf, slotOf } from "./interfaces.ts"
import {
  buildBindGroupRequests,
  buildPipelineDescriptor,
  buildSamplerDescriptor,
  depthCompareOf,
} from "./pipeline.ts"
import { D3D9ShaderLibrary, shaderKeyOf } from "./shader.ts"
import { DEFAULT_D3D9_TRAMPOLINE_BASE, D3D9Shim } from "./shim.ts"
import {
  D3DCAPS9_BYTES,
  D3DCAPS9_OFFSETS,
  D3DPRESENT_PARAMETERS_BYTES,
  DEFAULT_PRESENT_PARAMETERS,
  readLockedRect,
  readPresentParameters,
  readSurfaceDesc,
  readVertexElements,
  writePresentParameters,
  writeRect,
  writeVertexElement9,
  writeViewport,
} from "./structs.ts"

function drain(buf: SharedArrayBuffer): Array<GpuCommandDescriptor> {
  const out: Array<GpuCommandDescriptor> = []
  new GpuCommandRingConsumer(buf).drain((d) => out.push({ ...d }))
  return out
}

function decodeArena<T>(buf: SharedArrayBuffer, c: GpuCommandDescriptor): T {
  return decodeGpuDescriptor<T>(
    new Uint8Array(buf, GPU_COMMAND_DATA_OFFSET + c.a, c.b)
  )
}

function setup(lib?: D3D9ShaderLibrary) {
  const mem = new WasmMemory(new WebAssembly.Memory({ initial: 16 }))
  const alloc = createBumpAllocator(mem, 0x10_00, 0x8_00_00)
  const gpu = createGpuCommandBuffer()
  const shim = new D3D9Shim({
    memory: mem,
    allocator: alloc,
    gpuCommands: gpu,
    shaderLibrary: lib,
    width: 320,
    height: 240,
  })
  const d3d = shim.direct3DCreate9()
  const pp = alloc.alloc(D3DPRESENT_PARAMETERS_BYTES)
  writePresentParameters(mem, pp, {
    ...DEFAULT_PRESENT_PARAMETERS,
    backBufferWidth: 320,
    backBufferHeight: 240,
  })
  const out = alloc.alloc(4)
  expect(
    shim.invokeMethod(
      "IDirect3D9",
      d3d,
      "CreateDevice",
      0,
      D3DDEVTYPE_HAL,
      0,
      0,
      pp,
      out
    )
  ).toBe(S_OK)
  const dev = mem.u32(out)
  return { mem, alloc, gpu, shim, d3d, dev }
}

describe("D3D9Shim core COM, resources, structs, formats & draw", () => {
  it("pins COM vtables, structs, formats, adapter queries & cdecl/external ABI", () => {
    expect(methodCountOf("IDirect3D9")).toBe(16)
    expect(methodCountOf("IDirect3DDevice9")).toBe(119)
    expect(slotOf("IDirect3DDevice9", "DrawIndexedPrimitive")).toBe(81)
    expect(formatInfo(D3DFMT_DXT5)?.blockBytes).toBe(16)
    expect(surfacePitch(D3DFMT_DXT5, 8)).toBe(32)
    expect(surfaceByteSize(D3DFMT_DXT5, 8, 8)).toBe(64)
    expect(srgbVariantOfGpuCode(GPU_TEXTURE_FORMAT_BGRA8_UNORM)).toBe(
      GPU_TEXTURE_FORMAT_BGRA8_UNORM_SRGB
    )
    expect(packD3DColorToGpuRgba(0x80_11_22_33)).toBe(0x11_22_33_80)

    const { mem, alloc, shim, d3d, dev } = setup()
    const caps = alloc.alloc(D3DCAPS9_BYTES)
    expect(
      shim.invokeMethod(
        "IDirect3D9",
        d3d,
        "GetDeviceCaps",
        0,
        D3DDEVTYPE_HAL,
        caps
      )
    ).toBe(S_OK)
    expect(mem.u32(caps + D3DCAPS9_OFFSETS.maxStreams)).toBe(D3D9_MAX_STREAMS)
    expect(mem.u32(caps + D3DCAPS9_OFFSETS.maxTextureWidth)).toBe(8192)

    // External trampoline call to GetAdapterCount (slot 4)
    const esp = alloc.alloc(32)
    const vtable = mem.u32(d3d)
    const target = mem.u32(vtable + 4 * 4)
    expect(target).toBe(DEFAULT_D3D9_TRAMPOLINE_BASE + 4 * 4)
    mem.setU32(esp + 4, target)
    mem.setU32(esp + 8, d3d)
    expect(shim.dispatchExternalEsp(esp)).toBe(1)

    // QueryInterface & Reset
    const qiOut = alloc.alloc(4)
    expect(shim.invokeCom(dev, 0, 0, qiOut)).toBe(S_OK)
    expect(mem.u32(qiOut)).toBe(dev)
    expect(shim.invokeCom(dev, 2)).toBe(1)
    const pp2 = alloc.alloc(D3DPRESENT_PARAMETERS_BYTES)
    writePresentParameters(mem, pp2, {
      ...DEFAULT_PRESENT_PARAMETERS,
      backBufferWidth: 640,
      backBufferHeight: 360,
    })
    expect(readPresentParameters(mem, pp2).backBufferWidth).toBe(640)
    expect(shim.invokeMethod("IDirect3DDevice9", dev, "Reset", pp2)).toBe(S_OK)
    expect(
      drain(shim.gpuCommands).some((c) => c.opcode === GPU_OP_RESIZE)
    ).toBe(true)
  })

  it("handles textures, sub-rects, BC mips, VB/IB, RT/depth/stencil, FAN/UP/FVF & queries", () => {
    const lib = new D3D9ShaderLibrary()
    const vsBytes = new Uint8Array(
      new Uint32Array([0xff_fe_02_00, 0x00_00_ff_ff]).buffer
    )
    const psBytes = new Uint8Array(
      new Uint32Array([0xff_ff_02_00, 0x00_00_ff_ff]).buffer
    )
    lib.registerVertexShader(shaderKeyOf(vsBytes), {
      wgsl: "@vertex fn main() {}",
      entryPoint: "main",
    })
    lib.registerPixelShader(shaderKeyOf(psBytes), {
      wgsl: "@fragment fn main() {}",
      entryPoint: "main",
      constants: { group: 0, floatBinding: 0 },
      samplers: [{ stage: 0, group: 1, textureBinding: 0, samplerBinding: 1 }],
    })
    const { mem, alloc, gpu, shim, dev } = setup(lib)
    drain(gpu)

    // Texture + sub-rect LockRect/UnlockRect + GetLevelDesc
    const out = alloc.alloc(4)
    expect(
      shim.invokeMethod(
        "IDirect3DDevice9",
        dev,
        "CreateTexture",
        8,
        8,
        2,
        0,
        D3DFMT_DXT5,
        D3DPOOL_DEFAULT,
        out
      )
    ).toBe(S_OK)
    const tex = mem.u32(out)
    const descPtr = alloc.alloc(32)
    expect(
      shim.invokeMethod("IDirect3DTexture9", tex, "GetLevelDesc", 1, descPtr)
    ).toBe(S_OK)
    expect(readSurfaceDesc(mem, descPtr)).toMatchObject({
      width: 4,
      height: 4,
      format: D3DFMT_DXT5,
    })
    const lr = alloc.alloc(8)
    const rect = alloc.alloc(16)
    writeRect(mem, rect, { x1: 0, y1: 0, x2: 4, y2: 4 })
    expect(
      shim.invokeMethod("IDirect3DTexture9", tex, "LockRect", 0, lr, rect, 0)
    ).toBe(S_OK)
    expect(readLockedRect(mem, lr).pitch).toBe(32)
    expect(shim.invokeMethod("IDirect3DTexture9", tex, "UnlockRect", 0)).toBe(
      S_OK
    )
    expect(
      shim.invokeMethod("IDirect3DDevice9", dev, "SetTexture", 0, tex)
    ).toBe(S_OK)

    // VB + IB + VDecl + VS/PS + constants
    expect(
      shim.invokeMethod(
        "IDirect3DDevice9",
        dev,
        "CreateVertexBuffer",
        64,
        0,
        0,
        0,
        out
      )
    ).toBe(S_OK)
    const vb = mem.u32(out)
    expect(
      shim.invokeMethod("IDirect3DVertexBuffer9", vb, "Lock", 0, 64, out, 0)
    ).toBe(S_OK)
    expect(shim.invokeMethod("IDirect3DVertexBuffer9", vb, "Unlock")).toBe(S_OK)
    expect(
      shim.invokeMethod(
        "IDirect3DDevice9",
        dev,
        "SetStreamSource",
        0,
        vb,
        0,
        16
      )
    ).toBe(S_OK)

    expect(
      shim.invokeMethod(
        "IDirect3DDevice9",
        dev,
        "CreateIndexBuffer",
        12,
        0,
        D3DFMT_INDEX16,
        0,
        out
      )
    ).toBe(S_OK)
    const ib = mem.u32(out)
    expect(
      shim.invokeMethod("IDirect3DIndexBuffer9", ib, "Lock", 0, 12, out, 0)
    ).toBe(S_OK)
    const ibPtr = mem.u32(out)
    for (let i = 0; i < 4; i += 1) {
      mem.setU16(ibPtr + i * 2, i)
    }
    expect(shim.invokeMethod("IDirect3DIndexBuffer9", ib, "Unlock")).toBe(S_OK)
    expect(
      shim.invokeMethod("IDirect3DDevice9", dev, "SetIndices", ib, 0)
    ).toBe(S_OK)

    const els = alloc.alloc(16)
    writeVertexElement9(mem, els, {
      stream: 0,
      offset: 0,
      type: D3DDECLTYPE_FLOAT2,
      method: 0,
      usage: 0,
      usageIndex: 0,
    })
    writeVertexElement9(mem, els + 8, {
      stream: 0xff,
      offset: 0,
      type: 16,
      method: 0,
      usage: 0,
      usageIndex: 0,
    })
    expect(readVertexElements(mem, els)).toHaveLength(1)
    expect(
      shim.invokeMethod(
        "IDirect3DDevice9",
        dev,
        "CreateVertexDeclaration",
        els,
        out
      )
    ).toBe(S_OK)
    expect(
      shim.invokeMethod(
        "IDirect3DDevice9",
        dev,
        "SetVertexDeclaration",
        mem.u32(out)
      )
    ).toBe(S_OK)

    const vsPtr = alloc.alloc(8)
    const psPtr = alloc.alloc(8)
    mem.writeBytes(vsPtr, vsBytes)
    mem.writeBytes(psPtr, psBytes)
    expect(
      shim.invokeMethod(
        "IDirect3DDevice9",
        dev,
        "CreateVertexShader",
        vsPtr,
        out
      )
    ).toBe(S_OK)
    expect(
      shim.invokeMethod(
        "IDirect3DDevice9",
        dev,
        "SetVertexShader",
        mem.u32(out)
      )
    ).toBe(S_OK)
    expect(
      shim.invokeMethod(
        "IDirect3DDevice9",
        dev,
        "CreatePixelShader",
        psPtr,
        out
      )
    ).toBe(S_OK)
    expect(
      shim.invokeMethod("IDirect3DDevice9", dev, "SetPixelShader", mem.u32(out))
    ).toBe(S_OK)
    const cPtr = alloc.alloc(16)
    expect(
      shim.invokeMethod(
        "IDirect3DDevice9",
        dev,
        "SetPixelShaderConstantF",
        0,
        cPtr,
        1
      )
    ).toBe(S_OK)

    // RT + Depth + Stencil + Scissor + Clear + Indexed + FAN + UP + Present + Query
    expect(
      shim.invokeMethod(
        "IDirect3DDevice9",
        dev,
        "CreateRenderTarget",
        64,
        64,
        D3DFMT_A8R8G8B8,
        0,
        0,
        0,
        out
      )
    ).toBe(S_OK)
    expect(
      shim.invokeMethod(
        "IDirect3DDevice9",
        dev,
        "SetRenderTarget",
        0,
        mem.u32(out)
      )
    ).toBe(S_OK)
    expect(
      shim.invokeMethod(
        "IDirect3DDevice9",
        dev,
        "CreateDepthStencilSurface",
        64,
        64,
        D3DFMT_D24S8,
        0,
        0,
        0,
        out
      )
    ).toBe(S_OK)
    expect(
      shim.invokeMethod(
        "IDirect3DDevice9",
        dev,
        "SetDepthStencilSurface",
        mem.u32(out)
      )
    ).toBe(S_OK)
    expect(
      shim.invokeMethod("IDirect3DDevice9", dev, "SetRenderState", 52, 1)
    ).toBe(S_OK)
    expect(
      shim.invokeMethod("IDirect3DDevice9", dev, "SetRenderState", 57, 7)
    ).toBe(S_OK)
    expect(
      shim.invokeMethod("IDirect3DDevice9", dev, "SetRenderState", 174, 1)
    ).toBe(S_OK)
    const vp = alloc.alloc(24)
    writeViewport(mem, vp, {
      x: 0,
      y: 0,
      width: 64,
      height: 64,
      minZ: 0,
      maxZ: 1,
    })
    expect(shim.invokeMethod("IDirect3DDevice9", dev, "SetViewport", vp)).toBe(
      S_OK
    )
    expect(
      shim.invokeMethod(
        "IDirect3DDevice9",
        dev,
        "Clear",
        0,
        0,
        D3DCLEAR_TARGET | D3DCLEAR_ZBUFFER | D3DCLEAR_STENCIL,
        0xff_10_20_30,
        0x3f_80_00_00,
        7
      )
    ).toBe(S_OK)
    expect(
      shim.invokeMethod(
        "IDirect3DDevice9",
        dev,
        "DrawIndexedPrimitive",
        D3DPRIM_TRIANGLELIST,
        0,
        0,
        3,
        0,
        1
      )
    ).toBe(S_OK)
    expect(
      shim.invokeMethod(
        "IDirect3DDevice9",
        dev,
        "DrawIndexedPrimitive",
        D3DPRIM_TRIANGLEFAN,
        0,
        0,
        4,
        0,
        2
      )
    ).toBe(S_OK)
    const upVerts = alloc.alloc(48)
    expect(
      shim.invokeMethod(
        "IDirect3DDevice9",
        dev,
        "DrawPrimitiveUP",
        D3DPRIM_TRIANGLELIST,
        1,
        upVerts,
        16
      )
    ).toBe(S_OK)
    expect(
      shim.invokeMethod("IDirect3DDevice9", dev, "Present", 0, 0, 0, 0)
    ).toBe(S_OK)

    const cmds = drain(gpu)
    const ops = cmds.map((c) => c.opcode)
    expect(ops).toContain(GPU_OP_WRITE_TEXTURE)
    expect(ops).toContain(GPU_OP_WRITE_BUFFER)
    expect(ops).toContain(GPU_OP_CREATE_SHADER_MODULE)
    expect(ops).toContain(GPU_OP_CREATE_SAMPLER)
    expect(ops).toContain(GPU_OP_CREATE_BIND_GROUP)
    expect(ops).toContain(GPU_OP_CLEAR)
    expect(ops).toContain(GPU_OP_PRESENT)
    const pipeCmd = cmds.find((c) => c.opcode === GPU_OP_CREATE_RENDER_PIPELINE)
    expect(pipeCmd?.c).toBe(GPU_SPACE_ARENA)
    const pipe = pipeCmd
      ? decodeArena<GpuRenderPipelineDesc>(gpu, pipeCmd)
      : null
    expect(pipe?.depthStencil?.format).toBe("depth24plus-stencil8")
    const draws = cmds.filter((c) => c.opcode === GPU_OP_DRAW_PRIMITIVES)
    expect(draws).toHaveLength(3)
    const fanDraw = draws[1]
      ? decodeArena<GpuDrawPrimitivesDesc>(gpu, draws[1])
      : null
    expect(fanDraw?.draw).toMatchObject({ kind: "indexed", indexCount: 6 })
    expect(fanDraw?.stencilReference).toBe(7)

    // Pipeline/sampler helper edge checks & query + cleanup
    expect(depthCompareOf(4)).toBe("less-equal")
    expect(
      buildSamplerDescriptor(
        new Map([
          [5, 2],
          [6, 2],
          [7, 0],
          [9, 2],
          [10, 8],
        ])
      ).descriptor
    ).toMatchObject({ lodMinClamp: 2, lodMaxClamp: 2, maxAnisotropy: 8 })
    const bgs = buildBindGroupRequests({
      pipelineHandle: 1,
      program: {
        vertex: { wgsl: "", constants: { group: 0, floatBinding: 0 } },
        fragment: { wgsl: "" },
      },
      constantBuffers: {
        vsFloat: 10,
        vsBool: 11,
        vsInt: 12,
        psFloat: 13,
        psBool: 14,
        psInt: 15,
      },
      constantBufferSizes: { vsFloat: 256 },
      resolveSamplerHandle: () => 2,
      resolveTextureHandle: () => null,
      fallbackTextureHandle: 3,
    })
    expect(bgs[0]?.descriptor.entries[0]).toMatchObject({
      binding: 0,
      handle: 10,
      size: 256,
    })
    expect(
      buildPipelineDescriptor({
        topology: "triangle-list",
        program: { vertex: { wgsl: "" }, fragment: { wgsl: "" } },
        vertexModuleHandle: 1,
        fragmentModuleHandle: 2,
        vertexEntryPoint: "vs",
        fragmentEntryPoint: "fs",
        elements: [],
        streams: new Map(),
        renderStates: new Map([[7, 0]]),
      }).descriptor.depthStencil
    ).toBeUndefined()

    expect(
      shim.invokeMethod("IDirect3DDevice9", dev, "CreateQuery", 8, out)
    ).toBe(S_OK)
    const q = mem.u32(out)
    expect(shim.invokeMethod("IDirect3DQuery9", q, "Issue", 1)).toBe(S_OK)
    expect(shim.invokeMethod("IDirect3DQuery9", q, "GetData", out, 4, 1)).toBe(
      S_OK
    )
    expect(mem.u32(out)).toBe(1)
    expect(
      shim.invokeMethod("IDirect3DDevice9", dev, "SetRenderTarget", 9, 0)
    ).toBe(D3DERR_INVALIDCALL)
    expect(shim.invokeCom(dev, 2)).toBe(0)
    expect(drain(gpu).some((c) => c.opcode === GPU_OP_DESTROY_RESOURCE)).toBe(
      true
    )
  })
})
