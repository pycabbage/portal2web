import type { HostAllocator, WasmMemory } from "../sdl/memory.ts"
import {
  D3D9_INTERFACE_NAMES,
  D3D9_INTERFACE_METHODS,
  methodCountOf,
  methodNameOf,
} from "./interfaces.ts"
import type { D3D9InterfaceName } from "./interfaces.ts"
import type { D3D9HandleMetadata, D3D9HandleMetadataPatch, D3D9SharedState } from "./shared.ts"

/** Synthetic trampoline base used when no loader resolver is supplied (tests). */
export const DEFAULT_D3D9_TRAMPOLINE_BASE = 0x6d_00_00_00

export type D3D9TrampolineResolver = (
  interfaceName: D3D9InterfaceName,
  slot: number,
  methodName: string
) => number

export type D3D9AdoptedObjectBuilder = (
  interfaceName: D3D9InterfaceName,
  metadata: D3D9HandleMetadata,
  ptr: number
) => object | undefined

export interface D3D9ObjectRecord<T = unknown> {
  readonly ptr: number
  readonly vtablePtr: number
  readonly interfaceName: D3D9InterfaceName
  /** Globally unique handle (also used as the GPU object handle for resources). */
  readonly handle: number
  refCount: number
  data: T
}

export interface D3D9ObjectManagerOptions {
  readonly memory: WasmMemory
  readonly allocator: HostAllocator
  readonly resolveTrampoline?: D3D9TrampolineResolver
  readonly sharedState?: D3D9SharedState
  readonly adoptObject?: D3D9AdoptedObjectBuilder
}

export interface D3D9CreateObjectOptions {
  readonly refCount?: number
  readonly handle?: number
  readonly metadata?: D3D9HandleMetadataPatch
}

function isObjectRecord<T>(record: D3D9ObjectRecord | undefined): record is D3D9ObjectRecord<T> {
  return record !== undefined
}

/** Narrows a record that already matched its interface to the interface data type. */
export function asObjectRecord<T>(record: D3D9ObjectRecord): D3D9ObjectRecord<T> {
  if (!isObjectRecord<T>(record)) {
    throw new Error("D3D9 object record is undefined")
  }
  return record
}

/**
 * COM object manager: allocates wasm-side [vtablePtr, handle] objects, shared
 * per-interface vtables filled with loader trampoline addresses, and maps
 * object pointers to host-side records with reference counting.
 *
 * With sharedState, handles/refcounts/metadata live in the cross-Worker SAB;
 * lookup()/lookupByHandle() adopt objects created in another Worker realm via
 * the builder callback (the shim reconstructs its interface-specific data).
 */
export class D3D9ObjectManager {
  private readonly memory: WasmMemory
  private readonly allocator: HostAllocator
  private readonly resolveTrampoline?: D3D9TrampolineResolver
  private readonly sharedState?: D3D9SharedState
  private readonly adoptObject?: D3D9AdoptedObjectBuilder
  private readonly vtables = new Map<D3D9InterfaceName, number>()
  private readonly objects = new Map<number, D3D9ObjectRecord>()
  private readonly objectsByHandle = new Map<number, D3D9ObjectRecord>()
  /** Per-interface address -> slot map (custom resolvers may collide across interfaces). */
  private readonly trampolineSlotsByInterface = new Map<D3D9InterfaceName, Map<number, number>>()
  /** Address -> interface/slot only when globally unambiguous (non-colliding). */
  private readonly trampolineSlots = new Map<
    number,
    { interfaceName: D3D9InterfaceName; slot: number }
  >()
  private readonly ambiguousTrampolineSlots = new Set<number>()
  private nextHandle = 1

  constructor(options: D3D9ObjectManagerOptions) {
    this.memory = options.memory
    this.allocator = options.allocator
    this.resolveTrampoline = options.resolveTrampoline
    this.sharedState = options.sharedState
    this.adoptObject = options.adoptObject
  }

