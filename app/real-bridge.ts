import { createHostOsProvider } from "./src/host/os/index.ts"
import { WasmMemory } from "./src/host/sdl/memory.ts"
import type { HostAllocator } from "./src/host/sdl/memory.ts"
import type { D3D9Shim } from "./src/host/d3d9/shim.ts"
import type { RuntimeHost } from "./src/runtime/runtime-host.ts"
import type { SharedRuntimeLayout } from "./src/runtime/shared-memory-layout.ts"
import type { HostCdeclFunction } from "./src/runtime/wasm-imports.ts"

const CPU_TEXT =
  [
    "processor\t: 0",
    "vendor_id\t: GenuineIntel",
    "cpu family\t: 6",
    "model\t\t: 158",
    "model name\t: Harness CPU",
    "flags\t\t: fpu vme de pse tsc msr pae mce cx8 apic sep mtrr " +
      "pge mca cmov pat pse36 clflush mmx fxsr sse sse2 ss ht syscall " +
      "nx rdtscp lm constant_tsc",
    "cpu MHz\t\t: 2400.000",
    "core id\t\t: 0",
    "physical id\t: 0",
  ].join("\n") + "\n"
const CPU_BYTES = new TextEncoder().encode(CPU_TEXT)
export const REAL_RELEASE = "real"

export function createRealHostBridge(input: {
  readonly view: WasmMemory
  readonly allocator: HostAllocator
  readonly d3d9: D3D9Shim
}): Readonly<Record<string, HostCdeclFunction>> {
  const { view, allocator, d3d9 } = input
  const fakeIface = allocator.alloc(0x10_00)
  view.bytes.fill(0, fakeIface, fakeIface + 0x10_00)
  for (let s = 0; s < 0x3_00; s += 1) {
    view.setU32(fakeIface + 0x4_00 + s * 4, 0x6d_00_80_00 + s * 4)
  }
  view.setU32(fakeIface, fakeIface + 0x4_00)
  const hostOs = createHostOsProvider({
    allocator,
    env: { CPU_MHZ: "2400" },
    fs: {
      readFileSync(path: string): Uint8Array {
        if (path.includes("cpuinfo")) {
          return CPU_BYTES
        }
        throw new Error("ENOENT " + path)
      },
    },
    resolveSymbol: () => 0x6d_00_00_00,
    invokeCdecl: () => 0,
  }).imports
  const d3d9Host = d3d9.toCdeclHostImports()
  function externalCall(esp: number): number {
    const target = view.u32(esp + 4)
    if (target === 0x6d_00_00_00) {
      const s = view.readCString(view.u32(esp + 8), 64)
      if (s && /^[\u0020-\u007e]+$/.test(s)) {
        return fakeIface
      }
    }
    if (target >= 0x6d_00_80_00 && target < 0x6d_00_90_00) {
      return 0
    }
    return d3d9Host.__p2w_external_call(esp)
  }
  const hostFunctions: Readonly<Record<string, HostCdeclFunction>> = {
    ...hostOs,
    ...d3d9Host,
    KeyValuesSystem: () => fakeIface,
    __p2w_external_call: externalCall,
  }
  return hostFunctions
}

export function callCreateInterface(
  host: RuntimeHost,
  layout: SharedRuntimeLayout,
  root: number,
  name: string
): number {
  const view = new WasmMemory(layout.buffer)
  const ptr = layout.userBase + 0x80
  view.writeCString(ptr, name)
  return host.callTarget("p2w_invoke", root, ptr)
}

const REAL_IFACES: ReadonlyArray<
  readonly [string, number, ReadonlyArray<string>]
> = [
  ["engine", 0x1_5b_98_60, ["VEngineClient015", "VEngineServer022"]],
  ["materialsystem", 0x1_df_c5_10, ["VMaterialSystem080", "ShaderSystem002"]],
  ["shaderapivk", 0x1_f6_58_e0, ["ShaderDeviceMgr001", "ShaderApi029"]],
]

export function probeRealInterfaces(
  host: RuntimeHost,
  layout: SharedRuntimeLayout
): string {
  return REAL_IFACES.map(([mod, root, names]) => {
    const vals = names.map(
      (n) =>
        n +
        "=" +
        (callCreateInterface(host, layout, root, n) >>> 0).toString(16)
    )
    return mod + "(" + vals.join(",") + ")"
  }).join(" ")
}
