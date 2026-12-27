import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
  GPU_BUFFER_USAGE_INDEX,
  GPU_BUFFER_USAGE_UNIFORM,
  GPU_BUFFER_USAGE_VERTEX,
  GPU_COMMAND_DATA_BYTES,
  GPU_COMMAND_DATA_OFFSET,
  GPU_OP_CLEAR,
  GPU_OP_CREATE_BIND_GROUP,
  GPU_OP_CREATE_BUFFER,
  GPU_OP_CREATE_RENDER_PIPELINE,
  GPU_OP_CREATE_SAMPLER,
  GPU_OP_CREATE_SHADER_MODULE,
  GPU_OP_CREATE_TEXTURE,
  GPU_OP_DRAW_PRIMITIVES,
  GPU_OP_PRESENT,
  GPU_OP_RESIZE,
  GPU_OP_WRITE_BUFFER,
  GPU_OP_WRITE_TEXTURE,
  GPU_SPACE_ARENA,
  GPU_TEXTURE_FORMAT_BGRA8_UNORM,
  GpuCommandRingConsumer,
  createGpuCommandBuffer,
} from "../../shared/gpu-command.ts"
import type { GpuCommandDescriptor } from "../../shared/gpu-command.ts"
import { decodeGpuDescriptor } from "../../shared/gpu-pipeline.ts"
import type {
  GpuBindGroupDesc,
  GpuDrawPrimitivesDesc,
  GpuRenderPipelineDesc,
  GpuSamplerDesc,
} from "../../shared/gpu-pipeline.ts"
import { parseManifest } from "../../shared/manifest.ts"
import { sha256Hex } from "../../shared/sha256.ts"
import { WasmMemory } from "../sdl/memory.ts"
import { packD3DColorToGpuRgba } from "./formats.ts"
import {
  CP3_D3D9_DRAW_PS,
  CP3_D3D9_DRAW_VS,
  registerCp3D3D9DrawShaders,
} from "./fixture-shaders.ts"
import { D3D9ShaderLibrary } from "./shader.ts"
import { D3D9Shim } from "./shim.ts"
import { bootWasmFromManifest } from "../../runtime/wasm-boot.ts"
import type { WasmAssetSource } from "../../runtime/wasm-loader.ts"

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

const fixtureNames = ["cp3-d3d9-draw.wasm", "cp3-d3d9-draw.mem", "cp3-d3d9-draw.meta.json"]
const fixturesReady = fixtureNames.every((name) => existsSync(fixture(name)))

const PRESENT_PARAMETERS_ADDR = 0x2_20_00
const RESULTS_ADDR = 0x2_20_40
const DRAW_MAGIC = 0x1_99

const R = {
  D3D9: 0,
  ADAPTER_COUNT: 4,
  CREATE_DEVICE: 8,
  DEVICE: 12,
  BEGIN_SCENE: 16,
  CLEAR: 20,
  CREATE_VS: 24,
  VS: 28,
  CREATE_PS: 32,
  PS: 36,
  CREATE_VB: 40,
  VB: 44,
  VB_LOCK: 48,
  VB_UNLOCK: 52,
  CREATE_IB: 56,
  IB: 60,
  IB_LOCK: 64,
  IB_UNLOCK: 68,
  CREATE_TEXTURE: 72,
  TEXTURE: 76,
  GET_SURFACE: 80,
  SURFACE: 84,
  TEX_LOCK: 88,
  TEX_UNLOCK: 92,
  REL_SURFACE: 96,
  CREATE_DECL: 100,
  DECL: 104,
  SET_DECL: 108,
  RS_CULL: 112,
  RS_ZENABLE: 116,
  RS_ALPHABLEND: 120,
  SET_VIEWPORT: 124,
  SET_VS: 128,
  SET_PS: 132,
  SET_PS_CONST: 136,
  SET_TEXTURE: 140,
  SAMP_MAG: 144,
  SAMP_MIN: 148,
  SAMP_U: 152,
  SAMP_V: 156,
  SET_STREAM: 160,
  SET_INDICES: 164,
  DRAW: 168,
  END_SCENE: 172,
  PRESENT: 176,
  REL_TEXTURE: 180,
  REL_VB: 184,
  REL_IB: 188,
  REL_VS: 192,
  REL_PS: 196,
  REL_DECL: 200,
  REL_DEVICE: 204,
  REL_D3D9: 208,
  VB_LOCK_PTR: 212,
  IB_LOCK_PTR: 216,
  TEX_LOCK_PITCH: 220,
  TEX_LOCK_BITS: 224,
} as const

