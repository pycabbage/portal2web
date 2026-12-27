import { describe, expect, it } from "vitest"
import type { WasmModuleEntry } from "../shared/manifest"
import {
  createSharedRuntimeLayout,
  tlsModulesFromManifest,
} from "./shared-memory-layout"
import { resolveManifestMemoryConfig } from "./multi-module"
import { bootWasmFromManifest } from "./wasm-boot"
import { instantiateWorkerInstance } from "./wasm-worker-instance"
import {
  buildRtWasm,
  buildWasm,
  i32,
  imageMeta,
  load32,
  makeManifest,
  makeSource,
  store32,
  wasmMeta,
} from "./test-utils"

const BOOT = {
  poolSize: 0,
  maxThreads: 2,
  stackSize: 16 * 1024,
  serviceStackSize: 4 * 1024,
  userAreaSize: 64,
} as const

function buildTarget(addr: number, bias: number, ctr: number, initRun = false) {
  const inc = store32(ctr, [...load32(ctr), ...i32(1), 0x6a])
  const eq = [
    0x20,
    0,
    ...i32(addr),
    0x46,
    4,
    0x40,
    ...i32(1),
    0x0f,
    0x0b,
    ...i32(0),
  ]
  const inv = [0x20, 0, 0x20, 1, 0x6a, ...i32(bias), 0x6a]
  return buildWasm({
    minPages: 300,
    maxPages: 512,
    globals: ["esp", "eax", "__stack_pointer"],
    fns: [
      ["__wasm_call_ctors", 0, 0, inc],
      ["p2w_has_addr", 2, 1, eq],
      ["p2w_invoke", 2, 1, inv],
      ...(initRun ? [["run", 1, 0, [...i32(0x12_34), 0x24, 1]] as const] : []),
    ],
  })
}

const rtBytes = buildRtWasm(300, 512)
const rtEntry = await wasmMeta("runtime-threads", rtBytes, "runtime")

async function entry(
  id: string,
  wasm: Uint8Array,
  img: Uint8Array,
  offset: number,
  extra: Partial<Pick<WasmModuleEntry, "modules" | "tlsModules">> = {}
) {
  return {
    ...(await wasmMeta(id, wasm)),
    initialPages: 300,
    maxPages: 512,
    dataInit: "host-image-once" as const,
    memoryImage: await imageMeta(id, img, offset),
    ...extra,
  }
}

describe("multi-module manifest, boot and dispatch", () => {
  it("boots combined multi-ELF and dispatches across lazy targets", async () => {
    const combined = buildTarget(0x01_00_10_50, 3, 0x20_04, true)
    const img = new Uint8Array(0x20_00)
    img.fill(0x5a, 0x1_00, 0x1_20)
    const base = await entry("combined", combined, img, 0x01_00_00_00)
    expect(() =>
      makeManifest("bad", [
        rtEntry,
        {
          ...base,
          modules: [
            { name: "a", loadBase: 0x01_00_00_00, imageSize: 0x10_00 },
            { name: "b", loadBase: 0x01_00_08_00, imageSize: 0x10_00 },
          ],
        },
      ])
    ).toThrow(/overlapping module images/)

    const src = makeSource()
    src.putWasm("runtime-threads", rtBytes)
    src.putWasm("combined", combined)
    src.putImage("combined", img)
    const manifest = makeManifest("multi-boot", [
      rtEntry,
      {
        ...base,
        modules: [
          {
            name: "a",
            loadBase: 0x01_00_00_00,
            imageOffset: 0,
            imageSize: 0x10_00,
          },
          {
            name: "b",
            loadBase: 0x01_00_10_00,
            imageOffset: 0x10_00,
            imageSize: 0x10_00,
            tlsModuleId: 2,
            ctors: ["0x1001050"],
          },
        ],
        tlsModules: [
          {
            moduleId: 2,
            tpOffset: -16,
            tdata: "1122334455667788",
            tdataSize: 8,
            align: 16,
          },
        ],
      },
    ])
    expect(resolveManifestMemoryConfig(manifest.wasm).staticImageBytes).toBe(
      0x01_00_20_00
    )
    expect(tlsModulesFromManifest(manifest)).toHaveLength(3)

    const res = await bootWasmFromManifest({ manifest, assetFS: src, ...BOOT })
    try {
      expect([
        res.status,
        res.host?.callLiftedEntry("run").eax,
        res.host?.callTarget("p2w_invoke", 0x01_00_10_50, 5),
      ]).toEqual(["ready", 0x12_34, 0x01_00_10_58])
    } finally {
      await res.host?.shutdown()
    }

    const [modA, modB] = [
      buildTarget(0x01_00_00_10, 1, 0x20_04),
      buildTarget(0x01_00_10_10, 2, 0x20_08),
    ]
    const [rtMod, cA, cB] = await Promise.all([
      WebAssembly.compile(rtBytes),
      WebAssembly.compile(modA),
      WebAssembly.compile(modB),
    ])
    const l = createSharedRuntimeLayout({
      ...BOOT,
      initialPages: 300,
      maxPages: 512,
    })
    const w = instantiateWorkerInstance({
      memory: l.memory,
      runtimeModule: rtMod,
      targetModule: cA,
      targets: [
        { module: cA, ranges: [{ start: 0x01_00_00_00, end: 0x01_00_01_00 }] },
        { module: cB, ranges: [{ start: 0x01_00_10_00, end: 0x01_00_11_00 }] },
      ],
      unresolvedPolicy: "error",
    })
    expect([
      w.targets[1]?.hasInstance(),
      w.invokeAddress(0x01_00_10_10, 5, 0x2_00_00),
      w.targets[1]?.hasInstance(),
      w.invokeAddress(0x01_00_00_10, 7, 0x2_00_00),
    ]).toEqual([false, 0x01_00_10_17, true, 0x01_00_00_18])
  })
})
