import type { WorkerAdapter } from "./worker-adapter.ts"

interface NodeWorkerLike {
  postMessage(message: unknown): void
  on(event: "message" | "error", listener: (data: unknown) => void): void
  terminate(): Promise<number>
}
interface NodeThreadsMod {
  Worker: new (
    script: string | URL,
    opts?: { readonly name?: string }
  ) => NodeWorkerLike
}

function isNodeThreads(v: unknown): v is NodeThreadsMod {
  return (
    typeof v === "object" &&
    v !== null &&
    "Worker" in v &&
    typeof v.Worker === "function"
  )
}

export async function createNodeWorkerAdapter(): Promise<WorkerAdapter> {
  const spec = "node:worker_threads"
  const mod: unknown = await import(/* @vite-ignore */ spec)
  if (!isNodeThreads(mod)) {
    throw new Error("node:worker_threads is unavailable")
  }
  return {
    createWorker(script, opts) {
      const w = new mod.Worker(script, { name: opts?.name })
      return {
        port: {
          postMessage: (m) => w.postMessage(m),
          onMessage: (h) => w.on("message", h),
          onError: (h) => w.on("error", h),
          close: () => {
            void w.terminate()
          },
        },
        terminate: () => w.terminate(),
      }
    },
  }
}
