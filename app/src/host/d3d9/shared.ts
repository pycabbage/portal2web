import { GPU_COMMAND_DATA_BYTES } from "../../shared/gpu-command.ts"
import type { D3D9ShaderStageSource } from "./shader.ts"
import { D3D9_INTERFACE_NAMES } from "./interfaces.ts"
import type { D3D9InterfaceName } from "./interfaces.ts"

export const D3D9_SHARED_MAGIC = 0x44_33_44_39
export const D3D9_SHARED_VERSION = 1
export const D3D9_SHARED_HDR_MAGIC = 0
export const D3D9_SHARED_HDR_VERSION = 1

function align4(v: number): number {
  return (v + 3) & ~3
}
function align64(v: number): number {
  return (v + 63) & ~63
}

const HDR_BYTES = 1024
const NEXT_H = 16
const NEXT_F = 32
const PRES_CNT = 48
const A_TOP = 64
const A_FREE = 80
const A_PEND = 96
const HEAP_TOP = 112
const SH_CNT = 128
const LAST_F = 160

const MAX_FREE = 1024
const MAX_PEND = 4096
const FREE_OFF = HDR_BYTES
const PEND_OFF = align64(FREE_OFF + MAX_FREE * 8)
const SH_CAP = 512
const SH_STRIDE = 8
const SH_OFF = align64(PEND_OFF + MAX_PEND * 12)
const HEAP_OFF = align64(SH_OFF + SH_CAP * SH_STRIDE * 4)
const HEAP_BYTES = 2 * 1024 * 1024
const H_CAP = 4096
const H_STRIDE = 128
const H_OFF = align64(HEAP_OFF + HEAP_BYTES)
const H_INLINE = (H_STRIDE - 6) * 4
const SM_CAP = 2048
const SM_STRIDE = 4
const SM_OFF = align64(H_OFF + H_CAP * H_STRIDE * 4)
const DS_CAP = 4
const DS_OFF = align64(SM_OFF + SM_CAP * SM_STRIDE * 4)
const DS_WORDS = 2816

export const D3D9_DS = {
  owner: 0,
  lock: 1,
  renderStates: 8,
  renderMask: 264,
  samplers: 272,
  samplerMask: 528,
  textures: 536,
  streams: 552,
  indices: 616,
  baseVertex: 617,
  vs: 618,
  ps: 619,
  decl: 620,
  fvf: 621,
  viewport: 622,
  scissor: 628,
  rt: 632,
  depth: 636,
  vsFloat: 640,
  psFloat: 1664,
  vsBool: 2560,
  psBool: 2624,
  vsInt: 2688,
  psInt: 2752,
  words: DS_WORDS,
} as const

export const D3D9_SHARED_BYTES = align64(DS_OFF + DS_CAP * DS_WORDS * 4)

export interface D3D9HandleMetadata {
  readonly interfaceName: D3D9InterfaceName
  readonly active: boolean
  readonly refCount: number
  readonly gpuHandle: number
  readonly wasmPtr: number
  readonly payload: string
}

export interface D3D9HandleMetadataPatch {
  readonly interfaceName?: D3D9InterfaceName
  readonly refCount?: number
  readonly gpuHandle?: number
  readonly wasmPtr?: number
  readonly payload?: string
}

export interface ArenaFreeBlock {
  offset: number
  length: number
}

const enc = new TextEncoder()
const dec = new TextDecoder()

function fnv1a(s: string): number {
  let h = 0x81_1c_9d_c5
  for (let i = 0; i < s.length; i += 1) {
    h = Math.imul(h ^ s.charCodeAt(i), 0x01_00_01_93) >>> 0
  }
  return h | 0
}

function isStageSrc(v: unknown): v is D3D9ShaderStageSource {
  return (
    typeof v === "object" &&
    v !== null &&
    "wgsl" in v &&
    typeof v.wgsl === "string"
  )
}

