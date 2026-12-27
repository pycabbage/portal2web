import { describe, expect, it, vi } from "vitest"
import { parseManifest } from "../shared/manifest"
import { sha256Hex } from "../shared/sha256"
import { createSdlSharedBuffer, SdlSharedState } from "../host/sdl/sab"
import { SdlShim } from "../host/sdl/shim"
import { SteamShim } from "../host/steam/shim"
import { WasmMemory, createBumpAllocator } from "../host/sdl/memory"
import { assertNoRegionOverlap, createSharedRuntimeLayout } from "./shared-memory-layout"
import { UnresolvedWasmImportsError, WasmImportResolver, createHostLibcShims } from "./wasm-imports"
import {
  compileWasmOnce,
  SharedMemoryImageWriter,
  WasmIntegrityError,
  WasmModuleLoader,
} from "./wasm-loader"
import { computeTlsLayout, tlsModulesFromManifest } from "./tls-layout"
import type { WasmAssetSource } from "./wasm-loader"
import {
  getWasmFunction,
  hasWasmFunction,
  isSharedArrayBuffer,
  isWasmModuleInput,
} from "./wasm-helpers"
import { instantiateWorkerInstance } from "./wasm-worker-instance"
import { bootWasmFromManifest } from "./wasm-boot"
import { isRuntimeWorkerInitMessage } from "./worker-main"
import type { WorkerAdapter, WorkerPort } from "./worker-adapter"

// ---- minimal wasm binary builder for CP2 synthetic modules ----

const INIT_FLAG = 0x20_00
const MARKER = 0x21_00
const VERSION_FRAME = 0x22_00
const CLOCK_FRAME = 0x22_40
const CLOCK_TIMESPEC = 0x22_60
const ATTR_FRAME = 0x22_80
const ATTR_OBJ = 0x22_c0
const ATTR_OUT = 0x22_c4
const COUNTER = 0x23_00
const CTOR_COUNT = 0x23_10

const textEncoder = new TextEncoder()

function uleb(value: number): Array<number> {
  let v = value >>> 0
  const out: Array<number> = []
  do {
    let byte = v & 0x7f
    v >>>= 7
    if (v !== 0) {
      byte |= 0x80
    }
    out.push(byte)
  } while (v !== 0)
  return out
}

function sleb(value: number): Array<number> {
  let v = value | 0
  const out: Array<number> = []
  while (true) {
    const byte = v & 0x7f
    v >>= 7
    const done = (v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0)
    out.push(done ? byte : byte | 0x80)
    if (done) {
      return out
    }
  }
}

function bytesOf(value: string): Array<number> {
  return [...textEncoder.encode(value)]
}

function name(value: string): Array<number> {
  const bytes = bytesOf(value)
  return [...uleb(bytes.length), ...bytes]
}

function section(id: number, payload: Array<number>): Array<number> {
  return [id, ...uleb(payload.length), ...payload]
}

function vec(items: ReadonlyArray<Array<number>>): Array<number> {
  return [...uleb(items.length), ...items.flat()]
}

interface DefinedFunc {
  readonly name: string
  readonly params: number
  readonly results: number
  readonly body: Array<number>
}

interface ModuleSpec {
  readonly memoryImport?: boolean
  readonly functionImports?: ReadonlyArray<string>
  readonly functions?: ReadonlyArray<DefinedFunc>
  readonly exportStackPointer?: boolean
}

function buildModule(spec: ModuleSpec): Uint8Array {
  const typeKeys = new Map<string, number>()
  const types: Array<Array<number>> = []
  const typeFor = (params: number, results: number): number => {
    const key = `${params}:${results}`
    const existing = typeKeys.get(key)
    if (existing !== undefined) {
      return existing
    }
    const index = types.length
    typeKeys.set(key, index)
    const paramsVec = Array.from({ length: params }, () => 0x7f)
    const resultsVec = Array.from({ length: results }, () => 0x7f)
    types.push([0x60, ...uleb(params), ...paramsVec, ...uleb(results), ...resultsVec])
    return index
  }
  if (spec.memoryImport) {
    typeFor(1, 1)
  }
  const imports: Array<Array<number>> = []
  if (spec.memoryImport) {
    imports.push([...name("env"), ...name("memory"), 0x02, 0x03, ...uleb(1), ...uleb(65_536)])
  }
  for (const importName of spec.functionImports ?? []) {
    const typeIndex = typeFor(1, 1)
    imports.push([...name("env"), ...name(importName), 0x00, ...uleb(typeIndex)])
  }
  const functions = spec.functions ?? []
  const funcTypes = functions.map((fn) => typeFor(fn.params, fn.results))
  const chunks: Array<Array<number>> = [section(1, vec(types)), section(2, vec(imports))]
  chunks.push(section(3, vec(funcTypes.map((typeIndex) => [...uleb(typeIndex)]))))
  // globals: mutable i32 __stack_pointer
  if (spec.exportStackPointer) {
    chunks.push(section(6, vec([[0x7f, 0x01, 0x41, 0x00, 0x0b]])))
  }
  const importsFuncCount = (spec.functionImports ?? []).length
  const exports: Array<Array<number>> = []
  for (let index = 0; index < functions.length; index += 1) {
    const fn = functions[index]
    if (!fn) {
      continue
    }
    exports.push([...name(fn.name), 0x00, ...uleb(importsFuncCount + index)])
  }
  if (spec.exportStackPointer) {
    exports.push([...name("__stack_pointer"), 0x03, ...uleb(0)])
  }
  chunks.push(section(7, vec(exports)))
  const bodies = functions.map((fn) => {
    const body = [0x00, ...fn.body, 0x0b]
    return [...uleb(body.length), ...body]
  })
  chunks.push(section(10, vec(bodies)))
  return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...chunks.flat()])
}

function constI32(value: number): Array<number> {
  return [0x41, ...sleb(value)]
}

function loadI32(addr: number): Array<number> {
  return [...constI32(addr), 0x28, 0x02, 0x00]
}

function storeI32(addr: number, value: Array<number>): Array<number> {
  return [...constI32(addr), ...value, 0x36, 0x02, 0x00]
}

function atomicRmwAdd(addr: number, value: Array<number>): Array<number> {
  return [...constI32(addr), ...value, 0xfe, 0x1e, 0x02, 0x00]
}

