import type { PerfStats } from "../shared/protocol"
import {
  GPU_CLEAR_COLOR,
  GPU_CLEAR_DEPTH,
  GPU_CLEAR_STENCIL,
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
  GpuDrawPrimitivesDesc,
  GpuRenderPipelineDesc,
  GpuSamplerDesc,
  GpuStencilFaceDesc,
} from "../shared/gpu-pipeline"
import { prepareUploadView } from "../shared/gpu-upload"

export interface GpuTextureFormatLayout {
  readonly format: GPUTextureFormat
  readonly bytesPerBlock: number
  readonly blockWidth: number
  readonly blockHeight: number
  readonly depth: boolean
  readonly copyAspect?: GPUTextureAspect
  readonly viewAspect?: GPUTextureAspect
  readonly requiresBcFeature?: boolean
}

// flags: 1=depth, 2=bc4x4, 4=stencil-copy-aspect
const FMT_ROWS: ReadonlyArray<readonly [GPUTextureFormat, number, number?]> = [
  ["rgba8unorm", 4],
  ["bgra8unorm", 4],
  ["r8unorm", 1],
  ["rg8unorm", 2],
  ["r16float", 2],
  ["rg16float", 4],
  ["rgba16float", 8],
  ["r32float", 4],
  ["rg32float", 8],
  ["rgba32float", 16],
  ["depth24plus", 4, 1],
  ["depth32float", 4, 1],
  ["depth24plus-stencil8", 4, 5],
  ["bgra8unorm-srgb", 4],
  ["rgba8unorm-srgb", 4],
  ["rgb10a2unorm", 4],
  ["depth16unorm", 2, 1],
  ["bc1-rgba-unorm", 8, 2],
  ["bc3-rgba-unorm", 16, 2],
  ["bc5-rg-unorm", 16, 2],
  ["bc2-rgba-unorm", 16, 2],
]

const TEXTURE_FORMATS: ReadonlyArray<GpuTextureFormatLayout> = FMT_ROWS.map(
  ([format, bytesPerBlock, f = 0]) => ({
    format,
    bytesPerBlock,
    blockWidth: f & 2 ? 4 : 1,
    blockHeight: f & 2 ? 4 : 1,
    depth: (f & 1) !== 0,
    ...(f & 1 ? { copyAspect: f & 4 ? "stencil-only" : "depth-only" } : null),
    ...(f & 4 ? { viewAspect: "depth-only" } : null),
    ...(f & 2 ? { requiresBcFeature: true } : null),
  })
)

export const UNKNOWN_TEXTURE_FORMAT_FALLBACK: GPUTextureFormat = "rgba8unorm"
const UNKNOWN_LAYOUT: GpuTextureFormatLayout = {
  format: UNKNOWN_TEXTURE_FORMAT_FALLBACK,
  bytesPerBlock: 4,
  blockWidth: 1,
  blockHeight: 1,
  depth: false,
}

export function gpuTextureFormatLayout(
  code: number
): GpuTextureFormatLayout | null {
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
  w: number,
  h: number
): GpuTextureWriteLayout {
  const bx = Math.max(
    1,
    Math.ceil(Math.max(1, Math.floor(w)) / layout.blockWidth)
  )
  const by = Math.max(
    1,
    Math.ceil(Math.max(1, Math.floor(h)) / layout.blockHeight)
  )
  const tight = bx * layout.bytesPerBlock
  const staging = by > 1 && tight % 256 !== 0
  return {
    bytesPerRow: staging ? Math.ceil(tight / 256) * 256 : tight,
    rowsPerImage: by,
    tightBytesPerRow: tight,
    tightByteLength: tight * by,
    requiresStaging: staging,
  }
}

export function srgbVariantOfFormat(
  fmt: GPUTextureFormat
): GPUTextureFormat | null {
  if (fmt === "bgra8unorm") {
    return "bgra8unorm-srgb"
  }
  return fmt === "rgba8unorm" ? "rgba8unorm-srgb" : null
}