  allocateGpuHandle(): number {
    if (this.sharedState) {
      return this.sharedState.allocHandle()
    }
    const handle = this.nextHandle
    this.nextHandle += 1
    return handle
  }

  private defaultTrampoline(interfaceName: D3D9InterfaceName, slot: number): number {
    const interfaceIndex = D3D9_INTERFACE_NAMES.indexOf(interfaceName)
    return (DEFAULT_D3D9_TRAMPOLINE_BASE + interfaceIndex * 0x10_00 + slot * 4) >>> 0
  }

  private indexTrampolineAddress(
    interfaceName: D3D9InterfaceName,
    slot: number,
    address: number,
    interfaceSlots: Map<number, number>
  ): void {
    if (!interfaceSlots.has(address)) {
      interfaceSlots.set(address, slot)
    }
    const entry = { interfaceName, slot }
    if (this.ambiguousTrampolineSlots.has(address)) {
      // Already known to be shared by multiple interfaces.
    } else {
      const existing = this.trampolineSlots.get(address)
      if (existing) {
        this.trampolineSlots.delete(address)
        this.ambiguousTrampolineSlots.add(address)
      } else {
        this.trampolineSlots.set(address, entry)
      }
    }
  }

  private indexAdoptedVtable(interfaceName: D3D9InterfaceName, vtablePtr: number): void {
    if (this.trampolineSlotsByInterface.has(interfaceName)) {
      return
    }
    const count = methodCountOf(interfaceName)
    const interfaceSlots = new Map<number, number>()
    for (let slot = 0; slot < count; slot += 1) {
      try {
        const address = this.memory.u32(vtablePtr + slot * 4) >>> 0
        this.indexTrampolineAddress(interfaceName, slot, address, interfaceSlots)
      } catch {
        break
      }
    }
    this.trampolineSlotsByInterface.set(interfaceName, interfaceSlots)
  }

  vtableFor(interfaceName: D3D9InterfaceName): number {
    const existing = this.vtables.get(interfaceName)
    if (existing !== undefined) {
      return existing
    }
    const count = methodCountOf(interfaceName)
    const vtablePtr = this.allocator.alloc(count * 4)
    const interfaceSlots = new Map<number, number>()
    for (let slot = 0; slot < count; slot += 1) {
      const methodName = methodNameOf(interfaceName, slot) ?? `method_${slot}`
      const resolved =
        this.resolveTrampoline?.(interfaceName, slot, methodName) ??
        this.defaultTrampoline(interfaceName, slot)
      const address = resolved >>> 0
      this.memory.setU32(vtablePtr + slot * 4, address)
      this.indexTrampolineAddress(interfaceName, slot, address, interfaceSlots)
    }
    this.trampolineSlotsByInterface.set(interfaceName, interfaceSlots)
    this.vtables.set(interfaceName, vtablePtr)
    return vtablePtr
  }

  vtableSlot(interfaceName: D3D9InterfaceName, slot: number): number {
    const vtablePtr = this.vtableFor(interfaceName)
    return this.memory.u32(vtablePtr + slot * 4)
  }

  private decodeDefaultTrampoline(
    address: number
  ): { interfaceName: D3D9InterfaceName; slot: number } | undefined {
    const target = address >>> 0
    if (target < DEFAULT_D3D9_TRAMPOLINE_BASE) {
      return undefined
    }
    const offset = target - DEFAULT_D3D9_TRAMPOLINE_BASE
    const interfaceIndex = Math.floor(offset / 0x10_00)
    const remainder = offset % 0x10_00
    if (remainder % 4 !== 0) {
      return undefined
    }
    const slot = remainder / 4
    const interfaceName = D3D9_INTERFACE_NAMES[interfaceIndex]
    if (!interfaceName || slot >= methodCountOf(interfaceName)) {
      return undefined
    }
    return { interfaceName, slot }
  }