export function mergeAndTrimFreeBlocks(
  blocks: ReadonlyArray<ArenaFreeBlock>,
  initialTop: number
): { blocks: Array<ArenaFreeBlock>; top: number } {
  const sorted = [...blocks].sort((a, b) => a.offset - b.offset)
  const merged: Array<ArenaFreeBlock> = []
  for (const b of sorted) {
    const last = merged.at(-1)
    if (last && last.offset + last.length === b.offset) {
      last.length += b.length
    } else {
      merged.push({ offset: b.offset, length: b.length })
    }
  }
  let top = initialTop
  while (top > 0) {
    const i = merged.findIndex((b) => b.offset + b.length === top)
    if (i < 0) {
      break
    }
    top = merged[i]?.offset ?? top
    merged.splice(i, 1)
  }
  return { blocks: merged, top }
}

export function createD3D9SharedBuffer(): SharedArrayBuffer {
  const buf = new SharedArrayBuffer(D3D9_SHARED_BYTES)
  const h = new Int32Array(buf, 0, HDR_BYTES / 4)
  Atomics.store(h, D3D9_SHARED_HDR_MAGIC, D3D9_SHARED_MAGIC | 0)
  Atomics.store(h, D3D9_SHARED_HDR_VERSION, D3D9_SHARED_VERSION)
  Atomics.store(h, NEXT_H, 1)
  return buf
}

export class D3D9SharedState {
  readonly buffer: SharedArrayBuffer
  readonly header: Int32Array
  private readonly i32: Int32Array
  private readonly u8: Uint8Array
  private readonly heap: Uint8Array
  private readonly free: Int32Array
  private readonly pend: Int32Array
  private readonly shReg: Int32Array
  private readonly surfMap: Int32Array

  constructor(buffer: SharedArrayBuffer) {
    if (buffer.byteLength < D3D9_SHARED_BYTES) {
      throw new Error(`D3D9 shared buffer too small: ${buffer.byteLength}`)
    }
    this.buffer = buffer
    this.header = new Int32Array(buffer, 0, HDR_BYTES / 4)
    const magic = this.header[D3D9_SHARED_HDR_MAGIC] >>> 0
    const ver = this.header[D3D9_SHARED_HDR_VERSION]
    if (magic === 0) {
      Atomics.store(this.header, D3D9_SHARED_HDR_MAGIC, D3D9_SHARED_MAGIC | 0)
      Atomics.store(this.header, D3D9_SHARED_HDR_VERSION, D3D9_SHARED_VERSION)
      Atomics.store(this.header, NEXT_H, 1)
    } else if (magic !== D3D9_SHARED_MAGIC || ver !== D3D9_SHARED_VERSION) {
      throw new Error(
        `D3D9 shared header mismatch: 0x${magic.toString(16)}/v${ver}`
      )
    }
    this.i32 = new Int32Array(buffer)
    this.u8 = new Uint8Array(buffer)
    this.heap = new Uint8Array(buffer, HEAP_OFF, HEAP_BYTES)
    this.free = new Int32Array(buffer, FREE_OFF, MAX_FREE * 2)
    this.pend = new Int32Array(buffer, PEND_OFF, MAX_PEND * 3)
    this.shReg = new Int32Array(buffer, SH_OFF, SH_CAP * SH_STRIDE)
    this.surfMap = new Int32Array(buffer, SM_OFF, SM_CAP * SM_STRIDE)
  }

  allocHandle(): number {
    const h = Atomics.add(this.header, NEXT_H, 1) >>> 0
    if (h === 0) {
      throw new Error("D3D9 shared handle counter wrapped")
    }
    return h
  }

  get nextHandle(): number {
    return Atomics.load(this.header, NEXT_H) >>> 0
  }

  nextFrameId(): number {
    return (Atomics.add(this.header, NEXT_F, 1) + 1) >>> 0
  }

  recordFramePresented(frameId?: number): void {
    if (frameId !== undefined) {
      Atomics.store(this.header, LAST_F, frameId | 0)
    }
    Atomics.add(this.header, PRES_CNT, 1)
  }

