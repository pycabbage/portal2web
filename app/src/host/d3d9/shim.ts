import {
  GPU_BUFFER_USAGE_COPY_DST,
  GPU_BUFFER_USAGE_COPY_SRC,
  GPU_BUFFER_USAGE_INDEX,
  GPU_BUFFER_USAGE_UNIFORM,
  GPU_BUFFER_USAGE_VERTEX,
  GPU_SPACE_ARENA,
  GPU_SPACE_WASM_MEMORY,
  GPU_TEXTURE_FORMAT_RGBA8_UNORM,
  GpuCommandRecorder,
  createGpuCommandBuffer,
} from "../../shared/gpu-command.ts"
import { encodeGpuDescriptor } from "../../shared/gpu-pipeline.ts"
import type {
  GpuDrawPrimitivesDesc,
  GpuSamplerDesc,
} from "../../shared/gpu-pipeline.ts"
import type { HostAllocator, WasmMemory } from "../sdl/memory.ts"
import {
  D3D9_MAX_BOOL_CONST,
  D3D9_MAX_INT_CONST,
  D3D9_MAX_PIXEL_SHADER_CONST,
  D3D9_MAX_TEXTURE_STAGES,
  D3D9_MAX_VERTEX_SHADER_CONST,
  D3DDECLTYPE_D3DCOLOR,
  D3DDECLTYPE_FLOAT1,
  D3DDECLTYPE_FLOAT2,
  D3DDECLTYPE_FLOAT3,
  D3DDECLTYPE_FLOAT4,
  D3DDECLTYPE_UNUSED,
  D3DERR_INVALIDCALL,
  D3DERR_MOREDATA,
  D3DERR_NOTAVAILABLE,
  D3DFMT_A8R8G8B8,
  D3DFMT_INDEX16,
  D3DFMT_INDEX32,
  D3DFMT_VERTEXDATA,
  D3DPOOL_DEFAULT,
  D3DPRIM_TRIANGLEFAN,
  D3DRTYPE_INDEXBUFFER,
  D3DRTYPE_PIXELSHADER,
  D3DRTYPE_SURFACE,
  D3DRTYPE_TEXTURE,
  D3DRTYPE_VERTEXBUFFER,
  D3DRTYPE_VERTEXDECLARATION,
  D3DRTYPE_VERTEXSHADER,
  D3DUSAGE_DEPTHSTENCIL,
  D3DUSAGE_RENDERTARGET,
  D3D_SDK_VERSION,
  E_NOINTERFACE,
  E_NOTIMPL,
  S_OK,
} from "./constants.ts"
import {
  formatInfo,
  gpuFormatCode,
  isDepthFormat,
  packD3DColorToGpuRgba,
  surfaceByteSize,
  surfacePitch,
  webgpuFormatOf,
} from "./formats.ts"
import { methodNameOf, slotOf } from "./interfaces.ts"
import type { D3D9InterfaceName } from "./interfaces.ts"
import {
  DEFAULT_D3D9_TRAMPOLINE_BASE,
  D3D9ObjectManager,
  asObjectRecord,
} from "./object-manager.ts"
import type {
  D3D9CreateObjectOptions,
  D3D9ObjectRecord,
  D3D9TrampolineResolver,
} from "./object-manager.ts"
import { GpuPayloadArena } from "./payload-arena.ts"
import { D3D9_DS } from "./shared.ts"
import type { D3D9HandleMetadata, D3D9SharedState } from "./shared.ts"
import {
  buildBindGroupRequests,
  buildPipelineDescriptor,
  buildSamplerDescriptor,
  indexCountFor,
  primitiveTopologyOf,
  vertexCountFor,
} from "./pipeline.ts"
import type { ConstantBufferHandles, VertexStreamState } from "./pipeline.ts"
import {
  D3D9ShaderLibrary,
  measureD3D9ShaderBytecode,
  shaderKeyOf,
} from "./shader.ts"
import type { D3D9ShaderStageSource } from "./shader.ts"
import type {
  D3DAdapterIdentifier,
  D3DDisplayMode,
  D3DPresentParameters,
  D3DRect,
  D3DVertexElement9,
  D3DViewport9,
} from "./structs.ts"
import {
  DEFAULT_ADAPTER_IDENTIFIER,
  DEFAULT_PRESENT_PARAMETERS,
  DEFAULT_VIEWPORT,
  readPresentParameters,
  readRect,
  readVertexElements,
  readViewport,
  writeAdapterIdentifier,
  writeCaps,
  writeDisplayMode,
  writeLockedRect,
  writePresentParameters,
  writeRect,
  writeU32s,
  writeVertexElement9,
  writeViewport,
} from "./structs.ts"

const f32 = new DataView(new ArrayBuffer(4))
const enc = new TextEncoder()
const CHUNK = 64 * 1024

function bitsF32(b: number): number {
  f32.setUint32(0, b >>> 0, true)
  return f32.getFloat32(0, true)
}

function f32Bits(v: number): number {
  f32.setFloat32(0, v, true)
  return f32.getUint32(0, true)
}

function isSab(buf: ArrayBufferLike): boolean {
  return (
    typeof SharedArrayBuffer !== "undefined" &&
    Object.getPrototypeOf(buf) === SharedArrayBuffer.prototype
  )
}

function parseKv(spec: string): Record<number, number> {
  const out: Record<number, number> = {}
  for (const t of spec.split(" ")) {
    const [k, v] = t.split(":")
    out[Number(k)] = Number(v)
  }
  return out
}

const DEF_SAMP = parseKv("1:1 2:1 3:1 5:1 6:1 7:1 10:1")
const DEF_RS = parseKv(
  "7:1 8:3 14:1 19:2 20:1 22:3 23:4 25:8 58:255 59:255 " +
    "161:1 168:15 171:1 193:4294967295 207:2 208:1 209:1"
)
const NOOP_OK = new Set(
  (
    "TestCooperativeLevel EvictManagedResources SetCursorProperties " +
    "SetCursorPosition ShowCursor SetDialogBoxMode SetGammaRamp GetGammaRamp " +
    "SetTransform GetTransform MultiplyTransform SetMaterial GetMaterial " +
    "SetLight GetLight LightEnable GetLightEnable SetClipPlane GetClipPlane " +
    "SetClipStatus GetClipStatus SetTextureStageState GetTextureStageState " +
    "SetPaletteEntries GetPaletteEntries SetCurrentTexturePalette " +
    "GetCurrentTexturePalette SetSoftwareVertexProcessing " +
    "GetSoftwareVertexProcessing SetNPatchMode GetNPatchMode " +
    "SetStreamSourceFreq BeginScene EndScene DrawRectPatch DrawTriPatch"
  ).split(" ")
)
const STUB_OUT: Record<string, readonly [number, number]> = {
  CreateCubeTexture: [D3DERR_NOTAVAILABLE, 5],
  CreateVolumeTexture: [D3DERR_NOTAVAILABLE, 7],
  CreateStateBlock: [E_NOTIMPL, 1],
  EndStateBlock: [E_NOTIMPL, 0],
}
const FVF_TEX: ReadonlyArray<readonly [number, number]> = [
  [D3DDECLTYPE_FLOAT2, 8],
  [D3DDECLTYPE_FLOAT3, 12],
  [D3DDECLTYPE_FLOAT4, 16],
  [D3DDECLTYPE_FLOAT1, 4],
]

function fvfElements(fvf: number): Array<D3DVertexElement9> {
  const out: Array<D3DVertexElement9> = []
  let offset = 0
  function push(u: number, ui: number, type: number, sz: number): void {
    out.push({ stream: 0, offset, type, method: 0, usage: u, usageIndex: ui })
    offset += sz
  }
  const pos = fvf & 0x0e
  if (pos === 2 || pos === 4) {
    push(
      0,
      0,
      pos === 2 ? D3DDECLTYPE_FLOAT3 : D3DDECLTYPE_FLOAT4,
      pos === 2 ? 12 : 16
    )
  }
  for (const [m, u, ui, t, sz] of [
    [0x10, 3, 0, D3DDECLTYPE_FLOAT3, 12],
    [0x20, 4, 0, D3DDECLTYPE_FLOAT1, 4],
    [0x40, 10, 0, D3DDECLTYPE_D3DCOLOR, 4],
    [0x80, 10, 1, D3DDECLTYPE_D3DCOLOR, 4],
  ] as const) {
    if (fvf & m) {
      push(u, ui, t, sz)
    }
  }
  const tc = (fvf >>> 8) & 0xf
  for (let i = 0; i < tc; i += 1) {
    const [t, sz] = FVF_TEX[(fvf >>> (16 + i * 2)) & 3] ?? FVF_TEX[0]
    push(5, i, t, sz)
  }
  return out
}

export type D3D9Import = (...args: Array<number>) => number | void

export interface D3D9StubRecord {
  readonly interfaceName: string
  readonly methodName: string
  readonly slot: number
  readonly reason: string
  count: number
}

export interface D3D9ShimOptions {
  readonly memory: WasmMemory
  readonly allocator: HostAllocator
  readonly gpuCommands?: SharedArrayBuffer
  readonly shaderLibrary?: D3D9ShaderLibrary
  readonly sharedState?: D3D9SharedState
  readonly resolveTrampoline?: D3D9TrampolineResolver
  readonly adapterIdentifier?: D3DAdapterIdentifier
  readonly width?: number
  readonly height?: number
  readonly refreshRate?: number
  readonly onStub?: (record: D3D9StubRecord) => void
  readonly onLog?: (message: string) => void
}

interface ResFields {
  readonly devicePtr: number
  readonly resourceType: number
}

interface LockRegion {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly pitch: number
}

interface SurfaceData extends ResFields {
  width: number
  height: number
  format: number
  usage: number
  pool: number
  textureHandle: number
  readonly level: number
  readonly ownTexture: boolean
  readonly isBackBuffer: boolean
  containerPtr: number
  shadow: number
  readonly shadowSize: number
  lock: LockRegion | null
}

interface TextureData extends ResFields {
  readonly width: number
  readonly height: number
  readonly levels: number
  readonly format: number
  readonly usage: number
  readonly pool: number
  readonly surfaces: Map<number, number>
}

interface BufferData extends ResFields {
  readonly size: number
  readonly usage: number
  readonly pool: number
  readonly shadow: number
  readonly fvf: number
  readonly format: number
  readonly indexFormat: "uint16" | "uint32"
  readonly bytesPerIndex: number
  lock: { readonly offset: number; readonly size: number } | null
}

interface ShaderData extends ResFields {
  readonly stage: "vertex" | "pixel"
  readonly key: string
  readonly bytecode: Uint8Array
  source: D3D9ShaderStageSource | null
  moduleRecorded: boolean
}

interface VDeclData extends ResFields {
  readonly elements: ReadonlyArray<D3DVertexElement9>
}

interface QueryData extends ResFields {
  readonly queryType: number
}

interface SwapData {
  readonly devicePtr: number
}

interface DeviceMeta {
  readonly deviceHandle: number
  readonly d3d9Ptr: number
  readonly creationParams: readonly [number, number, number, number]
  present: D3DPresentParameters
  swapChainPtr: number
  backBufferPtr: number
  frameId: number
  readonly constantBuffers: ConstantBufferHandles
  readonly constantBufferSizes: ConstantBufferHandles
  readonly dummyTextureHandle: number
}

interface DeviceData {
  ptr: number
  readonly meta: DeviceMeta
  renderStates: Map<number, number>
  samplerStates: Map<number, Map<number, number>>
  textures: Array<number>
  streams: Map<number, VertexStreamState>
  indices: number
  indicesBaseVertex: number
  vertexShader: number
  pixelShader: number
  vertexDeclaration: number
  fvf: number
  viewport: D3DViewport9
  scissorRect: D3DRect
  renderTargets: Map<number, number>
  depthStencil: number
  readonly shadows: {
    readonly vsFloat: Float32Array
    readonly psFloat: Float32Array
    readonly vsBool: Uint32Array
    readonly psBool: Uint32Array
    readonly vsInt: Int32Array
    readonly psInt: Int32Array
  }
  readonly samplerCache: Map<string, number>
  readonly pipelineCache: Map<string, number>
  readonly bindGroupCache: Map<string, number>
  readonly owned: Set<number>
  upVb: number
  upVbSz: number
  upIb: number
  upIbSz: number
}

interface SharedPayload {
  devicePtr?: number
  resourceType?: number
  device?: DeviceMeta
  surface?: SurfaceData
  texture?: Omit<TextureData, "surfaces">
  buffer?: BufferData
  shader?: {
    stage: "vertex" | "pixel"
    key: string
    bytecode: Array<number>
    moduleRecorded: boolean
    source?: D3D9ShaderStageSource | null
  }
  decl?: ReadonlyArray<D3DVertexElement9>
  query?: QueryData
}

