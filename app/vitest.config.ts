import { defineConfig } from "vite-plus"

// CP2 compiles synthetic wasm modules at test time. Cloudflare workerd blocks
// runtime WebAssembly.compile ("Wasm code generation disallowed by embedder"),
// so unit tests run under Node (shared WebAssembly.Memory + SAB are supported).
export default defineConfig({
  test: {
    environment: "node",
  },
})