  get lastFrameId(): number {
    return Atomics.load(this.header, LAST_F) >>> 0
  }

  get presentedFrames(): number {
    return Atomics.load(this.header, PRES_CNT) >>> 0
  }

  private hBase(h: number): number {
    if (!Number.isInteger(h) || h < 1) {
      throw new RangeError(`invalid handle: ${h}`)
    }
    return H_OFF / 4 + ((h - 1) % H_CAP) * H_STRIDE
  }

  private writeFields(b: number, p: D3D9HandleMetadataPatch): void {
    if (p.interfaceName !== undefined) {
      const idx = D3D9_INTERFACE_NAMES.indexOf(p.interfaceName)
      if (idx < 0) {
        throw new Error(`unknown interface: ${p.interfaceName}`)
      }
      Atomics.store(this.i32, b, idx + 1)
    }
    if (p.refCount !== undefined) {
      Atomics.store(this.i32, b + 2, p.refCount | 0)
    }
    if (p.gpuHandle !== undefined) {
      this.i32[b + 3] = p.gpuHandle | 0
    }
    if (p.wasmPtr !== undefined) {
      this.i32[b + 4] = p.wasmPtr | 0
    }
    if (p.payload !== undefined) {
      const bytes = enc.encode(p.payload)
      if (bytes.byteLength <= H_INLINE) {
        this.u8.set(bytes, (b + 6) * 4)
        Atomics.store(this.i32, b + 5, bytes.byteLength)
      } else {
        const a = this.allocSharedBytes(bytes)
        this.i32[b + 6] = a.offset | 0
        Atomics.store(this.i32, b + 5, -a.length)
      }
    }
  }

  initHandle(
    h: number,
    md: D3D9HandleMetadataPatch & { readonly interfaceName: D3D9InterfaceName }
  ): void {
    const b = this.hBase(h)
    if (Atomics.load(this.i32, b + 1) === 1) {
      throw new RangeError(`handle slot collision: ${h}`)
    }
    Atomics.store(this.i32, b + 1, 0)
    this.i32.fill(0, b, b + H_STRIDE)
    this.writeFields(b, {
      ...md,
      refCount: md.refCount ?? 1,
      gpuHandle: md.gpuHandle ?? h,
    })
    Atomics.store(this.i32, b + 1, 1)
  }

  readHandle(h: number): D3D9HandleMetadata | null {
    if (!Number.isInteger(h) || h < 1) {
      return null
    }
    const b = this.hBase(h)
    if (Atomics.load(this.i32, b + 1) !== 1) {
      return null
    }
    const iface = D3D9_INTERFACE_NAMES[Atomics.load(this.i32, b) - 1]
    if (!iface) {
      return null
    }
    const len = Atomics.load(this.i32, b + 5)
    const payload =
      len > 0
        ? dec.decode(this.u8.slice((b + 6) * 4, (b + 6) * 4 + len))
        : len < 0
          ? this.readSharedString(this.i32[b + 6] >>> 0, -len)
          : ""
    return {
      interfaceName: iface,
      active: true,
      refCount: Atomics.load(this.i32, b + 2),
      gpuHandle: this.i32[b + 3] >>> 0,
      wasmPtr: this.i32[b + 4] >>> 0,
      payload,
    }
  }

  updateHandle(h: number, patch: D3D9HandleMetadataPatch): D3D9HandleMetadata {
    const b = this.hBase(h)
    if (Atomics.load(this.i32, b + 1) !== 1) {
      throw new Error(`handle ${h} inactive`)
    }
    this.writeFields(b, patch)
    const res = this.readHandle(h)
    if (!res) {
      throw new Error(`handle ${h} inactive`)
    }
    return res
  }

  clearHandle(h: number): void {
    if (Number.isInteger(h) && h >= 1) {
      const b = this.hBase(h)
      Atomics.store(this.i32, b + 1, 0)
      this.i32.fill(0, b, b + 6)
    }
  }

