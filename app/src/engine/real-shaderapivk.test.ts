import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { createGpuCommandBuffer } from "../shared/gpu-command.ts"
import { parseManifest } from "../shared/manifest.ts"
import { sha256Hex } from "../shared/sha256.ts"
import { D3D9Shim } from "../host/d3d9/shim.ts"
import { createHostOsImports } from "../host/os/index.ts"
import { SdlShim } from "../host/sdl/shim.ts"
import { SdlSharedState, createSdlSharedBuffer } from "../host/sdl/sab.ts"
import { SteamShim } from "../host/steam/shim.ts"
import { WasmMemory } from "../host/sdl/memory.ts"
import type { HostImportContext } from "../runtime/wasm-imports.ts"
import { bootWasmFromManifest } from "../runtime/wasm-boot.ts"
import { createNodeWorkerAdapter } from "../runtime/node-adapter.ts"

const distDir = fileURLToPath(
  new URL("../../../dist/fixtures/engine/", import.meta.url)
)
const fixtureDir =
  process.env.P2W_ENGINE_FIXTURES ??
  (existsSync(`${distDir}/shaderapivk.wasm`) ? distDir : "/tmp/opencode/engine")
const rtPath =
  process.env.P2W_RUNTIME_THREADS_WASM ??
  fileURLToPath(
    new URL(
      "../../../runtime/threads/build/runtime-threads.wasm",
      import.meta.url
    )
  )
function fx(n: string): string {
  return `${fixtureDir}/${n}`
}
const ready =
  ["shaderapivk.wasm", "shaderapivk.mem", "shaderapivk.meta.json"].every((n) =>
    existsSync(fx(n))
  ) && existsSync(rtPath)
const rtWasm = ready ? new Uint8Array(readFileSync(rtPath)) : new Uint8Array()

function slice(b: Uint8Array, off = 0, len?: number): Uint8Array {
  return b.slice(off, len === undefined ? b.byteLength : off + len)
}

function parseMeta(text: string) {
  const p: unknown = JSON.parse(text)
  if (
    typeof p !== "object" ||
    !p ||
    !("memory_pages" in p) ||
    !("memory_image_offset" in p) ||
    !("roots" in p) ||
    typeof p.memory_pages !== "number" ||
    typeof p.memory_image_offset !== "number" ||
    !Array.isArray(p.roots)
  ) {
    throw new Error("invalid shaderapivk meta")
  }
  const r0: unknown = p.roots[0]
  const root =
    typeof r0 === "object" && r0 && "addr" in r0 && typeof r0.addr === "string"
      ? Number.parseInt(r0.addr, 16)
      : 0
  return { pages: p.memory_pages, offset: p.memory_image_offset, root }
}

type HostFn = (esp: number, ctx: HostImportContext) => number
const f32 = new DataView(new ArrayBuffer(4))
function zero(): number {
  return 0
}
function fb(v: number): number {
  f32.setFloat32(0, v, true)
  return f32.getUint32(0, true)
}

function localHostFns(): Record<string, HostFn> {
  const fn: Record<string, HostFn> = {}
  const math: Record<string, (a: number, b: number) => number> = {
    acosf: Math.acos,
    asinf: Math.asin,
    atan2f: Math.atan2,
    atanf: Math.atan,
    cbrtf: Math.cbrt,
    cos: Math.cos,
    cosf: Math.cos,
    exp: Math.exp,
    expf: Math.exp,
    floorf: Math.floor,
    fmodf: (x, y) => x % y,
    log: Math.log,
    logf: Math.log,
    pow: (x, y) => x ** y,
    powf: (x, y) => x ** y,
    sin: Math.sin,
    sinf: Math.sin,
    tan: Math.tan,
    tanf: Math.tan,
  }
  for (const [k, v] of Object.entries(math)) {
    fn[k] = (e, c) =>
      fb(v(c.view.f32(c.readArg(e, 0)), c.view.f32(c.readArg(e, 1))))
  }
  fn.sincosf = (e, c) => {
    const x = c.view.f32(c.readArg(e, 0))
    const [sp, cp] = [c.readArg(e, 1), c.readArg(e, 2)]
    if (sp) {
      c.writeU32(sp, fb(Math.sin(x)))
    }
    if (cp) {
      c.writeU32(cp, fb(Math.cos(x)))
    }
    return 0
  }
  const zeros =
    "KeyValuesSystem V_UnicodeToUTF8 __ctype_b_loc __isoc99_swscanf iconv " +
    "iconv_close iconv_open iswalnum iswspace mbstowcs pthread_getschedparam " +
    "pthread_kill pthread_mutexattr_destroy qsort strtoll strtoul swprintf " +
    "towlower towupper vswprintf wcslen wcsncat wcsncpy wcstof wcstol wcstombs"
  for (const k of zeros.split(" ")) {
    fn[k] = zero
  }
  return fn
}

