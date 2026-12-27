import type { HostAllocator } from "../host/sdl/memory.ts"
import { P2W_CLOCK_REALTIME } from "./abi.ts"
import { createSharedRuntimeLayout } from "./shared-memory-layout.ts"
import type { SharedRuntimeLayout, SharedRuntimeLayoutOptions } from "./shared-memory-layout.ts"
import { SharedJobQueue } from "./shared-job-queue.ts"
import { ThreadTable } from "./thread-table.ts"
import type { TlsModuleSpec } from "./tls-layout.ts"
import { WasmImportResolver, runtimeExportNameSet } from "./wasm-imports.ts"
import type { HostCdeclFunction, HostDirectFunction, WasmImportPlan } from "./wasm-imports.ts"
import {
  getI32Global,
  getWasmFunction,
  hasWasmFunction,
  isArrayBufferInput,
  isBrowserMainThread,
  isMutableGlobal,
  isWasmModuleInput,
  setStackPointer,
  setStackPointerIfPresent,
} from "./wasm-helpers.ts"
import type { WorkerAdapter, WorkerConnection } from "./worker-adapter.ts"
import type {
  RuntimeWorkerError,
  RuntimeWorkerInitMessage,
  RuntimeWorkerOutbound,
} from "./worker-main.ts"

export type WasmInput = Uint8Array | ArrayBuffer | WebAssembly.Module

export interface RuntimeHostOptions {
  readonly runtimeWasm: WasmInput
  readonly targetWasm: WasmInput
  readonly workerAdapter: WorkerAdapter
  readonly workerScript: string | URL
  readonly poolSize: number
  readonly maxThreads?: number
  readonly stackSize?: number
  readonly serviceStackSize?: number
  readonly tlsModules?: ReadonlyArray<TlsModuleSpec>
  readonly userAreaSize?: number
  readonly layoutBase?: number
  readonly maxMemoryBytes?: number
  readonly jobQueueCapacity?: number
  readonly entryExportName?: string
  readonly clock?: (clockId: number) => bigint
  readonly layout?: SharedRuntimeLayout
  readonly initialPages?: number
  readonly maxPages?: number
  readonly staticImageBytes?: number
  readonly heapBytes?: number
  readonly hostHeapBytes?: number
  readonly hostFunctions?: Readonly<Record<string, HostCdeclFunction>>
  readonly hostAllocator?: HostAllocator
  readonly sdlImports?: Readonly<Record<string, HostDirectFunction>>
  readonly steamImports?: Readonly<Record<string, HostDirectFunction>>
  readonly unresolvedPolicy?: "error" | "stub"
  readonly importResolver?: WasmImportResolver
  readonly importPlan?: WasmImportPlan
  readonly targetMode?: "invoke" | "lifted"
  readonly liftedEntryExportName?: string
  readonly targetBoot?: "none" | "immediate" | "deferred"
  /** Run __init_memory_once before runtime init so passive data cannot clobber runtime BSS. */
  readonly earlyMemoryInit?: boolean
  readonly memoryInitExport?: string
  readonly ctorsExport?: string
  readonly allowMainThreadAtomicWait?: boolean
  readonly sdlShared?: SharedArrayBuffer
  readonly gpuCommands?: SharedArrayBuffer
  readonly d3d9Shared?: SharedArrayBuffer
  readonly d3d9Width?: number
  readonly d3d9Height?: number
  readonly d3d9FixtureShaders?: boolean
  readonly workerHostStubSymbols?: ReadonlyArray<string>
}

export interface TargetOnceInitResult {
  readonly memoryInitCalled: boolean
  readonly ctorsCalled: boolean
}

const DEFAULT_ENTRY_EXPORT = "p2w_invoke"
const HOST_FRAME_BYTES = 64
const DEFAULT_LIFTED_ENTRY = "run"
const DEFAULT_MEMORY_INIT_EXPORT = "__init_memory_once"
const CTOR_EXPORT_CANDIDATES = ["__wasm_call_ctors", "_initialize", "__wasm_init_memory"] as const