  addRefHandle(h: number): number {
    if (!Number.isInteger(h) || h < 1) {
      return 0
    }
    const b = this.hBase(h)
    return Atomics.load(this.i32, b + 1) === 1
      ? Atomics.add(this.i32, b + 2, 1) + 1
      : 0
  }

  releaseHandle(h: number): number {
    if (!Number.isInteger(h) || h < 1) {
      return 0
    }
    const b = this.hBase(h)
    if (Atomics.load(this.i32, b + 1) !== 1) {
      return 0
    }
    const rem = Atomics.sub(this.i32, b + 2, 1) - 1
    if (rem <= 0) {
      this.clearHandle(h)
      return 0
    }
    return rem
  }

  reclaimArena(head: number, tail: number): void {
    const pCnt = Atomics.load(this.header, A_PEND)
    if (pCnt > 0) {
      const fCnt = Atomics.load(this.header, A_FREE)
      const blocks: Array<ArenaFreeBlock> = []
      for (let i = 0; i < fCnt; i += 1) {
        blocks.push({
          offset: this.free[i * 2] ?? 0,
          length: this.free[i * 2 + 1] ?? 0,
        })
      }
      let kept = 0
      let freed = false
      for (let i = 0; i < pCnt; i += 1) {
        const [seq, off, len] = [
          this.pend[i * 3] ?? 0,
          this.pend[i * 3 + 1] ?? 0,
          this.pend[i * 3 + 2] ?? 0,
        ]
        if (seq < head) {
          blocks.push({ offset: off, length: len })
          freed = true
        } else {
          this.pend.set([seq, off, len], kept * 3)
          kept += 1
        }
      }
      let top = Atomics.load(this.header, A_TOP) >>> 0
      let next = blocks
      if (freed || blocks.length > 1) {
        const m = mergeAndTrimFreeBlocks(blocks, top)
        if (m.blocks.length > MAX_FREE) {
          throw new RangeError("shared arena free block overflow")
        }
        next = m.blocks
        top = m.top
      }
      Atomics.store(this.header, A_PEND, kept)
      for (let i = 0; i < next.length; i += 1) {
        const b = next[i]
        if (b) {
          this.free[i * 2] = b.offset | 0
          this.free[i * 2 + 1] = b.length | 0
        }
      }
      Atomics.store(this.header, A_FREE, next.length)
      Atomics.store(this.header, A_TOP, top)
    }
    if (head === tail && Atomics.load(this.header, A_PEND) === 0) {
      Atomics.store(this.header, A_TOP, 0)
      Atomics.store(this.header, A_FREE, 0)
    }
  }

  reserveArena(
    length: number,
    seq: number,
    head: number,
    tail: number
  ): { offset: number; length: number } {
    const size = Math.max(0, length | 0)
    if (size === 0) {
      return { offset: 0, length: 0 }
    }
    this.reclaimArena(head, tail)
    const pCnt = Atomics.load(this.header, A_PEND)
    if (pCnt >= MAX_PEND) {
      throw new RangeError("shared arena pending overflow")
    }
    const fCnt = Atomics.load(this.header, A_FREE)
    let off = -1
    for (let i = 0; i < fCnt; i += 1) {
      const [bo, bl] = [this.free[i * 2] ?? 0, this.free[i * 2 + 1] ?? 0]
      if (bl >= size) {
        off = bo
        if (bl === size) {
          this.free.copyWithin(i * 2, (i + 1) * 2, fCnt * 2)
          Atomics.store(this.header, A_FREE, fCnt - 1)
        } else {
          this.free[i * 2] = bo + size
          this.free[i * 2 + 1] = bl - size
        }
        break
      }
    }
    if (off < 0) {
      const top = Atomics.load(this.header, A_TOP) >>> 0
      if (top + size > GPU_COMMAND_DATA_BYTES) {
        throw new RangeError(`shared arena exhausted: need ${size}B`)
      }
      off = top
      Atomics.store(this.header, A_TOP, top + size)
    }
    this.pend.set([seq | 0, off | 0, size | 0], pCnt * 3)
    Atomics.store(this.header, A_PEND, pCnt + 1)
    return { offset: off, length: size }
  }

