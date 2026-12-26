import type { PerfStats } from "../shared/protocol"

export interface WorkerRenderer {
  readonly backend: PerfStats["backend"]
  readonly deviceLabel: string | null
  start(): void
  resize(width: number, height: number): void
  destroy(): void
}

function requestFrame(callback: FrameRequestCallback): number {
  if (typeof requestAnimationFrame === "function") {
    return requestAnimationFrame(callback)
  }
  return setTimeout(() => callback(performance.now()), 16)
}

function makePerfState(
  onPerf: (perf: PerfStats) => void,
  backend: PerfStats["backend"],
  deviceLabel: string | null,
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
      })
    },
    frameCount() {
      return frames
    },
  }
}

/**
 * Zero-copy rendering skeleton: the OffscreenCanvas and its WebGPU/2D context
 * live entirely inside the Game Worker. Main only receives small perf/control
 * messages, never pixels.
 */
export async function createWorkerRenderer(
  canvas: OffscreenCanvas,
  onPerf: (perf: PerfStats) => void
): Promise<WorkerRenderer> {
  const width = canvas.width || 1280
  const height = canvas.height || 720
  canvas.width = width
  canvas.height = height

  if (typeof navigator !== "undefined" && "gpu" in navigator) {
    try {
      const gpu = navigator.gpu
      const adapter = gpu ? await gpu.requestAdapter() : null
      if (adapter) {
        const device = await adapter.requestDevice()
        const context = canvas.getContext("webgpu")
        if (context) {
          const format = gpu.getPreferredCanvasFormat()
          context.configure({ device, format, alphaMode: "opaque" })
          const deviceLabel = adapter.info?.device ?? adapter.info?.vendor ?? null
          let currentWidth = width
          let currentHeight = height
          let running = false
          const perf = makePerfState(onPerf, "webgpu", deviceLabel, width, height)
          perf.initial()
          const raf = (now: number) => {
            if (!running) {
              return
            }
            try {
              const textureView = context.getCurrentTexture().createView()
              const encoder = device.createCommandEncoder()
              const pass = encoder.beginRenderPass({
                colorAttachments: [
                  {
                    view: textureView,
                    clearValue: { r: 0.04, g: 0.06, b: 0.09, a: 1 },
                    loadOp: "clear",
                    storeOp: "store",
                  },
                ],
              })
              pass.end()
              device.queue.submit([encoder.finish()])
              perf.frame(
                now,
                () => currentWidth,
                () => currentHeight
              )
            } catch (error) {
              onPerf({
                backend: "none",
                fps: 0,
                frameMs: 0,
                frames: perf.frameCount(),
                width: currentWidth,
                height: currentHeight,
                deviceLabel: String(error),
              })
              running = false
              return
            }
            requestFrame(raf)
          }
          return {
            backend: "webgpu",
            deviceLabel,
            start() {
              if (running) {
                return
              }
              running = true
              requestFrame(raf)
            },
            resize(nextWidth: number, nextHeight: number) {
              currentWidth = nextWidth
              currentHeight = nextHeight
              canvas.width = nextWidth
              canvas.height = nextHeight
              context.configure({ device, format, alphaMode: "opaque" })
            },
            destroy() {
              running = false
              try {
                context.unconfigure()
              } catch {
                // Context may already be lost.
              }
              try {
                device.destroy()
              } catch {
                // Device may already be destroyed.
              }
            },
          }
        }
      }
    } catch (error) {
      console.warn("WebGPU initialization failed, falling back to 2D:", error)
    }
  }

  const context2d = canvas.getContext("2d")
  if (context2d) {
    let running = false
    let currentWidth = width
    let currentHeight = height
    const perf = makePerfState(onPerf, "2d", null, width, height)
    perf.initial()
    const raf = (now: number) => {
      if (!running) {
        return
      }
      const hue = (now / 20) % 360
      context2d.fillStyle = `hsl(${hue}, 25%, 8%)`
      context2d.fillRect(0, 0, currentWidth, currentHeight)
      context2d.fillStyle = "rgba(255,255,255,0.65)"
      context2d.font = "16px monospace"
      context2d.fillText("Portal2Web booted — Game Worker running (2D fallback)", 24, 36)
      perf.frame(
        now,
        () => currentWidth,
        () => currentHeight
      )
      requestFrame(raf)
    }
    return {
      backend: "2d",
      deviceLabel: null,
      start() {
        if (running) {
          return
        }
        running = true
        requestFrame(raf)
      },
      resize(nextWidth: number, nextHeight: number) {
        currentWidth = nextWidth
        currentHeight = nextHeight
        canvas.width = nextWidth
        canvas.height = nextHeight
      },
      destroy() {
        running = false
      },
    }
  }

  return {
    backend: "none",
    deviceLabel: null,
    start() {},
    resize(nextWidth: number, nextHeight: number) {
      canvas.width = nextWidth
      canvas.height = nextHeight
    },
    destroy() {},
  }
}
