import { ThreadState } from "./abi.ts"
import { SharedJobQueue, ThreadTable } from "./thread-table.ts"
import { instantiateWorkerInstance } from "./wasm-worker-instance.ts"
import type { WorkerTargetInit } from "./wasm-worker-instance.ts"
import {
  defaultClockNs,
  errorMessage,
  getI32Global,
  getWasmFunction,
  hasWasmFunction,
  requireSharedArrayBuffer,
  setEntryStackPointer,
  setStackPointer,
  writeHostArgs,
} from "./wasm-helpers.ts"
import type { SharedShimOptions } from "./wasm-helpers.ts"
import type { WorkerPort } from "./worker-adapter.ts"

export interface WorkerLayoutDesc {
  readonly configPtr: number
  readonly jobQueueBase: number
  readonly jobQueueCapacity: number
  readonly descBase: number
  readonly descCount: number
  readonly descStride: number
  readonly hostHeapBase: number
  readonly hostHeapSize: number
}

export interface RuntimeWorkerInitMessage extends SharedShimOptions {
  readonly type: "init"
  readonly memory: WebAssembly.Memory
  readonly runtimeModule: WebAssembly.Module
  readonly targetModule: WebAssembly.Module
  readonly targets?: ReadonlyArray<WorkerTargetInit>
  readonly layout: WorkerLayoutDesc
  readonly workerId: number
  readonly scratchOffset: number
  readonly bootstrapStackTop: number
  readonly entryExportName: string
  readonly targetMode?: "invoke" | "lifted"
  readonly liftedEntryExportName?: string
  readonly hostStubSymbols?: ReadonlyArray<string>
}

export interface RuntimeWorkerError {
  readonly type: "jobError"
  readonly workerId: number
  readonly slot: number
  readonly message: string
}

export type RuntimeWorkerOutbound =
  | RuntimeWorkerError
  | {
      readonly type: "ready"
      readonly workerId: number
      readonly runtimeVersion: number
    }
  | { readonly type: "stopped"; readonly workerId: number }

export function isRuntimeWorkerInitMessage(
  v: unknown
): v is RuntimeWorkerInitMessage {
  return typeof v === "object" && v !== null && "type" in v && v.type === "init"
}

export function runThreadWorker(port: WorkerPort): void {
  let started = false
  port.onMessage((msg) => {
    if (!started && isRuntimeWorkerInitMessage(msg)) {
      started = true
      runWorkerLoop(port, msg)
    }
  })
}

function runWorkerLoop(port: WorkerPort, init: RuntimeWorkerInitMessage): void {
  const buffer = requireSharedArrayBuffer(init.memory.buffer)
  const ints = new Int32Array(buffer)
  const l = init.layout
  function postErr(slot: number, err: unknown): void {
    port.postMessage({
      type: "jobError",
      workerId: init.workerId,
      slot,
      message: errorMessage(err),
    } satisfies RuntimeWorkerError)
  }

  let inst: ReturnType<typeof instantiateWorkerInstance>
  try {
    inst = instantiateWorkerInstance(
      { ...init, ...l, clockNs: defaultClockNs },
      { onShimWarning: (err) => console.warn("worker shim init failed:", err) }
    )
  } catch (error) {
    postErr(-1, error)
    return
  }

  const { runtimeInstance: rt, entryInstance, targets } = inst
  const queue = new SharedJobQueue(buffer, l.jobQueueBase, l.jobQueueCapacity)
  const table = new ThreadTable(buffer, l.descBase, l.descCount, l.descStride)

  function bootCall(name: string, args: ReadonlyArray<number>): number {
    writeHostArgs(ints, init.scratchOffset, args)
    return Number(getWasmFunction(rt, name)(init.scratchOffset)) | 0
  }
  try {
    setStackPointer(rt, init.bootstrapStackTop)
    const rc = bootCall("p2w_runtime_attach", [l.configPtr])
    if (rc !== 0) {
      throw new Error(`p2w_runtime_attach failed: ${rc}`)
    }
    const ver = bootCall("p2w_runtime_version", [])
    if (ver !== 1) {
      throw new Error(`unexpected runtime-threads version: ${ver}`)
    }
    port.postMessage({
      type: "ready",
      workerId: init.workerId,
      runtimeVersion: ver,
    })
  } catch (error) {
    postErr(-1, error)
    return
  }

  const lifted = init.liftedEntryExportName ?? "run"
  const hasEntry = hasWasmFunction(entryInstance, init.entryExportName)
  const hasDisp = targets.some(
    (t) => t.exportNames.has("p2w_has_addr") || t.exportNames.has("p2w_invoke")
  )
  const rootTarget = targets.find((t) => t.exportNames.has(lifted)) ?? null
  if (!hasEntry && init.targetMode !== "lifted") {
    postErr(-1, `target module missing entry export ${init.entryExportName}`)
    return
  }
  const [beginFn, finishFn] = [
    getWasmFunction(rt, "p2w_thread_begin"),
    getWasmFunction(rt, "p2w_thread_finish"),
  ]
  const invokeFn = hasEntry
    ? getWasmFunction(entryInstance, init.entryExportName)
    : null

  function resetStacks(val: number): void {
    for (const t of targets) {
      if (t.hasInstance()) {
        setEntryStackPointer(t.getInstance(), val)
      }
    }
  }
  function finishSlot(svcTop: number, frame: number, code: number): void {
    setStackPointer(rt, svcTop)
    resetStacks(frame)
    writeHostArgs(ints, frame, [code])
    finishFn(frame)
  }

  function processSlot(slot: number): void {
    if (!table.beginRun(slot)) {
      return
    }
    const d = table.read(slot)
    const frame = d.stackTop - 64
    setStackPointer(rt, d.serviceStackTop)
    writeHostArgs(ints, frame, [slot])
    const begin = Number(beginFn(frame)) | 0
    if (begin !== 0) {
      finishSlot(d.serviceStackTop, frame, begin)
      return
    }
    resetStacks(frame)
    let [result, done] = [0, false]
    try {
      if (hasDisp && inst.hasAddress(d.entryAddr)) {
        result = inst.invokeAddress(d.entryAddr, d.arg, frame)
      } else if (
        rootTarget &&
        (hasDisp || (init.targetMode === "lifted" && !hasEntry))
      ) {
        const root = rootTarget.getInstance()
        setEntryStackPointer(root, d.stackTop)
        void getWasmFunction(root, lifted)(d.stackTop)
        result = root.exports.eax === undefined ? 0 : getI32Global(root, "eax")
      } else if (invokeFn) {
        result = Number(invokeFn(d.entryAddr, d.arg)) | 0
      } else {
        throw new Error(`target missing ${init.entryExportName}/${lifted}`)
      }
    } catch (error) {
      const cur = table.read(slot)
      done =
        cur.tid !== d.tid ||
        cur.state === ThreadState.EXITED ||
        cur.state === ThreadState.FREE
      if (!done) {
        result = -1
        postErr(slot, error)
      }
    }
    if (!done && table.state(slot) !== ThreadState.EXITED) {
      finishSlot(d.serviceStackTop, frame, result)
    }
  }

  for (;;) {
    const tail = queue.observedTail()
    const slot = queue.dequeue()
    if (slot >= 0) {
      processSlot(slot)
    } else if (queue.isStopped()) {
      break
    } else {
      queue.waitOnTail(tail, 10)
    }
  }
  port.postMessage({ type: "stopped", workerId: init.workerId })
  port.close?.()
}