  get arenaTop(): number {
    return Atomics.load(this.header, A_TOP) >>> 0
  }

  get arenaFreeBlockCount(): number {
    return Atomics.load(this.header, A_FREE)
  }

  get arenaPendingCount(): number {
    return Atomics.load(this.header, A_PEND)
  }

  allocSharedBytes(bytes: Uint8Array): { offset: number; length: number } {
    const sz = bytes.byteLength
    if (sz === 0) {
      return { offset: 0, length: 0 }
    }
    for (;;) {
      const top = Atomics.load(this.header, HEAP_TOP) >>> 0
      const off = align4(top)
      if (off + sz > HEAP_BYTES) {
        throw new RangeError("D3D9 shared heap exhausted")
      }
      if (
        Atomics.compareExchange(this.header, HEAP_TOP, top, off + sz) === top
      ) {
        this.heap.set(bytes, off)
        return { offset: off, length: sz }
      }
    }
  }

  readSharedString(off: number, len: number): string {
    if (len === 0) {
      return ""
    }
    if (!Number.isInteger(off) || off < 0 || off + len > HEAP_BYTES) {
      throw new RangeError("shared heap read OOB")
    }
    return dec.decode(this.heap.slice(off, off + len))
  }

  private findShaderSlot(sc: number, h: number, key: string) {
    for (let s = 0; s < SH_CAP; s += 1) {
      const b = s * SH_STRIDE
      if (
        Atomics.load(this.shReg, b) === 1 &&
        Atomics.load(this.shReg, b + 1) === sc &&
        Atomics.load(this.shReg, b + 2) === h
      ) {
        const kp = Atomics.load(this.shReg, b + 3) >>> 0
        const kl = Atomics.load(this.shReg, b + 4) >>> 0
        if (this.readSharedString(kp, kl) === key) {
          return {
            keyPtr: kp,
            keyLen: kl,
            sourcePtr: Atomics.load(this.shReg, b + 5) >>> 0,
            sourceLen: Atomics.load(this.shReg, b + 6) >>> 0,
          }
        }
      }
    }
    return null
  }

  registerShaderSource(
    stage: "vertex" | "pixel",
    key: string,
    src: D3D9ShaderStageSource
  ) {
    const sc = stage === "vertex" ? 1 : 2
    const hash = fnv1a(key)
    const ex = this.findShaderSlot(sc, hash, key)
    if (ex) {
      return ex
    }
    let base = -1
    for (let s = 0; s < SH_CAP; s += 1) {
      const c = s * SH_STRIDE
      if (
        Atomics.load(this.shReg, c) === 0 &&
        Atomics.compareExchange(this.shReg, c, 0, 2) === 0
      ) {
        base = c
        break
      }
    }
    if (base < 0) {
      throw new RangeError("shared shader registry exhausted")
    }
    try {
      const k = this.allocSharedBytes(enc.encode(key))
      const s = this.allocSharedBytes(enc.encode(JSON.stringify(src)))
      this.shReg.set(
        [sc, hash, k.offset | 0, k.length | 0, s.offset | 0, s.length | 0],
        base + 1
      )
      Atomics.store(this.shReg, base, 1)
      Atomics.add(this.header, SH_CNT, 1)
      return {
        keyPtr: k.offset,
        keyLen: k.length,
        sourcePtr: s.offset,
        sourceLen: s.length,
      }
    } catch (error) {
      Atomics.store(this.shReg, base, 0)
      throw error
    }
  }

