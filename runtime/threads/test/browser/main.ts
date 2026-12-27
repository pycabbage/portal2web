
import { RuntimeHost } from "../../../../app/src/runtime/runtime-host.ts"

type AnyRecord = Record<string, unknown>
const state: AnyRecord = { done: false, phase: "boot", error: null, progress: null }
const results: AnyRecord = {}
const win = window as unknown as AnyRecord
win.__state = state
win.__results = results

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error("assertion failed: " + msg)
}
function sleep(ms: number) { return new Promise<void>((r) => setTimeout(r, ms)) }

const tlsModules = [
  { tdata: new Uint8Array([0x11, 0x11, 0x11, 0x11, 0x22, 0x22, 0x22, 0x22]), tbssSize: 16, align: 16 },
  { tdata: new Uint8Array([0x33, 0x33, 0x33, 0x33]), tbssSize: 8, align: 16 },
]

async function testAtomicsPingPong(): Promise<AnyRecord> {
  const sab = new SharedArrayBuffer(16)
  const workerSource = `
    let sab, role, rounds, target;
    onmessage = (e) => {
      const msg = e.data;
      if (msg.type === 'init') {
        sab = msg.sab; role = msg.role; rounds = msg.rounds;
        postMessage({type:'ready', role});
        if (role === 1) {
          const ia = new Int32Array(sab);
          let timeouts = 0;
          for (let i = 1; i <= rounds; i++) {
            const r = Atomics.wait(ia, 0, i - 1, 5000);
            if (r === 'timed-out') timeouts++;
            Atomics.store(ia, 1, i);
            Atomics.notify(ia, 1, 1);
          }
          postMessage({type:'done', role:1, timeouts});
        }
        return;
      }
      if (msg.type === 'go' && role === 0) {
        const ia = new Int32Array(sab);
        const samples = [];
        let timeouts = 0;
        for (let i = 1; i <= rounds; i++) {
          const t0 = performance.now();
          Atomics.store(ia, 0, i);
          Atomics.notify(ia, 0, 1);
          const r = Atomics.wait(ia, 1, i - 1, 5000);
          samples.push(performance.now() - t0);
          if (r === 'timed-out') timeouts++;
        }
        samples.sort((a,b) => a - b);
        const avg = samples.reduce((a,b) => a+b, 0) / samples.length;
        postMessage({type:'done', role:0, rounds, timeouts, p50: samples[Math.floor(samples.length*0.5)], p95: samples[Math.floor(samples.length*0.95)], avg, max: samples[samples.length-1]});
      }
    };
  `
  const url = URL.createObjectURL(new Blob([workerSource], { type: "text/javascript" }))
  const a = new Worker(url)
  const b = new Worker(url)
  const rounds = 500
  let aReady = false, bReady = false
  const readyP = new Promise<void>((resolve) => {
    const check = () => { if (aReady && bReady) resolve() }
    a.onmessage = (e) => { if (e.data.type === "ready") { aReady = true; check() } }
    b.onmessage = (e) => { if (e.data.type === "ready") { bReady = true; check() } }
  })
  a.postMessage({ type: "init", sab, role: 0, rounds })
  b.postMessage({ type: "init", sab, role: 1, rounds })
  await readyP
  const doneP = new Promise<AnyRecord>((resolve, reject) => {
    let doneCount = 0
    const res: AnyRecord = {}
    const onMsg = (e: MessageEvent) => {
      const d = e.data as AnyRecord
      if (d.type === "done") {
        res[d.role === 0 ? "pinger" : "ponger"] = d
        doneCount++
        if (doneCount === 2) resolve(res)
      } else if (d.type === "error") reject(new Error(String(d.message)))
    }
    a.onmessage = onMsg; b.onmessage = onMsg
  })
  a.postMessage({ type: "go" })
  const out = await doneP
  a.terminate(); b.terminate(); URL.revokeObjectURL(url)
  return out
}

async function loadWasm(path: string): Promise<ArrayBuffer> {
  const res = await fetch(path)
  if (!res.ok) throw new Error("fetch failed " + path + ": " + res.status)
  return res.arrayBuffer()
}