function buildSyntheticRuntimeWasm(): Uint8Array {
  return buildModule({
    memoryImport: true,
    exportStackPointer: true,
    functions: [
      { name: "p2w_runtime_init", params: 1, results: 1, body: constI32(0) },
      { name: "p2w_runtime_attach", params: 1, results: 1, body: constI32(0) },
      { name: "p2w_runtime_version", params: 1, results: 1, body: constI32(1) },
      { name: "p2w_thread_begin", params: 1, results: 1, body: constI32(0) },
      { name: "p2w_thread_finish", params: 1, results: 1, body: constI32(0) },
    ],
  })
}

function buildSyntheticTargetWasm(options?: { readonly unknownImport?: boolean }): Uint8Array {
  const functionImports = [
    "p2w_runtime_version",
    "clock_gettime",
    "pthread_attr_init",
    "pthread_attr_setstacksize",
    "pthread_attr_getstacksize",
    ...(options?.unknownImport ? ["missing_symbol"] : []),
  ]
  const importCount = functionImports.length
  const initIndex = importCount
  const ctorsIndex = importCount + 1
  const versionIndex = functionImports.indexOf("p2w_runtime_version")
  const clockIndex = functionImports.indexOf("clock_gettime")
  const attrInitIndex = functionImports.indexOf("pthread_attr_init")
  const attrSetIndex = functionImports.indexOf("pthread_attr_setstacksize")
  const attrGetIndex = functionImports.indexOf("pthread_attr_getstacksize")

  const initBody = [
    ...constI32(INIT_FLAG),
    ...constI32(0),
    ...constI32(1),
    0xfe,
    0x48,
    0x02,
    0x00,
    0x45,
    0x04,
    0x40,
    ...storeI32(MARKER, constI32(42)),
    ...constI32(INIT_FLAG),
    ...constI32(2),
    0xfe,
    0x17,
    0x02,
    0x00,
    0x0b,
  ]
  const ctorsBody = [...atomicRmwAdd(CTOR_COUNT, constI32(1)), 0x1a]
  const probeBody = [
    ...storeI32(VERSION_FRAME + 4, constI32(0)),
    ...atomicRmwAdd(COUNTER, [
      0x20,
      0x00,
      ...constI32(VERSION_FRAME),
      0x10,
      ...uleb(versionIndex),
      0x6a,
    ]),
  ]
  void initIndex
  void ctorsIndex
  const clockProbeBody = [
    ...storeI32(CLOCK_FRAME, constI32(0)),
    ...storeI32(CLOCK_FRAME + 4, [0x20, 0x00]),
    ...storeI32(CLOCK_FRAME + 8, constI32(CLOCK_TIMESPEC)),
    ...constI32(CLOCK_FRAME),
    0x10,
    ...uleb(clockIndex),
    0x1a,
    ...loadI32(CLOCK_TIMESPEC + 4),
  ]
  const attrProbeBody = [
    ...storeI32(ATTR_FRAME, constI32(0)),
    ...storeI32(ATTR_FRAME + 4, constI32(ATTR_OBJ)),
    ...constI32(ATTR_FRAME),
    0x10,
    ...uleb(attrInitIndex),
    0x1a,
    ...storeI32(ATTR_FRAME, constI32(0)),
    ...storeI32(ATTR_FRAME + 4, constI32(ATTR_OBJ)),
    ...storeI32(ATTR_FRAME + 8, [0x20, 0x00]),
    ...constI32(ATTR_FRAME),
    0x10,
    ...uleb(attrSetIndex),
    0x1a,
    ...storeI32(ATTR_FRAME, constI32(0)),
    ...storeI32(ATTR_FRAME + 4, constI32(ATTR_OBJ)),
    ...storeI32(ATTR_FRAME + 8, constI32(ATTR_OUT)),
    ...constI32(ATTR_FRAME),
    0x10,
    ...uleb(attrGetIndex),
    0x1a,
    ...loadI32(ATTR_OUT),
  ]
  return buildModule({
    memoryImport: true,
    functionImports,
    exportStackPointer: true,
    functions: [
      { name: "__init_memory_once", params: 0, results: 0, body: initBody },
      { name: "__wasm_call_ctors", params: 0, results: 0, body: ctorsBody },
      { name: "probe", params: 1, results: 1, body: probeBody },
      { name: "clock_probe", params: 1, results: 1, body: clockProbeBody },
      { name: "attr_probe", params: 1, results: 1, body: attrProbeBody },
    ],
  })
}

function buildCallImportModule(
  importNames: ReadonlyArray<string>,
  exportedFns: ReadonlyArray<{
    readonly name: string
    readonly callIndex: number
    readonly argValues: ReadonlyArray<number>
  }>
): Uint8Array {
  const frame = 0x1_00
  return buildModule({
    memoryImport: true,
    functionImports: importNames,
    exportStackPointer: true,
    functions: exportedFns.map((entry) => {
      const body = [...storeI32(frame, constI32(0))]
      entry.argValues.forEach((arg, index) => {
        body.push(...storeI32(frame + 4 + index * 4, constI32(arg)))
      })
      body.push(...constI32(frame), 0x10, ...uleb(entry.callIndex))
      return {
        name: entry.name,
        params: 0,
        results: 1,
        body,
      }
    }),
  })
}

// ---- fake AssetFS / worker adapter ----

class MemoryAssetSource implements WasmAssetSource {
  private readonly wasm = new Map<string, Uint8Array>()
  private readonly images = new Map<string, Uint8Array>()

  putWasm(id: string, bytes: Uint8Array): void {
    this.wasm.set(id, bytes)
  }

  putImage(id: string, bytes: Uint8Array): void {
    this.images.set(id, bytes)
  }

  private slice(
    map: Map<string, Uint8Array>,
    id: string,
    offset: number,
    length?: number
  ): Uint8Array {
    const bytes = map.get(id)
    if (!bytes) {
      throw new Error(`missing asset ${id}`)
    }
    const end = length === undefined ? bytes.byteLength : offset + length
    return bytes.slice(offset, Math.min(end, bytes.byteLength))
  }

  readWasmSync(wasmId: string, offset = 0, length?: number): Uint8Array {
    return this.slice(this.wasm, wasmId, offset, length)
  }

