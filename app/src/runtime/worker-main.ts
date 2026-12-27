import { ThreadState } from "./abi.ts"
import { SharedJobQueue } from "./shared-job-queue.ts"
import { ThreadTable } from "./thread-table.ts"
import { instantiateWorkerInstance } from "./wasm-worker-instance.ts"
import {
  getI32Global,
  getWasmFunction,
  hasWasmFunction,
  isMutableGlobal,
  requireSharedArrayBuffer,
  setStackPointer,
  setStackPointerIfPresent,
} from "./wasm-helpers.ts"
import type { WorkerPort } from "./worker-adapter.ts"

export interface RuntimeWorkerInitMessage {
  readonly type: "init"
  readonly memory: WebAssembly.Memory
  readonly runtimeModule: WebAssembly.Module
  readonly targetModule: WebAssembly.Module
  readonly configPtr: number
  readonly workerId: number
  readonly scratchOffset: number
  readonly bootstrapStackTop: number
  readonly entryExportName: string
  readonly jobQueueBase: number
  readonly jobQueueCapacity: number
  readonly descBase: number
  readonly descCount: number
  readonly descStride: number
  readonly targetMode?: "invoke" | "lifted"
  readonly liftedEntryExportName?: string
  readonly targetImportBindings?: ReadonlyArray<{
    readonly module: string
    readonly name: string
    readonly kind: string
  }>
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
}

export interface RuntimeWorkerError {
  readonly type: "jobError"
  readonly workerId: number
  readonly slot: number
  readonly message: string
}

export interface RuntimeWorkerReady {
  readonly type: "ready"
  readonly workerId: number
  readonly runtimeVersion: number
}

export interface RuntimeWorkerStopped {
  readonly type: "stopped"
  readonly workerId: number
}

export type RuntimeWorkerOutbound = RuntimeWorkerError | RuntimeWorkerReady | RuntimeWorkerStopped

export function isRuntimeWorkerInitMessage(value: unknown): value is RuntimeWorkerInitMessage {
  return typeof value === "object" && value !== null && "type" in value && value.type === "init"
}

const HOST_FRAME_BYTES = 64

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

