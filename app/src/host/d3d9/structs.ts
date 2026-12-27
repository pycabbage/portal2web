import type { WasmMemory } from "../sdl/memory.ts"

export const D3DPRESENT_PARAMETERS_BYTES = 56
export const D3DCAPS9_BYTES = 300
export const D3DADAPTER_IDENTIFIER9_BYTES = 1580
export const D3DVIEWPORT9_BYTES = 24
export const D3DVERTEXELEMENT9_BYTES = 8
export const D3DSURFACE_DESC_BYTES = 32
export const D3DLOCKED_RECT_BYTES = 8

const enc = new TextEncoder()

function bufView(sz: number): [Uint8Array, DataView] {
  const b = new Uint8Array(sz)
  return [b, new DataView(b.buffer)]
}

function rdView(mem: WasmMemory, ptr: number, sz: number): DataView {
  return new DataView(
    (ptr === 0 ? new Uint8Array(sz) : mem.readBytes(ptr, sz)).buffer
  )
}

function rdU32s(mem: WasmMemory, ptr: number, n: number): Array<number> {
  const v = rdView(mem, ptr, n * 4)
  const out: Array<number> = []
  for (let i = 0; i < n; i += 1) {
    out.push(v.getUint32(i * 4, true))
  }
  return out
}

export function writeU32s(
  mem: WasmMemory,
  ptr: number,
  vals: ReadonlyArray<number>
): void {
  if (ptr === 0) {
    return
  }
  const [b, v] = bufView(vals.length * 4)
  for (let i = 0; i < vals.length; i += 1) {
    v.setUint32(i * 4, (vals[i] ?? 0) >>> 0, true)
  }
  mem.writeBytes(ptr, b)
}

export interface D3DPresentParameters {
  readonly backBufferWidth: number
  readonly backBufferHeight: number
  readonly backBufferFormat: number
  readonly backBufferCount: number
  readonly multiSampleType: number
  readonly multiSampleQuality: number
  readonly swapEffect: number
  readonly hDeviceWindow: number
  readonly windowed: number
  readonly enableAutoDepthStencil: number
  readonly autoDepthStencilFormat: number
  readonly flags: number
  readonly fullScreenRefreshRateInHz: number
  readonly presentationInterval: number
}

export const DEFAULT_PRESENT_PARAMETERS: D3DPresentParameters = {
  backBufferWidth: 640,
  backBufferHeight: 480,
  backBufferFormat: 21,
  backBufferCount: 1,
  multiSampleType: 0,
  multiSampleQuality: 0,
  swapEffect: 1,
  hDeviceWindow: 0,
  windowed: 1,
  enableAutoDepthStencil: 0,
  autoDepthStencilFormat: 0,
  flags: 0,
  fullScreenRefreshRateInHz: 0,
  presentationInterval: 0,
}

export function readPresentParameters(
  mem: WasmMemory,
  ptr: number
): D3DPresentParameters {
  const u = rdU32s(mem, ptr, 14)
  return {
    backBufferWidth: u[0] ?? 0,
    backBufferHeight: u[1] ?? 0,
    backBufferFormat: u[2] ?? 0,
    backBufferCount: u[3] ?? 0,
    multiSampleType: u[4] ?? 0,
    multiSampleQuality: u[5] ?? 0,
    swapEffect: u[6] ?? 0,
    hDeviceWindow: u[7] ?? 0,
    windowed: u[8] ?? 0,
    enableAutoDepthStencil: u[9] ?? 0,
    autoDepthStencilFormat: u[10] ?? 0,
    flags: u[11] ?? 0,
    fullScreenRefreshRateInHz: u[12] ?? 0,
    presentationInterval: u[13] ?? 0,
  }
}

export function writePresentParameters(
  mem: WasmMemory,
  ptr: number,
  p: D3DPresentParameters
): void {
  writeU32s(mem, ptr, [
    p.backBufferWidth,
    p.backBufferHeight,
    p.backBufferFormat,
    p.backBufferCount,
    p.multiSampleType,
    p.multiSampleQuality,
    p.swapEffect,
    p.hDeviceWindow,
    p.windowed,
    p.enableAutoDepthStencil,
    p.autoDepthStencilFormat,
    p.flags,
    p.fullScreenRefreshRateInHz,
    p.presentationInterval,
  ])
}