function isPayload(v: unknown): v is SharedPayload {
  return typeof v === "object" && v !== null
}

function parsePayload(raw: string): SharedPayload | null {
  if (!raw) {
    return {}
  }
  try {
    const v: unknown = JSON.parse(raw)
    return isPayload(v) ? v : null
  } catch {
    return null
  }
}

export class D3D9Shim {
  readonly memory: WasmMemory
  readonly allocator: HostAllocator
  readonly gpuCommands: SharedArrayBuffer
  readonly recorder: GpuCommandRecorder
  readonly arena: GpuPayloadArena
  readonly om: D3D9ObjectManager
  readonly sharedState?: D3D9SharedState
  readonly shaderLibrary: D3D9ShaderLibrary
  readonly width: number
  readonly height: number
  readonly refreshRate: number
  readonly adapterIdentifier: D3DAdapterIdentifier
  readonly imports: {
    Direct3DCreate9: (sdkVersion?: number) => number
    __d3d9_com_dispatch: (esp: number, slot: number) => number
    __d3d9_com_thiscall: (thisPtr: number, esp: number, slot: number) => number
  }
  private readonly devices = new Map<number, DeviceData>()
  private readonly stubMap = new Map<string, D3D9StubRecord>()
  private readonly onStub?: (record: D3D9StubRecord) => void
  private readonly onLog?: (message: string) => void
  private readonly adapterMode: D3DDisplayMode

  constructor(opts: D3D9ShimOptions) {
    this.memory = opts.memory
    this.allocator = opts.allocator
    this.gpuCommands = opts.gpuCommands ?? createGpuCommandBuffer()
    this.sharedState = opts.sharedState
    this.recorder = new GpuCommandRecorder(this.gpuCommands)
    this.arena = new GpuPayloadArena(this.recorder, this.sharedState)
    this.om = new D3D9ObjectManager({
      memory: this.memory,
      allocator: this.allocator,
      resolveTrampoline: opts.resolveTrampoline,
      sharedState: this.sharedState,
      adoptObject: this.sharedState
        ? (name, md, ptr) => this.adoptObject(name, md, ptr)
        : undefined,
    })
    this.shaderLibrary = opts.shaderLibrary ?? new D3D9ShaderLibrary()
    this.width = Math.max(1, opts.width ?? 640)
    this.height = Math.max(1, opts.height ?? 480)
    this.refreshRate = opts.refreshRate ?? 60
    this.adapterIdentifier =
      opts.adapterIdentifier ?? DEFAULT_ADAPTER_IDENTIFIER
    this.onStub = opts.onStub
    this.onLog = opts.onLog
    this.adapterMode = {
      width: this.width,
      height: this.height,
      refreshRate: this.refreshRate,
      format: D3DFMT_A8R8G8B8,
    }
    this.imports = {
      Direct3DCreate9: (v = D3D_SDK_VERSION) => this.direct3DCreate9(v),
      __d3d9_com_dispatch: (esp, slot) => this.dispatchEsp(esp, slot),
      __d3d9_com_thiscall: (t, esp, slot) =>
        this.dispatchThiscallEsp(t, esp, slot),
    }
  }

  toCdeclHostImports(): Readonly<Record<string, (esp: number) => number>> {
    return {
      Direct3DCreate9: (esp: number) =>
        this.direct3DCreate9(this.memory.u32(((esp >>> 0) + 4) >>> 0)),
      __p2w_external_call: (esp: number) => this.dispatchExternalEsp(esp),
    }
  }

  stubRecords(): ReadonlyArray<D3D9StubRecord> {
    return [...this.stubMap.values()]
  }

  stubCallCount(): number {
    let n = 0
    for (const r of this.stubMap.values()) {
      n += r.count
    }
    return n
  }

  private stub(
    iface: string,
    slot: number,
    method: string,
    reason: string,
    hr = E_NOTIMPL
  ): number {
    const key = `${iface}.${method}`
    const ex = this.stubMap.get(key)
    if (ex) {
      ex.count += 1
    } else {
      const rec = {
        interfaceName: iface,
        methodName: method,
        slot,
        reason,
        count: 1,
      }
      this.stubMap.set(key, rec)
      this.onStub?.(rec)
      this.onLog?.(`d3d9 stub ${key}#${slot}: ${reason}`)
    }
    return hr
  }

  private dStub(slot: number, m: string, r: string, hr = S_OK): number {
    return this.stub("IDirect3DDevice9", slot, m, r, hr)
  }

  private word(addr: number): number {
    const p = addr >>> 0
    return p + 4 <= this.memory.byteLength ? this.memory.u32(p) : 0
  }

  private readArgs(base: number, n: number): Array<number> {
    const out: Array<number> = []
    for (let i = 0; i < n; i += 1) {
      out.push(this.word((base + i * 4) >>> 0))
    }
    return out
  }

  private outPtr(out: number, ptr: number, addRef = true): number {
    if (out !== 0) {
      this.memory.setU32(out, ptr)
      if (addRef && ptr !== 0) {
        this.om.addRef(ptr)
      }
    }
    return S_OK
  }

  private setU32(out: number, val: number): number {
    if (out !== 0) {
      this.memory.setU32(out, val)
    }
    return S_OK
  }

  private reqPtr(ptr: number, fn: () => void): number {
    if (ptr === 0) {
      return D3DERR_INVALIDCALL
    }
    fn()
    return S_OK
  }

  direct3DCreate9(sdkVersion: number = D3D_SDK_VERSION): number {
    return this.recorder.withProducerLock(() =>
      sdkVersion === D3D_SDK_VERSION
        ? this.createTracked("IDirect3D9", {}).ptr
        : 0
    )
  }

  invokeCom(thisPtr: number, slot: number, ...args: Array<number>): number {
    return this.recorder.withProducerLock(() => {
      const r = this.om.lookup(thisPtr)
      return r
        ? this.dispatchLocked(r.interfaceName, slot, thisPtr, args)
        : E_NOINTERFACE
    })
  }

  invokeMethod(
    iface: D3D9InterfaceName,
    thisPtr: number,
    method: string,
    ...args: Array<number>
  ): number {
    const slot = slotOf(iface, method)
    if (slot < 0) {
      throw new Error(`unknown method ${iface}::${method}`)
    }
    return this.recorder.withProducerLock(() =>
      this.dispatchLocked(iface, slot, thisPtr, args)
    )
  }

  dispatchEsp(esp: number, slot: number, n = 16): number {
    return this.recorder.withProducerLock(() => {
      const p = this.memory.u32(esp + 4)
      const r = this.om.lookup(p)
      return r
        ? this.dispatchLocked(
            r.interfaceName,
            slot,
            p,
            this.readArgs(esp + 8, n)
          )
        : E_NOINTERFACE
    })
  }

  dispatchExternalEsp(esp: number, n = 16): number {
    return this.recorder.withProducerLock(() => {
      const sp = esp >>> 0
      const target = this.word((sp + 4) >>> 0) >>> 0
      const thisPtr = this.word((sp + 8) >>> 0) >>> 0
      const rec = this.om.lookup(thisPtr)
      if (!rec) {
        return E_NOINTERFACE
      }
      const res = this.om.resolveTrampolineSlot(target, rec.interfaceName)
      if (!res || res.interfaceName !== rec.interfaceName) {
        return this.stub(
          rec.interfaceName,
          -1,
          `external_target_0x${target.toString(16)}`,
          "unknown external target"
        )
      }
      return this.dispatchLocked(
        rec.interfaceName,
        res.slot,
        thisPtr,
        this.readArgs((sp + 12) >>> 0, n)
      )
    })
  }

  dispatchThiscallEsp(
    thisPtr: number,
    esp: number,
    slot: number,
    n = 16
  ): number {
    return this.recorder.withProducerLock(() => {
      const r = this.om.lookup(thisPtr)
      return r
        ? this.dispatchLocked(
            r.interfaceName,
            slot,
            thisPtr,
            this.readArgs(esp + 4, n)
          )
        : E_NOINTERFACE
    })
  }

  private dispatchLocked(
    iface: D3D9InterfaceName,
    slot: number,
    thisPtr: number,
    args: ReadonlyArray<number>
  ): number {
    const method = methodNameOf(iface, slot)
    const rec = this.om.lookup(thisPtr)
    if (!rec || rec.interfaceName !== iface) {
      return E_NOINTERFACE
    }
    if (!method) {
      return this.stub(iface, slot, `slot_${slot}`, "vtable slot OOB")
    }
    function arg(i: number): number {
      return args[i] ?? 0
    }
    if (method === "QueryInterface") {
      const ppv = args.length === 1 ? arg(0) : arg(1)
      return ppv === 0 ? D3DERR_INVALIDCALL : this.outPtr(ppv, thisPtr)
    }
    if (method === "AddRef") {
      return this.om.addRef(thisPtr)
    }
    if (method === "Release") {
      return this.releaseObj(thisPtr)
    }
    switch (iface) {
      case "IDirect3D9":
        return this.dispatchD3D9(rec, slot, method, arg)
      case "IDirect3DDevice9":
        return this.dispatchDevice9(rec, slot, method, arg)
      case "IDirect3DSwapChain9":
        return this.dispatchSwapChain(
          asObjectRecord<SwapData>(rec),
          slot,
          method,
          arg
        )
      case "IDirect3DTexture9":
        return this.dispatchTexture(
          asObjectRecord<TextureData>(rec),
          slot,
          method,
          arg
        )
      case "IDirect3DSurface9":
        return this.dispatchSurface(
          asObjectRecord<SurfaceData>(rec),
          slot,
          method,
          arg
        )
      case "IDirect3DVertexBuffer9":
      case "IDirect3DIndexBuffer9":
        return this.dispatchBuffer(
          asObjectRecord<BufferData>(rec),
          slot,
          method,
          arg,
          iface === "IDirect3DIndexBuffer9"
        )
      case "IDirect3DVertexShader9":
      case "IDirect3DPixelShader9":
        return this.dispatchShader(
          asObjectRecord<ShaderData>(rec),
          slot,
          method,
          arg
        )
      case "IDirect3DVertexDeclaration9":
        return this.dispatchDecl(
          asObjectRecord<VDeclData>(rec),
          slot,
          method,
          arg
        )
      case "IDirect3DQuery9":
        return this.dispatchQuery(
          asObjectRecord<QueryData>(rec),
          slot,
          method,
          arg
        )
      default:
        return (
          this.dispatchResource(rec, method, arg) ??
          this.stub(iface, slot, method, "unimplemented")
        )
    }
  }

  private releaseObj(ptr: number): number {
    const rec = this.om.lookup(ptr)
    if (!rec) {
      return 0
    }
    const dead = this.om.release(ptr)
    if (dead) {
      this.cleanupObj(dead)
      return 0
    }
    return rec.refCount
  }

  private releaseChild(ptr: number): void {
    const dead = ptr !== 0 ? this.om.release(ptr) : undefined
    if (dead) {
      this.cleanupObj(dead)
    }
  }

  private cleanupObj(rec: D3D9ObjectRecord): void {
    switch (rec.interfaceName) {
      case "IDirect3DDevice9": {
        const d = this.devices.get(rec.ptr)
        if (!d) {
          break
        }
        this.releaseChild(d.meta.swapChainPtr)
        for (const p of d.owned) {
          this.releaseChild(p)
        }
        d.owned.clear()
        this.sharedState?.freeDeviceState(d.meta.deviceHandle)
        const c = d.meta.constantBuffers
        for (const h of [
          d.upVb,
          d.upIb,
          c.vsFloat,
          c.vsBool,
          c.vsInt,
          c.psFloat,
          c.psBool,
          c.psInt,
          d.meta.dummyTextureHandle,
        ]) {
          if (h !== 0) {
            this.recorder.recordDestroyResource(h)
          }
        }
        this.devices.delete(rec.ptr)
        break
      }
      case "IDirect3DTexture9": {
        const d = asObjectRecord<TextureData>(rec).data
        for (const p of d.surfaces.values()) {
          this.releaseChild(p)
        }
        d.surfaces.clear()
        this.recorder.recordDestroyResource(rec.handle)
        this.sharedState?.clearTextureSurfaces(rec.handle)
        break
      }
      case "IDirect3DSurface9": {
        const s = asObjectRecord<SurfaceData>(rec).data
        if (s.ownTexture && s.textureHandle !== 0) {
          this.recorder.recordDestroyResource(s.textureHandle)
        }
        if (s.shadow !== 0) {
          this.allocator.free(s.shadow)
          s.shadow = 0
        }
        break
      }
      case "IDirect3DVertexBuffer9":
      case "IDirect3DIndexBuffer9":
        this.recorder.recordDestroyResource(rec.handle)
        this.allocator.free(asObjectRecord<BufferData>(rec).data.shadow)
        break
      case "IDirect3DVertexShader9":
      case "IDirect3DPixelShader9":
        this.recorder.recordDestroyResource(rec.handle)
        break
      default:
        break
    }
  }