function setEntryStackPointer(instance: WebAssembly.Instance, value: number): void {
  setStackPointerIfPresent(instance, value)
  const esp = instance.exports.esp
  if (esp === undefined) {
    return
  }
  if (!isMutableGlobal(esp) || typeof esp.value !== "number") {
    throw new Error("wasm module esp export is not a mutable i32 global")
  }
  esp.value = value
}

async function compileWasm(input: WasmInput): Promise<WebAssembly.Module> {
  if (isWasmModuleInput(input)) {
    return input
  }
  if (isArrayBufferInput(input)) {
    return WebAssembly.compile(new Uint8Array(input))
  }
  return WebAssembly.compile(input)
}

function defaultClock(clockId: number): bigint {
  if (clockId === P2W_CLOCK_REALTIME) {
    return BigInt(Date.now()) * 1_000_000n
  }
  return BigInt(Math.floor(performance.now() * 1_000_000))
}

function writeHostArgs(ints: Int32Array, scratch: number, args: ReadonlyArray<number>): void {
  const base = scratch / 4
  ints[base] = 0
  for (let index = 0; index < args.length; index += 1) {
    ints[base + 1 + index] = args[index] ?? 0
  }
}

interface UnrefTimer {
  unref(): void
}

function isUnrefTimer(value: unknown): value is UnrefTimer {
  return (
    typeof value === "object" &&
    value !== null &&
    "unref" in value &&
    typeof value.unref === "function"
  )
}

function scheduleTimeout(callback: () => void, timeoutMs: number): void {
  const timer: unknown = setTimeout(callback, timeoutMs)
  if (isUnrefTimer(timer)) {
    timer.unref()
  }
}

function noop(): void {}

function noopError(_error: Error): void {}

function parseWorkerOutbound(value: unknown): RuntimeWorkerOutbound | null {
  if (typeof value !== "object" || value === null || !("type" in value)) {
    return null
  }
  if (value.type === "ready" && "workerId" in value && "runtimeVersion" in value) {
    if (typeof value.workerId !== "number" || typeof value.runtimeVersion !== "number") {
      return null
    }
    return { type: "ready", workerId: value.workerId, runtimeVersion: value.runtimeVersion }
  }
  if (value.type === "stopped" && "workerId" in value) {
    if (typeof value.workerId !== "number") {
      return null
    }
    return { type: "stopped", workerId: value.workerId }
  }
  if (value.type === "jobError" && "workerId" in value && "slot" in value && "message" in value) {
    if (
      typeof value.workerId !== "number" ||
      typeof value.slot !== "number" ||
      typeof value.message !== "string"
    ) {
      return null
    }
    return {
      type: "jobError",
      workerId: value.workerId,
      slot: value.slot,
      message: value.message,
    }
  }
  return null
}

interface WorkerState {
  readonly connection: WorkerConnection
  readonly ready: Promise<void>
  readonly stopped: Promise<void>
}

/**
 * Orchestrates the shared WebAssembly.Memory, compiled modules, pre-warmed
 * Worker pool and SAB job queue. The main thread also gets its own runtime +
 * target instances so thread 0 can call pthread_create/join and spawn work onto
 * the pool without touching the DOM or posting hot-path messages.
 */
export class RuntimeHost {
  readonly memory: WebAssembly.Memory
  readonly layout: SharedRuntimeLayout
  readonly threadTable: ThreadTable
  readonly jobQueue: SharedJobQueue
  readonly runtimeModule: WebAssembly.Module
  readonly targetModule: WebAssembly.Module
  readonly entryExportName: string
  readonly importResolver: WasmImportResolver
  readonly importPlan: WasmImportPlan
  private readonly runtimeInstance: WebAssembly.Instance
  private readonly entryInstance: WebAssembly.Instance
  private readonly ints: Int32Array
  private readonly adapter: WorkerAdapter
  private readonly workerScript: string | URL
  private readonly poolSize: number
  private readonly clock: (clockId: number) => bigint
  private readonly targetMode: "invoke" | "lifted"
  private readonly liftedEntryExportName: string
  private readonly memoryInitExport: string
  private readonly ctorsExport: string | undefined
  private readonly allowMainThreadAtomicWait: boolean
  private readonly sdlShared: SharedArrayBuffer | undefined
  private readonly gpuCommands: SharedArrayBuffer | undefined
  private readonly d3d9Shared: SharedArrayBuffer | undefined
  private readonly d3d9Width: number | undefined
  private readonly d3d9Height: number | undefined
  private readonly d3d9FixtureShaders: boolean
  private readonly hostStubSymbols: ReadonlyArray<string>
  private readonly workers: Array<WorkerState> = []
  private readonly workerErrorList: Array<RuntimeWorkerError> = []
  private started = false
  private memoryInitEarlyCalled = false
  private targetInitResult: TargetOnceInitResult | null = null

