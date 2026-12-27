import { describe, expect, it } from "vitest"
import {
  GPU_OP_CLEAR,
  GPU_OP_DRAW_PRIMITIVES,
  GPU_OP_PRESENT,
  GPU_SPACE_ARENA,
  GpuCommandRecorder,
  GpuCommandRingConsumer,
  createGpuCommandBuffer,
} from "../../shared/gpu-command.ts"
import { WasmMemory, createBumpAllocator } from "../sdl/memory.ts"
import {
  D3DDEVTYPE_HAL,
  D3DFMT_A8R8G8B8,
  D3DPRIM_TRIANGLELIST,
  S_OK,
} from "./constants.ts"
import { GpuPayloadArena } from "./payload-arena.ts"
import { D3D9ShaderLibrary, shaderKeyOf } from "./shader.ts"
import {
  D3D9SharedState,
  D3D9_SHARED_HDR_MAGIC,
  D3D9_SHARED_MAGIC,
  createD3D9SharedBuffer,
} from "./shared.ts"
import { D3D9Shim } from "./shim.ts"
import {
  D3DPRESENT_PARAMETERS_BYTES,
  DEFAULT_PRESENT_PARAMETERS,
  writePresentParameters,
} from "./structs.ts"

describe("D3D9SharedState, GpuPayloadArena & cross-shim adoption", () => {
  it("validates shared buffer, handles, arena reclaim & shader/surface registries", () => {
    const sab = createD3D9SharedBuffer()
    const st = new D3D9SharedState(sab)
    expect(st.header[D3D9_SHARED_HDR_MAGIC] >>> 0).toBe(D3D9_SHARED_MAGIC)
    const h = st.allocHandle()
    st.initHandle(h, {
      interfaceName: "IDirect3DTexture9",
      wasmPtr: 0x10_00,
      payload: "ok",
    })
    expect(st.readHandle(h)?.payload).toBe("ok")
    expect(st.addRefHandle(h)).toBe(2)
    expect(st.releaseHandle(h)).toBe(1)
    expect(st.releaseHandle(h)).toBe(0)
    expect(st.readHandle(h)).toBeNull()

    st.registerShaderSource("vertex", "k1", { wgsl: "@vertex fn main() {}" })
    expect(st.findShaderSource("vertex", "k1")?.wgsl).toContain("main")
    st.registerTextureSurface(9, 0, 0x20_00)
    expect(st.lookupTextureSurface(9, 0)).toBe(0x20_00)
    st.clearTextureSurfaces(9)
    expect(st.lookupTextureSurface(9, 0)).toBeNull()

    // GpuPayloadArena reclaim without dropping unpushed tail
    const gpu = createGpuCommandBuffer()
    const rec = new GpuCommandRecorder(gpu)
    const cons = new GpuCommandRingConsumer(gpu)
    const arena = new GpuPayloadArena(rec, st)
    const a1 = arena.write(new Uint8Array(32).fill(1))
    rec.recordWriteBuffer(1, 0, a1.offset, a1.length, GPU_SPACE_ARENA)
    const a2 = arena.reserve(32)
    expect(a2.offset).toBe(32)
    cons.drain(() => {})
    arena.reclaim()
    expect(arena.reserve(16).offset).toBe(0)
  })

  it("adopts device, shaders & state across shims A and B", () => {
    const mem = new WasmMemory(
      new WebAssembly.Memory({ initial: 8, maximum: 8, shared: true })
    )
    const alloc = createBumpAllocator(mem, 0x10_00, 0x4_00_00)
    const gpu = createGpuCommandBuffer()
    const sab = createD3D9SharedBuffer()
    const lib = new D3D9ShaderLibrary()
    const vs = new Uint8Array(
      new Uint32Array([0xff_fe_02_00, 0x00_00_ff_ff]).buffer
    )
    const ps = new Uint8Array(
      new Uint32Array([0xff_ff_02_00, 0x00_00_ff_ff]).buffer
    )
    lib.registerVertexShader(shaderKeyOf(vs), {
      wgsl: "@vertex fn main() {}",
      entryPoint: "main",
    })
    lib.registerPixelShader(shaderKeyOf(ps), {
      wgsl: "@fragment fn main() {}",
      entryPoint: "main",
    })

    const shimA = new D3D9Shim({
      memory: mem,
      allocator: alloc,
      gpuCommands: gpu,
      sharedState: new D3D9SharedState(sab),
      shaderLibrary: lib,
    })
    const shimB = new D3D9Shim({
      memory: mem,
      allocator: alloc,
      gpuCommands: gpu,
      sharedState: new D3D9SharedState(sab),
    })

    const d3d = shimA.direct3DCreate9()
    const pp = alloc.alloc(D3DPRESENT_PARAMETERS_BYTES)
    writePresentParameters(mem, pp, {
      ...DEFAULT_PRESENT_PARAMETERS,
      backBufferFormat: D3DFMT_A8R8G8B8,
    })
    const out = alloc.alloc(4)
    expect(
      shimA.invokeMethod(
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

    const vsPtr = alloc.alloc(8)
    const psPtr = alloc.alloc(8)
    mem.writeBytes(vsPtr, vs)
    mem.writeBytes(psPtr, ps)
    expect(
      shimA.invokeMethod(
        "IDirect3DDevice9",
        dev,
        "CreateVertexShader",
        vsPtr,
        out
      )
    ).toBe(S_OK)
    expect(
      shimA.invokeMethod(
        "IDirect3DDevice9",
        dev,
        "SetVertexShader",
        mem.u32(out)
      )
    ).toBe(S_OK)
    expect(
      shimA.invokeMethod(
        "IDirect3DDevice9",
        dev,
        "CreatePixelShader",
        psPtr,
        out
      )
    ).toBe(S_OK)
    expect(
      shimA.invokeMethod(
        "IDirect3DDevice9",
        dev,
        "SetPixelShader",
        mem.u32(out)
      )
    ).toBe(S_OK)

    expect(
      shimB.invokeMethod(
        "IDirect3DDevice9",
        dev,
        "Clear",
        0,
        0,
        1,
        0xff_11_22_33,
        0,
        0
      )
    ).toBe(S_OK)
    expect(
      shimB.invokeMethod(
        "IDirect3DDevice9",
        dev,
        "DrawPrimitive",
        D3DPRIM_TRIANGLELIST,
        0,
        1
      )
    ).toBe(S_OK)
    expect(
      shimB.invokeMethod("IDirect3DDevice9", dev, "Present", 0, 0, 0, 0)
    ).toBe(S_OK)
    expect(shimB.stubCallCount()).toBe(0)
    expect(shimB.sharedState?.presentedFrames).toBe(1)
    const ops: Array<number> = []
    new GpuCommandRingConsumer(gpu).drain((d) => ops.push(d.opcode))
    expect(ops).toContain(GPU_OP_CLEAR)
    expect(ops).toContain(GPU_OP_DRAW_PRIMITIVES)
    expect(ops).toContain(GPU_OP_PRESENT)
  })
})