  private dispatchResource(
    rec: D3D9ObjectRecord,
    method: string,
    arg: (i: number) => number
  ): number | undefined {
    const d = asObjectRecord<ResFields>(rec).data
    if (method === "GetDevice") {
      return this.outPtr(arg(0), d.devicePtr)
    }
    if (method === "GetType") {
      return d.resourceType
    }
    if (method === "GetPrivateData") {
      return D3DERR_NOTAVAILABLE
    }
    if (
      method === "SetPrivateData" ||
      method === "FreePrivateData" ||
      method === "SetPriority" ||
      method === "GetPriority" ||
      method === "PreLoad"
    ) {
      return S_OK
    }
    return undefined
  }

  private dispatchD3D9(
    rec: D3D9ObjectRecord,
    slot: number,
    method: string,
    arg: (i: number) => number
  ): number {
    switch (method) {
      case "RegisterSoftwareDevice":
        return this.stub(
          "IDirect3D9",
          slot,
          method,
          "software device unused",
          S_OK
        )
      case "GetAdapterCount":
      case "GetAdapterModeCount":
        return 1
      case "GetAdapterIdentifier":
        return this.reqPtr(arg(2), () =>
          writeAdapterIdentifier(this.memory, arg(2), this.adapterIdentifier)
        )
      case "EnumAdapterModes":
        return arg(2) !== 0
          ? D3DERR_INVALIDCALL
          : this.reqPtr(arg(3), () =>
              writeDisplayMode(this.memory, arg(3), this.adapterMode)
            )
      case "GetAdapterDisplayMode":
        return this.reqPtr(arg(1), () =>
          writeDisplayMode(this.memory, arg(1), this.adapterMode)
        )
      case "CheckDeviceType":
        return (arg(1) === 1 || arg(1) === 2) &&
          formatInfo(arg(2)) &&
          formatInfo(arg(3))
          ? S_OK
          : D3DERR_NOTAVAILABLE
      case "CheckDeviceFormat":
        return formatInfo(arg(5)) ? S_OK : D3DERR_NOTAVAILABLE
      case "CheckDeviceMultiSampleType":
        return arg(4) !== 0 ? D3DERR_NOTAVAILABLE : this.setU32(arg(5), 1)
      case "CheckDepthStencilMatch":
        return isDepthFormat(arg(4)) ? S_OK : D3DERR_NOTAVAILABLE
      case "CheckDeviceFormatConversion":
        return formatInfo(arg(2)) && formatInfo(arg(3))
          ? S_OK
          : D3DERR_NOTAVAILABLE
      case "GetDeviceCaps":
        return this.reqPtr(arg(2), () => writeCaps(this.memory, arg(2)))
      case "CreateDevice":
        return this.createDevice(rec, arg)
      default:
        return this.stub("IDirect3D9", slot, method, "not implemented")
    }
  }

  private createDevice(
    rec: D3D9ObjectRecord,
    arg: (i: number) => number
  ): number {
    const out = arg(5)
    if (out === 0) {
      return D3DERR_INVALIDCALL
    }
    if (arg(0) !== 0 || arg(1) < 1 || arg(1) > 3) {
      return D3DERR_NOTAVAILABLE
    }
    const raw =
      arg(4) !== 0
        ? readPresentParameters(this.memory, arg(4))
        : DEFAULT_PRESENT_PARAMETERS
    const [w, h] = [
      Math.max(1, raw.backBufferWidth || this.width),
      Math.max(1, raw.backBufferHeight || this.height),
    ]
    const present: D3DPresentParameters = {
      ...raw,
      backBufferWidth: w,
      backBufferHeight: h,
      backBufferFormat: raw.backBufferFormat || D3DFMT_A8R8G8B8,
      backBufferCount: Math.max(1, raw.backBufferCount || 1),
    }
    const handle = this.om.allocateGpuHandle()
    const ubo =
      GPU_BUFFER_USAGE_UNIFORM |
      GPU_BUFFER_USAGE_COPY_DST |
      GPU_BUFFER_USAGE_COPY_SRC
    const szs = [
      D3D9_MAX_VERTEX_SHADER_CONST * 16,
      D3D9_MAX_BOOL_CONST * 16,
      D3D9_MAX_INT_CONST * 16,
      D3D9_MAX_PIXEL_SHADER_CONST * 16,
      D3D9_MAX_BOOL_CONST * 16,
      D3D9_MAX_INT_CONST * 16,
    ] as const
    const hs = szs.map((sz) => {
      const bh = this.om.allocateGpuHandle()
      this.recorder.recordCreateBuffer(bh, sz, ubo)
      return bh
    })
    const cbs: ConstantBufferHandles = {
      vsFloat: hs[0] ?? 0,
      vsBool: hs[1] ?? 0,
      vsInt: hs[2] ?? 0,
      psFloat: hs[3] ?? 0,
      psBool: hs[4] ?? 0,
      psInt: hs[5] ?? 0,
    }
    const sizes: ConstantBufferHandles = {
      vsFloat: szs[0],
      vsBool: szs[1],
      vsInt: szs[2],
      psFloat: szs[3],
      psBool: szs[4],
      psInt: szs[5],
    }
    const dummy = this.om.allocateGpuHandle()
    this.recorder.recordCreateTexture(
      dummy,
      1,
      1,
      GPU_TEXTURE_FORMAT_RGBA8_UNORM,
      1
    )
    const wp = this.arena.write(new Uint8Array([0xff, 0xff, 0xff, 0xff]))
    this.recorder.recordWriteTexture(
      dummy,
      wp.offset,
      wp.length,
      0,
      0,
      1,
      1,
      GPU_SPACE_ARENA
    )
    const dev = this.makeDevice(0, {
      deviceHandle: handle,
      d3d9Ptr: rec.ptr,
      creationParams: [arg(0), arg(1), arg(2), arg(3)],
      present,
      swapChainPtr: 0,
      backBufferPtr: 0,
      frameId: 0,
      constantBuffers: cbs,
      constantBufferSizes: sizes,
      dummyTextureHandle: dummy,
    })
    if (this.sharedState) {
      this.sharedState.allocDeviceState(handle)
      this.publishViewport(dev)
    }
    const devRec = this.createTracked("IDirect3DDevice9", dev, { handle })
    dev.ptr = devRec.ptr
    this.devices.set(devRec.ptr, dev)
    const swap = this.createTracked<SwapData>("IDirect3DSwapChain9", {
      devicePtr: devRec.ptr,
    })
    dev.meta.swapChainPtr = swap.ptr
    dev.meta.backBufferPtr = this.createSurface(dev, {
      width: w,
      height: h,
      format: present.backBufferFormat,
      isBackBuffer: true,
      containerPtr: swap.ptr,
    }).ptr
    if (present.enableAutoDepthStencil) {
      const ds = this.createRenderable(
        dev,
        w,
        h,
        present.autoDepthStencilFormat,
        D3DUSAGE_DEPTHSTENCIL
      )
      if (ds) {
        dev.depthStencil = ds.ptr
        this.wShared(dev, D3D9_DS.depth, ds.ptr)
      }
    }
    this.syncMeta(devRec)
    return this.setU32(out, devRec.ptr)
  }

  private makeDevice(ptr: number, meta: DeviceMeta): DeviceData {
    const { backBufferWidth: w, backBufferHeight: h } = meta.present
    return {
      ptr,
      meta,
      renderStates: new Map(),
      samplerStates: new Map(),
      textures: new Array<number>(D3D9_MAX_TEXTURE_STAGES).fill(0),
      streams: new Map(),
      indices: 0,
      indicesBaseVertex: 0,
      vertexShader: 0,
      pixelShader: 0,
      vertexDeclaration: 0,
      fvf: 0,
      viewport: { ...DEFAULT_VIEWPORT, width: w, height: h },
      scissorRect: { x1: 0, y1: 0, x2: w, y2: h },
      renderTargets: new Map(),
      depthStencil: 0,
      shadows: {
        vsFloat: new Float32Array(D3D9_MAX_VERTEX_SHADER_CONST * 4),
        psFloat: new Float32Array(D3D9_MAX_PIXEL_SHADER_CONST * 4),
        vsBool: new Uint32Array(D3D9_MAX_BOOL_CONST * 4),
        psBool: new Uint32Array(D3D9_MAX_BOOL_CONST * 4),
        vsInt: new Int32Array(D3D9_MAX_INT_CONST * 4),
        psInt: new Int32Array(D3D9_MAX_INT_CONST * 4),
      },
      samplerCache: new Map(),
      pipelineCache: new Map(),
      bindGroupCache: new Map(),
      owned: new Set(),
      upVb: 0,
      upVbSz: 0,
      upIb: 0,
      upIbSz: 0,
    }
  }

  private createTracked<T>(
    iface: D3D9InterfaceName,
    data: T,
    opts?: D3D9CreateObjectOptions
  ): D3D9ObjectRecord<T> {
    const rec = this.om.createObject<T>(iface, data, opts)
    this.syncMeta(rec)
    return rec
  }

  private withShared(d: DeviceData, fn: (v: Int32Array) => void): void {
    if (this.sharedState && d.meta.deviceHandle !== 0) {
      this.sharedState.withDeviceState(d.meta.deviceHandle, fn)
    }
  }

  private wShared(d: DeviceData, off: number, val: number): void {
    this.withShared(d, (v) => {
      v[off] = val | 0
    })
  }

  private publishViewport(d: DeviceData, view?: Int32Array): void {
    function write(v: Int32Array): void {
      const { viewport: vp, scissorRect: sc } = d
      v.set(
        [
          f32Bits(vp.x),
          f32Bits(vp.y),
          f32Bits(vp.width),
          f32Bits(vp.height),
          f32Bits(vp.minZ),
          f32Bits(vp.maxZ),
        ],
        D3D9_DS.viewport
      )
      v.set([sc.x1, sc.y1, sc.x2, sc.y2], D3D9_DS.scissor)
    }
    if (view) {
      write(view)
    } else {
      this.withShared(d, write)
    }
  }

  private setIndexed(
    d: DeviceData,
    valOff: number,
    maskOff: number,
    idx: number,
    val: number
  ): void {
    this.withShared(d, (v) => {
      v[valOff + idx] = val | 0
      const mw = maskOff + (idx >>> 5)
      v[mw] = (v[mw] ?? 0) | (1 << (idx & 31))
    })
  }

