import { describe, expect, it } from "vitest"
import {
  GPU_COMMAND_DATA_BYTES,
  GPU_OP_CLEAR,
  GPU_OP_CREATE_TEXTURE,
  GPU_OP_DESTROY_RESOURCE,
  GPU_OP_PRESENT,
  GpuCommandRingConsumer,
  createGpuCommandBuffer,
} from "../../shared/gpu-command.ts"
import type { GpuCommandDescriptor } from "../../shared/gpu-command.ts"
import { WasmMemory, createBumpAllocator } from "../sdl/memory.ts"
import {
  D3DCLEAR_TARGET,
  D3DCULL_NONE,
  D3DDEVTYPE_HAL,
  D3DFMT_A8R8G8B8,
  D3DPOOL_DEFAULT,
  D3DRS_CULLMODE,
  S_OK,
} from "./constants.ts"
import { D3D9_SLOTS } from "./interfaces.ts"
import { packD3DColorToGpuRgba } from "./formats.ts"
import { D3D9ShaderLibrary, shaderKeyOf } from "./shader.ts"
import {
  D3D9_SHARED_BYTES,
  D3D9_SHARED_HEAP_BYTES,
  D3D9_SHARED_HDR_MAGIC,
  D3D9_SHARED_HDR_VERSION,
  D3D9_SHARED_MAGIC,
  D3D9_SHARED_VERSION,
  D3D9SharedState,
  createD3D9SharedBuffer,
} from "./shared.ts"
import { D3D9Shim } from "./shim.ts"
import { D3DPRESENT_PARAMETERS_BYTES, writePresentParameters } from "./structs.ts"

