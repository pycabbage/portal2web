import type {
  PerfStats,
  RenderWorkerToMainMessage,
  ToRenderWorkerMessage,
} from "../shared/protocol"
import { writeGpuRendererStatus } from "../shared/gpu-command"
import { createRenderExecutor } from "./render-executor"
import type { RenderExecutor } from "./render-executor"

let executor: RenderExecutor | null = null
let pendingSharedMemory: WebAssembly.Memory | null = null
let destroyed = false
let lastReportedError: string | null = null

function postToMain(message: RenderWorkerToMainMessage): void {
  self.postMessage(message)
}

async function initRenderWorker(
  message: Extract<ToRenderWorkerMessage, { type: "init" }>
): Promise<void> {
  try {
    const created = await createRenderExecutor({
      canvas: message.canvas,
      gpuCommands: message.gpuCommands,
      width: message.width,
      height: message.height,
      onPerf: (perf: PerfStats) => {
        postToMain({ type: "perf", perf })
      },
      onError: (error: unknown) => {
        console.error("Render Worker executor error:", error)
        const reason = error instanceof Error ? error.message : String(error)
        writeGpuRendererStatus(message.gpuCommands, {
          ready: true,
          backend: "error",
        })
        if (reason !== lastReportedError) {
          lastReportedError = reason
          postToMain({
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
    if (pendingSharedMemory) {
      executor.setSharedMemory(pendingSharedMemory)
      pendingSharedMemory = null
    }
    writeGpuRendererStatus(message.gpuCommands, {
      ready: true,
      backend: executor.backend,
      sharedBufferSourceSupported: executor.sharedBufferSourceSupported,
    })
    postToMain({
      type: "state",
      state: "running",
      backend: executor.backend,
      deviceLabel: executor.deviceLabel,
      uploadMode: executor.uploadMode,
      message: `backend=${executor.backend} device=${executor.deviceLabel ?? "n/a"} upload=${executor.uploadMode}`,
    })
    executor.start()
  } catch (error) {
    writeGpuRendererStatus(message.gpuCommands, {
      ready: true,
      backend: "error",
      sharedBufferSourceSupported: null,
    })
    const reason = error instanceof Error ? error.message : String(error)
    lastReportedError = reason
    postToMain({ type: "state", state: "error", message: reason })
  }
}

self.addEventListener("message", (event: MessageEvent<ToRenderWorkerMessage>) => {
  const message = event.data
  switch (message.type) {
    case "init": {
      if (executor || destroyed) {
        return
      }
      void initRenderWorker(message)
      return
    }
    case "attachMemory": {
      if (executor) {
        executor.setSharedMemory(message.memory)
      } else {
        pendingSharedMemory = message.memory
      }
      return
    }
    case "destroy": {
      destroyed = true
      executor?.destroy()
      executor = null
      pendingSharedMemory = null
      return
    }
  }
})
