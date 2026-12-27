import type { WorkerAdapter, WorkerConnection, WorkerPort } from "./worker-adapter.ts"

interface WorkerScopeLike {
  postMessage(message: unknown): void
  addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void
  close(): void
}

function isWorkerScope(value: unknown): value is WorkerScopeLike {
  return (
    typeof value === "object" &&
    value !== null &&
    "postMessage" in value &&
    typeof value.postMessage === "function" &&
    "addEventListener" in value &&
    typeof value.addEventListener === "function" &&
    "close" in value &&
    typeof value.close === "function"
  )
}

export function browserSelfPort(scope: unknown): WorkerPort {
  if (!isWorkerScope(scope)) {
    throw new Error("browserSelfPort requires a DedicatedWorkerGlobalScope")
  }
  return {
    postMessage(message) {
      scope.postMessage(message)
    },
    onMessage(handler) {
      scope.addEventListener("message", (event) => handler(event.data))
    },
    close() {
      scope.close()
    },
  }
}

export const browserWorkerAdapter: WorkerAdapter = {
  createWorker(script, options): WorkerConnection {
    const worker = new Worker(script, { type: "module", name: options?.name })
    const port: WorkerPort = {
      postMessage(message) {
        worker.postMessage(message)
      },
      onMessage(handler) {
        worker.addEventListener("message", (event: MessageEvent<unknown>) => handler(event.data))
      },
      onError(handler) {
        worker.addEventListener("error", (event: ErrorEvent) =>
          handler(event.error ?? event.message)
        )
      },
      close() {
        worker.terminate()
      },
    }
    return {
      port,
      terminate() {
        worker.terminate()
      },
    }
  },
}
