import {
  GPU_SPACE_ARENA,
  GpuCommandRecorder,
  GpuCompletionTable,
  readGpuCommandStatus,
} from "../shared/gpu-command"
import type { GpuCommandStatus } from "../shared/gpu-command"

/**
 * Game Worker side of the Render Worker split (design 11 §1.2 / §4.1).
 *
 * The Game Worker no longer owns the OffscreenCanvas or any WebGPU object. It
 * only records fixed-size descriptors into the SAB GPU command ring; the
 * Render Worker's JS executor consumes them, submits WebGPU and presents.
 */
export interface GameRenderRecorder {
  readonly backendHint: () => GpuCommandStatus
  start(): void
  asyncSelfTestResult(): string | null
  resize(width: number, height: number): void
  destroy(): void
}

export interface GameRenderRecorderOptions {
  readonly onError?: (error: unknown) => void
}

// GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST (numeric so the Recorder
// never touches WebGPU objects or enums owned by the Render Worker realm).
const BUFFER_USAGE_VERTEX_COPY_DST = 0x20 | 0x08
const TRIANGLE_HANDLE = 1
const SELF_TEST_SOURCE_HANDLE = 2
const SELF_TEST_READBACK_HANDLE = 3
const ARENA_VERTEX_OFFSET = 0
// 3 vertices * 6 floats * 4 B = 72 B; keep the self-test payload after it.
const ARENA_SELF_TEST_OFFSET = 96
const ARENA_SELF_TEST_READBACK_OFFSET = 128
const CLEAR_RGBA = 0x1a_2b_4a_ff
// GPUBufferUsage: MAP_READ=1, COPY_SRC=4, COPY_DST=8
const BUFFER_USAGE_COPY_SRC_COPY_DST = 0x04 | 0x08
const BUFFER_USAGE_MAP_READ_COPY_DST = 0x01 | 0x08

function scheduleTick(callback: () => void): {
  raf: number | null
  timer: ReturnType<typeof setTimeout> | null
} {
  if (typeof requestAnimationFrame === "function") {
    return { raf: requestAnimationFrame(() => callback()), timer: null }
  }
  return { raf: null, timer: setTimeout(callback, 16) }
}

function buildDemoVertices(): Uint8Array {
  const vertices = new Float32Array([
    0.0, 0.55, 1.0, 0.42, 0.24, 1.0, -0.55, -0.45, 0.32, 0.78, 1.0, 1.0, 0.55, -0.45, 1.0, 0.82,
    0.28, 1.0,
  ])
  return new Uint8Array(vertices.buffer)
}

