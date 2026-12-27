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
import { D3D9SharedState, createD3D9SharedBuffer } from "./shared.ts"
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

const fixtureNames = ["cp3-matq-frame.wasm", "cp3-matq-frame.mem", "cp3-matq-frame.meta.json"]
const fixturesReady = fixtureNames.every((name) => existsSync(fixture(name)))

const workerScript = fileURLToPath(
  new URL("../../../../runtime/threads/test/worker.mts", import.meta.url)
)
const workerScriptReady = existsSync(workerScript)

const PRESENT_PARAMETERS_ADDR = 0x2_20_00
const RESULTS_ADDR = 0x2_20_40
const G_DEVICE_ADDR = 0x2_20_80
const G_TID_ADDR = 0x2_20_84
const G_THREAD_RESULT_ADDR = 0x2_20_88
const G_MATQ_TID_ADDR = 0x2_20_8c
const G_MATQ_ARG_ADDR = 0x2_20_94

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
    release: "cp3-matq-frame",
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
        id: "cp3-matq-frame",
        role: "lifted",
        key: "wasm/cp3-matq-frame.wasm",
        size: target.byteLength,
        sha256: await sha256Hex(target),
        priority: "critical",
        abi: "wasm32",
        initialPages: 128,
        maxPages: 1024,
        dataInit: "host-image-once",
        memoryImage: {
          key: "wasm/cp3-matq-frame.mem",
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

function adapterCountMagic(adapterCount: number): number {
  return ((adapterCount << 8) + 0x77) | 0
}

async function runMatqScenario(): Promise<void> {
  const parsedMeta: unknown = JSON.parse(readFileSync(fixture("cp3-matq-frame.meta.json"), "utf8"))
  if (
    typeof parsedMeta !== "object" ||
    parsedMeta === null ||
    !("extern_range" in parsedMeta) ||
    !("used_imports" in parsedMeta) ||
    !("runtime_imports" in parsedMeta) ||
    !("traps" in parsedMeta) ||
    !("lifted_functions" in parsedMeta)
  ) {
    throw new Error("invalid cp3 matq meta fixture")
  }
  const externRange = parsedMeta.extern_range
  if (
    typeof externRange !== "object" ||
    externRange === null ||
    !("base_u32" in externRange) ||
    !("size" in externRange) ||
    !("import" in externRange)
  ) {
    throw new Error("invalid cp3 matq extern_range meta")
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
  expect(parsedMeta.used_imports).toEqual(
    expect.arrayContaining(["Direct3DCreate9", "pthread_create", "pthread_join", "pthread_self"])
  )
  expect(parsedMeta.runtime_imports).toContain("__p2w_external_call")
  expect(parsedMeta.traps).toEqual([])
  if (!Array.isArray(parsedMeta.lifted_functions)) {
    throw new Error("invalid cp3 matq lifted_functions meta")
  }
  expect(parsedMeta.lifted_functions.length).toBeGreaterThanOrEqual(2)

  const target = new Uint8Array(readFileSync(fixture("cp3-matq-frame.wasm")))
  const image = new Uint8Array(readFileSync(fixture("cp3-matq-frame.mem")))
  const manifest = await makeManifest(target, image)
  const gpuCommands = createGpuCommandBuffer()
  const d3d9Shared = createD3D9SharedBuffer()
  const sharedState = new D3D9SharedState(d3d9Shared)
  const shimRef: { current: D3D9Shim | null } = { current: null }
  const adapter = await createNodeWorkerAdapter()
  const result = await bootWasmFromManifest({
    manifest,
    assetFS: makeSource(target, image),
    poolSize: 2,
    workerAdapter: adapter,
    workerScript,
    maxThreads: 4,
    stackSize: 64 * 1024,
    serviceStackSize: 16 * 1024,
    userAreaSize: 4096,
    hostHeapBytes: 1024 * 1024,
    gpuCommands,
    d3d9Shared,
    d3d9Width: 64,
    d3d9Height: 64,
    hostImportFactory: ({ memory, allocator }) => {
      const shim = new D3D9Shim({
        memory: new WasmMemory(memory),
        allocator,
        gpuCommands,
        sharedState: new D3D9SharedState(d3d9Shared),
        width: 64,
        height: 64,
      })
      shimRef.current = shim
      return { hostFunctions: shim.toCdeclHostImports() }
    },
  })
  try {
    expect(result.status).toBe("ready")
    expect(result.unresolvedImports).toEqual([])
    expect(result.host?.workerErrors).toEqual([])
    expect(result.bootEvents).toContain("memory-image:cp3-matq-frame")
    expect(result.bootEvents).toContain("pool-warmed")
    expect(result.host?.workerSlotCount).toBe(2)
    expect(shimRef.current).not.toBeNull()
    if (!result.host || !result.layout) {
      throw new Error("missing host/layout")
    }

    const call = result.host.callLiftedEntry("run")
    expect(call.eax).toBe(adapterCountMagic(1))

    const view = new DataView(result.layout.buffer)
    const readResult = (offset: number): number => view.getUint32(RESULTS_ADDR + offset, true)
    const devicePtr = readResult(12)
    const matqTid = readResult(28)
    const mainTid = readResult(32)
    expect(readResult(0)).not.toBe(0) // IDirect3D9*
    expect(readResult(4)).toBe(1) // GetAdapterCount
    expect(readResult(8)).toBe(0) // CreateDevice HRESULT S_OK
    expect(devicePtr).not.toBe(0) // IDirect3DDevice9*
    expect(readResult(16)).toBe(0) // pthread_create HRESULT
    expect(readResult(20)).toBe(0) // pthread_join HRESULT
    expect(readResult(24)).toBe(0x12_64) // matq_entry result (0x1234 + 0x30)
    expect(matqTid).toBeGreaterThanOrEqual(2)
    expect(matqTid).not.toBe(mainTid)
    expect(mainTid).toBe(1)
    expect(readResult(36)).toBe(0) // BeginScene HRESULT
    expect(readResult(40)).toBe(0) // Clear HRESULT
    expect(readResult(44)).toBe(0) // EndScene HRESULT
    expect(readResult(48)).toBe(0) // Present HRESULT
    expect(view.getUint32(G_DEVICE_ADDR, true)).toBe(devicePtr)
    expect(view.getUint32(G_TID_ADDR, true)).toBe(matqTid)
    expect(view.getUint32(G_THREAD_RESULT_ADDR, true)).toBe(0x12_64)
    expect(view.getUint32(G_MATQ_TID_ADDR, true)).toBe(matqTid)
    expect(view.getUint32(G_MATQ_ARG_ADDR, true)).toBe(0x12_34)
    expect({
      width: view.getUint32(PRESENT_PARAMETERS_ADDR + 0, true),
      height: view.getUint32(PRESENT_PARAMETERS_ADDR + 4, true),
      format: view.getUint32(PRESENT_PARAMETERS_ADDR + 8, true),
    }).toEqual({ width: 64, height: 64, format: 21 })
    expect(shimRef.current?.stubCallCount()).toBe(0)
    expect(sharedState.presentedFrames).toBe(1)
    expect(sharedState.lastFrameId).toBe(1)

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
    const packedBlue = packD3DColorToGpuRgba(0xff_00_00_ff)
    expect(packedBlue).toBe(0x00_00_ff_ff)
    expect(clears[0]?.a).toBe(packedBlue)
    expect(presents[0]?.a).toBe(1)
    expect(clears[0]?.sequence).toBeLessThan(presents[0]?.sequence ?? -1)
    expect(opcodes.lastIndexOf(GPU_OP_WRITE_TEXTURE)).toBeLessThan(opcodes.indexOf(GPU_OP_CLEAR))
    expect(commands.map((command) => command.sequence)).toEqual(
      commands.map((_command, index) => index)
    )
    expect(new Set(commands.map((command) => command.sequence)).size).toBe(commands.length)
    expect(consumer.head).toBe(consumer.tail)
    expect(consumer.hasCommands()).toBe(false)
    expect(result.host.workerErrors).toEqual([])
  } finally {
    await result.host?.shutdown()
  }
}

describe.skipIf(!runtimeWasmReady || !fixturesReady || !workerScriptReady)(
  "CP3 MatQueue lifted pthread integration",
  () => {
    it("dispatches matq_entry through p2w_invoke in the Worker pool and records Clear/Present", async () => {
      await runMatqScenario()
      await runMatqScenario()
    }, 30_000)
  }
)
