import type { AssetManifest, WasmModuleEntry } from "../shared/manifest.ts"
import type { HostAllocator } from "../host/sdl/memory.ts"
import { DEFAULT_LAYOUT_BASE, createSharedRuntimeLayout } from "./shared-memory-layout.ts"
import type { SharedRuntimeLayout } from "./shared-memory-layout.ts"
import { RuntimeHost } from "./runtime-host.ts"
import type { TargetOnceInitResult, WasmInput } from "./runtime-host.ts"
import {
  getWasmFunction,
  hasWasmFunction,
  isArrayBufferInput,
  isWasmModuleInput,
} from "./wasm-helpers.ts"
import { WasmModuleLoader, compileWasmOnce, SharedMemoryImageWriter } from "./wasm-loader.ts"
import type { LoadedMemoryImage, LoadedWasmModule, WasmAssetSource } from "./wasm-loader.ts"
import {
  WasmImportResolver,
  createSharedAtomicHostAllocator,
  runtimeExportNameSet,
} from "./wasm-imports.ts"
import type {
  HostCdeclFunction,
  HostDirectFunction,
  UnresolvedWasmImport,
  WasmImportPlan,
} from "./wasm-imports.ts"
import { tlsModulesFromManifest } from "./tls-layout.ts"
import type { TlsModuleSpec } from "./tls-layout.ts"
import type { WorkerAdapter } from "./worker-adapter.ts"

const alignUp = (value: number, align: number): number => Math.ceil(value / align) * align

export interface HostImportFactoryResult {
  readonly sdlImports?: Readonly<Record<string, HostDirectFunction>>
  readonly steamImports?: Readonly<Record<string, HostDirectFunction>>
  readonly hostFunctions?: Readonly<Record<string, HostCdeclFunction>>
  readonly sdlShared?: SharedArrayBuffer
}

export interface WasmBootOptions {
  readonly manifest: AssetManifest
  readonly assetFS: WasmAssetSource
  readonly loader?: WasmModuleLoader
  /** Runtime module bytes/module; otherwise loaded from the manifest runtime entry. */
  readonly runtimeWasm?: WasmInput
  readonly runtimeModuleId?: string
  readonly targetModuleId?: string
  readonly poolSize?: number
  readonly startPool?: boolean
  readonly callInitializeTargetOnce?: boolean
  readonly workerAdapter?: WorkerAdapter
  readonly workerScript?: string | URL
  readonly hostImportFactory?: (context: {
    readonly layout: SharedRuntimeLayout
    readonly memory: WebAssembly.Memory
    readonly allocator: HostAllocator
  }) => HostImportFactoryResult
  readonly sdlImports?: Readonly<Record<string, HostDirectFunction>>
  readonly steamImports?: Readonly<Record<string, HostDirectFunction>>
  readonly hostFunctions?: Readonly<Record<string, HostCdeclFunction>>
  readonly sdlShared?: SharedArrayBuffer
  readonly gpuCommands?: SharedArrayBuffer
  readonly d3d9Shared?: SharedArrayBuffer
  readonly d3d9Width?: number
  readonly d3d9Height?: number
  readonly d3d9FixtureShaders?: boolean
  readonly unresolvedPolicy?: "error" | "stub"
  readonly onUnresolvedCall?: (item: UnresolvedWasmImport) => void
  readonly clock?: (clockId: number) => bigint
  readonly targetMode?: "invoke" | "lifted"
  readonly liftedEntryExportName?: string
  readonly allowMainThreadAtomicWait?: boolean
  readonly maxThreads?: number
  readonly stackSize?: number
  readonly serviceStackSize?: number
  readonly tlsModules?: ReadonlyArray<TlsModuleSpec>
  readonly userAreaSize?: number
  readonly heapBytes?: number
  readonly hostHeapBytes?: number
  readonly layoutBase?: number
  readonly maxMemoryBytes?: number
  readonly jobQueueCapacity?: number
}

export interface WasmBootTimings {
  readonly layoutMs: number
  readonly imageMs: number
  readonly compileMs: number
  readonly instantiateMs: number
  readonly poolMs: number
  readonly initMs: number
  readonly totalMs: number
}