  private hydrateDevice(d: DeviceData): void {
    this.withShared(d, (v) => {
      d.renderStates = new Map()
      for (let i = 0; i < 256; i += 1) {
        if ((v[D3D9_DS.renderMask + (i >>> 5)] ?? 0) & (1 << (i & 31))) {
          d.renderStates.set(i, v[D3D9_DS.renderStates + i] >>> 0)
        }
      }
      d.samplerStates = new Map()
      for (let st = 0; st < 16; st += 1) {
        let m: Map<number, number> | null = null
        for (let t = 0; t < 16; t += 1) {
          const i = st * 16 + t
          if ((v[D3D9_DS.samplerMask + (i >>> 5)] ?? 0) & (1 << (i & 31))) {
            m ??= new Map()
            m.set(t, v[D3D9_DS.samplers + i] >>> 0)
          }
        }
        if (m) {
          d.samplerStates.set(st, m)
        }
      }
      for (let s = 0; s < D3D9_MAX_TEXTURE_STAGES; s += 1) {
        d.textures[s] = v[D3D9_DS.textures + s] >>> 0
      }
      d.streams = new Map()
      for (let s = 0; s < 16; s += 1) {
        const b = D3D9_DS.streams + s * 4
        if (v[b] >>> 0 !== 0) {
          d.streams.set(s, {
            vbPtr: v[b] >>> 0,
            offset: v[b + 1] >>> 0,
            stride: v[b + 2] >>> 0,
          })
        }
      }
      d.indices = v[D3D9_DS.indices] >>> 0
      d.indicesBaseVertex = v[D3D9_DS.baseVertex] >>> 0
      d.vertexShader = v[D3D9_DS.vs] >>> 0
      d.pixelShader = v[D3D9_DS.ps] >>> 0
      d.vertexDeclaration = v[D3D9_DS.decl] >>> 0
      d.fvf = v[D3D9_DS.fvf] >>> 0
      const vp = D3D9_DS.viewport
      d.viewport = {
        x: bitsF32(v[vp] >>> 0),
        y: bitsF32(v[vp + 1] >>> 0),
        width: bitsF32(v[vp + 2] >>> 0),
        height: bitsF32(v[vp + 3] >>> 0),
        minZ: bitsF32(v[vp + 4] >>> 0),
        maxZ: bitsF32(v[vp + 5] >>> 0),
      }
      const sc = D3D9_DS.scissor
      d.scissorRect = {
        x1: v[sc] | 0,
        y1: v[sc + 1] | 0,
        x2: v[sc + 2] | 0,
        y2: v[sc + 3] | 0,
      }
      d.renderTargets.clear()
      for (let i = 0; i < 4; i += 1) {
        if (v[D3D9_DS.rt + i] >>> 0 !== 0) {
          d.renderTargets.set(i, v[D3D9_DS.rt + i] >>> 0)
        }
      }
      d.depthStencil = v[D3D9_DS.depth] >>> 0
      const sh = d.shadows
      for (const [buf, off, len] of [
        [sh.vsFloat.buffer, D3D9_DS.vsFloat, 1024],
        [sh.psFloat.buffer, D3D9_DS.psFloat, 896],
        [sh.vsBool.buffer, D3D9_DS.vsBool, 64],
        [sh.psBool.buffer, D3D9_DS.psBool, 64],
        [sh.vsInt.buffer, D3D9_DS.vsInt, 64],
        [sh.psInt.buffer, D3D9_DS.psInt, 64],
      ] as const) {
        new Int32Array(buf).set(v.subarray(off, off + len))
      }
    })
  }

  private syncMeta(rec: D3D9ObjectRecord): void {
    const shared = this.sharedState
    if (!shared || !shared.readHandle(rec.handle)) {
      return
    }
    let payload: SharedPayload = {}
    switch (rec.interfaceName) {
      case "IDirect3DDevice9":
        payload = { device: asObjectRecord<DeviceData>(rec).data.meta }
        break
      case "IDirect3DSwapChain9":
        payload = { devicePtr: asObjectRecord<SwapData>(rec).data.devicePtr }
        break
      case "IDirect3DSurface9":
        payload = { surface: asObjectRecord<SurfaceData>(rec).data }
        break
      case "IDirect3DTexture9": {
        const { surfaces, ...rest } = asObjectRecord<TextureData>(rec).data
        payload = { texture: rest }
        for (const [lvl, sp] of surfaces) {
          try {
            shared.registerTextureSurface(rec.handle, lvl, sp)
          } catch {
            // ignore
          }
        }
        break
      }
      case "IDirect3DVertexBuffer9":
      case "IDirect3DIndexBuffer9":
        payload = { buffer: asObjectRecord<BufferData>(rec).data }
        break
      case "IDirect3DVertexShader9":
      case "IDirect3DPixelShader9": {
        const s = asObjectRecord<ShaderData>(rec).data
        if (s.source) {
          try {
            shared.registerShaderSource(s.stage, s.key, s.source)
          } catch {
            // ignore
          }
        }
        payload = {
          devicePtr: s.devicePtr,
          resourceType: s.resourceType,
          shader: {
            stage: s.stage,
            key: s.key,
            bytecode: [...s.bytecode],
            moduleRecorded: s.moduleRecorded,
            source: s.source,
          },
        }
        break
      }
      case "IDirect3DVertexDeclaration9": {
        const d = asObjectRecord<VDeclData>(rec).data
        payload = {
          devicePtr: d.devicePtr,
          resourceType: d.resourceType,
          decl: d.elements,
        }
        break
      }
      case "IDirect3DQuery9":
        payload = { query: asObjectRecord<QueryData>(rec).data }
        break
      default:
        break
    }
    shared.updateHandle(rec.handle, {
      gpuHandle: rec.handle,
      wasmPtr: rec.ptr,
      payload: JSON.stringify(payload),
    })
  }

  private adoptObject(
    iface: D3D9InterfaceName,
    m: D3D9HandleMetadata,
    ptr: number
  ): object | undefined {
    const p = parsePayload(m.payload)
    if (!p) {
      return undefined
    }
    switch (iface) {
      case "IDirect3D9":
        return {}
      case "IDirect3DDevice9": {
        if (!p.device) {
          return undefined
        }
        const dev = this.makeDevice(ptr, p.device)
        this.devices.set(ptr, dev)
        return dev
      }
      case "IDirect3DSwapChain9":
        return { devicePtr: p.devicePtr ?? 0 } satisfies SwapData
      case "IDirect3DSurface9":
        return p.surface
      case "IDirect3DTexture9":
        return p.texture
          ? ({ ...p.texture, surfaces: new Map() } satisfies TextureData)
          : undefined
      case "IDirect3DVertexBuffer9":
      case "IDirect3DIndexBuffer9":
        return p.buffer
      case "IDirect3DVertexShader9":
      case "IDirect3DPixelShader9": {
        const sh = p.shader
        if (!sh) {
          return undefined
        }
        const bytecode = new Uint8Array(sh.bytecode)
        let source = sh.source ?? null
        if (source && sh.key) {
          this.regLocalShader(sh.stage, sh.key, source)
        } else if (sh.key) {
          source = this.resolveShader(sh.stage, sh.key, bytecode)
        }
        return {
          devicePtr: p.devicePtr ?? 0,
          resourceType: p.resourceType ?? 0,
          stage: sh.stage,
          key: sh.key,
          bytecode,
          source,
          moduleRecorded: sh.moduleRecorded,
        } satisfies ShaderData
      }
      case "IDirect3DVertexDeclaration9":
        return {
          devicePtr: p.devicePtr ?? 0,
          resourceType: p.resourceType ?? 0,
          elements: p.decl ?? [],
        } satisfies VDeclData
      case "IDirect3DQuery9":
        return p.query
      default:
        return {
          devicePtr: p.devicePtr ?? 0,
          resourceType: p.resourceType ?? 0,
        } satisfies ResFields
    }
  }

  private recordPresent(d: DeviceData): void {
    if (this.sharedState) {
      const id = this.sharedState.nextFrameId()
      d.meta.frameId = id
      this.sharedState.recordFramePresented(id)
      const devRec = this.om.lookupByHandle(d.meta.deviceHandle)
      if (devRec) {
        this.syncMeta(devRec)
      }
      this.recorder.recordPresent(id)
      return
    }
    d.meta.frameId = (d.meta.frameId + 1) >>> 0
    this.recorder.recordPresent(d.meta.frameId)
  }

  private deviceOf(rec: D3D9ObjectRecord): DeviceData {
    const ptr = asObjectRecord<ResFields>(rec).data.devicePtr
    let d = this.devices.get(ptr)
    if (!d && this.sharedState && ptr !== 0) {
      this.om.lookup(ptr)
      d = this.devices.get(ptr)
    }
    if (!d) {
      throw new Error(`object 0x${rec.ptr.toString(16)} has no live device`)
    }
    return d
  }

  private targetRef(ptr: number, skipBB: boolean) {
    const s = ptr !== 0 ? this.om.lookup<SurfaceData>(ptr)?.data : undefined
    return s && (!skipBB || !s.isBackBuffer) && s.textureHandle !== 0
      ? { handle: s.textureHandle, level: s.level, format: s.format }
      : null
  }

  private createRenderable(
    d: DeviceData,
    width: number,
    height: number,
    format: number,
    usage: number
  ): D3D9ObjectRecord<SurfaceData> | null {
    const code = gpuFormatCode(format)
    if (code === null) {
      return null
    }
    const textureHandle = this.om.allocateGpuHandle()
    this.recorder.recordCreateTexture(textureHandle, width, height, code, 1)
    return this.createSurface(d, {
      width,
      height,
      format,
      usage,
      textureHandle,
      ownTexture: true,
    })
  }

  private createSurface(
    d: DeviceData,
    init: {
      width: number
      height: number
      format: number
      usage?: number
      pool?: number
      textureHandle?: number
      level?: number
      ownTexture?: boolean
      isBackBuffer?: boolean
      containerPtr?: number
    }
  ): D3D9ObjectRecord<SurfaceData> {
    const rec = this.createTracked<SurfaceData>("IDirect3DSurface9", {
      devicePtr: d.ptr,
      resourceType: D3DRTYPE_SURFACE,
      width: init.width,
      height: init.height,
      format: init.format,
      usage: init.usage ?? 0,
      pool: init.pool ?? D3DPOOL_DEFAULT,
      textureHandle: init.textureHandle ?? 0,
      level: init.level ?? 0,
      ownTexture: init.ownTexture ?? false,
      isBackBuffer: init.isBackBuffer ?? false,
      containerPtr: init.containerPtr ?? d.ptr,
      shadow: 0,
      shadowSize: surfaceByteSize(init.format, init.width, init.height),
      lock: null,
    })
    d.owned.add(rec.ptr)
    return rec
  }

  private isValid(ptr: number, expected: D3D9InterfaceName): boolean {
    return ptr === 0 || this.om.lookup(ptr)?.interfaceName === expected
  }

  private bindObj(
    d: DeviceData,
    ptr: number,
    iface: D3D9InterfaceName,
    dsOff: number,
    set: (p: number) => void
  ): number {
    if (!this.isValid(ptr, iface)) {
      return D3DERR_INVALIDCALL
    }
    set(ptr)
    this.wShared(d, dsOff, ptr)
    return S_OK
  }