function clockNs(clockId: number): bigint {
  if (clockId === 0) {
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

export function runThreadWorker(port: WorkerPort): void {
  let initialized = false
  port.onMessage((message) => {
    if (initialized) {
      return
    }
    if (!isRuntimeWorkerInitMessage(message)) {
      return
    }
    initialized = true
    runWorkerLoop(port, message)
  })
}

function runWorkerLoop(port: WorkerPort, init: RuntimeWorkerInitMessage): void {
  const buffer = requireSharedArrayBuffer(init.memory.buffer)
  const ints = new Int32Array(buffer)
  let runtimeInstance: WebAssembly.Instance
  let entryInstance: WebAssembly.Instance
  try {
    const instantiated = instantiateWorkerInstance(
      {
        ...init,
        clockNs,
        configPtr: init.configPtr,
        scratchOffset: init.scratchOffset,
      },
      {
        onShimWarning: (error) => console.warn("worker shim initialization failed:", error),
      }
    )
    runtimeInstance = instantiated.runtimeInstance
    entryInstance = instantiated.entryInstance
  } catch (error) {
    port.postMessage({
      type: "jobError",
      workerId: init.workerId,
      slot: -1,
      message: error instanceof Error ? error.message : String(error),
    } satisfies RuntimeWorkerError)
    return
  }
  const queue = new SharedJobQueue(buffer, init.jobQueueBase, init.jobQueueCapacity)
  const table = new ThreadTable(buffer, init.descBase, init.descCount, init.descStride)

  try {
    setStackPointer(runtimeInstance, init.bootstrapStackTop)
    writeHostArgs(ints, init.scratchOffset, [init.configPtr])
    const attach = getWasmFunction(runtimeInstance, "p2w_runtime_attach")
    const attachResult = Number(attach(init.scratchOffset)) | 0
    if (attachResult !== 0) {
      throw new Error(`p2w_runtime_attach failed: ${attachResult}`)
    }
    writeHostArgs(ints, init.scratchOffset, [])
    const versionExport = getWasmFunction(runtimeInstance, "p2w_runtime_version")
    const runtimeVersion = Number(versionExport(init.scratchOffset)) | 0
    if (runtimeVersion !== 1) {
      throw new Error(`unexpected runtime-threads version: ${runtimeVersion}`)
    }
    port.postMessage({
      type: "ready",
      workerId: init.workerId,
      runtimeVersion,
    } satisfies RuntimeWorkerReady)
  } catch (error) {
    port.postMessage({
      type: "jobError",
      workerId: init.workerId,
      slot: -1,
      message: error instanceof Error ? error.message : String(error),
    } satisfies RuntimeWorkerError)
    return
  }

  const liftedEntry = init.liftedEntryExportName ?? "run"
  const invokeIsLiftedRun =
    init.targetMode === "lifted" && !hasWasmFunction(entryInstance, init.entryExportName)
  const resolvedEntryName = invokeIsLiftedRun
    ? hasWasmFunction(entryInstance, liftedEntry)
      ? liftedEntry
      : null
    : hasWasmFunction(entryInstance, init.entryExportName)
      ? init.entryExportName
      : null
  if (resolvedEntryName === null && init.targetMode !== "lifted") {
    port.postMessage({
      type: "jobError",
      workerId: init.workerId,
      slot: -1,
      message: `target module missing entry export ${init.entryExportName}`,
    } satisfies RuntimeWorkerError)
    return
  }
  const threadBegin = getWasmFunction(runtimeInstance, "p2w_thread_begin")
  const threadFinish = getWasmFunction(runtimeInstance, "p2w_thread_finish")
  const invoke = resolvedEntryName ? getWasmFunction(entryInstance, resolvedEntryName) : null
  const p2wHasAddr = hasWasmFunction(entryInstance, "p2w_has_addr")
    ? getWasmFunction(entryInstance, "p2w_has_addr")
    : null
  const p2wInvoke = hasWasmFunction(entryInstance, "p2w_invoke")
    ? getWasmFunction(entryInstance, "p2w_invoke")
    : null
  const rootRun = hasWasmFunction(entryInstance, liftedEntry)
    ? getWasmFunction(entryInstance, liftedEntry)
    : null

  const processSlot = (slot: number): void => {
    if (!table.beginRun(slot)) {
      return
    }
    const desc = table.read(slot)
    const jobTid = desc.tid
    const frame = desc.stackTop - HOST_FRAME_BYTES
    setStackPointer(runtimeInstance, desc.serviceStackTop)
    writeHostArgs(ints, frame, [slot])
    const beginResult = Number(threadBegin(frame)) | 0
    if (beginResult !== 0) {
      setStackPointer(runtimeInstance, desc.serviceStackTop)
      setEntryStackPointer(entryInstance, frame)
      writeHostArgs(ints, frame, [beginResult])
      threadFinish(frame)
      return
    }
    setEntryStackPointer(entryInstance, frame)
    let result = 0
    let alreadyFinished = false
    try {
      if (p2wHasAddr && p2wInvoke) {
        const hasAddr = Number(p2wHasAddr(desc.entryAddr)) | 0
        if (hasAddr === 1) {
          result = Number(p2wInvoke(desc.entryAddr, desc.arg)) | 0
        } else if (rootRun) {
          void rootRun(desc.stackTop)
          result = entryInstance.exports.eax === undefined ? 0 : getI32Global(entryInstance, "eax")
        } else if (invoke) {
          result = Number(invoke(desc.entryAddr, desc.arg)) | 0
        } else {
          throw new Error(
            `target module missing entry export ${init.entryExportName}/${liftedEntry}`
          )
        }
      } else if (!invoke) {
        throw new Error(`target module missing entry export ${init.entryExportName}/${liftedEntry}`)
      } else if (invokeIsLiftedRun) {
        void invoke(desc.stackTop)
        result = entryInstance.exports.eax === undefined ? 0 : getI32Global(entryInstance, "eax")
      } else {
        result = Number(invoke(desc.entryAddr, desc.arg)) | 0
      }
    } catch (error) {
      // pthread_exit() marks the thread EXITED (and may be immediately reaped
      // by a concurrent join/detach or even reused) before trapping. Only
      // report an unexpected trap when this job is still RUNNING with the
      // same tid.
      const current = table.read(slot)
      alreadyFinished =
        current.tid !== jobTid ||
        current.state === ThreadState.EXITED ||
        current.state === ThreadState.FREE
      if (!alreadyFinished) {
        result = -1
        const message = error instanceof Error ? error.message : String(error)
        port.postMessage({
          type: "jobError",
          workerId: init.workerId,
          slot,
          message,
        } satisfies RuntimeWorkerError)
      }
    }
    if (!alreadyFinished && table.state(slot) !== ThreadState.EXITED) {
      setStackPointer(runtimeInstance, desc.serviceStackTop)
      setEntryStackPointer(entryInstance, frame)
      writeHostArgs(ints, frame, [result])
      threadFinish(frame)
    }
  }

  while (true) {
    const observedTail = queue.observedTail()
    const slot = queue.dequeue()
    if (slot >= 0) {
      processSlot(slot)
      continue
    }
    if (queue.isStopped()) {
      break
    }
    queue.waitOnTail(observedTail, 10)
  }
  port.postMessage({ type: "stopped", workerId: init.workerId } satisfies RuntimeWorkerStopped)
  port.close?.()
}
