// Minimal static server for browser wasm-threads harnesses (COOP/COEP required for SAB).
// Usage: bun server.ts [port] [root]
import { resolve, extname } from "node:path"

const port = Number(process.argv[2] ?? 8791)
const root = resolve(process.argv[3] ?? new URL("./site", import.meta.url).pathname)
const isolationHeaders = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cache-Control": "no-store",
}
const mime: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".wasm": "application/wasm",
  ".json": "application/json",
  ".mem": "application/octet-stream",
}

Bun.serve({
  hostname: "127.0.0.1",
  port,
  async fetch(request) {
    const pathname = decodeURIComponent(new URL(request.url).pathname)
    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "")
    const filePath = resolve(root, rel)
    if (!filePath.startsWith(root + "/") && filePath !== root) {
      return new Response("not found", { status: 404, headers: isolationHeaders })
    }
    const file = Bun.file(filePath)
    if (!(await file.exists())) {
      return new Response("not found", { status: 404, headers: isolationHeaders })
    }
    return new Response(file, {
      headers: {
        "content-type": mime[extname(filePath)] ?? "application/octet-stream",
        ...isolationHeaders,
      },
    })
  },
})
console.log(`serving ${root} on http://127.0.0.1:${port}`)