  private constructor(
    options: RuntimeHostOptions,
    runtimeModule: WebAssembly.Module,
    targetModule: WebAssembly.Module,
    layout: SharedRuntimeLayout,
    importResolver: WasmImportResolver,
    importPlan: WasmImportPlan
  ) {
    this.runtimeModule = runtimeModule
    this.targetModule = targetModule
    this.layout = layout
    this.memory = layout.memory
    this.ints = layout.ints
    this.adapter = options.workerAdapter
    this.workerScript = options.workerScript
    this.poolSize = options.poolSize
    this.entryExportName = options.entryExportName ?? DEFAULT_ENTRY_EXPORT
    this.importResolver = importResolver
    this.importPlan = importPlan
    this.clock = options.clock ?? defaultClock
    this.targetMode = options.targetMode ?? "invoke"
    this.liftedEntryExportName = options.liftedEntryExportName ?? DEFAULT_LIFTED_ENTRY
    this.memoryInitExport = options.memoryInitExport ?? DEFAULT_MEMORY_INIT_EXPORT
    this.ctorsExport = options.ctorsExport
    this.allowMainThreadAtomicWait = options.allowMainThreadAtomicWait ?? false
    this.sdlShared = options.sdlShared
    this.gpuCommands = options.gpuCommands
    this.d3d9Shared = options.d3d9Shared
    this.d3d9Width = options.d3d9Width
    this.d3d9Height = options.d3d9Height
    this.d3d9FixtureShaders = options.d3d9FixtureShaders === true
    this.hostStubSymbols = options.workerHostStubSymbols ?? Object.keys(options.hostFunctions ?? {})
    this.threadTable = new ThreadTable(
      layout.buffer,
      layout.descBase,
      layout.descCount,
      layout.descStride
    )
    this.jobQueue = new SharedJobQueue(layout.buffer, layout.jobQueueBase, layout.jobQueueCapacity)

    let entryInstanceRef: WebAssembly.Instance | null = null
    const callX86 = (addr: number, arg: number): number => {
      if (!entryInstanceRef) {
        return -1
      }
      const exportName = hasWasmFunction(entryInstanceRef, "p2w_invoke")
        ? "p2w_invoke"
        : hasWasmFunction(entryInstanceRef, this.liftedEntryExportName)
          ? this.liftedEntryExportName
          : null
      if (!exportName) {
        return -1
      }
      const fn = getWasmFunction(entryInstanceRef, exportName)
      return Number(fn(addr, arg)) | 0
    }
    this.runtimeInstance = new WebAssembly.Instance(runtimeModule, {
      env: {
        memory: layout.memory,
        p2w_clock_ns: this.clock,
        p2w_call_x86: callX86,
      },
    })
    const importObject = importResolver.instantiateImportObject(importPlan, {
      memory: layout.memory,
      runtimeExports: this.runtimeInstance.exports,
    })
    const entryInstance = new WebAssembly.Instance(targetModule, importObject)
    this.entryInstance = entryInstance
    entryInstanceRef = entryInstance
    const mainStack = layout.slotStacks[0]
    if (!mainStack) {
      throw new Error("layout missing main thread stack")
    }
    // Set a valid x86 ESP before early memory init / ctors so a p2w_call_x86
    // callback during target initialization can dispatch p2w_invoke(addr, arg).
    setEntryStackPointer(this.entryInstance, mainStack.stackTop - HOST_FRAME_BYTES)
    if (options.earlyMemoryInit && hasWasmFunction(entryInstance, this.memoryInitExport)) {
      getWasmFunction(entryInstance, this.memoryInitExport)()
      this.memoryInitEarlyCalled = true
    }

    setStackPointer(this.runtimeInstance, mainStack.serviceStackTop)
    writeHostArgs(this.ints, layout.mainScratchOffset, [layout.configPtr])
    const init = getWasmFunction(this.runtimeInstance, "p2w_runtime_init")
    const initResult = Number(init(layout.mainScratchOffset)) | 0
    if (initResult !== 0) {
      throw new Error(`p2w_runtime_init failed: ${initResult}`)
    }
    setStackPointer(this.runtimeInstance, mainStack.serviceStackTop)
    setEntryStackPointer(this.entryInstance, mainStack.stackTop - HOST_FRAME_BYTES)
    if ((options.targetBoot ?? "none") === "immediate") {
      this.initializeTargetOnce()
    }
  }

