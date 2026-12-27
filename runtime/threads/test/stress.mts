import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { createNodeWorkerAdapter } from "../../../app/src/runtime/node-adapter.ts"
import { RuntimeHost } from "../../../app/src/runtime/runtime-host.ts"
import { RuntimeError, ThreadState } from "../../../app/src/runtime/abi.ts"

const runtimeWasmPath = fileURLToPath(new URL("../build/runtime-threads.wasm", import.meta.url))
const targetWasmPath = fileURLToPath(new URL("../build/p2w-test-module.wasm", import.meta.url))
const workerScript = new URL("./worker.mts", import.meta.url)

const runtimeWasm = readFileSync(runtimeWasmPath)
const targetWasm = readFileSync(targetWasmPath)

const tlsModules = [
  {
    tdata: new Uint8Array([0x11, 0x11, 0x11, 0x11, 0x22, 0x22, 0x22, 0x22]),
    tbssSize: 16,
    align: 16,
  },
  {
    tdata: new Uint8Array([0x33, 0x33, 0x33, 0x33]),
    tbssSize: 8,
    align: 16,
  },
] as const

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`assertion failed: ${message}`)
  }
}

function assertEqual(actual: number, expected: number, message: string): void {
  if (actual !== expected) {
    throw new Error(`assertion failed: ${message}: got ${actual}, expected ${expected}`)
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timeout waiting for ${label}`)
    }
    await sleep(1)
  }
}

async function runSuite(poolSize: number): Promise<void> {
  const adapter = await createNodeWorkerAdapter()
  const host = await RuntimeHost.create({
    runtimeWasm,
    targetWasm,
    workerAdapter: adapter,
    workerScript,
    poolSize,
    maxThreads: Math.max(16, poolSize + 4),
    stackSize: 1024 * 1024,
    serviceStackSize: 64 * 1024,
    tlsModules,
    userAreaSize: 64 * 1024,
  })
  try {
    await host.startPool()
    assert(host.poolReady, "worker pool warmed")
    assertEqual(host.workerSlotCount, poolSize, "worker count")
    const ctx = host.layout.userBase
    const workers = poolSize
    const randomTag = `pool=${poolSize}`

    // ABI / TLS layout consistency between TS and wasm.
    assertEqual(
      host.callRuntime("p2w_runtime_version"),
      1,
      `${randomTag} runtime version`
    )
    assertEqual(
      host.callRuntime("p2w_tls_tpoff", [0]),
      host.layout.tlsLayout.modules[0]?.tpoff ?? 0,
      `${randomTag} TLS TPOFF module 0`
    )
    assertEqual(
      host.callRuntime("p2w_tls_tpoff", [1]),
      host.layout.tlsLayout.modules[1]?.tpoff ?? 0,
      `${randomTag} TLS TPOFF module 1`
    )
    const mainDesc = host.threadTable.read(0)
    assertEqual(mainDesc.tid, 1, "main tid")
    assertEqual(mainDesc.state, ThreadState.RUNNING, "main state")
    assert(mainDesc.tlsTp !== 0, "main TLS tp initialized")

    // pthread_create/join with queued jobs and shared-memory atomics.
    assertEqual(
      host.callTarget("p2w_test_create_join", ctx, workers * 2, 10000),
      0,
      `${randomTag} create/join`
    )

    // Mutex stress.
    const mutexIters = 20000
    assertEqual(
      host.callTarget("p2w_test_mutex", ctx, workers, mutexIters),
      0,
      `${randomTag} mutex`
    )

    // Recursive mutex (PTHREAD_MUTEX_RECURSIVE attr) nested locks and trylock.
    assertEqual(
      host.callTarget("p2w_test_recursive_mutex", ctx, workers, 10000),
      0,
      `${randomTag} recursive mutex`
    )

    // pthread_attr stack size (1 MiB clamp / 256 KiB / 32 KiB / min/max) and detachstate.
    const defaultStack = host.layout.slotStacks[0]?.stackSize ?? 0
    assertEqual(
      host.callTarget("p2w_test_attr", ctx, defaultStack, defaultStack),
      0,
      `${randomTag} pthread_attr`
    )

    // errorcheck mutex, condattr(CLOCK_MONOTONIC), timed lock/sem/join, time/syscall/signal shims.
    assertEqual(
      host.callTarget("p2w_test_sync_extras", ctx, workers, 1),
      0,
      `${randomTag} sync extras`
    )

    // Condvar signal/broadcast/timedwait.
    assertEqual(host.callTarget("p2w_test_cond", ctx, workers), 0, `${randomTag} condvar`)

    // rwlock stress.
    const rwIters = 4000
    assertEqual(
      host.callTarget(
        "p2w_test_rwlock",
        ctx,
        Math.max(1, Math.floor(workers / 2)),
        Math.max(1, Math.ceil(workers / 2)),
        rwIters
      ),
      0,
      `${randomTag} rwlock`
    )

    // Unaligned RMW helper: all widths/ops + 2-worker parallel 4B/8B add/CAS.
    assertEqual(
      host.callTarget("p2w_test_unaligned", ctx, workers, 1000),
      0,
      `${randomTag} unaligned RMW`
    )

    // Semaphore producers/consumers (equal counts so posts == waits).
    const semEach = Math.max(1, Math.floor(workers / 2))
    assertEqual(
      host.callTarget("p2w_test_sem", ctx, semEach, semEach, 3000),
      0,
      `${randomTag} sem`
    )

    // pthread_once.
    assertEqual(host.callTarget("p2w_test_once", ctx, workers), 0, `${randomTag} once`)

    // Futex wait/wake + timeout / not-equal / wait64.
    assertEqual(host.callTarget("p2w_test_futex", ctx, workers), 0, `${randomTag} futex`)

    // TLS variant II + __tls_get_addr isolation and tdata/tbss/TCB.
    assertEqual(host.callTarget("p2w_test_tls", ctx, workers, 4), 0, `${randomTag} TLS`)

    // pthread_key create/getspecific/setspecific + destructors.
    assertEqual(host.callTarget("p2w_test_keys", ctx, workers, 4), 0, `${randomTag} keys`)

    // pthread_exit + destructor + join retval.
    assertEqual(host.callTarget("p2w_test_exit", ctx, workers), 0, `${randomTag} exit`)

    // pthread_detach + slot reclamation.
    assertEqual(host.callTarget("p2w_test_detach", ctx, workers), 0, `${randomTag} detach`)

    await waitFor(
      () => host.threadTable.snapshot().slice(1).every((desc) => desc.state === ThreadState.FREE),
      2000,
      `${randomTag} all thread slots free`
    )

    // TS-side ThreadTable mirror state transitions (beginRun/finish/joinWait).
    const slot = 1
    const descBefore = host.threadTable.read(slot)
    assertEqual(descBefore.state, ThreadState.FREE, "slot 1 starts free")
    const baseWord = host.layout.descBase / 4 + slot * (host.layout.descStride / 4)
    const stateIndex = baseWord + 4 / 4
    Atomics.store(host.layout.ints, baseWord + 0, 0x4242)
    Atomics.store(host.layout.ints, baseWord + 44 / 4, 0)
    Atomics.store(host.layout.ints, stateIndex, ThreadState.STARTING)
    assert(host.threadTable.beginRun(slot), "ThreadTable.beginRun")
    assertEqual(host.threadTable.state(slot), ThreadState.RUNNING, "ThreadTable running state")
    assert(host.threadTable.finish(slot, 0x77), "ThreadTable.finish")
    assertEqual(host.threadTable.state(slot), ThreadState.EXITED, "ThreadTable exited state")
    const joined = host.threadTable.joinWait(0x4242, 1000)
    assert(joined.status === "ok" && joined.result === 0x77, "ThreadTable.joinWait ok")
    assertEqual(host.threadTable.state(slot), ThreadState.FREE, "ThreadTable join reaps slot")
    Atomics.store(host.layout.ints, baseWord + 0, 0)
    Atomics.store(host.layout.ints, stateIndex, ThreadState.FREE)

    const runtimeErrors = host.workerErrors
    assert(
      runtimeErrors.length === 0,
      `${randomTag} worker errors: ${runtimeErrors.map((error) => error.message).join("; ")}`
    )
    console.log(`PASS pool=${poolSize}`)
  } finally {
    await host.shutdown()
  }
}

async function main(): Promise<void> {
  const poolSizes = [2, 3, 4]
  for (const poolSize of poolSizes) {
    await runSuite(poolSize)
  }
  console.log("ALL RUNTIME THREADS STRESS TESTS PASSED")
}

main().catch((error) => {
  console.error("FAILED:", error)
  console.error("RuntimeError constants:", RuntimeError)
  process.exitCode = 1
})
