import type {
  RenderWorkerToMainMessage,
  ToRenderWorkerMessage,
} from "../shared/protocol"
import { writeGpuRendererStatus } from "../shared/gpu-command"
import { createRenderExecutor } from "./render-executor"
import type { RenderExecutor } from "./render-executor"

let executor: RenderExecutor | null = null
let pendingMem: WebAssembly.Memory | null = null
let destroyed = false
let lastErr: string | null = null

function post(m: RenderWorkerToMainMessage): void {
  postMessage(m)
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

async function init(
  m: Extract<ToRenderWorkerMessage, { type: "init" }>
): Promise<void> {
  try {
    const created = await createRenderExecutor({
      canvas: m.canvas,
      gpuCommands: m.gpuCommands,
      width: m.width,
      height: m.height,
      onPerf: (perf) => post({ type: "perf", perf }),
      onError: (err) => {
        console.error("Render Worker executor error:", err)
        const reason = errMsg(err)
        writeGpuRendererStatus(m.gpuCommands, { ready: true, backend: "error" })
        if (reason !== lastErr) {
          lastErr = reason
          post({
            type: "state",
            state: "error",
            message: `render executor: ${reason}`,
          })
        }
      },
    })
    if (destroyed) {
      created.destroy()
      return
    }
    executor = created
    if (pendingMem) {
      executor.setSharedMemory(pendingMem)
      pendingMem = null
    }
    writeGpuRendererStatus(m.gpuCommands, {
      ready: true,
      backend: executor.backend,
      sharedBufferSourceSupported: executor.sharedBufferSourceSupported,
    })
    post({
      type: "state",
      state: "running",
      backend: executor.backend,
      deviceLabel: executor.deviceLabel,
      uploadMode: executor.uploadMode,
      message: `backend=${executor.backend} device=${executor.deviceLabel ?? "n/a"} upload=${executor.uploadMode}`,
    })
    executor.start()
  } catch (error) {
    writeGpuRendererStatus(m.gpuCommands, {
      ready: true,
      backend: "error",
      sharedBufferSourceSupported: null,
    })
    lastErr = errMsg(error)
    post({ type: "state", state: "error", message: lastErr })
  }
}

addEventListener(
  "message",
  ({ data: m }: MessageEvent<ToRenderWorkerMessage>) => {
    if (m.type === "init" && !executor && !destroyed) {
      void init(m)
    } else if (m.type === "attachMemory") {
      if (executor) {
        executor.setSharedMemory(m.memory)
      } else {
        pendingMem = m.memory
      }
    } else if (m.type === "destroy") {
      destroyed = true
      executor?.destroy()
      executor = null
      pendingMem = null
    }
  }
)
