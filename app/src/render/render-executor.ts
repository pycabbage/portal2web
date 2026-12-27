import type { PerfStats } from "../shared/protocol"
import {
  GPU_COMMAND_DATA_BYTES,
  GPU_COMMAND_DATA_OFFSET,
  GPU_OP_CLEAR,
  GPU_OP_COPY_BUFFER,
  GPU_OP_CREATE_BIND_GROUP,
  GPU_OP_CREATE_BUFFER,
  GPU_OP_CREATE_RENDER_PIPELINE,
  GPU_OP_CREATE_SAMPLER,
  GPU_OP_CREATE_SHADER_MODULE,
  GPU_OP_CREATE_TEXTURE,
  GPU_OP_DESTROY_RESOURCE,
  GPU_OP_DRAW,
  GPU_OP_DRAW_PRIMITIVES,
  GPU_OP_MAP_READBACK,
  GPU_OP_ON_SUBMITTED_WORK_DONE,
  GPU_OP_PRESENT,
  GPU_OP_RESIZE,
  GPU_OP_WRITE_BUFFER,
  GPU_OP_WRITE_TEXTURE,
  GPU_SPACE_WASM_MEMORY,
  GpuCommandRingConsumer,
  GpuCompletionTable,
  recordGpuPresentedFrame,
} from "../shared/gpu-command"
import type { GpuCommandDescriptor } from "../shared/gpu-command"
import {
  GPU_CANVAS_FORMAT_TOKEN,
  GPU_CANVAS_SRGB_FORMAT_TOKEN,
  decodeGpuDescriptor,
} from "../shared/gpu-pipeline"
import type {
  GpuBindGroupDesc,
  GpuBindGroupEntryDesc,
  GpuColorTargetDesc,
  GpuDrawPrimitivesDesc,
  GpuRenderPipelineDesc,
  GpuSamplerDesc,
  GpuVertexAttributeDesc,
  GpuVertexBufferLayoutDesc,
} from "../shared/gpu-pipeline"
import { prepareUploadView } from "../shared/gpu-upload"

export interface GpuTextureFormatLayout {
  readonly format: GPUTextureFormat
  readonly bytesPerBlock: number
  readonly blockWidth: number
  readonly blockHeight: number
  readonly depth: boolean
  /** Aspect used for texel copies (combined depth-stencil requires one aspect). */
  readonly copyAspect?: GPUTextureAspect
  /** Aspect used for depth texture views/bindings of combined formats. */
  readonly viewAspect?: GPUTextureAspect
  /** True when the WebGPU format requires the texture-compression-bc feature. */
  readonly requiresBcFeature?: boolean
}

function colorFormatLayout(
  format: GPUTextureFormat,
  bytesPerBlock: number
): GpuTextureFormatLayout {
  return { format, bytesPerBlock, blockWidth: 1, blockHeight: 1, depth: false }
}

const TEXTURE_FORMATS: Readonly<Record<number, GpuTextureFormatLayout>> = {
  0: colorFormatLayout("rgba8unorm", 4),
  1: colorFormatLayout("bgra8unorm", 4),
  2: colorFormatLayout("r8unorm", 1),
  3: colorFormatLayout("rg8unorm", 2),
  4: colorFormatLayout("r16float", 2),
  5: colorFormatLayout("rg16float", 4),
  6: colorFormatLayout("rgba16float", 8),
  7: colorFormatLayout("r32float", 4),
  8: colorFormatLayout("rg32float", 8),
  9: colorFormatLayout("rgba32float", 16),
  10: {
    format: "depth24plus",
    bytesPerBlock: 4,
    blockWidth: 1,
    blockHeight: 1,
    depth: true,
    copyAspect: "depth-only",
  },
  11: {
    format: "depth32float",
    bytesPerBlock: 4,
    blockWidth: 1,
    blockHeight: 1,
    depth: true,
    copyAspect: "depth-only",
  },
  12: {
    format: "depth24plus-stencil8",
    bytesPerBlock: 4,
    blockWidth: 1,
    blockHeight: 1,
    depth: true,
    copyAspect: "stencil-only",
    viewAspect: "depth-only",
  },
  13: colorFormatLayout("bgra8unorm-srgb", 4),
  14: colorFormatLayout("rgba8unorm-srgb", 4),
  15: colorFormatLayout("rgb10a2unorm", 4),
  16: {
    format: "depth16unorm",
    bytesPerBlock: 2,
    blockWidth: 1,
    blockHeight: 1,
    depth: true,
    copyAspect: "depth-only",
  },
  17: {
    format: "bc1-rgba-unorm",
    bytesPerBlock: 8,
    blockWidth: 4,
    blockHeight: 4,
    depth: false,
    requiresBcFeature: true,
  },
  18: {
    format: "bc3-rgba-unorm",
    bytesPerBlock: 16,
    blockWidth: 4,
    blockHeight: 4,
    depth: false,
    requiresBcFeature: true,
  },
  19: {
    format: "bc5-rg-unorm",
    bytesPerBlock: 16,
    blockWidth: 4,
    blockHeight: 4,
    depth: false,
    requiresBcFeature: true,
  },
}

/**
 * Explicit fallback policy for unknown GPU texture format codes: report the
 * unknown code via onError, then create rgba8unorm so later commands fail in a
 * predictable/recoverable way instead of silently aliasing another format.
 */
export const UNKNOWN_TEXTURE_FORMAT_FALLBACK: GPUTextureFormat = "rgba8unorm"
const UNKNOWN_TEXTURE_FORMAT_LAYOUT: GpuTextureFormatLayout = {
  format: UNKNOWN_TEXTURE_FORMAT_FALLBACK,
  bytesPerBlock: 4,
  blockWidth: 1,
  blockHeight: 1,
  depth: false,
}

export function gpuTextureFormatLayout(code: number): GpuTextureFormatLayout | null {
  return TEXTURE_FORMATS[code >>> 0] ?? null
}

export interface GpuTextureWriteLayout {
  readonly bytesPerRow: number
  readonly rowsPerImage: number
  readonly tightBytesPerRow: number
  readonly tightByteLength: number
  readonly requiresStaging: boolean
}

export function computeGpuTextureWriteLayout(
  layout: GpuTextureFormatLayout,
  width: number,
  height: number
): GpuTextureWriteLayout {
  const safeWidth = Math.max(1, Math.floor(width))
  const safeHeight = Math.max(1, Math.floor(height))
  const blocksX = Math.max(1, Math.ceil(safeWidth / layout.blockWidth))
  const blocksY = Math.max(1, Math.ceil(safeHeight / layout.blockHeight))
  const tightBytesPerRow = blocksX * layout.bytesPerBlock
  const requiresStaging = blocksY > 1 && tightBytesPerRow % 256 !== 0
  const bytesPerRow = requiresStaging ? Math.ceil(tightBytesPerRow / 256) * 256 : tightBytesPerRow
  return {
    bytesPerRow,
    rowsPerImage: blocksY,
    tightBytesPerRow,
    tightByteLength: tightBytesPerRow * blocksY,
    requiresStaging,
  }
}

export function srgbVariantOfFormat(format: GPUTextureFormat): GPUTextureFormat | null {
  if (format === "bgra8unorm") {
    return "bgra8unorm-srgb"
  }
  if (format === "rgba8unorm") {
    return "rgba8unorm-srgb"
  }
  return null
}

export interface GpuViewportLike {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly minDepth?: number
  readonly maxDepth?: number
}

export interface GpuScissorLike {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface ClampedGpuViewport {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly minDepth: number
  readonly maxDepth: number
}

function clampFiniteInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min
  }
  return Math.min(max, Math.max(min, Math.floor(value)))
}

export function clampViewportToTarget(
  viewport: GpuViewportLike,
  targetWidth: number,
  targetHeight: number
): ClampedGpuViewport {
  const boundWidth = Math.max(1, Number.isFinite(targetWidth) ? Math.floor(targetWidth) : 1)
  const boundHeight = Math.max(1, Number.isFinite(targetHeight) ? Math.floor(targetHeight) : 1)
  const x = clampFiniteInt(viewport.x, 0, boundWidth - 1)
  const y = clampFiniteInt(viewport.y, 0, boundHeight - 1)
  const rawWidth = Number.isFinite(viewport.width) ? Math.floor(viewport.width) : 1
  const rawHeight = Number.isFinite(viewport.height) ? Math.floor(viewport.height) : 1
  const width = Math.max(1, Math.min(Math.max(1, rawWidth), boundWidth - x))
  const height = Math.max(1, Math.min(Math.max(1, rawHeight), boundHeight - y))
  const rawMinDepth = viewport.minDepth ?? 0
  const rawMaxDepth = viewport.maxDepth ?? 1
  const clampedMinDepth = Math.min(1, Math.max(0, Number.isFinite(rawMinDepth) ? rawMinDepth : 0))
  const clampedMaxDepth = Math.min(1, Math.max(0, Number.isFinite(rawMaxDepth) ? rawMaxDepth : 1))
  // WebGPU requires minDepth <= maxDepth; swap reversed ranges rather than
  // emitting an invalid setViewport call.
  const minDepth = Math.min(clampedMinDepth, clampedMaxDepth)
  const maxDepth = Math.max(clampedMinDepth, clampedMaxDepth)
  return { x, y, width, height, minDepth, maxDepth }
}

