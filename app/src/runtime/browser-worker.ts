import { runThreadWorker } from "./worker-main.ts"

runThreadWorker({
  postMessage: (m) => postMessage(m),
  onMessage: (h) => addEventListener("message", (e) => h(e.data)),
  close: () => close(),
})
