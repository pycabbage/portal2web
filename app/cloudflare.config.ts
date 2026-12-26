import { defineConfig } from "cf/config"

export default defineConfig({
  worker: {
    name: "portal2web",
    compatibilityDate: "2026-12-17",
    observability: {
      enabled: true,
      logs: { enabled: true },
      traces: { enabled: true },
      issues: { enabled: true },
    },
  },
})