export function clampScissorRectToTarget(
  rect: GpuScissorLike,
  targetWidth: number,
  targetHeight: number
): GpuScissorLike {
  const boundWidth = Math.max(1, Number.isFinite(targetWidth) ? Math.floor(targetWidth) : 1)
  const boundHeight = Math.max(1, Number.isFinite(targetHeight) ? Math.floor(targetHeight) : 1)
  const x = clampFiniteInt(rect.x, 0, boundWidth - 1)
  const y = clampFiniteInt(rect.y, 0, boundHeight - 1)
  const rawWidth = Number.isFinite(rect.width) ? Math.floor(rect.width) : 1
  const rawHeight = Number.isFinite(rect.height) ? Math.floor(rect.height) : 1
  const width = Math.max(1, Math.min(Math.max(1, rawWidth), boundWidth - x))
  const height = Math.max(1, Math.min(Math.max(1, rawHeight), boundHeight - y))
  return { x, y, width, height }
}

// Canvas renders always use depth24plus; offscreen depth/stencil render
// targets are not attached yet (only the on-screen canvas color/depth pair).
const CANVAS_DEPTH_FORMAT: GPUTextureFormat = "depth24plus"

interface GpuTextureRecord {
  readonly texture: GPUTexture
  readonly layout: GpuTextureFormatLayout
  readonly width: number
  readonly height: number
  readonly mipLevelCount: number
}

interface GpuPipelineRecord {
  readonly pipeline: GPURenderPipeline
  readonly hasDepth: boolean
  readonly colorFormat: GPUTextureFormat | null
}

function isNonNegativeInteger(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0
  )
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value > 0
}

function requireNonNegativeInteger(value: unknown, label: string): number {
  if (!isNonNegativeInteger(value)) {
    throw new Error(`${label} must be a non-negative integer (got ${String(value)})`)
  }
  return value
}

function isValidAddressMode(value: unknown): boolean {
  return value === "clamp-to-edge" || value === "repeat" || value === "mirror-repeat"
}

function isValidFilter(value: unknown): boolean {
  return value === "nearest" || value === "linear"
}

function validateSamplerDescriptor(desc: GpuSamplerDesc): void {
  for (const [name, value] of [
    ["addressModeU", desc.addressModeU],
    ["addressModeV", desc.addressModeV],
    ["addressModeW", desc.addressModeW],
  ] as const) {
    if (value !== undefined && !isValidAddressMode(value)) {
      throw new Error(`createSampler: invalid ${name} ${String(value)}`)
    }
  }
  for (const [name, value] of [
    ["magFilter", desc.magFilter],
    ["minFilter", desc.minFilter],
    ["mipmapFilter", desc.mipmapFilter],
  ] as const) {
    if (value !== undefined && !isValidFilter(value)) {
      throw new Error(`createSampler: invalid ${name} ${String(value)}`)
    }
  }
  const lodMin = desc.lodMinClamp
  const lodMax = desc.lodMaxClamp
  if (lodMin !== undefined && (!Number.isFinite(lodMin) || lodMin < 0 || lodMin > 32)) {
    throw new Error(`createSampler: lodMinClamp out of range [0, 32]: ${String(lodMin)}`)
  }
  if (lodMax !== undefined && (!Number.isFinite(lodMax) || lodMax < 0 || lodMax > 32)) {
    throw new Error(`createSampler: lodMaxClamp out of range [0, 32]: ${String(lodMax)}`)
  }
  if (lodMin !== undefined && lodMax !== undefined && lodMin > lodMax) {
    throw new Error(`createSampler: lodMinClamp ${lodMin} > lodMaxClamp ${lodMax}`)
  }
  if (
    desc.maxAnisotropy !== undefined &&
    (!Number.isInteger(desc.maxAnisotropy) || desc.maxAnisotropy < 1 || desc.maxAnisotropy > 16)
  ) {
    throw new Error(
      `createSampler: maxAnisotropy out of range [1, 16]: ${String(desc.maxAnisotropy)}`
    )
  }
}

export type GpuUploadMode = "shared" | "copy" | "n/a"

export interface RenderExecutor {
  readonly backend: "webgpu" | "2d" | "none"
  readonly deviceLabel: string | null
  readonly uploadMode: GpuUploadMode
  readonly sharedBufferSourceSupported: boolean | null
  setSharedMemory(memory: WebAssembly.Memory): void
  start(): void
  destroy(): void
}

export interface RenderExecutorOptions {
  readonly canvas: OffscreenCanvas
  readonly gpuCommands: SharedArrayBuffer
  readonly width: number
  readonly height: number
  readonly onPerf: (perf: PerfStats) => void
  readonly onError?: (error: unknown) => void
}

function unpackRgba(packed: number): readonly [number, number, number, number] {
  const value = packed >>> 0
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]
}

function makePerfState(
  onPerf: (perf: PerfStats) => void,
  backend: PerfStats["backend"],
  deviceLabel: string | null,
  uploadMode: GpuUploadMode,
  width: number,
  height: number
) {
  let frames = 0
  let windowFrames = 0
  let windowStart = performance.now()
  let lastFrameTime = windowStart
  let windowFrameMs = 0
  return {
    frame(now: number, getWidth: () => number, getHeight: () => number) {
      const delta = frames === 0 ? 0 : now - lastFrameTime
      lastFrameTime = now
      frames += 1
      windowFrames += 1
      windowFrameMs += delta
      const elapsed = now - windowStart
      if (elapsed >= 500) {
        onPerf({
          backend,
          fps: Math.round(((windowFrames * 1000) / elapsed) * 10) / 10,
          frameMs: Math.round((windowFrameMs / windowFrames) * 100) / 100,
          frames,
          width: getWidth(),
          height: getHeight(),
          deviceLabel,
          uploadMode,
        })
        windowStart = now
        windowFrames = 0
        windowFrameMs = 0
      }
    },
    initial() {
      onPerf({
        backend,
        fps: 0,
        frameMs: 0,
        frames: 0,
        width,
        height,
        deviceLabel,
        uploadMode,
      })
    },
    frameCount() {
      return frames
    },
  }
}

interface RingPump {
  start(): void
  destroy(): void
}

function createRingPump(options: {
  readonly consumer: GpuCommandRingConsumer
  readonly process: (descriptor: GpuCommandDescriptor) => void
  readonly hasPendingAsync: () => boolean
  readonly onError: (error: unknown) => void
  readonly parkTimeoutMs?: number
}): RingPump {
  let running = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let rafId: number | null = null
  const parkTimeoutMs = options.parkTimeoutMs ?? 8

  const scheduleTimeout = (delayMs: number): void => {
    if (!running) {
      return
    }
    timer = setTimeout(() => {
      timer = null
      slice()
    }, delayMs)
  }

  const scheduleFrame = (): void => {
    if (!running) {
      return
    }
    if (typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(() => {
        rafId = null
        slice()
      })
    } else {
      scheduleTimeout(0)
    }
  }

  const slice = (): void => {
    if (!running) {
      return
    }
    let presented = false
    try {
      while (running) {
        const observedSequence = options.consumer.sequence
        const processed = options.consumer.drain((descriptor) => {
          if (descriptor.opcode === GPU_OP_PRESENT) {
            presented = true
          }
          try {
            options.process(descriptor)
          } catch (error) {
            options.onError(error)
          }
        })
        if (!running) {
          return
        }
        if (processed > 0) {
          if (options.hasPendingAsync()) {
            // Yield to the event loop so mapAsync/onSubmittedWorkDone promises can settle.
            scheduleTimeout(0)
            return
          }
          if (presented) {
            // Yield so the OffscreenCanvas compositor can present the submitted frame.
            scheduleFrame()
            return
          }
          continue
        }
        if (options.hasPendingAsync()) {
          scheduleTimeout(0)
          return
        }
        // Ring empty: park on the cache-line isolated sequence futex until the
        // producer bumps/notifies it (or the short timeout expires).
        options.consumer.waitForSequence(observedSequence, parkTimeoutMs)
        if (options.consumer.hasCommands()) {
          continue
        }
        scheduleTimeout(0)
        return
      }
    } catch (error) {
      options.onError(error)
      scheduleTimeout(0)
    }
  }

  return {
    start() {
      if (running) {
        return
      }
      running = true
      slice()
    },
    destroy() {
      running = false
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      if (rafId !== null) {
        if (typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(rafId)
        }
        rafId = null
      }
    },
  }
}