  private dispatchDevice9(
    rec: D3D9ObjectRecord,
    slot: number,
    method: string,
    arg: (i: number) => number
  ): number {
    const d = this.devices.get(rec.ptr)
    if (!d) {
      return D3DERR_INVALIDCALL
    }
    this.hydrateDevice(d)
    const core = this.dispatchResource(rec, method, arg)
    if (core !== undefined) {
      return core
    }
    if (NOOP_OK.has(method)) {
      return S_OK
    }
    const so = STUB_OUT[method]
    if (so) {
      this.setU32(arg(so[1]), 0)
      return this.dStub(slot, method, "unimplemented", so[0])
    }
    switch (method) {
      case "GetAvailableTextureMem":
        return 256 * 1024 * 1024
      case "GetNumberOfSwapChains":
        return 1
      case "GetDirect3D":
        return this.outPtr(arg(0), d.meta.d3d9Ptr)
      case "GetDeviceCaps":
        return this.reqPtr(arg(0), () => writeCaps(this.memory, arg(0)))
      case "GetDisplayMode":
        return this.reqPtr(arg(1), () =>
          writeDisplayMode(this.memory, arg(1), {
            width: d.meta.present.backBufferWidth,
            height: d.meta.present.backBufferHeight,
            refreshRate: this.refreshRate,
            format: d.meta.present.backBufferFormat,
          })
        )
      case "GetCreationParameters":
        return this.reqPtr(arg(0), () =>
          writeU32s(this.memory, arg(0), d.meta.creationParams)
        )
      case "GetSwapChain":
        return arg(0) !== 0 || arg(1) === 0
          ? D3DERR_INVALIDCALL
          : this.outPtr(arg(1), d.meta.swapChainPtr)
      case "Reset":
        return this.resetDevice(rec, d, arg(0))
      case "Present":
        this.recordPresent(d)
        return S_OK
      case "GetBackBuffer":
        return arg(0) !== 0 ||
          arg(3) === 0 ||
          arg(1) >= Math.max(1, d.meta.present.backBufferCount)
          ? D3DERR_INVALIDCALL
          : this.outPtr(arg(3), d.meta.backBufferPtr)
      case "GetRasterStatus":
        return this.reqPtr(arg(0), () => writeU32s(this.memory, arg(0), [1, 0]))
      case "ValidateDevice":
      case "GetStreamSourceFreq":
        return this.setU32(arg(method === "ValidateDevice" ? 0 : 1), 1)
      case "CreateTexture":
        return this.createTexture(d, slot, arg)
      case "CreateVertexBuffer":
        return this.createBuffer(d, false, arg)
      case "CreateIndexBuffer":
        return this.createBuffer(d, true, arg)
      case "CreateRenderTarget":
      case "CreateDepthStencilSurface": {
        const isDs = method === "CreateDepthStencilSurface"
        const [w, h, fmt, out] = [arg(0), arg(1), arg(2), arg(6)]
        if (out === 0 || w === 0 || h === 0 || (isDs && !isDepthFormat(fmt))) {
          return D3DERR_INVALIDCALL
        }
        const surf = this.createRenderable(
          d,
          w,
          h,
          fmt,
          isDs ? D3DUSAGE_DEPTHSTENCIL : D3DUSAGE_RENDERTARGET
        )
        return surf ? this.setU32(out, surf.ptr) : D3DERR_NOTAVAILABLE
      }
      case "CreateOffscreenPlainSurface": {
        const [w, h, fmt, pool, out] = [arg(0), arg(1), arg(2), arg(3), arg(4)]
        if (out === 0 || w === 0 || h === 0 || !formatInfo(fmt)) {
          return D3DERR_INVALIDCALL
        }
        this.memory.setU32(
          out,
          this.createSurface(d, { width: w, height: h, format: fmt, pool }).ptr
        )
        return this.dStub(slot, method, "CPU shadow surface")
      }
      case "SetRenderTarget": {
        const [idx, ptr] = [arg(0), arg(1)]
        if (idx >= 4) {
          return D3DERR_INVALIDCALL
        }
        if (ptr !== 0) {
          const s = this.om.lookup<SurfaceData>(ptr)
          if (
            !s ||
            s.interfaceName !== "IDirect3DSurface9" ||
            (!s.data.isBackBuffer && !(s.data.usage & D3DUSAGE_RENDERTARGET))
          ) {
            return D3DERR_INVALIDCALL
          }
          d.renderTargets.set(idx, ptr)
        } else {
          d.renderTargets.delete(idx)
        }
        this.wShared(d, D3D9_DS.rt + idx, d.renderTargets.get(idx) ?? 0)
        return S_OK
      }
      case "GetRenderTarget": {
        const t =
          d.renderTargets.get(arg(0)) ??
          (arg(0) === 0 ? d.meta.backBufferPtr : 0)
        return arg(1) === 0 || t === 0
          ? D3DERR_INVALIDCALL
          : this.outPtr(arg(1), t)
      }
      case "SetDepthStencilSurface": {
        const ptr = arg(0)
        if (ptr !== 0) {
          const s = this.om.lookup<SurfaceData>(ptr)
          if (
            !s ||
            s.interfaceName !== "IDirect3DSurface9" ||
            !(s.data.usage & D3DUSAGE_DEPTHSTENCIL)
          ) {
            return D3DERR_INVALIDCALL
          }
        }
        d.depthStencil = ptr
        this.wShared(d, D3D9_DS.depth, ptr)
        return S_OK
      }
      case "GetDepthStencilSurface":
        return arg(0) === 0 || d.depthStencil === 0
          ? D3DERR_INVALIDCALL
          : this.outPtr(arg(0), d.depthStencil)
      case "Clear": {
        const target = this.targetRef(
          d.renderTargets.get(0) ?? d.meta.backBufferPtr,
          true
        )
        const depth = this.targetRef(d.depthStencil, false)
        this.recorder.recordClear(packD3DColorToGpuRgba(arg(3)), {
          flags: arg(2),
          colorHandle: target?.handle ?? 0,
          colorLevel: target?.level ?? 0,
          depthHandle: depth?.handle ?? 0,
          depthLevel: depth?.level ?? 0,
          depthBits: arg(4) >>> 0,
          stencil: arg(5) & 0xff,
        })
        return S_OK
      }
      case "SetViewport":
        return this.reqPtr(arg(0), () => {
          d.viewport = readViewport(this.memory, arg(0))
          this.publishViewport(d)
        })
      case "GetViewport":
        return this.reqPtr(arg(0), () =>
          writeViewport(this.memory, arg(0), d.viewport)
        )
      case "SetScissorRect":
        return this.reqPtr(arg(0), () => {
          d.scissorRect = readRect(this.memory, arg(0))
          this.publishViewport(d)
        })
      case "GetScissorRect":
        if (arg(0) !== 0) {
          writeRect(this.memory, arg(0), d.scissorRect)
        }
        return S_OK
      case "SetRenderState":
        d.renderStates.set(arg(0), arg(1) >>> 0)
        this.setIndexed(
          d,
          D3D9_DS.renderStates,
          D3D9_DS.renderMask,
          arg(0),
          arg(1) >>> 0
        )
        return S_OK
      case "GetRenderState":
        return this.setU32(
          arg(1),
          d.renderStates.get(arg(0)) ?? DEF_RS[arg(0)] ?? 0
        )
      case "GetTexture":
        return arg(0) >= D3D9_MAX_TEXTURE_STAGES
          ? D3DERR_INVALIDCALL
          : this.outPtr(arg(1), d.textures[arg(0)] ?? 0)
      case "SetTexture":
        if (
          arg(0) >= D3D9_MAX_TEXTURE_STAGES ||
          (arg(1) !== 0 && !this.om.lookup(arg(1)))
        ) {
          return D3DERR_INVALIDCALL
        }
        d.textures[arg(0)] = arg(1)
        this.wShared(d, D3D9_DS.textures + arg(0), arg(1))
        return S_OK
      case "GetSamplerState":
        return this.setU32(
          arg(2),
          (d.samplerStates.get(arg(0))?.get(arg(1)) ??
            DEF_SAMP[arg(1)] ??
            0) >>> 0
        )
      case "SetSamplerState": {
        const [st, t, val] = [arg(0), arg(1), arg(2) >>> 0]
        if (st >= D3D9_MAX_TEXTURE_STAGES) {
          return D3DERR_INVALIDCALL
        }
        const m = d.samplerStates.get(st) ?? new Map<number, number>()
        m.set(t, val)
        d.samplerStates.set(st, m)
        if (t < 16) {
          this.setIndexed(
            d,
            D3D9_DS.samplers,
            D3D9_DS.samplerMask,
            st * 16 + t,
            val
          )
        }
        return S_OK
      }
      case "DrawPrimitive":
        return this.recordDraw(d, slot, method, {
          indexed: false,
          primitiveType: arg(0),
          startVertex: arg(1),
          primitiveCount: arg(2),
        })
      case "DrawIndexedPrimitive":
        return this.recordDraw(d, slot, method, {
          indexed: true,
          primitiveType: arg(0),
          baseVertexIndex: ((arg(1) | 0) + (d.indicesBaseVertex | 0)) | 0,
          startIndex: arg(4),
          primitiveCount: arg(5),
        })
      case "DrawPrimitiveUP":
      case "DrawIndexedPrimitiveUP":
        return this.recordDrawUP(
          d,
          slot,
          method,
          method === "DrawIndexedPrimitiveUP",
          arg
        )
      case "CreateVertexDeclaration": {
        if (arg(0) === 0 || arg(1) === 0) {
          return D3DERR_INVALIDCALL
        }
        const vd = this.createTracked<VDeclData>(
          "IDirect3DVertexDeclaration9",
          {
            devicePtr: d.ptr,
            resourceType: D3DRTYPE_VERTEXDECLARATION,
            elements: readVertexElements(this.memory, arg(0)),
          }
        )
        d.owned.add(vd.ptr)
        return this.setU32(arg(1), vd.ptr)
      }
      case "SetVertexDeclaration":
        return this.bindObj(
          d,
          arg(0),
          "IDirect3DVertexDeclaration9",
          D3D9_DS.decl,
          (p) => {
            d.vertexDeclaration = p
          }
        )
      case "GetVertexDeclaration":
        return this.outPtr(arg(0), d.vertexDeclaration)
      case "SetFVF":
        d.fvf = arg(0) >>> 0
        this.wShared(d, D3D9_DS.fvf, d.fvf)
        return S_OK
      case "GetFVF":
        return this.setU32(arg(0), d.fvf)
      case "CreateVertexShader":
      case "CreatePixelShader":
        return this.createShader(
          d,
          slot,
          method === "CreateVertexShader" ? "vertex" : "pixel",
          arg(0),
          arg(1)
        )
      case "SetVertexShader":
        return this.bindObj(
          d,
          arg(0),
          "IDirect3DVertexShader9",
          D3D9_DS.vs,
          (p) => {
            d.vertexShader = p
          }
        )
      case "SetPixelShader":
        return this.bindObj(
          d,
          arg(0),
          "IDirect3DPixelShader9",
          D3D9_DS.ps,
          (p) => {
            d.pixelShader = p
          }
        )
      case "GetVertexShader":
        return this.outPtr(arg(0), d.vertexShader)
      case "GetPixelShader":
        return this.outPtr(arg(0), d.pixelShader)
      case "SetStreamSource": {
        const [st, vb, off, stride] = [arg(0), arg(1), arg(2), arg(3)]
        if (st >= 16 || !this.isValid(vb, "IDirect3DVertexBuffer9")) {
          return D3DERR_INVALIDCALL
        }
        if (vb === 0) {
          d.streams.delete(st)
        } else {
          d.streams.set(st, { vbPtr: vb, offset: off, stride })
        }
        this.withShared(d, (v) =>
          v.set(
            [vb | 0, vb === 0 ? 0 : off | 0, vb === 0 ? 0 : stride | 0],
            D3D9_DS.streams + st * 4
          )
        )
        return S_OK
      }
      case "GetStreamSource": {
        const b = d.streams.get(arg(0))
        this.outPtr(arg(1), b?.vbPtr ?? 0)
        this.setU32(arg(2), b?.offset ?? 0)
        return this.setU32(arg(3), b?.stride ?? 0)
      }
      case "SetIndices": {
        const [ib, bv] = [arg(0), arg(1) >>> 0]
        if (!this.isValid(ib, "IDirect3DIndexBuffer9")) {
          return D3DERR_INVALIDCALL
        }
        d.indices = ib
        d.indicesBaseVertex = bv
        this.withShared(d, (v) => {
          v[D3D9_DS.indices] = ib | 0
          v[D3D9_DS.baseVertex] = bv | 0
        })
        return S_OK
      }
      case "GetIndices":
        this.outPtr(arg(0), d.indices)
        return this.setU32(arg(1), d.indicesBaseVertex)
      case "CreateQuery": {
        if (arg(1) === 0) {
          return D3DERR_INVALIDCALL
        }
        const q = this.createTracked<QueryData>("IDirect3DQuery9", {
          devicePtr: d.ptr,
          resourceType: 0,
          queryType: arg(0),
        })
        d.owned.add(q.ptr)
        return this.setU32(arg(1), q.ptr)
      }
      default: {
        const cm = /^(Set|Get)(Vertex|Pixel)ShaderConstant([FBI])$/.exec(method)
        if (cm) {
          return this.transferConst(
            d,
            cm[2] === "Vertex" ? "vertex" : "pixel",
            cm[3] === "F" ? "float" : cm[3] === "B" ? "bool" : "int",
            arg(0),
            arg(1),
            arg(2),
            cm[1] === "Set"
          )
        }
        return this.dStub(slot, method, "not implemented", E_NOTIMPL)
      }
    }
  }

  private resetDevice(
    rec: D3D9ObjectRecord,
    d: DeviceData,
    paramsPtr: number
  ): number {
    if (paramsPtr === 0) {
      return D3DERR_INVALIDCALL
    }
    const p = readPresentParameters(this.memory, paramsPtr)
    const w = Math.max(1, p.backBufferWidth || d.meta.present.backBufferWidth)
    const h = Math.max(1, p.backBufferHeight || d.meta.present.backBufferHeight)
    d.meta.present = {
      ...p,
      backBufferWidth: w,
      backBufferHeight: h,
      backBufferFormat: p.backBufferFormat || d.meta.present.backBufferFormat,
      backBufferCount: Math.max(1, p.backBufferCount || 1),
    }
    const bb = this.om.lookup<SurfaceData>(d.meta.backBufferPtr)
    if (bb) {
      bb.data.width = w
      bb.data.height = h
      bb.data.format = d.meta.present.backBufferFormat
      this.syncMeta(bb)
    }
    d.renderStates.clear()
    d.samplerStates.clear()
    d.textures.fill(0)
    d.streams.clear()
    d.renderTargets.clear()
    d.indices = 0
    d.indicesBaseVertex = 0
    d.vertexShader = 0
    d.pixelShader = 0
    d.vertexDeclaration = 0
    d.fvf = 0
    d.depthStencil = 0
    d.viewport = { x: 0, y: 0, width: w, height: h, minZ: 0, maxZ: 1 }
    d.scissorRect = { x1: 0, y1: 0, x2: w, y2: h }
    for (const a of [
      d.shadows.vsFloat,
      d.shadows.psFloat,
      d.shadows.vsBool,
      d.shadows.psBool,
      d.shadows.vsInt,
      d.shadows.psInt,
    ]) {
      a.fill(0)
    }
    this.withShared(d, (v) => {
      v.fill(0, D3D9_DS.renderStates, D3D9_DS.words)
      this.publishViewport(d, v)
    })
    this.syncMeta(rec)
    this.recorder.recordResize(w, h)
    return S_OK
  }

