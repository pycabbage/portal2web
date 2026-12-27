import type { HostAllocator } from "../host/sdl/memory.ts"
import type { WasmDataInitMode, WasmModuleEntry } from "../shared/manifest.ts"
import { createSharedRuntimeLayout } from "./shared-memory-layout.ts"
import type {
  LayoutSizingOptions,
  SharedRuntimeLayout,
} from "./shared-memory-layout.ts"
import { SharedJobQueue, ThreadTable } from "./thread-table.ts"
import type { AddressRange, NormalizedLinkedModule } from "./multi-module.ts"
import { WasmImportResolver, runtimeExportNameSet } from "./wasm-imports.ts"
import type {
  HostCdeclFunction,
  HostDirectFunction,
  WasmImportPlan,
} from "./wasm-imports.ts"
import { instantiateWorkerInstance } from "./wasm-worker-instance.ts"
import type {
  WorkerInstanceResult,
  WorkerTargetRuntime,
} from "./wasm-worker-instance.ts"
import {
  compileWasmInput,
  defaultClockNs,
  getI32Global,
  getWasmFunction,
  isBrowserMainThread,
  setEntryStackPointer,
  setStackPointer,
  writeHostArgs,
} from "./wasm-helpers.ts"
import type { SharedShimOptions, WasmInput } from "./wasm-helpers.ts"
import type { WorkerAdapter, WorkerConnection } from "./worker-adapter.ts"
import type {
  RuntimeWorkerError,
  RuntimeWorkerInitMessage,
  RuntimeWorkerOutbound,
} from "./worker-main.ts"

export type { WasmInput }

export interface RuntimeTargetInput {
  readonly entry?: WasmModuleEntry
  readonly module: WebAssembly.Module
  readonly importPlan: WasmImportPlan
  readonly modules?: ReadonlyArray<NormalizedLinkedModule>
  readonly ranges?: ReadonlyArray<AddressRange>
  readonly liftedEntryExportName?: string
  readonly memoryInitExport?: string
  readonly ctorsExport?: string
  readonly dataInit?: WasmDataInitMode
}

export interface RuntimeHostOptions
  extends LayoutSizingOptions, SharedShimOptions {
  readonly runtimeWasm: WasmInput
  readonly targetWasm?: WasmInput
  readonly targetTargets?: ReadonlyArray<RuntimeTargetInput>
  readonly workerAdapter: WorkerAdapter
  readonly workerScript: string | URL
  readonly poolSize: number
  readonly entryExportName?: string
  readonly clock?: (clockId: number) => bigint
  readonly layout?: SharedRuntimeLayout
  readonly hostFunctions?: Readonly<Record<string, HostCdeclFunction>>
  readonly hostAllocator?: HostAllocator
  readonly sdlImports?: Readonly<Record<string, HostDirectFunction>>
  readonly steamImports?: Readonly<Record<string, HostDirectFunction>>
  readonly importResolver?: WasmImportResolver
  readonly importPlan?: WasmImportPlan
  readonly targetMode?: "invoke" | "lifted"
  readonly liftedEntryExportName?: string
  readonly targetBoot?: "none" | "immediate" | "deferred"
  readonly earlyMemoryInit?: boolean
  readonly memoryInitExport?: string
  readonly ctorsExport?: string
  readonly allowMainThreadAtomicWait?: boolean
  readonly workerHostStubSymbols?: ReadonlyArray<string>
}

export interface TargetOnceInitResult {
  readonly memoryInitCalled: boolean
  readonly ctorsCalled: boolean
}

const CTORS = [
  "__wasm_call_ctors",
  "_initialize",
  "__wasm_init_memory",
] as const

interface TargetMeta {
  readonly runtime: WorkerTargetRuntime
  readonly entry: WasmModuleEntry | undefined
  readonly modules: ReadonlyArray<NormalizedLinkedModule>
  readonly memoryInitExport: string
  readonly ctorsExport: string | undefined
  memoryInitCalled: boolean
  ctorsCalled: boolean
}