  wasmSize(wasmId: string): number {
    const bytes = this.wasm.get(wasmId)
    if (!bytes) {
      throw new Error(`missing wasm ${wasmId}`)
    }
    return bytes.byteLength
  }

  readMemoryImageSync(wasmId: string, offset = 0, length?: number): Uint8Array {
    return this.slice(this.images, wasmId, offset, length)
  }

  memoryImageSize(wasmId: string): number {
    const bytes = this.images.get(wasmId)
    if (!bytes) {
      throw new Error(`missing memory image ${wasmId}`)
    }
    return bytes.byteLength
  }
}

interface SimulatedWorkerRecord {
  readonly workerId: number
  readonly targetModule: WebAssembly.Module
  readonly memory: WebAssembly.Memory
  readonly entryInstance: WebAssembly.Instance
  readonly probeArg: number
  readonly probeOld: number
  readonly attrResult: number
  readonly clockNsec: number
}

function createSimulatedWorkerAdapter(
  records: Array<SimulatedWorkerRecord>,
  workerClock?: (clockId: number) => bigint
): WorkerAdapter {
  let nextId = 0
  return {
    createWorker(): { readonly port: WorkerPort; terminate(): void } {
      const workerId = nextId
      nextId += 1
      let handler: ((message: unknown) => void) | null = null
      const port: WorkerPort = {
        postMessage(message) {
          if (!isRuntimeWorkerInitMessage(message)) {
            return
          }
          const init = message
          if (!isSharedArrayBuffer(init.memory.buffer)) {
            throw new Error("worker memory is not shared")
          }
          if (!isWasmModuleInput(init.targetModule)) {
            throw new Error("worker target is not a compiled WebAssembly.Module")
          }
          const instantiated = instantiateWorkerInstance({ ...init, clockNs: workerClock })
          const entry = instantiated.entryInstance
          const probeFn = getWasmFunction(entry, "probe")
          const probeArg = workerId + 1
          const probeOld = Number(probeFn(probeArg)) | 0
          const attrResult = hasWasmFunction(entry, "attr_probe")
            ? Number(getWasmFunction(entry, "attr_probe")(0x20_00 + workerId)) | 0
            : -1
          const clockNsec = hasWasmFunction(entry, "clock_probe")
            ? Number(getWasmFunction(entry, "clock_probe")(1)) | 0
            : -1
          records.push({
            workerId,
            targetModule: init.targetModule,
            memory: init.memory,
            entryInstance: entry,
            probeArg,
            probeOld,
            attrResult,
            clockNsec,
          })
          handler?.({ type: "ready", workerId, runtimeVersion: 1 })
        },
        onMessage(nextHandler) {
          handler = nextHandler
        },
        onError() {},
        close() {},
      }
      return {
        port,
        terminate() {},
      }
    },
  }
}

interface TargetOverrides {
  readonly initialPages?: number
  readonly maxPages?: number
  readonly dataInit?: "active" | "host-image-once" | "passive-once"
  readonly initFlagAddr?: number
  readonly ctorsExport?: string
  readonly memoryInitExport?: string
}

async function buildManifestWithEntries(entries: {
  readonly runtimeBytes: Uint8Array
  readonly targetBytes: Uint8Array
  readonly target?: TargetOverrides
  readonly memoryImage?: Uint8Array
}): Promise<{ manifest: ReturnType<typeof parseManifest>; source: MemoryAssetSource }> {
  const source = new MemoryAssetSource()
  source.putWasm("runtime-threads", entries.runtimeBytes)
  source.putWasm("engine", entries.targetBytes)
  const memoryImage = entries.memoryImage
    ? {
        key: "wasm/engine.mem",
        size: entries.memoryImage.byteLength,
        sha256: await sha256Hex(entries.memoryImage),
        priority: "critical" as const,
        offset: 0x40_00,
      }
    : undefined
  if (entries.memoryImage) {
    source.putImage("engine", entries.memoryImage)
  }
  const targetEntryBase = {
    id: "engine",
    key: "wasm/engine.wasm",
    size: entries.targetBytes.byteLength,
    sha256: await sha256Hex(entries.targetBytes),
    priority: "critical" as const,
    abi: "wasm32-unknown-unknown",
    role: "lifted" as const,
    ...entries.target,
  }
  const targetEntry = memoryImage ? { ...targetEntryBase, memoryImage } : targetEntryBase
  const manifest = parseManifest({
    schemaVersion: 1,
    release: "cp2-test",
    wasm: [
      {
        id: "runtime-threads",
        key: "wasm/runtime-threads.wasm",
        size: entries.runtimeBytes.byteLength,
        sha256: await sha256Hex(entries.runtimeBytes),
        priority: "critical",
        abi: "wasm32-unknown-unknown",
        role: "runtime",
      },
      targetEntry,
    ],
    assets: [],
  })
  return { manifest, source }
}

const testClock = (clockId: number): bigint =>
  clockId === 1 ? 123_456_789_000n : 1_700_000_000_000_000_000n

