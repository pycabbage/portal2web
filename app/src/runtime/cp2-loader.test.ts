import { describe, expect, it, vi } from "vitest"
import { parseManifest } from "../shared/manifest"
import { createSdlSharedBuffer, SdlSharedState } from "../host/sdl/sab"
import { SdlShim } from "../host/sdl/shim"
import { SteamShim } from "../host/steam/shim"
import { WasmMemory, createBumpAllocator } from "../host/sdl/memory"
import {
  computeTlsLayout,
  tlsModulesFromManifest,
} from "./shared-memory-layout"
import {
  UnresolvedWasmImportsError,
  WasmImportResolver,
  createHostLibcShims,
} from "./wasm-imports"
import {
  compileWasmOnce,
  WasmIntegrityError,
  WasmModuleLoader,
} from "./wasm-loader"
import { getWasmFunction } from "./wasm-helpers"
import { bootWasmFromManifest } from "./wasm-boot"
import {
  SMALL_BOOT,
  buildRtWasm,
  buildWasm,
  callShim,
  cdecl,
  i32,
  imageMeta,
  load32,
  makeHostCtx,
  makeManifest,
  makeSource,
  store32,
  wasmMeta,
} from "./test-utils"

const [INIT_FLAG, MARKER, CTOR] = [0x20_00, 0x21_00, 0x23_10]
const PASSIVE = {
  initialPages: 16,
  maxPages: 256,
  dataInit: "passive-once" as const,
  initFlagAddr: INIT_FLAG,
  ctorsExport: "__wasm_call_ctors",
  memoryInitExport: "__init_memory_once",
}

function buildTarget(unknown = false): Uint8Array {
  return buildWasm({
    imports: [
      "p2w_runtime_version",
      "clock_gettime",
      ...(unknown ? ["missing_symbol"] : []),
    ],
    globals: ["__stack_pointer"],
    fns: [
      [
        "__init_memory_once",
        0,
        0,
        [...store32(MARKER, i32(42)), ...store32(INIT_FLAG, i32(2))],
      ],
      [
        "__wasm_call_ctors",
        0,
        0,
        [...i32(CTOR), ...i32(1), 0xfe, 0x1e, 2, 0, 0x1a],
      ],
      [
        "clock_probe",
        1,
        1,
        [
          ...cdecl(0x22_40, 1, [[0x20, 0], i32(0x22_60)]),
          0x1a,
          ...load32(0x22_64),
        ],
      ],
    ],
  })
}

async function makeFix(target: Uint8Array, extra: object, img?: Uint8Array) {
  const [rt, source] = [buildRtWasm(), makeSource()]
  source.putWasm("runtime-threads", rt)
  source.putWasm("engine", target)
  if (img) {
    source.putImage("engine", img)
  }
  const manifest = makeManifest("cp2-test", [
    await wasmMeta("runtime-threads", rt, "runtime"),
    {
      ...(await wasmMeta("engine", target)),
      ...extra,
      ...(img
        ? { memoryImage: await imageMeta("engine", img, 0x40_00) }
        : null),
    },
  ])
  return { manifest, source }
}

