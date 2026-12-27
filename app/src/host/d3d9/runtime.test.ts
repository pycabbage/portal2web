import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
  GPU_OP_CLEAR,
  GPU_OP_CREATE_BIND_GROUP,
  GPU_OP_CREATE_RENDER_PIPELINE,
  GPU_OP_CREATE_SHADER_MODULE,
  GPU_OP_DRAW_PRIMITIVES,
  GPU_OP_PRESENT,
  GpuCommandRingConsumer,
  createGpuCommandBuffer,
} from "../../shared/gpu-command.ts"
import { parseManifest } from "../../shared/manifest.ts"
import { sha256Hex } from "../../shared/sha256.ts"
import { bootWasmFromManifest } from "../../runtime/wasm-boot.ts"
import type { WasmAssetSource } from "../../runtime/wasm-loader.ts"
import { createNodeWorkerAdapter } from "../../runtime/node-adapter.ts"
import { WasmMemory } from "../sdl/memory.ts"
import { registerCp3D3D9DrawShaders } from "./fixture-shaders.ts"
import { packD3DColorToGpuRgba } from "./formats.ts"
import { D3D9ShaderLibrary } from "./shader.ts"
import { D3D9SharedState, createD3D9SharedBuffer } from "./shared.ts"
import { D3D9Shim } from "./shim.ts"

const fixtureDir =
  process.env.P2W_LIFTED_FIXTURES ??
  fileURLToPath(new URL("../../../../dist/fixtures/", import.meta.url))
const runtimeWasmPath =
  process.env.P2W_RUNTIME_THREADS_WASM ??
  fileURLToPath(
    new URL(
      "../../../../runtime/threads/build/runtime-threads.wasm",
      import.meta.url
    )
  )
const workerScript = fileURLToPath(
  new URL("../../../../runtime/threads/test/worker.mts", import.meta.url)
)
const rtReady = existsSync(runtimeWasmPath)
const runtimeWasm = rtReady
  ? new Uint8Array(readFileSync(runtimeWasmPath))
  : new Uint8Array()

function fixPath(name: string): string {
  return `${fixtureDir}/${name}`
}

function hasFixture(id: string): boolean {
  return (
    rtReady &&
    existsSync(fixPath(`${id}.wasm`)) &&
    existsSync(fixPath(`${id}.mem`))
  )
}

async function bootFixture(
  id: string,
  opts: {
    poolSize?: number
    fixtureShaders?: boolean
    shared?: SharedArrayBuffer
  } = {}
) {
  const target = new Uint8Array(readFileSync(fixPath(`${id}.wasm`)))
  const image = new Uint8Array(readFileSync(fixPath(`${id}.mem`)))
  const manifest = parseManifest({
    schemaVersion: 1,
    release: id,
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
        id,
        role: "lifted",
        key: `wasm/${id}.wasm`,
        size: target.byteLength,
        sha256: await sha256Hex(target),
        priority: "critical",
        abi: "wasm32",
        initialPages: 128,
        maxPages: 1024,
        dataInit: "host-image-once",
        memoryImage: {
          key: `wasm/${id}.mem`,
          size: image.byteLength,
          sha256: await sha256Hex(image),
          priority: "critical",
          offset: 0,
        },
      },
    ],
    assets: [],
  })
  const assetFS: WasmAssetSource = {
    readWasmSync(wid, off = 0, len) {
      const b = wid === "runtime-threads" ? runtimeWasm : target
      return b.slice(off, len === undefined ? b.byteLength : off + len)
    },
    wasmSize: (wid) =>
      wid === "runtime-threads" ? runtimeWasm.byteLength : target.byteLength,
    readMemoryImageSync: (_wid, off = 0, len) =>
      image.slice(off, len === undefined ? image.byteLength : off + len),
    memoryImageSize: () => image.byteLength,
  }
  const gpuCommands = createGpuCommandBuffer()
  const shimRef: { current: D3D9Shim | null } = { current: null }
  const result = await bootWasmFromManifest({
    manifest,
    assetFS,
    poolSize: opts.poolSize ?? 0,
    ...(opts.poolSize
      ? { workerAdapter: await createNodeWorkerAdapter(), workerScript }
      : null),
    gpuCommands,
    d3d9Shared: opts.shared,
    d3d9Width: 640,
    d3d9Height: 480,
    d3d9FixtureShaders: opts.fixtureShaders,
    maxThreads: 4,
    stackSize: 64 * 1024,
    serviceStackSize: 16 * 1024,
    userAreaSize: 4096,
    hostHeapBytes: 1024 * 1024,
    hostImportFactory: ({ memory, allocator }) => {
      const lib = opts.fixtureShaders
        ? registerCp3D3D9DrawShaders(new D3D9ShaderLibrary())
        : undefined
      const shim = new D3D9Shim({
        memory: new WasmMemory(memory),
        allocator,
        gpuCommands,
        shaderLibrary: lib,
        sharedState: opts.shared ? new D3D9SharedState(opts.shared) : undefined,
        width: 640,
        height: 480,
      })
      shimRef.current = shim
      return { hostFunctions: shim.toCdeclHostImports() }
    },
  })
  return { result, gpuCommands, shimRef }
}

