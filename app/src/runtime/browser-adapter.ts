import type { WorkerAdapter } from "./worker-adapter.ts"

export const browserWorkerAdapter: WorkerAdapter = {
  createWorker(script, options) {
    const w = new Worker(script, { type: "module", name: options?.name })
    return {
      port: {
        postMessage: (m) => w.postMessage(m),
        onMessage: (h) =>
          w.addEventListener("message", (e: MessageEvent<unknown>) =>
            h(e.data)
          ),
        onError: (h) =>
          w.addEventListener("error", (e: ErrorEvent) =>
            h(e.error ?? e.message)
          ),
        close: () => w.terminate(),
      },
      terminate: () => w.terminate(),
    }
  },
}