  /**
   * Resolve a call target to an interface/slot. When preferredInterface is
   * known (from the this-pointer record), match only that interface's vtable
   * slots first so slot-only custom resolvers (e.g. 0x70000000 + slot*4) do
   * not collide across interfaces. Without a preferred interface, default
   * 0x6d000xxx trampolines decode directly and custom addresses fall back to
   * the globally unique map only when non-colliding.
   */
  resolveTrampolineSlot(
    address: number,
    preferredInterface?: D3D9InterfaceName
  ): { interfaceName: D3D9InterfaceName; slot: number } | undefined {
    const target = address >>> 0
    if (preferredInterface) {
      const slot = this.trampolineSlotsByInterface.get(preferredInterface)?.get(target)
      if (slot !== undefined) {
        return { interfaceName: preferredInterface, slot }
      }
      const decoded = this.decodeDefaultTrampoline(target)
      if (decoded && decoded.interfaceName === preferredInterface) {
        return decoded
      }
      return undefined
    }
    const decoded = this.decodeDefaultTrampoline(target)
    if (decoded) {
      return decoded
    }
    const unique = this.trampolineSlots.get(target)
    return unique
  }

  trampolineSlot(address: number): { interfaceName: D3D9InterfaceName; slot: number } | undefined {
    return this.resolveTrampolineSlot(address)
  }

  createObject<T>(
    interfaceName: D3D9InterfaceName,
    data: T,
    options?: D3D9CreateObjectOptions
  ): D3D9ObjectRecord<T> {
    const vtablePtr = this.vtableFor(interfaceName)
    const handle = options?.handle ?? this.allocateGpuHandle()
    const refCount = options?.refCount ?? 1
    const ptr = this.allocator.alloc(8)
    this.memory.setU32(ptr, vtablePtr)
    this.memory.setU32(ptr + 4, handle)
    if (this.sharedState) {
      const metadata = options?.metadata
      this.sharedState.initHandle(handle, {
        ...metadata,
        interfaceName,
        refCount,
        gpuHandle: metadata?.gpuHandle ?? handle,
        wasmPtr: metadata?.wasmPtr ?? ptr,
      })
    }
    const record: D3D9ObjectRecord<T> = {
      ptr,
      vtablePtr,
      interfaceName,
      handle,
      refCount,
      data,
    }
    this.objects.set(ptr, record)
    this.objectsByHandle.set(handle, record)
    return record
  }

  private readHandleAt(ptr: number): number {
    try {
      return this.memory.u32(ptr + 4) >>> 0
    } catch {
      return 0
    }
  }

  private syncLocalRecord<T>(record: D3D9ObjectRecord<T>): D3D9ObjectRecord<T> | undefined {
    if (!this.sharedState) {
      return record
    }
    const metadata = this.sharedState.readHandle(record.handle)
    if (!metadata || !metadata.active) {
      this.objects.delete(record.ptr)
      this.objectsByHandle.delete(record.handle)
      return undefined
    }
    record.refCount = metadata.refCount
    return record
  }

  private adoptRecord<T = unknown>(
    handle: number,
    metadata: D3D9HandleMetadata,
    ptr: number
  ): D3D9ObjectRecord<T> | undefined {
    if (!this.adoptObject) {
      return undefined
    }
    const existing = this.objectsByHandle.get(handle)
    if (existing) {
      const synced = this.syncLocalRecord(existing)
      return synced ? asObjectRecord<T>(synced) : undefined
    }
    const data = this.adoptObject(metadata.interfaceName, metadata, ptr)
    if (data === undefined) {
      return undefined
    }
    let vtablePtr = 0
    if (ptr !== 0) {
      try {
        vtablePtr = this.memory.u32(ptr) >>> 0
      } catch {
        vtablePtr = 0
      }
    }
    if (vtablePtr === 0) {
      vtablePtr = this.vtableFor(metadata.interfaceName)
    } else {
      this.indexAdoptedVtable(metadata.interfaceName, vtablePtr)
    }
    const record: D3D9ObjectRecord = {
      ptr,
      vtablePtr,
      interfaceName: metadata.interfaceName,
      handle,
      refCount: metadata.refCount,
      data,
    }
    if (ptr !== 0) {
      this.objects.set(ptr, record)
    }
    this.objectsByHandle.set(handle, record)
    return asObjectRecord<T>(record)
  }

