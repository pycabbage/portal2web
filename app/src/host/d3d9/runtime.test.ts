import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
  GPU_OP_CLEAR,
  GPU_OP_CREATE_BUFFER,
  GPU_OP_CREATE_TEXTURE,
  GPU_OP_PRESENT,
  GPU_OP_RESIZE,
  GPU_OP_WRITE_TEXTURE,
  GpuCommandRingConsumer,
  createGpuCommandBuffer,
} from "../../shared/gpu-command.ts"
import type { GpuCommandDescriptor } from "../../shared/gpu-command.ts"
import { parseManifest } from "../../shared/manifest.ts"
import { sha256Hex } from "../../shared/sha256.ts"
import { WasmMemory } from "../sdl/memory.ts"
import { packD3DColorToGpuRgba } from "./formats.ts"
import { D3D9Shim } from "./shim.ts"
import { bootWasmFromManifest } from "../../runtime/wasm-boot.ts"
import type { WasmAssetSource } from "../../runtime/wasm-loader.ts"
import { createNodeWorkerAdapter } from "../../runtime/node-adapter.ts"

const fixtureDir =
  process.env.P2W_LIFTED_FIXTURES ??
  fileURLToPath(new URL("../../../../dist/fixtures/", import.meta.url))
const fixture = (name: string): string => `${fixtureDir}/${name}`

const runtimeWasmPath =
  process.env.P2W_RUNTIME_THREADS_WASM ??
  fileURLToPath(new URL("../../../../runtime/threads/build/runtime-threads.wasm", import.meta.url))
const runtimeWasmReady = existsSync(runtimeWasmPath)
const runtimeWasm = runtimeWasmReady
  ? new Uint8Array(readFileSync(runtimeWasmPath))
  : new Uint8Array()

const fixtureNames = ["cp3-d3d9-frame.wasm", "cp3-d3d9-frame.mem", "cp3-d3d9-frame.meta.json"]
const fixturesReady = fixtureNames.every((name) => existsSync(fixture(name)))

const workerScript = fileURLToPath(
  new URL("../../../../runtime/threads/test/worker.mts", import.meta.url)
)
const workerScriptReady = existsSync(workerScript)

const PRESENT_PARAMETERS_ADDR = 0x2_20_00
const RESULTS_ADDR = 0x2_20_40

function makeSource(target: Uint8Array, image: Uint8Array): WasmAssetSource {
  return {
    readWasmSync(id: string, offset = 0, length?: number): Uint8Array {
      const bytes = id === "runtime-threads" ? runtimeWasm : target
      return bytes.slice(offset, length === undefined ? bytes.byteLength : offset + length)
    },
    wasmSize(id: string): number {
      return id === "runtime-threads" ? runtimeWasm.byteLength : target.byteLength
    },
    readMemoryImageSync(_id: string, offset = 0, length?: number): Uint8Array {
      return image.slice(offset, length === undefined ? image.byteLength : offset + length)
    },
    memoryImageSize(): number {
      return image.byteLength
    },
  }
}

async function makeManifest(target: Uint8Array, image: Uint8Array) {
  return parseManifest({
    schemaVersion: 1,
    release: "cp3-d3d9-frame",
    wasm: [
      {
        id: "runtime-threads",
        role: "runtime",
        key: "wasm/runtime-threads.wasm",
        size: runtimeWasm.byteLength,
        sha256: await sha256Hex(runtimeWasm),
        priority: "critical",
        abi: "wasm32",
      },
      {
        id: "cp3-d3d9-frame",
        role: "lifted",
        key: "wasm/cp3-d3d9-frame.wasm",
        size: target.byteLength,
        sha256: await sha256Hex(target),
        priority: "critical",
        abi: "wasm32",
        initialPages: 128,
        maxPages: 1024,
        dataInit: "host-image-once",
        memoryImage: {
          key: "wasm/cp3-d3d9-frame.mem",
          size: image.byteLength,
          sha256: await sha256Hex(image),
          priority: "critical",
          offset: 0,
        },
      },
    ],
    assets: [],
  })
}

