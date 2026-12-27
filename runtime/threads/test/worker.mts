import { parentPort } from "node:worker_threads"
import { runThreadWorker } from "../../../app/src/runtime/worker-main.ts"
import type { WorkerPort } from "../../../app/src/runtime/worker-adapter.ts"

if (!parentPort) {
  throw new Error("worker.mts must run inside a worker_threads Worker")
}
const port: WorkerPort = {
  postMessage(message) {
    parentPort.postMessage(message)
  },
  onMessage(handler) {
    parentPort.on("message", (message) => handler(message))
  },
  close() {
    parentPort.close()
  },
}
runThreadWorker(port)