  private createTexture(
    d: DeviceData,
    slot: number,
    arg: (i: number) => number
  ): number {
    const [w, h, lvls, usage, fmt, pool, out] = [
      arg(0),
      arg(1),
      arg(2),
      arg(3),
      arg(4),
      arg(5),
      arg(6),
    ]
    if (out === 0 || w === 0 || h === 0) {
      return D3DERR_INVALIDCALL
    }
    const code = gpuFormatCode(fmt)
    if (code === null) {
      return this.dStub(
        slot,
        "CreateTexture",
        `bad fmt ${fmt}`,
        D3DERR_NOTAVAILABLE
      )
    }
    const maxL = Math.floor(Math.log2(Math.max(w, h))) + 1
    const levels = lvls === 0 ? maxL : Math.min(Math.max(1, lvls), maxL)
    const handle = this.om.allocateGpuHandle()
    this.recorder.recordCreateTexture(handle, w, h, code, levels)
    const rec = this.createTracked<TextureData>(
      "IDirect3DTexture9",
      {
        devicePtr: d.ptr,
        resourceType: D3DRTYPE_TEXTURE,
        width: w,
        height: h,
        levels,
        format: fmt,
        usage,
        pool,
        surfaces: new Map(),
      },
      { handle }
    )
    d.owned.add(rec.ptr)
    return this.setU32(out, rec.ptr)
  }

  private createBuffer(
    d: DeviceData,
    isIdx: boolean,
    arg: (i: number) => number
  ): number {
    const [len, usage, third, pool, out] = [
      arg(0),
      arg(1),
      arg(2),
      arg(3),
      arg(4),
    ]
    if (
      out === 0 ||
      len === 0 ||
      len > 64 * 1024 * 1024 ||
      (isIdx &&
        (len % 2 !== 0 ||
          (third !== D3DFMT_INDEX16 && third !== D3DFMT_INDEX32)))
    ) {
      return D3DERR_INVALIDCALL
    }
    const handle = this.om.allocateGpuHandle()
    this.recorder.recordCreateBuffer(
      handle,
      len,
      (isIdx ? GPU_BUFFER_USAGE_INDEX : GPU_BUFFER_USAGE_VERTEX) |
        GPU_BUFFER_USAGE_COPY_DST |
        GPU_BUFFER_USAGE_COPY_SRC
    )
    const is32 = isIdx && third === D3DFMT_INDEX32
    const rec = this.createTracked<BufferData>(
      isIdx ? "IDirect3DIndexBuffer9" : "IDirect3DVertexBuffer9",
      {
        devicePtr: d.ptr,
        resourceType: isIdx ? D3DRTYPE_INDEXBUFFER : D3DRTYPE_VERTEXBUFFER,
        size: len,
        usage,
        pool,
        fvf: isIdx ? 0 : third,
        format: isIdx ? third : D3DFMT_VERTEXDATA,
        indexFormat: is32 ? "uint32" : "uint16",
        bytesPerIndex: is32 ? 4 : 2,
        shadow: this.allocator.alloc(len),
        lock: null,
      },
      { handle }
    )
    d.owned.add(rec.ptr)
    return this.setU32(out, rec.ptr)
  }

  private createShader(
    d: DeviceData,
    slot: number,
    stage: "vertex" | "pixel",
    ptr: number,
    out: number
  ): number {
    if (out === 0) {
      return D3DERR_INVALIDCALL
    }
    const m = measureD3D9ShaderBytecode(this.memory, ptr)
    if (!m) {
      return this.dStub(
        slot,
        stage === "vertex" ? "CreateVertexShader" : "CreatePixelShader",
        "shader bytecode missing END",
        D3DERR_INVALIDCALL
      )
    }
    const key = shaderKeyOf(m.bytes)
    const source = this.resolveShader(stage, key, m.bytes)
    const rec = this.createTracked<ShaderData>(
      stage === "vertex" ? "IDirect3DVertexShader9" : "IDirect3DPixelShader9",
      {
        devicePtr: d.ptr,
        resourceType:
          stage === "vertex" ? D3DRTYPE_VERTEXSHADER : D3DRTYPE_PIXELSHADER,
        stage,
        key,
        bytecode: m.bytes,
        source,
        moduleRecorded: false,
      }
    )
    d.owned.add(rec.ptr)
    if (source) {
      this.recordShaderMod(rec, source)
    }
    return this.setU32(out, rec.ptr)
  }

  private recordShaderMod(
    rec: D3D9ObjectRecord<ShaderData>,
    src: D3D9ShaderStageSource
  ): void {
    if (rec.data.moduleRecorded) {
      return
    }
    const p = this.arena.write(enc.encode(src.wgsl))
    this.recorder.recordCreateShaderModule(
      rec.handle,
      p.offset,
      p.length,
      GPU_SPACE_ARENA
    )
    rec.data.moduleRecorded = true
    this.syncMeta(rec)
  }

  private transferConst(
    d: DeviceData,
    stage: "vertex" | "pixel",
    kind: "float" | "bool" | "int",
    start: number,
    ptr: number,
    count: number,
    upload: boolean
  ): number {
    const vs = stage === "vertex"
    const sh = d.shadows
    const cb = d.meta.constantBuffers
    const [arr, dsOff, bufH, max] =
      kind === "bool"
        ? vs
          ? ([
              sh.vsBool,
              D3D9_DS.vsBool,
              cb.vsBool,
              D3D9_MAX_BOOL_CONST,
            ] as const)
          : ([
              sh.psBool,
              D3D9_DS.psBool,
              cb.psBool,
              D3D9_MAX_BOOL_CONST,
            ] as const)
        : kind === "float"
          ? vs
            ? ([
                sh.vsFloat,
                D3D9_DS.vsFloat,
                cb.vsFloat,
                D3D9_MAX_VERTEX_SHADER_CONST,
              ] as const)
            : ([
                sh.psFloat,
                D3D9_DS.psFloat,
                cb.psFloat,
                D3D9_MAX_PIXEL_SHADER_CONST,
              ] as const)
          : vs
            ? ([sh.vsInt, D3D9_DS.vsInt, cb.vsInt, D3D9_MAX_INT_CONST] as const)
            : ([sh.psInt, D3D9_DS.psInt, cb.psInt, D3D9_MAX_INT_CONST] as const)
    if (count === 0) {
      return S_OK
    }
    if (ptr === 0 || start >= max) {
      return D3DERR_INVALIDCALL
    }
    const n = Math.min(count, max - start)
    if (kind === "bool") {
      if (!upload) {
        for (let i = 0; i < n; i += 1) {
          this.memory.setU32(ptr + i * 4, arr[(start + i) * 4] !== 0 ? 1 : 0)
        }
        return S_OK
      }
      const packed = new Uint8Array(n * 16)
      const view = new DataView(packed.buffer)
      for (let i = 0; i < n; i += 1) {
        const v = this.memory.u32(ptr + i * 4) !== 0 ? 1 : 0
        view.setUint32(i * 16, v, true)
        arr[(start + i) * 4] = v
      }
      this.withShared(d, (v) => v.set(arr, dsOff))
      const p = this.arena.write(packed)
      this.recorder.recordWriteBuffer(
        bufH,
        start * 16,
        p.offset,
        p.length,
        GPU_SPACE_ARENA
      )
      return S_OK
    }
    if (!upload) {
      const sl = arr.subarray(start * 4, (start + n) * 4)
      this.memory.writeBytes(
        ptr,
        new Uint8Array(sl.buffer, sl.byteOffset, sl.byteLength)
      )
      return S_OK
    }
    const bytes = this.memory.readBytes(ptr, n * 16)
    arr.set(
      kind === "float"
        ? new Float32Array(bytes.buffer, bytes.byteOffset, n * 4)
        : new Int32Array(bytes.buffer, bytes.byteOffset, n * 4),
      start * 4
    )
    this.withShared(d, (v) =>
      v.set(new Int32Array(arr.buffer, arr.byteOffset, arr.length), dsOff)
    )
    const p = this.arena.write(bytes)
    this.recorder.recordWriteBuffer(
      bufH,
      start * 16,
      p.offset,
      p.length,
      GPU_SPACE_ARENA
    )
    return S_OK
  }

  private ensureSampler(d: DeviceData, stage: number): number {
    const { descriptor, key } = buildSamplerDescriptor(
      d.samplerStates.get(stage) ?? new Map()
    )
    const hit = d.samplerCache.get(key)
    if (hit !== undefined) {
      return hit
    }
    const h = this.om.allocateGpuHandle()
    const p = this.arena.write(
      encodeGpuDescriptor(descriptor satisfies GpuSamplerDesc)
    )
    this.recorder.recordCreateSampler(h, p.offset, p.length, GPU_SPACE_ARENA)
    d.samplerCache.set(key, h)
    return h
  }

  private regLocalShader(
    stage: "vertex" | "pixel",
    key: string,
    src: D3D9ShaderStageSource
  ): void {
    if (stage === "vertex") {
      this.shaderLibrary.registerVertexShader(key, src)
    } else {
      this.shaderLibrary.registerPixelShader(key, src)
    }
  }

  private resolveShader(
    stage: "vertex" | "pixel",
    key: string,
    bc?: Uint8Array
  ): D3D9ShaderStageSource | null {
    const local =
      stage === "vertex"
        ? this.shaderLibrary.resolveVertexShader(key, bc)
        : this.shaderLibrary.resolvePixelShader(key, bc)
    if (local) {
      try {
        this.sharedState?.registerShaderSource(stage, key, local)
      } catch {
        // ignore
      }
      return local
    }
    const sh = this.sharedState?.findShaderSource(stage, key) ?? null
    if (sh) {
      this.regLocalShader(stage, key, sh)
    }
    return sh
  }

  private ensureShader(
    rec: D3D9ObjectRecord<ShaderData>
  ): D3D9ShaderStageSource | null {
    const src =
      rec.data.source ??
      this.resolveShader(rec.data.stage, rec.data.key, rec.data.bytecode)
    if (src) {
      if (!rec.data.source) {
        rec.data.source = src
        this.syncMeta(rec)
      }
      this.recordShaderMod(rec, src)
    }
    return src
  }

  private expandFan(
    d: DeviceData,
    primCount: number,
    indexed: boolean,
    idxPtr: number,
    idxFmt: "uint16" | "uint32"
  ): number {
    const out = new Uint32Array(Math.max(0, primCount * 3))
    if (indexed) {
      const is32 = idxFmt === "uint32"
      const v = new DataView(
        this.memory.readBytes(idxPtr, (primCount + 2) * (is32 ? 4 : 2)).buffer
      )
      function rd(k: number): number {
        return is32 ? v.getUint32(k * 4, true) : v.getUint16(k * 2, true)
      }
      const i0 = rd(0)
      for (let i = 1; i <= primCount; i += 1) {
        out[(i - 1) * 3] = i0
        out[(i - 1) * 3 + 1] = rd(i)
        out[(i - 1) * 3 + 2] = rd(i + 1)
      }
    } else {
      for (let i = 1; i <= primCount; i += 1) {
        out[(i - 1) * 3] = 0
        out[(i - 1) * 3 + 1] = i
        out[(i - 1) * 3 + 2] = i + 1
      }
    }
    const h = this.ensureScratch(d, true, Math.max(4, out.byteLength))
    this.writeBytesBuf(h, new Uint8Array(out.buffer))
    return h
  }

  private recordDrawUP(
    d: DeviceData,
    slot: number,
    method: string,
    indexed: boolean,
    arg: (i: number) => number
  ): number {
    const [primType, primCount, vPtr, stride, iPtr] = [
      arg(0),
      indexed ? arg(3) : arg(1),
      indexed ? arg(6) : arg(2),
      indexed ? arg(7) : arg(3),
      indexed ? arg(4) : 0,
    ]
    if (vPtr === 0 || (indexed && iPtr === 0)) {
      return this.dStub(slot, method, `${method}: null ptr`)
    }
    const fmt: "uint16" | "uint32" =
      indexed && arg(5) === D3DFMT_INDEX32 ? "uint32" : "uint16"
    if (
      stride <= 0 ||
      (indexed && arg(5) !== D3DFMT_INDEX16 && arg(5) !== D3DFMT_INDEX32)
    ) {
      return D3DERR_INVALIDCALL
    }
    const vc = indexed ? arg(2) : vertexCountFor(primType, primCount)
    if (vc <= 0 || primCount <= 0) {
      return S_OK
    }
    const vh = this.ensureScratch(d, false, vc * stride)
    this.uploadMemBuf(vh, 0, vPtr, vc * stride)
    let upIndex:
      | { readonly handle: number; readonly format: "uint16" | "uint32" }
      | undefined
    if (primType === D3DPRIM_TRIANGLEFAN) {
      upIndex = {
        handle: this.expandFan(d, primCount, indexed, iPtr, fmt),
        format: "uint32",
      }
    } else if (indexed) {
      const ibLen =
        indexCountFor(primType, primCount) * (fmt === "uint32" ? 4 : 2)
      const ih = this.ensureScratch(d, true, Math.max(4, ibLen))
      this.uploadMemBuf(ih, 0, iPtr, ibLen)
      upIndex = { handle: ih, format: fmt }
    }
    return this.recordDraw(d, slot, method, {
      indexed: indexed || primType === D3DPRIM_TRIANGLEFAN,
      primitiveType: primType,
      primitiveCount: primCount,
      startVertex: 0,
      baseVertexIndex: 0,
      upVertex: { handle: vh, stride },
      upIndex,
    })
  }

