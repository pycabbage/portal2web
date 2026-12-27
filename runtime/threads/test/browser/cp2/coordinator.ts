import { bootWasmFromManifest } from "../../../../../app/src/runtime/wasm-boot.ts"
import { browserWorkerAdapter } from "../../../../../app/src/runtime/browser-adapter.ts"
import type { WasmAssetSource } from "../../../../../app/src/runtime/wasm-loader.ts"

type Json = Record<string, unknown>

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error("assertion failed: " + msg)
}

async function fetchBytes(url: string): Promise<Uint8Array> {
  const res = await fetch(url)
  if (!res.ok) throw new Error("fetch failed " + url + " " + res.status)
  return new Uint8Array(await res.arrayBuffer())
}

async function runPassiveOnce(): Promise<Json> {
  const manifest = (await (await fetch("./manifest-passive.json")).json()) as Json
  const runtime = await fetchBytes("./runtime-threads.wasm")
  const target = await fetchBytes("./libtier0-tls-passive.wasm")
  const image = await fetchBytes("./libtier0-host.mem")
  const source: WasmAssetSource = {
    readWasmSync(id, offset = 0, length) {
      const b = id === "runtime-threads" ? runtime : target
      return b.slice(offset, length === undefined ? b.byteLength : offset + length)
    },
    wasmSize(id) {
      return (id === "runtime-threads" ? runtime : target).byteLength
    },
  }
  const result = await bootWasmFromManifest({
    manifest: manifest as never,
    assetFS: source,
    poolSize: 2,
    workerAdapter: browserWorkerAdapter,
    workerScript: new URL("./browser-worker.js", self.location.href).href,
    maxThreads: 4,
    stackSize: 64 * 1024,
    serviceStackSize: 16 * 1024,
    userAreaSize: 4096,
    hostHeapBytes: 1024 * 1024,
  })
  try {
    const layout = result.layout
    if (!layout || !result.host) throw new Error("missing layout/host")
    const bytes = new Uint8Array(layout.buffer)
    const ints = new Int32Array(layout.buffer)
    const initFlag = ints[0x7_00_50 / 4] ?? -1
    let imageMismatch = -1
    let firstMismatch: string | null = null
    let mismatches = 0
    for (let i = 0; i < image.byteLength; i += 1) {
      if (bytes[i] !== image[i]) {
        mismatches += 1
        if (firstMismatch === null) firstMismatch = "0x" + i.toString(16)
      }
    }
    imageMismatch = mismatches
    const call = result.host.callLiftedEntry("run")
    const initFlagAfterCall = ints[0x7_00_50 / 4] ?? -1
    const slot = layout.slotTls[0]
    const tpoff = layout.tlsLayout.modules[0]?.tpoff ?? 0
    const expected = (slot?.block ?? 0) + layout.tlsLayout.totalModulesBytes + tpoff + 12
    const summary: Json = {
      crossOriginIsolated: globalThis.crossOriginIsolated,
      status: result.status,
      events: result.bootEvents,
      unresolved: result.unresolvedImports.length,
      workerErrors: result.host.workerErrors,
      workerSlots: result.host.workerSlotCount,
      init: result.init,
      initFlag,
      initFlagAfterCall,
      imageBytes: image.byteLength,
      imageMismatch,
      firstMismatch,
      memoryArrayBufferIsSAB: layout.buffer instanceof SharedArrayBuffer,
      tls: layout.tlsLayout.modules,
      tpoff,
      call,
      expectedEax: expected,
      inTlsSlot: call.eax >= (slot?.block ?? 0) && call.eax < (slot?.block ?? 0) + (slot?.size ?? 0),
      codeDataAt10000: Array.from(bytes.slice(0x1_00_00, 0x1_00_08)),
      codeDataAt1eb10: Array.from(bytes.slice(0x1_eb_10, 0x1_eb_18)),
      targetDataAt10000: Array.from(image.slice(0x1_00_00, 0x1_00_08)),
      targetDataAt1eb10: Array.from(image.slice(0x1_eb_10, 0x1_eb_18)),
    }
    assert(globalThis.crossOriginIsolated === true, "crossOriginIsolated")
    assert(result.status === "ready", "status ready")
    assert(result.unresolvedImports.length === 0, "unresolved 0")
    assert(result.host.workerErrors.length === 0, "workerErrors empty")
    assert(result.host.workerSlotCount === 2, "pool size 2")
    assert(result.init?.memoryInitCalled === true, "memoryInitCalled")
    assert(initFlag === 2, "init flag == 2")
    assert(initFlagAfterCall === 2, "init flag still 2 after call")
    assert(imageMismatch === 0, "whole memory image matches (" + mismatches + " mismatches, first " + firstMismatch + ")")
    assert(call.eax === expected, "TLS call eax expected")
    assert(summary.inTlsSlot === true, "eax in TLS slot")
    return summary
  } finally {
    await result.host?.shutdown()
  }
}