describe("CP2 manifest -> wasm loader -> shared boot", () => {
  it("validates, reads via AssetFS, verifies SHA-256 and compiles each module once", async () => {
    const runtimeBytes = buildSyntheticRuntimeWasm()
    const targetBytes = buildSyntheticTargetWasm()
    const source = new MemoryAssetSource()
    source.putWasm("runtime-threads", runtimeBytes)
    source.putWasm("engine", targetBytes)
    const manifest = parseManifest({
      schemaVersion: 1,
      release: "cp2",
      wasm: [
        {
          id: "runtime-threads",
          key: "wasm/runtime-threads.wasm",
          size: runtimeBytes.byteLength,
          sha256: await sha256Hex(runtimeBytes),
          priority: "critical",
          abi: "wasm32",
          role: "runtime",
        },
        {
          id: "engine",
          key: "wasm/engine.wasm",
          size: targetBytes.byteLength,
          sha256: await sha256Hex(targetBytes),
          priority: "critical",
          abi: "wasm32",
          role: "lifted",
          initialPages: 16,
          maxPages: 256,
          dataInit: "passive-once",
          initFlagAddr: INIT_FLAG,
          ctorsExport: "__wasm_call_ctors",
          memoryInitExport: "__init_memory_once",
        },
      ],
      assets: [],
    })
    const engine = manifest.wasm.find((entry) => entry.id === "engine")
    if (!engine) {
      throw new Error("missing engine entry")
    }
    let compiles = 0
    const loader = new WasmModuleLoader(source, {
      compile: async (bytes) => {
        compiles += 1
        return WebAssembly.compile(bytes)
      },
    })
    const first = await loader.loadModule(engine)
    expect(first.module).toBeInstanceOf(WebAssembly.Module)
    expect(first.fromCache).toBe(false)
    expect(first.sha256).toBe(engine.sha256)
    const second = await loader.loadModule(engine)
    expect(second.fromCache).toBe(true)
    expect(second.module).toBe(first.module)
    expect(compiles).toBe(1)
    expect(loader.stats.modulesCompiled).toBe(1)

    // Tampered blob fails integrity before compile.
    const tampered = new Uint8Array(targetBytes)
    tampered[8] = (tampered[8] ?? 0) ^ 0xff
    source.putWasm("engine", tampered)
    const loader2 = new WasmModuleLoader(source)
    await expect(loader2.loadModule(engine)).rejects.toBeInstanceOf(WasmIntegrityError)
  })

  it("boots synthetic target on 2 Worker instances, binds imports and calls once-init exactly once", async () => {
    const runtimeBytes = buildSyntheticRuntimeWasm()
    const targetBytes = buildSyntheticTargetWasm()
    const source = new MemoryAssetSource()
    source.putWasm("runtime-threads", runtimeBytes)
    source.putWasm("engine", targetBytes)
    const manifest = parseManifest({
      schemaVersion: 1,
      release: "cp2",
      wasm: [
        {
          id: "runtime-threads",
          key: "wasm/runtime-threads.wasm",
          size: runtimeBytes.byteLength,
          sha256: await sha256Hex(runtimeBytes),
          priority: "critical",
          abi: "wasm32",
          role: "runtime",
        },
        {
          id: "engine",
          key: "wasm/engine.wasm",
          size: targetBytes.byteLength,
          sha256: await sha256Hex(targetBytes),
          priority: "critical",
          abi: "wasm32",
          role: "lifted",
          initialPages: 16,
          maxPages: 256,
          dataInit: "passive-once",
          initFlagAddr: INIT_FLAG,
          ctorsExport: "__wasm_call_ctors",
          memoryInitExport: "__init_memory_once",
        },
      ],
      assets: [],
    })
    let compiles = 0
    const loader = new WasmModuleLoader(source, {
      compile: async (bytes) => {
        compiles += 1
        return WebAssembly.compile(bytes)
      },
    })
    const workerRecords: Array<SimulatedWorkerRecord> = []
    const adapter = createSimulatedWorkerAdapter(workerRecords, testClock)
    const result = await bootWasmFromManifest({
      manifest,
      assetFS: source,
      loader,
      poolSize: 2,
      workerAdapter: adapter,
      workerScript: "simulated-worker.js",
      clock: testClock,
      maxThreads: 4,
      stackSize: 64 * 1024,
      serviceStackSize: 16 * 1024,
      userAreaSize: 4096,
    })
    expect(result.status).toBe("ready")
    expect(result.layout?.initialPages).toBeGreaterThanOrEqual(16)
    expect(result.layout?.maximumPages).toBe(256)
    expect(result.unresolvedImports).toEqual([])
    expect(result.importPlans).toHaveLength(1)
    const kinds =
      result.importPlans[0]?.bindings.map((binding) => `${binding.name}:${binding.kind}`) ?? []
    expect(kinds).toContain("memory:memory")
    expect(kinds).toContain("p2w_runtime_version:runtime")
    expect(kinds).toContain("clock_gettime:host")
    expect(kinds).toContain("pthread_attr_init:host")
    expect(result.bootEvents).toEqual([
      "memory-created",
      "compiled:runtime-threads",
      "compiled:engine",
      "imports-resolved",
      "target-instantiated",
      "pool-warmed",
      "target-init-once",
    ])
    expect(result.init).toEqual({ memoryInitCalled: true, ctorsCalled: true })
    expect(workerRecords).toHaveLength(2)
    expect(workerRecords[0]?.targetModule).toBe(result.targetModules[0]?.module)
    expect(workerRecords[1]?.targetModule).toBe(workerRecords[0]?.targetModule)
    expect(workerRecords[0]?.memory).toBe(result.host?.memory)
    expect(workerRecords[0]?.probeOld).toBe(0)
    expect(workerRecords[1]?.probeOld).toBe(2)
    expect(workerRecords[0]?.attrResult).toBe(0x20_00)
    expect(workerRecords[1]?.attrResult).toBe(0x20_01)
    expect(workerRecords[0]?.clockNsec).toBe(456_789_000)
    expect(workerRecords[1]?.clockNsec).toBe(456_789_000)

    const ints = new Int32Array(result.layout?.buffer ?? new SharedArrayBuffer(4))
    expect(ints[COUNTER / 4]).toBe(5)
    const mainOld = result.host?.callTarget("probe", 10)
    expect(mainOld).toBe(5)
    expect(ints[COUNTER / 4]).toBe(16)
    expect(ints[INIT_FLAG / 4]).toBe(2)
    expect(ints[MARKER / 4]).toBe(42)
    expect(ints[CTOR_COUNT / 4]).toBe(1)

    // Clock host shim: CLOCK_MONOTONIC and CLOCK_REALTIME both write timespec.
    expect(result.host?.callTarget("clock_probe", 1)).toBe(456_789_000)
    expect(ints[CLOCK_TIMESPEC / 4]).toBe(123)
    expect(result.host?.callTarget("clock_probe", 0)).toBe(0)
    expect(ints[CLOCK_TIMESPEC / 4]).toBe(1_700_000_000)
    // pthread_attr_* host shim round-trip (CP1 attr exports win if present in runtime).
    expect(result.host?.callTarget("attr_probe", 0x3_01_23)).toBe(0x3_01_23)
    // Calling once-init again from a worker leaves data/ctor count untouched.
    const workerInstance = workerRecords[0]?.entryInstance
    if (workerInstance && hasWasmFunction(workerInstance, "__init_memory_once")) {
      const initAgain = getWasmFunction(workerInstance, "__init_memory_once")
      initAgain()
    }
    expect(ints[MARKER / 4]).toBe(42)
    expect(ints[INIT_FLAG / 4]).toBe(2)
    expect(ints[CTOR_COUNT / 4]).toBe(1)

    expect(compiles).toBe(2)
    const cached = await loader.loadModule(
      manifest.wasm[1] ?? {
        id: "engine",
        key: "wasm/engine.wasm",
        size: targetBytes.byteLength,
        sha256: await sha256Hex(targetBytes),
        priority: "critical",
        abi: "wasm32",
      }
    )
    expect(cached.fromCache).toBe(true)
    expect(compiles).toBe(2)
    // V13: browser main thread cannot block in wasm memory.atomic.wait.
    vi.stubGlobal("window", {})
    vi.stubGlobal("document", {})
    try {
      expect(() => result.host?.callTarget("probe", 1)).toThrow(/Atomics\.wait/)
    } finally {
      vi.unstubAllGlobals()
    }
    await result.host?.shutdown()
  })

  it("supports empty manifests and HostImageOnce memory images before compile", async () => {
    const empty = parseManifest({
      schemaVersion: 1,
      release: "empty",
      wasm: [],
      assets: [],
    })
    const emptySource = new MemoryAssetSource()
    const emptyResult = await bootWasmFromManifest({ manifest: empty, assetFS: emptySource })
    expect(emptyResult.status).toBe("empty")
    expect(emptyResult.bootEvents).toEqual(["empty-manifest"])

    const runtimeBytes = buildSyntheticRuntimeWasm()
    const targetBytes = buildSyntheticTargetWasm()
    const image = new Uint8Array(128)
    for (let index = 0; index < image.length; index += 1) {
      image[index] = (index * 7) & 0xff
    }
    const { manifest, source } = await buildManifestWithEntries({
      runtimeBytes,
      targetBytes,
      target: {
        initialPages: 16,
        maxPages: 256,
        dataInit: "host-image-once",
        ctorsExport: "__wasm_call_ctors",
      },
      memoryImage: image,
    })
    const loader = new WasmModuleLoader(source)
    const result = await bootWasmFromManifest({
      manifest,
      assetFS: source,
      loader,
      poolSize: 0,
      maxThreads: 4,
      stackSize: 64 * 1024,
      serviceStackSize: 16 * 1024,
      userAreaSize: 4096,
    })
    expect(result.status).toBe("ready")
    expect(result.memoryImages).toHaveLength(1)
    expect(result.bootEvents.slice(0, 4)).toEqual([
      "memory-created",
      "memory-image:engine",
      "compiled:runtime-threads",
      "compiled:engine",
    ])
    const memoryBytes = new Uint8Array(result.layout?.buffer ?? new SharedArrayBuffer(4))
    expect(Array.from(memoryBytes.slice(0x40_00, 0x40_00 + image.length))).toEqual([...image])
    expect(loader.stats.memoryImagesLoaded).toBe(1)
    await result.host?.shutdown()

    // Memory-image collision detection.
    const layout = createSharedRuntimeLayout({
      poolSize: 0,
      maxThreads: 2,
      stackSize: 32 * 1024,
      serviceStackSize: 8 * 1024,
      staticImageBytes: 256,
    })
    const writer = new SharedMemoryImageWriter(layout)
    const entry = manifest.wasm[1]
    if (!entry) {
      throw new Error("missing image entry")
    }
    writer.write({
      entry,
      bytes: new Uint8Array(64),
      offset: 0,
      sha256: "a".repeat(64),
      readMs: 0,
      verifyMs: 0,
    })
    expect(() =>
      writer.write({
        entry,
        bytes: new Uint8Array(64),
        offset: 32,
        sha256: "b".repeat(64),
        readMs: 0,
        verifyMs: 0,
      })
    ).toThrow(/collision/)
    expect(() =>
      createSharedRuntimeLayout({
        poolSize: 0,
        layoutBase: 4096,
        staticImageBytes: 8192,
      })
    ).toThrow(/collision/)
    expect(() =>
      createSharedRuntimeLayout({
        poolSize: 0,
        initialPages: 1,
        maxPages: 1,
        layoutBase: 8 * 1024 * 1024,
      })
    ).toThrow(/exceeds maximum/)
    expect(() =>
      assertNoRegionOverlap([
        { name: "a", start: 0, end: 16 },
        { name: "b", start: 8, end: 32 },
      ])
    ).toThrow(/collision/)
  })

  it("lists unresolved imports at boot and traps only when stub policy is selected", async () => {
    const runtimeBytes = buildSyntheticRuntimeWasm()
    const targetBytes = buildSyntheticTargetWasm({ unknownImport: true })
    const { manifest, source } = await buildManifestWithEntries({
      runtimeBytes,
      targetBytes,
      target: {
        maxPages: 256,
        dataInit: "passive-once",
        initFlagAddr: INIT_FLAG,
      },
    })
    await expect(
      bootWasmFromManifest({
        manifest,
        assetFS: source,
        poolSize: 0,
        maxThreads: 4,
        stackSize: 64 * 1024,
        serviceStackSize: 16 * 1024,
        userAreaSize: 4096,
      })
    ).rejects.toThrow(UnresolvedWasmImportsError)
    await expect(
      bootWasmFromManifest({
        manifest,
        assetFS: source,
        poolSize: 0,
        maxThreads: 4,
        stackSize: 64 * 1024,
        serviceStackSize: 16 * 1024,
        userAreaSize: 4096,
      })
    ).rejects.toThrow(/env\.missing_symbol/)

    const calls: Array<string> = []
    const stubbed = await bootWasmFromManifest({
      manifest,
      assetFS: source,
      poolSize: 0,
      unresolvedPolicy: "stub",
      onUnresolvedCall: (item) => calls.push(item.name),
      maxThreads: 4,
      stackSize: 64 * 1024,
      serviceStackSize: 16 * 1024,
      userAreaSize: 4096,
    })
    expect(stubbed.unresolvedImports.map((item) => item.name)).toContain("missing_symbol")
    expect(stubbed.unresolvedImports).toHaveLength(1)
    await stubbed.host?.shutdown()
  })
})

