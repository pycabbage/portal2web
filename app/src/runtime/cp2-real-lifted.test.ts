import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { parseManifest } from "../shared/manifest"
import { sha256Hex } from "../shared/sha256"
import { bootWasmFromManifest } from "./wasm-boot"
import type { WasmAssetSource } from "./wasm-loader"
import { createNodeWorkerAdapter } from "./node-adapter"

const fixtureDir =
  process.env.P2W_LIFTED_FIXTURES ??
  fileURLToPath(new URL("../../../dist/fixtures/", import.meta.url))
const fixture = (name: string): string => `${fixtureDir}/${name}`

const runtimeWasmPath =
  process.env.P2W_RUNTIME_THREADS_WASM ??
  fileURLToPath(new URL("../../../runtime/threads/build/runtime-threads.wasm", import.meta.url))
const runtimeWasmReady = existsSync(runtimeWasmPath)
const runtimeWasm = runtimeWasmReady
  ? new Uint8Array(readFileSync(runtimeWasmPath))
  : new Uint8Array()
const fixtureNames = [
  "libtier0-tls-host.wasm",
  "libtier0-pthread-host.wasm",
  "libtier0-tls-passive.wasm",
  "libtier0-host.mem",
  "libmimalloc-tls-host.wasm",
  "libmimalloc-host.mem",
]
const fixturesReady = fixtureNames.every((name) => existsSync(fixture(name)))
const workerScript = fileURLToPath(
  new URL("../../../runtime/threads/test/worker.mts", import.meta.url)
)

function makeSource(target: Uint8Array, image?: Uint8Array): WasmAssetSource {
  return {
    readWasmSync(id: string, offset = 0, length?: number): Uint8Array {
      const bytes = id === "runtime-threads" ? runtimeWasm : target
      return bytes.slice(offset, length === undefined ? bytes.byteLength : offset + length)
    },
    wasmSize(id: string): number {
      return id === "runtime-threads" ? runtimeWasm.byteLength : target.byteLength
    },
    readMemoryImageSync(_id: string, offset = 0, length?: number): Uint8Array {
      if (!image) {
        throw new Error("missing memory image")
      }
      return image.slice(offset, length === undefined ? image.byteLength : offset + length)
    },
    memoryImageSize(): number {
      return image?.byteLength ?? 0
    },
  }
}

interface FixtureTls {
  readonly moduleId: number
  readonly tpOffset: number
  readonly tdata: string
  readonly tdataSize: number
  readonly tbssSize: number
  readonly align: number
}

async function realManifest(options: {
  readonly release: string
  readonly target: Uint8Array
  readonly image?: Uint8Array
  readonly dataInit: "host-image-once" | "passive-once"
  readonly initFlagAddr?: number
  readonly id?: string
  readonly tls?: FixtureTls
}) {
  const id = options.id ?? "libtier0"
  const targetEntry = {
    id,
    key: `wasm/${id}.wasm`,
    size: options.target.byteLength,
    sha256: await sha256Hex(options.target),
    priority: "critical" as const,
    abi: "wasm32",
    role: "lifted" as const,
    initialPages: 128,
    maxPages: 1024,
    dataInit: options.dataInit,
    tls: options.tls ?? {
      moduleId: 0,
      tpOffset: -32,
      tdata: "",
      tdataSize: 0,
      tbssSize: 20,
      align: 4,
    },
  }
  const baseEntry =
    options.initFlagAddr !== undefined
      ? { ...targetEntry, initFlagAddr: options.initFlagAddr }
      : targetEntry
  const entry = options.image
    ? {
        ...baseEntry,
        memoryImage: {
          key: `wasm/${id}.mem`,
          size: options.image.byteLength,
          sha256: await sha256Hex(options.image),
          priority: "critical" as const,
          offset: 0,
        },
      }
    : baseEntry
  return parseManifest({
    schemaVersion: 1,
    release: options.release,
    wasm: [
      {
        id: "runtime-threads",
        role: "runtime",
        key: "wasm/runtime-threads.wasm",
        size: runtimeWasm.byteLength,
        sha256: await sha256Hex(runtimeWasm),
        priority: "critical",
        abi: "wasm32",
      },
      entry,
    ],
    assets: [],
  })
}