function deferred() {
  let resolve!: () => void
  let reject!: (e: Error) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
function isUnref(v: unknown): v is { unref(): void } {
  return (
    typeof v === "object" &&
    v !== null &&
    "unref" in v &&
    typeof v.unref === "function"
  )
}
function withTimeout<T>(p: Promise<T>, ms: number, err?: string) {
  return Promise.race([
    p,
    new Promise<undefined>((res, rej) => {
      const id: unknown = setTimeout(
        () => (err ? rej(new Error(err)) : res(undefined)),
        ms
      )
      if (isUnref(id)) {
        id.unref()
      }
    }),
  ])
}
function parseOutbound(v: unknown): RuntimeWorkerOutbound | null {
  if (
    typeof v !== "object" ||
    v === null ||
    !("type" in v) ||
    !("workerId" in v) ||
    typeof v.workerId !== "number"
  ) {
    return null
  }
  const { workerId } = v
  if (
    v.type === "ready" &&
    "runtimeVersion" in v &&
    typeof v.runtimeVersion === "number"
  ) {
    return { type: "ready", workerId, runtimeVersion: v.runtimeVersion }
  }
  if (v.type === "stopped") {
    return { type: "stopped", workerId }
  }
  if (
    v.type === "jobError" &&
    "slot" in v &&
    typeof v.slot === "number" &&
    "message" in v &&
    typeof v.message === "string"
  ) {
    return { type: "jobError", workerId, slot: v.slot, message: v.message }
  }
  return null
}

export class RuntimeHost {
  readonly memory: WebAssembly.Memory
  readonly layout: SharedRuntimeLayout
  readonly threadTable: ThreadTable
  private readonly jobQueue: SharedJobQueue
  private readonly rtMod: WebAssembly.Module
  private readonly opts: RuntimeHostOptions
  private readonly inst: WorkerInstanceResult
  private readonly slots: Array<TargetMeta>
  private readonly workers: Array<{
    readonly conn: WorkerConnection
    readonly ready: Promise<void>
    readonly stopped: Promise<void>
  }> = []
  private readonly errList: Array<RuntimeWorkerError> = []
  private started = false
  private initRes: TargetOnceInitResult | null = null
  private initErr: Error | null = null

  private constructor(
    opts: RuntimeHostOptions,
    rtMod: WebAssembly.Module,
    targets: ReadonlyArray<RuntimeTargetInput>,
    layout: SharedRuntimeLayout,
    resolver: WasmImportResolver
  ) {
    const primary = targets[0]
    if (!primary) {
      throw new Error("RuntimeHost requires at least one target module")
    }
    this.opts = opts
    this.rtMod = rtMod
    this.layout = layout
    this.memory = layout.memory
    this.threadTable = new ThreadTable(
      layout.buffer,
      layout.descBase,
      layout.descCount,
      layout.descStride
    )
    this.jobQueue = new SharedJobQueue(
      layout.buffer,
      layout.jobQueueBase,
      layout.jobQueueCapacity
    )
    const main = this.mainStack()
    const frame = main.stackTop - 64
    const [defLifted, defMemInit] = [
      opts.liftedEntryExportName ?? "run",
      opts.memoryInitExport ?? "__init_memory_once",
    ]
    this.inst = instantiateWorkerInstance(
      {
        memory: layout.memory,
        runtimeModule: rtMod,
        targetModule: primary.module,
        targets: targets.map((t, i) => ({
          module: t.module,
          importPlan: t.importPlan,
          ranges: t.ranges,
          liftedEntryExportName:
            t.liftedEntryExportName ??
            (i === 0 ? defLifted : (t.entry?.entryExport ?? defLifted)),
        })),
        clockNs: opts.clock ?? defaultClockNs,
        importResolver: resolver,
        importPlan: primary.importPlan,
        defaultEntryEsp: frame,
        serviceStackTop: main.serviceStackTop,
      },
      {
        callX86: (a, arg) =>
          this.inst.hasAddress(a) ? this.inst.invokeAddress(a, arg) : -1,
      }
    )
    this.slots = targets.map((t, i) => {
      const runtime = this.inst.targets[i]
      if (!runtime) {
        throw new Error(`missing target runtime ${i}`)
      }
      const meta: TargetMeta = {
        runtime,
        entry: t.entry,
        modules: t.modules ?? [],
        memoryInitExport:
          t.memoryInitExport ?? t.entry?.memoryInitExport ?? defMemInit,
        ctorsExport: t.ctorsExport ?? t.entry?.ctorsExport ?? opts.ctorsExport,
        memoryInitCalled: false,
        ctorsCalled: false,
      }
      const early =
        t.dataInit === "passive-once" || (i === 0 && opts.earlyMemoryInit)
      if (early && runtime.exportNames.has(meta.memoryInitExport)) {
        this.inst.runWithTarget(runtime, frame, (inst) => {
          getWasmFunction(inst, meta.memoryInitExport)()
          meta.memoryInitCalled = true
        })
      }
      return meta
    })
    this.resetStacks()
    writeHostArgs(layout.ints, layout.mainScratchOffset, [layout.configPtr])
    const rc =
      Number(
        getWasmFunction(
          this.inst.runtimeInstance,
          "p2w_runtime_init"
        )(layout.mainScratchOffset)
      ) | 0
    if (rc !== 0) {
      throw new Error(`p2w_runtime_init failed: ${rc}`)
    }
    this.resetStacks()
    if ((opts.targetBoot ?? "none") === "immediate") {
      this.initializeTargetOnce()
    }
  }

  static async create(opts: RuntimeHostOptions): Promise<RuntimeHost> {
    const rtMod = await compileWasmInput(opts.runtimeWasm)
    const raw = opts.targetTargets
    const compiled = raw?.length
      ? await Promise.all(raw.map((t) => compileWasmInput(t.module)))
      : opts.targetWasm
        ? [await compileWasmInput(opts.targetWasm)]
        : []
    const primary = compiled[0]
    if (!primary) {
      throw new Error("RuntimeHost requires targetWasm or targetTargets")
    }
    const layout = opts.layout ?? createSharedRuntimeLayout(opts)
    const resolver =
      opts.importResolver ??
      new WasmImportResolver({
        runtimeExportNames: runtimeExportNameSet(rtMod),
        hostFunctions: opts.hostFunctions,
        sdlImports: opts.sdlImports,
        steamImports: opts.steamImports,
        unresolvedPolicy: opts.unresolvedPolicy,
        defaultStackSize: opts.stackSize,
        clockNs: opts.clock,
        hostAllocator: opts.hostAllocator,
      })
    const targets: Array<RuntimeTargetInput> = raw?.length
      ? raw.map((t, i) => ({ ...t, module: compiled[i] ?? t.module }))
      : [
          {
            module: primary,
            importPlan: opts.importPlan ?? resolver.plan(primary),
            liftedEntryExportName: opts.liftedEntryExportName,
            memoryInitExport: opts.memoryInitExport,
            ctorsExport: opts.ctorsExport,
            dataInit: opts.earlyMemoryInit ? "passive-once" : undefined,
          },
        ]
    return new RuntimeHost(opts, rtMod, targets, layout, resolver)
  }

  private mainStack() {
    const s = this.layout.slotStacks[0]
    if (!s) {
      throw new Error("layout missing main thread stack")
    }
    return s
  }
  private mainFrame(): number {
    return this.mainStack().stackTop - 64
  }
  private assertWait(op: string): void {
    if (isBrowserMainThread() && !this.opts.allowMainThreadAtomicWait) {
      throw new Error(`${op}: Atomics.wait unavailable on browser main thread`)
    }
  }
  private resetStacks(): void {
    const main = this.layout.slotStacks[0]
    if (!main) {
      return
    }
    setStackPointer(this.inst.runtimeInstance, main.serviceStackTop)
    const frame = main.stackTop - 64
    for (const t of this.inst.targets) {
      if (t.hasInstance()) {
        setEntryStackPointer(t.getInstance(), frame)
      }
    }
  }

  hasLiftedAddress(addr: number): boolean {
    return this.inst.hasAddress(addr)
  }
  invokeLiftedAddress(addr: number, arg: number, esp?: number): number {
    this.assertWait("invokeLiftedAddress")
    return this.inst.invokeAddress(addr, arg, esp)
  }

  private selectSlot(
    sel: string | number | undefined,
    exp: string
  ): TargetMeta {
    const slot = this.slots.find(
      (s) =>
        s.runtime.exportNames.has(exp) &&
        (sel === undefined ||
          (typeof sel === "number"
            ? s.runtime.index === sel
            : s.runtime.index === Number(sel) ||
              s.entry?.id === sel ||
              s.modules.some((m) => m.name === sel)))
    )
    if (!slot) {
      getWasmFunction(this.inst.entryInstance, exp)
      throw new Error(`target module missing export ${exp}`)
    }
    return slot
  }

  callLiftedEntry(
    exportName = this.opts.liftedEntryExportName ?? "run",
    esp?: number,
    target?: string | number
  ): { readonly eax: number; readonly esp: number } {
    this.assertWait(`callLiftedEntry(${exportName})`)
    const frame = this.mainFrame()
    const slot = this.selectSlot(target, exportName)
    this.inst.runWithTarget(slot.runtime, frame, (inst) => {
      if (esp !== undefined) {
        setEntryStackPointer(inst, esp)
      }
      getWasmFunction(inst, exportName)(esp ?? frame)
    })
    const inst = slot.runtime.getInstance()
    return { eax: getI32Global(inst, "eax"), esp: getI32Global(inst, "esp") }
  }

  private runPhase(
    frame: number,
    flag: "memoryInitCalled" | "ctorsCalled",
    getExp: (s: TargetMeta) => string | undefined
  ): boolean {
    let called = false
    for (const s of this.slots) {
      if (s[flag]) {
        called = true
        continue
      }
      const name = getExp(s)
      if (name) {
        this.inst.runWithTarget(s.runtime, frame, (i) =>
          getWasmFunction(i, name)()
        )
        s[flag] = true
        called = true
      }
    }
    return called
  }

  initializeTargetOnce(): TargetOnceInitResult {
    if (this.initRes) {
      return this.initRes
    }
    if (this.initErr) {
      throw this.initErr
    }
    this.assertWait("initializeTargetOnce")
    const frame = this.mainFrame()
    try {
      const memoryInitCalled = this.runPhase(frame, "memoryInitCalled", (s) =>
        s.runtime.exportNames.has(s.memoryInitExport)
          ? s.memoryInitExport
          : undefined
      )
      const ctorsCalled = this.runPhase(frame, "ctorsCalled", (s) =>
        s.ctorsExport !== undefined
          ? s.runtime.exportNames.has(s.ctorsExport)
            ? s.ctorsExport
            : undefined
          : CTORS.find((n) => s.runtime.exportNames.has(n))
      )
      this.resetStacks()
      this.initRes = { memoryInitCalled, ctorsCalled }
      return this.initRes
    } catch (error) {
      this.resetStacks()
      this.initErr = error instanceof Error ? error : new Error(String(error))
      throw this.initErr
    }
  }

  get workerErrors(): ReadonlyArray<RuntimeWorkerError> {
    return this.errList
  }
  get poolReady(): boolean {
    return this.started
  }
  get workerSlotCount(): number {
    return this.workers.length
  }

  callTarget(exportName: string, ...args: Array<number>): number {
    this.assertWait(`callTarget(${exportName})`)
    if (exportName === "p2w_has_addr") {
      return this.inst.hasAddress(Number(args[0]) | 0) ? 1 : 0
    }
    if (exportName === "p2w_invoke") {
      return this.inst.invokeAddress(Number(args[0]) | 0, Number(args[1]) | 0)
    }
    return this.inst.runWithTarget(
      this.selectSlot(undefined, exportName).runtime,
      this.mainFrame(),
      (i) => Number(getWasmFunction(i, exportName)(...args)) | 0
    )
  }

  callRuntime(
    exportName: string,
    args: ReadonlyArray<number> = [],
    inMainSlot = true
  ): number {
    this.assertWait(`callRuntime(${exportName})`)
    const scratch = inMainSlot
      ? this.mainFrame()
      : this.layout.mainScratchOffset
    this.resetStacks()
    writeHostArgs(this.layout.ints, scratch, args)
    try {
      return (
        Number(
          getWasmFunction(this.inst.runtimeInstance, exportName)(scratch)
        ) | 0
      )
    } finally {
      this.resetStacks()
    }
  }

  async startPool(): Promise<void> {
    const o = this.opts
    if (this.started || o.poolSize === 0) {
      this.started = true
      return
    }
    const l = this.layout
    const main = this.mainStack()
    const primary = this.inst.targets[0]
    if (!primary) {
      throw new Error("missing primary target")
    }
    const baseMsg = {
      type: "init" as const,
      memory: this.memory,
      runtimeModule: this.rtMod,
      targetModule: primary.module,
      targets: this.inst.targets.map((t) => ({
        module: t.module,
        liftedEntryExportName: t.liftedEntryExportName,
        ranges: t.ranges,
      })),
      layout: {
        configPtr: l.configPtr,
        jobQueueBase: l.jobQueueBase,
        jobQueueCapacity: l.jobQueueCapacity,
        descBase: l.descBase,
        descCount: l.descCount,
        descStride: l.descStride,
        hostHeapBase: l.hostHeapBase,
        hostHeapSize: l.hostHeapSize,
      },
      entryExportName: o.entryExportName ?? "p2w_invoke",
      targetMode: o.targetMode ?? "invoke",
      liftedEntryExportName: o.liftedEntryExportName ?? "run",
      unresolvedPolicy: this.inst.importPlan.unresolved.length
        ? ("stub" as const)
        : ("error" as const),
      sdlShared: o.sdlShared,
      gpuCommands: o.gpuCommands,
      d3d9Shared: o.d3d9Shared,
      d3d9Width: o.d3d9Width,
      d3d9Height: o.d3d9Height,
      d3d9FixtureShaders: o.d3d9FixtureShaders === true,
      hostStubSymbols:
        o.workerHostStubSymbols ?? Object.keys(o.hostFunctions ?? {}),
    }
    for (let id = 0; id < o.poolSize; id += 1) {
      const conn = o.workerAdapter.createWorker(o.workerScript, {
        name: `p2w-thread-${id}`,
      })
      const [ready, stopped] = [deferred(), deferred()]
      conn.port.onMessage((raw) => {
        const msg = parseOutbound(raw)
        if (!msg || msg.workerId !== id) {
          return
        }
        if (msg.type === "ready") {
          ready.resolve()
        } else if (msg.type === "stopped") {
          stopped.resolve()
        } else {
          this.errList.push(msg)
          if (msg.slot < 0) {
            ready.reject(new Error(`worker ${id}: ${msg.message}`))
          }
        }
      })
      conn.port.onError?.((err) =>
        ready.reject(err instanceof Error ? err : new Error(String(err)))
      )
      const msg: RuntimeWorkerInitMessage = {
        ...baseMsg,
        workerId: id,
        scratchOffset: l.workerScratchOffsets[id] ?? l.mainScratchOffset,
        bootstrapStackTop: l.bootstrapStackTops[id] ?? main.serviceStackTop,
      }
      conn.port.postMessage(msg)
      this.workers.push({
        conn,
        ready: ready.promise,
        stopped: stopped.promise,
      })
    }
    try {
      await withTimeout(
        Promise.all(this.workers.map((w) => w.ready)),
        10_000,
        "timed out warming worker pool"
      )
    } catch (error) {
      for (const w of this.workers) {
        void w.conn.terminate()
      }
      this.workers.length = 0
      throw error
    }
    this.started = true
  }

  async shutdown(): Promise<void> {
    if (this.started) {
      this.jobQueue.requestStop()
      await withTimeout(Promise.all(this.workers.map((w) => w.stopped)), 2000)
      this.started = false
    }
    for (const w of this.workers) {
      try {
        await w.conn.terminate()
      } catch {
        // Worker may already have exited.
      }
    }
    this.workers.length = 0
  }
}