  static async create(options: RuntimeHostOptions): Promise<RuntimeHost> {
    const [runtimeModule, targetModule] = await Promise.all([
      compileWasm(options.runtimeWasm),
      compileWasm(options.targetWasm),
    ])
    const layout =
      options.layout ??
      createSharedRuntimeLayout({
        poolSize: options.poolSize,
        maxThreads: options.maxThreads,
        stackSize: options.stackSize,
        serviceStackSize: options.serviceStackSize,
        tlsModules: options.tlsModules,
        userAreaSize: options.userAreaSize,
        layoutBase: options.layoutBase,
        maxMemoryBytes: options.maxMemoryBytes,
        initialPages: options.initialPages,
        maxPages: options.maxPages,
        staticImageBytes: options.staticImageBytes,
        hostHeapBytes: options.hostHeapBytes,
        jobQueueCapacity: options.jobQueueCapacity,
      } satisfies SharedRuntimeLayoutOptions)
    const resolver =
      options.importResolver ??
      new WasmImportResolver({
        runtimeExportNames: runtimeExportNameSet(runtimeModule),
        hostFunctions: options.hostFunctions,
        sdlImports: options.sdlImports,
        steamImports: options.steamImports,
        unresolvedPolicy: options.unresolvedPolicy,
        defaultStackSize: options.stackSize,
        clockNs: options.clock,
        hostAllocator: options.hostAllocator,
      })
    const plan = options.importPlan ?? resolver.plan(targetModule)
    return new RuntimeHost(options, runtimeModule, targetModule, layout, resolver, plan)
  }

  private assertWaitContext(operation: string): void {
    if (isBrowserMainThread() && !this.allowMainThreadAtomicWait) {
      throw new Error(
        `${operation}: blocking wasm Atomics.wait is unavailable on the browser main thread; instantiate RuntimeHost inside a dedicated Worker (Game/Logic Worker)`
      )
    }
  }

  /**
   * Invoke a lifted target entry (default "run") on thread 0 with an x86
   * stack pointer in the shared memory, returning the x86 EAX/ESP globals.
   */
  callLiftedEntry(
    exportName = this.liftedEntryExportName,
    esp?: number
  ): { readonly eax: number; readonly esp: number } {
    this.assertWaitContext(`callLiftedEntry(${exportName})`)
    const mainStack = this.layout.slotStacks[0]
    if (!mainStack) {
      throw new Error("layout missing main thread stack")
    }
    const x86Esp = esp ?? mainStack.stackTop - HOST_FRAME_BYTES
    setStackPointer(this.runtimeInstance, mainStack.serviceStackTop)
    setEntryStackPointer(this.entryInstance, mainStack.stackTop - HOST_FRAME_BYTES)
    getWasmFunction(this.entryInstance, exportName)(x86Esp)
    setStackPointer(this.runtimeInstance, mainStack.serviceStackTop)
    setEntryStackPointer(this.entryInstance, mainStack.stackTop - HOST_FRAME_BYTES)
    return {
      eax: getI32Global(this.entryInstance, "eax"),
      esp: getI32Global(this.entryInstance, "esp"),
    }
  }