const TRIANGLE_WGSL = `
struct VertexInput {
  @location(0) position: vec2<f32>,
  @location(1) color: vec4<f32>,
}
struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) color: vec4<f32>,
}
@vertex
fn vs(input: VertexInput) -> VertexOutput {
  var out: VertexOutput;
  out.position = vec4<f32>(input.position, 0.0, 1.0);
  out.color = input.color;
  return out;
}
@fragment
fn fs(input: VertexOutput) -> @location(0) vec4<f32> {
  return input.color;
}
`

const VERTEX_STRIDE_BYTES = 24

function buildDemoTriangle(offsetX = 0): Float32Array {
  // position (vec2) + color (vec4), matching TRIANGLE_WGSL's vertex layout.
  return new Float32Array([
    offsetX + 0.0,
    0.55,
    1.0,
    0.42,
    0.24,
    1.0,
    offsetX - 0.55,
    -0.45,
    0.32,
    0.78,
    1.0,
    1.0,
    offsetX + 0.55,
    -0.45,
    1.0,
    0.82,
    0.28,
    1.0,
  ])
}

async function detectSharedBufferSourceSupport(device: GPUDevice): Promise<boolean> {
  let buffer: GPUBuffer | null = null
  let texture: GPUTexture | null = null
  try {
    const sab = new SharedArrayBuffer(256)
    const view = new Uint8Array(sab)
    buffer = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    })
    device.queue.writeBuffer(buffer, 0, view.subarray(0, 16))
    texture = device.createTexture({
      size: { width: 1, height: 1 },
      format: "rgba8unorm",
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC,
    })
    device.queue.writeTexture(
      { texture },
      view.subarray(0, 4),
      { offset: 0, bytesPerRow: 4, rowsPerImage: 1 },
      { width: 1, height: 1 }
    )
    return true
  } catch (error) {
    console.warn(
      "SAB-backed ArrayBufferView rejected by GPUQueue.writeBuffer/writeTexture; falling back to non-shared copies:",
      error
    )
    return false
  } finally {
    buffer?.destroy()
    texture?.destroy()
  }
}

async function createDemoPipeline(
  device: GPUDevice,
  format: GPUTextureFormat
): Promise<GPURenderPipeline> {
  const shader = device.createShaderModule({ code: TRIANGLE_WGSL })
  const descriptor: GPURenderPipelineDescriptor = {
    layout: "auto",
    vertex: {
      module: shader,
      entryPoint: "vs",
      buffers: [
        {
          arrayStride: VERTEX_STRIDE_BYTES,
          attributes: [
            { shaderLocation: 0, offset: 0, format: "float32x2" },
            { shaderLocation: 1, offset: 8, format: "float32x4" },
          ],
        },
      ],
    },
    fragment: {
      module: shader,
      entryPoint: "fs",
      targets: [{ format }],
    },
    primitive: { topology: "triangle-list" },
  }
  if (typeof device.createRenderPipelineAsync === "function") {
    return await device.createRenderPipelineAsync(descriptor)
  }
  return device.createRenderPipeline(descriptor)
}