describe.skipIf(!runtimeWasmReady || !fixturesReady)("CP2 real lifted libtier0 boot", () => {
  it("boots HostImageOnce lifted TLS function through manifest + AssetFS + Worker pool", async () => {
    const target = new Uint8Array(readFileSync(fixture("libtier0-tls-host.wasm")))
    const image = new Uint8Array(readFileSync(fixture("libtier0-host.mem")))
    const manifest = await realManifest({
      release: "real-host-once",
      target,
      image,
      dataInit: "host-image-once",
    })
    const source = makeSource(target, image)
    const adapter = await createNodeWorkerAdapter()
    const result = await bootWasmFromManifest({
      manifest,
      assetFS: source,
      poolSize: 2,
      workerAdapter: adapter,
      workerScript,
      maxThreads: 4,
      stackSize: 64 * 1024,
      serviceStackSize: 16 * 1024,
      userAreaSize: 4096,
      hostHeapBytes: 1024 * 1024,
    })
    try {
      expect(result.bootEvents).toEqual([
        "memory-created",
        "memory-image:libtier0",
        "compiled:runtime-threads",
        "compiled:libtier0",
        "imports-resolved",
        "target-instantiated",
        "pool-warmed",
        "target-init-once",
      ])
      expect(result.unresolvedImports).toEqual([])
      expect(result.host?.workerErrors).toEqual([])
      expect(result.host?.workerSlotCount).toBe(2)
      expect(result.layout?.tlsLayout.modules[0]).toMatchObject({
        align: 16,
        tbssSize: 20,
        tpoff: -32,
      })
      expect(result.host?.callRuntime("p2w_tls_tpoff", [0])).toBe(-32)
      expect(result.host?.callRuntime("p2w_current_tid")).toBe(1)
      const bytes = new Uint8Array(result.layout?.buffer ?? new SharedArrayBuffer(4))
      // Real ELF code/data at 0x10000 must not be clobbered by runtime-threads BSS.
      expect(bytes.slice(0x1_00_00, 0x1_00_08)).toEqual(image.slice(0x1_00_00, 0x1_00_08))
      const call = result.host?.callLiftedEntry("run")
      const slot = result.layout?.slotTls[0]
      expect(call?.eax).toBeGreaterThanOrEqual(slot?.block ?? 0)
      expect(call?.eax).toBeLessThan((slot?.block ?? 0) + (slot?.size ?? 0))
      expect(call?.eax).toBe((slot?.block ?? 0) + 44)
    } finally {
      await result.host?.shutdown()
    }
  })

  it("boots passive-once lifted TLS function and initializes shared memory exactly once", async () => {
    const target = new Uint8Array(readFileSync(fixture("libtier0-tls-passive.wasm")))
    const image = new Uint8Array(readFileSync(fixture("libtier0-host.mem")))
    const manifest = await realManifest({
      release: "real-passive-once",
      target,
      dataInit: "passive-once",
      initFlagAddr: 0x7_00_50,
    })
    const source = makeSource(target, image)
    const result = await bootWasmFromManifest({
      manifest,
      assetFS: source,
      poolSize: 0,
      maxThreads: 4,
      stackSize: 64 * 1024,
      serviceStackSize: 16 * 1024,
      userAreaSize: 4096,
      hostHeapBytes: 1024 * 1024,
    })
    try {
      expect(result.bootEvents).toContain("target-init-once")
      expect(result.init).toEqual({ memoryInitCalled: true, ctorsCalled: false })
      expect(result.unresolvedImports).toEqual([])
      const bytes = new Uint8Array(result.layout?.buffer ?? new SharedArrayBuffer(4))
      expect(
        new Int32Array(result.layout?.buffer ?? new SharedArrayBuffer(4), 0x7_00_50, 1)[0]
      ).toBe(2)
      expect(bytes.slice(0x1_00_00, 0x1_00_08)).toEqual(image.slice(0x1_00_00, 0x1_00_08))
      expect(bytes.slice(0x1_eb_10, 0x1_eb_18)).toEqual(image.slice(0x1_eb_10, 0x1_eb_18))
      const call = result.host?.callLiftedEntry("run")
      const slot = result.layout?.slotTls[0]
      expect(call?.eax).toBe((slot?.block ?? 0) + 44)
      expect(
        new Int32Array(result.layout?.buffer ?? new SharedArrayBuffer(4), 0x7_00_50, 1)[0]
      ).toBe(2)
    } finally {
      await result.host?.shutdown()
    }
  })

  it("calls a real lifted function that uses pthread_self import", async () => {
    const image = new Uint8Array(readFileSync(fixture("libtier0-host.mem")))
    // ThreadInMainThread compares pthread_self() against global at 0x5db00.
    new DataView(image.buffer).setUint32(0x5_db_00, 1, true)
    const target = new Uint8Array(readFileSync(fixture("libtier0-pthread-host.wasm")))
    const manifest = await realManifest({
      release: "real-pthread",
      target,
      image,
      dataInit: "host-image-once",
    })
    const result = await bootWasmFromManifest({
      manifest,
      assetFS: makeSource(target, image),
      poolSize: 0,
      maxThreads: 4,
      stackSize: 64 * 1024,
      serviceStackSize: 16 * 1024,
      userAreaSize: 4096,
      hostHeapBytes: 1024 * 1024,
    })
    try {
      expect(result.unresolvedImports).toEqual([])
      expect(result.host?.callLiftedEntry("run").eax).toBe(1)
    } finally {
      await result.host?.shutdown()
    }
  })
  it("boots libmimalloc GD TLS with manifest tdata across 2 Workers and isolates TLS", async () => {
    const target = new Uint8Array(readFileSync(fixture("libmimalloc-tls-host.wasm")))
    const parsedMeta: unknown = JSON.parse(
      readFileSync(fixture("libmimalloc-tls-host.meta.json"), "utf8")
    )
    if (
      typeof parsedMeta !== "object" ||
      parsedMeta === null ||
      !("tls" in parsedMeta) ||
      !("used_imports" in parsedMeta)
    ) {
      throw new Error("invalid libmimalloc meta fixture")
    }
    const tls = parsedMeta.tls
    const usedImports = parsedMeta.used_imports
    if (
      typeof tls !== "object" ||
      tls === null ||
      !("module_id" in tls) ||
      !("tp_offset" in tls) ||
      !("tdata_hex" in tls) ||
      !("tdata_size" in tls) ||
      !("tbss_size" in tls) ||
      !("tls_align" in tls) ||
      !Array.isArray(usedImports)
    ) {
      throw new Error("invalid libmimalloc meta fixture")
    }
    expect({
      module_id: tls.module_id,
      tp_offset: tls.tp_offset,
      tdata_hex: tls.tdata_hex,
      tdata_size: tls.tdata_size,
      tbss_size: tls.tbss_size,
      tls_align: tls.tls_align,
    }).toMatchObject({
      module_id: 0,
      tp_offset: -16,
      tdata_hex: "00130200",
      tdata_size: 4,
      tbss_size: 12,
      tls_align: 4,
    })
    expect(usedImports).toEqual(["___tls_get_addr"])
    const image = new Uint8Array(readFileSync(fixture("libmimalloc-host.mem")))
    // Zero the .tdata bytes inside the ELF memory image so only the manifest
    // wasm[].tls.tdata can supply the TLS initializer.
    image.fill(0, 0x3_05_08, 0x3_05_0c)
    const manifest = await realManifest({
      release: "real-mimalloc-tdata",
      id: "libmimalloc",
      target,
      image,
      dataInit: "host-image-once",
      tls: {
        moduleId: 0,
        tpOffset: -16,
        tdata: "00130200",
        tdataSize: 4,
        tbssSize: 12,
        align: 4,
      },
    })
    const adapter = await createNodeWorkerAdapter()
    const result = await bootWasmFromManifest({
      manifest,
      assetFS: makeSource(target, image),
      poolSize: 2,
      workerAdapter: adapter,
      workerScript,
      maxThreads: 4,
      stackSize: 64 * 1024,
      serviceStackSize: 16 * 1024,
      userAreaSize: 4096,
      hostHeapBytes: 1024 * 1024,
    })
    try {
      expect(result.unresolvedImports).toEqual([])
      expect(result.host?.workerErrors).toEqual([])
      expect(result.host?.workerSlotCount).toBe(2)
      expect(result.bootEvents).toContain("pool-warmed")
      expect(result.layout?.tlsLayout.modules[0]).toMatchObject({
        align: 16,
        tdataSize: 4,
        tbssSize: 12,
        tpoff: -16,
      })
      expect(result.host?.callRuntime("p2w_tls_tpoff", [0])).toBe(-16)
      const layout = result.layout
      if (!layout || !result.host) {
        throw new Error("missing layout/host")
      }
      const bytes = new Uint8Array(layout.buffer)
      const ints = new Int32Array(layout.buffer)
      const readU32 = (ptr: number) => new DataView(layout.buffer).getUint32(ptr, true)
      const writeU32 = (ptr: number, value: number) =>
        new DataView(layout.buffer).setUint32(ptr, value, true)
      const tdataOffset =
        layout.tlsLayout.totalModulesBytes + (layout.tlsLayout.modules[0]?.tpoff ?? 0)
      const mainBlock = layout.slotTls[0]?.block ?? 0
      const mainTdata = mainBlock + tdataOffset
      expect(bytes.slice(mainTdata, mainTdata + 4)).toEqual(
        new Uint8Array([0x00, 0x13, 0x02, 0x00])
      )
      expect(bytes.slice(mainTdata + 4, mainTdata + 16)).toEqual(new Uint8Array(12))

      // Direct runtime ___tls_get_addr call with {moduleId:0, offset:0}.
      const indexPtr = layout.userBase
      ints[indexPtr / 4] = 0
      ints[indexPtr / 4 + 1] = 0
      const tdataPtr = result.host.callRuntime("___tls_get_addr", [indexPtr])
      expect(tdataPtr).toBe(mainTdata)
      expect(readU32(tdataPtr)).toBe(0x00_02_13_00)

      const mainCall = result.host.callLiftedEntry("run")
      const mainVarPtr = mainBlock + layout.tlsLayout.totalModulesBytes - 16 + 8
      expect(mainCall.eax).toBe(mainVarPtr)

      // Allocate 2 pthreads; the 2 Worker pool instances execute the lifted
      // getter in their own thread slots and return EAX as the thread result.
      const threadPtr = layout.userBase + 64
      expect(result.host.callRuntime("pthread_create", [threadPtr, 0, 1, 0])).toBe(0)
      const tid1 = ints[threadPtr / 4] ?? 0
      expect(result.host.callRuntime("pthread_create", [threadPtr + 4, 0, 1, 0])).toBe(0)
      const tid2 = ints[threadPtr / 4 + 1] ?? 0
      expect(tid1).toBeGreaterThan(1)
      expect(tid2).toBeGreaterThan(tid1)
      const outPtr = layout.userBase + 128
      expect(result.host.callRuntime("pthread_join", [tid1, outPtr])).toBe(0)
      expect(result.host.callRuntime("pthread_join", [tid2, outPtr + 4])).toBe(0)
      const workerCall1 = ints[outPtr / 4] ?? 0
      const workerCall2 = ints[outPtr / 4 + 1] ?? 0
      const slot1 = layout.slotTls[1]
      const slot2 = layout.slotTls[2]
      if (!slot1 || !slot2) {
        throw new Error("missing worker TLS slots")
      }
      expect(workerCall1).toBe(slot1.block + layout.tlsLayout.totalModulesBytes - 16 + 8)
      expect(workerCall2).toBe(slot2.block + layout.tlsLayout.totalModulesBytes - 16 + 8)
      expect(workerCall1).not.toBe(workerCall2)
      for (const slot of [slot1, slot2]) {
        const tdata = slot.block + tdataOffset
        expect(bytes.slice(tdata, tdata + 4)).toEqual(new Uint8Array([0x00, 0x13, 0x02, 0x00]))
        expect(bytes.slice(tdata + 4, tdata + 16)).toEqual(new Uint8Array(12))
      }

      // TLS isolation: writes to thread 0's variable do not leak to workers.
      writeU32(mainVarPtr, 0x11_22_33_44)
      expect(readU32(workerCall1)).toBe(0)
      expect(readU32(workerCall2)).toBe(0)
      writeU32(workerCall1, 0x55_66_77_88)
      expect(readU32(mainVarPtr)).toBe(0x11_22_33_44)
      expect(readU32(workerCall2)).toBe(0)
      expect(result.host.workerErrors).toEqual([])
    } finally {
      await result.host?.shutdown()
    }
  })
})