async function main() {
  state.phase = "capabilities"
  const capabilities: AnyRecord = {
    crossOriginIsolated: globalThis.crossOriginIsolated,
    hasSharedArrayBuffer: typeof SharedArrayBuffer === "function",
    hasAtomics: typeof Atomics === "object" && typeof Atomics.wait === "function" && typeof Atomics.notify === "function",
    isSecureContext: globalThis.isSecureContext,
  }
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 0); capabilities.mainAtomicsWait = "ok" }
  catch (e) { capabilities.mainAtomicsWait = String(e) }
  try {
    const m = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true })
    capabilities.sharedMemorySAB = m.buffer instanceof SharedArrayBuffer
    capabilities.sharedMemoryMaxBytes = m.buffer.byteLength
  } catch (e) { capabilities.sharedMemoryError = String(e) }
  results.capabilities = capabilities
  assert(capabilities.crossOriginIsolated === true, "crossOriginIsolated")
  assert(capabilities.hasSharedArrayBuffer === true, "SAB")
  assert(capabilities.sharedMemorySAB === true, "shared memory")

  state.phase = "atomics-pingpong"
  results.atomicsPingPong = await testAtomicsPingPong()

  state.phase = "load-wasm"
  const runtimeBuf = await loadWasm("./runtime-threads.wasm")
  const targetBuf = await loadWasm("./p2w-test-module.wasm")
  results.wasmBytes = { runtime: runtimeBuf.byteLength, target: targetBuf.byteLength }

  state.phase = "main-thread-guard-probe"
  const mainThreadBaseOptions = {
    runtimeWasm: new Uint8Array(runtimeBuf),
    targetWasm: new Uint8Array(targetBuf),
    workerAdapter: { createWorker: () => { throw new Error("unused") } },
    workerScript: "./unused.js",
    poolSize: 0,
    maxThreads: 4,
    stackSize: 64 * 1024,
    serviceStackSize: 16 * 1024,
    tlsModules,
    userAreaSize: 4096,
  }
  try {
    const host = await RuntimeHost.create(mainThreadBaseOptions)
    try {
      const rc = host.callRuntime("__futex_wait32", [host.layout.userBase, 0, 1000000, 0])
      results.mainThreadGuard = { result: rc }
    } catch (e) {
      const msg = String((e as Error)?.message ?? e)
      results.mainThreadGuard = { error: msg }
      assert(msg.includes("browser main thread"), "explicit browser main-thread guard message")
      assert(msg.includes("dedicated Worker"), "guard recommends dedicated Worker")
    } finally { await host.shutdown() }
  } catch (e) {
    results.mainThreadGuard = { setupError: String(e) }
  }
  try {
    const host = await RuntimeHost.create({ ...mainThreadBaseOptions, allowMainThreadAtomicWait: true })
    const t0 = performance.now()
    try {
      const rc = host.callRuntime("__futex_wait32", [host.layout.userBase, 0, 50000000, 0])
      results.mainThreadWasmWait = { result: rc, elapsedMs: performance.now() - t0 }
    } catch (e) {
      results.mainThreadWasmWait = { error: String(e), elapsedMs: performance.now() - t0 }
    } finally { await host.shutdown() }
  } catch (e) {
    results.mainThreadWasmWait = { setupError: String(e) }
  }
  // Re-fetch copies because the probe consumed? ArrayBuffers are not consumed by compile; still valid.
  const runtimeCopy = runtimeBuf.slice(0)
  const targetCopy = targetBuf.slice(0)

  state.phase = "coordinator-worker"
  const coordinator = new Worker(new URL("./coordinator.js", import.meta.url), { type: "module" })
  const coordResults = await new Promise<AnyRecord>((resolve, reject) => {
    coordinator.onmessage = (e) => {
      const d = e.data as AnyRecord
      if (d.type === "progress") { state.phase = "coordinator-" + String(d.phase); return }
      if (d.type === "done") { resolve(d.results as AnyRecord); return }
      if (d.type === "error") { results.coordinatorPartial = d.results; reject(new Error(String(d.error))); return }
    }
    coordinator.onerror = (e) => reject(new Error(e.message))
    coordinator.postMessage({ runtimeWasm: runtimeCopy, targetWasm: targetCopy }, [runtimeCopy, targetCopy])
  })
  coordinator.terminate()
  results.pools = coordResults.pools
  state.phase = "done"
  state.done = true
}

main().catch((err) => {
  state.error = String(err && (err as Error).stack || err)
  state.done = true
  console.error("SMOKE FAILED", err)
})
