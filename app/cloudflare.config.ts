import { bindings, defineConfig } from "cf/config"
import entrypoint from "./src/worker.ts" with { type: "cf-worker" }

export default defineConfig({
  worker: {
    name: "portal2web",
    compatibilityDate: "2026-12-17",
    entrypoint,
    env: {
      ASSETS: bindings.assets(),
    },
    assets: {
      runWorkerFirst: true,
    },
    observability: {
      enabled: true,
      logs: { enabled: true },
      traces: { enabled: true },
      issues: { enabled: true },
    },
  },
})
