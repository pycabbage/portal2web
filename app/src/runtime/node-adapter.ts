import type { WorkerAdapter, WorkerConnection, WorkerPort } from "./worker-adapter.ts"

interface NodePortLike {
  postMessage(message: unknown): void
  on(event: "message", listener: (message: unknown) => void): void
  close?(): void
}

interface NodeWorkerLike {
  postMessage(message: unknown): void
  on(event: "message", listener: (message: unknown) => void): void
  on(event: "error", listener: (error: unknown) => void): void
  on(event: "exit", listener: (code: number) => void): void
  terminate(): Promise<number>
}

interface NodeWorkerThreadsLike {
  Worker: new (script: string | URL, options?: { readonly name?: string }) => NodeWorkerLike
}

function isNodeWorkerThreads(value: unknown): value is NodeWorkerThreadsLike {
  return (
    typeof value === "object" &&
    value !== null &&
    "Worker" in value &&
    typeof value.Worker === "function"
  )
}

async function loadNodeWorkerThreads(): Promise<NodeWorkerThreadsLike> {
  const specifier = "node:worker_threads"
  const imported: unknown = await import(/* @vite-ignore */ specifier)
  if (!isNodeWorkerThreads(imported)) {
    throw new Error("node:worker_threads is not available in this environment")
  }
  return imported
}

export function nodeParentPort(parentPort: NodePortLike): WorkerPort {
  return {
    postMessage(message) {
      parentPort.postMessage(message)
    },
    onMessage(handler) {
      parentPort.on("message", (message) => handler(message))
    },
    close() {
      parentPort.close?.()
    },
  }
}

/** Async factory because browser bundles must not statically resolve node: builtins. */
export async function createNodeWorkerAdapter(): Promise<WorkerAdapter> {
  const threads = await loadNodeWorkerThreads()
  return {
    createWorker(script, options): WorkerConnection {
      const worker = new threads.Worker(script, { name: options?.name })
      const port: WorkerPort = {
        postMessage(message) {
          worker.postMessage(message)
        },
        onMessage(handler) {
          worker.on("message", (message) => handler(message))
        },
        onError(handler) {
          worker.on("error", (error) => handler(error))
        },
        close() {
          void worker.terminate()
        },
      }
      return {
        port,
        terminate() {
          return worker.terminate()
        },
      }
    },
  }
}