  findShaderSource(
    stage: "vertex" | "pixel",
    key: string
  ): D3D9ShaderStageSource | null {
    const e = this.findShaderSlot(stage === "vertex" ? 1 : 2, fnv1a(key), key)
    if (!e || e.sourceLen === 0) {
      return null
    }
    try {
      const parsed: unknown = JSON.parse(
        this.readSharedString(e.sourcePtr, e.sourceLen)
      )
      return isStageSrc(parsed) ? parsed : null
    } catch {
      return null
    }
  }

  get shaderRegistryCount(): number {
    return Atomics.load(this.header, SH_CNT)
  }

  allocDeviceState(dh: number): number {
    const base = DS_OFF / 4
    for (let s = 0; s < DS_CAP; s += 1) {
      const ow = base + s * DS_WORDS
      const cur = Atomics.load(this.i32, ow) >>> 0
      if (cur === dh >>> 0) {
        return s
      }
      if (cur === 0 && Atomics.compareExchange(this.i32, ow, 0, -1) === 0) {
        this.i32.fill(0, ow, ow + DS_WORDS)
        Atomics.store(this.i32, ow, dh | 0)
        return s
      }
    }
    return -1
  }

  findDeviceState(dh: number): number {
    const base = DS_OFF / 4
    for (let s = 0; s < DS_CAP; s += 1) {
      if (Atomics.load(this.i32, base + s * DS_WORDS) >>> 0 === dh >>> 0) {
        return s
      }
    }
    return -1
  }

  freeDeviceState(dh: number): void {
    const s = this.findDeviceState(dh)
    if (s >= 0) {
      Atomics.store(this.i32, DS_OFF / 4 + s * DS_WORDS, 0)
    }
  }

  withDeviceState(dh: number, fn: (v: Int32Array) => void): boolean {
    const s = this.findDeviceState(dh)
    if (s < 0) {
      return false
    }
    const base = DS_OFF / 4 + s * DS_WORDS
    const lw = base + D3D9_DS.lock
    while (Atomics.compareExchange(this.i32, lw, 0, 1) !== 0) {
      try {
        Atomics.wait(this.i32, lw, 1, 1)
      } catch {
        Atomics.load(this.i32, lw)
      }
    }
    try {
      fn(this.i32.subarray(base, base + DS_WORDS))
    } finally {
      Atomics.store(this.i32, lw, 0)
      Atomics.notify(this.i32, lw)
    }
    return true
  }

  registerTextureSurface(th: number, lvl: number, ptr: number): void {
    let free = -1
    for (let s = 0; s < SM_CAP; s += 1) {
      const b = s * SM_STRIDE
      if (Atomics.load(this.surfMap, b) !== 1) {
        if (free < 0) {
          free = b
        }
        continue
      }
      if (
        this.surfMap[b + 1] >>> 0 === th >>> 0 &&
        (this.surfMap[b + 2] | 0) === (lvl | 0)
      ) {
        this.surfMap[b + 3] = ptr | 0
        return
      }
    }
    if (free < 0) {
      throw new RangeError("shared texture surface table exhausted")
    }
    this.surfMap.set([th | 0, lvl | 0, ptr | 0], free + 1)
    Atomics.store(this.surfMap, free, 1)
  }

  lookupTextureSurface(th: number, lvl: number): number | null {
    for (let s = 0; s < SM_CAP; s += 1) {
      const b = s * SM_STRIDE
      if (
        Atomics.load(this.surfMap, b) === 1 &&
        this.surfMap[b + 1] >>> 0 === th >>> 0 &&
        (this.surfMap[b + 2] | 0) === (lvl | 0)
      ) {
        return this.surfMap[b + 3] >>> 0
      }
    }
    return null
  }

  clearTextureSurfaces(th: number): void {
    for (let s = 0; s < SM_CAP; s += 1) {
      const b = s * SM_STRIDE
      if (
        Atomics.load(this.surfMap, b) === 1 &&
        this.surfMap[b + 1] >>> 0 === th >>> 0
      ) {
        Atomics.store(this.surfMap, b, 0)
      }
    }
  }
}
