import { WasmMemory, createBumpAllocator } from "../host/sdl/memory.ts"
import type { HostAllocator } from "../host/sdl/memory.ts"
import { SdlShim } from "../host/sdl/shim.ts"
import { SdlSharedState } from "../host/sdl/sab.ts"
import { SteamShim } from "../host/steam/shim.ts"
import { D3D9Shim } from "../host/d3d9/shim.ts"
import { D3D9SharedState } from "../host/d3d9/shared.ts"
import { createCp3D3D9DrawShaderLibrary } from "../host/d3d9/fixture-shaders.ts"
import { rangeContains } from "./multi-module.ts"
import type { AddressRange } from "./multi-module.ts"
import {
  WasmImportResolver,
  createSharedAtomicHostAllocator,
  runtimeExportNameSet,
} from "./wasm-imports.ts"
import type {
  HostCdeclFunction,
  HostDirectFunction,
  WasmImportPlan,
} from "./wasm-imports.ts"
import {
  defaultClockNs,
  getI32Global,
  getWasmFunction,
  moduleFunctionExports,
  requireSharedArrayBuffer,
  setEntryStackPointer,
  setStackPointer,
} from "./wasm-helpers.ts"
import type { SharedShimOptions } from "./wasm-helpers.ts"

export interface WorkerTargetInit {
  readonly module: WebAssembly.Module
  readonly importPlan?: WasmImportPlan
  readonly liftedEntryExportName?: string
  readonly ranges?: ReadonlyArray<AddressRange>
}

export interface WorkerTargetRuntime {
  readonly index: number
  readonly module: WebAssembly.Module
  readonly importPlan: WasmImportPlan
  readonly ranges: ReadonlyArray<AddressRange>
  readonly exportNames: ReadonlySet<string>
  readonly liftedEntryExportName: string
  getInstance(): WebAssembly.Instance
  hasInstance(): boolean
}

export interface WorkerInstanceInit extends SharedShimOptions {
  readonly memory: WebAssembly.Memory
  readonly runtimeModule: WebAssembly.Module
  readonly targetModule: WebAssembly.Module
  readonly targets?: ReadonlyArray<WorkerTargetInit>
  readonly clockNs?: (clockId: number) => bigint
  readonly hostHeapBase?: number
  readonly hostHeapSize?: number
  readonly hostStubSymbols?: ReadonlyArray<string>
  readonly configPtr?: number
  readonly scratchOffset?: number
  readonly hostFunctions?: Readonly<Record<string, HostCdeclFunction>>
  readonly hostAllocator?: HostAllocator
  readonly sdlImports?: Readonly<Record<string, HostDirectFunction>>
  readonly steamImports?: Readonly<Record<string, HostDirectFunction>>
  readonly importResolver?: WasmImportResolver
  readonly importPlan?: WasmImportPlan
  readonly liftedEntryExportName?: string
  readonly defaultEntryEsp?: number
  readonly serviceStackTop?: number
}

export interface WorkerInstanceResult {
  readonly runtimeInstance: WebAssembly.Instance
  readonly entryInstance: WebAssembly.Instance
  readonly resolver: WasmImportResolver
  readonly importPlan: WasmImportPlan
  readonly d3d9Shim?: D3D9Shim
  readonly targets: ReadonlyArray<WorkerTargetRuntime>
  readonly hasAddress: (addr: number) => boolean
  readonly invokeAddress: (addr: number, arg: number, esp?: number) => number
  readonly runWithTarget: <T>(
    target: WorkerTargetRuntime,
    esp: number,
    fn: (inst: WebAssembly.Instance) => T
  ) => T
}

function missDispatch(_a: number, _b: number): number {
  return -1
}