async function createWebGpuExecutor(
  options: RenderExecutorOptions
): Promise<RenderExecutor | null> {
  if (typeof navigator === "undefined" || !("gpu" in navigator)) {
    return null
  }
  const gpu = navigator.gpu
  if (!gpu) {
    return null
  }
  let device: GPUDevice | null = null
  try {
    const adapter = await gpu.requestAdapter()
    if (!adapter) {
      return null
    }
    const requiredFeatures: Array<GPUFeatureName> = []
    if (adapter.features.has("texture-compression-bc")) {
      requiredFeatures.push("texture-compression-bc")
    }
    if (adapter.features.has("shader-f16")) {
      requiredFeatures.push("shader-f16")
    }
    const gpuDevice = await adapter.requestDevice({ requiredFeatures })
    device = gpuDevice
    const info = adapter.info
    const labelParts: Array<string> = []
    for (const value of [info?.vendor, info?.architecture, info?.device, info?.description]) {
      const trimmed = value?.trim()
      if (trimmed) {
        labelParts.push(trimmed)
      }
    }
    const deviceLabel = labelParts.length > 0 ? labelParts.join("/") : null
    const format = gpu.getPreferredCanvasFormat()
    const canvasSrgbFormat = srgbVariantOfFormat(format)
    const sharedBufferSourceSupported = await detectSharedBufferSourceSupport(gpuDevice)
    const pipeline = await createDemoPipeline(gpuDevice, format)
    const context = options.canvas.getContext("webgpu")
    if (!context) {
      gpuDevice.destroy()
      return null
    }
    let currentWidth = options.width
    let currentHeight = options.height
    if (options.canvas.width !== currentWidth || options.canvas.height !== currentHeight) {
      options.canvas.width = currentWidth
      options.canvas.height = currentHeight
    }
    const configureCanvas = (): void => {
      context.configure({
        device: gpuDevice,
        format,
        alphaMode: "opaque",
        ...(canvasSrgbFormat ? { viewFormats: [canvasSrgbFormat] } : null),
      })
    }
    configureCanvas()
    const uploadMode: GpuUploadMode = sharedBufferSourceSupported ? "shared" : "copy"
    const onError =
      options.onError ?? ((error: unknown) => console.error("render executor error:", error))
    const perf = makePerfState(
      options.onPerf,
      "webgpu",
      deviceLabel,
      uploadMode,
      currentWidth,
      currentHeight
    )
    perf.initial()

    const consumer = new GpuCommandRingConsumer(options.gpuCommands)
    const completions = new GpuCompletionTable(options.gpuCommands)
    const buffers = new Map<number, GPUBuffer>()
    const textures = new Map<number, GpuTextureRecord>()
    const shaderModules = new Map<number, GPUShaderModule>()
    const pipelines = new Map<number, GpuPipelineRecord>()
    const samplers = new Map<number, GPUSampler>()
    const bindGroups = new Map<number, GPUBindGroup>()
    const maxBindGroups = Math.max(1, gpuDevice.limits.maxBindGroups || 4)
    const maxVertexBuffers = Math.max(1, gpuDevice.limits.maxVertexBuffers || 8)
    let sharedMemory: WebAssembly.Memory | null = null
    let pendingAsync = 0
    let frameEncoder: GPUCommandEncoder | null = null
    let frameTexture: GPUTexture | null = null
    let frameView: GPUTextureView | null = null
    const frameViews = new Map<GPUTextureFormat, GPUTextureView>()
    let activePass: GPURenderPassEncoder | null = null
    let activePassHasDepth = false
    let activePassColorFormat: GPUTextureFormat | null = null
    let depthTexture: GPUTexture | null = null
    let depthView: GPUTextureView | null = null
    let depthNeedsClear = true

    const builtInVertices = new Uint8Array(buildDemoTriangle().buffer)
    const builtInVertexBuffer = gpuDevice.createBuffer({
      size: builtInVertices.byteLength,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    })
    gpuDevice.queue.writeBuffer(builtInVertexBuffer, 0, builtInVertices)

    const resolveSourceView = (
      space: number,
      sourceOffset: number,
      byteLength: number
    ): Uint8Array => {
      if (byteLength <= 0) {
        return new Uint8Array(0)
      }
      if (space === GPU_SPACE_WASM_MEMORY) {
        if (!sharedMemory) {
          throw new Error("gpu write references shared wasm memory before attachMemory")
        }
        const backing = sharedMemory.buffer
        if (sourceOffset + byteLength > backing.byteLength) {
          throw new RangeError(
            `shared wasm source out of bounds: [${sourceOffset}, ${sourceOffset + byteLength}) > ${backing.byteLength}`
          )
        }
        return new Uint8Array(backing, sourceOffset, byteLength)
      }
      if (sourceOffset + byteLength > GPU_COMMAND_DATA_BYTES) {
        throw new RangeError(
          `gpu arena source out of bounds: [${sourceOffset}, ${sourceOffset + byteLength}) > ${GPU_COMMAND_DATA_BYTES}`
        )
      }
      return new Uint8Array(options.gpuCommands, GPU_COMMAND_DATA_OFFSET + sourceOffset, byteLength)
    }

    const ensureFrame = (): void => {
      if (!frameEncoder) {
        frameTexture = context.getCurrentTexture()
        frameView = null
        frameViews.clear()
        frameEncoder = gpuDevice.createCommandEncoder()
      }
    }

    const getFrameView = (colorFormat: GPUTextureFormat): GPUTextureView => {
      if (!frameTexture) {
        throw new Error("gpu render pass: frame texture has not been acquired")
      }
      if (colorFormat === format) {
        if (!frameView) {
          frameView = frameTexture.createView()
        }
        return frameView
      }
      let view = frameViews.get(colorFormat)
      if (!view) {
        view = frameTexture.createView({ format: colorFormat })
        frameViews.set(colorFormat, view)
      }
      return view
    }

    const ensureDepthView = (): GPUTextureView => {
      if (
        !depthTexture ||
        depthTexture.width !== currentWidth ||
        depthTexture.height !== currentHeight
      ) {
        depthTexture?.destroy()
        depthTexture = gpuDevice.createTexture({
          label: "canvas-depth",
          size: { width: currentWidth, height: currentHeight },
          format: CANVAS_DEPTH_FORMAT,
          sampleCount: 1,
          usage: GPUTextureUsage.RENDER_ATTACHMENT,
        })
        depthView = depthTexture.createView()
        depthNeedsClear = true
      }
      if (!depthView) {
        depthView = depthTexture.createView()
      }
      return depthView
    }

    const endActivePass = (): void => {
      if (activePass) {
        activePass.end()
        activePass = null
        activePassHasDepth = false
        activePassColorFormat = null
      }
    }

    const beginPass = (options: {
      readonly colorFormat: GPUTextureFormat
      readonly needsDepth: boolean
      readonly colorLoadOp: "clear" | "load"
      readonly clearValue?: {
        readonly r: number
        readonly g: number
        readonly b: number
        readonly a: number
      }
    }): GPURenderPassEncoder => {
      ensureFrame()
      if (!frameEncoder) {
        throw new Error("gpu render pass: command encoder is unavailable")
      }
      const colorAttachment: GPURenderPassColorAttachment = {
        view: getFrameView(options.colorFormat),
        loadOp: options.colorLoadOp,
        storeOp: "store",
        ...(options.clearValue ? { clearValue: options.clearValue } : null),
      }
      let depthStencilAttachment: GPURenderPassDepthStencilAttachment | undefined
      if (options.needsDepth) {
        const view = ensureDepthView()
        const depthLoadOp = depthNeedsClear ? "clear" : "load"
        depthStencilAttachment = {
          view,
          depthClearValue: 1,
          depthLoadOp,
          depthStoreOp: "store",
        }
        if (depthLoadOp === "clear") {
          depthNeedsClear = false
        }
      }
      const pass = frameEncoder.beginRenderPass({
        colorAttachments: [colorAttachment],
        depthStencilAttachment,
      })
      activePass = pass
      activePassHasDepth = options.needsDepth
      activePassColorFormat = options.colorFormat
      return pass
    }

    const openPassForPipeline = (
      needsDepth: boolean,
      colorFormat: GPUTextureFormat
    ): GPURenderPassEncoder => {
      ensureFrame()
      if (activePass) {
        if ((activePassHasDepth || !needsDepth) && activePassColorFormat === colorFormat) {
          return activePass
        }
        endActivePass()
      }
      // A draw without a preceding CLEAR preserves the current canvas
      // contents; explicit CLEAR commands open a clear pass immediately.
      return beginPass({
        colorFormat,
        needsDepth,
        colorLoadOp: "load",
      })
    }

    const finishFrame = (): void => {
      endActivePass()
      if (frameEncoder) {
        gpuDevice.queue.submit([frameEncoder.finish()])
        frameEncoder = null
        frameTexture = null
        frameView = null
        frameViews.clear()
      }
    }

    const process = (descriptor: GpuCommandDescriptor): void => {
      switch (descriptor.opcode) {
        case GPU_OP_RESIZE: {
          finishFrame()
          const nextWidth = Math.max(1, descriptor.a | 0)
          const nextHeight = Math.max(1, descriptor.b | 0)
          if (nextWidth === currentWidth && nextHeight === currentHeight) {
            break
          }
          currentWidth = nextWidth
          currentHeight = nextHeight
          depthTexture?.destroy()
          depthTexture = null
          depthView = null
          depthNeedsClear = true
          options.canvas.width = nextWidth
          options.canvas.height = nextHeight
          configureCanvas()
          break
        }
        case GPU_OP_CLEAR: {
          const [r, g, b, a] = unpackRgba(descriptor.a)
          ensureFrame()
          endActivePass()
          depthNeedsClear = true
          // Clear color immediately so a CLEAR with no following draw still
          // commits/presents on PRESENT. If a depth attachment already exists,
          // clear it here too; otherwise the next depth-using pass clears it.
          beginPass({
            colorFormat: format,
            needsDepth: depthTexture !== null,
            colorLoadOp: "clear",
            clearValue: { r: r / 255, g: g / 255, b: b / 255, a: a / 255 },
          })
          break
        }
        case GPU_OP_DRAW: {
          const pass = openPassForPipeline(false, format)
          pass.setPipeline(pipeline)
          const vertexBuffer = buffers.get(descriptor.handle) ?? builtInVertexBuffer
          pass.setVertexBuffer(0, vertexBuffer)
          pass.draw(descriptor.a > 0 ? descriptor.a : 3)
          break
        }
        case GPU_OP_PRESENT: {
          finishFrame()
          perf.frame(
            performance.now(),
            () => currentWidth,
            () => currentHeight
          )
          recordGpuPresentedFrame(options.gpuCommands, descriptor.a)
          break
        }
        case GPU_OP_CREATE_BUFFER: {
          const existing = buffers.get(descriptor.handle)
          existing?.destroy()
          const usage =
            descriptor.b !== 0 ? descriptor.b : GPUBufferUsage.COPY_DST | GPUBufferUsage.VERTEX
          const buffer = gpuDevice.createBuffer({
            size: Math.max(4, descriptor.a),
            usage,
          })
          buffers.set(descriptor.handle, buffer)
          break
        }
        case GPU_OP_WRITE_BUFFER: {
          const buffer = buffers.get(descriptor.handle)
          if (!buffer) {
            throw new Error(`gpu writeBuffer: unknown buffer handle ${descriptor.handle}`)
          }
          const source = resolveSourceView(descriptor.d, descriptor.b, descriptor.c)
          if (descriptor.a + source.byteLength > buffer.size) {
            throw new RangeError(
              `gpu writeBuffer out of bounds: [${descriptor.a}, ${descriptor.a + source.byteLength}) > ${buffer.size}`
            )
          }
          const upload = prepareUploadView(source, sharedBufferSourceSupported)
          if (upload.bytes.byteLength > 0) {
            gpuDevice.queue.writeBuffer(buffer, descriptor.a, upload.bytes)
          }
          break
        }
        case GPU_OP_CREATE_TEXTURE: {
          const existing = textures.get(descriptor.handle)
          existing?.texture.destroy()
          const knownLayout = gpuTextureFormatLayout(descriptor.c)
          if (!knownLayout) {
            onError(
              new Error(
                `createTexture: unknown texture format code ${descriptor.c}; falling back to ${UNKNOWN_TEXTURE_FORMAT_FALLBACK}`
              )
            )
          }
          const layout = knownLayout ?? UNKNOWN_TEXTURE_FORMAT_LAYOUT
          if (layout.requiresBcFeature && !gpuDevice.features.has("texture-compression-bc")) {
            throw new Error(
              `createTexture: format ${layout.format} requires the texture-compression-bc feature`
            )
          }
          const width = Math.max(1, descriptor.a | 0)
          const height = Math.max(1, descriptor.b | 0)
          const mipLevelCount = Math.max(1, descriptor.d | 0 || 1)
          const depth = layout.depth
          const texture = gpuDevice.createTexture({
            size: { width, height },
            format: layout.format,
            mipLevelCount,
            // Depth formats need COPY_DST/COPY_SRC for upload/readback paths.
            usage: depth
              ? GPUTextureUsage.RENDER_ATTACHMENT |
                GPUTextureUsage.TEXTURE_BINDING |
                GPUTextureUsage.COPY_DST |
                GPUTextureUsage.COPY_SRC
              : GPUTextureUsage.COPY_DST |
                GPUTextureUsage.COPY_SRC |
                GPUTextureUsage.TEXTURE_BINDING |
                GPUTextureUsage.RENDER_ATTACHMENT,
          })
          textures.set(descriptor.handle, {
            texture,
            layout,
            width,
            height,
            mipLevelCount,
          })
          break
        }
        case GPU_OP_WRITE_TEXTURE: {
          const record = textures.get(descriptor.handle)
          if (!record) {
            throw new Error(`gpu writeTexture: unknown texture handle ${descriptor.handle}`)
          }
          // h is currently unused by recordWriteTexture (always 0); treat a
          // non-zero value as the mip level for future-compatible uploads.
          const mipLevel = descriptor.h >>> 0
          if (mipLevel >= record.mipLevelCount) {
            throw new RangeError(
              `gpu writeTexture: mip level ${mipLevel} out of range [0, ${record.mipLevelCount})`
            )
          }
          const x = descriptor.c | 0
          const y = descriptor.d | 0
          const width = descriptor.e | 0
          const height = descriptor.f | 0
          if (x < 0 || y < 0 || width <= 0 || height <= 0) {
            throw new RangeError(
              `gpu writeTexture: invalid region x=${x} y=${y} w=${width} h=${height}`
            )
          }
          const mipWidth = Math.max(1, record.width >> mipLevel)
          const mipHeight = Math.max(1, record.height >> mipLevel)
          if (x + width > mipWidth || y + height > mipHeight) {
            throw new RangeError(
              `gpu writeTexture: region [${x},${y} ${width}x${height}] exceeds mip ${mipLevel} size ${mipWidth}x${mipHeight}`
            )
          }
          if (record.layout.blockWidth > 1 || record.layout.blockHeight > 1) {
            if (x % record.layout.blockWidth !== 0 || y % record.layout.blockHeight !== 0) {
              throw new RangeError(
                `gpu writeTexture: origin [${x},${y}] must align to ${record.layout.blockWidth}x${record.layout.blockHeight} blocks for ${record.layout.format}`
              )
            }
          }
          const layout = computeGpuTextureWriteLayout(record.layout, width, height)
          const source = resolveSourceView(descriptor.g, descriptor.a, descriptor.b)
          if (source.byteLength < layout.tightByteLength) {
            throw new RangeError(
              `gpu writeTexture: source too small: ${source.byteLength} < ${layout.tightByteLength}`
            )
          }
          let payload: Uint8Array = source
          if (layout.requiresStaging) {
            const aligned = new Uint8Array(layout.bytesPerRow * layout.rowsPerImage)
            for (let row = 0; row < layout.rowsPerImage; row += 1) {
              aligned.set(
                source.subarray(row * layout.tightBytesPerRow, (row + 1) * layout.tightBytesPerRow),
                row * layout.bytesPerRow
              )
            }
            payload = aligned
          }
          const upload = prepareUploadView(
            payload,
            payload === source ? sharedBufferSourceSupported : true
          )
          const copyTexture = {
            texture: record.texture,
            mipLevel,
            origin: { x, y, z: 0 },
            ...(record.layout.copyAspect ? { aspect: record.layout.copyAspect } : null),
          }
          gpuDevice.queue.writeTexture(
            copyTexture,
            upload.bytes,
            {
              offset: 0,
              bytesPerRow: layout.bytesPerRow,
              rowsPerImage: layout.rowsPerImage,
            },
            { width, height, depthOrArrayLayers: 1 }
          )
          break
        }
        case GPU_OP_COPY_BUFFER: {
          const source = buffers.get(descriptor.handle)
          const destination = buffers.get(descriptor.b)
          if (!source || !destination) {
            throw new Error(`gpu copyBuffer: unknown handle ${descriptor.handle}->${descriptor.b}`)
          }
          if (
            descriptor.a + descriptor.d > source.size ||
            descriptor.c + descriptor.d > destination.size
          ) {
            throw new RangeError("gpu copyBuffer range exceeds buffer size")
          }
          const encoder = gpuDevice.createCommandEncoder()
          encoder.copyBufferToBuffer(source, descriptor.a, destination, descriptor.c, descriptor.d)
          gpuDevice.queue.submit([encoder.finish()])
          break
        }
        case GPU_OP_CREATE_SHADER_MODULE: {
          const source = new TextDecoder().decode(
            resolveSourceView(descriptor.c, descriptor.a, descriptor.b).slice()
          )
          shaderModules.set(
            descriptor.handle,
            gpuDevice.createShaderModule({ label: `shader-${descriptor.handle}`, code: source })
          )
          break
        }
        case GPU_OP_CREATE_RENDER_PIPELINE: {
          const desc = decodeGpuDescriptor<GpuRenderPipelineDesc>(
            resolveSourceView(descriptor.c, descriptor.a, descriptor.b)
          )
          if (
            !desc.vertex ||
            typeof desc.vertex.entryPoint !== "string" ||
            desc.vertex.entryPoint.length === 0
          ) {
            throw new Error("createRenderPipeline: vertex.entryPoint must be a non-empty string")
          }
          const vertexModule = shaderModules.get(desc.vertex.module)
          if (!vertexModule) {
            throw new Error(`createRenderPipeline: unknown vertex module ${desc.vertex.module}`)
          }
          let fragmentModule: GPUShaderModule | undefined
          if (desc.fragment) {
            if (
              typeof desc.fragment.entryPoint !== "string" ||
              desc.fragment.entryPoint.length === 0
            ) {
              throw new Error(
                "createRenderPipeline: fragment.entryPoint must be a non-empty string"
              )
            }
            fragmentModule = shaderModules.get(desc.fragment.module)
            if (!fragmentModule) {
              throw new Error(
                `createRenderPipeline: unknown fragment module ${desc.fragment.module}`
              )
            }
          }
          const rawColorTargets = Array.isArray(desc.colorTargets) ? desc.colorTargets : []
          if (desc.fragment && rawColorTargets.length === 0) {
            throw new Error(
              "createRenderPipeline: fragment stage requires at least one color target"
            )
          }
          const colorTargets = rawColorTargets.map((target: GpuColorTargetDesc, index: number) => {
            if (!target || typeof target.format !== "string" || target.format.length === 0) {
              throw new Error(
                `createRenderPipeline: colorTargets[${index}].format must be non-empty`
              )
            }
            let targetFormat: GPUTextureFormat
            if (target.format === GPU_CANVAS_FORMAT_TOKEN) {
              targetFormat = format
            } else if (target.format === GPU_CANVAS_SRGB_FORMAT_TOKEN) {
              if (!canvasSrgbFormat) {
                throw new Error(
                  `createRenderPipeline: canvas-srgb is unsupported for preferred format ${format}`
                )
              }
              targetFormat = canvasSrgbFormat
            } else {
              targetFormat = target.format
            }
            return {
              format: targetFormat,
              blend: target.blend
                ? {
                    color: { ...target.blend.color },
                    alpha: { ...target.blend.alpha },
                  }
                : undefined,
              writeMask: target.writeMask,
            }
          })
          if (!Array.isArray(desc.vertexBuffers)) {
            throw new Error("createRenderPipeline: vertexBuffers must be an array")
          }
          const vertexBuffers = desc.vertexBuffers.map(
            (buffer: GpuVertexBufferLayoutDesc, bufferIndex: number) => {
              if (!isPositiveInteger(buffer.arrayStride)) {
                throw new Error(
                  `createRenderPipeline: vertexBuffers[${bufferIndex}].arrayStride must be positive`
                )
              }
              if (
                buffer.stepMode !== undefined &&
                buffer.stepMode !== "vertex" &&
                buffer.stepMode !== "instance"
              ) {
                throw new Error(
                  `createRenderPipeline: vertexBuffers[${bufferIndex}].stepMode is invalid`
                )
              }
              if (!Array.isArray(buffer.attributes)) {
                throw new Error(
                  `createRenderPipeline: vertexBuffers[${bufferIndex}].attributes must be an array`
                )
              }
              const attributes = buffer.attributes.map(
                (attribute: GpuVertexAttributeDesc, attributeIndex: number) => {
                  if (!isNonNegativeInteger(attribute.shaderLocation)) {
                    throw new Error(
                      `createRenderPipeline: vertexBuffers[${bufferIndex}].attributes[${attributeIndex}].shaderLocation must be a non-negative integer`
                    )
                  }
                  if (!isNonNegativeInteger(attribute.offset)) {
                    throw new Error(
                      `createRenderPipeline: vertexBuffers[${bufferIndex}].attributes[${attributeIndex}].offset must be a non-negative integer`
                    )
                  }
                  if (typeof attribute.format !== "string" || attribute.format.length === 0) {
                    throw new Error(
                      `createRenderPipeline: vertexBuffers[${bufferIndex}].attributes[${attributeIndex}].format is invalid`
                    )
                  }
                  if (
                    attribute.format.startsWith("float16") &&
                    !gpuDevice.features.has("shader-f16")
                  ) {
                    throw new Error(
                      `createRenderPipeline: vertex format ${attribute.format} requires the shader-f16 feature`
                    )
                  }
                  return {
                    shaderLocation: attribute.shaderLocation,
                    offset: attribute.offset,
                    format: attribute.format,
                  }
                }
              )
              return {
                arrayStride: buffer.arrayStride,
                stepMode: buffer.stepMode ?? "vertex",
                attributes,
              }
            }
          )
          const topologyValues = new Set([
            "point-list",
            "line-list",
            "line-strip",
            "triangle-list",
            "triangle-strip",
          ])
          const topology = desc.primitive?.topology ?? "triangle-list"
          if (!topologyValues.has(topology)) {
            throw new Error(`createRenderPipeline: invalid topology ${String(topology)}`)
          }
          const stripIndexFormat = desc.primitive?.stripIndexFormat
          if (
            stripIndexFormat !== undefined &&
            stripIndexFormat !== "uint16" &&
            stripIndexFormat !== "uint32"
          ) {
            throw new Error(
              `createRenderPipeline: invalid stripIndexFormat ${String(stripIndexFormat)}`
            )
          }
          const cullMode = desc.primitive?.cullMode ?? "none"
          if (cullMode !== "none" && cullMode !== "front" && cullMode !== "back") {
            throw new Error(`createRenderPipeline: invalid cullMode ${String(cullMode)}`)
          }
          const frontFace = desc.primitive?.frontFace ?? "ccw"
          if (frontFace !== "ccw" && frontFace !== "cw") {
            throw new Error(`createRenderPipeline: invalid frontFace ${String(frontFace)}`)
          }
          let depthStencil: GPURenderPipelineDescriptor["depthStencil"]
          if (desc.depthStencil) {
            if (desc.depthStencil.format !== CANVAS_DEPTH_FORMAT) {
              throw new Error(
                `createRenderPipeline: unsupported depthStencil format ${String(desc.depthStencil.format)}; only ${CANVAS_DEPTH_FORMAT} is supported (offscreen depth targets unsupported)`
              )
            }
            const depthCompare = desc.depthStencil.depthCompare ?? "less"
            const validDepthCompare = new Set([
              "never",
              "less",
              "equal",
              "less-equal",
              "greater",
              "not-equal",
              "greater-equal",
              "always",
            ])
            if (!validDepthCompare.has(depthCompare)) {
              throw new Error(`createRenderPipeline: invalid depthCompare ${String(depthCompare)}`)
            }
            if (
              desc.depthStencil.depthWriteEnabled !== undefined &&
              typeof desc.depthStencil.depthWriteEnabled !== "boolean"
            ) {
              throw new Error("createRenderPipeline: depthWriteEnabled must be a boolean")
            }
            depthStencil = {
              format: CANVAS_DEPTH_FORMAT,
              depthWriteEnabled: desc.depthStencil.depthWriteEnabled ?? true,
              depthCompare,
            }
          }
          const multisampleCount = desc.multisample?.count ?? 1
          if (!isPositiveInteger(multisampleCount)) {
            throw new Error(
              `createRenderPipeline: invalid multisample count ${String(multisampleCount)}`
            )
          }
          const pipelineDescriptor: GPURenderPipelineDescriptor = {
            label: desc.label ?? `pipeline-${descriptor.handle}`,
            layout: "auto",
            vertex: {
              module: vertexModule,
              entryPoint: desc.vertex.entryPoint,
              buffers: vertexBuffers,
            },
            fragment:
              desc.fragment && fragmentModule
                ? {
                    module: fragmentModule,
                    entryPoint: desc.fragment.entryPoint,
                    targets: colorTargets,
                  }
                : undefined,
            primitive: {
              topology,
              stripIndexFormat,
              cullMode,
              frontFace,
            },
            depthStencil,
            multisample: { count: multisampleCount },
          }
          const created = gpuDevice.createRenderPipeline(pipelineDescriptor)
          pipelines.set(descriptor.handle, {
            pipeline: created,
            hasDepth: depthStencil !== undefined,
            colorFormat: colorTargets[0]?.format ?? null,
          })
          break
        }
        case GPU_OP_CREATE_SAMPLER: {
          const desc = decodeGpuDescriptor<GpuSamplerDesc>(
            resolveSourceView(descriptor.c, descriptor.a, descriptor.b)
          )
          validateSamplerDescriptor(desc)
          const sampler = gpuDevice.createSampler({
            label: desc.label,
            addressModeU: desc.addressModeU,
            addressModeV: desc.addressModeV,
            addressModeW: desc.addressModeW,
            magFilter: desc.magFilter,
            minFilter: desc.minFilter,
            mipmapFilter: desc.mipmapFilter,
            lodMinClamp: desc.lodMinClamp,
            lodMaxClamp: desc.lodMaxClamp,
            maxAnisotropy: desc.maxAnisotropy,
          })
          samplers.set(descriptor.handle, sampler)
          break
        }
        case GPU_OP_CREATE_BIND_GROUP: {
          const desc = decodeGpuDescriptor<GpuBindGroupDesc>(
            resolveSourceView(descriptor.c, descriptor.a, descriptor.b)
          )
          const pipelineRecord = pipelines.get(desc.pipeline)
          if (!pipelineRecord) {
            throw new Error(`createBindGroup: unknown pipeline ${desc.pipeline}`)
          }
          if (!isNonNegativeInteger(desc.group) || desc.group >= maxBindGroups) {
            throw new RangeError(
              `createBindGroup: invalid bind group index ${String(desc.group)} (max ${maxBindGroups})`
            )
          }
          if (!Array.isArray(desc.entries)) {
            throw new Error("createBindGroup: entries must be an array")
          }
          const seenBindings = new Set<number>()
          const entries: Array<GPUBindGroupEntry> = desc.entries.map(
            (entry: GpuBindGroupEntryDesc, index: number) => {
              if (!entry || !isNonNegativeInteger(entry.binding)) {
                throw new Error(
                  `createBindGroup: entries[${index}].binding must be a non-negative integer`
                )
              }
              if (seenBindings.has(entry.binding)) {
                throw new Error(`createBindGroup: duplicate binding ${entry.binding}`)
              }
              seenBindings.add(entry.binding)
              if (entry.kind === "buffer") {
                const buffer = buffers.get(entry.handle)
                if (!buffer) {
                  throw new Error(`createBindGroup: unknown buffer ${entry.handle}`)
                }
                const offset = entry.offset ?? 0
                if (!isNonNegativeInteger(offset) || offset > buffer.size) {
                  throw new RangeError(
                    `createBindGroup: invalid buffer offset ${String(entry.offset)} for handle ${entry.handle}`
                  )
                }
                if (
                  entry.size !== undefined &&
                  (!isPositiveInteger(entry.size) || offset + entry.size > buffer.size)
                ) {
                  throw new RangeError(
                    `createBindGroup: invalid buffer size ${String(entry.size)} for handle ${entry.handle}`
                  )
                }
                return {
                  binding: entry.binding,
                  resource: {
                    buffer,
                    offset,
                    size: entry.size,
                  },
                }
              }
              if (entry.kind === "texture") {
                const record = textures.get(entry.handle)
                if (!record) {
                  throw new Error(`createBindGroup: unknown texture ${entry.handle}`)
                }
                if (
                  entry.dimension !== undefined &&
                  entry.dimension !== "1d" &&
                  entry.dimension !== "2d" &&
                  entry.dimension !== "2d-array" &&
                  entry.dimension !== "cube" &&
                  entry.dimension !== "cube-array" &&
                  entry.dimension !== "3d"
                ) {
                  throw new Error(
                    `createBindGroup: invalid texture dimension ${String(entry.dimension)}`
                  )
                }
                const baseMipLevel = entry.baseMipLevel ?? 0
                if (!isNonNegativeInteger(baseMipLevel) || baseMipLevel >= record.mipLevelCount) {
                  throw new RangeError(
                    `createBindGroup: baseMipLevel ${String(entry.baseMipLevel)} out of range for texture ${entry.handle}`
                  )
                }
                if (
                  entry.mipLevelCount !== undefined &&
                  (!isPositiveInteger(entry.mipLevelCount) ||
                    baseMipLevel + entry.mipLevelCount > record.mipLevelCount)
                ) {
                  throw new RangeError(
                    `createBindGroup: mipLevelCount ${String(entry.mipLevelCount)} out of range for texture ${entry.handle}`
                  )
                }
                return {
                  binding: entry.binding,
                  resource: record.texture.createView({
                    dimension: entry.dimension,
                    format: entry.viewFormat,
                    aspect: record.layout.viewAspect,
                    baseMipLevel,
                    mipLevelCount: entry.mipLevelCount,
                  }),
                }
              }
              if (entry.kind === "sampler") {
                const sampler = samplers.get(entry.handle)
                if (!sampler) {
                  throw new Error(`createBindGroup: unknown sampler ${entry.handle}`)
                }
                return { binding: entry.binding, resource: sampler }
              }
              throw new Error(`createBindGroup: unknown entry kind ${String(entry.kind)}`)
            }
          )
          let layout: GPUBindGroupLayout
          try {
            layout = pipelineRecord.pipeline.getBindGroupLayout(desc.group)
          } catch (error) {
            throw new Error(
              `createBindGroup: pipeline ${desc.pipeline} has no bind group layout for group ${desc.group}`,
              { cause: error }
            )
          }
          const bindGroup = gpuDevice.createBindGroup({
            label: desc.label,
            layout,
            entries,
          })
          bindGroups.set(descriptor.handle, bindGroup)
          break
        }
        case GPU_OP_DRAW_PRIMITIVES: {
          const desc = decodeGpuDescriptor<GpuDrawPrimitivesDesc>(
            resolveSourceView(descriptor.c, descriptor.a, descriptor.b)
          )
          const pipelineRecord = pipelines.get(desc.pipeline)
          if (!pipelineRecord) {
            throw new Error(`drawPrimitives: unknown pipeline ${desc.pipeline}`)
          }
          if (!Array.isArray(desc.vertexBuffers)) {
            throw new Error("drawPrimitives: vertexBuffers must be an array")
          }
          const vertexBindings = desc.vertexBuffers.map(
            (binding: GpuDrawPrimitivesDesc["vertexBuffers"][number], index: number) => {
              if (!isNonNegativeInteger(binding.slot) || binding.slot >= maxVertexBuffers) {
                throw new RangeError(
                  `drawPrimitives: vertexBuffers[${index}].slot ${String(binding.slot)} out of range [0, ${maxVertexBuffers})`
                )
              }
              const buffer = buffers.get(binding.handle)
              if (!buffer) {
                throw new Error(`drawPrimitives: unknown vertex buffer ${binding.handle}`)
              }
              const offset = requireNonNegativeInteger(
                binding.offset ?? 0,
                `drawPrimitives.vertexBuffers[${index}].offset`
              )
              if (offset > buffer.size) {
                throw new RangeError(
                  `drawPrimitives: vertex buffer offset ${offset} exceeds size ${buffer.size}`
                )
              }
              if (
                binding.size !== undefined &&
                (!isPositiveInteger(binding.size) || offset + binding.size > buffer.size)
              ) {
                throw new RangeError(
                  `drawPrimitives: vertex buffer size ${String(binding.size)} out of range for handle ${binding.handle}`
                )
              }
              return {
                slot: binding.slot,
                buffer,
                offset,
                size: binding.size,
              }
            }
          )
          let indexBinding: {
            readonly buffer: GPUBuffer
            readonly format: "uint16" | "uint32"
            readonly offset: number
            readonly size?: number
          } | null = null
          if (desc.indexBuffer) {
            const buffer = buffers.get(desc.indexBuffer.handle)
            if (!buffer) {
              throw new Error(`drawPrimitives: unknown index buffer ${desc.indexBuffer.handle}`)
            }
            if (desc.indexBuffer.format !== "uint16" && desc.indexBuffer.format !== "uint32") {
              throw new Error(
                `drawPrimitives: invalid index format ${String(desc.indexBuffer.format)}`
              )
            }
            const offset = requireNonNegativeInteger(
              desc.indexBuffer.offset ?? 0,
              "drawPrimitives.indexBuffer.offset"
            )
            if (offset > buffer.size) {
              throw new RangeError(
                `drawPrimitives: index buffer offset ${offset} exceeds size ${buffer.size}`
              )
            }
            if (
              desc.indexBuffer.size !== undefined &&
              (!isPositiveInteger(desc.indexBuffer.size) ||
                offset + desc.indexBuffer.size > buffer.size)
            ) {
              throw new RangeError(
                `drawPrimitives: index buffer size ${String(desc.indexBuffer.size)} out of range for handle ${desc.indexBuffer.handle}`
              )
            }
            indexBinding = {
              buffer,
              format: desc.indexBuffer.format,
              offset,
              size: desc.indexBuffer.size,
            }
          }
          if (!Array.isArray(desc.bindGroups)) {
            throw new Error("drawPrimitives: bindGroups must be an array")
          }
          const seenGroupIndices = new Set<number>()
          const bindings = desc.bindGroups.map(
            (binding: GpuDrawPrimitivesDesc["bindGroups"][number], index: number) => {
              if (!isNonNegativeInteger(binding.index) || binding.index >= maxBindGroups) {
                throw new RangeError(
                  `drawPrimitives: bindGroups[${index}].index ${String(binding.index)} out of range [0, ${maxBindGroups})`
                )
              }
              if (seenGroupIndices.has(binding.index)) {
                throw new Error(`drawPrimitives: duplicate bind group index ${binding.index}`)
              }
              seenGroupIndices.add(binding.index)
              const group = bindGroups.get(binding.handle)
              if (!group) {
                throw new Error(`drawPrimitives: unknown bind group ${binding.handle}`)
              }
              return { index: binding.index, group }
            }
          )
          const draw = desc.draw
          if (!draw || typeof draw !== "object") {
            throw new Error("drawPrimitives: draw descriptor is missing")
          }
          if (draw.kind === "indexed") {
            requireNonNegativeInteger(draw.indexCount, "drawPrimitives.draw.indexCount")
            if (draw.instanceCount !== undefined) {
              requireNonNegativeInteger(draw.instanceCount, "drawPrimitives.draw.instanceCount")
            }
            if (draw.firstIndex !== undefined) {
              requireNonNegativeInteger(draw.firstIndex, "drawPrimitives.draw.firstIndex")
            }
            if (
              draw.baseVertex !== undefined &&
              (!Number.isFinite(draw.baseVertex) || !Number.isInteger(draw.baseVertex))
            ) {
              throw new Error(
                `drawPrimitives: baseVertex must be an integer (got ${String(draw.baseVertex)})`
              )
            }
            if (draw.firstInstance !== undefined) {
              requireNonNegativeInteger(draw.firstInstance, "drawPrimitives.draw.firstInstance")
            }
          } else if (draw.kind === "non-indexed") {
            requireNonNegativeInteger(draw.vertexCount, "drawPrimitives.draw.vertexCount")
            if (draw.instanceCount !== undefined) {
              requireNonNegativeInteger(draw.instanceCount, "drawPrimitives.draw.instanceCount")
            }
            if (draw.firstVertex !== undefined) {
              requireNonNegativeInteger(draw.firstVertex, "drawPrimitives.draw.firstVertex")
            }
            if (draw.firstInstance !== undefined) {
              requireNonNegativeInteger(draw.firstInstance, "drawPrimitives.draw.firstInstance")
            }
          } else {
            throw new Error("drawPrimitives: invalid draw kind")
          }
          if (
            desc.viewport !== undefined &&
            (typeof desc.viewport !== "object" || desc.viewport === null)
          ) {
            throw new Error("drawPrimitives: viewport must be an object")
          }
          if (
            desc.scissor !== undefined &&
            (typeof desc.scissor !== "object" || desc.scissor === null)
          ) {
            throw new Error("drawPrimitives: scissor must be an object")
          }
          const viewport = desc.viewport
            ? clampViewportToTarget(desc.viewport, currentWidth, currentHeight)
            : null
          const scissor = desc.scissor
            ? clampScissorRectToTarget(desc.scissor, currentWidth, currentHeight)
            : null
          const colorFormat = pipelineRecord.colorFormat ?? format
          const pass = openPassForPipeline(pipelineRecord.hasDepth, colorFormat)
          pass.setPipeline(pipelineRecord.pipeline)
          for (const binding of vertexBindings) {
            pass.setVertexBuffer(binding.slot, binding.buffer, binding.offset, binding.size)
          }
          if (indexBinding) {
            pass.setIndexBuffer(
              indexBinding.buffer,
              indexBinding.format,
              indexBinding.offset,
              indexBinding.size
            )
          }
          for (const binding of bindings) {
            pass.setBindGroup(binding.index, binding.group)
          }
          if (viewport) {
            pass.setViewport(
              viewport.x,
              viewport.y,
              viewport.width,
              viewport.height,
              viewport.minDepth,
              viewport.maxDepth
            )
          }
          if (scissor) {
            pass.setScissorRect(scissor.x, scissor.y, scissor.width, scissor.height)
          }
          if (draw.kind === "indexed") {
            pass.drawIndexed(
              draw.indexCount,
              draw.instanceCount ?? 1,
              draw.firstIndex ?? 0,
              draw.baseVertex ?? 0,
              draw.firstInstance ?? 0
            )
          } else {
            pass.draw(
              draw.vertexCount,
              draw.instanceCount ?? 1,
              draw.firstVertex ?? 0,
              draw.firstInstance ?? 0
            )
          }
          break
        }
        case GPU_OP_DESTROY_RESOURCE: {
          const buffer = buffers.get(descriptor.handle)
          if (buffer) {
            buffer.destroy()
            buffers.delete(descriptor.handle)
          }
          const texture = textures.get(descriptor.handle)
          if (texture) {
            texture.texture.destroy()
            textures.delete(descriptor.handle)
          }
          shaderModules.delete(descriptor.handle)
          pipelines.delete(descriptor.handle)
          samplers.delete(descriptor.handle)
          bindGroups.delete(descriptor.handle)
          break
        }
        case GPU_OP_MAP_READBACK: {
          const buffer = buffers.get(descriptor.handle)
          const slot = descriptor.a
          if (!buffer) {
            completions.fail(slot, 2)
            break
          }
          const offset = descriptor.b
          const size = descriptor.c
          const destinationOffset = descriptor.d
          pendingAsync += 1
          buffer
            .mapAsync(GPUMapMode.READ, offset, size)
            .then(() => {
              try {
                const mapped = new Uint8Array(buffer.getMappedRange(offset, size))
                if (destinationOffset + mapped.byteLength > GPU_COMMAND_DATA_BYTES) {
                  throw new RangeError("gpu readback destination exceeds arena")
                }
                new Uint8Array(
                  options.gpuCommands,
                  GPU_COMMAND_DATA_OFFSET + destinationOffset,
                  mapped.byteLength
                ).set(mapped)
                buffer.unmap()
                completions.complete(slot, 0, mapped.byteLength)
              } catch (error) {
                try {
                  buffer.unmap()
                } catch {
                  // Buffer may already be unmapped.
                }
                completions.fail(slot, 2)
                onError(error)
              }
            })
            .catch((error: unknown) => {
              completions.fail(slot, 1)
              onError(error)
            })
            .finally(() => {
              pendingAsync -= 1
            })
          break
        }
        case GPU_OP_ON_SUBMITTED_WORK_DONE: {
          const slot = descriptor.a
          pendingAsync += 1
          gpuDevice.queue
            .onSubmittedWorkDone()
            .then(() => {
              completions.complete(slot, 0, 0)
            })
            .catch((error: unknown) => {
              completions.fail(slot, 1)
              onError(error)
            })
            .finally(() => {
              pendingAsync -= 1
            })
          break
        }
        default:
          console.warn(`unknown gpu command opcode: ${descriptor.opcode}`)
          break
      }
    }

    const pump = createRingPump({
      consumer,
      process,
      hasPendingAsync: () => pendingAsync > 0,
      onError,
    })

    return {
      backend: "webgpu",
      deviceLabel,
      uploadMode,
      sharedBufferSourceSupported,
      setSharedMemory(memory: WebAssembly.Memory) {
        sharedMemory = memory
      },
      start() {
        pump.start()
      },
      destroy() {
        pump.destroy()
        endActivePass()
        for (const buffer of buffers.values()) {
          buffer.destroy()
        }
        buffers.clear()
        for (const record of textures.values()) {
          record.texture.destroy()
        }
        textures.clear()
        shaderModules.clear()
        pipelines.clear()
        samplers.clear()
        bindGroups.clear()
        depthTexture?.destroy()
        depthTexture = null
        depthView = null
        builtInVertexBuffer.destroy()
        try {
          context.unconfigure()
        } catch {
          // Context may already be lost.
        }
        try {
          device?.destroy()
        } catch {
          // Device may already be destroyed.
        }
      },
    }
  } catch (error) {
    try {
      device?.destroy()
    } catch {
      // Device may already be destroyed.
    }
    console.warn("WebGPU initialization failed, falling back to 2D in Render Worker:", error)
    return null
  }
}

