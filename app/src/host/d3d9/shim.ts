import {
  GPU_BUFFER_USAGE_COPY_DST,
  GPU_BUFFER_USAGE_COPY_SRC,
  GPU_BUFFER_USAGE_INDEX,
  GPU_BUFFER_USAGE_UNIFORM,
  GPU_BUFFER_USAGE_VERTEX,
  GPU_SPACE_ARENA,
  GPU_TEXTURE_FORMAT_RGBA8_UNORM,
  GpuCommandRecorder,
  createGpuCommandBuffer,
} from "../../shared/gpu-command.ts"
import { encodeGpuDescriptor } from "../../shared/gpu-pipeline.ts"
import type {
  GpuBindGroupDesc,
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
  D3DCLEAR_STENCIL,
  D3DCLEAR_TARGET,
  D3DCLEAR_ZBUFFER,
  D3DCULL_CCW,
  D3DDEVTYPE_HAL,
  D3DDEVTYPE_REF,
  D3DDEVTYPE_SW,
  D3DDECLTYPE_UNUSED,
  D3DISSUE_BEGIN,
  D3DISSUE_END,
  D3DERR_INVALIDCALL,
  D3DERR_MOREDATA,
  D3DERR_NOTAVAILABLE,
  D3DFMT_A8R8G8B8,
  D3DFMT_INDEX16,
  D3DFMT_INDEX32,
  D3DFMT_VERTEXDATA,
  D3DGETDATA_FLUSH,
  D3DPOOL_DEFAULT,
  D3DPOOL_SCRATCH,
  D3DPOOL_SYSTEMMEM,
  D3DPRIM_TRIANGLEFAN,
  D3DQUERYTYPE_EVENT,
  D3DQUERYTYPE_TIMESTAMP,
  D3DRTYPE_INDEXBUFFER,
  D3DRTYPE_PIXELSHADER,
  D3DRTYPE_SURFACE,
  D3DRTYPE_TEXTURE,
  D3DRTYPE_VERTEXBUFFER,
  D3DRTYPE_VERTEXDECLARATION,
  D3DRTYPE_VERTEXSHADER,
  D3DSAMP_ADDRESSU,
  D3DSAMP_ADDRESSV,
  D3DSAMP_ADDRESSW,
  D3DSAMP_BORDERCOLOR,
  D3DSAMP_DMAPOFFSET,
  D3DSAMP_ELEMENTINDEX,
  D3DSAMP_MAGFILTER,
  D3DSAMP_MAXANISOTROPY,
  D3DSAMP_MAXMIPLEVEL,
  D3DSAMP_MINFILTER,
  D3DSAMP_MIPFILTER,
  D3DSAMP_MIPMAPLODBIAS,
  D3DSAMP_SRGBTEXTURE,
  D3DTADDRESS_WRAP,
  D3DTEXF_POINT,
  D3DRS_SCISSORTESTENABLE,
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
import type { D3D9HandleMetadata, D3D9HandleMetadataPatch, D3D9SharedState } from "./shared.ts"
import {
  buildBindGroupRequests,
  buildPipelineDescriptor,
  buildSamplerDescriptor,
  indexCountFor,
  primitiveTopologyOf,
  vertexCountFor,
} from "./pipeline.ts"
import type { ConstantBufferHandles, VertexStreamState } from "./pipeline.ts"
import { D3D9ShaderLibrary, measureD3D9ShaderBytecode, shaderKeyOf } from "./shader.ts"
import type { D3D9ShaderStageSource } from "./shader.ts"
import type {
  D3DAdapterIdentifier,
  D3DDisplayMode,
  D3DLight9,
  D3DMaterial9,
  D3DPresentParameters,
  D3DRect,
  D3DVertexElement9,
  D3DViewport9,
} from "./structs.ts"
import {
  DEFAULT_ADAPTER_IDENTIFIER,
  DEFAULT_LIGHT9,
  DEFAULT_MATERIAL9,
  DEFAULT_PRESENT_PARAMETERS,
  DEFAULT_VIEWPORT,
  readLight9,
  readMaterial9,
  readMatrix,
  readPresentParameters,
  readRect,
  readVertexElements,
  readViewport,
  writeAdapterIdentifier,
  writeCaps,
  writeClipStatus,
  writeCreationParameters,
  writeDisplayMode,
  writeGammaRamp,
  writeIndexBufferDesc,
  writeLight9,
  writeLockedRect,
  writeMaterial9,
  writeMatrix,
  writePresentParameters,
  writeRasterStatus,
  writeRect,
  writeSurfaceDesc,
  writeVertexBufferDesc,
  writeVertexElement9,
  writeViewport,
  identityMatrix,
} from "./structs.ts"

const f32Scratch = new DataView(new ArrayBuffer(4))
function bitsToFloat(bits: number): number {
  f32Scratch.setUint32(0, bits >>> 0, true)
  return f32Scratch.getFloat32(0, true)
}
function floatToBits(value: number): number {
  f32Scratch.setFloat32(0, value, true)
  return f32Scratch.getUint32(0, true)
}

function encodeVertexElements(elements: ReadonlyArray<D3DVertexElement9>): Uint8Array {
  const bytes = new Uint8Array(elements.length * 8)
  const view = new DataView(bytes.buffer)
  for (let index = 0; index < elements.length; index += 1) {
    const element = elements[index]
    if (!element) {
      continue
    }
    const offset = index * 8
    view.setUint16(offset, element.stream & 0xff_ff, true)
    view.setUint16(offset + 2, element.offset & 0xff_ff, true)
    view.setUint8(offset + 4, element.type & 0xff)
    view.setUint8(offset + 5, element.method & 0xff)
    view.setUint8(offset + 6, element.usage & 0xff)
    view.setUint8(offset + 7, element.usageIndex & 0xff)
  }
  return bytes
}

function decodeVertexElements(bytes: Uint8Array): Array<D3DVertexElement9> {
  const count = Math.floor(bytes.byteLength / 8)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const elements: Array<D3DVertexElement9> = []
  for (let index = 0; index < count; index += 1) {
    const offset = index * 8
    elements.push({
      stream: view.getUint16(offset, true),
      offset: view.getUint16(offset + 2, true),
      type: view.getUint8(offset + 4),
      method: view.getUint8(offset + 5),
      usage: view.getUint8(offset + 6),
      usageIndex: view.getUint8(offset + 7),
    })
  }
  return elements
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
  /**
   * Optional cross-Worker state SAB. Shares handles, refcounts, creation
   * metadata, payload arena, shader registry and Present frame IDs; device
   * render states/stream bindings/constants remain per-Worker local.
   */
  readonly sharedState?: D3D9SharedState
  readonly resolveTrampoline?: D3D9TrampolineResolver
  readonly adapterIdentifier?: D3DAdapterIdentifier
  readonly width?: number
  readonly height?: number
  readonly refreshRate?: number
  readonly onStub?: (record: D3D9StubRecord) => void
  readonly onLog?: (message: string) => void
}

interface ResourceFields {
  readonly devicePtr: number
  readonly resourceType: number
  priority: number
  readonly privateData: Map<string, Uint8Array>
}

function resourceFields(devicePtr: number, resourceType: number): ResourceFields {
  return {
    devicePtr,
    resourceType,
    priority: 0,
    privateData: new Map(),
  }
}

interface LockRegion {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly pitch: number
  readonly flags: number
}

interface SurfaceData extends ResourceFields {
  width: number
  height: number
  format: number
  usage: number
  pool: number
  multiSampleType: number
  multiSampleQuality: number
  readonly texturePtr: number
  textureHandle: number
  readonly level: number
  readonly ownTexture: boolean
  readonly isBackBuffer: boolean
  containerPtr: number
  shadow: number
  readonly shadowSize: number
  lock: LockRegion | null
}

interface TextureData extends ResourceFields {
  readonly width: number
  readonly height: number
  readonly levels: number
  readonly format: number
  readonly usage: number
  readonly pool: number
  readonly surfaces: Map<number, number>
  lod: number
  autoGenFilterType: number
}

interface BufferLock {
  readonly offset: number
  readonly size: number
}

interface VertexBufferData extends ResourceFields {
  readonly size: number
  readonly usage: number
  readonly pool: number
  readonly fvf: number
  readonly shadow: number
  lock: BufferLock | null
}

interface IndexBufferData extends ResourceFields {
  readonly size: number
  readonly usage: number
  readonly pool: number
  readonly format: number
  readonly indexFormat: "uint16" | "uint32"
  readonly bytesPerIndex: number
  readonly shadow: number
  lock: BufferLock | null
}

interface ShaderData extends ResourceFields {
  readonly stage: "vertex" | "pixel"
  readonly key: string
  readonly bytecode: Uint8Array
  source: D3D9ShaderStageSource | null
  moduleRecorded: boolean
}

interface VertexDeclarationData extends ResourceFields {
  readonly elements: ReadonlyArray<D3DVertexElement9>
}

interface QueryData extends ResourceFields {
  readonly queryType: number
  issueCount: number
  beginCount: number
}

interface SwapChainData {
  readonly devicePtr: number
}

interface ConstantShadows {
  readonly vsFloat: Float32Array
  readonly psFloat: Float32Array
  readonly vsBool: Uint32Array
  readonly psBool: Uint32Array
  readonly vsInt: Int32Array
  readonly psInt: Int32Array
}

interface DeviceData {
  ptr: number
  deviceHandle: number
  readonly d3d9Ptr: number
  readonly adapterOrdinal: number
  readonly deviceType: number
  readonly focusWindow: number
  readonly behaviorFlags: number
  present: D3DPresentParameters
  swapChainPtr: number
  backBufferPtr: number
  frameId: number
  inScene: boolean
  renderStates: Map<number, number>
  samplerStates: Map<number, Map<number, number>>
  textureStageStates: Map<number, Map<number, number>>
  textures: Array<number>
  streams: Map<number, VertexStreamState>
  streamFreqs: Map<number, number>
  indices: number
  indicesBaseVertex: number
  vertexShader: number
  pixelShader: number
  vertexDeclaration: number
  fvf: number
  viewport: D3DViewport9
  scissorRect: D3DRect
  transforms: Map<number, Float32Array>
  material: D3DMaterial9
  lights: Map<number, D3DLight9>
  lightEnabled: Map<number, boolean>
  clipPlanes: Map<number, Float32Array>
  renderTargets: Map<number, number>
  depthStencil: number
  cursorBitmap: number
  cursorHotspotX: number
  cursorHotspotY: number
  cursorX: number
  cursorY: number
  cursorVisible: boolean
  softwareVertexProcessing: boolean
  npatchSegments: number
  gammaRamp: Uint16Array
  constantBuffers: ConstantBufferHandles
  constantBufferSizes: ConstantBufferHandles
  shadows: ConstantShadows
  dummyTextureHandle: number
  samplerCache: Map<string, number>
  pipelineCache: Map<string, number>
  bindGroupCache: Map<string, number>
  ownedObjects: Set<number>
}

const DEFAULT_SAMPLER_STATES: Readonly<Record<number, number>> = {
  [D3DSAMP_ADDRESSU]: D3DTADDRESS_WRAP,
  [D3DSAMP_ADDRESSV]: D3DTADDRESS_WRAP,
  [D3DSAMP_ADDRESSW]: D3DTADDRESS_WRAP,
  [D3DSAMP_MAGFILTER]: D3DTEXF_POINT,
  [D3DSAMP_MINFILTER]: D3DTEXF_POINT,
  [D3DSAMP_MIPFILTER]: D3DTEXF_POINT,
  [D3DSAMP_MAXANISOTROPY]: 1,
  [D3DSAMP_SRGBTEXTURE]: 0,
  [D3DSAMP_MAXMIPLEVEL]: 0,
  [D3DSAMP_MIPMAPLODBIAS]: 0,
  [D3DSAMP_BORDERCOLOR]: 0,
  [D3DSAMP_ELEMENTINDEX]: 0,
  [D3DSAMP_DMAPOFFSET]: 0,
}

const DEFAULT_RENDER_STATES: Readonly<Record<number, number>> = {
  7: 1, // ZENABLE TRUE
  8: 3, // FILLMODE SOLID
  14: 1, // ZWRITEENABLE
  15: 0, // ALPHATESTENABLE
  19: 2, // SRCBLEND ONE
  20: 1, // DESTBLEND ZERO
  22: D3DCULL_CCW,
  23: 4, // ZFUNC LESSEQUAL
  24: 0, // ALPHAREF
  25: 8, // ALPHAFUNC ALWAYS
  27: 0, // ALPHABLENDENABLE
  28: 0, // FOGENABLE
  52: 0, // STENCILENABLE
  57: 0, // STENCILREF
  58: 0xff, // STENCILMASK
  59: 0xff, // STENCILWRITEMASK
  128: 0,
  161: 1, // MULTISAMPLEANTIALIAS
  168: 0xf, // COLORWRITEENABLE
  171: 1, // BLENDOP ADD
  174: 0, // SCISSORTESTENABLE
  185: 0, // TWOSIDEDSTENCILMODE
  193: 0xff_ff_ff_ff, // BLENDFACTOR
  194: 0, // SRGBWRITEENABLE
  195: 0, // DEPTHBIAS
  206: 0, // SEPARATEALPHABLENDENABLE
  207: 2, // SRCBLENDALPHA ONE
  208: 1, // DESTBLENDALPHA ZERO
  209: 1, // BLENDOPALPHA ADD
}

function defaultRenderState(state: number): number {
  return DEFAULT_RENDER_STATES[state] ?? 0
}

function makeDeviceShadows(): ConstantShadows {
  return {
    vsFloat: new Float32Array(D3D9_MAX_VERTEX_SHADER_CONST * 4),
    psFloat: new Float32Array(D3D9_MAX_PIXEL_SHADER_CONST * 4),
    vsBool: new Uint32Array(D3D9_MAX_BOOL_CONST * 4),
    psBool: new Uint32Array(D3D9_MAX_BOOL_CONST * 4),
    vsInt: new Int32Array(D3D9_MAX_INT_CONST * 4),
    psInt: new Int32Array(D3D9_MAX_INT_CONST * 4),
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
  private readonly logs = new Set<string>()
  private readonly onStub?: (record: D3D9StubRecord) => void
  private readonly onLog?: (message: string) => void
  private nextAdapterMode: D3DDisplayMode

  constructor(options: D3D9ShimOptions) {
    this.memory = options.memory
    this.allocator = options.allocator
    this.gpuCommands = options.gpuCommands ?? createGpuCommandBuffer()
    this.sharedState = options.sharedState
    this.recorder = new GpuCommandRecorder(this.gpuCommands)
    this.arena = new GpuPayloadArena(this.recorder, this.sharedState)
    this.om = new D3D9ObjectManager({
      memory: this.memory,
      allocator: this.allocator,
      resolveTrampoline: options.resolveTrampoline,
      sharedState: this.sharedState,
      adoptObject: this.sharedState
        ? (interfaceName, metadata, ptr) => this.adoptObject(interfaceName, metadata, ptr)
        : undefined,
    })
    this.shaderLibrary = options.shaderLibrary ?? new D3D9ShaderLibrary()
    this.width = Math.max(1, options.width ?? 640)
    this.height = Math.max(1, options.height ?? 480)
    this.refreshRate = options.refreshRate ?? 60
    this.adapterIdentifier = options.adapterIdentifier ?? DEFAULT_ADAPTER_IDENTIFIER
    this.onStub = options.onStub
    this.onLog = options.onLog
    this.nextAdapterMode = {
      width: this.width,
      height: this.height,
      refreshRate: this.refreshRate,
      format: D3DFMT_A8R8G8B8,
    }
    this.imports = {
      Direct3DCreate9: (sdkVersion = D3D_SDK_VERSION) => this.direct3DCreate9(sdkVersion),
      __d3d9_com_dispatch: (esp: number, slot: number) => this.dispatchEsp(esp, slot),
      __d3d9_com_thiscall: (thisPtr: number, esp: number, slot: number) =>
        this.dispatchThiscallEsp(thisPtr, esp, slot),
    }
  }

  toImportObject(moduleName = "env"): Record<string, Record<string, D3D9Import>> {
    return { [moduleName]: this.imports }
  }

  /**
   * Lifter cdecl host imports. Direct3DCreate9 uses the standard cdecl frame
   * ([esp]=ret, [esp+4]=sdkVersion). __p2w_external_call receives the
   * synthetic import frame from the lifter:
   *   [esp]=lifted ret, [esp+4]=external target, [esp+8]=COM this, [esp+12..]=args.
   */
  toCdeclHostImports(): Readonly<Record<string, (esp: number) => number>> {
    return {
      Direct3DCreate9: (esp: number) =>
        this.direct3DCreate9(this.memory.u32(((esp >>> 0) + 4) >>> 0)),
      __p2w_external_call: (esp: number) => this.dispatchExternalEsp(esp),
    }
  }

  /** Lifter cdecl import object exposing Direct3DCreate9 and __p2w_external_call. */
  toCdeclImportObject(moduleName = "env"): Record<string, Record<string, (esp: number) => number>> {
    return {
      [moduleName]: { ...this.toCdeclHostImports() },
    }
  }

  stubRecords(): ReadonlyArray<D3D9StubRecord> {
    return [...this.stubMap.values()]
  }

  stubCallCount(): number {
    let total = 0
    for (const record of this.stubMap.values()) {
      total += record.count
    }
    return total
  }

  stubDistinctCount(): number {
    return this.stubMap.size
  }

  private recordStub(
    interfaceName: string,
    slot: number,
    methodName: string,
    reason: string
  ): void {
    const key = `${interfaceName}.${methodName}`
    const existing = this.stubMap.get(key)
    if (existing) {
      existing.count += 1
      return
    }
    const record: D3D9StubRecord = { interfaceName, methodName, slot, reason, count: 1 }
    this.stubMap.set(key, record)
    this.onStub?.(record)
    this.logOnce(`stub:${key}`, `d3d9 stub ${key}#${slot}: ${reason}`)
  }

  private logOnce(key: string, message: string): void {
    if (this.logs.has(key)) {
      return
    }
    this.logs.add(key)
    this.onLog?.(message)
  }

  direct3DCreate9(sdkVersion: number = D3D_SDK_VERSION): number {
    return this.recorder.withProducerLock(() => this.direct3DCreate9Locked(sdkVersion))
  }

  private direct3DCreate9Locked(sdkVersion: number): number {
    if (sdkVersion !== D3D_SDK_VERSION) {
      this.logOnce(
        `sdk:${sdkVersion}`,
        `Direct3DCreate9: unexpected D3D_SDK_VERSION ${sdkVersion} (expected ${D3D_SDK_VERSION})`
      )
      return 0
    }
    const record = this.createTrackedObject<{ adapter: number }>("IDirect3D9", { adapter: 0 })
    return record.ptr
  }

  invokeCom(thisPtr: number, slot: number, ...args: Array<number>): number {
    return this.recorder.withProducerLock(() => {
      const record = this.om.lookup(thisPtr)
      if (!record) {
        return E_NOINTERFACE
      }
      return this.dispatchMethod(record.interfaceName, slot, thisPtr, args)
    })
  }

  invokeMethod(
    interfaceName: D3D9InterfaceName,
    thisPtr: number,
    methodName: string,
    ...args: Array<number>
  ): number {
    const slot = slotOf(interfaceName, methodName)
    if (slot < 0) {
      throw new Error(`unknown method ${interfaceName}::${methodName}`)
    }
    return this.dispatchMethod(interfaceName, slot, thisPtr, args)
  }

  /** Linux/GCC i386 COM ABI: this at [esp+4], args at [esp+8..]. */
  dispatchEsp(esp: number, slot: number, argWords = 16): number {
    return this.recorder.withProducerLock(() => {
      const thisPtr = this.memory.u32(esp + 4)
      const record = this.om.lookup(thisPtr)
      if (!record) {
        return E_NOINTERFACE
      }
      return this.dispatchFromStack(record.interfaceName, slot, esp, argWords)
    })
  }

  dispatchFromStack(
    interfaceName: D3D9InterfaceName,
    slot: number,
    esp: number,
    argWords = 16
  ): number {
    return this.recorder.withProducerLock(() => {
      const thisPtr = this.memory.u32(esp + 4)
      const args: Array<number> = []
      for (let index = 0; index < argWords; index += 1) {
        const ptr = esp + 8 + index * 4
        if (ptr + 4 > this.memory.byteLength) {
          args.push(0)
        } else {
          args.push(this.memory.u32(ptr))
        }
      }
      return this.dispatchMethod(interfaceName, slot, thisPtr, args)
    })
  }

  /**
   * Lifter external-call adapter for env.__p2w_external_call:
   *   [esp]=lifted ret, [esp+4]=target, [esp+8]=this, [esp+12..]=method args.
   * Derives the interface from the this-pointer object first so slot-only
   * resolver addresses can collide across interfaces. Unknown targets never
   * throw; they record a stub and return E_NOTIMPL/E_NOINTERFACE.
   */
  dispatchExternalEsp(esp: number, argWords = 16): number {
    return this.recorder.withProducerLock(() => {
      const sp = esp >>> 0
      const readWord = (address: number): number => {
        const ptr = address >>> 0
        return ptr + 4 <= this.memory.byteLength ? this.memory.u32(ptr) : 0
      }
      const target = readWord((sp + 4) >>> 0) >>> 0
      const thisPtr = readWord((sp + 8) >>> 0) >>> 0
      const record = this.om.lookup(thisPtr)
      if (!record) {
        this.logOnce(
          `external:this:${thisPtr.toString(16)}`,
          `__p2w_external_call: unknown this pointer 0x${thisPtr.toString(16)} (target 0x${target.toString(16)})`
        )
        return E_NOINTERFACE
      }
      const resolved = this.om.resolveTrampolineSlot(target, record.interfaceName)
      if (!resolved || resolved.interfaceName !== record.interfaceName) {
        this.recordStub(
          record.interfaceName,
          -1,
          `external_target_0x${target.toString(16)}`,
          `unknown external trampoline target 0x${target.toString(16)}`
        )
        return E_NOTIMPL
      }
      const args: Array<number> = []
      for (let index = 0; index < argWords; index += 1) {
        args.push(readWord((sp + 12 + index * 4) >>> 0))
      }
      return this.dispatchMethod(record.interfaceName, resolved.slot, thisPtr, args)
    })
  }

  /** MSVC thiscall adapter: this passed separately (ecx), args at [esp+4..]. */
  dispatchThiscallEsp(thisPtr: number, esp: number, slot: number, argWords = 16): number {
    return this.recorder.withProducerLock(() => {
      const record = this.om.lookup(thisPtr)
      if (!record) {
        return E_NOINTERFACE
      }
      const args: Array<number> = []
      for (let index = 0; index < argWords; index += 1) {
        const ptr = esp + 4 + index * 4
        if (ptr + 4 > this.memory.byteLength) {
          args.push(0)
        } else {
          args.push(this.memory.u32(ptr))
        }
      }
      return this.dispatchMethod(record.interfaceName, slot, thisPtr, args)
    })
  }

  dispatchMethod(
    interfaceName: D3D9InterfaceName,
    slot: number,
    thisPtr: number,
    args: ReadonlyArray<number>
  ): number {
    return this.recorder.withProducerLock(() =>
      this.dispatchMethodLocked(interfaceName, slot, thisPtr, args)
    )
  }

  private dispatchMethodLocked(
    interfaceName: D3D9InterfaceName,
    slot: number,
    thisPtr: number,
    args: ReadonlyArray<number>
  ): number {
    const methodName = methodNameOf(interfaceName, slot)
    const record = this.om.lookup(thisPtr)
    if (!record || record.interfaceName !== interfaceName) {
      return E_NOINTERFACE
    }
    if (methodName === undefined) {
      this.recordStub(
        interfaceName,
        slot,
        `slot_${slot}`,
        "vtable slot beyond interface definition"
      )
      return E_NOTIMPL
    }
    const arg = (index: number): number => args[index] ?? 0
    if (methodName === "QueryInterface") {
      // d3d9.h: QueryInterface(REFIID riid=0, void** ppvObject=1).
      // Keep a single-argument shorthand for direct invokeCom unit callers.
      const ppvObject = args.length === 1 ? arg(0) : arg(1)
      if (ppvObject === 0) {
        return D3DERR_INVALIDCALL
      }
      this.memory.setU32(ppvObject, thisPtr)
      this.om.addRef(thisPtr)
      return S_OK
    }
    if (methodName === "AddRef") {
      return this.om.addRef(thisPtr)
    }
    if (methodName === "Release") {
      return this.releaseObject(thisPtr)
    }
    switch (interfaceName) {
      case "IDirect3D9":
        return this.dispatchDirect3D9(record, slot, methodName, arg)
      case "IDirect3DDevice9":
        return this.dispatchDevice9(record, slot, methodName, arg)
      case "IDirect3DSwapChain9":
        return this.dispatchSwapChain(asObjectRecord<SwapChainData>(record), slot, methodName, arg)
      case "IDirect3DTexture9":
        return this.dispatchTexture(asObjectRecord<TextureData>(record), slot, methodName, arg)
      case "IDirect3DCubeTexture9":
      case "IDirect3DVolumeTexture9":
        return this.dispatchOtherTexture(record, slot, methodName, arg)
      case "IDirect3DSurface9":
        return this.dispatchSurface(asObjectRecord<SurfaceData>(record), slot, methodName, arg)
      case "IDirect3DVertexBuffer9":
        return this.dispatchVertexBuffer(
          asObjectRecord<VertexBufferData>(record),
          slot,
          methodName,
          arg
        )
      case "IDirect3DIndexBuffer9":
        return this.dispatchIndexBuffer(
          asObjectRecord<IndexBufferData>(record),
          slot,
          methodName,
          arg
        )
      case "IDirect3DVertexShader9":
      case "IDirect3DPixelShader9":
        return this.dispatchShader(asObjectRecord<ShaderData>(record), slot, methodName, arg)
      case "IDirect3DVertexDeclaration9":
        return this.dispatchVertexDeclaration(
          asObjectRecord<VertexDeclarationData>(record),
          slot,
          methodName,
          arg
        )
      case "IDirect3DQuery9":
        return this.dispatchQuery(asObjectRecord<QueryData>(record), slot, methodName, arg)
      case "IDirect3DStateBlock9":
        if (methodName === "Capture" || methodName === "Apply") {
          this.recordStub(
            interfaceName,
            slot,
            methodName,
            "state blocks are unused by shaderapivk source"
          )
          return S_OK
        }
        return this.dispatchResourceCore(record, slot, methodName, arg, 0) ?? E_NOTIMPL
      default:
        this.recordStub(interfaceName, slot, methodName, "interface not handled")
        return E_NOTIMPL
    }
  }

  private releaseObject(ptr: number): number {
    const record = this.om.lookup(ptr)
    if (!record) {
      return 0
    }
    const destroyed = this.om.release(ptr)
    if (destroyed) {
      this.cleanupObject(destroyed)
      return 0
    }
    return record.refCount
  }

  private releaseChildObject(ptr: number): void {
    if (ptr === 0) {
      return
    }
    const destroyed = this.om.release(ptr)
    if (destroyed) {
      this.cleanupObject(destroyed)
    }
  }

  private cleanupObject(record: D3D9ObjectRecord): void {
    switch (record.interfaceName) {
      case "IDirect3DDevice9": {
        const device = this.devices.get(record.ptr)
        if (device) {
          // The device owns its swap chain (including the back buffer) and all
          // resources created through it; releasing them avoids leaking live
          // COM records when the app only releases IDirect3DDevice9.
          this.releaseChildObject(device.swapChainPtr)
          for (const ownedPtr of device.ownedObjects) {
            this.releaseChildObject(ownedPtr)
          }
          device.ownedObjects.clear()
          this.recorder.recordDestroyResource(device.constantBuffers.vsFloat)
          this.recorder.recordDestroyResource(device.constantBuffers.vsBool)
          this.recorder.recordDestroyResource(device.constantBuffers.vsInt)
          this.recorder.recordDestroyResource(device.constantBuffers.psFloat)
          this.recorder.recordDestroyResource(device.constantBuffers.psBool)
          this.recorder.recordDestroyResource(device.constantBuffers.psInt)
          this.recorder.recordDestroyResource(device.dummyTextureHandle)
          this.devices.delete(record.ptr)
        }
        break
      }
      case "IDirect3DTexture9": {
        const data = asObjectRecord<TextureData>(record).data
        // Cached level surfaces hold the texture's implicit reference; drop
        // them when the texture itself is destroyed.
        for (const surfacePtr of data.surfaces.values()) {
          this.releaseChildObject(surfacePtr)
        }
        data.surfaces.clear()
        this.recorder.recordDestroyResource(record.handle)
        this.sharedState?.clearTextureSurfaces(record.handle)
        break
      }
      case "IDirect3DSurface9": {
        const surface = asObjectRecord<SurfaceData>(record).data
        if (surface.ownTexture && surface.textureHandle !== 0) {
          this.recorder.recordDestroyResource(surface.textureHandle)
        }
        if (surface.shadow !== 0) {
          this.allocator.free(surface.shadow)
          surface.shadow = 0
        }
        break
      }
      case "IDirect3DVertexBuffer9": {
        const data = asObjectRecord<VertexBufferData>(record).data
        this.recorder.recordDestroyResource(record.handle)
        this.allocator.free(data.shadow)
        break
      }
      case "IDirect3DIndexBuffer9": {
        const data = asObjectRecord<IndexBufferData>(record).data
        this.recorder.recordDestroyResource(record.handle)
        this.allocator.free(data.shadow)
        break
      }
      case "IDirect3DVertexShader9":
      case "IDirect3DPixelShader9":
        this.recorder.recordDestroyResource(record.handle)
        break
      default:
        break
    }
  }

  private dispatchResourceCore(
    record: D3D9ObjectRecord,
    _slot: number,
    methodName: string,
    arg: (index: number) => number,
    _extra: number
  ): number | undefined {
    const data = asObjectRecord<ResourceFields>(record).data
    switch (methodName) {
      case "GetDevice": {
        const out = arg(0)
        if (out !== 0) {
          this.memory.setU32(out, data.devicePtr)
          if (data.devicePtr !== 0) {
            this.om.addRef(data.devicePtr)
          }
        }
        return S_OK
      }
      case "SetPrivateData": {
        const guidPtr = arg(0)
        const dataPtr = arg(1)
        const size = arg(2) >>> 0
        if (guidPtr === 0 || size > 65_536) {
          return D3DERR_INVALIDCALL
        }
        const key = this.readGuid(guidPtr)
        const bytes =
          dataPtr !== 0 && size > 0 ? this.memory.readBytes(dataPtr, size) : new Uint8Array(0)
        data.privateData.set(key, bytes)
        return S_OK
      }
      case "GetPrivateData": {
        const guidPtr = arg(0)
        const dataPtr = arg(1)
        const sizePtr = arg(2)
        if (guidPtr === 0 || sizePtr === 0) {
          return D3DERR_INVALIDCALL
        }
        const key = this.readGuid(guidPtr)
        const stored = data.privateData.get(key)
        const capacity = this.memory.u32(sizePtr) >>> 0
        if (!stored) {
          this.memory.setU32(sizePtr, 0)
          return D3DERR_NOTAVAILABLE
        }
        this.memory.setU32(sizePtr, stored.byteLength)
        if (dataPtr === 0 || capacity < stored.byteLength) {
          return D3DERR_MOREDATA
        }
        this.memory.writeBytes(dataPtr, stored)
        return S_OK
      }
      case "FreePrivateData": {
        const guidPtr = arg(0)
        if (guidPtr !== 0) {
          data.privateData.delete(this.readGuid(guidPtr))
        }
        return S_OK
      }
      case "SetPriority": {
        const previous = data.priority
        data.priority = arg(0) >>> 0
        this.syncObjectMetadata(record)
        return previous
      }
      case "GetPriority":
        return data.priority >>> 0
      case "PreLoad":
        return 0
      case "GetType":
        return data.resourceType
      default:
        return undefined
    }
  }

  private readGuid(ptr: number): string {
    const bytes = this.memory.readBytes(ptr, 16)
    return [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("")
  }

  private dispatchDirect3D9(
    record: D3D9ObjectRecord,
    slot: number,
    methodName: string,
    arg: (index: number) => number
  ): number {
    switch (methodName) {
      case "RegisterSoftwareDevice":
        this.recordStub("IDirect3D9", slot, methodName, "software rasterizer plugin not used")
        return S_OK
      case "GetAdapterCount":
        return 1
      case "GetAdapterIdentifier": {
        const out = arg(2)
        if (out === 0) {
          return D3DERR_INVALIDCALL
        }
        writeAdapterIdentifier(this.memory, out, this.adapterIdentifier)
        return S_OK
      }
      case "GetAdapterModeCount":
        return 1
      case "EnumAdapterModes": {
        const modeIndex = arg(2)
        const out = arg(3)
        if (out === 0) {
          return D3DERR_INVALIDCALL
        }
        if (modeIndex !== 0) {
          return D3DERR_INVALIDCALL
        }
        writeDisplayMode(this.memory, out, this.nextAdapterMode)
        return S_OK
      }
      case "GetAdapterDisplayMode": {
        const out = arg(1)
        if (out === 0) {
          return D3DERR_INVALIDCALL
        }
        writeDisplayMode(this.memory, out, this.nextAdapterMode)
        return S_OK
      }
      case "CheckDeviceType": {
        const checkType = arg(1)
        const displayFormat = arg(2)
        const backBufferFormat = arg(3)
        if (checkType !== D3DDEVTYPE_HAL && checkType !== D3DDEVTYPE_REF) {
          return D3DERR_NOTAVAILABLE
        }
        if (!formatInfo(displayFormat) || !formatInfo(backBufferFormat)) {
          return D3DERR_NOTAVAILABLE
        }
        return S_OK
      }
      case "CheckDeviceFormat": {
        const checkFormat = arg(5)
        if (!formatInfo(checkFormat)) {
          return D3DERR_NOTAVAILABLE
        }
        return S_OK
      }
      case "CheckDeviceMultiSampleType": {
        const multiSampleType = arg(4)
        const qualityPtr = arg(5)
        if (multiSampleType !== 0) {
          return D3DERR_NOTAVAILABLE
        }
        if (qualityPtr !== 0) {
          this.memory.setU32(qualityPtr, 1)
        }
        return S_OK
      }
      case "CheckDepthStencilMatch": {
        const depthFormat = arg(4)
        if (!isDepthFormat(depthFormat)) {
          return D3DERR_NOTAVAILABLE
        }
        return S_OK
      }
      case "CheckDeviceFormatConversion": {
        if (!formatInfo(arg(2)) || !formatInfo(arg(3))) {
          return D3DERR_NOTAVAILABLE
        }
        return S_OK
      }
      case "GetDeviceCaps": {
        const out = arg(2)
        if (out === 0) {
          return D3DERR_INVALIDCALL
        }
        writeCaps(this.memory, out)
        return S_OK
      }
      case "CreateDevice": {
        const adapter = arg(0)
        const deviceType = arg(1)
        const focusWindow = arg(2)
        const behaviorFlags = arg(3)
        const presentPtr = arg(4)
        const outDevice = arg(5)
        if (outDevice === 0) {
          return D3DERR_INVALIDCALL
        }
        if (adapter !== 0) {
          return D3DERR_NOTAVAILABLE
        }
        if (
          deviceType !== D3DDEVTYPE_HAL &&
          deviceType !== D3DDEVTYPE_REF &&
          deviceType !== D3DDEVTYPE_SW
        ) {
          return D3DERR_NOTAVAILABLE
        }
        const present =
          presentPtr !== 0
            ? readPresentParameters(this.memory, presentPtr)
            : DEFAULT_PRESENT_PARAMETERS
        const width = Math.max(1, present.backBufferWidth || this.width)
        const height = Math.max(1, present.backBufferHeight || this.height)
        const normalizedPresent: D3DPresentParameters = {
          ...present,
          backBufferWidth: width,
          backBufferHeight: height,
          backBufferFormat: present.backBufferFormat || D3DFMT_A8R8G8B8,
          backBufferCount: Math.max(1, present.backBufferCount || 1),
        }
        const deviceHandle = this.om.allocateGpuHandle()
        const deviceData = this.createDeviceData(
          record.ptr,
          adapter,
          deviceType,
          focusWindow,
          behaviorFlags,
          normalizedPresent,
          deviceHandle
        )
        const deviceRecord = this.createTrackedObject<DeviceData>("IDirect3DDevice9", deviceData, {
          handle: deviceHandle,
        })
        deviceData.ptr = deviceRecord.ptr
        this.devices.set(deviceRecord.ptr, deviceData)
        const swapChainRecord = this.createTrackedObject<SwapChainData>("IDirect3DSwapChain9", {
          devicePtr: deviceRecord.ptr,
        })
        deviceData.swapChainPtr = swapChainRecord.ptr
        const backBufferRecord = this.createSurfaceObject(
          deviceData,
          width,
          height,
          normalizedPresent.backBufferFormat,
          0,
          D3DPOOL_DEFAULT,
          0,
          0,
          {
            texturePtr: 0,
            textureHandle: 0,
            level: 0,
            ownTexture: false,
            isBackBuffer: true,
            containerPtr: swapChainRecord.ptr,
          }
        )
        deviceData.backBufferPtr = backBufferRecord.ptr
        this.syncObjectMetadata(deviceRecord)
        this.memory.setU32(outDevice, deviceRecord.ptr)
        return S_OK
      }
      default:
        this.recordStub("IDirect3D9", slot, methodName, "not implemented in D3D9->WebGPU shim v1")
        return E_NOTIMPL
    }
  }

  private makeDeviceData(
    ptr: number,
    deviceHandle: number,
    d3d9Ptr: number,
    adapterOrdinal: number,
    deviceType: number,
    focusWindow: number,
    behaviorFlags: number,
    present: D3DPresentParameters,
    constantBuffers: ConstantBufferHandles,
    constantBufferSizes: ConstantBufferHandles,
    dummyTextureHandle: number,
    frameId: number
  ): DeviceData {
    return {
      ptr,
      deviceHandle,
      d3d9Ptr,
      adapterOrdinal,
      deviceType,
      focusWindow,
      behaviorFlags,
      present,
      swapChainPtr: 0,
      backBufferPtr: 0,
      frameId,
      inScene: false,
      renderStates: new Map(),
      samplerStates: new Map(),
      textureStageStates: new Map(),
      textures: new Array<number>(D3D9_MAX_TEXTURE_STAGES).fill(0),
      streams: new Map(),
      streamFreqs: new Map(),
      indices: 0,
      indicesBaseVertex: 0,
      vertexShader: 0,
      pixelShader: 0,
      vertexDeclaration: 0,
      fvf: 0,
      viewport: {
        ...DEFAULT_VIEWPORT,
        x: 0,
        y: 0,
        width: present.backBufferWidth,
        height: present.backBufferHeight,
      },
      scissorRect: { x1: 0, y1: 0, x2: present.backBufferWidth, y2: present.backBufferHeight },
      transforms: new Map(),
      material: DEFAULT_MATERIAL9,
      lights: new Map(),
      lightEnabled: new Map(),
      clipPlanes: new Map(),
      renderTargets: new Map(),
      depthStencil: 0,
      cursorBitmap: 0,
      cursorHotspotX: 0,
      cursorHotspotY: 0,
      cursorX: 0,
      cursorY: 0,
      cursorVisible: true,
      softwareVertexProcessing: false,
      npatchSegments: 0,
      gammaRamp: new Uint16Array(768),
      constantBuffers,
      constantBufferSizes,
      shadows: makeDeviceShadows(),
      dummyTextureHandle,
      samplerCache: new Map(),
      pipelineCache: new Map(),
      bindGroupCache: new Map(),
      ownedObjects: new Set(),
    }
  }

  private createDeviceData(
    d3d9Ptr: number,
    adapterOrdinal: number,
    deviceType: number,
    focusWindow: number,
    behaviorFlags: number,
    present: D3DPresentParameters,
    deviceHandle: number
  ): DeviceData {
    const bufferUsage =
      GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST | GPU_BUFFER_USAGE_COPY_SRC
    const vsFloat = this.om.allocateGpuHandle()
    const vsBool = this.om.allocateGpuHandle()
    const vsInt = this.om.allocateGpuHandle()
    const psFloat = this.om.allocateGpuHandle()
    const psBool = this.om.allocateGpuHandle()
    const psInt = this.om.allocateGpuHandle()
    const vsFloatSize = D3D9_MAX_VERTEX_SHADER_CONST * 16
    const psFloatSize = D3D9_MAX_PIXEL_SHADER_CONST * 16
    const boolSize = D3D9_MAX_BOOL_CONST * 16
    const intSize = D3D9_MAX_INT_CONST * 16
    this.recorder.recordCreateBuffer(vsFloat, vsFloatSize, bufferUsage)
    this.recorder.recordCreateBuffer(vsBool, boolSize, bufferUsage)
    this.recorder.recordCreateBuffer(vsInt, intSize, bufferUsage)
    this.recorder.recordCreateBuffer(psFloat, psFloatSize, bufferUsage)
    this.recorder.recordCreateBuffer(psBool, boolSize, bufferUsage)
    this.recorder.recordCreateBuffer(psInt, intSize, bufferUsage)
    const dummyTextureHandle = this.om.allocateGpuHandle()
    this.recorder.recordCreateTexture(dummyTextureHandle, 1, 1, GPU_TEXTURE_FORMAT_RGBA8_UNORM, 1)
    const white = new Uint8Array([0xff, 0xff, 0xff, 0xff])
    const whitePayload = this.arena.write(white)
    this.recorder.recordWriteTexture(
      dummyTextureHandle,
      whitePayload.offset,
      whitePayload.length,
      0,
      0,
      1,
      1,
      GPU_SPACE_ARENA
    )
    const constantBuffers: ConstantBufferHandles = {
      vsFloat,
      vsBool,
      vsInt,
      psFloat,
      psBool,
      psInt,
    }
    const constantBufferSizes: ConstantBufferHandles = {
      vsFloat: vsFloatSize,
      vsBool: boolSize,
      vsInt: intSize,
      psFloat: psFloatSize,
      psBool: boolSize,
      psInt: intSize,
    }
    return this.makeDeviceData(
      0,
      deviceHandle,
      d3d9Ptr,
      adapterOrdinal,
      deviceType,
      focusWindow,
      behaviorFlags,
      present,
      constantBuffers,
      constantBufferSizes,
      dummyTextureHandle,
      0
    )
  }

  private logSharedStateError(key: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    this.logOnce(`shared-state:${key}`, `D3D9 shared state: ${message}`)
  }

  private createTrackedObject<T>(
    interfaceName: D3D9InterfaceName,
    data: T,
    options?: D3D9CreateObjectOptions
  ): D3D9ObjectRecord<T> {
    const record = this.om.createObject<T>(interfaceName, data, options)
    this.syncObjectMetadata(record)
    return record
  }

  private fillResourceMetadata(patch: D3D9HandleMetadataPatch, data: ResourceFields): void {
    patch.devicePtr = data.devicePtr
    patch.deviceHandle = this.devices.get(data.devicePtr)?.deviceHandle ?? 0
    patch.resourceType = data.resourceType
    patch.priority = data.priority
  }

  /**
   * Mirrors the object's current creation/resource metadata into the shared
   * handle table. Called on creation and on mutations visible to other
   * Workers (locks, shader registration, texture levels, query counters).
   */
  private syncObjectMetadata(record: D3D9ObjectRecord): void {
    const shared = this.sharedState
    if (!shared) {
      return
    }
    const existing = shared.readHandle(record.handle)
    if (!existing) {
      return
    }
    const patch: D3D9HandleMetadataPatch = {
      gpuHandle: record.handle,
      wasmPtr: record.ptr,
    }
    switch (record.interfaceName) {
      case "IDirect3D9": {
        const data = asObjectRecord<{ adapter: number }>(record).data
        patch.adapter = data.adapter | 0
        patch.d3d9Ptr = record.ptr
        break
      }
      case "IDirect3DDevice9": {
        const data = asObjectRecord<DeviceData>(record).data
        patch.deviceHandle = data.deviceHandle
        patch.d3d9Ptr = data.d3d9Ptr
        patch.adapterOrdinal = data.adapterOrdinal
        patch.deviceType = data.deviceType
        patch.focusWindow = data.focusWindow
        patch.behaviorFlags = data.behaviorFlags
        patch.swapChainPtr = data.swapChainPtr
        patch.backBufferPtr = data.backBufferPtr
        patch.frameId = data.frameId
        patch.vsFloatHandle = data.constantBuffers.vsFloat
        patch.vsBoolHandle = data.constantBuffers.vsBool
        patch.vsIntHandle = data.constantBuffers.vsInt
        patch.psFloatHandle = data.constantBuffers.psFloat
        patch.psBoolHandle = data.constantBuffers.psBool
        patch.psIntHandle = data.constantBuffers.psInt
        patch.dummyTextureHandle = data.dummyTextureHandle
        patch.vsFloatSize = data.constantBufferSizes.vsFloat
        patch.psFloatSize = data.constantBufferSizes.psFloat
        patch.boolSize = data.constantBufferSizes.vsBool
        patch.intSize = data.constantBufferSizes.vsInt
        patch.presentWidth = data.present.backBufferWidth
        patch.presentHeight = data.present.backBufferHeight
        patch.presentFormat = data.present.backBufferFormat
        patch.presentCount = data.present.backBufferCount
        patch.presentSwapEffect = data.present.swapEffect
        patch.presentWindowed = data.present.windowed
        patch.presentMultiSampleType = data.present.multiSampleType
        patch.presentMultiSampleQuality = data.present.multiSampleQuality
        patch.presentHDeviceWindow = data.present.hDeviceWindow
        patch.presentEnableAutoDepthStencil = data.present.enableAutoDepthStencil
        patch.presentAutoDepthStencilFormat = data.present.autoDepthStencilFormat
        patch.presentFlags = data.present.flags
        patch.presentFullScreenRefreshRateInHz = data.present.fullScreenRefreshRateInHz
        patch.presentPresentationInterval = data.present.presentationInterval
        break
      }
      case "IDirect3DSwapChain9": {
        const data = asObjectRecord<SwapChainData>(record).data
        patch.devicePtr = data.devicePtr
        break
      }
      case "IDirect3DSurface9": {
        const data = asObjectRecord<SurfaceData>(record).data
        this.fillResourceMetadata(patch, data)
        patch.width = data.width
        patch.height = data.height
        patch.format = data.format
        patch.usage = data.usage
        patch.pool = data.pool
        patch.multiSampleType = data.multiSampleType
        patch.multiSampleQuality = data.multiSampleQuality
        patch.texturePtr = data.texturePtr
        patch.textureHandle = data.textureHandle
        patch.level = data.level
        patch.ownTexture = data.ownTexture ? 1 : 0
        patch.isBackBuffer = data.isBackBuffer ? 1 : 0
        patch.containerPtr = data.containerPtr
        patch.shadow = data.shadow
        patch.shadowSize = data.shadowSize
        patch.lockActive = data.lock ? 1 : 0
        patch.lockOffset = 0
        patch.lockSize = 0
        patch.lockX = data.lock?.x ?? 0
        patch.lockY = data.lock?.y ?? 0
        patch.lockWidth = data.lock?.width ?? 0
        patch.lockHeight = data.lock?.height ?? 0
        patch.lockPitch = data.lock?.pitch ?? 0
        patch.lockFlags = data.lock?.flags ?? 0
        break
      }
      case "IDirect3DTexture9": {
        const data = asObjectRecord<TextureData>(record).data
        this.fillResourceMetadata(patch, data)
        patch.width = data.width
        patch.height = data.height
        patch.levels = data.levels
        patch.format = data.format
        patch.usage = data.usage
        patch.pool = data.pool
        patch.lod = data.lod
        patch.autoGenFilterType = data.autoGenFilterType
        for (const [level, surfacePtr] of data.surfaces) {
          try {
            shared.registerTextureSurface(record.handle, level, surfacePtr)
          } catch (error) {
            this.logSharedStateError(`surface-map:${record.handle}`, error)
          }
        }
        break
      }
      case "IDirect3DCubeTexture9":
      case "IDirect3DVolumeTexture9": {
        const data = asObjectRecord<ResourceFields>(record).data
        this.fillResourceMetadata(patch, data)
        break
      }
      case "IDirect3DVertexBuffer9": {
        const data = asObjectRecord<VertexBufferData>(record).data
        this.fillResourceMetadata(patch, data)
        patch.size = data.size
        patch.usage = data.usage
        patch.pool = data.pool
        patch.fvf = data.fvf
        patch.shadow = data.shadow
        patch.lockActive = data.lock ? 1 : 0
        patch.lockOffset = data.lock?.offset ?? 0
        patch.lockSize = data.lock?.size ?? 0
        break
      }
      case "IDirect3DIndexBuffer9": {
        const data = asObjectRecord<IndexBufferData>(record).data
        this.fillResourceMetadata(patch, data)
        patch.size = data.size
        patch.usage = data.usage
        patch.pool = data.pool
        patch.format = data.format
        patch.indexFormat = data.indexFormat === "uint32" ? 2 : 1
        patch.bytesPerIndex = data.bytesPerIndex
        patch.shadow = data.shadow
        patch.lockActive = data.lock ? 1 : 0
        patch.lockOffset = data.lock?.offset ?? 0
        patch.lockSize = data.lock?.size ?? 0
        break
      }
      case "IDirect3DVertexShader9":
      case "IDirect3DPixelShader9": {
        const data = asObjectRecord<ShaderData>(record).data
        this.fillResourceMetadata(patch, data)
        patch.shaderStage = data.stage === "vertex" ? 1 : 2
        patch.moduleRecorded = data.moduleRecorded ? 1 : 0
        let keyPtr = existing.keyPtr
        let keyLen = existing.keyLen
        let bytecodePtr = existing.bytecodePtr
        let bytecodeLen = existing.bytecodeLen
        let sourcePtr = existing.sourcePtr
        let sourceLen = existing.sourceLen
        let sourceRegistered = existing.shaderSourceRegistered
        if (data.source) {
          try {
            const registration = shared.registerShaderSource(data.stage, data.key, data.source)
            keyPtr = registration.keyPtr
            keyLen = registration.keyLen
            sourcePtr = registration.sourcePtr
            sourceLen = registration.sourceLen
            sourceRegistered = 1
          } catch (error) {
            this.logSharedStateError(`shader-registry:${record.handle}`, error)
          }
          if (sourcePtr === 0) {
            try {
              const sourceBytes = new TextEncoder().encode(JSON.stringify(data.source))
              const sourceAllocation = shared.allocSharedBytes(sourceBytes)
              sourcePtr = sourceAllocation.offset
              sourceLen = sourceAllocation.length
            } catch (error) {
              this.logSharedStateError(`shader-source:${record.handle}`, error)
            }
          }
        }
        if (keyPtr === 0 && data.key.length > 0) {
          try {
            const keyAllocation = shared.writeSharedString(data.key)
            keyPtr = keyAllocation.offset
            keyLen = keyAllocation.length
          } catch (error) {
            this.logSharedStateError(`shader-key:${record.handle}`, error)
          }
        }
        if (
          data.bytecode.byteLength > 0 &&
          (bytecodePtr === 0 || bytecodeLen !== data.bytecode.byteLength)
        ) {
          try {
            const bytecodeAllocation = shared.allocSharedBytes(data.bytecode)
            bytecodePtr = bytecodeAllocation.offset
            bytecodeLen = bytecodeAllocation.length
          } catch (error) {
            this.logSharedStateError(`shader-bytecode:${record.handle}`, error)
          }
        }
        patch.keyPtr = keyPtr
        patch.keyLen = keyLen
        patch.bytecodePtr = bytecodePtr
        patch.bytecodeLen = bytecodeLen
        patch.sourcePtr = sourcePtr
        patch.sourceLen = sourceLen
        patch.shaderSourceRegistered = sourceRegistered
        break
      }
      case "IDirect3DVertexDeclaration9": {
        const data = asObjectRecord<VertexDeclarationData>(record).data
        this.fillResourceMetadata(patch, data)
        let elementPtr = existing.vertexElementPtr
        let elementCount = existing.vertexElementCount
        if (
          data.elements.length > 0 &&
          (elementPtr === 0 || elementCount !== data.elements.length)
        ) {
          try {
            const bytes = encodeVertexElements(data.elements)
            const allocation = shared.allocSharedBytes(bytes)
            elementPtr = allocation.offset
            elementCount = data.elements.length
          } catch (error) {
            this.logSharedStateError(`vertex-elements:${record.handle}`, error)
          }
        } else if (data.elements.length === 0) {
          elementPtr = 0
          elementCount = 0
        }
        patch.vertexElementPtr = elementPtr
        patch.vertexElementCount = elementCount
        break
      }
      case "IDirect3DQuery9": {
        const data = asObjectRecord<QueryData>(record).data
        this.fillResourceMetadata(patch, data)
        patch.queryType = data.queryType
        patch.queryIssueCount = data.issueCount
        patch.queryBeginCount = data.beginCount
        break
      }
      case "IDirect3DStateBlock9": {
        const data = asObjectRecord<ResourceFields>(record).data
        this.fillResourceMetadata(patch, data)
        break
      }
      default:
        break
    }
    shared.updateHandle(record.handle, patch)
  }

  private adoptObject(
    interfaceName: D3D9InterfaceName,
    metadata: D3D9HandleMetadata,
    ptr: number
  ): object | undefined {
    const shared = this.sharedState
    if (!shared) {
      return undefined
    }
    const makeResourceFields = (): ResourceFields => {
      const fields = resourceFields(metadata.devicePtr, metadata.resourceType)
      fields.priority = metadata.priority | 0
      return fields
    }
    switch (interfaceName) {
      case "IDirect3D9":
        return { adapter: metadata.adapter | 0 }
      case "IDirect3DDevice9": {
        const present: D3DPresentParameters = {
          backBufferWidth: metadata.presentWidth || this.width,
          backBufferHeight: metadata.presentHeight || this.height,
          backBufferFormat: metadata.presentFormat || D3DFMT_A8R8G8B8,
          backBufferCount: Math.max(1, metadata.presentCount || 1),
          multiSampleType: metadata.presentMultiSampleType,
          multiSampleQuality: metadata.presentMultiSampleQuality,
          swapEffect: metadata.presentSwapEffect,
          hDeviceWindow: metadata.presentHDeviceWindow,
          windowed: metadata.presentWindowed,
          enableAutoDepthStencil: metadata.presentEnableAutoDepthStencil,
          autoDepthStencilFormat: metadata.presentAutoDepthStencilFormat,
          flags: metadata.presentFlags,
          fullScreenRefreshRateInHz: metadata.presentFullScreenRefreshRateInHz,
          presentationInterval: metadata.presentPresentationInterval,
        }
        const constantBuffers: ConstantBufferHandles = {
          vsFloat: metadata.vsFloatHandle,
          vsBool: metadata.vsBoolHandle,
          vsInt: metadata.vsIntHandle,
          psFloat: metadata.psFloatHandle,
          psBool: metadata.psBoolHandle,
          psInt: metadata.psIntHandle,
        }
        const constantBufferSizes: ConstantBufferHandles = {
          vsFloat: metadata.vsFloatSize,
          vsBool: metadata.boolSize,
          vsInt: metadata.intSize,
          psFloat: metadata.psFloatSize,
          psBool: metadata.boolSize,
          psInt: metadata.intSize,
        }
        const device = this.makeDeviceData(
          ptr,
          metadata.gpuHandle,
          metadata.d3d9Ptr,
          metadata.adapterOrdinal,
          metadata.deviceType,
          metadata.focusWindow,
          metadata.behaviorFlags,
          present,
          constantBuffers,
          constantBufferSizes,
          metadata.dummyTextureHandle,
          metadata.frameId
        )
        device.swapChainPtr = metadata.swapChainPtr
        device.backBufferPtr = metadata.backBufferPtr
        this.devices.set(ptr, device)
        return device
      }
      case "IDirect3DSwapChain9":
        return { devicePtr: metadata.devicePtr } satisfies SwapChainData
      case "IDirect3DSurface9": {
        const lock = metadata.lockActive
          ? {
              x: metadata.lockX,
              y: metadata.lockY,
              width: metadata.lockWidth,
              height: metadata.lockHeight,
              pitch: metadata.lockPitch,
              flags: metadata.lockFlags,
            }
          : null
        const surface: SurfaceData = {
          ...makeResourceFields(),
          width: metadata.width || 1,
          height: metadata.height || 1,
          format: metadata.format,
          usage: metadata.usage,
          pool: metadata.pool,
          multiSampleType: metadata.multiSampleType,
          multiSampleQuality: metadata.multiSampleQuality,
          texturePtr: metadata.texturePtr,
          textureHandle: metadata.textureHandle,
          level: metadata.level,
          ownTexture: metadata.ownTexture !== 0,
          isBackBuffer: metadata.isBackBuffer !== 0,
          containerPtr: metadata.containerPtr,
          shadow: metadata.shadow,
          shadowSize:
            metadata.shadowSize ||
            surfaceByteSize(metadata.format, metadata.width || 1, metadata.height || 1),
          lock,
        }
        return surface
      }
      case "IDirect3DTexture9": {
        const levels = Math.max(1, metadata.levels || 1)
        const texture: TextureData = {
          ...makeResourceFields(),
          width: metadata.width || 1,
          height: metadata.height || 1,
          levels,
          format: metadata.format,
          usage: metadata.usage,
          pool: metadata.pool,
          surfaces: new Map(),
          lod: metadata.lod || levels,
          autoGenFilterType: metadata.autoGenFilterType || 2,
        }
        return texture
      }
      case "IDirect3DCubeTexture9":
      case "IDirect3DVolumeTexture9":
        return makeResourceFields()
      case "IDirect3DVertexBuffer9": {
        const buffer: VertexBufferData = {
          ...makeResourceFields(),
          size: metadata.size,
          usage: metadata.usage,
          pool: metadata.pool,
          fvf: metadata.fvf,
          shadow: metadata.shadow,
          lock: metadata.lockActive
            ? { offset: metadata.lockOffset, size: metadata.lockSize }
            : null,
        }
        return buffer
      }
      case "IDirect3DIndexBuffer9": {
        const bytesPerIndex = metadata.bytesPerIndex || (metadata.indexFormat === 2 ? 4 : 2)
        const buffer: IndexBufferData = {
          ...makeResourceFields(),
          size: metadata.size,
          usage: metadata.usage,
          pool: metadata.pool,
          format: metadata.format,
          indexFormat: metadata.indexFormat === 2 || bytesPerIndex === 4 ? "uint32" : "uint16",
          bytesPerIndex,
          shadow: metadata.shadow,
          lock: metadata.lockActive
            ? { offset: metadata.lockOffset, size: metadata.lockSize }
            : null,
        }
        return buffer
      }
      case "IDirect3DVertexShader9":
      case "IDirect3DPixelShader9": {
        const stage: "vertex" | "pixel" =
          metadata.shaderStage === 2
            ? "pixel"
            : metadata.shaderStage === 1
              ? "vertex"
              : interfaceName === "IDirect3DPixelShader9"
                ? "pixel"
                : "vertex"
        let bytecode: Uint8Array = new Uint8Array(0)
        if (metadata.bytecodeLen > 0) {
          try {
            bytecode = shared.readSharedBytes(metadata.bytecodePtr, metadata.bytecodeLen)
          } catch {
            bytecode = new Uint8Array(0)
          }
        }
        let key = ""
        if (metadata.keyLen > 0) {
          try {
            key = shared.readSharedString(metadata.keyPtr, metadata.keyLen)
          } catch {
            key = ""
          }
        }
        if (!key && bytecode.byteLength > 0) {
          key = shaderKeyOf(bytecode)
        }
        let source: D3D9ShaderStageSource | null = null
        if (metadata.sourceLen > 0) {
          try {
            source = shared.readShaderSource(metadata.sourcePtr, metadata.sourceLen)
          } catch {
            source = null
          }
        }
        if (source && key) {
          this.registerLocalShaderSource(stage, key, source)
        } else if (key) {
          source = this.resolveShaderSource(stage, key, bytecode)
        }
        const shader: ShaderData = {
          ...makeResourceFields(),
          stage,
          key,
          bytecode,
          source,
          moduleRecorded: metadata.moduleRecorded !== 0,
        }
        return shader
      }
      case "IDirect3DVertexDeclaration9": {
        let elements: Array<D3DVertexElement9> = []
        if (metadata.vertexElementCount > 0 && metadata.vertexElementPtr > 0) {
          try {
            const bytes = shared.readSharedBytes(
              metadata.vertexElementPtr,
              metadata.vertexElementCount * 8
            )
            elements = decodeVertexElements(bytes)
          } catch {
            elements = []
          }
        }
        const declaration: VertexDeclarationData = {
          ...makeResourceFields(),
          elements,
        }
        return declaration
      }
      case "IDirect3DQuery9": {
        const query: QueryData = {
          ...makeResourceFields(),
          queryType: metadata.queryType,
          issueCount: metadata.queryIssueCount,
          beginCount: metadata.queryBeginCount,
        }
        return query
      }
      case "IDirect3DStateBlock9":
        return makeResourceFields()
      default:
        return undefined
    }
  }

  private recordDevicePresent(device: DeviceData, deviceHandle: number): void {
    if (this.sharedState) {
      const frameId = this.sharedState.nextFrameId()
      device.frameId = frameId
      this.sharedState.recordFramePresented(frameId)
      if (deviceHandle !== 0) {
        this.om.updateSharedMetadata(deviceHandle, { frameId })
      }
      this.recorder.recordPresent(frameId)
      return
    }
    device.frameId = (device.frameId + 1) >>> 0
    this.recorder.recordPresent(device.frameId)
  }

  private resetDeviceState(device: DeviceData): void {
    device.renderStates.clear()
    device.samplerStates.clear()
    device.textureStageStates.clear()
    device.textures.fill(0)
    device.streams.clear()
    device.streamFreqs.clear()
    device.indices = 0
    device.indicesBaseVertex = 0
    device.vertexShader = 0
    device.pixelShader = 0
    device.vertexDeclaration = 0
    device.fvf = 0
    device.viewport = {
      x: 0,
      y: 0,
      width: device.present.backBufferWidth,
      height: device.present.backBufferHeight,
      minZ: 0,
      maxZ: 1,
    }
    device.scissorRect = {
      x1: 0,
      y1: 0,
      x2: device.present.backBufferWidth,
      y2: device.present.backBufferHeight,
    }
    device.transforms.clear()
    device.material = DEFAULT_MATERIAL9
    device.lights.clear()
    device.lightEnabled.clear()
    device.clipPlanes.clear()
    device.renderTargets.clear()
    device.depthStencil = 0
    device.inScene = false
    device.shadows.vsFloat.fill(0)
    device.shadows.psFloat.fill(0)
    device.shadows.vsBool.fill(0)
    device.shadows.psBool.fill(0)
    device.shadows.vsInt.fill(0)
    device.shadows.psInt.fill(0)
  }

  private deviceOf(record: D3D9ObjectRecord): DeviceData {
    const fields = asObjectRecord<ResourceFields>(record).data
    let device = this.devices.get(fields.devicePtr)
    if (!device && this.sharedState && fields.devicePtr !== 0) {
      this.om.lookup(fields.devicePtr)
      device = this.devices.get(fields.devicePtr)
    }
    if (!device) {
      throw new Error(`object 0x${record.ptr.toString(16)} has no live device`)
    }
    return device
  }

  private createSurfaceObject(
    device: DeviceData,
    width: number,
    height: number,
    format: number,
    usage: number,
    pool: number,
    multiSampleType: number,
    multiSampleQuality: number,
    options: {
      readonly texturePtr: number
      readonly textureHandle: number
      readonly level: number
      readonly ownTexture: boolean
      readonly isBackBuffer: boolean
      readonly containerPtr: number
    }
  ): D3D9ObjectRecord<SurfaceData> {
    const data: SurfaceData = {
      ...resourceFields(device.ptr, D3DRTYPE_SURFACE),
      width,
      height,
      format,
      usage,
      pool,
      multiSampleType,
      multiSampleQuality,
      texturePtr: options.texturePtr,
      textureHandle: options.textureHandle,
      level: options.level,
      ownTexture: options.ownTexture,
      isBackBuffer: options.isBackBuffer,
      containerPtr: options.containerPtr,
      shadow: 0,
      shadowSize: surfaceByteSize(format, width, height),
      lock: null,
    }
    const record = this.createTrackedObject<SurfaceData>("IDirect3DSurface9", data)
    device.ownedObjects.add(record.ptr)
    return record
  }

  private dispatchDevice9(
    record: D3D9ObjectRecord,
    slot: number,
    methodName: string,
    arg: (index: number) => number
  ): number {
    const device = this.devices.get(record.ptr)
    if (!device) {
      return D3DERR_INVALIDCALL
    }
    const resourceCore = this.dispatchResourceCore(record, slot, methodName, arg, 0)
    if (resourceCore !== undefined) {
      return resourceCore
    }
    switch (methodName) {
      case "TestCooperativeLevel":
        return S_OK
      case "GetAvailableTextureMem":
        return 256 * 1024 * 1024
      case "EvictManagedResources":
        return S_OK
      case "GetDirect3D": {
        const out = arg(0)
        if (out !== 0) {
          this.memory.setU32(out, device.d3d9Ptr)
          if (device.d3d9Ptr !== 0) {
            this.om.addRef(device.d3d9Ptr)
          }
        }
        return S_OK
      }
      case "GetDeviceCaps": {
        const out = arg(0)
        if (out === 0) {
          return D3DERR_INVALIDCALL
        }
        writeCaps(this.memory, out)
        return S_OK
      }
      case "GetDisplayMode": {
        const out = arg(1)
        if (out === 0) {
          return D3DERR_INVALIDCALL
        }
        writeDisplayMode(this.memory, out, {
          width: device.present.backBufferWidth,
          height: device.present.backBufferHeight,
          refreshRate: this.refreshRate,
          format: device.present.backBufferFormat,
        })
        return S_OK
      }
      case "GetCreationParameters": {
        const out = arg(0)
        if (out === 0) {
          return D3DERR_INVALIDCALL
        }
        writeCreationParameters(this.memory, out, {
          adapterOrdinal: device.adapterOrdinal,
          deviceType: device.deviceType,
          hFocusWindow: device.focusWindow,
          behaviorFlags: device.behaviorFlags,
        })
        return S_OK
      }
      case "SetCursorProperties": {
        device.cursorHotspotX = arg(0)
        device.cursorHotspotY = arg(1)
        device.cursorBitmap = arg(2)
        return S_OK
      }
      case "SetCursorPosition": {
        device.cursorX = arg(0) | 0
        device.cursorY = arg(1) | 0
        return 0
      }
      case "ShowCursor": {
        const wasVisible = device.cursorVisible
        device.cursorVisible = arg(0) !== 0
        return wasVisible ? 1 : 0
      }
      case "CreateAdditionalSwapChain": {
        const out = arg(1)
        if (out === 0) {
          return D3DERR_INVALIDCALL
        }
        const swap = this.createTrackedObject<SwapChainData>("IDirect3DSwapChain9", {
          devicePtr: record.ptr,
        })
        this.memory.setU32(out, swap.ptr)
        this.recordStub(
          "IDirect3DDevice9",
          slot,
          methodName,
          "additional swap chains share the Render Worker canvas"
        )
        return S_OK
      }
      case "GetSwapChain": {
        const index = arg(0)
        const out = arg(1)
        if (index !== 0 || out === 0) {
          return D3DERR_INVALIDCALL
        }
        this.memory.setU32(out, device.swapChainPtr)
        if (device.swapChainPtr !== 0) {
          this.om.addRef(device.swapChainPtr)
        }
        return S_OK
      }
      case "GetNumberOfSwapChains":
        return 1
      case "Reset": {
        const paramsPtr = arg(0)
        if (paramsPtr === 0) {
          return D3DERR_INVALIDCALL
        }
        const present = readPresentParameters(this.memory, paramsPtr)
        const width = Math.max(1, present.backBufferWidth || device.present.backBufferWidth)
        const height = Math.max(1, present.backBufferHeight || device.present.backBufferHeight)
        device.present = {
          ...present,
          backBufferWidth: width,
          backBufferHeight: height,
          backBufferFormat: present.backBufferFormat || device.present.backBufferFormat,
          backBufferCount: Math.max(1, present.backBufferCount || 1),
        }
        const backBuffer = this.om.lookup<SurfaceData>(device.backBufferPtr)
        if (backBuffer) {
          backBuffer.data.width = width
          backBuffer.data.height = height
          backBuffer.data.format = device.present.backBufferFormat
          this.syncObjectMetadata(backBuffer)
        }
        this.resetDeviceState(device)
        this.syncObjectMetadata(record)
        this.recorder.recordResize(width, height)
        return S_OK
      }
      case "Present": {
        this.recordDevicePresent(device, record.handle)
        return S_OK
      }
      case "GetBackBuffer": {
        const swapIndex = arg(0)
        const backIndex = arg(1)
        const out = arg(3)
        if (swapIndex !== 0 || out === 0) {
          return D3DERR_INVALIDCALL
        }
        if (backIndex >= Math.max(1, device.present.backBufferCount)) {
          return D3DERR_INVALIDCALL
        }
        this.memory.setU32(out, device.backBufferPtr)
        this.om.addRef(device.backBufferPtr)
        return S_OK
      }
      case "GetRasterStatus": {
        // Device9::GetRasterStatus(pRasterStatus) takes a single out pointer.
        const out = arg(0)
        if (out === 0) {
          return D3DERR_INVALIDCALL
        }
        writeRasterStatus(this.memory, out, true, 0)
        return S_OK
      }
      case "SetDialogBoxMode":
        this.recordStub("IDirect3DDevice9", slot, methodName, "dialog box mode is a no-op")
        return S_OK
      case "SetGammaRamp": {
        const rampPtr = arg(2)
        if (rampPtr !== 0) {
          const bytes = this.memory.readBytes(rampPtr, 1536)
          const view = new DataView(bytes.buffer)
          for (let index = 0; index < 768; index += 1) {
            device.gammaRamp[index] = view.getUint16(index * 2, true)
          }
        }
        return 0
      }
      case "GetGammaRamp": {
        const out = arg(1)
        if (out !== 0) {
          writeGammaRamp(this.memory, out)
        }
        return 0
      }
      case "CreateTexture":
        return this.handleCreateTexture(device, slot, arg)
      case "CreateVolumeTexture":
      case "CreateCubeTexture": {
        // d3d9.h 0-based arg indices: Cube ppCubeTexture=5, Volume ppVolumeTexture=7.
        const out = arg(methodName === "CreateCubeTexture" ? 5 : 7)
        if (out !== 0) {
          this.memory.setU32(out, 0)
        }
        this.recordStub(
          "IDirect3DDevice9",
          slot,
          methodName,
          "cube/volume textures not yet implemented (2D Texture9 path is available)"
        )
        return D3DERR_NOTAVAILABLE
      }
      case "CreateVertexBuffer":
        return this.handleCreateVertexBuffer(device, slot, arg)
      case "CreateIndexBuffer":
        return this.handleCreateIndexBuffer(device, slot, arg)
      case "CreateRenderTarget": {
        const width = arg(0)
        const height = arg(1)
        const format = arg(2)
        const multiSample = arg(3)
        const quality = arg(4)
        // d3d9.h: CreateRenderTarget(..., Lockable, ppSurface=6, pSharedHandle=7)
        const out = arg(6)
        if (out === 0 || width === 0 || height === 0) {
          return D3DERR_INVALIDCALL
        }
        const gpuCode = gpuFormatCode(format)
        if (gpuCode === null) {
          return D3DERR_NOTAVAILABLE
        }
        const handle = this.om.allocateGpuHandle()
        this.recorder.recordCreateTexture(handle, width, height, gpuCode, 1)
        const data: SurfaceData = {
          ...resourceFields(device.ptr, D3DRTYPE_SURFACE),
          width,
          height,
          format,
          usage: D3DUSAGE_RENDERTARGET,
          pool: D3DPOOL_DEFAULT,
          multiSampleType: multiSample,
          multiSampleQuality: quality,
          texturePtr: 0,
          textureHandle: handle,
          level: 0,
          ownTexture: true,
          isBackBuffer: false,
          containerPtr: record.ptr,
          shadow: 0,
          shadowSize: surfaceByteSize(format, width, height),
          lock: null,
        }
        const surfaceRecord = this.createTrackedObject<SurfaceData>("IDirect3DSurface9", data, {
          handle,
        })
        device.ownedObjects.add(surfaceRecord.ptr)
        this.memory.setU32(out, surfaceRecord.ptr)
        return S_OK
      }
      case "CreateDepthStencilSurface": {
        const width = arg(0)
        const height = arg(1)
        const format = arg(2)
        const multiSample = arg(3)
        const quality = arg(4)
        // d3d9.h: CreateDepthStencilSurface(..., Discard, ppSurface=6, pSharedHandle=7)
        const out = arg(6)
        if (out === 0 || width === 0 || height === 0 || !isDepthFormat(format)) {
          return D3DERR_INVALIDCALL
        }
        const gpuCode = gpuFormatCode(format)
        if (gpuCode === null) {
          return D3DERR_NOTAVAILABLE
        }
        const handle = this.om.allocateGpuHandle()
        this.recorder.recordCreateTexture(handle, width, height, gpuCode, 1)
        const data: SurfaceData = {
          ...resourceFields(device.ptr, D3DRTYPE_SURFACE),
          width,
          height,
          format,
          usage: D3DUSAGE_DEPTHSTENCIL,
          pool: D3DPOOL_DEFAULT,
          multiSampleType: multiSample,
          multiSampleQuality: quality,
          texturePtr: 0,
          textureHandle: handle,
          level: 0,
          ownTexture: true,
          isBackBuffer: false,
          containerPtr: record.ptr,
          shadow: 0,
          shadowSize: surfaceByteSize(format, width, height),
          lock: null,
        }
        const surfaceRecord = this.createTrackedObject<SurfaceData>("IDirect3DSurface9", data, {
          handle,
        })
        device.ownedObjects.add(surfaceRecord.ptr)
        this.memory.setU32(out, surfaceRecord.ptr)
        return S_OK
      }
      case "UpdateSurface":
      case "UpdateTexture":
      case "GetRenderTargetData":
      case "GetFrontBufferData":
      case "StretchRect": {
        const stubReason =
          methodName === "StretchRect"
            ? "StretchRect blit/copy not yet wired to GPU commands"
            : `${methodName} synchronous readback/copy not yet wired (async mapAsync pending)`
        this.recordStub("IDirect3DDevice9", slot, methodName, stubReason)
        return E_NOTIMPL
      }
      case "CreateOffscreenPlainSurface":
        return this.handleCreateOffscreenSurface(device, slot, arg)
      case "SetRenderTarget": {
        const index = arg(0)
        const surfacePtr = arg(1)
        if (index >= 4) {
          return D3DERR_INVALIDCALL
        }
        if (surfacePtr !== 0) {
          const surface = this.om.lookup<SurfaceData>(surfacePtr)
          if (!surface || surface.interfaceName !== "IDirect3DSurface9") {
            return D3DERR_INVALIDCALL
          }
          device.renderTargets.set(index, surfacePtr)
        } else {
          device.renderTargets.delete(index)
        }
        if (index === 0) {
          this.logOnce(
            "rt-offscreen",
            "SetRenderTarget(0, offscreen) is shadowed only; draws still target the canvas backbuffer"
          )
        }
        return S_OK
      }
      case "GetRenderTarget": {
        const index = arg(0)
        const out = arg(1)
        if (out === 0) {
          return D3DERR_INVALIDCALL
        }
        const target = device.renderTargets.get(index) ?? (index === 0 ? device.backBufferPtr : 0)
        if (target === 0) {
          return D3DERR_INVALIDCALL
        }
        this.memory.setU32(out, target)
        this.om.addRef(target)
        return S_OK
      }
      case "SetDepthStencilSurface": {
        const surfacePtr = arg(0)
        if (surfacePtr !== 0) {
          const surface = this.om.lookup<SurfaceData>(surfacePtr)
          if (!surface || surface.interfaceName !== "IDirect3DSurface9") {
            return D3DERR_INVALIDCALL
          }
          device.depthStencil = surfacePtr
        } else {
          device.depthStencil = 0
        }
        this.logOnce(
          "depth-attach",
          "depth/stencil surfaces are shadowed; render pass depth attachment is pending"
        )
        return S_OK
      }
      case "GetDepthStencilSurface": {
        const out = arg(0)
        if (out === 0 || device.depthStencil === 0) {
          return D3DERR_INVALIDCALL
        }
        this.memory.setU32(out, device.depthStencil)
        this.om.addRef(device.depthStencil)
        return S_OK
      }
      case "BeginScene":
        device.inScene = true
        return S_OK
      case "EndScene":
        device.inScene = false
        return S_OK
      case "Clear": {
        const rectCount = arg(0)
        const rectPtr = arg(1)
        const flags = arg(2)
        const color = arg(3)
        if ((flags & D3DCLEAR_TARGET) !== 0) {
          this.recorder.recordClear(packD3DColorToGpuRgba(color))
        }
        if ((flags & (D3DCLEAR_ZBUFFER | D3DCLEAR_STENCIL)) !== 0) {
          this.recordStub(
            "IDirect3DDevice9",
            slot,
            methodName,
            "depth/stencil clear is not attached to the WebGPU render pass yet"
          )
        }
        if (rectCount > 0 && rectPtr !== 0) {
          this.logOnce("clear-rects", "Clear with D3DRECT list treats the clear as full-target")
        }
        return S_OK
      }
      case "SetTransform": {
        const state = arg(0)
        const matrixPtr = arg(1)
        if (matrixPtr === 0) {
          return D3DERR_INVALIDCALL
        }
        device.transforms.set(state, new Float32Array(readMatrix(this.memory, matrixPtr)))
        return S_OK
      }
      case "GetTransform": {
        const state = arg(0)
        const out = arg(1)
        if (out === 0) {
          return D3DERR_INVALIDCALL
        }
        writeMatrix(this.memory, out, device.transforms.get(state) ?? identityMatrix())
        return S_OK
      }
      case "MultiplyTransform": {
        const state = arg(0)
        const matrixPtr = arg(1)
        if (matrixPtr === 0) {
          return D3DERR_INVALIDCALL
        }
        const incoming = readMatrix(this.memory, matrixPtr)
        const current = device.transforms.get(state) ?? identityMatrix()
        const result = new Float32Array(16)
        for (let row = 0; row < 4; row += 1) {
          for (let col = 0; col < 4; col += 1) {
            let sum = 0
            for (let k = 0; k < 4; k += 1) {
              sum += (current[row * 4 + k] ?? 0) * (incoming[k * 4 + col] ?? 0)
            }
            result[row * 4 + col] = sum
          }
        }
        device.transforms.set(state, result)
        return S_OK
      }
      case "SetViewport": {
        const viewportPtr = arg(0)
        if (viewportPtr === 0) {
          return D3DERR_INVALIDCALL
        }
        device.viewport = readViewport(this.memory, viewportPtr)
        return S_OK
      }
      case "GetViewport": {
        const out = arg(0)
        if (out === 0) {
          return D3DERR_INVALIDCALL
        }
        writeViewport(this.memory, out, device.viewport)
        return S_OK
      }
      case "SetMaterial": {
        const ptr = arg(0)
        if (ptr !== 0) {
          device.material = readMaterial9(this.memory, ptr)
        }
        return S_OK
      }
      case "GetMaterial": {
        const out = arg(0)
        if (out !== 0) {
          writeMaterial9(this.memory, out, device.material)
        }
        return S_OK
      }
      case "SetLight": {
        const index = arg(0)
        const ptr = arg(1)
        if (ptr !== 0) {
          device.lights.set(index, readLight9(this.memory, ptr))
        }
        return S_OK
      }
      case "GetLight": {
        const index = arg(0)
        const out = arg(1)
        if (out !== 0) {
          writeLight9(this.memory, out, device.lights.get(index) ?? DEFAULT_LIGHT9)
        }
        return S_OK
      }
      case "LightEnable": {
        device.lightEnabled.set(arg(0), arg(1) !== 0)
        return S_OK
      }
      case "GetLightEnable": {
        const out = arg(1)
        if (out !== 0) {
          this.memory.setU32(out, device.lightEnabled.get(arg(0)) ? 1 : 0)
        }
        return S_OK
      }
      case "SetClipPlane": {
        const index = arg(0)
        const ptr = arg(1)
        if (ptr === 0) {
          return D3DERR_INVALIDCALL
        }
        const bytes = this.memory.readBytes(ptr, 16)
        device.clipPlanes.set(index, new Float32Array(bytes.buffer, 0, 4))
        return S_OK
      }
      case "GetClipPlane": {
        const index = arg(0)
        const out = arg(1)
        if (out === 0) {
          return D3DERR_INVALIDCALL
        }
        const plane = device.clipPlanes.get(index) ?? new Float32Array(4)
        this.memory.writeBytes(out, new Uint8Array(plane.buffer, plane.byteOffset, 16))
        return S_OK
      }
      case "SetRenderState": {
        device.renderStates.set(arg(0), arg(1) >>> 0)
        return S_OK
      }
      case "GetRenderState": {
        const state = arg(0)
        const out = arg(1)
        if (out !== 0) {
          this.memory.setU32(out, device.renderStates.get(state) ?? defaultRenderState(state))
        }
        return S_OK
      }
      case "CreateStateBlock":
      case "BeginStateBlock":
      case "EndStateBlock": {
        this.recordStub(
          "IDirect3DDevice9",
          slot,
          methodName,
          "state block API is unused by shaderapivk"
        )
        if (methodName === "CreateStateBlock" || methodName === "EndStateBlock") {
          const out = arg(methodName === "CreateStateBlock" ? 1 : 0)
          if (out !== 0) {
            this.memory.setU32(out, 0)
          }
        }
        return E_NOTIMPL
      }
      case "SetClipStatus": {
        this.logOnce("clipstatus", "SetClipStatus is shadow-only/no-op")
        return S_OK
      }
      case "GetClipStatus": {
        const out = arg(0)
        if (out !== 0) {
          writeClipStatus(this.memory, out)
        }
        return S_OK
      }
      case "GetTexture": {
        const stage = arg(0)
        const out = arg(1)
        if (stage >= D3D9_MAX_TEXTURE_STAGES) {
          return D3DERR_INVALIDCALL
        }
        const texture = device.textures[stage] ?? 0
        if (out !== 0) {
          this.memory.setU32(out, texture)
          if (texture !== 0) {
            this.om.addRef(texture)
          }
        }
        return S_OK
      }
      case "SetTexture": {
        const stage = arg(0)
        const texture = arg(1)
        if (stage >= D3D9_MAX_TEXTURE_STAGES) {
          return D3DERR_INVALIDCALL
        }
        if (texture !== 0) {
          const textureRecord = this.om.lookup(texture)
          if (!textureRecord) {
            return D3DERR_INVALIDCALL
          }
        }
        device.textures[stage] = texture
        return S_OK
      }
      case "GetTextureStageState": {
        const stage = arg(0)
        const type = arg(1)
        const out = arg(2)
        if (out !== 0) {
          this.memory.setU32(out, device.textureStageStates.get(stage)?.get(type) ?? 0)
        }
        return S_OK
      }
      case "SetTextureStageState": {
        const stage = arg(0)
        const type = arg(1)
        const value = arg(2) >>> 0
        const map = device.textureStageStates.get(stage) ?? new Map<number, number>()
        map.set(type, value)
        device.textureStageStates.set(stage, map)
        return S_OK
      }
      case "GetSamplerState": {
        const stage = arg(0)
        const type = arg(1)
        const out = arg(2)
        if (out !== 0) {
          const value =
            device.samplerStates.get(stage)?.get(type) ?? DEFAULT_SAMPLER_STATES[type] ?? 0
          this.memory.setU32(out, value >>> 0)
        }
        return S_OK
      }
      case "SetSamplerState": {
        const stage = arg(0)
        const type = arg(1)
        const value = arg(2) >>> 0
        if (stage >= D3D9_MAX_TEXTURE_STAGES) {
          return D3DERR_INVALIDCALL
        }
        const map = device.samplerStates.get(stage) ?? new Map<number, number>()
        map.set(type, value)
        device.samplerStates.set(stage, map)
        return S_OK
      }
      case "ValidateDevice": {
        const out = arg(0)
        if (out !== 0) {
          this.memory.setU32(out, 1)
        }
        return S_OK
      }
      case "SetPaletteEntries":
      case "SetCurrentTexturePalette":
        this.logOnce("palette", "palette APIs are no-ops (shaders sample textures directly)")
        return S_OK
      case "GetPaletteEntries": {
        const out = arg(1)
        if (out !== 0) {
          this.memory.writeBytes(out, new Uint8Array(1024))
        }
        return S_OK
      }
      case "GetCurrentTexturePalette": {
        const out = arg(0)
        if (out !== 0) {
          this.memory.setU32(out, 0)
        }
        return S_OK
      }
      case "SetScissorRect": {
        const ptr = arg(0)
        if (ptr === 0) {
          return D3DERR_INVALIDCALL
        }
        device.scissorRect = readRect(this.memory, ptr)
        return S_OK
      }
      case "GetScissorRect": {
        const out = arg(0)
        if (out !== 0) {
          writeRect(this.memory, out, device.scissorRect)
        }
        return S_OK
      }
      case "SetSoftwareVertexProcessing":
        device.softwareVertexProcessing = arg(0) !== 0
        return S_OK
      case "GetSoftwareVertexProcessing":
        return device.softwareVertexProcessing ? 1 : 0
      case "SetNPatchMode":
        device.npatchSegments = bitsToFloat(arg(0))
        return 0
      case "GetNPatchMode":
        return floatToBits(device.npatchSegments)
      case "DrawPrimitive": {
        const primitiveType = arg(0)
        const startVertex = arg(1)
        const primitiveCount = arg(2)
        return this.recordDraw(device, slot, methodName, {
          indexed: false,
          primitiveType,
          startVertex,
          primitiveCount,
        })
      }
      case "DrawIndexedPrimitive": {
        const primitiveType = arg(0)
        const drawBaseVertexIndex = arg(1) | 0
        const minVertexIndex = arg(2)
        const numVertices = arg(3)
        const startIndex = arg(4)
        const primitiveCount = arg(5)
        void minVertexIndex
        void numVertices
        // D3D9 adds SetIndices' base vertex to DrawIndexedPrimitive's BaseVertexIndex.
        const baseVertexIndex = (drawBaseVertexIndex + (device.indicesBaseVertex | 0)) | 0
        return this.recordDraw(device, slot, methodName, {
          indexed: true,
          primitiveType,
          baseVertexIndex,
          startIndex,
          primitiveCount,
        })
      }
      case "DrawPrimitiveUP":
      case "DrawIndexedPrimitiveUP": {
        this.recordStub(
          "IDirect3DDevice9",
          slot,
          methodName,
          "user-pointer draws are stubbed; source uses DrawIndexedPrimitive with buffers"
        )
        return S_OK
      }
      case "ProcessVertices": {
        this.recordStub(
          "IDirect3DDevice9",
          slot,
          methodName,
          "ProcessVertices stream-out not implemented"
        )
        return E_NOTIMPL
      }
      case "CreateVertexDeclaration":
        return this.handleCreateVertexDeclaration(device, slot, arg)
      case "SetVertexDeclaration": {
        const declPtr = arg(0)
        if (declPtr !== 0) {
          const decl = this.om.lookup(declPtr)
          if (!decl || decl.interfaceName !== "IDirect3DVertexDeclaration9") {
            return D3DERR_INVALIDCALL
          }
        }
        device.vertexDeclaration = declPtr
        return S_OK
      }
      case "GetVertexDeclaration": {
        const out = arg(0)
        if (out !== 0) {
          this.memory.setU32(out, device.vertexDeclaration)
          if (device.vertexDeclaration !== 0) {
            this.om.addRef(device.vertexDeclaration)
          }
        }
        return S_OK
      }
      case "SetFVF":
        device.fvf = arg(0) >>> 0
        this.logOnce(
          "fvf",
          "SetFVF stores the FVF; vertex declarations are the supported input path"
        )
        return S_OK
      case "GetFVF": {
        const out = arg(0)
        if (out !== 0) {
          this.memory.setU32(out, device.fvf)
        }
        return S_OK
      }
      case "CreateVertexShader":
        return this.handleCreateShader(device, slot, "vertex", arg(0), arg(1))
      case "CreatePixelShader":
        return this.handleCreateShader(device, slot, "pixel", arg(0), arg(1))
      case "SetVertexShader": {
        const ptr = arg(0)
        if (ptr !== 0) {
          const shader = this.om.lookup(ptr)
          if (!shader || shader.interfaceName !== "IDirect3DVertexShader9") {
            return D3DERR_INVALIDCALL
          }
        }
        device.vertexShader = ptr
        return S_OK
      }
      case "SetPixelShader": {
        const ptr = arg(0)
        if (ptr !== 0) {
          const shader = this.om.lookup(ptr)
          if (!shader || shader.interfaceName !== "IDirect3DPixelShader9") {
            return D3DERR_INVALIDCALL
          }
        }
        device.pixelShader = ptr
        return S_OK
      }
      case "GetVertexShader": {
        const out = arg(0)
        if (out !== 0) {
          this.memory.setU32(out, device.vertexShader)
          if (device.vertexShader !== 0) {
            this.om.addRef(device.vertexShader)
          }
        }
        return S_OK
      }
      case "GetPixelShader": {
        const out = arg(0)
        if (out !== 0) {
          this.memory.setU32(out, device.pixelShader)
          if (device.pixelShader !== 0) {
            this.om.addRef(device.pixelShader)
          }
        }
        return S_OK
      }
      case "SetVertexShaderConstantF":
        return this.uploadFloatConstants(device, "vertex", arg(0), arg(1), arg(2))
      case "SetPixelShaderConstantF":
        return this.uploadFloatConstants(device, "pixel", arg(0), arg(1), arg(2))
      case "SetVertexShaderConstantB":
        return this.uploadBoolConstants(device, "vertex", arg(0), arg(1), arg(2))
      case "SetPixelShaderConstantB":
        return this.uploadBoolConstants(device, "pixel", arg(0), arg(1), arg(2))
      case "SetVertexShaderConstantI":
        return this.uploadIntConstants(device, "vertex", arg(0), arg(1), arg(2))
      case "SetPixelShaderConstantI":
        return this.uploadIntConstants(device, "pixel", arg(0), arg(1), arg(2))
      case "GetVertexShaderConstantF":
        return this.downloadFloatConstants(device, "vertex", arg(0), arg(1), arg(2))
      case "GetPixelShaderConstantF":
        return this.downloadFloatConstants(device, "pixel", arg(0), arg(1), arg(2))
      case "GetVertexShaderConstantB":
        return this.downloadBoolConstants(device, "vertex", arg(0), arg(1), arg(2))
      case "GetPixelShaderConstantB":
        return this.downloadBoolConstants(device, "pixel", arg(0), arg(1), arg(2))
      case "GetVertexShaderConstantI":
        return this.downloadIntConstants(device, "vertex", arg(0), arg(1), arg(2))
      case "GetPixelShaderConstantI":
        return this.downloadIntConstants(device, "pixel", arg(0), arg(1), arg(2))
      case "DrawRectPatch":
      case "DrawTriPatch":
        this.recordStub("IDirect3DDevice9", slot, methodName, "N-patches not implemented")
        return S_OK
      case "SetStreamSource": {
        const stream = arg(0)
        const vbPtr = arg(1)
        const offset = arg(2)
        const stride = arg(3)
        if (stream >= 16) {
          return D3DERR_INVALIDCALL
        }
        if (vbPtr !== 0) {
          const vb = this.om.lookup(vbPtr)
          if (!vb || vb.interfaceName !== "IDirect3DVertexBuffer9") {
            return D3DERR_INVALIDCALL
          }
        }
        if (vbPtr === 0) {
          device.streams.delete(stream)
        } else {
          device.streams.set(stream, { vbPtr, offset, stride })
        }
        return S_OK
      }
      case "GetStreamSource": {
        const stream = arg(0)
        const ppStream = arg(1)
        const pOffset = arg(2)
        const pStride = arg(3)
        const binding = device.streams.get(stream)
        if (ppStream !== 0) {
          this.memory.setU32(ppStream, binding?.vbPtr ?? 0)
          if (binding && binding.vbPtr !== 0) {
            this.om.addRef(binding.vbPtr)
          }
        }
        if (pOffset !== 0) {
          this.memory.setU32(pOffset, binding?.offset ?? 0)
        }
        if (pStride !== 0) {
          this.memory.setU32(pStride, binding?.stride ?? 0)
        }
        return S_OK
      }
      case "SetStreamSourceFreq": {
        device.streamFreqs.set(arg(0), arg(1) >>> 0)
        if (arg(1) >>> 0 !== 1) {
          this.logOnce(
            "streamfreq",
            "SetStreamSourceFreq instancing is shadow-only (stepMode=vertex)"
          )
        }
        return S_OK
      }
      case "GetStreamSourceFreq": {
        const out = arg(1)
        if (out !== 0) {
          this.memory.setU32(out, device.streamFreqs.get(arg(0)) ?? 1)
        }
        return S_OK
      }
      case "SetIndices": {
        const ibPtr = arg(0)
        const baseVertexIndex = arg(1) >>> 0
        if (ibPtr !== 0) {
          const ib = this.om.lookup(ibPtr)
          if (!ib || ib.interfaceName !== "IDirect3DIndexBuffer9") {
            return D3DERR_INVALIDCALL
          }
        }
        device.indices = ibPtr
        device.indicesBaseVertex = baseVertexIndex
        return S_OK
      }
      case "GetIndices": {
        const out = arg(0)
        const baseVertexOut = arg(1)
        if (out !== 0) {
          this.memory.setU32(out, device.indices)
          if (device.indices !== 0) {
            this.om.addRef(device.indices)
          }
        }
        if (baseVertexOut !== 0) {
          this.memory.setU32(baseVertexOut, device.indicesBaseVertex)
        }
        return S_OK
      }
      case "CreateQuery":
        return this.handleCreateQuery(device, slot, arg)
      default:
        this.recordStub(
          "IDirect3DDevice9",
          slot,
          methodName,
          "not implemented in D3D9->WebGPU shim v1"
        )
        return E_NOTIMPL
    }
  }

  private handleCreateTexture(
    device: DeviceData,
    slot: number,
    arg: (index: number) => number
  ): number {
    const width = arg(0)
    const height = arg(1)
    const levelsArg = arg(2)
    const usage = arg(3)
    const format = arg(4)
    const pool = arg(5)
    // d3d9.h: CreateTexture(..., Pool=5, ppTexture=6, pSharedHandle=7)
    const out = arg(6)
    if (out === 0 || width === 0 || height === 0) {
      return D3DERR_INVALIDCALL
    }
    const gpuCode = gpuFormatCode(format)
    if (gpuCode === null) {
      this.recordStub(
        "IDirect3DDevice9",
        slot,
        "CreateTexture",
        `unsupported texture format ${format}`
      )
      return D3DERR_NOTAVAILABLE
    }
    const maxLevels = Math.floor(Math.log2(Math.max(width, height))) + 1
    const levels = levelsArg === 0 ? maxLevels : Math.min(Math.max(1, levelsArg), maxLevels)
    const info = formatInfo(format)
    if (info?.approximate) {
      this.logOnce(
        `fmt:${format}`,
        `CreateTexture: format ${info.name} uses approximate WebGPU format ${info.webgpu}`
      )
    }
    const handle = this.om.allocateGpuHandle()
    this.recorder.recordCreateTexture(handle, width, height, gpuCode, levels)
    const data: TextureData = {
      ...resourceFields(device.ptr, D3DRTYPE_TEXTURE),
      width,
      height,
      levels,
      format,
      usage,
      pool,
      surfaces: new Map(),
      lod: levels,
      autoGenFilterType: 2,
    }
    const record = this.createTrackedObject<TextureData>("IDirect3DTexture9", data, { handle })
    device.ownedObjects.add(record.ptr)
    this.memory.setU32(out, record.ptr)
    return S_OK
  }

  private handleCreateVertexBuffer(
    device: DeviceData,
    slot: number,
    arg: (index: number) => number
  ): number {
    const length = arg(0)
    const usage = arg(1)
    const fvf = arg(2)
    const pool = arg(3)
    const out = arg(4)
    if (out === 0 || length === 0 || length > 64 * 1024 * 1024) {
      return D3DERR_INVALIDCALL
    }
    const handle = this.om.allocateGpuHandle()
    const gpuUsage = GPU_BUFFER_USAGE_VERTEX | GPU_BUFFER_USAGE_COPY_DST | GPU_BUFFER_USAGE_COPY_SRC
    this.recorder.recordCreateBuffer(handle, length, gpuUsage)
    const shadow = this.allocator.alloc(length)
    const data: VertexBufferData = {
      ...resourceFields(device.ptr, D3DRTYPE_VERTEXBUFFER),
      size: length,
      usage,
      pool,
      fvf,
      shadow,
      lock: null,
    }
    const record = this.createTrackedObject<VertexBufferData>("IDirect3DVertexBuffer9", data, {
      handle,
    })
    device.ownedObjects.add(record.ptr)
    this.memory.setU32(out, record.ptr)
    void slot
    return S_OK
  }

  private handleCreateIndexBuffer(
    device: DeviceData,
    slot: number,
    arg: (index: number) => number
  ): number {
    const length = arg(0)
    const usage = arg(1)
    const format = arg(2)
    const pool = arg(3)
    const out = arg(4)
    if (out === 0 || length === 0 || length > 64 * 1024 * 1024 || length % 2 !== 0) {
      return D3DERR_INVALIDCALL
    }
    if (format !== D3DFMT_INDEX16 && format !== D3DFMT_INDEX32) {
      return D3DERR_INVALIDCALL
    }
    const handle = this.om.allocateGpuHandle()
    const gpuUsage = GPU_BUFFER_USAGE_INDEX | GPU_BUFFER_USAGE_COPY_DST | GPU_BUFFER_USAGE_COPY_SRC
    this.recorder.recordCreateBuffer(handle, length, gpuUsage)
    const shadow = this.allocator.alloc(length)
    const data: IndexBufferData = {
      ...resourceFields(device.ptr, D3DRTYPE_INDEXBUFFER),
      size: length,
      usage,
      pool,
      format,
      indexFormat: format === D3DFMT_INDEX16 ? "uint16" : "uint32",
      bytesPerIndex: format === D3DFMT_INDEX16 ? 2 : 4,
      shadow,
      lock: null,
    }
    const record = this.createTrackedObject<IndexBufferData>("IDirect3DIndexBuffer9", data, {
      handle,
    })
    device.ownedObjects.add(record.ptr)
    this.memory.setU32(out, record.ptr)
    void slot
    return S_OK
  }

  private handleCreateOffscreenSurface(
    device: DeviceData,
    slot: number,
    arg: (index: number) => number
  ): number {
    const width = arg(0)
    const height = arg(1)
    const format = arg(2)
    const pool = arg(3)
    // d3d9.h: CreateOffscreenPlainSurface(..., Pool=3, ppSurface=4, pSharedHandle=5)
    const out = arg(4)
    if (out === 0 || width === 0 || height === 0 || !formatInfo(format)) {
      return D3DERR_INVALIDCALL
    }
    if (pool !== D3DPOOL_SYSTEMMEM && pool !== D3DPOOL_SCRATCH && pool !== D3DPOOL_DEFAULT) {
      return D3DERR_INVALIDCALL
    }
    void slot
    const record = this.createSurfaceObject(device, width, height, format, 0, pool, 0, 0, {
      texturePtr: 0,
      textureHandle: 0,
      level: 0,
      ownTexture: false,
      isBackBuffer: false,
      containerPtr: device.ptr,
    })
    this.memory.setU32(out, record.ptr)
    this.recordStub(
      "IDirect3DDevice9",
      slot,
      "CreateOffscreenPlainSurface",
      "offscreen plain surfaces are CPU-lock shadows (GPU readback/copy pending)"
    )
    return S_OK
  }

  private handleCreateVertexDeclaration(
    device: DeviceData,
    slot: number,
    arg: (index: number) => number
  ): number {
    const elementsPtr = arg(0)
    const out = arg(1)
    if (elementsPtr === 0 || out === 0) {
      return D3DERR_INVALIDCALL
    }
    const elements = readVertexElements(this.memory, elementsPtr)
    const data: VertexDeclarationData = {
      ...resourceFields(device.ptr, D3DRTYPE_VERTEXDECLARATION),
      elements,
    }
    const record = this.createTrackedObject<VertexDeclarationData>(
      "IDirect3DVertexDeclaration9",
      data
    )
    device.ownedObjects.add(record.ptr)
    this.memory.setU32(out, record.ptr)
    void slot
    return S_OK
  }

  private handleCreateShader(
    device: DeviceData,
    slot: number,
    stage: "vertex" | "pixel",
    bytecodePtr: number,
    outPtr: number
  ): number {
    if (outPtr === 0) {
      return D3DERR_INVALIDCALL
    }
    const measured = measureD3D9ShaderBytecode(this.memory, bytecodePtr)
    if (!measured) {
      this.recordStub(
        "IDirect3DDevice9",
        slot,
        stage === "vertex" ? "CreateVertexShader" : "CreatePixelShader",
        "shader bytecode did not terminate with END token within limit"
      )
      return D3DERR_INVALIDCALL
    }
    const key = shaderKeyOf(measured.bytes)
    const source = this.resolveShaderSource(stage, key, measured.bytes)
    const data: ShaderData = {
      ...resourceFields(
        device.ptr,
        stage === "vertex" ? D3DRTYPE_VERTEXSHADER : D3DRTYPE_PIXELSHADER
      ),
      stage,
      key,
      bytecode: measured.bytes,
      source,
      moduleRecorded: false,
    }
    const interfaceName = stage === "vertex" ? "IDirect3DVertexShader9" : "IDirect3DPixelShader9"
    const record = this.createTrackedObject<ShaderData>(interfaceName, data)
    device.ownedObjects.add(record.ptr)
    if (source) {
      this.recordShaderModule(record, source)
    } else {
      this.logOnce(
        `unresolved:${stage}:${key}`,
        `${stage} shader ${key.slice(0, 12)} has no registered WGSL conversion (draws will skip)`
      )
    }
    this.memory.setU32(outPtr, record.ptr)
    return S_OK
  }

  private recordShaderModule(
    record: D3D9ObjectRecord<ShaderData>,
    source: D3D9ShaderStageSource
  ): void {
    if (record.data.moduleRecorded) {
      return
    }
    const bytes = new TextEncoder().encode(source.wgsl)
    const payload = this.arena.write(bytes)
    this.recorder.recordCreateShaderModule(
      record.handle,
      payload.offset,
      payload.length,
      GPU_SPACE_ARENA
    )
    record.data.moduleRecorded = true
    this.syncObjectMetadata(record)
  }

  private handleCreateQuery(
    device: DeviceData,
    slot: number,
    arg: (index: number) => number
  ): number {
    const queryType = arg(0)
    const out = arg(1)
    if (out === 0) {
      return D3DERR_INVALIDCALL
    }
    const data: QueryData = {
      ...resourceFields(device.ptr, 0),
      queryType,
      issueCount: 0,
      beginCount: 0,
    }
    const record = this.createTrackedObject<QueryData>("IDirect3DQuery9", data)
    device.ownedObjects.add(record.ptr)
    this.memory.setU32(out, record.ptr)
    void slot
    return S_OK
  }

  private uploadFloatConstants(
    device: DeviceData,
    stage: "vertex" | "pixel",
    start: number,
    dataPtr: number,
    count: number
  ): number {
    const max = stage === "vertex" ? D3D9_MAX_VERTEX_SHADER_CONST : D3D9_MAX_PIXEL_SHADER_CONST
    if (count === 0) {
      return S_OK
    }
    if (dataPtr === 0 || start >= max) {
      return D3DERR_INVALIDCALL
    }
    const actualCount = Math.min(count, max - start)
    const bytes = this.memory.readBytes(dataPtr, actualCount * 16)
    const floats = new Float32Array(bytes.buffer, bytes.byteOffset, actualCount * 4)
    const shadow = stage === "vertex" ? device.shadows.vsFloat : device.shadows.psFloat
    shadow.set(floats, start * 4)
    const payload = this.arena.write(bytes)
    const handle =
      stage === "vertex" ? device.constantBuffers.vsFloat : device.constantBuffers.psFloat
    this.recorder.recordWriteBuffer(
      handle,
      start * 16,
      payload.offset,
      payload.length,
      GPU_SPACE_ARENA
    )
    return S_OK
  }

  private uploadBoolConstants(
    device: DeviceData,
    stage: "vertex" | "pixel",
    start: number,
    dataPtr: number,
    count: number
  ): number {
    if (count === 0) {
      return S_OK
    }
    if (dataPtr === 0 || start >= D3D9_MAX_BOOL_CONST) {
      return D3DERR_INVALIDCALL
    }
    const actualCount = Math.min(count, D3D9_MAX_BOOL_CONST - start)
    const packed = new Uint8Array(actualCount * 16)
    const view = new DataView(packed.buffer)
    const shadow = stage === "vertex" ? device.shadows.vsBool : device.shadows.psBool
    for (let index = 0; index < actualCount; index += 1) {
      const value = this.memory.u32(dataPtr + index * 4) !== 0 ? 1 : 0
      view.setUint32(index * 16, value, true)
      shadow[(start + index) * 4] = value
    }
    const payload = this.arena.write(packed)
    const handle =
      stage === "vertex" ? device.constantBuffers.vsBool : device.constantBuffers.psBool
    this.recorder.recordWriteBuffer(
      handle,
      start * 16,
      payload.offset,
      payload.length,
      GPU_SPACE_ARENA
    )
    return S_OK
  }

  private uploadIntConstants(
    device: DeviceData,
    stage: "vertex" | "pixel",
    start: number,
    dataPtr: number,
    count: number
  ): number {
    if (count === 0) {
      return S_OK
    }
    if (dataPtr === 0 || start >= D3D9_MAX_INT_CONST) {
      return D3DERR_INVALIDCALL
    }
    const actualCount = Math.min(count, D3D9_MAX_INT_CONST - start)
    const bytes = this.memory.readBytes(dataPtr, actualCount * 16)
    const values = new Int32Array(bytes.buffer, bytes.byteOffset, actualCount * 4)
    const shadow = stage === "vertex" ? device.shadows.vsInt : device.shadows.psInt
    shadow.set(values, start * 4)
    const payload = this.arena.write(bytes)
    const handle = stage === "vertex" ? device.constantBuffers.vsInt : device.constantBuffers.psInt
    this.recorder.recordWriteBuffer(
      handle,
      start * 16,
      payload.offset,
      payload.length,
      GPU_SPACE_ARENA
    )
    return S_OK
  }

  private downloadFloatConstants(
    device: DeviceData,
    stage: "vertex" | "pixel",
    start: number,
    dataPtr: number,
    count: number
  ): number {
    const max = stage === "vertex" ? D3D9_MAX_VERTEX_SHADER_CONST : D3D9_MAX_PIXEL_SHADER_CONST
    if (count === 0) {
      return S_OK
    }
    if (dataPtr === 0 || start >= max) {
      return D3DERR_INVALIDCALL
    }
    const actualCount = Math.min(count, max - start)
    const shadow = stage === "vertex" ? device.shadows.vsFloat : device.shadows.psFloat
    const slice = shadow.subarray(start * 4, (start + actualCount) * 4)
    this.memory.writeBytes(
      dataPtr,
      new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength)
    )
    return S_OK
  }

  private downloadBoolConstants(
    device: DeviceData,
    stage: "vertex" | "pixel",
    start: number,
    dataPtr: number,
    count: number
  ): number {
    if (count === 0) {
      return S_OK
    }
    if (dataPtr === 0 || start >= D3D9_MAX_BOOL_CONST) {
      return D3DERR_INVALIDCALL
    }
    const actualCount = Math.min(count, D3D9_MAX_BOOL_CONST - start)
    const shadow = stage === "vertex" ? device.shadows.vsBool : device.shadows.psBool
    for (let index = 0; index < actualCount; index += 1) {
      this.memory.setU32(dataPtr + index * 4, shadow[(start + index) * 4] !== 0 ? 1 : 0)
    }
    return S_OK
  }

  private downloadIntConstants(
    device: DeviceData,
    stage: "vertex" | "pixel",
    start: number,
    dataPtr: number,
    count: number
  ): number {
    if (count === 0) {
      return S_OK
    }
    if (dataPtr === 0 || start >= D3D9_MAX_INT_CONST) {
      return D3DERR_INVALIDCALL
    }
    const actualCount = Math.min(count, D3D9_MAX_INT_CONST - start)
    const shadow = stage === "vertex" ? device.shadows.vsInt : device.shadows.psInt
    const slice = shadow.subarray(start * 4, (start + actualCount) * 4)
    this.memory.writeBytes(
      dataPtr,
      new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength)
    )
    return S_OK
  }

  private ensureSamplerHandle(device: DeviceData, stage: number): number {
    const states = device.samplerStates.get(stage)
    const { descriptor, key } = buildSamplerDescriptor(states ?? new Map())
    const cached = device.samplerCache.get(key)
    if (cached !== undefined) {
      return cached
    }
    const handle = this.om.allocateGpuHandle()
    const payload = this.arena.write(encodeGpuDescriptor(descriptor satisfies GpuSamplerDesc))
    this.recorder.recordCreateSampler(handle, payload.offset, payload.length, GPU_SPACE_ARENA)
    device.samplerCache.set(key, handle)
    return handle
  }

  private registerLocalShaderSource(
    stage: "vertex" | "pixel",
    key: string,
    source: D3D9ShaderStageSource
  ): void {
    if (stage === "vertex") {
      this.shaderLibrary.registerVertexShader(key, source)
    } else {
      this.shaderLibrary.registerPixelShader(key, source)
    }
  }

  private registerSharedShaderSource(
    stage: "vertex" | "pixel",
    key: string,
    source: D3D9ShaderStageSource
  ): void {
    if (!this.sharedState) {
      return
    }
    try {
      this.sharedState.registerShaderSource(stage, key, source)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.logOnce(`shared-shader:${stage}:${key}`, `shared WGSL registry: ${message}`)
    }
  }

  private resolveShaderSource(
    stage: "vertex" | "pixel",
    key: string,
    bytecode?: Uint8Array
  ): D3D9ShaderStageSource | null {
    const local =
      stage === "vertex"
        ? this.shaderLibrary.resolveVertexShader(key, bytecode)
        : this.shaderLibrary.resolvePixelShader(key, bytecode)
    if (local) {
      this.registerSharedShaderSource(stage, key, local)
      return local
    }
    const sharedSource = this.sharedState?.findShaderSource(stage, key) ?? null
    if (sharedSource) {
      this.registerLocalShaderSource(stage, key, sharedSource)
      return sharedSource
    }
    return null
  }

  private ensureShaderSource(record: D3D9ObjectRecord<ShaderData>): D3D9ShaderStageSource | null {
    if (record.data.source) {
      this.recordShaderModule(record, record.data.source)
      return record.data.source
    }
    const resolved = this.resolveShaderSource(
      record.data.stage,
      record.data.key,
      record.data.bytecode
    )
    if (resolved) {
      record.data.source = resolved
      this.syncObjectMetadata(record)
      this.recordShaderModule(record, resolved)
    }
    return resolved
  }

  private recordDraw(
    device: DeviceData,
    slot: number,
    methodName: string,
    params: {
      readonly indexed: boolean
      readonly primitiveType: number
      readonly startVertex?: number
      readonly baseVertexIndex?: number
      readonly startIndex?: number
      readonly primitiveCount: number
    }
  ): number {
    const topology = primitiveTopologyOf(params.primitiveType)
    if (!topology) {
      this.recordStub(
        "IDirect3DDevice9",
        slot,
        methodName,
        params.primitiveType === D3DPRIM_TRIANGLEFAN
          ? "D3DPRIM_TRIANGLEFAN unsupported (WebGPU has no triangle-fan topology)"
          : `unsupported primitive type ${params.primitiveType}`
      )
      return S_OK
    }
    const vsRecord = this.om.lookup<ShaderData>(device.vertexShader)
    const psRecord = this.om.lookup<ShaderData>(device.pixelShader)
    if (!vsRecord || !psRecord) {
      this.recordStub(
        "IDirect3DDevice9",
        slot,
        methodName,
        "draw skipped: vertex or pixel shader is not bound"
      )
      return S_OK
    }
    const vsSource = this.ensureShaderSource(vsRecord)
    const psSource = this.ensureShaderSource(psRecord)
    if (!vsSource || !psSource) {
      this.recordStub(
        "IDirect3DDevice9",
        slot,
        methodName,
        "draw skipped: shader WGSL conversion not available"
      )
      return S_OK
    }
    const program = this.shaderLibrary.resolveProgram(
      vsRecord.data.key,
      psRecord.data.key,
      vsSource,
      psSource
    )
    if (!program) {
      this.recordStub(
        "IDirect3DDevice9",
        slot,
        methodName,
        "draw skipped: shader program linkage unavailable"
      )
      return S_OK
    }
    const declarationRecord = this.om.lookup<VertexDeclarationData>(device.vertexDeclaration)
    const elements = declarationRecord?.data.elements ?? []
    if (!declarationRecord && device.fvf !== 0) {
      this.recordStub(
        "IDirect3DDevice9",
        slot,
        methodName,
        "draw skipped: FVF path not implemented (bind a vertex declaration)"
      )
      return S_OK
    }
    let indexBufferRecord: D3D9ObjectRecord<IndexBufferData> | undefined
    if (params.indexed) {
      indexBufferRecord = this.om.lookup<IndexBufferData>(device.indices)
      if (!indexBufferRecord) {
        this.recordStub("IDirect3DDevice9", slot, methodName, "draw skipped: no index buffer bound")
        return S_OK
      }
    }
    const built = buildPipelineDescriptor({
      topology,
      program,
      vertexModuleHandle: vsRecord.handle,
      fragmentModuleHandle: psRecord.handle,
      vertexEntryPoint: vsSource.entryPoint ?? "main",
      fragmentEntryPoint: psSource.entryPoint ?? "main",
      elements,
      streams: device.streams,
      renderStates: device.renderStates,
      indexFormat: indexBufferRecord?.data.indexFormat ?? null,
    })
    for (const warning of built.warnings) {
      this.logOnce(`pipeline-warning:${warning}`, `pipeline warning: ${warning}`)
    }
    let pipelineHandle = device.pipelineCache.get(built.key)
    if (pipelineHandle === undefined) {
      pipelineHandle = this.om.allocateGpuHandle()
      const payload = this.arena.write(encodeGpuDescriptor(built.descriptor))
      this.recorder.recordCreateRenderPipeline(
        pipelineHandle,
        payload.offset,
        payload.length,
        GPU_SPACE_ARENA
      )
      device.pipelineCache.set(built.key, pipelineHandle)
    }
    const bindGroupRequests = buildBindGroupRequests({
      pipelineHandle,
      program,
      constantBuffers: device.constantBuffers,
      constantBufferSizes: device.constantBufferSizes,
      resolveSamplerHandle: (stage) => this.ensureSamplerHandle(device, stage),
      resolveTextureHandle: (stage) => {
        const texturePtr = device.textures[stage] ?? 0
        if (texturePtr === 0) {
          return null
        }
        const textureRecord = this.om.lookup(texturePtr)
        if (!textureRecord) {
          return null
        }
        if (textureRecord.interfaceName === "IDirect3DTexture9") {
          return { handle: textureRecord.handle, dimension: "2d" }
        }
        return { handle: textureRecord.handle, dimension: "2d" }
      },
      fallbackTextureHandle: device.dummyTextureHandle,
    })
    const bindGroups: Array<{ index: number; handle: number }> = []
    for (const request of bindGroupRequests) {
      let bindGroupHandle = device.bindGroupCache.get(request.cacheKey)
      if (bindGroupHandle === undefined) {
        bindGroupHandle = this.om.allocateGpuHandle()
        const descriptor: GpuBindGroupDesc = request.descriptor
        const payload = this.arena.write(encodeGpuDescriptor(descriptor))
        this.recorder.recordCreateBindGroup(
          bindGroupHandle,
          payload.offset,
          payload.length,
          GPU_SPACE_ARENA
        )
        device.bindGroupCache.set(request.cacheKey, bindGroupHandle)
      }
      bindGroups.push({ index: request.group, handle: bindGroupHandle })
    }
    const vertexBuffers: Array<{ slot: number; handle: number; offset: number }> = []
    for (const [stream, binding] of [...device.streams.entries()].sort((a, b) => a[0] - b[0])) {
      const vbRecord = this.om.lookup(binding.vbPtr)
      if (!vbRecord) {
        continue
      }
      vertexBuffers.push({ slot: stream, handle: vbRecord.handle, offset: binding.offset })
    }
    const draw = params.indexed
      ? {
          kind: "indexed" as const,
          indexCount: indexCountFor(params.primitiveType, params.primitiveCount),
          firstIndex: params.startIndex ?? 0,
          baseVertex: params.baseVertexIndex ?? 0,
        }
      : {
          kind: "non-indexed" as const,
          vertexCount: vertexCountFor(params.primitiveType, params.primitiveCount),
          firstVertex: params.startVertex ?? 0,
        }
    const viewport = device.viewport
    const scissorEnabled = (device.renderStates.get(D3DRS_SCISSORTESTENABLE) ?? 0) !== 0
    const descriptor: GpuDrawPrimitivesDesc = {
      pipeline: pipelineHandle,
      vertexBuffers,
      indexBuffer: indexBufferRecord
        ? {
            handle: indexBufferRecord.handle,
            format: indexBufferRecord.data.indexFormat,
            offset: 0,
          }
        : undefined,
      bindGroups,
      draw,
      viewport: {
        x: viewport.x,
        y: viewport.y,
        width: viewport.width,
        height: viewport.height,
        minDepth: viewport.minZ,
        maxDepth: viewport.maxZ,
      },
      scissor: scissorEnabled
        ? {
            x: device.scissorRect.x1,
            y: device.scissorRect.y1,
            width: Math.max(1, device.scissorRect.x2 - device.scissorRect.x1),
            height: Math.max(1, device.scissorRect.y2 - device.scissorRect.y1),
          }
        : undefined,
    }
    const payload = this.arena.write(encodeGpuDescriptor(descriptor))
    this.recorder.recordDrawPrimitives(
      pipelineHandle,
      payload.offset,
      payload.length,
      GPU_SPACE_ARENA
    )
    return S_OK
  }

  private dispatchSwapChain(
    record: D3D9ObjectRecord<SwapChainData>,
    slot: number,
    methodName: string,
    arg: (index: number) => number
  ): number {
    let device = this.devices.get(record.data.devicePtr)
    if (!device && this.sharedState && record.data.devicePtr !== 0) {
      this.om.lookup(record.data.devicePtr)
      device = this.devices.get(record.data.devicePtr)
    }
    if (!device) {
      return D3DERR_INVALIDCALL
    }
    switch (methodName) {
      case "Present":
        this.recordDevicePresent(device, device.deviceHandle)
        return S_OK
      case "GetFrontBufferData":
        this.recordStub(
          "IDirect3DSwapChain9",
          slot,
          methodName,
          "front-buffer readback not implemented"
        )
        return E_NOTIMPL
      case "GetBackBuffer": {
        const out = arg(2)
        if (out === 0) {
          return D3DERR_INVALIDCALL
        }
        this.memory.setU32(out, device.backBufferPtr)
        this.om.addRef(device.backBufferPtr)
        return S_OK
      }
      case "GetRasterStatus": {
        const out = arg(0)
        if (out === 0) {
          return D3DERR_INVALIDCALL
        }
        writeRasterStatus(this.memory, out, true, 0)
        return S_OK
      }
      case "GetDisplayMode": {
        const out = arg(0)
        if (out !== 0) {
          writeDisplayMode(this.memory, out, {
            width: device.present.backBufferWidth,
            height: device.present.backBufferHeight,
            refreshRate: this.refreshRate,
            format: device.present.backBufferFormat,
          })
        }
        return S_OK
      }
      case "GetDevice": {
        const out = arg(0)
        if (out !== 0) {
          this.memory.setU32(out, device.ptr)
          this.om.addRef(device.ptr)
        }
        return S_OK
      }
      case "GetPresentParameters": {
        const out = arg(0)
        if (out !== 0) {
          writePresentParameters(this.memory, out, device.present)
        }
        return S_OK
      }
      default:
        this.recordStub("IDirect3DSwapChain9", slot, methodName, "unexpected swapchain method")
        return E_NOTIMPL
    }
  }

  private dispatchTexture(
    record: D3D9ObjectRecord<TextureData>,
    slot: number,
    methodName: string,
    arg: (index: number) => number
  ): number {
    const core = this.dispatchResourceCore(record, slot, methodName, arg, 0)
    if (core !== undefined) {
      return core
    }
    const data = record.data
    switch (methodName) {
      case "SetLOD": {
        const previous = data.lod
        data.lod = arg(0)
        this.syncObjectMetadata(record)
        return previous
      }
      case "GetLOD":
        return data.lod
      case "GetLevelCount":
        return data.levels
      case "SetAutoGenFilterType": {
        const previous = data.autoGenFilterType
        data.autoGenFilterType = arg(0)
        this.syncObjectMetadata(record)
        return previous
      }
      case "GetAutoGenFilterType":
        return data.autoGenFilterType
      case "GenerateMipSubLevels":
        this.logOnce(
          "mipgen",
          "GenerateMipSubLevels is a no-op; upload mip levels via LockRect(level)"
        )
        return 0
      case "GetLevelDesc": {
        const level = arg(0)
        const out = arg(1)
        if (level >= data.levels || out === 0) {
          return D3DERR_INVALIDCALL
        }
        const width = Math.max(1, data.width >> level)
        const height = Math.max(1, data.height >> level)
        writeSurfaceDesc(this.memory, out, {
          format: data.format,
          type: D3DRTYPE_SURFACE,
          usage: data.usage,
          pool: data.pool,
          multiSampleType: 0,
          multiSampleQuality: 0,
          width,
          height,
        })
        return S_OK
      }
      case "GetSurfaceLevel": {
        const level = arg(0)
        const out = arg(1)
        if (level >= data.levels || out === 0) {
          return D3DERR_INVALIDCALL
        }
        const surface = this.getOrCreateTextureSurface(record, level)
        this.memory.setU32(out, surface.ptr)
        this.om.addRef(surface.ptr)
        return S_OK
      }
      case "LockRect": {
        const level = arg(0)
        if (level !== 0) {
          return D3DERR_INVALIDCALL
        }
        const surface = this.getOrCreateTextureSurface(record, 0)
        // Texture9::LockRect(Level, pLockedRect, pRect, Flags)
        return this.lockSurface(surface, arg(1), arg(2), arg(3))
      }
      case "UnlockRect": {
        const level = arg(0)
        if (level !== 0) {
          return D3DERR_INVALIDCALL
        }
        const surfacePtr = data.surfaces.get(0)
        if (surfacePtr === undefined) {
          return D3DERR_INVALIDCALL
        }
        const surface = this.om.lookup<SurfaceData>(surfacePtr)
        return surface ? this.unlockSurface(surface) : D3DERR_INVALIDCALL
      }
      case "AddDirtyRect":
        return S_OK
      default:
        this.recordStub("IDirect3DTexture9", slot, methodName, "unexpected texture method")
        return E_NOTIMPL
    }
  }

  private dispatchOtherTexture(
    record: D3D9ObjectRecord,
    slot: number,
    methodName: string,
    arg: (index: number) => number
  ): number {
    const core = this.dispatchResourceCore(record, slot, methodName, arg, 0)
    if (core !== undefined) {
      return core
    }
    this.recordStub(
      record.interfaceName,
      slot,
      methodName,
      "cube/volume texture objects not implemented"
    )
    return E_NOTIMPL
  }

  private getOrCreateTextureSurface(
    texture: D3D9ObjectRecord<TextureData>,
    level: number
  ): D3D9ObjectRecord<SurfaceData> {
    const existingPtr = texture.data.surfaces.get(level)
    if (existingPtr !== undefined) {
      const existing = this.om.lookup<SurfaceData>(existingPtr)
      if (existing) {
        return existing
      }
    }
    if (this.sharedState) {
      const sharedSurfacePtr = this.sharedState.lookupTextureSurface(texture.handle, level)
      if (sharedSurfacePtr !== null) {
        const existing = this.om.lookup<SurfaceData>(sharedSurfacePtr)
        if (existing) {
          texture.data.surfaces.set(level, existing.ptr)
          return existing
        }
      }
    }
    const device = this.deviceOf(texture)
    const width = Math.max(1, texture.data.width >> level)
    const height = Math.max(1, texture.data.height >> level)
    const surface = this.createSurfaceObject(
      device,
      width,
      height,
      texture.data.format,
      texture.data.usage,
      texture.data.pool,
      0,
      0,
      {
        texturePtr: texture.ptr,
        textureHandle: texture.handle,
        level,
        ownTexture: false,
        isBackBuffer: false,
        containerPtr: texture.ptr,
      }
    )
    texture.data.surfaces.set(level, surface.ptr)
    this.sharedState?.registerTextureSurface(texture.handle, level, surface.ptr)
    this.syncObjectMetadata(texture)
    return surface
  }

  private dispatchSurface(
    record: D3D9ObjectRecord<SurfaceData>,
    slot: number,
    methodName: string,
    arg: (index: number) => number
  ): number {
    const core = this.dispatchResourceCore(record, slot, methodName, arg, 0)
    if (core !== undefined) {
      return core
    }
    const surface = record.data
    switch (methodName) {
      case "GetContainer": {
        const out = arg(1)
        if (out !== 0) {
          this.memory.setU32(out, surface.containerPtr)
          if (surface.containerPtr !== 0) {
            this.om.addRef(surface.containerPtr)
          }
        }
        return S_OK
      }
      case "GetDesc": {
        const out = arg(0)
        if (out === 0) {
          return D3DERR_INVALIDCALL
        }
        writeSurfaceDesc(this.memory, out, {
          format: surface.format,
          type: surface.resourceType,
          usage: surface.usage,
          pool: surface.pool,
          multiSampleType: surface.multiSampleType,
          multiSampleQuality: surface.multiSampleQuality,
          width: surface.width,
          height: surface.height,
        })
        return S_OK
      }
      case "LockRect":
        // Surface9::LockRect(pLockedRect, pRect, Flags)
        return this.lockSurface(record, arg(0), arg(1), arg(2))
      case "UnlockRect":
        return this.unlockSurface(record)
      case "GetDC":
      case "ReleaseDC":
        this.recordStub(
          "IDirect3DSurface9",
          slot,
          methodName,
          "GDI DC surface access not implemented"
        )
        return E_NOTIMPL
      default:
        this.recordStub("IDirect3DSurface9", slot, methodName, "unexpected surface method")
        return E_NOTIMPL
    }
  }

  private ensureSurfaceShadow(surface: SurfaceData): number {
    if (surface.shadow === 0) {
      const size = Math.max(1, surface.shadowSize)
      surface.shadow = this.allocator.alloc(size)
      this.memory.writeBytes(surface.shadow, new Uint8Array(size))
    }
    return surface.shadow
  }

  private lockSurface(
    record: D3D9ObjectRecord<SurfaceData>,
    lockedRectPtr: number,
    rectPtr: number,
    flags: number
  ): number {
    const surface = record.data
    if (lockedRectPtr === 0) {
      return D3DERR_INVALIDCALL
    }
    if (surface.lock) {
      return D3DERR_INVALIDCALL
    }
    let x = 0
    let y = 0
    let width = surface.width
    let height = surface.height
    if (rectPtr !== 0) {
      const rect = readRect(this.memory, rectPtr)
      const x1 = Math.max(0, Math.min(surface.width, rect.x1))
      const y1 = Math.max(0, Math.min(surface.height, rect.y1))
      const x2 = Math.max(x1, Math.min(surface.width, rect.x2))
      const y2 = Math.max(y1, Math.min(surface.height, rect.y2))
      x = x1
      y = y1
      width = x2 - x1
      height = y2 - y1
    }
    if (width <= 0 || height <= 0) {
      return D3DERR_INVALIDCALL
    }
    const shadow = this.ensureSurfaceShadow(surface)
    const pitch = surfacePitch(surface.format, surface.width)
    const bpp = formatInfo(surface.format)?.bytesPerPixel ?? 4
    const bits = (shadow + y * pitch + Math.floor(x * bpp)) >>> 0
    surface.lock = { x, y, width, height, pitch, flags }
    writeLockedRect(this.memory, lockedRectPtr, pitch, bits)
    this.syncObjectMetadata(record)
    return S_OK
  }

  private unlockSurface(record: D3D9ObjectRecord<SurfaceData>): number {
    const surface = record.data
    const lock = surface.lock
    if (!lock) {
      return D3DERR_INVALIDCALL
    }
    surface.lock = null
    this.syncObjectMetadata(record)
    if (surface.textureHandle !== 0 && surface.level === 0 && surface.format !== 0) {
      const info = formatInfo(surface.format)
      const bpp = info?.bytesPerPixel ?? 4
      if (bpp !== 4 || info?.blockBytes) {
        this.logOnce(
          `texfmt:${surface.format}`,
          `surface upload for format ${info?.name ?? surface.format} is not wired to writeTexture (4-byte formats only)`
        )
        return S_OK
      }
      const pitch = surfacePitch(surface.format, surface.width)
      const rowBytes = lock.width * 4
      const packed = new Uint8Array(rowBytes * lock.height)
      const shadowBase = surface.shadow
      for (let row = 0; row < lock.height; row += 1) {
        const src = shadowBase + (lock.y + row) * pitch + lock.x * 4
        packed.set(this.memory.readBytes(src, rowBytes), row * rowBytes)
      }
      const payload = this.arena.write(packed)
      this.recorder.recordWriteTexture(
        surface.textureHandle,
        payload.offset,
        payload.length,
        lock.x,
        lock.y,
        lock.width,
        lock.height,
        GPU_SPACE_ARENA
      )
    } else if (surface.isBackBuffer) {
      this.logOnce(
        "backbuffer-lock",
        "backbuffer LockRect returns a CPU shadow (readback of rendered pixels pending)"
      )
    }
    return S_OK
  }

  private dispatchVertexBuffer(
    record: D3D9ObjectRecord<VertexBufferData>,
    slot: number,
    methodName: string,
    arg: (index: number) => number
  ): number {
    const core = this.dispatchResourceCore(record, slot, methodName, arg, 0)
    if (core !== undefined) {
      return core
    }
    const data = record.data
    switch (methodName) {
      case "Lock": {
        const offset = arg(0)
        const requestedSize = arg(1)
        const out = arg(2)
        if (data.lock || offset >= data.size) {
          return D3DERR_INVALIDCALL
        }
        const size = requestedSize === 0 ? data.size - offset : requestedSize
        if (size <= 0 || offset + size > data.size) {
          return D3DERR_INVALIDCALL
        }
        data.lock = { offset, size }
        this.syncObjectMetadata(record)
        if (out !== 0) {
          this.memory.setU32(out, data.shadow + offset)
        }
        return S_OK
      }
      case "Unlock": {
        const lock = data.lock
        if (!lock) {
          return D3DERR_INVALIDCALL
        }
        data.lock = null
        this.syncObjectMetadata(record)
        const bytes = this.memory.readBytes(data.shadow + lock.offset, lock.size)
        const payload = this.arena.write(bytes)
        this.recorder.recordWriteBuffer(
          record.handle,
          lock.offset,
          payload.offset,
          payload.length,
          GPU_SPACE_ARENA
        )
        return S_OK
      }
      case "GetDesc": {
        const out = arg(0)
        if (out === 0) {
          return D3DERR_INVALIDCALL
        }
        writeVertexBufferDesc(this.memory, out, {
          format: D3DFMT_VERTEXDATA,
          type: D3DRTYPE_VERTEXBUFFER,
          usage: data.usage,
          pool: data.pool,
          size: data.size,
          fvf: data.fvf,
        })
        return S_OK
      }
      case "UnlockActualSize": {
        this.recordStub(
          "IDirect3DVertexBuffer9",
          slot,
          methodName,
          "ToGL-only UnlockActualSize mapped to no-op"
        )
        return S_OK
      }
      default:
        this.recordStub(
          "IDirect3DVertexBuffer9",
          slot,
          methodName,
          "unexpected vertex buffer method"
        )
        return E_NOTIMPL
    }
  }

  private dispatchIndexBuffer(
    record: D3D9ObjectRecord<IndexBufferData>,
    slot: number,
    methodName: string,
    arg: (index: number) => number
  ): number {
    const core = this.dispatchResourceCore(record, slot, methodName, arg, 0)
    if (core !== undefined) {
      return core
    }
    const data = record.data
    switch (methodName) {
      case "Lock": {
        const offset = arg(0)
        const requestedSize = arg(1)
        const out = arg(2)
        if (data.lock || offset >= data.size) {
          return D3DERR_INVALIDCALL
        }
        const size = requestedSize === 0 ? data.size - offset : requestedSize
        if (size <= 0 || offset + size > data.size) {
          return D3DERR_INVALIDCALL
        }
        data.lock = { offset, size }
        this.syncObjectMetadata(record)
        if (out !== 0) {
          this.memory.setU32(out, data.shadow + offset)
        }
        return S_OK
      }
      case "Unlock": {
        const lock = data.lock
        if (!lock) {
          return D3DERR_INVALIDCALL
        }
        data.lock = null
        this.syncObjectMetadata(record)
        const bytes = this.memory.readBytes(data.shadow + lock.offset, lock.size)
        const payload = this.arena.write(bytes)
        this.recorder.recordWriteBuffer(
          record.handle,
          lock.offset,
          payload.offset,
          payload.length,
          GPU_SPACE_ARENA
        )
        return S_OK
      }
      case "GetDesc": {
        const out = arg(0)
        if (out === 0) {
          return D3DERR_INVALIDCALL
        }
        writeIndexBufferDesc(this.memory, out, {
          format: data.format,
          type: D3DRTYPE_INDEXBUFFER,
          usage: data.usage,
          pool: data.pool,
          size: data.size,
        })
        return S_OK
      }
      case "UnlockActualSize": {
        this.recordStub(
          "IDirect3DIndexBuffer9",
          slot,
          methodName,
          "ToGL-only UnlockActualSize mapped to no-op"
        )
        return S_OK
      }
      default:
        this.recordStub("IDirect3DIndexBuffer9", slot, methodName, "unexpected index buffer method")
        return E_NOTIMPL
    }
  }

  private dispatchShader(
    record: D3D9ObjectRecord<ShaderData>,
    slot: number,
    methodName: string,
    arg: (index: number) => number
  ): number {
    const core = this.dispatchResourceCore(record, slot, methodName, arg, 0)
    if (core !== undefined) {
      return core
    }
    if (methodName === "GetFunction") {
      const out = arg(0)
      const sizePtr = arg(1)
      if (sizePtr === 0) {
        return D3DERR_INVALIDCALL
      }
      const required = record.data.bytecode.byteLength
      const capacity = out === 0 ? 0 : this.memory.u32(sizePtr) >>> 0
      if (out === 0) {
        this.memory.setU32(sizePtr, required)
        return S_OK
      }
      this.memory.setU32(sizePtr, required)
      if (capacity < required) {
        return D3DERR_MOREDATA
      }
      this.memory.writeBytes(out, record.data.bytecode)
      return S_OK
    }
    this.recordStub(record.interfaceName, slot, methodName, "unexpected shader method")
    return E_NOTIMPL
  }

  private dispatchVertexDeclaration(
    record: D3D9ObjectRecord<VertexDeclarationData>,
    slot: number,
    methodName: string,
    arg: (index: number) => number
  ): number {
    const core = this.dispatchResourceCore(record, slot, methodName, arg, 0)
    if (core !== undefined) {
      return core
    }
    if (methodName === "GetDeclaration") {
      const out = arg(0)
      const sizePtr = arg(1)
      if (sizePtr === 0) {
        return D3DERR_INVALIDCALL
      }
      const required = (record.data.elements.length + 1) * 8
      const capacity = out === 0 ? 0 : this.memory.u32(sizePtr) >>> 0
      this.memory.setU32(sizePtr, required)
      if (out === 0) {
        return S_OK
      }
      if (capacity < required) {
        return D3DERR_MOREDATA
      }
      for (let index = 0; index < record.data.elements.length; index += 1) {
        const element = record.data.elements[index]
        if (element) {
          writeVertexElement9(this.memory, out + index * 8, element)
        }
      }
      writeVertexElement9(this.memory, out + record.data.elements.length * 8, {
        stream: 0xff,
        offset: 0,
        type: D3DDECLTYPE_UNUSED,
        method: 0,
        usage: 0,
        usageIndex: 0,
      })
      return S_OK
    }
    this.recordStub(record.interfaceName, slot, methodName, "unexpected vertex declaration method")
    return E_NOTIMPL
  }

  private dispatchQuery(
    record: D3D9ObjectRecord<QueryData>,
    slot: number,
    methodName: string,
    arg: (index: number) => number
  ): number {
    const core = this.dispatchResourceCore(record, slot, methodName, arg, 0)
    if (core !== undefined) {
      if (methodName === "GetType") {
        return record.data.queryType
      }
      return core
    }
    const data = record.data
    switch (methodName) {
      case "GetType":
        return data.queryType
      case "GetDataSize": {
        if (data.queryType === D3DQUERYTYPE_TIMESTAMP) {
          return 8
        }
        return 4
      }
      case "Issue": {
        const flags = arg(0)
        if ((flags & D3DISSUE_BEGIN) !== 0) {
          data.beginCount += 1
        }
        if ((flags & D3DISSUE_END) !== 0) {
          data.issueCount += 1
        }
        this.syncObjectMetadata(record)
        return S_OK
      }
      case "GetData": {
        const out = arg(0)
        const size = arg(1)
        void (arg(2) & D3DGETDATA_FLUSH)
        if (out !== 0 && size >= 4) {
          this.memory.setU32(out, data.queryType === D3DQUERYTYPE_EVENT ? 1 : 0)
        }
        this.recordStub(
          "IDirect3DQuery9",
          slot,
          methodName,
          "query results are immediate synthetic values (occlusion/timestamp async readback pending)"
        )
        return S_OK
      }
      default:
        this.recordStub("IDirect3DQuery9", slot, methodName, "unexpected query method")
        return E_NOTIMPL
    }
  }
}

export function createD3D9Shim(options: D3D9ShimOptions): D3D9Shim {
  return new D3D9Shim(options)
}

export { DEFAULT_D3D9_TRAMPOLINE_BASE }
export type {
  D3D9ConstantBindingSpec,
  D3D9ShaderStageSource,
  D3D9ShaderProgramSource,
} from "./shader.ts"