export interface GpuScissorLike {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface GpuViewportLike extends GpuScissorLike {
  readonly minDepth?: number
  readonly maxDepth?: number
}

export interface ClampedGpuViewport extends GpuScissorLike {
  readonly minDepth: number
  readonly maxDepth: number
}

function clamp(v: number, lo: number, hi: number, floor = true): number {
  if (!Number.isFinite(v)) {
    return lo
  }
  return Math.min(hi, Math.max(lo, floor ? Math.floor(v) : v))
}

function posInt(v: number): number {
  return Math.max(1, Number.isFinite(v) ? Math.floor(v) : 1)
}

export function clampScissorRectToTarget(
  r: GpuScissorLike,
  tw: number,
  th: number
): GpuScissorLike {
  const [bw, bh] = [posInt(tw), posInt(th)]
  const [x, y] = [clamp(r.x, 0, bw - 1), clamp(r.y, 0, bh - 1)]
  return {
    x,
    y,
    width: Math.min(posInt(r.width), bw - x),
    height: Math.min(posInt(r.height), bh - y),
  }
}

export function clampViewportToTarget(
  vp: GpuViewportLike,
  tw: number,
  th: number
): ClampedGpuViewport {
  const base = clampScissorRectToTarget(vp, tw, th)
  const d0 = clamp(vp.minDepth ?? 0, 0, 1, false)
  const d1 = clamp(vp.maxDepth ?? 1, 0, 1, false)
  return { ...base, minDepth: Math.min(d0, d1), maxDepth: Math.max(d0, d1) }
}

const CANVAS_DEPTH: GPUTextureFormat = "depth24plus"
const DEPTH_FMTS = new Set<GPUTextureFormat>([
  "depth24plus",
  "depth24plus-stencil8",
  "depth32float",
  "depth16unorm",
])
const DEC = new TextDecoder()
const f32View = new DataView(new ArrayBuffer(4))

interface TexRec {
  readonly texture: GPUTexture
  readonly layout: GpuTextureFormatLayout
  readonly w: number
  readonly h: number
  readonly mips: number
}

interface PipeRec {
  readonly pipeline: GPURenderPipeline
  readonly hasDepth: boolean
  readonly colorFmt: GPUTextureFormat | null
  readonly depthFmt: GPUTextureFormat | null
}

interface DepthAtt {
  readonly view: GPUTextureView
  readonly format: GPUTextureFormat
  readonly key: string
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

function req<T>(v: T | null | undefined, msg: string): T {
  if (v === undefined || v === null) {
    throw new Error(msg)
  }
  return v
}

function stencilFace(
  v: GpuStencilFaceDesc | undefined
): GPUDepthStencilState["stencilFront"] {
  return v
    ? {
        compare: v.compare ?? "always",
        failOp: v.failOp ?? "keep",
        depthFailOp: v.depthFailOp ?? "keep",
        passOp: v.passOp ?? "keep",
      }
    : undefined
}

function depthF32(bits: number): number {
  f32View.setUint32(0, bits >>> 0, true)
  return f32View.getFloat32(0, true)
}

function unpackRgba(p: number): readonly [number, number, number, number] {
  const v = p >>> 0
  return [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]
}

function checkBuf(
  buf: GPUBuffer,
  off: number,
  sz: number | undefined,
  lbl: string
): void {
  const bad =
    !Number.isInteger(off) ||
    off < 0 ||
    off > buf.size ||
    (sz !== undefined &&
      (!Number.isInteger(sz) || sz <= 0 || off + sz > buf.size))
  if (bad) {
    throw new RangeError(`${lbl}: buffer range out of bounds`)
  }
}

function makePerf(
  onPerf: (p: PerfStats) => void,
  backend: PerfStats["backend"],
  deviceLabel: string | null,
  uploadMode: GpuUploadMode,
  w: number,
  h: number
) {
  let frames = 0
  let wf = 0
  let ws = performance.now()
  let last = ws
  let wms = 0
  const base = { backend, deviceLabel, uploadMode }
  onPerf({ ...base, fps: 0, frameMs: 0, frames: 0, width: w, height: h })
  return (now: number, cw: number, ch: number): void => {
    wms += frames === 0 ? 0 : now - last
    last = now
    frames += 1
    wf += 1
    const el = now - ws
    if (el >= 500) {
      onPerf({
        ...base,
        fps: Math.round(((wf * 1000) / el) * 10) / 10,
        frameMs: Math.round((wms / wf) * 100) / 100,
        frames,
        width: cw,
        height: ch,
      })
      ws = now
      wf = 0
      wms = 0
    }
  }
}

function createRingPump(
  consumer: GpuCommandRingConsumer,
  process: (d: GpuCommandDescriptor) => void,
  hasPending: () => boolean,
  onError: (err: unknown) => void
) {
  let running = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let rafId: number | null = null

  function sched(ms: number): void {
    if (running) {
      timer = setTimeout(() => {
        timer = null
        slice()
      }, ms)
    }
  }

  function slice(): void {
    if (!running) {
      return
    }
    let presented = false
    try {
      while (running) {
        const seq = consumer.sequence
        const n = consumer.drain((d) => {
          presented ||= d.opcode === GPU_OP_PRESENT
          try {
            process(d)
          } catch (error) {
            onError(error)
          }
        })
        if (!running) {
          return
        }
        if (hasPending()) {
          sched(0)
          return
        }
        if (n > 0) {
          if (presented) {
            if (typeof requestAnimationFrame === "function") {
              rafId = requestAnimationFrame(() => {
                rafId = null
                slice()
              })
            } else {
              sched(0)
            }
            return
          }
          continue
        }
        consumer.waitForSequence(seq, 8)
        if (!consumer.hasCommands()) {
          sched(0)
          return
        }
      }
    } catch (error) {
      onError(error)
      sched(0)
    }
  }

  return {
    start(): void {
      if (!running) {
        running = true
        slice()
      }
    },
    destroy(): void {
      running = false
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId)
      }
      rafId = null
    },
  }
}

const DEMO_WGSL = `struct V{@location(0) p:vec2<f32>,@location(1) c:vec4<f32>}
struct O{@builtin(position) p:vec4<f32>,@location(0) c:vec4<f32>}
@vertex fn vs(i:V)->O{return O(vec4<f32>(i.p,0.,1.),i.c);}
@fragment fn fs(i:O)->@location(0) vec4<f32>{return i.c;}`