export function createGameRenderRecorder(
  gpuCommands: SharedArrayBuffer,
  options?: GameRenderRecorderOptions
): GameRenderRecorder {
  const commandRecorder = new GpuCommandRecorder(gpuCommands)
  const completions = new GpuCompletionTable(gpuCommands)
  const vertices = buildDemoVertices()
  let running = false
  let rafHandle: number | null = null
  let timerHandle: ReturnType<typeof setTimeout> | null = null
  let frameId = 0
  let errorReported = false
  let selfTestResult: string | null = null

  const reportError = (error: unknown): void => {
    if (errorReported) {
      return
    }
    errorReported = true
    if (options?.onError) {
      options.onError(error)
    } else {
      console.error("Game Worker GPU Recorder error:", error)
    }
  }

  const runAsyncSelfTest = (): void => {
    try {
      const pattern = new Uint32Array([0xde_ad_be_ef, 0x11_22_33_44, 0x55_66_77_88, 0x99_aa_bb_cc])
      const payload = new Uint8Array(pattern.buffer)
      commandRecorder.writeArena(ARENA_SELF_TEST_OFFSET, payload)
      commandRecorder.recordCreateBuffer(
        SELF_TEST_SOURCE_HANDLE,
        payload.byteLength,
        BUFFER_USAGE_COPY_SRC_COPY_DST
      )
      commandRecorder.recordWriteBuffer(
        SELF_TEST_SOURCE_HANDLE,
        0,
        ARENA_SELF_TEST_OFFSET,
        payload.byteLength,
        GPU_SPACE_ARENA
      )
      commandRecorder.recordCreateBuffer(
        SELF_TEST_READBACK_HANDLE,
        payload.byteLength,
        BUFFER_USAGE_MAP_READ_COPY_DST
      )
      commandRecorder.recordCopyBuffer(
        SELF_TEST_SOURCE_HANDLE,
        0,
        SELF_TEST_READBACK_HANDLE,
        0,
        payload.byteLength
      )
      completions.begin(0)
      commandRecorder.recordMapReadback(
        SELF_TEST_READBACK_HANDLE,
        0,
        0,
        payload.byteLength,
        ARENA_SELF_TEST_READBACK_OFFSET
      )
      const result = completions.wait(0, 2000)
      if (result.status !== "done") {
        if (result.status === "error" && result.errorCode === 2) {
          selfTestResult = "n/a(2d)"
          return
        }
        selfTestResult = `failed:${result.status}`
        console.warn("Render Worker async readback self-test failed:", result)
        return
      }
      const readback = new Uint32Array(
        commandRecorder.buffer,
        commandRecorder.data.byteOffset + ARENA_SELF_TEST_READBACK_OFFSET,
        pattern.length
      )
      const matched = pattern.every((value, index) => readback[index] === value)
      if (!matched) {
        selfTestResult = "mismatch"
        console.warn("Render Worker async readback self-test mismatched:", [...readback])
      } else {
        selfTestResult = "ok"
        console.info("Render Worker async readback self-test ok (mapAsync + SAB futex wake)")
      }
      commandRecorder.recordDestroyResource(SELF_TEST_SOURCE_HANDLE)
      commandRecorder.recordDestroyResource(SELF_TEST_READBACK_HANDLE)
    } catch (error) {
      selfTestResult = "error"
      console.warn("Render Worker async readback self-test error:", error)
    }
  }

  const scheduleNext = (): void => {
    if (!running) {
      return
    }
    const handle = scheduleTick(tick)
    rafHandle = handle.raf
    timerHandle = handle.timer
  }

  const tick = (): void => {
    rafHandle = null
    timerHandle = null
    if (!running) {
      return
    }
    try {
      frameId = (frameId + 1) >>> 0
      commandRecorder.recordClear(CLEAR_RGBA)
      commandRecorder.recordDraw(TRIANGLE_HANDLE, 3)
      commandRecorder.recordPresent(frameId)
    } catch (error) {
      reportError(error)
    }
    scheduleNext()
  }

  return {
    backendHint() {
      return readGpuCommandStatus(gpuCommands)
    },
    asyncSelfTestResult() {
      return selfTestResult
    },
    start() {
      if (running) {
        return
      }
      running = true
      try {
        // Demo geometry lives in the shared staging arena; the descriptor
        // carries (offset, len) and the Render Worker issues writeBuffer with a
        // SAB view (or its non-shared copy fallback, V12).
        commandRecorder.writeArena(ARENA_VERTEX_OFFSET, vertices)
        commandRecorder.recordCreateBuffer(
          TRIANGLE_HANDLE,
          vertices.byteLength,
          BUFFER_USAGE_VERTEX_COPY_DST
        )
        commandRecorder.recordWriteBuffer(
          TRIANGLE_HANDLE,
          0,
          ARENA_VERTEX_OFFSET,
          vertices.byteLength,
          GPU_SPACE_ARENA
        )
        runAsyncSelfTest()
      } catch (error) {
        reportError(error)
      }
      scheduleNext()
    },
    resize(width: number, height: number) {
      try {
        commandRecorder.recordResize(width, height)
      } catch (error) {
        reportError(error)
      }
    },
    destroy() {
      running = false
      if (rafHandle !== null) {
        cancelAnimationFrame(rafHandle)
        rafHandle = null
      }
      if (timerHandle !== null) {
        clearTimeout(timerHandle)
        timerHandle = null
      }
    },
  }
}