export function instantiateWorkerInstance(
  init: WorkerInstanceInit,
  opts?: {
    readonly callX86?: (addr: number, arg: number) => number
    readonly onShimWarning?: (error: unknown) => void
  }
): WorkerInstanceResult {
  const buffer = requireSharedArrayBuffer(init.memory.buffer)
  const targetInits: ReadonlyArray<WorkerTargetInit> = init.targets?.length
    ? init.targets
    : [
        {
          module: init.targetModule,
          importPlan: init.importPlan,
          liftedEntryExportName: init.liftedEntryExportName,
        },
      ]
  let active: WorkerTargetRuntime | null = null
  let dispatchX86: (a: number, b: number) => number = missDispatch
  const runtimeInstance = new WebAssembly.Instance(init.runtimeModule, {
    env: {
      memory: init.memory,
      p2w_clock_ns: init.clockNs ?? defaultClockNs,
      p2w_call_x86:
        opts?.callX86 ?? ((a: number, b: number) => dispatchX86(a, b)),
    },
  })

  let { sdlImports, steamImports } = init
  const sharedAlloc =
    init.hostAllocator ??
    ((init.hostHeapSize ?? 0) > 0
      ? createSharedAtomicHostAllocator({
          buffer,
          hostHeapBase: init.hostHeapBase ?? 0,
          hostHeapSize: init.hostHeapSize ?? 0,
        })
      : undefined)
  if (!init.importResolver && !sdlImports && !steamImports && init.sdlShared) {
    try {
      const view = new WasmMemory(init.memory)
      const base = (init.configPtr ?? 0) + 256
      const alloc =
        sharedAlloc ??
        createBumpAllocator(
          view,
          base,
          Math.max(1024, (init.scratchOffset ?? base + 16_384) - base)
        )
      sdlImports = {
        ...new SdlShim({
          memory: view,
          shared: new SdlSharedState(init.sdlShared),
          allocator: alloc,
        }).imports,
      }
      steamImports = {
        ...new SteamShim({ memory: view, allocator: alloc }).imports,
      }
    } catch (error) {
      opts?.onShimWarning?.(error)
    }
  }

  const hostFunctions: Record<string, HostCdeclFunction> = {}
  for (const sym of init.hostStubSymbols ?? []) {
    hostFunctions[sym] = () => 0
  }
  for (const [k, fn] of Object.entries(init.hostFunctions ?? {})) {
    hostFunctions[k] ??= fn
  }

  let d3d9Shim: D3D9Shim | undefined
  if (!init.importResolver && init.d3d9Shared && init.gpuCommands) {
    if (!sharedAlloc) {
      throw new Error("D3D9Shim requires hostHeapBytes > 0")
    }
    d3d9Shim = new D3D9Shim({
      memory: new WasmMemory(init.memory),
      allocator: sharedAlloc,
      gpuCommands: init.gpuCommands,
      sharedState: new D3D9SharedState(init.d3d9Shared),
      shaderLibrary: init.d3d9FixtureShaders
        ? createCp3D3D9DrawShaderLibrary()
        : undefined,
      width: init.d3d9Width ?? 640,
      height: init.d3d9Height ?? 480,
    })
    Object.assign(hostFunctions, d3d9Shim.toCdeclHostImports())
  }

  const resolver =
    init.importResolver ??
    new WasmImportResolver({
      runtimeExportNames: runtimeExportNameSet(init.runtimeModule),
      sdlImports,
      steamImports,
      hostFunctions,
      unresolvedPolicy: init.unresolvedPolicy ?? "error",
      clockNs: init.clockNs,
      hostAllocator: sharedAlloc,
    })

  const targets: Array<WorkerTargetRuntime> = targetInits.map((t, index) => {
    const importPlan =
      t.importPlan ??
      (index === 0 && init.importPlan
        ? init.importPlan
        : resolver.plan(t.module))
    let inst: WebAssembly.Instance | null = null
    return {
      index,
      module: t.module,
      importPlan,
      ranges: t.ranges ?? [],
      exportNames: moduleFunctionExports(t.module),
      liftedEntryExportName:
        t.liftedEntryExportName ?? init.liftedEntryExportName ?? "run",
      getInstance(): WebAssembly.Instance {
        if (!inst) {
          inst = new WebAssembly.Instance(
            t.module,
            resolver.instantiateImportObject(importPlan, {
              memory: init.memory,
              runtimeExports: runtimeInstance.exports,
            })
          )
          if (init.defaultEntryEsp !== undefined) {
            setEntryStackPointer(inst, init.defaultEntryEsp)
          }
        }
        return inst
      },
      hasInstance: () => inst !== null,
    }
  })
  const primary = targets[0]
  if (!primary) {
    throw new Error("worker requires at least one target module")
  }
  const entryInstance = primary.getInstance()

  function findTarget(addr: number): WorkerTargetRuntime | null {
    const v = addr >>> 0
    for (const t of targets) {
      if (!rangeContains(t.ranges, v)) {
        continue
      }
      if (!t.exportNames.has("p2w_has_addr")) {
        if (t.exportNames.has("p2w_invoke")) {
          return t
        }
        continue
      }
      if (
        (Number(getWasmFunction(t.getInstance(), "p2w_has_addr")(addr | 0)) |
          0) ===
        1
      ) {
        return t
      }
    }
    return null
  }

  function runWithTarget<T>(
    target: WorkerTargetRuntime,
    esp: number,
    fn: (inst: WebAssembly.Instance) => T,
    restorePrev = false
  ): T {
    const inst = target.getInstance()
    const prev = active
    if (init.serviceStackTop !== undefined) {
      setStackPointer(runtimeInstance, init.serviceStackTop)
    }
    setEntryStackPointer(inst, esp)
    active = target
    try {
      return fn(inst)
    } finally {
      if (init.serviceStackTop !== undefined) {
        setStackPointer(runtimeInstance, init.serviceStackTop)
      }
      setEntryStackPointer(inst, esp)
      if (restorePrev && prev?.hasInstance()) {
        setEntryStackPointer(prev.getInstance(), esp)
      }
      active = prev
    }
  }

  function invokeAddress(addr: number, arg: number, esp?: number): number {
    let callerEsp = esp
    if (callerEsp === undefined) {
      if (active?.hasInstance()) {
        callerEsp = getI32Global(active.getInstance(), "esp") >>> 0
      } else if (init.defaultEntryEsp !== undefined) {
        callerEsp = init.defaultEntryEsp
      } else {
        try {
          callerEsp = getI32Global(entryInstance, "esp") >>> 0
        } catch {
          callerEsp = init.scratchOffset ?? 0
        }
      }
    }
    const target = findTarget(addr)
    return target
      ? runWithTarget(
          target,
          callerEsp >>> 0,
          (i) =>
            Number(getWasmFunction(i, "p2w_invoke")(addr | 0, arg | 0)) | 0,
          true
        )
      : -99
  }
  dispatchX86 = invokeAddress

  return {
    runtimeInstance,
    entryInstance,
    resolver,
    importPlan: primary.importPlan,
    ...(d3d9Shim ? { d3d9Shim } : null),
    targets,
    hasAddress: (a) => findTarget(a) !== null,
    invokeAddress,
    runWithTarget,
  }
}