describe("CP2 wasm loader, boot and import bindings", () => {
  it("verifies SHA-256, compile cache, streaming fallback & tamper", async () => {
    const target = buildTarget()
    const { manifest, source } = await makeFix(target, PASSIVE)
    const engine = manifest.wasm[1]
    if (!engine) {
      throw new Error("missing engine")
    }
    let n = 0
    const loader = new WasmModuleLoader(source, {
      compile: async (b) => {
        n += 1
        return WebAssembly.compile(b)
      },
    })
    const [a, b] = [
      await loader.loadModule(engine),
      await loader.loadModule(engine),
    ]
    expect([a.fromCache, b.fromCache, a.module === b.module, n]).toEqual([
      false,
      true,
      true,
      1,
    ])
    const bad = new Uint8Array(target)
    bad[8] ^= 0xff
    source.putWasm("engine", bad)
    await expect(
      new WasmModuleLoader(source).loadModule(engine)
    ).rejects.toBeInstanceOf(WasmIntegrityError)

    expect(
      await compileWasmOnce(buildRtWasm(), {
        preferStreaming: true,
        streamingCompile: async () => {
          throw new Error("fail")
        },
        fallbackCompile: (x) => WebAssembly.compile(x),
      })
    ).toBeInstanceOf(WebAssembly.Module)
  })

  it("boots passive-once, host-image-once, TLS & unresolved policy", async () => {
    const empty = await bootWasmFromManifest({
      manifest: makeManifest("empty", []),
      assetFS: makeSource(),
    })
    expect(empty.status).toBe("empty")

    const { manifest, source } = await makeFix(buildTarget(), PASSIVE)
    const res = await bootWasmFromManifest({
      manifest,
      assetFS: source,
      poolSize: 0,
      clock: () => 123_456_789_000n,
      ...SMALL_BOOT,
    })
    const ints = new Int32Array(res.layout?.buffer ?? new SharedArrayBuffer(4))
    expect([
      res.status,
      res.init?.memoryInitCalled,
      res.init?.ctorsCalled,
      ints[MARKER / 4],
      ints[CTOR / 4],
      res.host?.callTarget("clock_probe", 1),
    ]).toEqual(["ready", true, true, 42, 1, 456_789_000])
    vi.stubGlobal("document", {})
    try {
      expect(() => res.host?.callTarget("clock_probe", 1)).toThrow(/Atomics/)
    } finally {
      vi.unstubAllGlobals()
    }
    await res.host?.shutdown()

    const img = Uint8Array.from({ length: 64 }, (_v, i) => i)
    const hi = await makeFix(
      buildTarget(),
      { initialPages: 16, maxPages: 256, dataInit: "host-image-once" },
      img
    )
    const hiRes = await bootWasmFromManifest({
      manifest: hi.manifest,
      assetFS: hi.source,
      poolSize: 0,
      ...SMALL_BOOT,
    })
    expect(
      new Uint8Array(hiRes.layout?.buffer ?? new SharedArrayBuffer(4)).slice(
        0x40_00,
        0x40_40
      )
    ).toEqual(img)
    await hiRes.host?.shutdown()

    const unk = await makeFix(buildTarget(true), PASSIVE)
    await expect(
      bootWasmFromManifest({
        manifest: unk.manifest,
        assetFS: unk.source,
        poolSize: 0,
        ...SMALL_BOOT,
      })
    ).rejects.toThrow(UnresolvedWasmImportsError)
    const stub = await bootWasmFromManifest({
      manifest: unk.manifest,
      assetFS: unk.source,
      poolSize: 0,
      unresolvedPolicy: "stub",
      ...SMALL_BOOT,
    })
    expect(stub.unresolvedImports.map((i) => i.name)).toEqual([
      "missing_symbol",
    ])
    await stub.host?.shutdown()

    const withTls = parseManifest({
      ...manifest,
      wasm: manifest.wasm.map((x) =>
        x.id === "engine"
          ? {
              ...x,
              tls: { moduleId: 0, tpOffset: -32, tbssSize: 20, align: 4 },
            }
          : x
      ),
    })
    expect(
      computeTlsLayout(tlsModulesFromManifest(withTls)).modules[0]?.tpoff
    ).toBe(-32)
  })

  it("binds host/SDL/Steam/runtime imports and libc shims", async () => {
    const memory = new WebAssembly.Memory({
      initial: 2,
      maximum: 8,
      shared: true,
    })
    const view = new WasmMemory(memory)
    const allocator = createBumpAllocator(view, 4096, 48 * 1024)
    const resolver = new WasmImportResolver({
      runtimeExportNames: new Set(["p2w_runtime_version"]),
      sdlImports: new SdlShim({
        memory: view,
        shared: new SdlSharedState(createSdlSharedBuffer()),
        allocator,
      }).imports,
      steamImports: new SteamShim({ memory: view, allocator }).imports,
      hostFunctions: {
        host_add: (e, c) => (c.readArg(e, 0) + c.readArg(e, 1)) | 0,
      },
    })
    const mod = await WebAssembly.compile(
      buildWasm({
        imports: ["host_add", "SDL_Init", "SteamAPI_GetHSteamPipe"],
        globals: ["__stack_pointer"],
        fns: [
          ["add", 0, 1, cdecl(0x1_00, 0, [i32(3), i32(4)])],
          ["sdl", 0, 1, cdecl(0x1_00, 1, [i32(0x20)])],
          ["steam", 0, 1, cdecl(0x1_00, 2, [])],
        ],
      })
    )
    const inst = new WebAssembly.Instance(
      mod,
      resolver.instantiateImportObject(resolver.plan(mod), { memory })
    )
    expect(
      ["add", "sdl", "steam"].map((n) => Number(getWasmFunction(inst, n)()))
    ).toEqual([7, 0, 1])

    const ctx = makeHostCtx(memory, () => 1_000_000_000n)
    const shims = createHostLibcShims({
      allocator: createBumpAllocator(ctx.view, 0x40_00, 16 * 1024),
      clockNs: ctx.clockNs,
    })
    function call(name: string, ...args: Array<number>): number {
      return callShim(shims, ctx, 0x1_00, name, ...args)
    }
    ctx.view.writeBytes(0x2_00, new TextEncoder().encode("hello\0"))
    const p1 = call("malloc", 32)
    ctx.view.bytes[p1] = 0x7a
    const p2 = call("realloc", p1, 64)
    expect([
      call("memcpy", 0x3_00, 0x2_00, 6),
      call("strlen", 0x3_00),
      call("strcmp", 0x3_00, 0x2_00),
      ctx.view.bytes[p2],
      call("free", p2),
      call("sysconf", 30),
      call("dlopen") !== 0,
      call("gettext", 0x2_00),
    ]).toEqual([0x3_00, 5, 0, 0x7a, 0, 4096, true, 0x2_00])
  })
})