export interface WasmRuntimeBootResult {
  readonly status: "empty" | "ready"
  readonly host: RuntimeHost | null
  readonly layout: SharedRuntimeLayout | null
  readonly loader: WasmModuleLoader | null
  readonly runtimeModule: WebAssembly.Module | null
  readonly runtimeEntry: WasmModuleEntry | null
  readonly targetModules: ReadonlyArray<LoadedWasmModule>
  readonly importPlans: ReadonlyArray<WasmImportPlan>
  readonly unresolvedImports: ReadonlyArray<UnresolvedWasmImport>
  readonly memoryImages: ReadonlyArray<LoadedMemoryImage>
  readonly init: TargetOnceInitResult | null
  readonly bootEvents: ReadonlyArray<string>
  readonly timings: WasmBootTimings
}

interface ManifestMemoryConfig {
  readonly initialPages: number | undefined
  readonly maxPages: number | undefined
  readonly staticImageBytes: number
}

function resolveManifestMemoryConfig(
  entries: ReadonlyArray<WasmModuleEntry>
): ManifestMemoryConfig {
  let initialPages: number | undefined
  let maxPages: number | undefined
  let staticImageBytes = 0
  for (const entry of entries) {
    if (entry.initialPages !== undefined) {
      initialPages = Math.max(initialPages ?? 0, entry.initialPages)
    }
    if (entry.maxPages !== undefined) {
      maxPages = Math.max(maxPages ?? 0, entry.maxPages)
    }
    if (entry.memoryImage) {
      const end = (entry.memoryImage.offset ?? 0) + entry.memoryImage.size
      staticImageBytes = Math.max(staticImageBytes, end)
    }
  }
  if (initialPages !== undefined && maxPages !== undefined && initialPages > maxPages) {
    throw new Error(
      `manifest memory config: initialPages ${initialPages} exceeds maxPages ${maxPages}`
    )
  }
  return { initialPages, maxPages, staticImageBytes }
}

function emptyResult(
  loader: WasmModuleLoader | null,
  bootEvents: Array<string>,
  totalMs: number
): WasmRuntimeBootResult {
  return {
    status: "empty",
    host: null,
    layout: null,
    loader,
    runtimeModule: null,
    runtimeEntry: null,
    targetModules: [],
    importPlans: [],
    unresolvedImports: [],
    memoryImages: [],
    init: null,
    bootEvents,
    timings: {
      layoutMs: 0,
      imageMs: 0,
      compileMs: 0,
      instantiateMs: 0,
      poolMs: 0,
      initMs: 0,
      totalMs,
    },
  }
}

/**
 * CP2 boot orchestrator (design 11 §2.1 / §4 / §5.1):
 *   Memory create -> host memory-image once (or passive once) -> Module compile
 *   -> Game Worker + pool instantiate -> ctors/init once -> game start.
 *
 * Must run inside the dedicated Game Worker in browsers (wasm
 * memory.atomic.wait traps on the DOM main thread; V13).
 */