  lookup<T = unknown>(ptr: number): D3D9ObjectRecord<T> | undefined {
    const address = ptr >>> 0
    const existing = this.objects.get(address)
    if (existing) {
      const synced = this.syncLocalRecord(existing)
      return synced ? asObjectRecord<T>(synced) : undefined
    }
    if (!this.sharedState || !this.adoptObject) {
      return undefined
    }
    const handle = this.readHandleAt(address)
    if (handle === 0) {
      return undefined
    }
    const metadata = this.sharedState.readHandle(handle)
    if (!metadata) {
      return undefined
    }
    return this.adoptRecord<T>(handle, metadata, address)
  }

  lookupByHandle<T = unknown>(handle: number): D3D9ObjectRecord<T> | undefined {
    const normalized = handle >>> 0
    const existing = this.objectsByHandle.get(normalized)
    if (existing) {
      const synced = this.syncLocalRecord(existing)
      return synced ? asObjectRecord<T>(synced) : undefined
    }
    if (!this.sharedState || !this.adoptObject) {
      return undefined
    }
    const metadata = this.sharedState.readHandle(normalized)
    if (!metadata) {
      return undefined
    }
    return this.adoptRecord<T>(normalized, metadata, metadata.wasmPtr >>> 0)
  }

  interfaceNameOf(ptr: number): D3D9InterfaceName | undefined {
    const record = this.lookup(ptr)
    if (record) {
      return record.interfaceName
    }
    const entry = this.trampolineSlots.get(ptr >>> 0)
    return entry?.interfaceName
  }

  addRef(ptr: number): number {
    const record = this.lookup(ptr)
    if (!record) {
      return 0
    }
    if (this.sharedState) {
      const next = this.sharedState.addRefHandle(record.handle)
      if (next === 0) {
        return 0
      }
      record.refCount = next
      return next
    }
    record.refCount += 1
    return record.refCount
  }

  /** Decrements the COM refcount; returns the record when it reached zero. */
  release<T = unknown>(ptr: number): D3D9ObjectRecord<T> | undefined {
    const record = this.lookup(ptr)
    if (!record) {
      return undefined
    }
    if (this.sharedState) {
      const remaining = this.sharedState.releaseHandle(record.handle)
      if (remaining > 0) {
        record.refCount = remaining
        return undefined
      }
      record.refCount = 0
      this.objects.delete(record.ptr)
      this.objectsByHandle.delete(record.handle)
      return asObjectRecord<T>(record)
    }
    record.refCount -= 1
    if (record.refCount > 0) {
      return undefined
    }
    this.objects.delete(record.ptr)
    this.objectsByHandle.delete(record.handle)
    return asObjectRecord<T>(record)
  }

  forceRemove<T = unknown>(ptr: number): D3D9ObjectRecord<T> | undefined {
    const record = this.objects.get(ptr >>> 0)
    if (!record) {
      return undefined
    }
    this.objects.delete(record.ptr)
    this.objectsByHandle.delete(record.handle)
    if (this.sharedState) {
      this.sharedState.clearHandle(record.handle)
    }
    return asObjectRecord<T>(record)
  }

  allObjects(): ReadonlyArray<D3D9ObjectRecord> {
    return [...this.objects.values()]
  }

  updateSharedMetadata(handle: number, patch: D3D9HandleMetadataPatch): void {
    if (!this.sharedState) {
      return
    }
    this.sharedState.updateHandle(handle, patch)
  }

  readSharedMetadata(handle: number): D3D9HandleMetadata | null {
    return this.sharedState?.readHandle(handle) ?? null
  }

  methodCount(interfaceName: D3D9InterfaceName): number {
    return D3D9_INTERFACE_METHODS[interfaceName].length
  }
}