  private recordDraw(
    d: DeviceData,
    slot: number,
    method: string,
    params: {
      readonly indexed: boolean
      readonly primitiveType: number
      readonly startVertex?: number
      readonly baseVertexIndex?: number
      readonly startIndex?: number
      readonly primitiveCount: number
      readonly upVertex?: { readonly handle: number; readonly stride: number }
      readonly upIndex?: {
        readonly handle: number
        readonly format: "uint16" | "uint32"
      }
    }
  ): number {
    const isFan = params.primitiveType === D3DPRIM_TRIANGLEFAN
    const topology = primitiveTopologyOf(params.primitiveType)
    if (!topology) {
      return this.dStub(
        slot,
        method,
        `unsupported prim ${params.primitiveType}`
      )
    }
    const vsRec = this.om.lookup<ShaderData>(d.vertexShader)
    const psRec = this.om.lookup<ShaderData>(d.pixelShader)
    if (!vsRec || !psRec) {
      return this.dStub(slot, method, "draw skipped: shader unbound")
    }
    const vsSrc = this.ensureShader(vsRec)
    const psSrc = this.ensureShader(psRec)
    const program =
      vsSrc && psSrc
        ? this.shaderLibrary.resolveProgram(
            vsRec.data.key,
            psRec.data.key,
            vsSrc,
            psSrc
          )
        : null
    if (!vsSrc || !psSrc || !program) {
      return this.dStub(slot, method, "draw skipped: shader WGSL unavailable")
    }
    const decl = this.om.lookup<VDeclData>(d.vertexDeclaration)
    const elements = decl
      ? decl.data.elements
      : d.fvf !== 0
        ? fvfElements(d.fvf)
        : []
    const ibRec =
      params.indexed && !params.upIndex
        ? this.om.lookup<BufferData>(d.indices)
        : undefined
    if (params.indexed && !params.upIndex && !ibRec) {
      return this.dStub(slot, method, "draw skipped: no IB bound")
    }
    let drawIdx = params.indexed
    let idxH = params.upIndex?.handle ?? ibRec?.handle ?? 0
    let idxFmt: "uint16" | "uint32" | null =
      params.upIndex?.format ?? ibRec?.data.indexFormat ?? null
    let idxCount = indexCountFor(params.primitiveType, params.primitiveCount)
    let firstIdx = params.startIndex ?? 0
    let baseVertex = params.baseVertexIndex ?? 0
    if (isFan && !params.upIndex) {
      const ibPtr = ibRec
        ? ibRec.data.shadow +
          (params.startIndex ?? 0) * ibRec.data.bytesPerIndex
        : 0
      idxH = this.expandFan(
        d,
        params.primitiveCount,
        params.indexed,
        ibPtr,
        ibRec?.data.indexFormat ?? "uint16"
      )
      if (!params.indexed) {
        baseVertex = params.startVertex ?? 0
      }
      idxFmt = "uint32"
      drawIdx = true
      idxCount = params.primitiveCount * 3
      firstIdx = 0
    }
    const target = this.targetRef(
      d.renderTargets.get(0) ?? d.meta.backBufferPtr,
      true
    )
    const depth = this.targetRef(d.depthStencil, false)
    const streams = params.upVertex ? new Map(d.streams) : d.streams
    if (params.upVertex) {
      streams.set(0, { vbPtr: 0, offset: 0, stride: params.upVertex.stride })
    }
    const built = buildPipelineDescriptor({
      colorFormat: target ? webgpuFormatOf(target.format) : null,
      depthFormat: depth ? webgpuFormatOf(depth.format) : null,
      topology,
      program,
      vertexModuleHandle: vsRec.handle,
      fragmentModuleHandle: psRec.handle,
      vertexEntryPoint: vsSrc.entryPoint ?? "main",
      fragmentEntryPoint: psSrc.entryPoint ?? "main",
      elements,
      streams,
      renderStates: d.renderStates,
      indexFormat: idxFmt,
    })
    let pipeH = d.pipelineCache.get(built.key)
    if (pipeH === undefined) {
      pipeH = this.om.allocateGpuHandle()
      const p = this.arena.write(encodeGpuDescriptor(built.descriptor))
      this.recorder.recordCreateRenderPipeline(
        pipeH,
        p.offset,
        p.length,
        GPU_SPACE_ARENA
      )
      d.pipelineCache.set(built.key, pipeH)
    }
    const bindGroups: Array<{ index: number; handle: number }> = []
    for (const r of buildBindGroupRequests({
      pipelineHandle: pipeH,
      program,
      constantBuffers: d.meta.constantBuffers,
      constantBufferSizes: d.meta.constantBufferSizes,
      resolveSamplerHandle: (s) => this.ensureSampler(d, s),
      resolveTextureHandle: (s) => {
        const ptr = d.textures[s] ?? 0
        const o = ptr !== 0 ? this.om.lookup(ptr) : undefined
        return o ? { handle: o.handle, dimension: "2d" } : null
      },
      fallbackTextureHandle: d.meta.dummyTextureHandle,
    })) {
      let bgH = d.bindGroupCache.get(r.cacheKey)
      if (bgH === undefined) {
        bgH = this.om.allocateGpuHandle()
        const p = this.arena.write(encodeGpuDescriptor(r.descriptor))
        this.recorder.recordCreateBindGroup(
          bgH,
          p.offset,
          p.length,
          GPU_SPACE_ARENA
        )
        d.bindGroupCache.set(r.cacheKey, bgH)
      }
      bindGroups.push({ index: r.group, handle: bgH })
    }
    const vertexBuffers: Array<{
      slot: number
      handle: number
      offset: number
    }> = []
    if (params.upVertex) {
      vertexBuffers.push({ slot: 0, handle: params.upVertex.handle, offset: 0 })
    } else {
      for (const [s, b] of [...d.streams.entries()].sort(
        (a, c) => a[0] - c[0]
      )) {
        const vb = this.om.lookup(b.vbPtr)
        if (vb) {
          vertexBuffers.push({ slot: s, handle: vb.handle, offset: b.offset })
        }
      }
    }
    const { viewport: vp, scissorRect: sc } = d
    const desc: GpuDrawPrimitivesDesc = {
      pipeline: pipeH,
      ...(target
        ? { renderTargets: [{ handle: target.handle, level: target.level }] }
        : null),
      depthStencilTarget: depth
        ? { handle: depth.handle, level: depth.level }
        : null,
      ...((d.renderStates.get(52) ?? 0) !== 0
        ? { stencilReference: d.renderStates.get(57) ?? 0 }
        : null),
      vertexBuffers,
      indexBuffer:
        drawIdx && idxH !== 0 && idxFmt
          ? { handle: idxH, format: idxFmt, offset: 0 }
          : undefined,
      bindGroups,
      draw: drawIdx
        ? {
            kind: "indexed",
            indexCount: idxCount,
            firstIndex: firstIdx,
            baseVertex,
          }
        : {
            kind: "non-indexed",
            vertexCount: vertexCountFor(
              params.primitiveType,
              params.primitiveCount
            ),
            firstVertex: params.startVertex ?? 0,
          },
      viewport: {
        x: vp.x,
        y: vp.y,
        width: vp.width,
        height: vp.height,
        minDepth: vp.minZ,
        maxDepth: vp.maxZ,
      },
      scissor:
        (d.renderStates.get(174) ?? 0) !== 0
          ? {
              x: sc.x1,
              y: sc.y1,
              width: Math.max(1, sc.x2 - sc.x1),
              height: Math.max(1, sc.y2 - sc.y1),
            }
          : undefined,
    }
    const p = this.arena.write(encodeGpuDescriptor(desc))
    this.recorder.recordDrawPrimitives(
      pipeH,
      p.offset,
      p.length,
      GPU_SPACE_ARENA
    )
    return S_OK
  }

  private dispatchSwapChain(
    rec: D3D9ObjectRecord<SwapData>,
    slot: number,
    method: string,
    arg: (i: number) => number
  ): number {
    let d = this.devices.get(rec.data.devicePtr)
    if (!d && this.sharedState && rec.data.devicePtr !== 0) {
      this.om.lookup(rec.data.devicePtr)
      d = this.devices.get(rec.data.devicePtr)
    }
    if (!d) {
      return D3DERR_INVALIDCALL
    }
    switch (method) {
      case "Present":
        this.recordPresent(d)
        return S_OK
      case "GetBackBuffer":
        return arg(2) === 0
          ? D3DERR_INVALIDCALL
          : this.outPtr(arg(2), d.meta.backBufferPtr)
      case "GetDevice":
        return this.outPtr(arg(0), d.ptr)
      case "GetPresentParameters":
        if (arg(0) !== 0) {
          writePresentParameters(this.memory, arg(0), d.meta.present)
        }
        return S_OK
      case "GetDisplayMode":
        if (arg(0) !== 0) {
          writeDisplayMode(this.memory, arg(0), {
            width: d.meta.present.backBufferWidth,
            height: d.meta.present.backBufferHeight,
            refreshRate: this.refreshRate,
            format: d.meta.present.backBufferFormat,
          })
        }
        return S_OK
      default:
        return this.stub("IDirect3DSwapChain9", slot, method, "not implemented")
    }
  }

  private dispatchTexture(
    rec: D3D9ObjectRecord<TextureData>,
    slot: number,
    method: string,
    arg: (i: number) => number
  ): number {
    const core = this.dispatchResource(rec, method, arg)
    if (core !== undefined) {
      return core
    }
    const d = rec.data
    switch (method) {
      case "GetLevelCount":
        return d.levels
      case "SetLOD":
      case "GetLOD":
        return d.levels
      case "SetAutoGenFilterType":
      case "GetAutoGenFilterType":
        return 2
      case "GenerateMipSubLevels":
      case "AddDirtyRect":
        return S_OK
      case "GetLevelDesc": {
        const lvl = arg(0)
        return lvl >= d.levels
          ? D3DERR_INVALIDCALL
          : this.reqPtr(arg(1), () =>
              writeU32s(this.memory, arg(1), [
                d.format,
                D3DRTYPE_SURFACE,
                d.usage,
                d.pool,
                0,
                0,
                Math.max(1, d.width >> lvl),
                Math.max(1, d.height >> lvl),
              ])
            )
      }
      case "GetSurfaceLevel":
        return arg(0) >= d.levels || arg(1) === 0
          ? D3DERR_INVALIDCALL
          : this.outPtr(arg(1), this.getTextureSurface(rec, arg(0)).ptr)
      case "LockRect":
        return arg(0) >= d.levels
          ? D3DERR_INVALIDCALL
          : this.lockSurface(
              this.getTextureSurface(rec, arg(0)),
              arg(1),
              arg(2)
            )
      case "UnlockRect": {
        if (arg(0) >= d.levels) {
          return D3DERR_INVALIDCALL
        }
        const ptr = d.surfaces.get(arg(0))
        const s =
          ptr !== undefined ? this.om.lookup<SurfaceData>(ptr) : undefined
        return s ? this.unlockSurface(s) : D3DERR_INVALIDCALL
      }
      default:
        return this.stub("IDirect3DTexture9", slot, method, "unexpected method")
    }
  }

