import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { createNodeWorkerAdapter } from
  "../../../app/src/runtime/node-adapter.ts"
import { RuntimeHost } from "../../../app/src/runtime/runtime-host.ts"
import { RuntimeError, ThreadState } from "../../../app/src/runtime/abi.ts"

const runtimeWasmPath = fileURLToPath(
  new URL("../build/runtime-threads.wasm", import.meta.url)
)
const targetWasmPath = fileURLToPath(
  new URL("../build/p2w-test-module.wasm", import.meta.url)
)
const workerScript = new URL("./worker.mts", import.meta.url)
const runtimeWasm = readFileSync(runtimeWasmPath)
const targetWasm = readFileSync(targetWasmPath)
const tlsModules = [
  {
    tdata: new Uint8Array([
      0x11, 0x11, 0x11, 0x11, 0x22, 0x22, 0x22, 0x22,
    ]),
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
  if (!condition) throw new Error("assertion failed: " + message)
}
function assertEqual(actual: number, expected: number, msg: string) {
  if (actual !== expected) {
    throw new Error(
      "assertion failed: " + msg + ": got " + actual +
      ", expected " + expected
    )
  }
}
async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}
async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
  label: string
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timeout waiting for " + label)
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
    const tag = "pool=" + poolSize
    assertEqual(host.callRuntime("p2w_runtime_version"), 1, tag + " ver")
    assertEqual(
      host.callRuntime("p2w_tls_tpoff", [0]),
      host.layout.tlsLayout.modules[0]?.tpoff ?? 0,
      tag + " TLS TPOFF module 0"
    )
    assertEqual(
      host.callRuntime("p2w_tls_tpoff", [1]),
      host.layout.tlsLayout.modules[1]?.tpoff ?? 0,
      tag + " TLS TPOFF module 1"
    )
    const mainDesc = host.threadTable.read(0)
    assertEqual(mainDesc.tid, 1, "main tid")
    assertEqual(mainDesc.state, ThreadState.RUNNING, "main state")
    assert(mainDesc.tlsTp !== 0, "main TLS tp initialized")
    assertEqual(
      host.callTarget("p2w_test_create_join", ctx, workers * 2, 10000),
      0,
      tag + " create/join"
    )
    assertEqual(
      host.callTarget("p2w_test_mutex", ctx, workers, 20000),
      0,
      tag + " mutex"
    )
    assertEqual(
      host.callTarget("p2w_test_recursive_mutex", ctx, workers, 10000),
      0,
      tag + " recursive mutex"
    )
    const defaultStack = host.layout.slotStacks[0]?.stackSize ?? 0
    assertEqual(
      host.callTarget("p2w_test_attr", ctx, defaultStack, defaultStack),
      0,
      tag + " pthread_attr"
    )
    assertEqual(
      host.callTarget("p2w_test_sync_extras", ctx, workers, 1),
      0,
      tag + " sync extras"
    )
    assertEqual(
      host.callTarget("p2w_test_cond", ctx, workers),
      0,
      tag + " condvar"
    )
    assertEqual(
      host.callTarget("p2w_test_unaligned", ctx, workers, 1000),
      0,
      tag + " unaligned RMW"
    )
    assertEqual(
      host.callTarget("p2w_test_once", ctx, workers),
      0,
      tag + " once"
    )
    assertEqual(
      host.callTarget("p2w_test_futex", ctx, workers),
      0,
      tag + " futex"
    )
    assertEqual(
      host.callTarget("p2w_test_tls", ctx, workers, 4),
      0,
      tag + " TLS"
    )
    assertEqual(
      host.callTarget("p2w_test_keys", ctx, workers, 4),
      0,
      tag + " keys"
    )
    assertEqual(
      host.callTarget("p2w_test_exit", ctx, workers),
      0,
      tag + " exit"
    )
    assertEqual(
      host.callTarget("p2w_test_detach", ctx, workers),
      0,
      tag + " detach"
    )
    await waitFor(
      () => host.threadTable.snapshot().slice(1).every(
        (desc) => desc.state === ThreadState.FREE
      ),
      2000,
      tag + " all thread slots free"
    )
    const slot = 1
    const descBefore = host.threadTable.read(slot)
    assertEqual(descBefore.state, ThreadState.FREE, "slot 1 free")
    const baseWord = host.layout.descBase / 4 +
      slot * (host.layout.descStride / 4)
    const stateIndex = baseWord + 1
    Atomics.store(host.layout.ints, baseWord, 0x4242)
    Atomics.store(host.layout.ints, baseWord + 11, 0)
    Atomics.store(host.layout.ints, stateIndex, ThreadState.STARTING)
    assert(host.threadTable.beginRun(slot), "ThreadTable.beginRun")
    assertEqual(
      host.threadTable.state(slot),
      ThreadState.RUNNING,
      "ThreadTable running state"
    )
    assert(host.threadTable.finish(slot, 0x77), "ThreadTable.finish")
    assertEqual(
      host.threadTable.state(slot),
      ThreadState.EXITED,
      "ThreadTable exited state"
    )
    const joined = host.threadTable.joinWait(0x4242, 1000)
    assert(
      joined.status === "ok" && joined.result === 0x77,
      "ThreadTable.joinWait ok"
    )
    assertEqual(
      host.threadTable.state(slot),
      ThreadState.FREE,
      "ThreadTable join reaps slot"
    )
    Atomics.store(host.layout.ints, baseWord, 0)
    Atomics.store(host.layout.ints, stateIndex, ThreadState.FREE)
    const runtimeErrors = host.workerErrors
    assert(
      runtimeErrors.length === 0,
      tag + " worker errors: " +
        runtimeErrors.map((error) => error.message).join("; ")
    )
    console.log("PASS pool=" + poolSize)
  } finally {
    await host.shutdown()
  }
}
async function main(): Promise<void> {
  for (const poolSize of [2, 3, 4]) await runSuite(poolSize)
  console.log("ALL RUNTIME THREADS STRESS TESTS PASSED")
}
main().catch((error) => {
  console.error("FAILED:", error)
  console.error("RuntimeError constants:", RuntimeError)
  process.exitCode = 1
})