async function probeSabUpload(dev: GPUDevice): Promise<boolean> {
  let b: GPUBuffer | null = null
  let t: GPUTexture | null = null
  try {
    const v = new Uint8Array(new SharedArrayBuffer(256))
    b = dev.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST })
    dev.queue.writeBuffer(b, 0, v.subarray(0, 16))
    t = dev.createTexture({
      size: { width: 1, height: 1 },
      format: "rgba8unorm",
      usage: GPUTextureUsage.COPY_DST,
    })
    dev.queue.writeTexture(
      { texture: t },
      v.subarray(0, 4),
      { offset: 0, bytesPerRow: 4, rowsPerImage: 1 },
      { width: 1, height: 1 }
    )
    return true
  } catch (error) {
    console.warn("SAB-backed upload rejected; using copy fallback:", error)
    return false
  } finally {
    b?.destroy()
    t?.destroy()
  }
}

async function createWebGpuExecutor(
  opts: RenderExecutorOptions
): Promise<RenderExecutor | null> {
  if (typeof navigator === "undefined" || !navigator.gpu) {
    return null
  }
  const gpu = navigator.gpu
  let dev: GPUDevice | null = null
  try {
    const adapter = await gpu.requestAdapter()
    if (!adapter) {
      return null
    }
    const feats = (["texture-compression-bc", "shader-f16"] as const).filter(
      (f) => adapter.features.has(f)
    )
    const d = await adapter.requestDevice({ requiredFeatures: feats })
    dev = d
    const info = adapter.info
    const parts: Array<string> = []
    for (const s of [
      info?.vendor,
      info?.architecture,
      info?.device,
      info?.description,
    ]) {
      if (s?.trim()) {
        parts.push(s.trim())
      }
    }
    const label = parts.length > 0 ? parts.join("/") : null
    const fmt = gpu.getPreferredCanvasFormat()
    const srgbFmt = srgbVariantOfFormat(fmt)
    const sabOk = await probeSabUpload(d)
    const demoMod = d.createShaderModule({ code: DEMO_WGSL })
    const demoDesc: GPURenderPipelineDescriptor = {
      layout: "auto",
      vertex: {
        module: demoMod,
        entryPoint: "vs",
        buffers: [
          {
            arrayStride: 24,
            attributes: [
              { shaderLocation: 0, offset: 0, format: "float32x2" },
              { shaderLocation: 1, offset: 8, format: "float32x4" },
            ],
          },
        ],
      },
      fragment: {
        module: demoMod,
        entryPoint: "fs",
        targets: [{ format: fmt }],
      },
      primitive: { topology: "triangle-list" },
    }
    const demoPipe =
      typeof d.createRenderPipelineAsync === "function"
        ? await d.createRenderPipelineAsync(demoDesc)
        : d.createRenderPipeline(demoDesc)
    const rawCtx = opts.canvas.getContext("webgpu")
    if (!rawCtx) {
      d.destroy()
      return null
    }
    const ctx = rawCtx
    let [curW, curH] = [opts.width, opts.height]
    opts.canvas.width = curW
    opts.canvas.height = curH
    function cfgCanvas(): void {
      ctx.configure({
        device: d,
        format: fmt,
        alphaMode: "opaque",
        ...(srgbFmt ? { viewFormats: [srgbFmt] } : null),
      })
    }
    cfgCanvas()

    const uploadMode: GpuUploadMode = sabOk ? "shared" : "copy"
    const onErr =
      opts.onError ?? ((e: unknown) => console.error("render error:", e))
    const perfFrame = makePerf(
      opts.onPerf,
      "webgpu",
      label,
      uploadMode,
      curW,
      curH
    )
    const consumer = new GpuCommandRingConsumer(opts.gpuCommands)
    const doneTbl = new GpuCompletionTable(opts.gpuCommands)
    const bufs = new Map<number, GPUBuffer>()
    const texs = new Map<number, TexRec>()
    const mods = new Map<number, GPUShaderModule>()
    const pipes = new Map<number, PipeRec>()
    const samps = new Map<number, GPUSampler>()
    const bgs = new Map<number, GPUBindGroup>()
    const maxBG = Math.max(1, d.limits.maxBindGroups || 4)
    const maxVB = Math.max(1, d.limits.maxVertexBuffers || 8)
    let wasmMem: WebAssembly.Memory | null = null
    let pending = 0
    let enc: GPUCommandEncoder | null = null
    let fTex: GPUTexture | null = null
    let fView: GPUTextureView | null = null
    const fViews = new Map<GPUTextureFormat, GPUTextureView>()
    let pass: GPURenderPassEncoder | null = null
    let passDepth = false
    let passFmt: GPUTextureFormat | null = null
    let passKey: string | null = null
    let dTex: GPUTexture | null = null
    let dView: GPUTextureView | null = null
    const dPending = new Map<string, { d: boolean; s: boolean }>()
    const impDepths = new Map<
      string,
      { t: GPUTexture; v: GPUTextureView; f: GPUTextureFormat }
    >()

    const demoData = new Float32Array([
      0, 0.55, 1, 0.42, 0.24, 1, -0.55, -0.45, 0.32, 0.78, 1, 1, 0.55, -0.45, 1,
      0.82, 0.28, 1,
    ])
    const demoVb = d.createBuffer({
      size: demoData.byteLength,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    })
    d.queue.writeBuffer(demoVb, 0, demoData)

    function srcBytes(space: number, off: number, len: number): Uint8Array {
      if (len <= 0) {
        return new Uint8Array(0)
      }
      if (space === GPU_SPACE_WASM_MEMORY) {
        const mem = req(wasmMem, "wasm memory not attached")
        if (off + len > mem.buffer.byteLength) {
          throw new RangeError("wasm source out of bounds")
        }
        return new Uint8Array(mem.buffer, off, len)
      }
      if (off + len > GPU_COMMAND_DATA_BYTES) {
        throw new RangeError("arena source out of bounds")
      }
      return new Uint8Array(
        opts.gpuCommands,
        GPU_COMMAND_DATA_OFFSET + off,
        len
      )
    }

    function ensureFrame(): GPUCommandEncoder {
      if (!enc) {
        fTex = ctx.getCurrentTexture()
        fView = null
        fViews.clear()
        enc = d.createCommandEncoder()
      }
      return enc
    }

    function frameView(cf: GPUTextureFormat): GPUTextureView {
      const t = req(fTex, "frame texture unavailable")
      if (cf === fmt) {
        return (fView ??= t.createView())
      }
      let v = fViews.get(cf)
      if (!v) {
        v = t.createView({ format: cf })
        fViews.set(cf, v)
      }
      return v
    }

    function mipView(r: TexRec, lvl: number): GPUTextureView {
      return r.texture.createView({ baseMipLevel: lvl, mipLevelCount: 1 })
    }

    function canvasDepth(): DepthAtt {
      if (!dTex || dTex.width !== curW || dTex.height !== curH) {
        dTex?.destroy()
        dTex = d.createTexture({
          size: { width: curW, height: curH },
          format: CANVAS_DEPTH,
          usage: GPUTextureUsage.RENDER_ATTACHMENT,
        })
        dView = dTex.createView()
        dPending.set("canvas", { d: true, s: true })
      }
      return {
        view: (dView ??= dTex.createView()),
        format: CANVAS_DEPTH,
        key: "canvas",
      }
    }

    function depthTarget(h: number, lvl: number, lbl: string): DepthAtt {
      const r = texs.get(h)
      if (!r?.layout.depth) {
        throw new Error(`${lbl}: invalid depth target ${h}`)
      }
      const key = `d:${h}:${lvl}`
      if (!dPending.has(key)) {
        dPending.set(key, { d: true, s: true })
      }
      return { view: mipView(r, lvl), format: r.layout.format, key }
    }

    function endPass(): void {
      if (pass) {
        pass.end()
        pass = null
        passDepth = false
        passFmt = null
        passKey = null
      }
    }

    function depthAtt(
      da: DepthAtt,
      clrD: boolean,
      clrS: boolean,
      dv = 1,
      sv = 0
    ): GPURenderPassDepthStencilAttachment {
      const p = dPending.get(da.key)
      const dOp = clrD || p?.d ? "clear" : "load"
      const sOp = clrS || p?.s ? "clear" : "load"
      if (p) {
        p.d = false
        p.s = false
      }
      return {
        view: da.view,
        depthClearValue: dv,
        depthLoadOp: dOp,
        depthStoreOp: "store",
        ...(da.format.includes("stencil")
          ? {
              stencilClearValue: sv,
              stencilLoadOp: sOp,
              stencilStoreOp: "store",
            }
          : null),
      }
    }

    function beginPass(
      key: string,
      colorAttachments: Array<GPURenderPassColorAttachment>,
      depthStencilAttachment: GPURenderPassDepthStencilAttachment | undefined,
      hasD: boolean,
      cf: GPUTextureFormat | null
    ): GPURenderPassEncoder {
      pass = ensureFrame().beginRenderPass({
        colorAttachments,
        depthStencilAttachment,
      })
      passDepth = hasD
      passFmt = cf
      passKey = key
      return pass
    }

    function finishFrame(): void {
      endPass()
      if (enc) {
        d.queue.submit([enc.finish()])
        enc = null
        fTex = null
        fView = null
        fViews.clear()
      }
    }

    function openPass(
      desc: Pick<GpuDrawPrimitivesDesc, "renderTargets" | "depthStencilTarget">,
      pr: PipeRec
    ): { pass: GPURenderPassEncoder; w: number; h: number } {
      const refs = desc.renderTargets ?? []
      const isCanvas = refs.length === 0
      const cf = pr.colorFmt ?? fmt
      let [w, h] = [curW, curH]
      let key = `canvas:${cf}`
      const views: Array<GPUTextureView> = []
      if (isCanvas) {
        ensureFrame()
        views.push(frameView(cf))
      } else {
        const parts: Array<string> = []
        for (const ref of refs) {
          const r = texs.get(ref.handle)
          const lvl = ref.level ?? 0
          if (!r || r.layout.depth || lvl >= r.mips) {
            throw new Error(`drawPrimitives: invalid RT ${ref.handle}`)
          }
          if (r.layout.format !== cf) {
            throw new Error(
              `drawPrimitives: RT format ${r.layout.format} != ${cf}`
            )
          }
          views.push(mipView(r, lvl))
          parts.push(`${ref.handle}:${lvl}`)
          w = Math.max(1, r.w >> lvl)
          h = Math.max(1, r.h >> lvl)
        }
        key = `rt:${parts.join(",")}:${cf}`
      }
      let da: DepthAtt | null = null
      if (pr.hasDepth) {
        const dr = desc.depthStencilTarget
        if (dr && dr.handle !== 0) {
          da = depthTarget(dr.handle, dr.level ?? 0, "drawPrimitives")
          if (pr.depthFmt && pr.depthFmt !== da.format) {
            throw new Error(
              `drawPrimitives: depth ${da.format} != ${pr.depthFmt}`
            )
          }
          key += `:${da.key}`
        } else if (isCanvas) {
          da = canvasDepth()
          key += ":canvas-depth"
        } else {
          const df = pr.depthFmt ?? CANVAS_DEPTH
          const dk = `i:${key}:${df}`
          let e = impDepths.get(dk)
          if (!e) {
            const t = d.createTexture({
              size: { width: w, height: h },
              format: df,
              usage: GPUTextureUsage.RENDER_ATTACHMENT,
            })
            e = { t, v: t.createView(), f: df }
            impDepths.set(dk, e)
            dPending.set(dk, { d: true, s: true })
          }
          da = { view: e.v, format: e.f, key: dk }
          key += `:${dk}`
        }
      }
      ensureFrame()
      if (
        pass &&
        passKey === key &&
        passFmt === cf &&
        (passDepth || !pr.hasDepth)
      ) {
        return { pass, w, h }
      }
      endPass()
      const p = beginPass(
        key,
        views.map((view) => ({ view, loadOp: "load", storeOp: "store" })),
        da ? depthAtt(da, false, false) : undefined,
        pr.hasDepth,
        cf
      )
      return { pass: p, w, h }
    }

    function runAsync(slot: number, task: Promise<number>): void {
      pending += 1
      task
        .then((n) => doneTbl.complete(slot, 0, n))
        .catch((error: unknown) => {
          doneTbl.fail(slot, 1)
          onErr(error)
        })
        .finally(() => {
          pending -= 1
        })
    }

    function process(c: GpuCommandDescriptor): void {
      switch (c.opcode) {
        case GPU_OP_RESIZE: {
          finishFrame()
          const [nw, nh] = [Math.max(1, c.a | 0), Math.max(1, c.b | 0)]
          if (nw !== curW || nh !== curH) {
            ;[curW, curH] = [nw, nh]
            dTex?.destroy()
            dTex = null
            dView = null
            dPending.delete("canvas")
            opts.canvas.width = nw
            opts.canvas.height = nh
            cfgCanvas()
          }
          break
        }
        case GPU_OP_CLEAR: {
          const [r, g, b, a] = unpackRgba(c.a)
          const fl = c.b >>> 0
          const clrC = fl === 0 || (fl & GPU_CLEAR_COLOR) !== 0
          const clrD = (fl & GPU_CLEAR_DEPTH) !== 0
          const clrS = (fl & GPU_CLEAR_STENCIL) !== 0
          if (!clrC && !clrD && !clrS) {
            break
          }
          const cols: Array<GPURenderPassColorAttachment> = []
          let key = "clear"
          let cf: GPUTextureFormat | null = null
          ensureFrame()
          if (clrC) {
            const ch = c.c >>> 0
            let view: GPUTextureView
            if (ch !== 0) {
              const rec = texs.get(ch)
              if (!rec || rec.layout.depth || (c.d | 0) >= rec.mips) {
                throw new Error(`clear: invalid color target ${ch}`)
              }
              view = mipView(rec, c.d | 0)
              cf = rec.layout.format
              key = `rt:${ch}:${c.d | 0}:${cf}`
            } else {
              view = frameView(fmt)
              cf = fmt
              key = `canvas:${fmt}`
            }
            cols.push({
              view,
              loadOp: "clear",
              storeOp: "store",
              clearValue: { r: r / 255, g: g / 255, b: b / 255, a: a / 255 },
            })
          }
          let da: GPURenderPassDepthStencilAttachment | undefined
          if (clrD || clrS || (fl === 0 && dTex !== null)) {
            const dt =
              c.e >>> 0 !== 0
                ? depthTarget(c.e >>> 0, c.f | 0, "clear")
                : canvasDepth()
            da = depthAtt(
              dt,
              clrD || fl === 0,
              clrS,
              fl === 0 ? 1 : depthF32(c.g >>> 0),
              c.h & 0xff
            )
            key += `:${dt.key}`
          }
          endPass()
          beginPass(
            key,
            cols,
            da,
            da !== undefined,
            cols.length > 0 ? cf : null
          )
          break
        }
        case GPU_OP_DRAW: {
          const { pass: p } = openPass(
            {},
            {
              pipeline: demoPipe,
              hasDepth: false,
              colorFmt: fmt,
              depthFmt: null,
            }
          )
          p.setPipeline(demoPipe)
          p.setVertexBuffer(0, bufs.get(c.handle) ?? demoVb)
          p.draw(c.a > 0 ? c.a : 3)
          break
        }
        case GPU_OP_PRESENT:
          finishFrame()
          perfFrame(performance.now(), curW, curH)
          recordGpuPresentedFrame(opts.gpuCommands, c.a)
          break
        case GPU_OP_CREATE_BUFFER:
          bufs.get(c.handle)?.destroy()
          bufs.set(
            c.handle,
            d.createBuffer({
              size: Math.max(4, c.a),
              usage: c.b || GPUBufferUsage.COPY_DST | GPUBufferUsage.VERTEX,
            })
          )
          break
        case GPU_OP_WRITE_BUFFER: {
          const buf = req(
            bufs.get(c.handle),
            `writeBuffer: unknown ${c.handle}`
          )
          const src = srcBytes(c.d, c.b, c.c)
          if (c.a + src.byteLength > buf.size) {
            throw new RangeError("writeBuffer out of bounds")
          }
          const u = prepareUploadView(src, sabOk)
          if (u.bytes.byteLength > 0) {
            d.queue.writeBuffer(buf, c.a, u.bytes)
          }
          break
        }
        case GPU_OP_CREATE_TEXTURE: {
          texs.get(c.handle)?.texture.destroy()
          const known = gpuTextureFormatLayout(c.c)
          if (!known) {
            onErr(new Error(`createTexture: unknown format ${c.c}`))
          }
          const layout = known ?? UNKNOWN_LAYOUT
          if (
            layout.requiresBcFeature &&
            !d.features.has("texture-compression-bc")
          ) {
            throw new Error(`createTexture: ${layout.format} requires bc`)
          }
          const [w, h, mips] = [
            Math.max(1, c.a | 0),
            Math.max(1, c.b | 0),
            Math.max(1, c.d | 0 || 1),
          ]
          texs.set(c.handle, {
            texture: d.createTexture({
              size: { width: w, height: h },
              format: layout.format,
              mipLevelCount: mips,
              usage:
                GPUTextureUsage.RENDER_ATTACHMENT |
                GPUTextureUsage.TEXTURE_BINDING |
                GPUTextureUsage.COPY_DST |
                GPUTextureUsage.COPY_SRC,
            }),
            layout,
            w,
            h,
            mips,
          })
          break
        }
        case GPU_OP_WRITE_TEXTURE: {
          const rec = req(
            texs.get(c.handle),
            `writeTexture: unknown ${c.handle}`
          )
          const mip = c.h >>> 0
          const [x, y, w, h] = [c.c | 0, c.d | 0, c.e | 0, c.f | 0]
          if (
            mip >= rec.mips ||
            x < 0 ||
            y < 0 ||
            w <= 0 ||
            h <= 0 ||
            x + w > Math.max(1, rec.w >> mip) ||
            y + h > Math.max(1, rec.h >> mip) ||
            x % rec.layout.blockWidth !== 0 ||
            y % rec.layout.blockHeight !== 0
          ) {
            throw new RangeError("writeTexture: invalid region/mip")
          }
          const wl = computeGpuTextureWriteLayout(rec.layout, w, h)
          const src = srcBytes(c.g, c.a, c.b)
          if (src.byteLength < wl.tightByteLength) {
            throw new RangeError("writeTexture: source too small")
          }
          let data = src
          if (wl.requiresStaging) {
            data = new Uint8Array(wl.bytesPerRow * wl.rowsPerImage)
            for (let r = 0; r < wl.rowsPerImage; r += 1) {
              data.set(
                src.subarray(
                  r * wl.tightBytesPerRow,
                  (r + 1) * wl.tightBytesPerRow
                ),
                r * wl.bytesPerRow
              )
            }
          }
          const u = prepareUploadView(data, data === src ? sabOk : true)
          d.queue.writeTexture(
            {
              texture: rec.texture,
              mipLevel: mip,
              origin: { x, y, z: 0 },
              ...(rec.layout.copyAspect
                ? { aspect: rec.layout.copyAspect }
                : null),
            },
            u.bytes,
            {
              offset: 0,
              bytesPerRow: wl.bytesPerRow,
              rowsPerImage: wl.rowsPerImage,
            },
            { width: w, height: h, depthOrArrayLayers: 1 }
          )
          break
        }
        case GPU_OP_COPY_BUFFER: {
          const s = req(bufs.get(c.handle), `copyBuffer: unknown ${c.handle}`)
          const dst = req(bufs.get(c.b), `copyBuffer: unknown ${c.b}`)
          if (c.a + c.d > s.size || c.c + c.d > dst.size) {
            throw new RangeError("copyBuffer out of bounds")
          }
          const ce = d.createCommandEncoder()
          ce.copyBufferToBuffer(s, c.a, dst, c.c, c.d)
          d.queue.submit([ce.finish()])
          break
        }
        case GPU_OP_CREATE_SHADER_MODULE:
          mods.set(
            c.handle,
            d.createShaderModule({
              label: `shader-${c.handle}`,
              code: DEC.decode(srcBytes(c.c, c.a, c.b).slice()),
            })
          )
          break
        case GPU_OP_CREATE_RENDER_PIPELINE: {
          const desc = decodeGpuDescriptor<GpuRenderPipelineDesc>(
            srcBytes(c.c, c.a, c.b)
          )
          const vm = req(mods.get(desc.vertex.module), "pipeline: bad vertex")
          const fm = desc.fragment
            ? req(mods.get(desc.fragment.module), "pipeline: bad fragment")
            : undefined
          const targets = (desc.colorTargets ?? []).map((t) => ({
            ...t,
            format:
              t.format === GPU_CANVAS_FORMAT_TOKEN
                ? fmt
                : t.format === GPU_CANVAS_SRGB_FORMAT_TOKEN
                  ? req(srgbFmt, "canvas-srgb unsupported")
                  : t.format,
          }))
          for (const vb of desc.vertexBuffers) {
            for (const a of vb.attributes) {
              if (
                a.format.startsWith("float16") &&
                !d.features.has("shader-f16")
              ) {
                throw new Error(`pipeline: ${a.format} needs shader-f16`)
              }
            }
          }
          const ds = desc.depthStencil
          let depthStencil: GPURenderPipelineDescriptor["depthStencil"]
          if (ds) {
            if (!DEPTH_FMTS.has(ds.format)) {
              throw new Error(`unsupported depth format ${ds.format}`)
            }
            depthStencil = {
              ...ds,
              depthWriteEnabled: ds.depthWriteEnabled ?? true,
              depthCompare: ds.depthCompare ?? "less",
              ...(ds.stencilFront
                ? { stencilFront: stencilFace(ds.stencilFront) }
                : null),
              ...(ds.stencilBack
                ? { stencilBack: stencilFace(ds.stencilBack) }
                : null),
            }
          }
          const created = d.createRenderPipeline({
            label: desc.label ?? `pipeline-${c.handle}`,
            layout: "auto",
            vertex: {
              module: vm,
              entryPoint: desc.vertex.entryPoint,
              buffers: desc.vertexBuffers.map((vb) => ({
                ...vb,
                attributes: [...vb.attributes],
              })),
            },
            fragment:
              desc.fragment && fm
                ? { module: fm, entryPoint: desc.fragment.entryPoint, targets }
                : undefined,
            primitive: {
              topology: desc.primitive?.topology ?? "triangle-list",
              stripIndexFormat: desc.primitive?.stripIndexFormat,
              cullMode: desc.primitive?.cullMode ?? "none",
              frontFace: desc.primitive?.frontFace ?? "ccw",
            },
            depthStencil,
            multisample: { count: desc.multisample?.count ?? 1 },
          })
          pipes.set(c.handle, {
            pipeline: created,
            hasDepth: depthStencil !== undefined,
            colorFmt: targets[0]?.format ?? null,
            depthFmt: ds?.format ?? null,
          })
          break
        }
        case GPU_OP_CREATE_SAMPLER:
          samps.set(
            c.handle,
            d.createSampler(
              decodeGpuDescriptor<GpuSamplerDesc>(srcBytes(c.c, c.a, c.b))
            )
          )
          break
        case GPU_OP_CREATE_BIND_GROUP: {
          const desc = decodeGpuDescriptor<GpuBindGroupDesc>(
            srcBytes(c.c, c.a, c.b)
          )
          const pr = req(pipes.get(desc.pipeline), "bindGroup: bad pipeline")
          if (desc.group < 0 || desc.group >= maxBG) {
            throw new Error("bindGroup: invalid group")
          }
          const entries: Array<GPUBindGroupEntry> = desc.entries.map((e) => {
            if (e.kind === "buffer") {
              const b = req(bufs.get(e.handle), `unknown buffer ${e.handle}`)
              const off = e.offset ?? 0
              checkBuf(b, off, e.size, "createBindGroup")
              return {
                binding: e.binding,
                resource: { buffer: b, offset: off, size: e.size },
              }
            }
            if (e.kind === "texture") {
              const r = req(texs.get(e.handle), `unknown texture ${e.handle}`)
              return {
                binding: e.binding,
                resource: r.texture.createView({
                  dimension: e.dimension,
                  format: e.viewFormat,
                  aspect: r.layout.viewAspect,
                  baseMipLevel: e.baseMipLevel ?? 0,
                  mipLevelCount: e.mipLevelCount,
                }),
              }
            }
            return {
              binding: e.binding,
              resource: req(samps.get(e.handle), `unknown sampler ${e.handle}`),
            }
          })
          bgs.set(
            c.handle,
            d.createBindGroup({
              label: desc.label,
              layout: pr.pipeline.getBindGroupLayout(desc.group),
              entries,
            })
          )
          break
        }
        case GPU_OP_DRAW_PRIMITIVES: {
          const desc = decodeGpuDescriptor<GpuDrawPrimitivesDesc>(
            srcBytes(c.c, c.a, c.b)
          )
          const pr = req(
            pipes.get(desc.pipeline),
            `unknown pipeline ${desc.pipeline}`
          )
          const { pass: p, w, h } = openPass(desc, pr)
          p.setPipeline(pr.pipeline)
          if (desc.stencilReference !== undefined) {
            p.setStencilReference(desc.stencilReference & 0xff)
          }
          for (const vb of desc.vertexBuffers) {
            const b = req(bufs.get(vb.handle), `unknown vb ${vb.handle}`)
            if (vb.slot < 0 || vb.slot >= maxVB) {
              throw new Error(`invalid vb slot ${vb.slot}`)
            }
            const off = vb.offset ?? 0
            checkBuf(b, off, vb.size, "drawPrimitives")
            p.setVertexBuffer(vb.slot, b, off, vb.size)
          }
          if (desc.indexBuffer) {
            const ib = desc.indexBuffer
            const b = req(bufs.get(ib.handle), "unknown index buffer")
            const off = ib.offset ?? 0
            checkBuf(b, off, ib.size, "drawPrimitives")
            p.setIndexBuffer(b, ib.format, off, ib.size)
          }
          for (const bg of desc.bindGroups) {
            const g = req(bgs.get(bg.handle), `unknown bg ${bg.handle}`)
            if (bg.index < 0 || bg.index >= maxBG) {
              throw new Error(`invalid bg index ${bg.index}`)
            }
            p.setBindGroup(bg.index, g)
          }
          if (desc.viewport) {
            const vp = clampViewportToTarget(desc.viewport, w, h)
            p.setViewport(
              vp.x,
              vp.y,
              vp.width,
              vp.height,
              vp.minDepth,
              vp.maxDepth
            )
          }
          if (desc.scissor) {
            const sc = clampScissorRectToTarget(desc.scissor, w, h)
            p.setScissorRect(sc.x, sc.y, sc.width, sc.height)
          }
          const dr = desc.draw
          if (dr.kind === "indexed") {
            p.drawIndexed(
              dr.indexCount,
              dr.instanceCount ?? 1,
              dr.firstIndex ?? 0,
              dr.baseVertex ?? 0,
              dr.firstInstance ?? 0
            )
          } else {
            p.draw(
              dr.vertexCount,
              dr.instanceCount ?? 1,
              dr.firstVertex ?? 0,
              dr.firstInstance ?? 0
            )
          }
          break
        }
        case GPU_OP_DESTROY_RESOURCE:
          bufs.get(c.handle)?.destroy()
          bufs.delete(c.handle)
          texs.get(c.handle)?.texture.destroy()
          texs.delete(c.handle)
          for (const [k, e] of impDepths) {
            if (k.includes(`:${c.handle}:`)) {
              e.t.destroy()
              impDepths.delete(k)
            }
          }
          mods.delete(c.handle)
          pipes.delete(c.handle)
          samps.delete(c.handle)
          bgs.delete(c.handle)
          break
        case GPU_OP_MAP_READBACK: {
          const b = bufs.get(c.handle)
          if (!b) {
            doneTbl.fail(c.a, 2)
            break
          }
          runAsync(
            c.a,
            b.mapAsync(GPUMapMode.READ, c.b, c.c).then(() => {
              try {
                const m = new Uint8Array(b.getMappedRange(c.b, c.c))
                if (c.d + m.byteLength > GPU_COMMAND_DATA_BYTES) {
                  throw new RangeError("readback exceeds arena")
                }
                new Uint8Array(
                  opts.gpuCommands,
                  GPU_COMMAND_DATA_OFFSET + c.d,
                  m.byteLength
                ).set(m)
                return m.byteLength
              } finally {
                b.unmap()
              }
            })
          )
          break
        }
        case GPU_OP_ON_SUBMITTED_WORK_DONE:
          runAsync(
            c.a,
            d.queue.onSubmittedWorkDone().then(() => 0)
          )
          break
        default:
          console.warn(`unknown gpu command opcode: ${c.opcode}`)
          break
      }
    }

    const pump = createRingPump(consumer, process, () => pending > 0, onErr)
    return {
      backend: "webgpu",
      deviceLabel: label,
      uploadMode,
      sharedBufferSourceSupported: sabOk,
      setSharedMemory(memory) {
        wasmMem = memory
      },
      start: () => pump.start(),
      destroy() {
        pump.destroy()
        endPass()
        for (const b of bufs.values()) {
          b.destroy()
        }
        for (const t of texs.values()) {
          t.texture.destroy()
        }
        for (const e of impDepths.values()) {
          e.t.destroy()
        }
        dTex?.destroy()
        demoVb.destroy()
        try {
          ctx.unconfigure()
          d.destroy()
        } catch {
          // ignore
        }
      },
    }
  } catch (error) {
    try {
      dev?.destroy()
    } catch {
      // ignore
    }
    console.warn("WebGPU init failed, falling back to 2D:", error)
    return null
  }
}

