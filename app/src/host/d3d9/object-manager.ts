import type { HostAllocator, WasmMemory } from "../sdl/memory.ts"
import {
  D3D9_INTERFACE_NAMES,
  methodCountOf,
  methodNameOf,
} from "./interfaces.ts"
import type { D3D9InterfaceName } from "./interfaces.ts"
import type {
  D3D9HandleMetadata,
  D3D9HandleMetadataPatch,
  D3D9SharedState,
} from "./shared.ts"

export const DEFAULT_D3D9_TRAMPOLINE_BASE = 0x6d_00_00_00

export type D3D9TrampolineResolver = (
  iface: D3D9InterfaceName,
  slot: number,
  method: string
) => number

export interface D3D9ObjectRecord<T = unknown> {
  readonly ptr: number
  readonly vtablePtr: number
  readonly interfaceName: D3D9InterfaceName
  readonly handle: number
  refCount: number
  data: T
}

export interface D3D9CreateObjectOptions {
  readonly refCount?: number
  readonly handle?: number
  readonly metadata?: D3D9HandleMetadataPatch
}

function isRec<T>(r: D3D9ObjectRecord | undefined): r is D3D9ObjectRecord<T> {
  return r !== undefined
}

export function asObjectRecord<T>(r: D3D9ObjectRecord): D3D9ObjectRecord<T> {
  if (!isRec<T>(r)) {
    throw new Error("D3D9 object record is undefined")
  }
  return r
}

export class D3D9ObjectManager {
  private readonly mem: WasmMemory
  private readonly alloc: HostAllocator
  private readonly resolveTramp?: D3D9TrampolineResolver
  private readonly shared?: D3D9SharedState
  private readonly adoptFn?: (
    iface: D3D9InterfaceName,
    md: D3D9HandleMetadata,
    ptr: number
  ) => object | undefined
  private readonly vtables = new Map<D3D9InterfaceName, number>()
  private readonly objs = new Map<number, D3D9ObjectRecord>()
  private readonly byHandle = new Map<number, D3D9ObjectRecord>()
  private readonly slotsByIface = new Map<
    D3D9InterfaceName,
    Map<number, number>
  >()
  private readonly trampSlots = new Map<
    number,
    { interfaceName: D3D9InterfaceName; slot: number }
  >()
  private readonly ambig = new Set<number>()
  private nextH = 1

  constructor(opts: {
    readonly memory: WasmMemory
    readonly allocator: HostAllocator
    readonly resolveTrampoline?: D3D9TrampolineResolver
    readonly sharedState?: D3D9SharedState
    readonly adoptObject?: (
      iface: D3D9InterfaceName,
      md: D3D9HandleMetadata,
      ptr: number
    ) => object | undefined
  }) {
    this.mem = opts.memory
    this.alloc = opts.allocator
    this.resolveTramp = opts.resolveTrampoline
    this.shared = opts.sharedState
    this.adoptFn = opts.adoptObject
  }

  allocateGpuHandle(): number {
    if (this.shared) {
      return this.shared.allocHandle()
    }
    const h = this.nextH
    this.nextH += 1
    return h
  }

  private indexTramp(
    iface: D3D9InterfaceName,
    slot: number,
    addr: number,
    map: Map<number, number>
  ): void {
    if (!map.has(addr)) {
      map.set(addr, slot)
    }
    if (this.ambig.has(addr)) {
      return
    }
    if (this.trampSlots.has(addr)) {
      this.trampSlots.delete(addr)
      this.ambig.add(addr)
    } else {
      this.trampSlots.set(addr, { interfaceName: iface, slot })
    }
  }

  vtableFor(iface: D3D9InterfaceName): number {
    const ex = this.vtables.get(iface)
    if (ex !== undefined) {
      return ex
    }
    const n = methodCountOf(iface)
    const vt = this.alloc.alloc(n * 4)
    const idx = D3D9_INTERFACE_NAMES.indexOf(iface)
    const map = new Map<number, number>()
    for (let s = 0; s < n; s += 1) {
      const name = methodNameOf(iface, s) ?? `method_${s}`
      const addr =
        (this.resolveTramp?.(iface, s, name) ??
          DEFAULT_D3D9_TRAMPOLINE_BASE + idx * 0x10_00 + s * 4) >>> 0
      this.mem.setU32(vt + s * 4, addr)
      this.indexTramp(iface, s, addr, map)
    }
    this.slotsByIface.set(iface, map)
    this.vtables.set(iface, vt)
    return vt
  }

  private decodeDefault(
    addr: number
  ): { interfaceName: D3D9InterfaceName; slot: number } | undefined {
    const t = addr >>> 0
    if (t < DEFAULT_D3D9_TRAMPOLINE_BASE) {
      return undefined
    }
    const off = t - DEFAULT_D3D9_TRAMPOLINE_BASE
    const rem = off % 0x10_00
    if (rem % 4 !== 0) {
      return undefined
    }
    const slot = rem / 4
    const iface = D3D9_INTERFACE_NAMES[Math.floor(off / 0x10_00)]
    return iface && slot < methodCountOf(iface)
      ? { interfaceName: iface, slot }
      : undefined
  }