export async function bootWasmFromManifest(
  options: WasmBootOptions
): Promise<WasmRuntimeBootResult> {
  const totalStarted = performance.now()
  const bootEvents: Array<string> = []
  const loader = options.loader ?? new WasmModuleLoader(options.assetFS)
  const isRuntimeEntry = (entry: WasmModuleEntry): boolean =>
    entry.role === "runtime" || entry.id === (options.runtimeModuleId ?? "runtime-threads")
  const runtimeEntry = options.manifest.wasm.find(isRuntimeEntry) ?? null
  const targetEntries = options.manifest.wasm.filter((entry) => {
    if (runtimeEntry && entry.id === runtimeEntry.id) {
      return false
    }
    return !options.targetModuleId || entry.id === options.targetModuleId
  })
  if (targetEntries.length === 0) {
    bootEvents.push("empty-manifest")
    return emptyResult(loader, bootEvents, performance.now() - totalStarted)
  }
  if (!options.runtimeWasm && !runtimeEntry) {
    throw new Error(
      'manifest has lifted wasm but no runtime module: add a wasm entry with role="runtime" (or id="runtime-threads") or pass runtimeWasm'
    )
  }

  // 1. Create the single shared Memory and fixed layout (with collision detection).
  const memoryConfig = resolveManifestMemoryConfig([...options.manifest.wasm])
  const layoutBase =
    options.layoutBase ??
    Math.max(DEFAULT_LAYOUT_BASE, alignUp(memoryConfig.staticImageBytes, 65_536))
  const manifestTlsModules = tlsModulesFromManifest(options.manifest)
  const hostHeapBytes =
    options.hostHeapBytes ??
    (options.hostImportFactory || options.sdlShared || targetEntries.length > 0 ? 1024 * 1024 : 0)
  const layoutStarted = performance.now()
  const layout = createSharedRuntimeLayout({
    poolSize: options.poolSize ?? 0,
    maxThreads: options.maxThreads,
    stackSize: options.stackSize,
    serviceStackSize: options.serviceStackSize,
    tlsModules: manifestTlsModules.length > 0 ? manifestTlsModules : options.tlsModules,
    userAreaSize: options.userAreaSize,
    heapBytes: options.heapBytes,
    layoutBase,
    maxMemoryBytes: options.maxMemoryBytes,
    initialPages: memoryConfig.initialPages,
    maxPages: memoryConfig.maxPages,
    staticImageBytes: memoryConfig.staticImageBytes,
    hostHeapBytes,
    jobQueueCapacity: options.jobQueueCapacity,
  })
  const layoutMs = performance.now() - layoutStarted
  bootEvents.push("memory-created")

  // 2. HostImageOnce: verify and write the memory image once before compile/instantiate.
  const imageStarted = performance.now()
  const imageWriter = new SharedMemoryImageWriter(layout)
  const memoryImages: Array<LoadedMemoryImage> = []
  for (const entry of targetEntries) {
    if (entry.dataInit === "host-image-once") {
      if (!entry.memoryImage) {
        throw new Error(`wasm ${entry.id}: host-image-once requires memoryImage in manifest`)
      }
      const image = await loader.loadMemoryImage(entry)
      imageWriter.write(image)
      memoryImages.push(image)
      bootEvents.push(`memory-image:${entry.id}`)
    }
  }
  const imageMs = performance.now() - imageStarted

  // 3. Compile runtime + target modules exactly once each.
  const compileStarted = performance.now()
  let runtimeModule: WebAssembly.Module
  if (options.runtimeWasm) {
    if (isWasmModuleInput(options.runtimeWasm)) {
      runtimeModule = options.runtimeWasm
    } else if (isArrayBufferInput(options.runtimeWasm)) {
      runtimeModule = await compileWasmOnce(new Uint8Array(options.runtimeWasm))
    } else {
      runtimeModule = await compileWasmOnce(options.runtimeWasm)
    }
  } else if (runtimeEntry) {
    runtimeModule = (await loader.loadModule(runtimeEntry)).module
    bootEvents.push(`compiled:${runtimeEntry.id}`)
  } else {
    throw new Error("unreachable: runtime module missing")
  }
  const loadedTargets: Array<LoadedWasmModule> = []
  for (const entry of targetEntries) {
    const loaded = await loader.loadModule(entry)
    loadedTargets.push(loaded)
    bootEvents.push(`compiled:${entry.id}`)
  }
  const compileMs = performance.now() - compileStarted

  // 4. Resolve the import table once (strict at boot; unresolved imports are listed).
  let sdlImports = options.sdlImports
  let steamImports = options.steamImports
  let hostFunctions = options.hostFunctions
  let sdlShared = options.sdlShared
  const hostAllocator =
    layout.hostHeapSize > 0 ? createSharedAtomicHostAllocator(layout) : undefined
  if (options.hostImportFactory) {
    const allocator =
      hostAllocator ??
      (() => {
        throw new Error("hostImportFactory requires hostHeapBytes > 0")
      })()
    const created = options.hostImportFactory({ layout, memory: layout.memory, allocator })
    sdlImports = sdlImports ?? created.sdlImports
    steamImports = steamImports ?? created.steamImports
    hostFunctions = hostFunctions ?? created.hostFunctions
    sdlShared = sdlShared ?? created.sdlShared
  }
  const resolver = new WasmImportResolver({
    runtimeExportNames: runtimeExportNameSet(runtimeModule),
    sdlImports,
    steamImports,
    hostFunctions,
    unresolvedPolicy: options.unresolvedPolicy,
    onUnresolvedCall: options.onUnresolvedCall,
    clockNs: options.clock,
    defaultStackSize: options.stackSize,
    hostAllocator,
  })
  const importPlans: Array<WasmImportPlan> = []
  for (const loaded of loadedTargets) {
    importPlans.push(resolver.plan(loaded.module))
  }
  bootEvents.push("imports-resolved")
  const unresolvedImports = importPlans.flatMap((plan) => [...plan.unresolved])

  // 5. Instantiate the Game Worker thread-0 instance and warm the Worker pool.
  const instantiateStarted = performance.now()
  const primaryLoaded = loadedTargets[0]
  const primaryPlan = importPlans[0]
  if (!primaryLoaded || !primaryPlan) {
    throw new Error("boot lost primary target module")
  }
  const workerHostStubSymbols = new Set<string>()
  for (const name of Object.keys(hostFunctions ?? {})) {
    workerHostStubSymbols.add(name)
  }
  if (!sdlShared) {
    for (const name of Object.keys(sdlImports ?? {})) {
      workerHostStubSymbols.add(name)
    }
    for (const name of Object.keys(steamImports ?? {})) {
      workerHostStubSymbols.add(name)
    }
  }
  const host = await RuntimeHost.create({
    runtimeWasm: runtimeModule,
    targetWasm: primaryLoaded.module,
    workerAdapter: options.workerAdapter ?? {
      createWorker() {
        throw new Error("workerAdapter is required when poolSize > 0")
      },
    },
    workerScript: options.workerScript ?? new URL("./browser-worker.ts", import.meta.url),
    poolSize: options.poolSize ?? 0,
    layout,
    importResolver: resolver,
    importPlan: primaryPlan,
    unresolvedPolicy: options.unresolvedPolicy,
    clock: options.clock,
    targetMode: options.targetMode ?? "lifted",
    liftedEntryExportName:
      options.liftedEntryExportName ?? primaryLoaded.entry.entryExport ?? "run",
    memoryInitExport: primaryLoaded.entry.memoryInitExport ?? "__init_memory_once",
    ctorsExport: primaryLoaded.entry.ctorsExport,
    targetBoot: "deferred",
    earlyMemoryInit: primaryLoaded.entry.dataInit === "passive-once",
    allowMainThreadAtomicWait: options.allowMainThreadAtomicWait,
    sdlShared,
    gpuCommands: options.gpuCommands,
    d3d9Shared: options.d3d9Shared,
    d3d9Width: options.d3d9Width,
    d3d9Height: options.d3d9Height,
    d3d9FixtureShaders: options.d3d9FixtureShaders,
    workerHostStubSymbols: [...workerHostStubSymbols],
  })
  bootEvents.push("target-instantiated")
  const instantiateMs = performance.now() - instantiateStarted

  let poolMs = 0
  if ((options.poolSize ?? 0) > 0 && options.startPool !== false) {
    const poolStarted = performance.now()
    await host.startPool()
    poolMs = performance.now() - poolStarted
    bootEvents.push("pool-warmed")
  }

  // 6. Call __init_memory_once / ctors exactly once in thread 0 (Game Worker).
  let init: TargetOnceInitResult | null = null
  let initMs = 0
  if (options.callInitializeTargetOnce !== false) {
    const initStarted = performance.now()
    init = host.initializeTargetOnce()
    for (let index = 1; index < loadedTargets.length; index += 1) {
      const loaded = loadedTargets[index]
      const plan = importPlans[index]
      if (!loaded || !plan) {
        continue
      }
      const extraRuntime = new WebAssembly.Instance(runtimeModule, {
        env: {
          memory: layout.memory,
          p2w_clock_ns:
            options.clock ??
            ((clockId: number) =>
              clockId === 0
                ? BigInt(Date.now()) * 1_000_000n
                : BigInt(Math.floor(performance.now() * 1_000_000))),
          p2w_call_x86: () => -1,
        },
      })
      const importObject = resolver.instantiateImportObject(plan, {
        memory: layout.memory,
        runtimeExports: extraRuntime.exports,
      })
      const extra = new WebAssembly.Instance(loaded.module, importObject)
      const memoryInit = loaded.entry.memoryInitExport ?? "__init_memory_once"
      if (hasWasmFunction(extra, memoryInit)) {
        void getWasmFunction(extra, memoryInit)()
      }
      const ctors = loaded.entry.ctorsExport
      if (ctors && hasWasmFunction(extra, ctors)) {
        void getWasmFunction(extra, ctors)()
      }
    }
    initMs = performance.now() - initStarted
    bootEvents.push("target-init-once")
  }

  return {
    status: "ready",
    host,
    layout,
    loader,
    runtimeModule,
    runtimeEntry,
    targetModules: loadedTargets,
    importPlans,
    unresolvedImports,
    memoryImages,
    init,
    bootEvents,
    timings: {
      layoutMs,
      imageMs,
      compileMs,
      instantiateMs,
      poolMs,
      initMs,
      totalMs: performance.now() - totalStarted,
    },
  }
}
