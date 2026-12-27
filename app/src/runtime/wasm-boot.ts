import type { AssetManifest } from "../shared/manifest.ts"
import type { HostAllocator } from "../host/sdl/memory.ts"
import {
  createSharedRuntimeLayout,
  tlsModulesFromManifest,
} from "./shared-memory-layout.ts"
import type { SharedRuntimeLayout } from "./shared-memory-layout.ts"
import { RuntimeHost } from "./runtime-host.ts"
import type {
  RuntimeHostOptions,
  RuntimeTargetInput,
  TargetOnceInitResult,
  WasmInput,
} from "./runtime-host.ts"
import {
  alignLayoutBase,
  isRuntimeWasmEntry,
  moduleAddressRanges,
  normalizeTargetEntries,
  resolveManifestMemoryConfig,
  selectTargetEntries,
} from "./multi-module.ts"
import type { NormalizedLinkedModule } from "./multi-module.ts"
import { compileWasmInput } from "./wasm-helpers.ts"
import {
  WasmModuleLoader,
  compileWasmOnce,
  SharedMemoryImageWriter,
} from "./wasm-loader.ts"
import type {
  LoadedMemoryImage,
  LoadedWasmModule,
  WasmAssetSource,
} from "./wasm-loader.ts"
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
import type { WorkerAdapter } from "./worker-adapter.ts"

export interface HostImportFactoryResult {
  readonly sdlImports?: Readonly<Record<string, HostDirectFunction>>
  readonly steamImports?: Readonly<Record<string, HostDirectFunction>>
  readonly hostFunctions?: Readonly<Record<string, HostCdeclFunction>>
  readonly sdlShared?: SharedArrayBuffer
}

export interface WasmBootOptions extends Omit<
  RuntimeHostOptions,
  | "runtimeWasm"
  | "targetWasm"
  | "targetTargets"
  | "workerAdapter"
  | "workerScript"
  | "poolSize"
  | "layout"
  | "importResolver"
  | "importPlan"
> {
  readonly manifest: AssetManifest
  readonly assetFS: WasmAssetSource
  readonly loader?: WasmModuleLoader
  readonly runtimeWasm?: WasmInput
  readonly runtimeModuleId?: string
  readonly targetModuleId?: string
  readonly poolSize?: number
  readonly startPool?: boolean
  readonly callInitializeTargetOnce?: boolean
  readonly workerAdapter?: WorkerAdapter
  readonly workerScript?: string | URL
  readonly hostImportFactory?: (ctx: {
    readonly layout: SharedRuntimeLayout
    readonly memory: WebAssembly.Memory
    readonly allocator: HostAllocator
  }) => HostImportFactoryResult
  readonly onUnresolvedCall?: (item: UnresolvedWasmImport) => void
}

export interface WasmRuntimeBootResult {
  readonly status: "empty" | "ready"
  readonly host: RuntimeHost | null
  readonly layout: SharedRuntimeLayout | null
  readonly targetModules: ReadonlyArray<LoadedWasmModule>
  readonly importPlans: ReadonlyArray<WasmImportPlan>
  readonly unresolvedImports: ReadonlyArray<UnresolvedWasmImport>
  readonly memoryImages: ReadonlyArray<LoadedMemoryImage>
  readonly linkedModules: ReadonlyArray<NormalizedLinkedModule>
  readonly init: TargetOnceInitResult | null
  readonly bootEvents: ReadonlyArray<string>
}