describe.skipIf(!runtimeWasmReady || !fixturesReady)("CP3 D3D9 lifted frame integration", () => {
  it("boots lifted Direct3DCreate9 + COM frame calls through __p2w_external_call and records Clear/Present", async () => {
    const parsedMeta: unknown = JSON.parse(
      readFileSync(fixture("cp3-d3d9-frame.meta.json"), "utf8")
    )
    if (
      typeof parsedMeta !== "object" ||
      parsedMeta === null ||
      !("extern_range" in parsedMeta) ||
      !("used_imports" in parsedMeta) ||
      !("runtime_imports" in parsedMeta) ||
      !("traps" in parsedMeta)
    ) {
      throw new Error("invalid cp3 d3d9 meta fixture")
    }
    const externRange = parsedMeta.extern_range
    if (
      typeof externRange !== "object" ||
      externRange === null ||
      !("base_u32" in externRange) ||
      !("size" in externRange) ||
      !("import" in externRange)
    ) {
      throw new Error("invalid cp3 d3d9 extern_range meta")
    }
    expect({
      base_u32: externRange.base_u32,
      size: externRange.size,
      import: externRange.import,
    }).toEqual({
      base_u32: 0x6d_00_00_00,
      size: 0x1_00_00,
      import: "__p2w_external_call",
    })
    expect(parsedMeta.used_imports).toContain("Direct3DCreate9")
    expect(parsedMeta.runtime_imports).toContain("__p2w_external_call")
    expect(parsedMeta.traps).toEqual([])

    const target = new Uint8Array(readFileSync(fixture("cp3-d3d9-frame.wasm")))
    const image = new Uint8Array(readFileSync(fixture("cp3-d3d9-frame.mem")))
    const manifest = await makeManifest(target, image)
    const gpuCommands = createGpuCommandBuffer()
    const shimRef: { current: D3D9Shim | null } = { current: null }
    const result = await bootWasmFromManifest({
      manifest,
      assetFS: makeSource(target, image),
      poolSize: 0,
      maxThreads: 4,
      stackSize: 64 * 1024,
      serviceStackSize: 16 * 1024,
      userAreaSize: 4096,
      hostHeapBytes: 1024 * 1024,
      hostImportFactory: ({ memory, allocator }) => {
        shimRef.current = new D3D9Shim({
          memory: new WasmMemory(memory),
          allocator,
          gpuCommands,
          width: 640,
          height: 480,
        })
        return { hostFunctions: shimRef.current.toCdeclHostImports() }
      },
    })
    try {
      expect(result.status).toBe("ready")
      expect(result.unresolvedImports).toEqual([])
      expect(result.host?.workerErrors).toEqual([])
      expect(result.bootEvents).toContain("memory-image:cp3-d3d9-frame")
      expect(result.memoryImages).toHaveLength(1)
      expect(shimRef.current).not.toBeNull()
      if (!result.host || !result.layout) {
        throw new Error("missing host/layout")
      }

      const call = result.host.callLiftedEntry("run")
      expect(call.eax).toBe(adapterCountMagic(1))

      const view = new DataView(result.layout.buffer)
      const readResult = (offset: number): number => view.getUint32(RESULTS_ADDR + offset, true)
      expect(readResult(0)).not.toBe(0) // IDirect3D9*
      expect(readResult(4)).toBe(1) // GetAdapterCount
      expect(readResult(8)).toBe(0) // CreateDevice HRESULT S_OK
      expect(readResult(12)).not.toBe(0) // IDirect3DDevice9*
      expect(readResult(16)).toBe(0) // BeginScene S_OK
      expect(readResult(20)).toBe(0) // Clear S_OK
      expect(readResult(24)).toBe(0) // EndScene S_OK
      expect(readResult(28)).toBe(0) // Present S_OK
      expect({
        width: view.getUint32(PRESENT_PARAMETERS_ADDR + 0, true),
        height: view.getUint32(PRESENT_PARAMETERS_ADDR + 4, true),
        format: view.getUint32(PRESENT_PARAMETERS_ADDR + 8, true),
      }).toEqual({ width: 64, height: 64, format: 21 })

      const consumer = new GpuCommandRingConsumer(gpuCommands)
      const commands: Array<GpuCommandDescriptor> = []
      consumer.drain((descriptor) => {
        commands.push({ ...descriptor })
      })
      const opcodes = commands.map((command) => command.opcode)
      expect(opcodes).toContain(GPU_OP_CREATE_BUFFER)
      expect(opcodes).toContain(GPU_OP_CREATE_TEXTURE)
      expect(opcodes).toContain(GPU_OP_WRITE_TEXTURE)
      expect(opcodes).not.toContain(GPU_OP_RESIZE)
      const clears = commands.filter((command) => command.opcode === GPU_OP_CLEAR)
      const presents = commands.filter((command) => command.opcode === GPU_OP_PRESENT)
      expect(clears).toHaveLength(1)
      expect(presents).toHaveLength(1)
      expect(clears[0]?.a).toBe(packD3DColorToGpuRgba(0xff_00_ff_00))
      expect(clears[0]?.a).toBe(0x00_ff_00_ff)
      expect(presents[0]?.a).toBe(1)
      expect(shimRef.current?.stubCallCount()).toBe(0)
    } finally {
      await result.host?.shutdown()
    }
  })

  it.skipIf(!workerScriptReady)(
    "boots the Worker pool with D3D9 host imports stubbed without unresolved imports",
    async () => {
      const target = new Uint8Array(readFileSync(fixture("cp3-d3d9-frame.wasm")))
      const image = new Uint8Array(readFileSync(fixture("cp3-d3d9-frame.mem")))
      const manifest = await makeManifest(target, image)
      const gpuCommands = createGpuCommandBuffer()
      const adapter = await createNodeWorkerAdapter()
      const result = await bootWasmFromManifest({
        manifest,
        assetFS: makeSource(target, image),
        poolSize: 1,
        workerAdapter: adapter,
        workerScript,
        maxThreads: 4,
        stackSize: 64 * 1024,
        serviceStackSize: 16 * 1024,
        userAreaSize: 4096,
        hostHeapBytes: 1024 * 1024,
        hostImportFactory: ({ memory, allocator }) => {
          const shim = new D3D9Shim({
            memory: new WasmMemory(memory),
            allocator,
            gpuCommands,
            width: 640,
            height: 480,
          })
          return { hostFunctions: shim.toCdeclHostImports() }
        },
      })
      try {
        expect(result.unresolvedImports).toEqual([])
        expect(result.host?.workerErrors).toEqual([])
        expect(result.bootEvents).toContain("pool-warmed")
        expect(result.host?.workerSlotCount).toBe(1)
        expect(result.host?.callLiftedEntry("run").eax).toBe(adapterCountMagic(1))
      } finally {
        await result.host?.shutdown()
      }
    }
  )
})

function adapterCountMagic(adapterCount: number): number {
  return ((adapterCount << 8) + 0x77) | 0
}
