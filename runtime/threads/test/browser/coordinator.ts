
import { RuntimeHost } from "../../../../app/src/runtime/runtime-host.ts"
import { browserWorkerAdapter } from "../../../../app/src/runtime/browser-adapter.ts"
import { ThreadState } from "../../../../app/src/runtime/abi.ts"

type AnyRecord = Record<string, unknown>

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error("assertion failed: " + msg)
}
function assertEq(a: number, b: number, msg: string) {
  if (a !== b) throw new Error("assertion failed: " + msg + ": got " + a + ", expected " + b)
}
function sleep(ms: number) { return new Promise<void>((r) => setTimeout(r, ms)) }
async function waitFor(pred: () => boolean, timeoutMs: number, label: string) {
  const t0 = performance.now()
  while (!pred()) {
    if (performance.now() - t0 > timeoutMs) throw new Error("timeout waiting for " + label)
    await sleep(2)
  }
}

const tlsModules = [
  { tdata: new Uint8Array([0x11, 0x11, 0x11, 0x11, 0x22, 0x22, 0x22, 0x22]), tbssSize: 16, align: 16 },
  { tdata: new Uint8Array([0x33, 0x33, 0x33, 0x33]), tbssSize: 8, align: 16 },
]

async function testModuleMemorySharing(runtimeModule: WebAssembly.Module, targetModule: WebAssembly.Module, memory: WebAssembly.Memory, probeOffset: number): Promise<AnyRecord> {
  const workerSource = `
    onmessage = (e) => {
      try {
        const { memory, runtimeModule, targetModule, probeOffset, workerId } = e.data;
        const head = new Int32Array(memory.buffer, probeOffset, 4);
        const bufIsSab = memory.buffer instanceof SharedArrayBuffer;
        const rt = new WebAssembly.Instance(runtimeModule, { env: {
          memory,
          p2w_clock_ns: () => 0n,
          p2w_call_x86: () => 0,
        }});
        const tg = new WebAssembly.Instance(targetModule, { env: { ...rt.exports, memory }});
        const add = Atomics.add(head, 1, 1) + 1;
        Atomics.store(head, 2 + (workerId & 1), 0x12340000 + workerId);
        postMessage({ type:'ok', workerId, bufIsSab, moduleIsModule: runtimeModule instanceof WebAssembly.Module, targetIsModule: targetModule instanceof WebAssembly.Module, rtExports: Object.keys(rt.exports).length, tgExports: Object.keys(tg.exports).length, add });
      } catch (err) { postMessage({ type:'error', message: String(err && err.stack || err) }); }
    };
  `
  const url = URL.createObjectURL(new Blob([workerSource], { type: "text/javascript" }))
  const workers = [0, 1].map(() => new Worker(url))
  const done = workers.map((w, idx) => new Promise<AnyRecord>((resolve, reject) => {
    w.onmessage = (e) => { if (e.data.type === "ok") resolve(e.data as AnyRecord); else reject(new Error(String((e.data as AnyRecord).message))) }
    w.onerror = (e) => reject(new Error(e.message))
    w.postMessage({ memory, runtimeModule, targetModule, probeOffset, workerId: idx })
  }))
  const out = await Promise.all(done)
  workers.forEach((w) => w.terminate()); URL.revokeObjectURL(url)
  const ia = new Int32Array(memory.buffer, probeOffset, 4)
  return { workers: out, combinedAdd: ia[1], mainBufIsSAB: memory.buffer instanceof SharedArrayBuffer }
}

