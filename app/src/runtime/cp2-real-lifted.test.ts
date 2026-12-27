import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { bootWasmFromManifest } from "./wasm-boot"
import type { WasmRuntimeBootResult } from "./wasm-boot"
import { createNodeWorkerAdapter } from "./node-adapter"
import {
  SMALL_BOOT,
  imageMeta,
  makeManifest,
  makeSource,
  wasmMeta,
} from "./test-utils"

const fixDir =
  process.env.P2W_LIFTED_FIXTURES ??
  fileURLToPath(new URL("../../../dist/fixtures/", import.meta.url))
function readFix(name: string): Uint8Array {
  return new Uint8Array(readFileSync(`${fixDir}/${name}`))
}
const rtPath =
  process.env.P2W_RUNTIME_THREADS_WASM ??
  fileURLToPath(
    new URL(
      "../../../runtime/threads/build/runtime-threads.wasm",
      import.meta.url
    )
  )
const ready =
  existsSync(rtPath) &&
  [
    "libtier0-tls-host.wasm",
    "libtier0-host.mem",
    "libmimalloc-tls-host.wasm",
    "libmimalloc-host.mem",
  ].every((n) => existsSync(`${fixDir}/${n}`))
const workerScript = fileURLToPath(
  new URL("../../../runtime/threads/test/worker.mts", import.meta.url)
)

async function withFix(
  id: string,
  target: Uint8Array,
  image: Uint8Array,
  tls: object,
  run: (res: WasmRuntimeBootResult) => void
): Promise<void> {
  const rtWasm = new Uint8Array(readFileSync(rtPath))
  const src = makeSource()
  src.putWasm("runtime-threads", rtWasm)
  src.putWasm(id, target)
  src.putImage(id, image)
  const manifest = makeManifest("real", [
    await wasmMeta("runtime-threads", rtWasm, "runtime"),
    {
      ...(await wasmMeta(id, target)),
      initialPages: 128,
      maxPages: 1024,
      dataInit: "host-image-once" as const,
      tls,
      memoryImage: await imageMeta(id, image, 0),
    },
  ])
  const res = await bootWasmFromManifest({
    manifest,
    assetFS: src,
    poolSize: 2,
    workerAdapter: await createNodeWorkerAdapter(),
    workerScript,
    ...SMALL_BOOT,
    hostHeapBytes: 1024 * 1024,
  })
  try {
    run(res)
  } finally {
    await res.host?.shutdown()
  }
}

describe.skipIf(!ready)("CP2 real lifted boot", () => {
  it("boots libtier0 and libmimalloc TLS across 2 Workers", async () => {
    await withFix(
      "libtier0",
      readFix("libtier0-tls-host.wasm"),
      readFix("libtier0-host.mem"),
      {
        moduleId: 0,
        tpOffset: -32,
        tdata: "",
        tdataSize: 0,
        tbssSize: 20,
        align: 4,
      },
      (r) =>
        expect([
          r.unresolvedImports.length,
          r.host?.workerSlotCount,
          r.host?.callLiftedEntry("run").eax,
        ]).toEqual([0, 2, (r.layout?.slotTls[0]?.block ?? 0) + 44])
    )
    const img = readFix("libmimalloc-host.mem")
    img.fill(0, 0x3_05_08, 0x3_05_0c)
    await withFix(
      "libmimalloc",
      readFix("libmimalloc-tls-host.wasm"),
      img,
      {
        moduleId: 0,
        tpOffset: -16,
        tdata: "00130200",
        tdataSize: 4,
        tbssSize: 12,
        align: 4,
      },
      ({ layout, host }) => {
        if (!layout || !host) {
          throw new Error("missing layout/host")
        }
        const ints = new Int32Array(layout.buffer)
        const off = layout.tlsLayout.totalModulesBytes - 16
        const [tPtr, outPtr] = [layout.userBase + 64, layout.userBase + 128]
        expect([
          host.callRuntime("pthread_create", [tPtr, 0, 1, 0]),
          host.callRuntime("pthread_join", [ints[tPtr / 4] ?? 0, outPtr]),
          ints[outPtr / 4],
          host.workerErrors.length,
        ]).toEqual([0, 0, (layout.slotTls[1]?.block ?? 0) + off + 8, 0])
      }
    )
  })
})