const HRESULT_FIELDS = [
  "CREATE_DEVICE",
  "BEGIN_SCENE",
  "CLEAR",
  "CREATE_VS",
  "CREATE_PS",
  "CREATE_VB",
  "VB_LOCK",
  "VB_UNLOCK",
  "CREATE_IB",
  "IB_LOCK",
  "IB_UNLOCK",
  "CREATE_TEXTURE",
  "GET_SURFACE",
  "TEX_LOCK",
  "TEX_UNLOCK",
  "CREATE_DECL",
  "SET_DECL",
  "RS_CULL",
  "RS_ZENABLE",
  "RS_ALPHABLEND",
  "SET_VIEWPORT",
  "SET_VS",
  "SET_PS",
  "SET_PS_CONST",
  "SET_TEXTURE",
  "SAMP_MAG",
  "SAMP_MIN",
  "SAMP_U",
  "SAMP_V",
  "SET_STREAM",
  "SET_INDICES",
  "DRAW",
  "END_SCENE",
  "PRESENT",
] as const

const POINTER_FIELDS = [
  "D3D9",
  "DEVICE",
  "VS",
  "PS",
  "VB",
  "IB",
  "TEXTURE",
  "SURFACE",
  "DECL",
  "VB_LOCK_PTR",
  "IB_LOCK_PTR",
  "TEX_LOCK_BITS",
] as const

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
    release: "cp3-d3d9-draw",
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
        id: "cp3-d3d9-draw",
        role: "lifted",
        key: "wasm/cp3-d3d9-draw.wasm",
        size: target.byteLength,
        sha256: await sha256Hex(target),
        priority: "critical",
        abi: "wasm32",
        initialPages: 128,
        maxPages: 1024,
        dataInit: "host-image-once",
        memoryImage: {
          key: "wasm/cp3-d3d9-draw.mem",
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

interface DrainedCommand {
  readonly descriptor: GpuCommandDescriptor
  readonly payload?: Uint8Array
}

function drainCommands(
  consumer: GpuCommandRingConsumer,
  buffer: SharedArrayBuffer
): Array<DrainedCommand> {
  const data = new Uint8Array(buffer, GPU_COMMAND_DATA_OFFSET, GPU_COMMAND_DATA_BYTES)
  const commands: Array<DrainedCommand> = []
  consumer.drain((descriptor) => {
    const copy: GpuCommandDescriptor = { ...descriptor }
    let payloadOffset = 0
    let payloadLength = 0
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
      if (payloadOffset + payloadLength > data.byteLength) {
        throw new RangeError(
          `gpu arena payload out of bounds: [${payloadOffset}, ${payloadOffset + payloadLength})`
        )
      }
      const payload = data.slice(payloadOffset, payloadOffset + payloadLength)
      commands.push({ descriptor: copy, payload })
    } else {
      commands.push({ descriptor: copy })
    }
  })
  return commands
}