function createFallbackExecutor(opts: RenderExecutorOptions): RenderExecutor {
  const ctx = opts.canvas.getContext("2d")
  const backend: "2d" | "none" = ctx ? "2d" : "none"
  let [w, h] = [opts.width, opts.height]
  if (ctx) {
    opts.canvas.width = w
    opts.canvas.height = h
  }
  const onErr =
    opts.onError ?? ((e: unknown) => console.error("render error:", e))
  const perfFrame = makePerf(opts.onPerf, backend, null, "n/a", w, h)
  const doneTbl = new GpuCompletionTable(opts.gpuCommands)
  const pump = createRingPump(
    new GpuCommandRingConsumer(opts.gpuCommands),
    (c) => {
      if (
        c.opcode === GPU_OP_MAP_READBACK ||
        c.opcode === GPU_OP_ON_SUBMITTED_WORK_DONE
      ) {
        doneTbl.fail(c.a, 2)
      } else if (ctx && c.opcode === GPU_OP_RESIZE) {
        w = Math.max(1, c.a | 0)
        h = Math.max(1, c.b | 0)
        opts.canvas.width = w
        opts.canvas.height = h
      } else if (ctx && c.opcode === GPU_OP_CLEAR) {
        const [r, g, b] = unpackRgba(c.a)
        ctx.fillStyle = `rgb(${r},${g},${b})`
        ctx.fillRect(0, 0, w, h)
      } else if (ctx && c.opcode === GPU_OP_PRESENT) {
        perfFrame(performance.now(), w, h)
        recordGpuPresentedFrame(opts.gpuCommands, c.a)
      }
    },
    () => false,
    onErr
  )
  return {
    backend,
    deviceLabel: null,
    uploadMode: "n/a",
    sharedBufferSourceSupported: null,
    setSharedMemory() {},
    start: () => pump.start(),
    destroy: () => pump.destroy(),
  }
}

export async function createRenderExecutor(
  options: RenderExecutorOptions
): Promise<RenderExecutor> {
  return (
    (await createWebGpuExecutor(options)) ?? createFallbackExecutor(options)
  )
}
