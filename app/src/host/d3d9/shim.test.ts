import { describe, expect, it } from "vitest"
import { createGpuCommandBuffer } from "../../shared/gpu-command.ts"
import { WasmMemory, createBumpAllocator } from "../sdl/memory.ts"
import { D3DDEVTYPE_HAL, S_OK } from "./constants.ts"
import { D3D9Shim } from "./shim.ts"
import {
  D3DPRESENT_PARAMETERS_BYTES,
  DEFAULT_PRESENT_PARAMETERS,
  writePresentParameters,
} from "./structs.ts"

type Method = Parameters<D3D9Shim["invokeMethod"]>[2]
function call(
  shim: D3D9Shim,
  device: number,
  method: Method,
  ...args: Array<number>
): number {
  return shim.invokeMethod("IDirect3DDevice9", device, method, ...args)
}

describe("D3D9Shim", () => {
  it("creates a device, clears, presents and rejects invalid targets", () => {
    const memory = new WasmMemory(new WebAssembly.Memory({ initial: 8 }))
    const allocator = createBumpAllocator(memory, 0x10_00, 0x4_00_00)
    const gpu = createGpuCommandBuffer()
    const shim = new D3D9Shim({ memory, allocator, gpuCommands: gpu })
    const out = allocator.alloc(4)
    const pp = allocator.alloc(D3DPRESENT_PARAMETERS_BYTES)
    writePresentParameters(memory, pp, DEFAULT_PRESENT_PARAMETERS)
    expect(
      shim.invokeMethod(
        "IDirect3D9",
        shim.direct3DCreate9(),
        "CreateDevice",
        0,
        D3DDEVTYPE_HAL,
        0,
        0,
        pp,
        out
      )
    ).toBe(S_OK)
    const device = memory.u32(out)
    expect(call(shim, device, "Clear", 0, 0, 1, 0xff_11_22_33, 0, 0)).toBe(S_OK)
    expect(call(shim, device, "Present", 0, 0, 0, 0)).toBe(S_OK)
    expect(call(shim, device, "SetRenderTarget", 9, 0)).not.toBe(S_OK)
  })
})