  resolveTrampolineSlot(
    addr: number,
    pref?: D3D9InterfaceName
  ): { interfaceName: D3D9InterfaceName; slot: number } | undefined {
    const t = addr >>> 0
    if (pref) {
      const slot = this.slotsByIface.get(pref)?.get(t)
      if (slot !== undefined) {
        return { interfaceName: pref, slot }
      }
      const d = this.decodeDefault(t)
      return d?.interfaceName === pref ? d : undefined
    }
    return this.decodeDefault(t) ?? this.trampSlots.get(t)
  }

  createObject<T>(
    iface: D3D9InterfaceName,
    data: T,
    opts?: D3D9CreateObjectOptions
  ): D3D9ObjectRecord<T> {
    const vtablePtr = this.vtableFor(iface)
    const handle = opts?.handle ?? this.allocateGpuHandle()
    const refCount = opts?.refCount ?? 1
    const ptr = this.alloc.alloc(8)
    this.mem.setU32(ptr, vtablePtr)
    this.mem.setU32(ptr + 4, handle)
    if (this.shared) {
      const md = opts?.metadata
      this.shared.initHandle(handle, {
        ...md,
        interfaceName: iface,
        refCount,
        gpuHandle: md?.gpuHandle ?? handle,
        wasmPtr: md?.wasmPtr ?? ptr,
      })
    }
    const rec: D3D9ObjectRecord<T> = {
      ptr,
      vtablePtr,
      interfaceName: iface,
      handle,
      refCount,
      data,
    }
    this.objs.set(ptr, rec)
    this.byHandle.set(handle, rec)
    return rec
  }

  private sync<T>(
    r: D3D9ObjectRecord | undefined
  ): D3D9ObjectRecord<T> | undefined {
    if (!r) {
      return undefined
    }
    if (this.shared) {
      const md = this.shared.readHandle(r.handle)
      if (!md?.active) {
        this.objs.delete(r.ptr)
        this.byHandle.delete(r.handle)
        return undefined
      }
      r.refCount = md.refCount
    }
    return asObjectRecord<T>(r)
  }

  private adopt<T>(
    h: number,
    md: D3D9HandleMetadata,
    ptr: number
  ): D3D9ObjectRecord<T> | undefined {
    if (!this.adoptFn) {
      return undefined
    }
    const ex = this.byHandle.get(h)
    if (ex) {
      return this.sync<T>(ex)
    }
    const data = this.adoptFn(md.interfaceName, md, ptr)
    if (data === undefined) {
      return undefined
    }
    let vt = 0
    if (ptr !== 0) {
      try {
        vt = this.mem.u32(ptr) >>> 0
      } catch {
        vt = 0
      }
    }
    if (vt === 0) {
      vt = this.vtableFor(md.interfaceName)
    } else if (!this.slotsByIface.has(md.interfaceName)) {
      const map = new Map<number, number>()
      const n = methodCountOf(md.interfaceName)
      for (let s = 0; s < n; s += 1) {
        try {
          this.indexTramp(
            md.interfaceName,
            s,
            this.mem.u32(vt + s * 4) >>> 0,
            map
          )
        } catch {
          break
        }
      }
      this.slotsByIface.set(md.interfaceName, map)
    }
    const rec: D3D9ObjectRecord = {
      ptr,
      vtablePtr: vt,
      interfaceName: md.interfaceName,
      handle: h,
      refCount: md.refCount,
      data,
    }
    if (ptr !== 0) {
      this.objs.set(ptr, rec)
    }
    this.byHandle.set(h, rec)
    return asObjectRecord<T>(rec)
  }

  lookup<T = unknown>(ptr: number): D3D9ObjectRecord<T> | undefined {
    const a = ptr >>> 0
    const ex = this.objs.get(a)
    if (ex) {
      return this.sync<T>(ex)
    }
    if (!this.shared || !this.adoptFn) {
      return undefined
    }
    try {
      const h = this.mem.u32(a + 4) >>> 0
      const md = h !== 0 ? this.shared.readHandle(h) : null
      return md ? this.adopt<T>(h, md, a) : undefined
    } catch {
      return undefined
    }
  }

  lookupByHandle<T = unknown>(handle: number): D3D9ObjectRecord<T> | undefined {
    const h = handle >>> 0
    const ex = this.byHandle.get(h)
    if (ex) {
      return this.sync<T>(ex)
    }
    const md = this.adoptFn ? this.shared?.readHandle(h) : null
    return md ? this.adopt<T>(h, md, md.wasmPtr >>> 0) : undefined
  }

  addRef(ptr: number): number {
    const r = this.lookup(ptr)
    if (!r) {
      return 0
    }
    const next = this.shared
      ? this.shared.addRefHandle(r.handle)
      : r.refCount + 1
    if (next > 0) {
      r.refCount = next
    }
    return next
  }

  release<T = unknown>(ptr: number): D3D9ObjectRecord<T> | undefined {
    const r = this.lookup(ptr)
    if (!r) {
      return undefined
    }
    const rem = this.shared
      ? this.shared.releaseHandle(r.handle)
      : r.refCount - 1
    if (rem > 0) {
      r.refCount = rem
      return undefined
    }
    r.refCount = 0
    this.objs.delete(r.ptr)
    this.byHandle.delete(r.handle)
    return asObjectRecord<T>(r)
  }

  allObjects(): ReadonlyArray<D3D9ObjectRecord> {
    return [...this.objs.values()]
  }
}