describe.skipIf(!runtimeWasmReady || !fixturesReady)(
  "CP3 D3D9 lifted indexed-draw integration",
  () => {
    it("records VB/IB/texture/VDecl/shader setup + indexed draw + Present from lifted COM calls", async () => {
      const parsedMeta: unknown = JSON.parse(
        readFileSync(fixture("cp3-d3d9-draw.meta.json"), "utf8")
      )
      if (
        typeof parsedMeta !== "object" ||
        parsedMeta === null ||
        !("extern_range" in parsedMeta) ||
        !("used_imports" in parsedMeta) ||
        !("runtime_imports" in parsedMeta) ||
        !("traps" in parsedMeta)
      ) {
        throw new Error("invalid cp3 d3d9 draw meta fixture")
      }
      const externRange = parsedMeta.extern_range
      if (
        typeof externRange !== "object" ||
        externRange === null ||
        !("base_u32" in externRange) ||
        !("size" in externRange) ||
        !("import" in externRange)
      ) {
        throw new Error("invalid cp3 d3d9 draw extern_range meta")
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

      const target = new Uint8Array(readFileSync(fixture("cp3-d3d9-draw.wasm")))
      const image = new Uint8Array(readFileSync(fixture("cp3-d3d9-draw.mem")))
      const manifest = await makeManifest(target, image)
      const gpuCommands = createGpuCommandBuffer()
      const shaderLibrary = registerCp3D3D9DrawShaders(new D3D9ShaderLibrary())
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
            shaderLibrary,
            width: 64,
            height: 64,
          })
          return { hostFunctions: shimRef.current.toCdeclHostImports() }
        },
      })
      try {
        expect(result.status).toBe("ready")
        expect(result.unresolvedImports).toEqual([])
        expect(result.host?.workerErrors).toEqual([])
        expect(result.bootEvents).toContain("memory-image:cp3-d3d9-draw")
        expect(result.memoryImages).toHaveLength(1)
        expect(shimRef.current).not.toBeNull()
        if (!result.host || !result.layout) {
          throw new Error("missing host/layout")
        }

        const call = result.host.callLiftedEntry("run")
        expect(call.eax).toBe(DRAW_MAGIC)
        expect(result.host.workerErrors).toEqual([])

        const shim = shimRef.current
        if (!shim) {
          throw new Error("missing shim")
        }
        expect(shim.stubCallCount()).toBe(0)
        expect(shim.stubRecords()).toEqual([])
        expect(shim.om.allObjects()).toEqual([])

        const view = new DataView(result.layout.buffer)
        const readResult = (offset: number): number => view.getUint32(RESULTS_ADDR + offset, true)
        expect(readResult(R.ADAPTER_COUNT)).toBe(1)
        for (const field of HRESULT_FIELDS) {
          expect(readResult(R[field]), field).toBe(0)
        }
        for (const field of POINTER_FIELDS) {
          expect(readResult(R[field]), field).not.toBe(0)
        }
        expect(readResult(R.TEX_LOCK_PITCH)).toBe(8)
        // GetSurfaceLevel add-refs the cached texture surface; the fixture
        // releases its reference once (returning 1 = the internal reference).
        expect(readResult(R.REL_SURFACE)).toBe(1)
        for (const field of [
          "REL_TEXTURE",
          "REL_VB",
          "REL_IB",
          "REL_VS",
          "REL_PS",
          "REL_DECL",
          "REL_DEVICE",
          "REL_D3D9",
        ] as const) {
          expect(readResult(R[field]), field).toBe(0)
        }
        expect({
          width: view.getUint32(PRESENT_PARAMETERS_ADDR + 0, true),
          height: view.getUint32(PRESENT_PARAMETERS_ADDR + 4, true),
          format: view.getUint32(PRESENT_PARAMETERS_ADDR + 8, true),
        }).toEqual({ width: 64, height: 64, format: 21 })

        const consumer = new GpuCommandRingConsumer(gpuCommands)
        const commands = drainCommands(consumer, gpuCommands)
        expect(consumer.head).toBe(consumer.tail)
        expect(consumer.hasCommands()).toBe(false)
        expect(commands.map((command) => command.descriptor.sequence)).toEqual(
          commands.map((_command, index) => index)
        )

        const opcodes = commands.map((command) => command.descriptor.opcode)
        expect(opcodes).not.toContain(GPU_OP_RESIZE)
        for (const opcode of [
          GPU_OP_CREATE_BUFFER,
          GPU_OP_WRITE_BUFFER,
          GPU_OP_CREATE_TEXTURE,
          GPU_OP_WRITE_TEXTURE,
          GPU_OP_CREATE_SHADER_MODULE,
          GPU_OP_CREATE_RENDER_PIPELINE,
          GPU_OP_CREATE_SAMPLER,
          GPU_OP_CREATE_BIND_GROUP,
          GPU_OP_CLEAR,
          GPU_OP_DRAW_PRIMITIVES,
          GPU_OP_PRESENT,
        ]) {
          expect(opcodes, `opcode ${opcode}`).toContain(opcode)
        }

        const findCommands = (opcode: number) =>
          commands.filter((command) => command.descriptor.opcode === opcode)

        const clears = findCommands(GPU_OP_CLEAR)
        expect(clears).toHaveLength(1)
        expect(clears[0]?.descriptor.a).toBe(packD3DColorToGpuRgba(0xff_1a_2b_4a))
        expect(clears[0]?.descriptor.a).toBe(0x1a_2b_4a_ff)

        const presents = findCommands(GPU_OP_PRESENT)
        expect(presents).toHaveLength(1)
        expect(presents[0]?.descriptor.a).toBe(1)

        const createBuffers = findCommands(GPU_OP_CREATE_BUFFER)
        const vertexBuffer = createBuffers.find(
          (command) =>
            command.descriptor.a === 64 && (command.descriptor.b & GPU_BUFFER_USAGE_VERTEX) !== 0
        )
        const indexBuffer = createBuffers.find(
          (command) =>
            command.descriptor.a === 8 && (command.descriptor.b & GPU_BUFFER_USAGE_INDEX) !== 0
        )
        const psFloatBuffer = createBuffers.find(
          (command) =>
            command.descriptor.a === 3584 && (command.descriptor.b & GPU_BUFFER_USAGE_UNIFORM) !== 0
        )
        expect(vertexBuffer).toBeDefined()
        expect(indexBuffer).toBeDefined()
        expect(psFloatBuffer).toBeDefined()

        const createTextures = findCommands(GPU_OP_CREATE_TEXTURE)
        const fixtureTexture = createTextures.find(
          (command) =>
            command.descriptor.a === 2 &&
            command.descriptor.b === 2 &&
            command.descriptor.c === GPU_TEXTURE_FORMAT_BGRA8_UNORM &&
            command.descriptor.d === 1
        )
        expect(fixtureTexture).toBeDefined()

        const shaderModules = findCommands(GPU_OP_CREATE_SHADER_MODULE)
        expect(shaderModules).toHaveLength(2)
        const decodeModule = (command: DrainedCommand | undefined): string =>
          new TextDecoder().decode(command?.payload ?? new Uint8Array())
        const vsModule = shaderModules.find((command) => decodeModule(command) === CP3_D3D9_DRAW_VS)
        const psModule = shaderModules.find((command) => decodeModule(command) === CP3_D3D9_DRAW_PS)
        expect(vsModule).toBeDefined()
        expect(psModule).toBeDefined()

        const writeBuffers = findCommands(GPU_OP_WRITE_BUFFER)
        const vbWrite = writeBuffers.find(
          (command) =>
            command.descriptor.handle === vertexBuffer?.descriptor.handle &&
            command.descriptor.a === 0 &&
            command.descriptor.c === 64
        )
        const ibWrite = writeBuffers.find(
          (command) =>
            command.descriptor.handle === indexBuffer?.descriptor.handle &&
            command.descriptor.a === 0 &&
            command.descriptor.c === 8
        )
        const constantWrite = writeBuffers.find(
          (command) =>
            command.descriptor.handle === psFloatBuffer?.descriptor.handle &&
            command.descriptor.a === 0 &&
            command.descriptor.c === 16
        )
        expect(vbWrite).toBeDefined()
        expect(ibWrite).toBeDefined()
        expect(constantWrite).toBeDefined()
        expect([...(vbWrite?.payload ?? [])]).toEqual([
          ...new Uint8Array(
            new Float32Array([
              0.0, 0.6, 0.5, 0.0, -0.6, -0.5, 0.0, 1.0, 0.6, -0.5, 1.0, 1.0, 0, 0, 0, 0,
            ]).buffer
          ),
        ])
        expect([...(ibWrite?.payload ?? [])]).toEqual([
          ...new Uint8Array(new Uint16Array([0, 1, 2, 0]).buffer),
        ])
        expect([...(constantWrite?.payload ?? [])]).toEqual([
          ...new Uint8Array(new Float32Array([0.25, 0.5, 0.75, 1.0]).buffer),
        ])

        const writeTextures = findCommands(GPU_OP_WRITE_TEXTURE)
        const textureWrite = writeTextures.find(
          (command) => command.descriptor.handle === fixtureTexture?.descriptor.handle
        )
        expect(textureWrite?.descriptor).toMatchObject({
          b: 16,
          c: 0,
          d: 0,
          e: 2,
          f: 2,
          g: GPU_SPACE_ARENA,
        })
        expect([...(textureWrite?.payload ?? [])]).toEqual([
          0x00, 0x00, 0xff, 0xff, 0x00, 0xff, 0x00, 0xff, 0xff, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff,
          0xff,
        ])

        const pipelineCommands = findCommands(GPU_OP_CREATE_RENDER_PIPELINE)
        expect(pipelineCommands).toHaveLength(1)
        const pipelineCommand = pipelineCommands[0]
        const pipelineDesc = decodeGpuDescriptor<GpuRenderPipelineDesc>(
          pipelineCommand?.payload ?? new Uint8Array()
        )
        expect(pipelineDesc.vertex).toEqual({
          module: vsModule?.descriptor.handle,
          entryPoint: "vs_main",
        })
        expect(pipelineDesc.fragment).toEqual({
          module: psModule?.descriptor.handle,
          entryPoint: "fs_main",
        })
        expect(pipelineDesc.vertexBuffers).toEqual([
          {
            arrayStride: 16,
            stepMode: "vertex",
            attributes: [
              { shaderLocation: 0, offset: 0, format: "float32x2" },
              { shaderLocation: 5, offset: 8, format: "float32x2" },
            ],
          },
        ])
        expect(pipelineDesc.primitive).toMatchObject({
          topology: "triangle-list",
          cullMode: "none",
        })
        expect(pipelineDesc.colorTargets).toEqual([{ format: "canvas", writeMask: 15 }])
        expect(pipelineDesc.depthStencil).toBeUndefined()
        expect(pipelineDesc.multisample).toEqual({ count: 1 })

        const samplerCommands = findCommands(GPU_OP_CREATE_SAMPLER)
        expect(samplerCommands).toHaveLength(1)
        const samplerCommand = samplerCommands[0]
        const samplerDesc = decodeGpuDescriptor<GpuSamplerDesc>(
          samplerCommand?.payload ?? new Uint8Array()
        )
        expect(samplerDesc).toMatchObject({
          magFilter: "linear",
          minFilter: "linear",
          mipmapFilter: "nearest",
          addressModeU: "clamp-to-edge",
          addressModeV: "clamp-to-edge",
          maxAnisotropy: 1,
        })

        const bindGroupCommands = findCommands(GPU_OP_CREATE_BIND_GROUP)
        expect(bindGroupCommands).toHaveLength(2)
        const bindGroups = bindGroupCommands.map((command) => ({
          handle: command.descriptor.handle,
          desc: decodeGpuDescriptor<GpuBindGroupDesc>(command.payload ?? new Uint8Array()),
        }))
        const constantsGroup = bindGroups.find((group) => group.desc.group === 0)
        const samplerGroup = bindGroups.find((group) => group.desc.group === 1)
        expect(constantsGroup?.desc.pipeline).toBe(pipelineCommand?.descriptor.handle)
        expect(constantsGroup?.desc.entries).toEqual([
          {
            binding: 0,
            kind: "buffer",
            handle: psFloatBuffer?.descriptor.handle,
            size: 3584,
          },
        ])
        expect(samplerGroup?.desc.pipeline).toBe(pipelineCommand?.descriptor.handle)
        expect(samplerGroup?.desc.entries).toEqual([
          {
            binding: 0,
            kind: "texture",
            handle: fixtureTexture?.descriptor.handle,
            dimension: "2d",
          },
          { binding: 1, kind: "sampler", handle: samplerCommand?.descriptor.handle },
        ])

        const drawCommands = findCommands(GPU_OP_DRAW_PRIMITIVES)
        expect(drawCommands).toHaveLength(1)
        const drawCommand = drawCommands[0]
        expect(drawCommand?.descriptor.handle).toBe(pipelineCommand?.descriptor.handle)
        const drawDesc = decodeGpuDescriptor<GpuDrawPrimitivesDesc>(
          drawCommand?.payload ?? new Uint8Array()
        )
        expect(drawDesc.pipeline).toBe(pipelineCommand?.descriptor.handle)
        expect(drawDesc.vertexBuffers).toEqual([
          { slot: 0, handle: vertexBuffer?.descriptor.handle, offset: 0 },
        ])
        expect(drawDesc.indexBuffer).toEqual({
          handle: indexBuffer?.descriptor.handle,
          format: "uint16",
          offset: 0,
        })
        expect(drawDesc.bindGroups).toEqual([
          { index: 0, handle: constantsGroup?.handle },
          { index: 1, handle: samplerGroup?.handle },
        ])
        expect(drawDesc.draw).toEqual({
          kind: "indexed",
          indexCount: 3,
          firstIndex: 0,
          baseVertex: 0,
        })
        expect(drawDesc.viewport).toEqual({
          x: 0,
          y: 0,
          width: 64,
          height: 64,
          minDepth: 0,
          maxDepth: 1,
        })
        expect(drawDesc.scissor).toBeUndefined()

        const clearIndex = opcodes.indexOf(GPU_OP_CLEAR)
        const drawIndex = opcodes.indexOf(GPU_OP_DRAW_PRIMITIVES)
        const presentIndex = opcodes.indexOf(GPU_OP_PRESENT)
        const lastWriteTextureIndex = opcodes.lastIndexOf(GPU_OP_WRITE_TEXTURE)
        expect(lastWriteTextureIndex).toBeGreaterThanOrEqual(0)
        expect(lastWriteTextureIndex).toBeLessThan(drawIndex)
        expect(clearIndex).toBeLessThan(drawIndex)
        expect(drawIndex).toBeLessThan(presentIndex)
        expect(opcodes.indexOf(GPU_OP_CREATE_SHADER_MODULE)).toBeLessThan(drawIndex)
        expect(opcodes.indexOf(GPU_OP_CREATE_RENDER_PIPELINE)).toBeLessThan(drawIndex)
        expect(opcodes.indexOf(GPU_OP_CREATE_BIND_GROUP)).toBeLessThan(drawIndex)
        expect(opcodes.indexOf(GPU_OP_CREATE_SAMPLER)).toBeLessThan(drawIndex)
      } finally {
        await result.host?.shutdown()
      }
    })
  }
)