describe("CP2 import binding layer", () => {
  it("binds cdecl host dispatch functions and wraps SDL/Steam shims over shared memory", async () => {
    const sharedMemory = new WebAssembly.Memory({ initial: 2, maximum: 8, shared: true })
    const view = new WasmMemory(sharedMemory)
    const allocator = createBumpAllocator(view, 4096, 48 * 1024)
    const resolver = new WasmImportResolver({
      sdlImports: new SdlShim({
        memory: view,
        shared: new SdlSharedState(createSdlSharedBuffer()),
        allocator,
      }).imports,
      steamImports: new SteamShim({ memory: view, allocator }).imports,
      hostFunctions: {
        host_add: (esp, ctx) => {
          const a = ctx.readArg(esp, 0)
          const b = ctx.readArg(esp, 1)
          return (a + b) | 0
        },
      },
    })
    const moduleBytes = buildCallImportModule(
      ["host_add", "SDL_Init", "SDL_WasInit", "SteamAPI_GetHSteamPipe", "clock_gettime"],
      [
        { name: "call_host_add", callIndex: 0, argValues: [3, 4] },
        { name: "call_sdl_init", callIndex: 1, argValues: [0x20] },
        { name: "call_sdl_was_init", callIndex: 2, argValues: [0] },
        { name: "call_steam_pipe", callIndex: 3, argValues: [] },
        { name: "call_clock", callIndex: 4, argValues: [1, 0x8_00] },
      ]
    )
    const module = await WebAssembly.compile(moduleBytes)
    const plan = resolver.plan(module)
    expect(plan.unresolved).toEqual([])
    const imports = resolver.instantiateImportObject(plan, { memory: sharedMemory })
    const instance = new WebAssembly.Instance(module, imports)
    const callHostAdd = getWasmFunction(instance, "call_host_add")
    const callSdlInit = getWasmFunction(instance, "call_sdl_init")
    const callSdlWasInit = getWasmFunction(instance, "call_sdl_was_init")
    const callSteamPipe = getWasmFunction(instance, "call_steam_pipe")
    const callClock = getWasmFunction(instance, "call_clock")
    expect(Number(callHostAdd())).toBe(7)
    expect(Number(callSdlInit())).toBe(0)
    expect(Number(callSdlWasInit())).toBe(0x20)
    expect(Number(callSteamPipe())).toBe(1)
    expect(Number(callClock())).toBe(0)
    const iv = new DataView(sharedMemory.buffer)
    expect(iv.getUint32(0x8_04, true)).toBeGreaterThan(0)
  })

  it("reports unresolved imports by name and supports trap stubs with call recording", async () => {
    const module = await WebAssembly.compile(
      buildCallImportModule(
        ["missing_symbol"],
        [{ name: "call_missing", callIndex: 0, argValues: [] }]
      )
    )
    expect(() => new WasmImportResolver().plan(module)).toThrow(UnresolvedWasmImportsError)
    try {
      new WasmImportResolver().plan(module)
    } catch (error) {
      expect(error).toBeInstanceOf(UnresolvedWasmImportsError)
      expect(error).toMatchObject({
        unresolved: [{ module: "env", name: "missing_symbol", kind: "function" }],
      })
      expect(error).toBeTruthy()
    }
    const calls: Array<string> = []
    const resolver = new WasmImportResolver({
      unresolvedPolicy: "stub",
      onUnresolvedCall: (item) => calls.push(item.name),
    })
    const plan = resolver.plan(module)
    expect(plan.unresolved).toHaveLength(1)
    const sharedMemory = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true })
    const instance = new WebAssembly.Instance(
      module,
      resolver.instantiateImportObject(plan, { memory: sharedMemory })
    )
    const callMissing = getWasmFunction(instance, "call_missing")
    expect(() => callMissing()).toThrow(/missing_symbol/)
    expect(calls).toEqual(["missing_symbol"])
  })

  it("extends the host libc shim subset used by real lifted modules", () => {
    const memory = new WebAssembly.Memory({ initial: 2, maximum: 4, shared: true })
    const view = new WasmMemory(memory)
    const allocator = createBumpAllocator(view, 0x40_00, 16 * 1024)
    const ctx = {
      memory,
      view,
      readArg: (esp: number, index: number) => view.u32(esp + 4 + index * 4),
      readU32: (ptr: number) => view.u32(ptr),
      writeU32: (ptr: number, value: number) => view.setU32(ptr, value),
      readU64: (ptr: number) => BigInt(view.u32(ptr)) | (BigInt(view.u32(ptr + 4)) << 32n),
      writeU64: (ptr: number, value: bigint) => {
        view.setU32(ptr, Number(value & 0xff_ff_ff_ffn))
        view.setU32(ptr + 4, Number((value >> 32n) & 0xff_ff_ff_ffn))
      },
      clockNs: (clockId: number) => (clockId === 1 ? 1_000_000_000n : 2_000_000_000n),
    }
    const shims = createHostLibcShims({ allocator, clockNs: ctx.clockNs })
    const frame = 0x1_00
    view.writeBytes(0x2_00, new TextEncoder().encode("hello\0"))
    view.writeBytes(0x3_00, new Uint8Array(8))
    view.setU32(frame + 4, 0x3_00)
    view.setU32(frame + 8, 0x2_00)
    view.setU32(frame + 12, 6)
    expect(shims.memcpy?.(frame, ctx)).toBe(0x3_00)
    expect(shims.memmove?.(frame, ctx)).toBe(0x3_00)
    expect(view.readCString(0x3_00)).toBe("hello")
    view.setU32(frame + 4, 0x4_00)
    view.setU32(frame + 8, 0x41)
    view.setU32(frame + 12, 4)
    expect(shims.memset?.(frame, ctx)).toBe(0x4_00)
    expect(view.bytes.slice(0x4_00, 0x4_04)).toEqual(new Uint8Array([0x41, 0x41, 0x41, 0x41]))
    view.setU32(frame + 4, 0x2_00)
    expect(shims.strlen?.(frame, ctx)).toBe(5)
    view.setU32(frame + 4, 0x3_00)
    view.setU32(frame + 8, 0x2_00)
    expect(shims.strcmp?.(frame, ctx)).toBe(0)
    view.setU32(frame + 4, 32)
    const first = shims.malloc?.(frame, ctx) ?? 0
    expect(first).toBeGreaterThanOrEqual(0x40_00)
    view.setU32(frame + 4, first)
    view.bytes[first] = 0x7a
    view.setU32(frame + 8, 64)
    const next = shims.realloc?.(frame, ctx) ?? 0
    expect(next).toBeGreaterThanOrEqual(0x40_00)
    expect(view.bytes[next]).toBe(0x7a)
    view.setU32(frame + 4, next)
    expect(shims.free?.(frame, ctx)).toBe(0)
    view.setU32(frame + 4, 1)
    view.setU32(frame + 8, 0x5_00)
    expect(shims.clock_gettime?.(frame, ctx)).toBe(0)
    expect(view.u32(0x5_00)).toBe(1)
    expect(view.u32(0x5_04)).toBe(0)
  })

  it("uses compileStreaming when preferred and falls back to compile on failure", async () => {
    const bytes = buildSyntheticRuntimeWasm()
    const calls: Array<string> = []
    const streamingModule = await WebAssembly.compile(bytes)
    const succeeded = await compileWasmOnce(bytes, {
      preferStreaming: true,
      streamingCompile: async (response) => {
        calls.push("streaming")
        expect(await response.arrayBuffer()).toBeTruthy()
        return streamingModule
      },
      fallbackCompile: async (input) => {
        calls.push("plain")
        return WebAssembly.compile(input)
      },
    })
    expect(succeeded).toBe(streamingModule)
    expect(calls).toEqual(["streaming"])

    const fallbackCalls: Array<string> = []
    const fallbackErrors: Array<unknown> = []
    const fallbackModule = await compileWasmOnce(bytes, {
      preferStreaming: true,
      streamingCompile: async () => {
        fallbackCalls.push("streaming")
        throw new Error("streaming failed")
      },
      fallbackCompile: async (input) => {
        fallbackCalls.push("plain")
        return WebAssembly.compile(input)
      },
      onStreamingFallback: (error) => fallbackErrors.push(error),
    })
    expect(fallbackModule).toBeInstanceOf(WebAssembly.Module)
    expect(fallbackCalls).toEqual(["streaming", "plain"])
    expect(fallbackErrors).toHaveLength(1)

    await expect(
      compileWasmOnce(bytes, {
        preferStreaming: true,
        streamingCompile: async () => {
          throw new Error("no fallback")
        },
        fallbackCompile: async (input) => WebAssembly.compile(input),
        fallbackOnStreamingError: false,
      })
    ).rejects.toThrow(/no fallback/)

    // Real WebAssembly.compileStreaming path (Node supports Response + wasm streaming).
    const real = await compileWasmOnce(bytes, { preferStreaming: true })
    expect(real).toBeInstanceOf(WebAssembly.Module)
  })

  it("builds runtime TLS layout from manifest tls modules and validates tpOffset", async () => {
    const runtimeBytes = buildSyntheticRuntimeWasm()
    const targetBytes = buildSyntheticTargetWasm()
    const { manifest, source } = await buildManifestWithEntries({
      runtimeBytes,
      targetBytes,
      target: {
        initialPages: 16,
        maxPages: 512,
        dataInit: "passive-once",
        initFlagAddr: INIT_FLAG,
      },
    })
    const withTls = parseManifest({
      ...manifest,
      wasm: manifest.wasm.map((entry) =>
        entry.id === "engine"
          ? {
              ...entry,
              tls: { moduleId: 0, tpOffset: -32, tdata: "", tdataSize: 0, tbssSize: 20, align: 4 },
            }
          : entry
      ),
    })
    const specs = tlsModulesFromManifest(withTls)
    expect(specs[0]?.tbssSize).toBe(20)
    expect(computeTlsLayout(specs).modules[0]?.tpoff).toBe(-32)
    const result = await bootWasmFromManifest({
      manifest: withTls,
      assetFS: source,
      poolSize: 0,
      maxThreads: 4,
      stackSize: 64 * 1024,
      serviceStackSize: 16 * 1024,
      userAreaSize: 4096,
    })
    expect(result.layout?.tlsLayout.modules[0]?.align).toBe(16)
    expect(result.layout?.tlsLayout.modules[0]?.tpoff).toBe(-32)
    await result.host?.shutdown()

    const badTpOffset = parseManifest({
      ...manifest,
      wasm: manifest.wasm.map((entry) =>
        entry.id === "engine"
          ? {
              ...entry,
              tls: { moduleId: 0, tpOffset: -16, tdata: "", tdataSize: 0, tbssSize: 20, align: 4 },
            }
          : entry
      ),
    })
    expect(() => tlsModulesFromManifest(badTpOffset)).toThrow(/does not match computed/)
  })

  it("maps runtime exports with precedence and includes clock_gettime(CLOCK_MONOTONIC) + pthread_attr_*", async () => {
    const sharedMemory = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true })
    const module = await WebAssembly.compile(
      buildCallImportModule(
        ["p2w_runtime_version", "clock_gettime", "pthread_attr_init", "pthread_attr_setstacksize"],
        [
          { name: "call_version", callIndex: 0, argValues: [] },
          { name: "call_clock", callIndex: 1, argValues: [1, 0x9_00] },
          { name: "call_attr_init", callIndex: 2, argValues: [0xa_00] },
          { name: "call_attr_set", callIndex: 3, argValues: [0xa_00, 0x12_34] },
        ]
      )
    )
    const resolver = new WasmImportResolver({
      runtimeExportNames: new Set(["p2w_runtime_version"]),
      clockNs: (clockId) => (clockId === 1 ? 987_654_321_000n : 1_700_000_000_000_000_000n),
    })
    const plan = resolver.plan(module)
    expect(plan.bindings.find((item) => item.name === "p2w_runtime_version")?.kind).toBe("runtime")
    expect(plan.bindings.find((item) => item.name === "clock_gettime")?.kind).toBe("host")
    const instance = new WebAssembly.Instance(
      module,
      resolver.instantiateImportObject(plan, {
        memory: sharedMemory,
        runtimeExports: { p2w_runtime_version: () => 7 },
      })
    )
    const callVersion = getWasmFunction(instance, "call_version")
    const callClock = getWasmFunction(instance, "call_clock")
    const callAttrInit = getWasmFunction(instance, "call_attr_init")
    const callAttrSet = getWasmFunction(instance, "call_attr_set")
    expect(Number(callVersion())).toBe(7)
    expect(Number(callClock())).toBe(0)
    const iv = new DataView(sharedMemory.buffer)
    expect(iv.getUint32(0x9_00, true)).toBe(987)
    expect(iv.getUint32(0x9_04, true)).toBe(654_321_000)
    expect(Number(callAttrInit())).toBe(0)
    expect(Number(callAttrSet())).toBe(0)
    expect(iv.getUint32(0xa_00, true)).toBe(0x12_34)
  })

  it("provides minimal stdio/fs/dl shims for all 39 .so imports with safe fallback semantics", () => {
    const memory = new WebAssembly.Memory({ initial: 2, maximum: 4, shared: true })
    const view = new WasmMemory(memory)
    const allocator = createBumpAllocator(view, 0x40_00, 16 * 1024)
    const ctx = {
      memory,
      view,
      readArg: (esp: number, index: number) => view.u32(esp + 4 + index * 4),
      readU32: (ptr: number) => view.u32(ptr),
      writeU32: (ptr: number, value: number) => view.setU32(ptr, value),
      readU64: (ptr: number) => BigInt(view.u32(ptr)) | (BigInt(view.u32(ptr + 4)) << 32n),
      writeU64: (ptr: number, value: bigint) => {
        view.setU32(ptr, Number(value & 0xff_ff_ff_ffn))
        view.setU32(ptr + 4, Number((value >> 32n) & 0xff_ff_ff_ffn))
      },
      clockNs: () => 0n,
    }
    const shims = createHostLibcShims({ allocator, clockNs: ctx.clockNs })
    const required = [
      "dlopen",
      "dlsym",
      "dlclose",
      "dlmopen",
      "dlerror",
      "dladdr",
      "dl_iterate_phdr",
      "chdir",
      "getcwd",
      "__fprintf_chk",
      "__snprintf_chk",
      "__vsnprintf_chk",
      "vsprintf",
      "fdopen",
      "feof",
      "ferror",
      "fflush",
      "fileno",
      "fseek",
      "ftell",
      "getc",
      "putc",
      "setvbuf",
      "sscanf",
      "vasprintf",
      "vfprintf",
      "creat",
      "ftruncate",
      "getrusage",
      "lseek",
      "madvise",
      "mmap",
      "mprotect",
      "munmap",
      "pathconf",
      "sysconf",
      "strerror",
    ]
    for (const name of required) {
      expect(typeof shims[name], name).toBe("function")
    }
    const frame = 0x1_00
    // dlopen returns a non-NULL pseudo handle, dlsym -> NULL, dlclose -> 0.
    const dlHandle = shims.dlopen?.(frame, ctx) ?? 0
    expect(dlHandle).not.toBe(0)
    expect(shims.dlopen?.(frame, ctx)).not.toBe(dlHandle)
    expect(shims.dlsym?.(frame, ctx)).toBe(0)
    expect(shims.dlclose?.(frame, ctx)).toBe(0)
    expect(shims.dlmopen?.(frame, ctx)).not.toBe(0)
    expect(shims.dlerror?.(frame, ctx)).toBe(0)
    expect(shims.chdir?.(frame, ctx)).toBe(-1)
    view.setU32(frame + 8, 0x9_80)
    view.bytes.fill(0x33, 0x9_80, 0x9_90)
    expect(shims.dladdr?.(frame, ctx)).toBe(0)
    expect(view.bytes.slice(0x9_80, 0x9_90)).toEqual(new Uint8Array(16))
    // stdio fallback: feof=1 so fread loops terminate; formatting NULs output.
    expect(shims.feof?.(frame, ctx)).toBe(1)
    expect(shims.ferror?.(frame, ctx)).toBe(0)
    expect(shims.fflush?.(frame, ctx)).toBe(0)
    expect(shims.fseek?.(frame, ctx)).toBe(-1)
    expect(shims.ftell?.(frame, ctx)).toBe(-1)
    expect(shims.fileno?.(frame, ctx)).toBe(-1)
    expect(shims.getc?.(frame, ctx)).toBe(-1)
    view.setU32(frame + 4, 0x5_00)
    view.setU32(frame + 8, 0x20)
    view.bytes[0x5_00] = 0x41
    expect(shims.snprintf?.(frame, ctx)).toBe(0)
    expect(view.bytes[0x5_00]).toBe(0)
    view.setU32(frame + 4, 0x6_00)
    view.setU32(frame + 8, 0x7_00)
    view.setU32(frame + 12, 0x8_00)
    expect(shims.sscanf?.(frame, ctx)).toBe(0)
    expect(shims.vasprintf?.(frame, ctx)).toBe(-1)
    expect(view.u32(0x6_00)).toBe(0)
    // fs/memory fallbacks.
    view.setU32(frame + 4, 30)
    expect(shims.sysconf?.(frame, ctx)).toBe(4096)
    view.setU32(frame + 4, 84)
    expect(shims.sysconf?.(frame, ctx)).toBe(4)
    view.setU32(frame + 4, 85)
    expect(shims.sysconf?.(frame, ctx)).toBe(65_536)
    expect(shims.mmap?.(frame, ctx)).toBe(-1)
    expect(shims.munmap?.(frame, ctx)).toBe(0)
    expect(shims.mprotect?.(frame, ctx)).toBe(0)
    expect(shims.madvise?.(frame, ctx)).toBe(0)
    expect(shims.pathconf?.(frame, ctx)).toBe(-1)
    expect(shims.lseek?.(frame, ctx)).toBe(-1)
    expect(shims.creat?.(frame, ctx)).toBe(-1)
    view.setU32(frame + 4, 0)
    view.setU32(frame + 8, 0x9_00)
    view.bytes.fill(0x7f, 0x9_00, 0x9_48)
    expect(shims.getrusage?.(frame, ctx)).toBe(0)
    expect(view.bytes.slice(0x9_00, 0x9_48)).toEqual(new Uint8Array(72))
    view.setU32(frame + 4, 2)
    const strerror = shims.strerror?.(frame, ctx) ?? 0
    expect(strerror).toBeGreaterThan(0)
    expect(view.readCString(strerror)).toMatch(/No such file/)
    view.setU32(frame + 4, 0x2_00)
    view.writeBytes(0x2_00, new TextEncoder().encode("msgid\0"))
    expect(shims.gettext?.(frame, ctx)).toBe(0x2_00)
  })
})