describe("CP3 lifted D3D9 fixtures", () => {
  it.skipIf(!hasFixture("cp3-d3d9-frame"))(
    "boots cp3-d3d9-frame and records Clear/Present",
    async () => {
      const { result, gpuCommands, shimRef } =
        await bootFixture("cp3-d3d9-frame")
      try {
        expect(result.unresolvedImports).toEqual([])
        expect(result.host?.callLiftedEntry("run").eax).toBe(0x1_77)
        const cmds: Array<{ opcode: number; a: number }> = []
        new GpuCommandRingConsumer(gpuCommands).drain((d) =>
          cmds.push({ opcode: d.opcode, a: d.a })
        )
        expect(cmds.find((c) => c.opcode === GPU_OP_CLEAR)?.a).toBe(
          packD3DColorToGpuRgba(0xff_00_ff_00)
        )
        expect(cmds.filter((c) => c.opcode === GPU_OP_PRESENT)).toHaveLength(1)
        expect(shimRef.current?.stubCallCount()).toBe(0)
      } finally {
        await result.host?.shutdown()
      }
    }
  )

  it.skipIf(!hasFixture("cp3-d3d9-draw"))(
    "boots cp3-d3d9-draw and records shaders, pipeline, bind groups & indexed draw",
    async () => {
      const { result, gpuCommands, shimRef } = await bootFixture(
        "cp3-d3d9-draw",
        {
          fixtureShaders: true,
        }
      )
      try {
        expect(result.host?.callLiftedEntry("run").eax).toBe(0x1_99)
        const ops: Array<number> = []
        new GpuCommandRingConsumer(gpuCommands).drain((d) => ops.push(d.opcode))
        expect(ops).toContain(GPU_OP_CREATE_SHADER_MODULE)
        expect(ops).toContain(GPU_OP_CREATE_RENDER_PIPELINE)
        expect(ops).toContain(GPU_OP_CREATE_BIND_GROUP)
        expect(ops).toContain(GPU_OP_DRAW_PRIMITIVES)
        expect(ops).toContain(GPU_OP_PRESENT)
        expect(shimRef.current?.stubCallCount()).toBe(0)
      } finally {
        await result.host?.shutdown()
      }
    }
  )

  it.skipIf(!hasFixture("cp3-matq-frame") || !existsSync(workerScript))(
    "dispatches cp3-matq-frame in worker pool with shared D3D9 state",
    async () => {
      const shared = createD3D9SharedBuffer()
      const { result, gpuCommands, shimRef } = await bootFixture(
        "cp3-matq-frame",
        {
          poolSize: 1,
          shared,
        }
      )
      try {
        expect(result.host?.callLiftedEntry("run").eax).toBe(0x1_77)
        expect(new D3D9SharedState(shared).presentedFrames).toBe(1)
        const ops: Array<number> = []
        new GpuCommandRingConsumer(gpuCommands).drain((d) => ops.push(d.opcode))
        expect(ops).toContain(GPU_OP_CLEAR)
        expect(ops).toContain(GPU_OP_PRESENT)
        expect(shimRef.current?.stubCallCount()).toBe(0)
      } finally {
        await result.host?.shutdown()
      }
    },
    30_000
  )
})