describe("D3D9SharedState", () => {
  it("validates shared buffer size, magic and version", () => {
    const buffer = createD3D9SharedBuffer()
    expect(buffer.byteLength).toBe(D3D9_SHARED_BYTES)
    const header = new Int32Array(buffer, 0, 8)
    expect(header[D3D9_SHARED_HDR_MAGIC] >>> 0).toBe(D3D9_SHARED_MAGIC)
    expect(header[D3D9_SHARED_HDR_VERSION]).toBe(D3D9_SHARED_VERSION)
    expect(() => new D3D9SharedState(buffer)).not.toThrow()
    expect(() => new D3D9SharedState(new SharedArrayBuffer(128))).toThrow(/too small/)

    const wrongVersion = createD3D9SharedBuffer()
    new Int32Array(wrongVersion)[D3D9_SHARED_HDR_VERSION] = D3D9_SHARED_VERSION + 1
    expect(() => new D3D9SharedState(wrongVersion)).toThrow(/magic\/version/)

    const wrongMagic = createD3D9SharedBuffer()
    new Int32Array(wrongMagic)[D3D9_SHARED_HDR_MAGIC] = 0x12_34_56_78
    expect(() => new D3D9SharedState(wrongMagic)).toThrow(/magic\/version/)
  })

  it("allocates handles atomically across two state views", () => {
    const buffer = createD3D9SharedBuffer()
    const first = new D3D9SharedState(buffer)
    const second = new D3D9SharedState(buffer)
    const handles = new Set<number>()
    for (let index = 0; index < 64; index += 1) {
      handles.add(first.allocHandle())
      handles.add(second.allocHandle())
    }
    expect(handles.size).toBe(128)
    expect([...handles].sort((a, b) => a - b)).toEqual(
      Array.from({ length: 128 }, (_, index) => index + 1)
    )
    expect(first.nextFrameId()).toBe(1)
    expect(second.nextFrameId()).toBe(2)
    expect(first.recordFramePresented(2)).toBeUndefined()
    expect(second.presentedFrames).toBe(1)
    expect(second.lastFrameId).toBe(2)
  })

  it("round-trips handle metadata and shared refcounts", () => {
    const buffer = createD3D9SharedBuffer()
    const writer = new D3D9SharedState(buffer)
    const reader = new D3D9SharedState(buffer)
    const handle = writer.allocHandle()
    writer.initHandle(handle, {
      interfaceName: "IDirect3DTexture9",
      resourceType: 3,
      devicePtr: 0x10_00,
      deviceHandle: 9,
      width: 64,
      height: 32,
      levels: 4,
      format: D3DFMT_A8R8G8B8,
      usage: 0,
      pool: D3DPOOL_DEFAULT,
      priority: 2,
      shadow: 0x20_00,
      shadowSize: 128,
      lockActive: 1,
      lockX: 4,
      lockY: 8,
      lockWidth: 16,
      lockHeight: 16,
      lockPitch: 256,
      lockFlags: 1,
      bytecodePtr: 12,
      bytecodeLen: 34,
      vertexElementPtr: 56,
      vertexElementCount: 3,
      queryType: 9,
      queryIssueCount: 2,
      queryBeginCount: 1,
      keyPtr: 78,
      keyLen: 64,
      sourcePtr: 100,
      sourceLen: 200,
      shaderStage: 1,
      presentWidth: 640,
      presentHeight: 480,
      presentFormat: 21,
      presentCount: 2,
      presentWindowed: 1,
      refCount: 2,
    })
    const metadata = reader.readHandle(handle)
    expect(metadata).not.toBeNull()
    expect(metadata).toMatchObject({
      interfaceName: "IDirect3DTexture9",
      active: true,
      refCount: 2,
      gpuHandle: handle,
      resourceType: 3,
      devicePtr: 0x10_00,
      deviceHandle: 9,
      width: 64,
      height: 32,
      levels: 4,
      format: 21,
      priority: 2,
      shadow: 0x20_00,
      shadowSize: 128,
      lockActive: 1,
      lockX: 4,
      lockWidth: 16,
      lockPitch: 256,
      bytecodePtr: 12,
      bytecodeLen: 34,
      vertexElementPtr: 56,
      vertexElementCount: 3,
      queryType: 9,
      queryIssueCount: 2,
      queryBeginCount: 1,
      keyPtr: 78,
      keyLen: 64,
      sourcePtr: 100,
      sourceLen: 200,
      shaderStage: 1,
      presentWidth: 640,
      presentHeight: 480,
      presentFormat: 21,
      presentCount: 2,
      presentWindowed: 1,
    })
    reader.updateHandle(handle, { width: 128, lockActive: 0, lockWidth: 0 })
    expect(writer.readHandle(handle)?.width).toBe(128)
    expect(writer.readHandle(handle)?.lockActive).toBe(0)
    expect(writer.addRefHandle(handle)).toBe(3)
    expect(reader.releaseHandle(handle)).toBe(2)
    expect(writer.releaseHandle(handle)).toBe(1)
    expect(reader.releaseHandle(handle)).toBe(0)
    expect(writer.readHandle(handle)).toBeNull()
    expect(writer.addRefHandle(handle)).toBe(0)
    writer.clearHandle(handle)
  })

  it("shares arena reservations, reclamation, and bounded overflow errors", () => {
    const buffer = createD3D9SharedBuffer()
    const first = new D3D9SharedState(buffer)
    const second = new D3D9SharedState(buffer)

    const a = first.reserveArena(32, 0, 0, 0)
    expect(a).toEqual({ offset: 0, length: 32 })
    const b = second.reserveArena(32, 1, 0, 0)
    expect(b).toEqual({ offset: 32, length: 32 })
    // The first producer's allocation is now consumed; the second stays live.
    first.reclaimArena(1, 2)
    expect(first.arenaPendingCount).toBe(1)
    expect(first.arenaFreeBlockCount).toBe(1)
    const reused = second.reserveArena(16, 1, 1, 2)
    expect(reused).toEqual({ offset: 0, length: 16 })
    expect(first.arenaTop).toBe(64)
    // Fully drained ring + no pending allocations resets the bump pointer.
    first.reclaimArena(2, 2)
    expect(first.arenaTop).toBe(0)
    expect(first.arenaFreeBlockCount).toBe(0)
    expect(first.arenaPendingCount).toBe(0)

    const huge = new D3D9SharedState(createD3D9SharedBuffer())
    expect(huge.reserveArena(GPU_COMMAND_DATA_BYTES, 0, 0, 0)).toEqual({
      offset: 0,
      length: GPU_COMMAND_DATA_BYTES,
    })
    expect(() => huge.reserveArena(1, 0, 0, 0)).toThrow(/exhausted/)

    const pendingOverflow = new D3D9SharedState(createD3D9SharedBuffer())
    for (let index = 0; index < 4096; index += 1) {
      pendingOverflow.reserveArena(1, index, 0, 0)
    }
    expect(pendingOverflow.arenaPendingCount).toBe(4096)
    expect(() => pendingOverflow.reserveArena(1, 4096, 0, 0)).toThrow(
      /pending allocation table overflow/
    )
  })

  it("shares shader source registry data and heap allocations", () => {
    const buffer = createD3D9SharedBuffer()
    const first = new D3D9SharedState(buffer)
    const second = new D3D9SharedState(buffer)
    const source = {
      wgsl: "@vertex fn vs_main() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }",
      entryPoint: "vs_main",
      label: "shared-vs",
    }
    const registration = first.registerShaderSource("vertex", "key-alpha", source)
    expect(registration.keyLen).toBeGreaterThan(0)
    expect(registration.sourceLen).toBeGreaterThan(0)
    expect(second.findShaderSource("vertex", "key-alpha")).toEqual(source)
    expect(second.findShaderSource("pixel", "key-alpha")).toBeNull()
    expect(second.findShaderSource("vertex", "missing")).toBeNull()
    expect(first.shaderRegistryCount).toBe(1)
    // Re-registering returns the same allocation.
    const again = second.registerShaderSource("vertex", "key-alpha", source)
    expect(again).toEqual(registration)
    expect(first.shaderRegistryCount).toBe(1)
    expect(second.readSharedString(registration.keyPtr, registration.keyLen)).toBe("key-alpha")

    const heap = new D3D9SharedState(createD3D9SharedBuffer())
    expect(() => heap.allocSharedBytes(new Uint8Array(D3D9_SHARED_HEAP_BYTES + 1))).toThrow(
      /heap exhausted/
    )
  })

  it("maps texture levels to surfaces across shared views", () => {
    const buffer = createD3D9SharedBuffer()
    const first = new D3D9SharedState(buffer)
    const second = new D3D9SharedState(buffer)
    first.registerTextureSurface(42, 0, 0x11_11)
    first.registerTextureSurface(42, 1, 0x22_22)
    expect(second.lookupTextureSurface(42, 0)).toBe(0x11_11)
    expect(second.lookupTextureSurface(42, 1)).toBe(0x22_22)
    expect(second.lookupTextureSurface(42, 2)).toBeNull()
    first.registerTextureSurface(42, 0, 0x33_33)
    expect(second.lookupTextureSurface(42, 0)).toBe(0x33_33)
    second.clearTextureSurfaces(42)
    expect(first.lookupTextureSurface(42, 0)).toBeNull()
    expect(first.lookupTextureSurface(42, 1)).toBeNull()
  })
})

