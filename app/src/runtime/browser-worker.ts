import { browserSelfPort } from "./browser-adapter.ts"
import { runThreadWorker } from "./worker-main.ts"

runThreadWorker(browserSelfPort(self))