function create2dExecutor(options: RenderExecutorOptions): RenderExecutor | null {
  const context2d = options.canvas.getContext("2d")
  if (!context2d) {
    return null
  }
  let currentWidth = options.width
  let currentHeight = options.height
  if (options.canvas.width !== currentWidth || options.canvas.height !== currentHeight) {
    options.canvas.width = currentWidth
    options.canvas.height = currentHeight
  }
  const onError =
    options.onError ?? ((error: unknown) => console.error("render executor error:", error))
  const perf = makePerfState(options.onPerf, "2d", null, "n/a", currentWidth, currentHeight)
  perf.initial()
  const consumer = new GpuCommandRingConsumer(options.gpuCommands)
  const completions = new GpuCompletionTable(options.gpuCommands)

  const process = (descriptor: GpuCommandDescriptor): void => {
    switch (descriptor.opcode) {
      case GPU_OP_RESIZE: {
        currentWidth = Math.max(1, descriptor.a | 0)
        currentHeight = Math.max(1, descriptor.b | 0)
        options.canvas.width = currentWidth
        options.canvas.height = currentHeight
        break
      }
      case GPU_OP_CLEAR: {
        const [r, g, b] = unpackRgba(descriptor.a)
        context2d.fillStyle = `rgb(${r}, ${g}, ${b})`
        context2d.fillRect(0, 0, currentWidth, currentHeight)
        break
      }
      case GPU_OP_DRAW: {
        const hue = (performance.now() / 20) % 360
        const cx = currentWidth / 2
        const top = currentHeight * 0.225
        const bottom = currentHeight * 0.725
        const halfWidth = currentWidth * 0.275
        context2d.beginPath()
        context2d.moveTo(cx, top)
        context2d.lineTo(cx - halfWidth, bottom)
        context2d.lineTo(cx + halfWidth, bottom)
        context2d.closePath()
        context2d.fillStyle = `hsl(${hue}, 85%, 60%)`
        context2d.fill()
        context2d.fillStyle = "rgba(255,255,255,0.75)"
        context2d.font = "16px monospace"
        context2d.fillText("Portal2Web booted — Render Worker running (2D fallback)", 24, 36)
        break
      }
      case GPU_OP_PRESENT: {
        perf.frame(
          performance.now(),
          () => currentWidth,
          () => currentHeight
        )
        recordGpuPresentedFrame(options.gpuCommands, descriptor.a)
        break
      }
      case GPU_OP_MAP_READBACK:
      case GPU_OP_ON_SUBMITTED_WORK_DONE: {
        completions.fail(descriptor.a, 2)
        break
      }
      default:
        break
    }
  }

  const pump = createRingPump({
    consumer,
    process,
    hasPendingAsync: () => false,
    onError,
  })

  return {
    backend: "2d",
    deviceLabel: null,
    uploadMode: "n/a",
    sharedBufferSourceSupported: null,
    setSharedMemory() {},
    start() {
      pump.start()
    },
    destroy() {
      pump.destroy()
    },
  }
}