async function runMimallocTdata(): Promise<Json> {
  const manifest = (await (await fetch("./manifest-mimalloc.json")).json()) as Json
  const runtime = await fetchBytes("./runtime-threads.wasm")
  const target = await fetchBytes("./libmimalloc-tls-host.wasm")
  const image = await fetchBytes("./libmimalloc-host-zeroed.mem")
  const explicitSource: WasmAssetSource = {
    readWasmSync(id, offset = 0, length) {
      const b = id === "runtime-threads" ? runtime : target
      return b.slice(offset, length === undefined ? b.byteLength : offset + length)
    },
    wasmSize(id) {
      return (id === "runtime-threads" ? runtime : target).byteLength
    },
    readMemoryImageSync(_id, offset = 0, length) {
      return image.slice(offset, length === undefined ? image.byteLength : offset + length)
    },
    memoryImageSize() {
      return image.byteLength
    },
  }
  const result = await bootWasmFromManifest({
    manifest: manifest as never,
    assetFS: explicitSource,
    poolSize: 2,
    workerAdapter: browserWorkerAdapter,
    workerScript: new URL("./browser-worker.js", self.location.href).href,
    maxThreads: 4,
    stackSize: 64 * 1024,
    serviceStackSize: 16 * 1024,
    userAreaSize: 4096,
    hostHeapBytes: 1024 * 1024,
  })
  try {
    const layout = result.layout
    if (!layout || !result.host) throw new Error("missing layout/host")
    const bytes = new Uint8Array(layout.buffer)
    const ints = new Int32Array(layout.buffer)
    const dv = new DataView(layout.buffer)
    const readU32 = (ptr: number) => dv.getUint32(ptr, true)
    const writeU32 = (ptr: number, value: number) => dv.setUint32(ptr, value, true)
    const tdataOffset = layout.tlsLayout.totalModulesBytes + (layout.tlsLayout.modules[0]?.tpoff ?? 0)
    const slot0 = layout.slotTls[0]
    const slot1 = layout.slotTls[1]
    const slot2 = layout.slotTls[2]
    if (!slot0 || !slot1 || !slot2) throw new Error("missing TLS slots")
    const mainTdata = slot0.block + tdataOffset
    const hex = (p: number, n: number) =>
      Array.from(bytes.slice(p, p + n)).map((v) => v.toString(16).padStart(2, "0")).join("")
    const indexPtr = layout.userBase
    ints[indexPtr / 4] = 0
    ints[indexPtr / 4 + 1] = 0
    const tlsGetAddr = result.host.callRuntime("___tls_get_addr", [indexPtr])
    const mainCall = result.host.callLiftedEntry("run")
    const mainVarPtr = slot0.block + layout.tlsLayout.totalModulesBytes - 16 + 8
    const threadPtr = layout.userBase + 64
    const create1 = result.host.callRuntime("pthread_create", [threadPtr, 0, 1, 0])
    const tid1 = ints[threadPtr / 4] ?? 0
    const create2 = result.host.callRuntime("pthread_create", [threadPtr + 4, 0, 1, 0])
    const tid2 = ints[threadPtr / 4 + 1] ?? 0
    const outPtr = layout.userBase + 128
    const join1 = result.host.callRuntime("pthread_join", [tid1, outPtr])
    const join2 = result.host.callRuntime("pthread_join", [tid2, outPtr + 4])
    const workerCall1 = ints[outPtr / 4] ?? 0
    const workerCall2 = ints[outPtr / 4 + 1] ?? 0
    const tdataHexSlots = layout.slotTls.slice(0, 3).map((slot) => hex(slot.block + tdataOffset, 16))
    writeU32(mainVarPtr, 0x1122_3344)
    const isolated1 = readU32(workerCall1)
    const isolated2 = readU32(workerCall2)
    writeU32(workerCall1, 0x5566_7788)
    const isolatedMain = readU32(mainVarPtr)
    const isolatedWorker2 = readU32(workerCall2)
    const summary: Json = {
      crossOriginIsolated: globalThis.crossOriginIsolated,
      status: result.status,
      events: result.bootEvents,
      unresolved: result.unresolvedImports.length,
      workerErrors: result.host.workerErrors,
      workerSlots: result.host.workerSlotCount,
      init: result.init,
      tls: layout.tlsLayout.modules,
      tpoff: result.host.callRuntime("p2w_tls_tpoff", [0]),
      tdataHexSlots,
      tlsGetAddr,
      mainTdata,
      tdataValue: readU32(mainTdata),
      mainCall,
      mainVarPtr,
      create: [create1, tid1, create2, tid2],
      join: [join1, join2],
      workerCall: [workerCall1, workerCall2],
      expectedWorkerCalls: [
        slot1.block + layout.tlsLayout.totalModulesBytes - 16 + 8,
        slot2.block + layout.tlsLayout.totalModulesBytes - 16 + 8,
      ],
      isolated: { isolated1, isolated2, isolatedMain, isolatedWorker2 },
      workerErrorsAfter: result.host.workerErrors,
    }
    assert(globalThis.crossOriginIsolated === true, "crossOriginIsolated")
    assert(result.unresolvedImports.length === 0, "unresolved 0")
    assert(result.host.workerErrors.length === 0, "workerErrors empty")
    assert(result.host.workerSlotCount === 2, "pool size 2")
    assert(readU32(mainTdata) === 0x0002_1300, "tdata sentinel from manifest")
    assert(tdataHexSlots[0]?.startsWith("00130200") === true, "slot0 tdata sentinel")
    assert(tdataHexSlots[1]?.startsWith("00130200") === true, "slot1 tdata sentinel")
    assert(tdataHexSlots[2]?.startsWith("00130200") === true, "slot2 tdata sentinel")
    assert(result.host.callRuntime("p2w_tls_tpoff", [0]) === -16, "tpoff -16")
    assert(tlsGetAddr === mainTdata, "___tls_get_addr(main) -> main tdata")
    assert(mainCall.eax === mainVarPtr, "lifted getter eax main var")
    assert(create1 === 0 && create2 === 0, "pthread_create ok")
    assert(join1 === 0 && join2 === 0, "pthread_join ok")
    assert(workerCall1 === summary.expectedWorkerCalls?.[0], "worker 1 TLS pointer")
    assert(workerCall2 === summary.expectedWorkerCalls?.[1], "worker 2 TLS pointer")
    assert(isolated1 === 0 && isolated2 === 0, "worker TLS vars initially isolated zero")
    assert(isolatedMain === 0x1122_3344, "main TLS var unaffected")
    assert(isolatedWorker2 === 0, "worker2 TLS var unaffected")
    assert(result.host.workerErrors.length === 0, "workerErrors after joins")
    return summary
  } finally {
    await result.host?.shutdown()
  }
}

async function main(): Promise<void> {
  const results: Json = { crossOriginIsolated: globalThis.crossOriginIsolated }
  try {
    ;(self as unknown as { postMessage: (m: unknown) => void }).postMessage({ type: "progress", phase: "passive-once" })
    results.passiveOnce = await runPassiveOnce()
    ;(self as unknown as { postMessage: (m: unknown) => void }).postMessage({ type: "progress", phase: "mimalloc-tdata" })
    results.mimallocTdata = await runMimallocTdata()
    ;(self as unknown as { postMessage: (m: unknown) => void }).postMessage({ type: "done", results })
  } catch (error: unknown) {
    ;(self as unknown as { postMessage: (m: unknown) => void }).postMessage({
      type: "error",
      error: String(error instanceof Error ? error.stack ?? error.message : error),
      results,
    })
  }
}

void main()