export const D3DCAPS9_OFFSETS = {
  maxTextureWidth: 0x58,
  maxAnisotropy: 0x6c,
  maxStreams: 0xbc,
  vertexShaderVersion: 0xc4,
  maxVertexShaderConst: 0xc8,
  pixelShaderVersion: 0xcc,
  numSimultaneousRTs: 0xf0,
  ps20Caps: 0x1_08,
  miscCaps: 0x1_28,
} as const

const CAPS_U32 =
  "0:1 14:80000005 1c:1 20:43 24:8101 28:ff 2c:fff 30:fff 34:ff 38:7 " +
  "3c:55 40:1503 44:3 48:3 4c:1f 50:f 54:1 58:2000 5c:2000 60:800 " +
  "64:2000 68:2000 6c:10 88:ff 90:f 94:10 98:10 9c:17 a0:8 a4:8 a8:4 " +
  "ac:ff b4:ffffff b8:ffffff bc:8 c0:ff c4:fffe0300 c8:100 cc:ffff0300 " +
  "e8:1 f0:4 f4:3 f8:1 fc:18 100:20 104:4 108:1 10c:18 110:20 114:4 " +
  "118:200 11c:3 120:200 124:200"

export function writeCaps(mem: WasmMemory, ptr: number): void {
  if (ptr === 0) {
    return
  }
  const [b, v] = bufView(D3DCAPS9_BYTES)
  for (const tok of CAPS_U32.split(" ")) {
    const [o, val] = tok.split(":")
    v.setUint32(
      Number.parseInt(o ?? "0", 16),
      Number.parseInt(val ?? "0", 16) >>> 0,
      true
    )
  }
  for (const [o, val] of [
    [0x70, 1e9],
    [0xb0, 64],
    [0xd0, 1],
    [0xd8, 1],
  ] as const) {
    v.setFloat32(o, val, true)
  }
  mem.writeBytes(ptr, b)
}

export interface D3DAdapterIdentifier {
  readonly driver: string
  readonly deviceName: string
  readonly description: string
  readonly vendorId?: number
  readonly deviceId?: number
  readonly whqlLevel?: number
}

export const DEFAULT_ADAPTER_IDENTIFIER: D3DAdapterIdentifier = {
  driver: "portal2web",
  deviceName: "WebGPU D3D9 Shim",
  description: "Portal2Web WebGPU D3D9 COM shim",
  vendorId: 0x12_34,
  deviceId: 1,
  whqlLevel: 0,
}

export function writeAdapterIdentifier(
  mem: WasmMemory,
  ptr: number,
  info: D3DAdapterIdentifier = DEFAULT_ADAPTER_IDENTIFIER
): void {
  if (ptr === 0) {
    return
  }
  const [b, v] = bufView(D3DADAPTER_IDENTIFIER9_BYTES)
  const strs = [info.driver, info.deviceName, info.description]
  for (let i = 0; i < 3; i += 1) {
    const s = enc.encode(strs[i] ?? "")
    b.set(s.subarray(0, Math.min(s.byteLength, 511)), i * 512)
  }
  v.setUint32(0x6_00, 1, true)
  v.setUint32(0x6_08, info.vendorId ?? 0x12_34, true)
  v.setUint32(0x6_0c, info.deviceId ?? 1, true)
  v.setUint32(0x6_28, info.whqlLevel ?? 0, true)
  mem.writeBytes(ptr, b)
}

export interface D3DDisplayMode {
  readonly width: number
  readonly height: number
  readonly refreshRate: number
  readonly format: number
}

export function readDisplayMode(mem: WasmMemory, ptr: number): D3DDisplayMode {
  const [width = 0, height = 0, refreshRate = 0, format = 0] = rdU32s(
    mem,
    ptr,
    4
  )
  return { width, height, refreshRate, format }
}

export function writeDisplayMode(
  mem: WasmMemory,
  ptr: number,
  m: D3DDisplayMode
): void {
  writeU32s(mem, ptr, [m.width, m.height, m.refreshRate, m.format])
}

export interface D3DViewport9 {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly minZ: number
  readonly maxZ: number
}

export const DEFAULT_VIEWPORT: D3DViewport9 = {
  x: 0,
  y: 0,
  width: 640,
  height: 480,
  minZ: 0,
  maxZ: 1,
}