async function runPoolSuite(runtimeWasm: Uint8Array, targetWasm: Uint8Array, workerUrl: URL, poolSize: number): Promise<AnyRecord> {
  const t0 = performance.now()
  const host = await RuntimeHost.create({
    runtimeWasm,
    targetWasm,
    workerAdapter: browserWorkerAdapter,
    workerScript: workerUrl,
    poolSize,
    maxThreads: Math.max(16, poolSize + 4),
    stackSize: 1024 * 1024,
    serviceStackSize: 64 * 1024,
    tlsModules,
    userAreaSize: 64 * 1024,
  })
  const suite: AnyRecord = { poolSize, steps: [] }
  const mark = (name: string, fn: () => void) => {
    const s = performance.now()
    fn()
    suite.steps.push({ name, ms: Math.round((performance.now() - s) * 1000) / 1000 })
  }
  try {
    const s0 = performance.now()
    await host.startPool()
    suite.startPoolMs = Math.round((performance.now() - s0) * 1000) / 1000
    assert(host.poolReady, "pool warmed")
    assertEq(host.workerSlotCount, poolSize, "worker count")
    suite.workerSlotCount = host.workerSlotCount
    suite.sharedMemoryIsSAB = host.memory.buffer instanceof SharedArrayBuffer
    suite.runtimeModuleIsModule = host.runtimeModule instanceof WebAssembly.Module
    suite.targetModuleIsModule = host.targetModule instanceof WebAssembly.Module
    suite.moduleSharing = await testModuleMemorySharing(host.runtimeModule, host.targetModule, host.memory, host.layout.userBase + host.layout.userAreaSize - 16)

    const ctx = host.layout.userBase
    const workers = poolSize
    mark("runtime_version", () => assertEq(host.callRuntime("p2w_runtime_version"), 1, "runtime version"))
    mark("tls_tpoff", () => {
      assertEq(host.callRuntime("p2w_tls_tpoff", [0]), host.layout.tlsLayout.modules[0]?.tpoff ?? 0, "TPOFF 0")
      assertEq(host.callRuntime("p2w_tls_tpoff", [1]), host.layout.tlsLayout.modules[1]?.tpoff ?? 0, "TPOFF 1")
    })
    const mainDesc = host.threadTable.read(0)
    assertEq(mainDesc.tid, 1, "main tid")
    assertEq(mainDesc.state, ThreadState.RUNNING, "main state")
    assert(mainDesc.tlsTp !== 0, "main TLS tp initialized")
    suite.mainDesc = { tid: mainDesc.tid, state: mainDesc.state, tlsTp: mainDesc.tlsTp }

    mark("create_join", () => assertEq(host.callTarget("p2w_test_create_join", ctx, workers * 2, 10000), 0, "create/join"))
    mark("mutex", () => assertEq(host.callTarget("p2w_test_mutex", ctx, workers, 20000), 0, "mutex"))
    mark("recursive_mutex", () => assertEq(host.callTarget("p2w_test_recursive_mutex", ctx, workers, 10000), 0, "recursive mutex"))
    mark("pthread_attr", () => {
      const defaultStack = host.layout.slotStacks[0]?.stackSize ?? 0
      assertEq(host.callTarget("p2w_test_attr", ctx, defaultStack, defaultStack), 0, "pthread_attr")
    })
    mark("sync_extras", () => assertEq(host.callTarget("p2w_test_sync_extras", ctx, workers, 1), 0, "sync extras"))
    mark("cond", () => assertEq(host.callTarget("p2w_test_cond", ctx, workers), 0, "cond"))
    mark("rwlock", () => assertEq(host.callTarget("p2w_test_rwlock", ctx, Math.max(1, Math.floor(workers / 2)), Math.max(1, Math.ceil(workers / 2)), 4000), 0, "rwlock"))
    const semEach = Math.max(1, Math.floor(workers / 2))
    mark("sem", () => assertEq(host.callTarget("p2w_test_sem", ctx, semEach, semEach, 3000), 0, "sem"))
    mark("once", () => assertEq(host.callTarget("p2w_test_once", ctx, workers), 0, "once"))
    mark("futex", () => assertEq(host.callTarget("p2w_test_futex", ctx, workers), 0, "futex"))
    mark("tls", () => assertEq(host.callTarget("p2w_test_tls", ctx, workers, 4), 0, "TLS"))
    mark("keys", () => assertEq(host.callTarget("p2w_test_keys", ctx, workers, 4), 0, "keys"))
    mark("exit", () => assertEq(host.callTarget("p2w_test_exit", ctx, workers), 0, "exit"))
    mark("detach", () => assertEq(host.callTarget("p2w_test_detach", ctx, workers), 0, "detach"))
    mark("unaligned_rmw", () => assertEq(host.callTarget("p2w_test_unaligned", ctx, workers, 1000), 0, "unaligned RMW"))
    await waitFor(() => host.threadTable.snapshot().slice(1).every((d) => d.state === ThreadState.FREE), 5000, "all slots free")
    suite.workerErrors = host.workerErrors
    assert(host.workerErrors.length === 0, "worker errors: " + host.workerErrors.map((e) => e.message).join("; "))
  } finally {
    await host.shutdown()
  }
  suite.totalMs = Math.round((performance.now() - t0) * 1000) / 1000
  return suite
}

self.onmessage = async (e: MessageEvent) => {
  const msg = e.data as { runtimeWasm: ArrayBuffer; targetWasm: ArrayBuffer }
  const results: AnyRecord = { pools: [] }
  try {
    const runtimeWasm = new Uint8Array(msg.runtimeWasm)
    const targetWasm = new Uint8Array(msg.targetWasm)
    const workerUrl = new URL("./browser-worker.js", import.meta.url)
    for (const poolSize of [2, 3, 4]) {
      self.postMessage({ type: "progress", phase: "pool-" + poolSize })
      results.pools = [...(results.pools as AnyRecord[]), await runPoolSuite(runtimeWasm, targetWasm, workerUrl, poolSize)]
    }
    self.postMessage({ type: "done", results })
  } catch (err) {
    self.postMessage({ type: "error", error: String(err && (err as Error).stack || err), results })
  }
}