function createNoneExecutor(options: RenderExecutorOptions): RenderExecutor {
  const onError =
    options.onError ?? ((error: unknown) => console.error("render executor error:", error))
  const perf = makePerfState(options.onPerf, "none", null, "n/a", options.width, options.height)
  perf.initial()
  const consumer = new GpuCommandRingConsumer(options.gpuCommands)
  const completions = new GpuCompletionTable(options.gpuCommands)
  const pump = createRingPump({
    consumer,
    process(descriptor) {
      if (
        descriptor.opcode === GPU_OP_MAP_READBACK ||
        descriptor.opcode === GPU_OP_ON_SUBMITTED_WORK_DONE
      ) {
        completions.fail(descriptor.a, 2)
      }
    },
    hasPendingAsync: () => false,
    onError,
  })
  return {
    backend: "none",
    deviceLabel: null,
    uploadMode: "n/a",
    sharedBufferSourceSupported: null,
    setSharedMemory() {},
    start() {
      pump.start()
    },
    destroy() {
      pump.destroy()
    },
  }
}

export async function createRenderExecutor(
  options: RenderExecutorOptions
): Promise<RenderExecutor> {
  const webgpu = await createWebGpuExecutor(options)
  if (webgpu) {
    return webgpu
  }
  const fallback2d = create2dExecutor(options)
  if (fallback2d) {
    return fallback2d
  }
  return createNoneExecutor(options)
}