export function readViewport(mem: WasmMemory, ptr: number): D3DViewport9 {
  const v = rdView(mem, ptr, D3DVIEWPORT9_BYTES)
  return {
    x: v.getUint32(0, true),
    y: v.getUint32(4, true),
    width: v.getUint32(8, true),
    height: v.getUint32(12, true),
    minZ: v.getFloat32(16, true),
    maxZ: v.getFloat32(20, true),
  }
}

export function writeViewport(
  mem: WasmMemory,
  ptr: number,
  vp: D3DViewport9
): void {
  if (ptr === 0) {
    return
  }
  const [b, v] = bufView(D3DVIEWPORT9_BYTES)
  v.setUint32(0, vp.x >>> 0, true)
  v.setUint32(4, vp.y >>> 0, true)
  v.setUint32(8, vp.width >>> 0, true)
  v.setUint32(12, vp.height >>> 0, true)
  v.setFloat32(16, vp.minZ, true)
  v.setFloat32(20, vp.maxZ, true)
  mem.writeBytes(ptr, b)
}

export interface D3DVertexElement9 {
  readonly stream: number
  readonly offset: number
  readonly type: number
  readonly method: number
  readonly usage: number
  readonly usageIndex: number
}

export function readVertexElement9(
  mem: WasmMemory,
  ptr: number
): D3DVertexElement9 {
  const v = rdView(mem, ptr, D3DVERTEXELEMENT9_BYTES)
  return {
    stream: v.getUint16(0, true),
    offset: v.getUint16(2, true),
    type: v.getUint8(4),
    method: v.getUint8(5),
    usage: v.getUint8(6),
    usageIndex: v.getUint8(7),
  }
}

export function writeVertexElement9(
  mem: WasmMemory,
  ptr: number,
  el: D3DVertexElement9
): void {
  if (ptr === 0) {
    return
  }
  const [b, v] = bufView(D3DVERTEXELEMENT9_BYTES)
  v.setUint16(0, el.stream & 0xff_ff, true)
  v.setUint16(2, el.offset & 0xff_ff, true)
  v.setUint8(4, el.type & 0xff)
  v.setUint8(5, el.method & 0xff)
  v.setUint8(6, el.usage & 0xff)
  v.setUint8(7, el.usageIndex & 0xff)
  mem.writeBytes(ptr, b)
}

export function readVertexElements(
  mem: WasmMemory,
  ptr: number,
  max = 64
): Array<D3DVertexElement9> {
  const out: Array<D3DVertexElement9> = []
  for (let i = 0; i < max; i += 1) {
    const el = readVertexElement9(mem, ptr + i * 8)
    if (el.stream === 0xff || el.stream === 0xff_ff) {
      break
    }
    out.push(el)
  }
  return out
}

export function readSurfaceDesc(mem: WasmMemory, ptr: number) {
  const u = rdU32s(mem, ptr, 8)
  return {
    format: u[0] ?? 0,
    type: u[1] ?? 0,
    usage: u[2] ?? 0,
    pool: u[3] ?? 0,
    multiSampleType: u[4] ?? 0,
    multiSampleQuality: u[5] ?? 0,
    width: u[6] ?? 0,
    height: u[7] ?? 0,
  }
}

export function writeLockedRect(
  mem: WasmMemory,
  ptr: number,
  pitch: number,
  bits: number
): void {
  writeU32s(mem, ptr, [pitch | 0, bits >>> 0])
}

export function readLockedRect(mem: WasmMemory, ptr: number) {
  const v = rdView(mem, ptr, D3DLOCKED_RECT_BYTES)
  return { pitch: v.getInt32(0, true), bits: v.getUint32(4, true) }
}

export interface D3DRect {
  readonly x1: number
  readonly y1: number
  readonly x2: number
  readonly y2: number
}

export function readRect(mem: WasmMemory, ptr: number): D3DRect {
  const v = rdView(mem, ptr, 16)
  return {
    x1: v.getInt32(0, true),
    y1: v.getInt32(4, true),
    x2: v.getInt32(8, true),
    y2: v.getInt32(12, true),
  }
}

export function writeRect(mem: WasmMemory, ptr: number, r: D3DRect): void {
  writeU32s(mem, ptr, [r.x1 | 0, r.y1 | 0, r.x2 | 0, r.y2 | 0])
}