  /**
   * Call the target module's once-only initialization exports
   * (__init_memory_once / ctors) in boot order, exactly once on this host.
   */
  initializeTargetOnce(): TargetOnceInitResult {
    if (this.targetInitResult) {
      return this.targetInitResult
    }
    this.assertWaitContext("initializeTargetOnce")
    const mainStack = this.layout.slotStacks[0]
    if (!mainStack) {
      throw new Error("layout missing main thread stack")
    }
    setStackPointer(this.runtimeInstance, mainStack.serviceStackTop)
    setEntryStackPointer(this.entryInstance, mainStack.stackTop - HOST_FRAME_BYTES)
    let memoryInitCalled = this.memoryInitEarlyCalled
    if (!this.memoryInitEarlyCalled && hasWasmFunction(this.entryInstance, this.memoryInitExport)) {
      getWasmFunction(this.entryInstance, this.memoryInitExport)()
      memoryInitCalled = true
    }
    let ctorsCalled = false
    const ctorsNames = this.ctorsExport ? [this.ctorsExport] : [...CTOR_EXPORT_CANDIDATES]
    for (const name of ctorsNames) {
      if (hasWasmFunction(this.entryInstance, name)) {
        getWasmFunction(this.entryInstance, name)()
        ctorsCalled = true
        break
      }
    }
    setStackPointer(this.runtimeInstance, mainStack.serviceStackTop)
    setEntryStackPointer(this.entryInstance, mainStack.stackTop - HOST_FRAME_BYTES)
    this.targetInitResult = { memoryInitCalled, ctorsCalled }
    return this.targetInitResult
  }

  get targetInit(): TargetOnceInitResult | null {
    return this.targetInitResult
  }

  get workerErrors(): ReadonlyArray<RuntimeWorkerError> {
    return this.workerErrorList
  }

  get poolReady(): boolean {
    return this.started
  }

  get workerSlotCount(): number {
    return this.workers.length
  }

  /** Call a target-module export on the main thread (thread 0 context). */
  callTarget(exportName: string, ...args: Array<number>): number {
    this.assertWaitContext(`callTarget(${exportName})`)
    const mainStack = this.layout.slotStacks[0]
    if (!mainStack) {
      throw new Error("layout missing main thread stack")
    }
    setStackPointer(this.runtimeInstance, mainStack.serviceStackTop)
    setEntryStackPointer(this.entryInstance, mainStack.stackTop - HOST_FRAME_BYTES)
    const fn = getWasmFunction(this.entryInstance, exportName)
    return Number(fn(...args)) | 0
  }

  /**
   * Call a runtime cdecl stub on the main thread. inMainSlot=true places the
   * cdecl frame inside slot 0's stack so the runtime resolves current tid=1;
   * false uses the external scratch slot (init/attach helpers).
   */
  callRuntime(exportName: string, args: ReadonlyArray<number> = [], inMainSlot = true): number {
    this.assertWaitContext(`callRuntime(${exportName})`)
    const mainStack = this.layout.slotStacks[0]
    if (!mainStack) {
      throw new Error("layout missing main thread stack")
    }
    const scratch = inMainSlot
      ? mainStack.stackTop - HOST_FRAME_BYTES
      : this.layout.mainScratchOffset
    setStackPointer(this.runtimeInstance, mainStack.serviceStackTop)
    setEntryStackPointer(this.entryInstance, mainStack.stackTop - HOST_FRAME_BYTES)
    writeHostArgs(this.ints, scratch, args)
    return Number(getWasmFunction(this.runtimeInstance, exportName)(scratch)) | 0
  }