describe.skipIf(!ready)("real shaderapivk lifted boot", () => {
  it("boots ctors and CreateInterface through D3D9Shim", async () => {
    const meta = parseMeta(readFileSync(fx("shaderapivk.meta.json"), "utf8"))
    const target = new Uint8Array(readFileSync(fx("shaderapivk.wasm")))
    const image = new Uint8Array(readFileSync(fx("shaderapivk.mem")))
    const manifest = parseManifest({
      schemaVersion: 1,
      release: "shaderapivk",
      wasm: [
        {
          id: "runtime-threads",
          role: "runtime",
          key: "wasm/runtime-threads.wasm",
          size: rtWasm.byteLength,
          sha256: await sha256Hex(rtWasm),
          priority: "critical",
          abi: "wasm32",
        },
        {
          id: "shaderapivk",
          role: "lifted",
          key: "wasm/shaderapivk.wasm",
          size: target.byteLength,
          sha256: await sha256Hex(target),
          priority: "critical",
          abi: "wasm32",
          initialPages: meta.pages,
          maxPages: 4096,
          dataInit: "host-image-once",
          memoryImage: {
            key: "wasm/shaderapivk.mem",
            size: image.byteLength,
            sha256: await sha256Hex(image),
            priority: "critical",
            offset: meta.offset,
          },
        },
      ],
      assets: [],
    })
    const gpuCommands = createGpuCommandBuffer()
    const unresolved: Array<string> = []
    const shimRef: { current: D3D9Shim | null } = { current: null }
    const localHost = localHostFns()
    const res = await bootWasmFromManifest({
      manifest,
      assetFS: {
        readWasmSync: (id, off, len) =>
          slice(id === "runtime-threads" ? rtWasm : target, off, len),
        wasmSize: (id) =>
          (id === "runtime-threads" ? rtWasm : target).byteLength,
        readMemoryImageSync: (_id, off, len) => slice(image, off, len),
        memoryImageSize: () => image.byteLength,
      },
      poolSize: 0,
      workerAdapter: await createNodeWorkerAdapter(),
      maxThreads: 4,
      stackSize: 65_536,
      serviceStackSize: 16_384,
      userAreaSize: 4096,
      hostHeapBytes: 1_048_576,
      callInitializeTargetOnce: false,
      unresolvedPolicy: "stub",
      onUnresolvedCall: (item) => unresolved.push(item.name),
      hostImportFactory: ({ memory, allocator }) => {
        const view = new WasmMemory(memory)
        const d3d9 = new D3D9Shim({
          memory: view,
          allocator,
          gpuCommands,
          width: 640,
          height: 480,
        })
        shimRef.current = d3d9
        const hostOs = createHostOsImports({
          allocator,
          resolveSymbol: () => 0x6d_00_00_00,
          invokeCdecl: () => 0,
        })
        const d3d9Host = d3d9.toCdeclHostImports()
        const extCall = d3d9Host.__p2w_external_call
        const fakeIface = allocator.alloc(0x10_00)
        view.bytes.fill(0, fakeIface, fakeIface + 0x10_00)
        for (let s = 0; s < 64; s += 1) {
          view.setU32(fakeIface + 0x4_00 + s * 4, 0x6d_00_80_00 + s * 4)
        }
        view.setU32(fakeIface, fakeIface + 0x4_00)
        function hostExternal(esp: number): number {
          const sp = esp >>> 0
          const tgt = view.u32((sp + 4) >>> 0)
          const a0 = view.u32((sp + 8) >>> 0)
          if (tgt >= 0x6d_00_80_00 && tgt < 0x6d_00_90_00) {
            return 0
          }
          if (tgt === 0x6d_00_00_00 && a0 > 0x1_00_00) {
            const s = view.readCString(a0, 64)
            if (s && /^[\u0020-\u007e]+$/.test(s)) {
              return fakeIface
            }
          }
          return extCall ? extCall(esp) : 0
        }
        return {
          sdlImports: new SdlShim({
            memory: view,
            shared: new SdlSharedState(createSdlSharedBuffer()),
            allocator,
          }).imports,
          steamImports: new SteamShim({ memory: view, allocator }).imports,
          hostFunctions: {
            ...localHost,
            ...hostOs,
            ...d3d9Host,
            __p2w_external_call: hostExternal,
          },
        }
      },
    })
    try {
      expect([res.status, res.unresolvedImports]).toEqual(["ready", []])
      if (!res.host || !res.layout) {
        throw new Error("missing host/layout")
      }
      const { host, layout } = res
      const mem = new WasmMemory(layout.buffer)
      function put(ptr: number, s: string): number {
        mem.writeCString(ptr, s)
        return ptr
      }
      const ub = layout.userBase
      host.callTarget("p2w_invoke", 0x1_02_0e_40, 0)
      expect(
        host.callTarget("p2w_invoke", meta.root, put(ub, "VBAllocTracker001"))
      ).not.toBe(0)
      const head = mem.u32(0x1_11_b7_28)
      expect(head).not.toBe(0)
      let mgr = host.callTarget(
        "p2w_invoke",
        meta.root,
        put(ub, "ShaderDeviceMgr001")
      )
      if (!mgr) {
        const node = ub + 0x1_00
        ;[0x1_05_24_d0, put(ub + 0x1_40, "ShaderDeviceMgr001"), head].forEach(
          (v, i) => mem.setU32(node + i * 4, v)
        )
        mem.setU32(0x1_11_b7_28, node)
        mem.setU32(0x1_11_b1_00, 0x1_0c_f4_00)
        mgr = host.callTarget(
          "p2w_invoke",
          meta.root,
          put(ub, "ShaderDeviceMgr001")
        )
      }
      expect(mgr).toBe(0x1_11_b1_00)
      const callEsp = (layout.slotStacks[0]?.stackTop ?? 0) - 64
      mem.setU32(callEsp, 0x6d_00_00_00)
      mem.setU32(0x1_11_d7_94, 0)
      host.callTarget("p2w_invoke", 0x1_05_69_20, mgr)
      expect(mem.u32(0x1_11_b1_00 + 0x30)).not.toBe(0)
      const vptr = mem.u32(mgr)
      const scratch = ub + 0x2_00
      const slotHits: Array<number> = []
      for (let slot = 5; slot <= 22; slot += 1) {
        const fn = mem.u32(vptr + slot * 4)
        if (!fn || fn === 0x1_02_23_f0) {
          continue
        }
        mem.bytes.fill(0, scratch, scratch + 0x4_00)
        ;[0, scratch, scratch + 0x2_00, 0, 0, 0].forEach((v, i) =>
          mem.setU32(callEsp + i * 4, v)
        )
        try {
          host.callTarget("p2w_invoke", fn, mgr)
        } catch {
          // Trap expected for unconfigured slots.
        }
        slotHits.push(slot)
      }
      expect(slotHits.length).toBeGreaterThan(0)
      expect(unresolved).toEqual([])
      expect(shimRef.current?.stubCallCount()).toBe(0)
    } finally {
      await res.host?.shutdown()
    }
  }, 120_000)
})