  private getTextureSurface(
    tex: D3D9ObjectRecord<TextureData>,
    lvl: number
  ): D3D9ObjectRecord<SurfaceData> {
    const lp = tex.data.surfaces.get(lvl)
    const local = lp !== undefined ? this.om.lookup<SurfaceData>(lp) : undefined
    if (local) {
      return local
    }
    const sp = this.sharedState?.lookupTextureSurface(tex.handle, lvl) ?? null
    if (sp !== null) {
      const ex = this.om.lookup<SurfaceData>(sp)
      if (ex) {
        tex.data.surfaces.set(lvl, ex.ptr)
        return ex
      }
    }
    const s = this.createSurface(this.deviceOf(tex), {
      width: Math.max(1, tex.data.width >> lvl),
      height: Math.max(1, tex.data.height >> lvl),
      format: tex.data.format,
      usage: tex.data.usage,
      pool: tex.data.pool,
      textureHandle: tex.handle,
      level: lvl,
      containerPtr: tex.ptr,
    })
    tex.data.surfaces.set(lvl, s.ptr)
    this.sharedState?.registerTextureSurface(tex.handle, lvl, s.ptr)
    this.syncMeta(tex)
    return s
  }

  private dispatchSurface(
    rec: D3D9ObjectRecord<SurfaceData>,
    slot: number,
    method: string,
    arg: (i: number) => number
  ): number {
    const core = this.dispatchResource(rec, method, arg)
    if (core !== undefined) {
      return core
    }
    const s = rec.data
    switch (method) {
      case "GetContainer":
        return this.outPtr(arg(1), s.containerPtr)
      case "GetDesc":
        return this.reqPtr(arg(0), () =>
          writeU32s(this.memory, arg(0), [
            s.format,
            s.resourceType,
            s.usage,
            s.pool,
            0,
            0,
            s.width,
            s.height,
          ])
        )
      case "LockRect":
        return this.lockSurface(rec, arg(0), arg(1))
      case "UnlockRect":
        return this.unlockSurface(rec)
      default:
        return this.stub("IDirect3DSurface9", slot, method, "not implemented")
    }
  }

  private lockSurface(
    rec: D3D9ObjectRecord<SurfaceData>,
    lockedRectPtr: number,
    rectPtr: number
  ): number {
    const s = rec.data
    if (lockedRectPtr === 0 || s.lock) {
      return D3DERR_INVALIDCALL
    }
    let [x, y, w, h] = [0, 0, s.width, s.height]
    if (rectPtr !== 0) {
      const r = readRect(this.memory, rectPtr)
      x = Math.max(0, Math.min(s.width, r.x1))
      y = Math.max(0, Math.min(s.height, r.y1))
      w = Math.max(x, Math.min(s.width, r.x2)) - x
      h = Math.max(y, Math.min(s.height, r.y2)) - y
    }
    if (w <= 0 || h <= 0) {
      return D3DERR_INVALIDCALL
    }
    if (s.shadow === 0) {
      const sz = Math.max(1, s.shadowSize)
      s.shadow = this.allocator.alloc(sz)
      this.memory.writeBytes(s.shadow, new Uint8Array(sz))
    }
    const info = formatInfo(s.format)
    const pitch = surfacePitch(s.format, s.width)
    const blk =
      info?.blockBytes !== undefined && info.blockWidth && info.blockHeight
    const bits =
      (s.shadow +
        (blk
          ? Math.floor(y / info.blockHeight) * pitch +
            Math.floor(x / info.blockWidth) * info.blockBytes
          : y * pitch + x * (info?.bytesPerPixel ?? 4))) >>>
      0
    s.lock = { x, y, width: w, height: h, pitch }
    writeLockedRect(this.memory, lockedRectPtr, pitch, bits)
    this.syncMeta(rec)
    return S_OK
  }

  private uploadMemBuf(
    handle: number,
    dstOff: number,
    srcPtr: number,
    len: number
  ): void {
    if (len <= 0) {
      return
    }
    if (isSab(this.memory.buffer) && len > CHUNK) {
      this.recorder.recordWriteBuffer(
        handle,
        dstOff,
        srcPtr,
        len,
        GPU_SPACE_WASM_MEMORY
      )
      return
    }
    for (let o = 0; o < len; o += CHUNK) {
      const p = this.arena.write(
        this.memory.readBytes(srcPtr + o, Math.min(CHUNK, len - o))
      )
      this.recorder.recordWriteBuffer(
        handle,
        dstOff + o,
        p.offset,
        p.length,
        GPU_SPACE_ARENA
      )
    }
  }

  private ensureScratch(d: DeviceData, isIdx: boolean, len: number): number {
    const cur = isIdx ? d.upIb : d.upVb
    if (cur !== 0 && (isIdx ? d.upIbSz : d.upVbSz) >= len) {
      return cur
    }
    const h = this.om.allocateGpuHandle()
    const sz = Math.max(4, len)
    this.recorder.recordCreateBuffer(
      h,
      sz,
      (isIdx ? GPU_BUFFER_USAGE_INDEX : GPU_BUFFER_USAGE_VERTEX) |
        GPU_BUFFER_USAGE_COPY_DST |
        GPU_BUFFER_USAGE_COPY_SRC
    )
    if (isIdx) {
      d.upIb = h
      d.upIbSz = sz
    } else {
      d.upVb = h
      d.upVbSz = sz
    }
    return h
  }

  private writeBytesBuf(handle: number, bytes: Uint8Array): void {
    for (let o = 0; o < bytes.byteLength; o += CHUNK) {
      const p = this.arena.write(
        bytes.subarray(o, Math.min(bytes.byteLength, o + CHUNK))
      )
      this.recorder.recordWriteBuffer(
        handle,
        o,
        p.offset,
        p.length,
        GPU_SPACE_ARENA
      )
    }
  }

  private unlockSurface(rec: D3D9ObjectRecord<SurfaceData>): number {
    const s = rec.data
    const lock = s.lock
    if (!lock) {
      return D3DERR_INVALIDCALL
    }
    s.lock = null
    this.syncMeta(rec)
    if (s.textureHandle === 0) {
      return S_OK
    }
    const info = formatInfo(s.format)
    const blk =
      info?.blockBytes !== undefined && info.blockWidth && info.blockHeight
    const pitch = surfacePitch(s.format, s.width)
    const rowB = blk
      ? Math.max(1, Math.ceil(lock.width / info.blockWidth)) * info.blockBytes
      : lock.width * (info?.bytesPerPixel ?? 4)
    const rows = blk
      ? Math.max(1, Math.ceil(lock.height / info.blockHeight))
      : lock.height
    const full =
      lock.x === 0 &&
      lock.y === 0 &&
      lock.width === s.width &&
      lock.height === s.height
    const total = rowB * rows
    if (full && pitch === rowB && isSab(this.memory.buffer) && total > CHUNK) {
      this.recorder.recordWriteTexture(
        s.textureHandle,
        s.shadow,
        total,
        0,
        0,
        s.width,
        s.height,
        GPU_SPACE_WASM_MEMORY,
        s.level
      )
      return S_OK
    }
    const packed = new Uint8Array(total)
    const sx = blk
      ? Math.floor(lock.x / info.blockWidth) * info.blockBytes
      : lock.x * (info?.bytesPerPixel ?? 4)
    const sy = blk
      ? Math.floor(lock.y / info.blockHeight) * pitch
      : lock.y * pitch
    for (let r = 0; r < rows; r += 1) {
      packed.set(
        this.memory.readBytes(s.shadow + sy + r * pitch + sx, rowB),
        r * rowB
      )
    }
    const rpc = Math.max(1, Math.floor(CHUNK / Math.max(1, rowB)))
    for (let r = 0; r < rows; r += rpc) {
      const cr = Math.min(rpc, rows - r)
      const p = this.arena.write(packed.subarray(r * rowB, (r + cr) * rowB))
      const y = blk ? lock.y + r * info.blockHeight : lock.y + r
      const h = blk
        ? Math.min(cr * info.blockHeight, lock.y + lock.height - y)
        : cr
      this.recorder.recordWriteTexture(
        s.textureHandle,
        p.offset,
        p.length,
        lock.x,
        y,
        lock.width,
        h,
        GPU_SPACE_ARENA,
        s.level
      )
    }
    return S_OK
  }

  private dispatchBuffer(
    rec: D3D9ObjectRecord<BufferData>,
    slot: number,
    method: string,
    arg: (i: number) => number,
    isIdx: boolean
  ): number {
    const core = this.dispatchResource(rec, method, arg)
    if (core !== undefined) {
      return core
    }
    const d = rec.data
    switch (method) {
      case "Lock": {
        const off = arg(0)
        const sz = arg(1) === 0 ? d.size - off : arg(1)
        if (d.lock || off >= d.size || sz <= 0 || off + sz > d.size) {
          return D3DERR_INVALIDCALL
        }
        d.lock = { offset: off, size: sz }
        this.syncMeta(rec)
        return this.setU32(arg(2), d.shadow + off)
      }
      case "Unlock": {
        if (!d.lock) {
          return D3DERR_INVALIDCALL
        }
        const lock = d.lock
        d.lock = null
        this.syncMeta(rec)
        this.uploadMemBuf(
          rec.handle,
          lock.offset,
          d.shadow + lock.offset,
          lock.size
        )
        return S_OK
      }
      case "GetDesc":
        return this.reqPtr(arg(0), () =>
          writeU32s(
            this.memory,
            arg(0),
            isIdx
              ? [d.format, D3DRTYPE_INDEXBUFFER, d.usage, d.pool, d.size]
              : [
                  D3DFMT_VERTEXDATA,
                  D3DRTYPE_VERTEXBUFFER,
                  d.usage,
                  d.pool,
                  d.size,
                  d.fvf,
                ]
          )
        )
      case "UnlockActualSize":
        return this.stub(rec.interfaceName, slot, method, "ToGL no-op", S_OK)
      default:
        return this.stub(rec.interfaceName, slot, method, "unexpected method")
    }
  }

  private writeSizedOut(
    out: number,
    sizePtr: number,
    req: number,
    write: () => void
  ): number {
    if (sizePtr === 0) {
      return D3DERR_INVALIDCALL
    }
    const cap = out === 0 ? 0 : this.memory.u32(sizePtr) >>> 0
    this.memory.setU32(sizePtr, req)
    if (out === 0) {
      return S_OK
    }
    if (cap < req) {
      return D3DERR_MOREDATA
    }
    write()
    return S_OK
  }

  private dispatchShader(
    rec: D3D9ObjectRecord<ShaderData>,
    slot: number,
    method: string,
    arg: (i: number) => number
  ): number {
    const core = this.dispatchResource(rec, method, arg)
    if (core !== undefined) {
      return core
    }
    return method === "GetFunction"
      ? this.writeSizedOut(arg(0), arg(1), rec.data.bytecode.byteLength, () =>
          this.memory.writeBytes(arg(0), rec.data.bytecode)
        )
      : this.stub(rec.interfaceName, slot, method, "unexpected method")
  }

  private dispatchDecl(
    rec: D3D9ObjectRecord<VDeclData>,
    slot: number,
    method: string,
    arg: (i: number) => number
  ): number {
    const core = this.dispatchResource(rec, method, arg)
    if (core !== undefined) {
      return core
    }
    if (method === "GetDeclaration") {
      const els = rec.data.elements
      return this.writeSizedOut(arg(0), arg(1), (els.length + 1) * 8, () => {
        for (let i = 0; i < els.length; i += 1) {
          const el = els[i]
          if (el) {
            writeVertexElement9(this.memory, arg(0) + i * 8, el)
          }
        }
        writeVertexElement9(this.memory, arg(0) + els.length * 8, {
          stream: 0xff,
          offset: 0,
          type: D3DDECLTYPE_UNUSED,
          method: 0,
          usage: 0,
          usageIndex: 0,
        })
      })
    }
    return this.stub(rec.interfaceName, slot, method, "unexpected method")
  }

  private dispatchQuery(
    rec: D3D9ObjectRecord<QueryData>,
    slot: number,
    method: string,
    arg: (i: number) => number
  ): number {
    const core = this.dispatchResource(rec, method, arg)
    if (core !== undefined) {
      return method === "GetType" ? rec.data.queryType : core
    }
    if (method === "GetDataSize") {
      return rec.data.queryType === 10 ? 8 : 4
    }
    if (method === "Issue") {
      return S_OK
    }
    if (method === "GetData") {
      if (arg(0) !== 0 && arg(1) >= 4) {
        this.memory.setU32(arg(0), rec.data.queryType === 8 ? 1 : 0)
      }
      return this.stub(
        "IDirect3DQuery9",
        slot,
        method,
        "synthetic query result",
        S_OK
      )
    }
    return this.stub("IDirect3DQuery9", slot, method, "unexpected method")
  }
}

export { DEFAULT_D3D9_TRAMPOLINE_BASE }
export type {
  D3D9ConstantBindingSpec,
  D3D9ShaderStageSource,
  D3D9ShaderProgramSource,
} from "./shader.ts"