export async function bootWasmFromManifest(
  o: WasmBootOptions
): Promise<WasmRuntimeBootResult> {
  const bootEvents: Array<string> = []
  const loader = o.loader ?? new WasmModuleLoader(o.assetFS)
  const runtimeId = o.runtimeModuleId ?? "runtime-threads"
  const rtEntry =
    o.manifest.wasm.find((e) => isRuntimeWasmEntry(e, runtimeId)) ?? null
  const targets = selectTargetEntries(o.manifest, o.targetModuleId, runtimeId)
  const norm = normalizeTargetEntries(targets)
  if (!targets.length) {
    return {
      status: "empty",
      host: null,
      layout: null,
      targetModules: [],
      importPlans: [],
      unresolvedImports: [],
      memoryImages: [],
      linkedModules: [],
      init: null,
      bootEvents: ["empty-manifest"],
    }
  }
  if (!o.runtimeWasm && !rtEntry) {
    throw new Error('manifest missing runtime module (role="runtime")')
  }

  const memCfg = resolveManifestMemoryConfig([...o.manifest.wasm])
  const mTls = tlsModulesFromManifest(o.manifest)
  const layout = createSharedRuntimeLayout({
    ...o,
    poolSize: o.poolSize ?? 0,
    tlsModules: mTls.length ? mTls : o.tlsModules,
    layoutBase: o.layoutBase ?? alignLayoutBase(memCfg.staticImageBytes),
    initialPages: memCfg.initialPages,
    maxPages: memCfg.maxPages,
    staticImageBytes: memCfg.staticImageBytes,
    hostHeapBytes: o.hostHeapBytes ?? 1024 * 1024,
  })
  bootEvents.push("memory-created")

  const writer = new SharedMemoryImageWriter(layout)
  const memoryImages: Array<LoadedMemoryImage> = []
  for (const e of targets) {
    if (e.dataInit === "host-image-once") {
      const img = await loader.loadMemoryImage(e)
      writer.write(img)
      memoryImages.push(img)
      bootEvents.push(`memory-image:${e.id}`)
    }
  }

  const rtMod = o.runtimeWasm
    ? await compileWasmInput(o.runtimeWasm, compileWasmOnce)
    : rtEntry
      ? (await loader.loadModule(rtEntry)).module
      : null
  if (!rtMod) {
    throw new Error("runtime module missing")
  }
  if (!o.runtimeWasm && rtEntry) {
    bootEvents.push(`compiled:${rtEntry.id}`)
  }
  const targetModules: Array<LoadedWasmModule> = []
  for (const e of targets) {
    targetModules.push(await loader.loadModule(e))
    bootEvents.push(`compiled:${e.id}`)
  }

  let { sdlImports, steamImports, hostFunctions, sdlShared } = o
  const hostAlloc =
    layout.hostHeapSize > 0
      ? createSharedAtomicHostAllocator(layout)
      : undefined
  if (o.hostImportFactory) {
    if (!hostAlloc) {
      throw new Error("hostImportFactory requires hostHeapBytes > 0")
    }
    const c = o.hostImportFactory({
      layout,
      memory: layout.memory,
      allocator: hostAlloc,
    })
    sdlImports ??= c.sdlImports
    steamImports ??= c.steamImports
    hostFunctions ??= c.hostFunctions
    sdlShared ??= c.sdlShared
  }
  const resolver = new WasmImportResolver({
    runtimeExportNames: runtimeExportNameSet(rtMod),
    sdlImports,
    steamImports,
    hostFunctions,
    unresolvedPolicy: o.unresolvedPolicy,
    onUnresolvedCall: o.onUnresolvedCall,
    clockNs: o.clock,
    defaultStackSize: o.stackSize,
    hostAllocator: hostAlloc,
  })
  const importPlans = targetModules.map((l) => resolver.plan(l.module))
  bootEvents.push("imports-resolved")

  const [primary, primaryPlan] = [targetModules[0], importPlans[0]]
  if (!primary || !primaryPlan) {
    throw new Error("boot lost primary target module")
  }
  const targetTargets: Array<RuntimeTargetInput> = targetModules.map((l, i) => {
    const [plan, n] = [importPlans[i], norm[i]]
    if (!plan || !n) {
      throw new Error("boot lost target metadata")
    }
    return {
      entry: l.entry,
      module: l.module,
      importPlan: plan,
      modules: n.modules,
      ranges: moduleAddressRanges(n.modules),
    }
  })
  const host = await RuntimeHost.create({
    ...o,
    runtimeWasm: rtMod,
    targetWasm: primary.module,
    targetTargets,
    workerAdapter: o.workerAdapter ?? {
      createWorker() {
        throw new Error("workerAdapter is required when poolSize > 0")
      },
    },
    workerScript:
      o.workerScript ?? new URL("./browser-worker.ts", import.meta.url),
    poolSize: o.poolSize ?? 0,
    layout,
    importResolver: resolver,
    importPlan: primaryPlan,
    targetMode: o.targetMode ?? "lifted",
    liftedEntryExportName:
      o.liftedEntryExportName ?? primary.entry.entryExport ?? "run",
    memoryInitExport: primary.entry.memoryInitExport ?? "__init_memory_once",
    ctorsExport: primary.entry.ctorsExport,
    targetBoot: "deferred",
    earlyMemoryInit: primary.entry.dataInit === "passive-once",
    sdlShared,
    workerHostStubSymbols: [
      ...new Set([
        ...Object.keys(hostFunctions ?? {}),
        ...(sdlShared
          ? []
          : [
              ...Object.keys(sdlImports ?? {}),
              ...Object.keys(steamImports ?? {}),
            ]),
      ]),
    ],
  })
  bootEvents.push("target-instantiated")

  if ((o.poolSize ?? 0) > 0 && o.startPool !== false) {
    await host.startPool()
    bootEvents.push("pool-warmed")
  }
  const init =
    o.callInitializeTargetOnce === false ? null : host.initializeTargetOnce()
  if (init) {
    bootEvents.push("target-init-once")
  }
  return {
    status: "ready",
    host,
    layout,
    targetModules,
    importPlans,
    unresolvedImports: importPlans.flatMap((p) => [...p.unresolved]),
    memoryImages,
    linkedModules: norm.flatMap((t) => t.modules),
    init,
    bootEvents,
  }
}