  /** Spawn and warm P dedicated Workers sharing the same Memory/Module. */
  async startPool(): Promise<void> {
    if (this.started) {
      return
    }
    if (this.poolSize === 0) {
      this.started = true
      return
    }
    const mainStack = this.layout.slotStacks[0]
    if (!mainStack) {
      throw new Error("layout missing main thread stack")
    }
    for (let workerId = 0; workerId < this.poolSize; workerId += 1) {
      const connection = this.adapter.createWorker(this.workerScript, {
        name: `p2w-thread-${workerId}`,
      })
      let resolveReady: () => void = noop
      let rejectReady: (error: Error) => void = noopError
      const ready = new Promise<void>((resolve, reject) => {
        resolveReady = resolve
        rejectReady = reject
      })
      let resolveStopped: () => void = noop
      const stopped = new Promise<void>((resolve) => {
        resolveStopped = resolve
      })
      connection.port.onMessage((raw) => {
        const message = parseWorkerOutbound(raw)
        if (!message || message.workerId !== workerId) {
          return
        }
        if (message.type === "ready") {
          resolveReady()
          return
        }
        if (message.type === "stopped") {
          resolveStopped()
          return
        }
        this.workerErrorList.push(message)
        if (message.slot < 0) {
          rejectReady(new Error(`worker ${workerId}: ${message.message}`))
        }
      })
      connection.port.onError?.((error) => {
        rejectReady(error instanceof Error ? error : new Error(String(error)))
      })
      const initMessage: RuntimeWorkerInitMessage = {
        type: "init",
        memory: this.layout.memory,
        runtimeModule: this.runtimeModule,
        targetModule: this.targetModule,
        configPtr: this.layout.configPtr,
        workerId,
        scratchOffset: this.layout.workerScratchOffsets[workerId] ?? this.layout.mainScratchOffset,
        bootstrapStackTop: this.layout.bootstrapStackTops[workerId] ?? mainStack.serviceStackTop,
        entryExportName: this.entryExportName,
        jobQueueBase: this.layout.jobQueueBase,
        jobQueueCapacity: this.layout.jobQueueCapacity,
        descBase: this.layout.descBase,
        descCount: this.layout.descCount,
        descStride: this.layout.descStride,
        targetMode: this.targetMode,
        liftedEntryExportName: this.liftedEntryExportName,
        targetImportBindings: this.importPlan.bindings.map((binding) => ({
          module: binding.module,
          name: binding.name,
          kind: binding.kind,
        })),
        unresolvedPolicy: this.importPlan.unresolved.length > 0 ? "stub" : "error",
        sdlShared: this.sdlShared,
        gpuCommands: this.gpuCommands,
        d3d9Shared: this.d3d9Shared,
        d3d9Width: this.d3d9Width,
        d3d9Height: this.d3d9Height,
        d3d9FixtureShaders: this.d3d9FixtureShaders,
        hostHeapBase: this.layout.hostHeapBase,
        hostHeapSize: this.layout.hostHeapSize,
        hostStubSymbols: this.hostStubSymbols,
      }
      connection.port.postMessage(initMessage)
      this.workers.push({ connection, ready, stopped })
    }
    let rejectTimeout: (error: Error) => void = noopError
    const timeout = new Promise<never>((_resolve, reject) => {
      rejectTimeout = reject
    })
    scheduleTimeout(() => rejectTimeout(new Error("timed out warming worker pool")), 10_000)
    try {
      await Promise.race([Promise.all(this.workers.map((worker) => worker.ready)), timeout])
    } catch (error) {
      for (const worker of this.workers) {
        void worker.connection.terminate()
      }
      this.workers.length = 0
      throw error
    }
    this.started = true
  }

  async shutdown(): Promise<void> {
    if (!this.started) {
      for (const worker of this.workers) {
        await worker.connection.terminate()
      }
      this.workers.length = 0
      return
    }
    this.jobQueue.requestStop()
    let timeoutResolve: () => void = noop
    const stopTimeout = new Promise<void>((resolve) => {
      timeoutResolve = resolve
    })
    scheduleTimeout(() => timeoutResolve(), 2000)
    await Promise.race([Promise.all(this.workers.map((worker) => worker.stopped)), stopTimeout])
    for (const worker of this.workers) {
      try {
        await worker.connection.terminate()
      } catch {
        // Worker may already have exited.
      }
    }
    this.workers.length = 0
    this.started = false
  }
}