function drainCommands(buffer: SharedArrayBuffer): Array<GpuCommandDescriptor> {
  const consumer = new GpuCommandRingConsumer(buffer)
  const commands: Array<GpuCommandDescriptor> = []
  consumer.drain((descriptor) => {
    commands.push({ ...descriptor })
  })
  return commands
}

function createSharedShimPair() {
  const memory = new WasmMemory(new WebAssembly.Memory({ initial: 64 }))
  const allocator = createBumpAllocator(memory, 4096, 2_000_000)
  const gpuCommands = createGpuCommandBuffer()
  const sharedBuffer = createD3D9SharedBuffer()
  const sharedA = new D3D9SharedState(sharedBuffer)
  const sharedB = new D3D9SharedState(sharedBuffer)
  const libraryA = new D3D9ShaderLibrary()
  const libraryB = new D3D9ShaderLibrary()
  const shimA = new D3D9Shim({
    memory,
    allocator,
    gpuCommands,
    sharedState: sharedA,
    shaderLibrary: libraryA,
    width: 320,
    height: 240,
  })
  const shimB = new D3D9Shim({
    memory,
    allocator,
    gpuCommands,
    sharedState: sharedB,
    shaderLibrary: libraryB,
    width: 320,
    height: 240,
  })
  return {
    memory,
    allocator,
    gpuCommands,
    sharedBuffer,
    sharedA,
    sharedB,
    libraryA,
    libraryB,
    shimA,
    shimB,
  }
}

