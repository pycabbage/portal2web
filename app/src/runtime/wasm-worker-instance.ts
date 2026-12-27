import { WasmMemory, createBumpAllocator } from "../host/sdl/memory.ts"
import type { HostAllocator } from "../host/sdl/memory.ts"
import { SdlShim } from "../host/sdl/shim.ts"
import { SdlSharedState } from "../host/sdl/sab.ts"
import { SteamShim } from "../host/steam/shim.ts"
import { D3D9Shim } from "../host/d3d9/shim.ts"
import { D3D9SharedState } from "../host/d3d9/shared.ts"
import { createCp3D3D9DrawShaderLibrary } from "../host/d3d9/fixture-shaders.ts"
import {
  WasmImportResolver,
  createSharedAtomicHostAllocator,
  runtimeExportNameSet,
} from "./wasm-imports.ts"
import type { HostCdeclFunction, HostDirectFunction, WasmImportPlan } from "./wasm-imports.ts"
import { isWasmFunction, requireSharedArrayBuffer } from "./wasm-helpers.ts"

export interface WorkerInstanceInit {
  readonly memory: WebAssembly.Memory
  readonly runtimeModule: WebAssembly.Module
  readonly targetModule: WebAssembly.Module
  readonly clockNs?: (clockId: number) => bigint
  readonly unresolvedPolicy?: "error" | "stub"
  readonly sdlShared?: SharedArrayBuffer
  readonly gpuCommands?: SharedArrayBuffer
  readonly d3d9Shared?: SharedArrayBuffer
  readonly d3d9Width?: number
  readonly d3d9Height?: number
  readonly d3d9FixtureShaders?: boolean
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
  readonly allowMissingRuntimeInit?: boolean
}

export interface WorkerInstanceResult {
  readonly runtimeInstance: WebAssembly.Instance
  readonly entryInstance: WebAssembly.Instance
  readonly resolver: WasmImportResolver
  readonly importPlan: WasmImportPlan
  readonly d3d9Shim?: D3D9Shim
}

function copyDirectImports<T extends HostDirectFunction>(
  imports: Readonly<Record<string, T>>
): Record<string, HostDirectFunction> {
  const copy: Record<string, HostDirectFunction> = {}
  for (const name of Object.keys(imports)) {
    const fn = imports[name]
    if (fn) {
      copy[name] = fn
    }
  }
  return copy
}

function defaultClockNs(clockId: number): bigint {
  if (clockId === 0) {
    return BigInt(Date.now()) * 1_000_000n
  }
  return BigInt(Math.floor(performance.now() * 1_000_000))
}

/**
 * Instantiate the shared runtime-threads module and a lifted target module
 * against the same shared WebAssembly.Memory, resolving imports through the
 * precomputed import table. Shared by browser/Node Worker entrypoints and by
 * in-process tests.
 */
export function instantiateWorkerInstance(
  init: WorkerInstanceInit,
  options?: {
    readonly callX86?: (addr: number, arg: number) => number
    readonly onShimWarning?: (error: unknown) => void
  }
): WorkerInstanceResult {
  const buffer = requireSharedArrayBuffer(init.memory.buffer)
  const clockNs = init.clockNs ?? defaultClockNs
  let entryRef: WebAssembly.Instance | null = null
  const callX86 =
    options?.callX86 ??
    ((addr: number, arg: number): number => {
      if (!entryRef) {
        return -1
      }
      const invokeFn = entryRef.exports.p2w_invoke
      if (isWasmFunction(invokeFn)) {
        return Number(invokeFn(addr, arg)) | 0
      }
      const runFn = entryRef.exports.run
      if (isWasmFunction(runFn)) {
        return Number(runFn(addr)) | 0
      }
      return -1
    })
  const runtimeInstance = new WebAssembly.Instance(init.runtimeModule, {
    env: {
      memory: init.memory,
      p2w_clock_ns: clockNs,
      p2w_call_x86: callX86,
    },
  })
  let sdlImports = init.sdlImports
  let steamImports = init.steamImports
  const sharedHeapAllocator =
    init.hostAllocator ??
    ((init.hostHeapSize ?? 0) > 0
      ? createSharedAtomicHostAllocator({
          buffer,
          hostHeapBase: init.hostHeapBase ?? 0,
          hostHeapSize: init.hostHeapSize ?? 0,
        })
      : undefined)
  if (!sdlImports && !steamImports && init.sdlShared) {
    try {
      const sdlSharedState = new SdlSharedState(init.sdlShared)
      const view = new WasmMemory(init.memory)
      let allocator: HostAllocator
      if (sharedHeapAllocator) {
        allocator = sharedHeapAllocator
      } else {
        const base = (init.configPtr ?? 0) + 256
        const limit = init.scratchOffset ?? base + 16 * 1024
        allocator = createBumpAllocator(view, base, Math.max(1024, limit - base))
      }
      const sdlShim = new SdlShim({
        memory: view,
        shared: sdlSharedState,
        allocator,
      })
      const steamShim = new SteamShim({
        memory: view,
        allocator,
      })
      sdlImports = copyDirectImports(sdlShim.imports)
      steamImports = copyDirectImports(steamShim.imports)
    } catch (error) {
      options?.onShimWarning?.(error)
    }
  }
  const hostFunctions: Record<string, HostCdeclFunction> = {}
  for (const symbol of init.hostStubSymbols ?? []) {
    hostFunctions[symbol] = () => 0
  }
  for (const [name, fn] of Object.entries(init.hostFunctions ?? {})) {
    if (!(name in hostFunctions)) {
      hostFunctions[name] = fn
    }
  }
  let d3d9Shim: D3D9Shim | undefined
  if (init.d3d9Shared && init.gpuCommands) {
    if (!sharedHeapAllocator) {
      throw new Error(
        "D3D9Shim in Worker requires a shared host heap allocator (set hostHeapBytes > 0 or pass hostAllocator)"
      )
    }
    const shim = new D3D9Shim({
      memory: new WasmMemory(init.memory),
      allocator: sharedHeapAllocator,
      gpuCommands: init.gpuCommands,
      sharedState: new D3D9SharedState(init.d3d9Shared),
      shaderLibrary: init.d3d9FixtureShaders ? createCp3D3D9DrawShaderLibrary() : undefined,
      width: init.d3d9Width ?? 640,
      height: init.d3d9Height ?? 480,
    })
    const d3d9Imports = shim.toCdeclHostImports()
    const create9 = d3d9Imports.Direct3DCreate9
    const externalCall = d3d9Imports.__p2w_external_call
    if (!create9 || !externalCall) {
      throw new Error("D3D9Shim cdecl host imports missing Direct3DCreate9/__p2w_external_call")
    }
    hostFunctions.Direct3DCreate9 = create9
    hostFunctions.__p2w_external_call = externalCall
    d3d9Shim = shim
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
      hostAllocator: sharedHeapAllocator,
    })
  const plan = init.importPlan ?? resolver.plan(init.targetModule)
  const importObject = resolver.instantiateImportObject(plan, {
    memory: init.memory,
    runtimeExports: runtimeInstance.exports,
  })
  const entryInstance = new WebAssembly.Instance(init.targetModule, importObject)
  entryRef = entryInstance
  if (d3d9Shim) {
    return { runtimeInstance, entryInstance, resolver, importPlan: plan, d3d9Shim }
  }
  return { runtimeInstance, entryInstance, resolver, importPlan: plan }
}