function setupDeviceOn(
  context: ReturnType<typeof createSharedShimPair>,
  shim: D3D9Shim
): { d3d9: number; device: number } {
  const d3d9 = shim.direct3DCreate9(32)
  const presentPtr = context.allocator.alloc(D3DPRESENT_PARAMETERS_BYTES)
  writePresentParameters(context.memory, presentPtr, {
    backBufferWidth: 320,
    backBufferHeight: 240,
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
  expect(
    shim.invokeMethod(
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
  ).toBe(S_OK)
  const device = context.memory.u32(outDevice)
  expect(device).not.toBe(0)
  drainCommands(context.gpuCommands)
  return { d3d9, device }
}

function callExternal(
  context: ReturnType<typeof createSharedShimPair>,
  shim: D3D9Shim,
  thisPtr: number,
  slot: number,
  args: ReadonlyArray<number>
): number {
  const esp = context.allocator.alloc(128)
  const vtable = context.memory.u32(thisPtr)
  const target = context.memory.u32(vtable + slot * 4)
  context.memory.setU32(esp, 0x00_c0_ff_ee)
  context.memory.setU32(esp + 4, target)
  context.memory.setU32(esp + 8, thisPtr)
  for (let index = 0; index < args.length; index += 1) {
    context.memory.setU32(esp + 12 + index * 4, args[index] ?? 0)
  }
  const hostImports = shim.toCdeclHostImports()
  return hostImports.__p2w_external_call?.(esp) ?? -1
}

function vsBytecode(): Uint8Array {
  return new Uint8Array(new Uint32Array([0xff_fe_02_00, 0x00_00_ff_ff]).buffer)
}

describe("D3D9Shim shared state adoption", () => {
  it("adopts A's device in a fresh shim B for Clear/Present and refcounts", () => {
    const context = createSharedShimPair()
    const { device } = setupDeviceOn(context, context.shimA)
    const deviceHandle = context.shimA.om.lookup(device)?.handle ?? 0
    expect(deviceHandle).not.toBe(0)
    const deviceMeta = context.sharedB.readHandle(deviceHandle)
    expect(deviceMeta).toMatchObject({
      interfaceName: "IDirect3DDevice9",
      active: true,
      presentWidth: 320,
      presentHeight: 240,
      presentFormat: D3DFMT_A8R8G8B8,
      presentWindowed: 1,
    })
    expect(deviceMeta?.swapChainPtr).not.toBe(0)
    expect(deviceMeta?.backBufferPtr).not.toBe(0)

    const outTexture = context.allocator.alloc(4)
    expect(
      context.shimA.invokeMethod(
        "IDirect3DDevice9",
        device,
        "CreateTexture",
        8,
        8,
        1,
        0,
        D3DFMT_A8R8G8B8,
        D3DPOOL_DEFAULT,
        outTexture,
        0
      )
    ).toBe(S_OK)
    const texture = context.memory.u32(outTexture)
    const textureHandle = context.shimA.om.lookup(texture)?.handle ?? 0
    expect(textureHandle).not.toBe(0)
    expect(context.sharedB.readHandle(textureHandle)).toMatchObject({
      interfaceName: "IDirect3DTexture9",
      width: 8,
      height: 8,
      levels: 1,
      format: D3DFMT_A8R8G8B8,
    })

    const outBuffer = context.allocator.alloc(4)
    expect(
      context.shimA.invokeMethod(
        "IDirect3DDevice9",
        device,
        "CreateVertexBuffer",
        64,
        0,
        0,
        D3DPOOL_DEFAULT,
        outBuffer,
        0
      )
    ).toBe(S_OK)
    const vertexBuffer = context.memory.u32(outBuffer)
    const vertexBufferHandle = context.shimA.om.lookup(vertexBuffer)?.handle ?? 0
    expect(vertexBufferHandle).not.toBe(0)
    expect(new Set([deviceHandle, textureHandle, vertexBufferHandle]).size).toBe(3)
    expect(context.sharedB.readHandle(vertexBufferHandle)).toMatchObject({
      interfaceName: "IDirect3DVertexBuffer9",
      size: 64,
      shadowSize: 0,
    })
    drainCommands(context.gpuCommands)

    // Shim B has empty local maps; external calls adopt A's device from shared metadata.
    expect(context.shimB.om.allObjects()).toHaveLength(0)
    expect(
      context.shimB.invokeMethod(
        "IDirect3DDevice9",
        device,
        "SetRenderState",
        D3DRS_CULLMODE,
        D3DCULL_NONE
      )
    ).toBe(S_OK)
    expect(context.shimB.om.lookup(device)?.interfaceName).toBe("IDirect3DDevice9")

    const outSwapChain = context.allocator.alloc(4)
    expect(
      context.shimB.invokeMethod("IDirect3DDevice9", device, "GetSwapChain", 0, outSwapChain)
    ).toBe(S_OK)
    expect(context.memory.u32(outSwapChain)).toBe(deviceMeta?.swapChainPtr)
    const outBackBuffer = context.allocator.alloc(4)
    expect(
      context.shimB.invokeMethod(
        "IDirect3DDevice9",
        device,
        "GetBackBuffer",
        0,
        0,
        0,
        outBackBuffer
      )
    ).toBe(S_OK)
    expect(context.memory.u32(outBackBuffer)).toBe(deviceMeta?.backBufferPtr)

    const clearColor = 0xff_00_ff_00
    expect(
      callExternal(context, context.shimB, device, D3D9_SLOTS.IDirect3DDevice9.Clear, [
        0,
        0,
        D3DCLEAR_TARGET,
        clearColor,
        0,
        0,
      ])
    ).toBe(S_OK)
    expect(
      callExternal(
        context,
        context.shimB,
        device,
        D3D9_SLOTS.IDirect3DDevice9.Present,
        [0, 0, 0, 0]
      )
    ).toBe(S_OK)
    expect(context.shimA.invokeMethod("IDirect3DDevice9", device, "Present", 0, 0, 0, 0)).toBe(S_OK)

    const commands = drainCommands(context.gpuCommands)
    expect(commands.map((command) => command.opcode)).toEqual([
      GPU_OP_CLEAR,
      GPU_OP_PRESENT,
      GPU_OP_PRESENT,
    ])
    expect(commands[0]?.a).toBe(packD3DColorToGpuRgba(clearColor))
    expect(commands[1]?.a).toBe(1)
    expect(commands[2]?.a).toBe(2)
    expect(context.sharedB.lastFrameId).toBe(2)
    expect(context.sharedB.presentedFrames).toBe(2)

    // Refcount updates are shared across adoption; Release in B destroys the
    // texture globally, and A notices the cleared handle table entry.
    expect(context.shimB.invokeCom(texture, 1)).toBe(2)
    expect(context.shimA.invokeCom(texture, 2)).toBe(1)
    expect(context.sharedB.readHandle(textureHandle)?.refCount).toBe(1)
    expect(context.shimA.om.lookup(texture)).toBeDefined()
    expect(context.shimB.invokeCom(texture, 2)).toBe(0)
    expect(context.sharedA.readHandle(textureHandle)).toBeNull()
    expect(context.shimA.om.lookup(texture)).toBeUndefined()
    const destroyCommands = drainCommands(context.gpuCommands)
    expect(
      destroyCommands.some(
        (command) => command.opcode === GPU_OP_DESTROY_RESOURCE && command.handle === textureHandle
      )
    ).toBe(true)
  })

  it("shares handle allocation across shims and adopts B's texture back in A", () => {
    const context = createSharedShimPair()
    const { device } = setupDeviceOn(context, context.shimA)
    const outTexture = context.allocator.alloc(4)
    expect(
      context.shimA.invokeMethod(
        "IDirect3DDevice9",
        device,
        "CreateTexture",
        4,
        4,
        1,
        0,
        D3DFMT_A8R8G8B8,
        D3DPOOL_DEFAULT,
        outTexture,
        0
      )
    ).toBe(S_OK)
    const firstTexture = context.memory.u32(outTexture)
    const firstHandle = context.shimA.om.lookup(firstTexture)?.handle ?? 0
    drainCommands(context.gpuCommands)

    // B adopts A's device and creates a texture; its handle comes from the
    // shared atomic counter and A can adopt it in turn.
    const outSecond = context.allocator.alloc(4)
    expect(
      context.shimB.invokeMethod(
        "IDirect3DDevice9",
        device,
        "CreateTexture",
        16,
        8,
        1,
        0,
        D3DFMT_A8R8G8B8,
        D3DPOOL_DEFAULT,
        outSecond,
        0
      )
    ).toBe(S_OK)
    const secondTexture = context.memory.u32(outSecond)
    const secondHandle = context.shimB.om.lookup(secondTexture)?.handle ?? 0
    expect(secondHandle).not.toBe(0)
    expect(secondHandle).not.toBe(firstHandle)
    expect(context.shimA.om.lookup(secondTexture)).toMatchObject({
      interfaceName: "IDirect3DTexture9",
      handle: secondHandle,
    })
    const adopted = context.shimA.om.lookup<{ width: number; height: number }>(secondTexture)
    expect(adopted?.data.width).toBe(16)
    expect(adopted?.data.height).toBe(8)
    const commands = drainCommands(context.gpuCommands)
    expect(commands.map((command) => command.opcode)).toEqual([GPU_OP_CREATE_TEXTURE])
    expect(commands[0]?.handle).toBe(secondHandle)
  })

  it("persists shader key/bytecode and resolves WGSL source across shims", () => {
    const context = createSharedShimPair()
    const { device } = setupDeviceOn(context, context.shimA)
    const bytecode = vsBytecode()
    const bytecodePtr = context.allocator.alloc(bytecode.byteLength)
    context.memory.writeBytes(bytecodePtr, bytecode)
    const key = shaderKeyOf(bytecode)
    const wgsl = "@vertex fn main() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }"
    context.libraryA.registerVertexShader(key, { wgsl, entryPoint: "main" })
    const outShader = context.allocator.alloc(4)
    expect(
      context.shimA.invokeMethod(
        "IDirect3DDevice9",
        device,
        "CreateVertexShader",
        bytecodePtr,
        outShader
      )
    ).toBe(S_OK)
    const shader = context.memory.u32(outShader)
    const shaderHandle = context.shimA.om.lookup(shader)?.handle ?? 0
    drainCommands(context.gpuCommands)
    const shaderMeta = context.sharedB.readHandle(shaderHandle)
    expect(shaderMeta).toMatchObject({
      interfaceName: "IDirect3DVertexShader9",
      shaderStage: 1,
      moduleRecorded: 1,
      shaderSourceRegistered: 1,
    })
    expect(shaderMeta?.keyLen).toBe(key.length)
    expect(shaderMeta?.bytecodeLen).toBe(bytecode.byteLength)
    expect(context.sharedB.findShaderSource("vertex", key)).toEqual({
      wgsl,
      entryPoint: "main",
    })
    expect(context.libraryB.stageCounts().vertex).toBe(0)
    const data = context.shimB.om.lookup<{
      key: string
      bytecode: Uint8Array
      source: { wgsl: string } | null
      moduleRecorded: boolean
    }>(shader)
    expect(data?.interfaceName).toBe("IDirect3DVertexShader9")
    expect(data?.data.key).toBe(key)
    expect([...(data?.data.bytecode ?? [])]).toEqual([...bytecode])
    expect(data?.data.source?.wgsl).toBe(wgsl)
    expect(data?.data.moduleRecorded).toBe(true)
    expect(context.libraryB.stageCounts().vertex).toBe(1)
    const sizePtr = context.allocator.alloc(4)
    context.memory.setU32(sizePtr, bytecode.byteLength)
    const outBytes = context.allocator.alloc(bytecode.byteLength)
    expect(context.shimB.invokeCom(shader, 4, outBytes, sizePtr)).toBe(S_OK)
    expect(context.memory.u32(sizePtr)).toBe(bytecode.byteLength)
    expect([...context.memory.readBytes(outBytes, bytecode.byteLength)]).toEqual([...bytecode])
  })
})
