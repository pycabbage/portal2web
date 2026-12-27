import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import workersLint from "@cloudflare/oxlint-config/vite-plus"
import react from "@vitejs/plugin-react"
import { cloudflare } from "@cloudflare/vite-plugin"
import { defineConfig } from "vite-plus"
import type { Plugin } from "vite"
import tailwindcss from "@tailwindcss/vite"

const RT_WASM = new URL(
  "../runtime/threads/build/runtime-threads.wasm",
  import.meta.url
)
const WASM = new URL("../dist/fixtures/cp3-d3d9-draw.wasm", import.meta.url)
const MEM = new URL("../dist/fixtures/cp3-d3d9-draw.mem", import.meta.url)
const REAL_META = new URL(
  "../dist/fixtures/real/real.meta.json",
  import.meta.url
)
const REAL_WASM = new URL("../dist/fixtures/real/real.wasm", import.meta.url)
const REAL_MEM = new URL("../dist/fixtures/real/real.mem", import.meta.url)
const FILES: Readonly<Record<string, URL>> = {
  "/wasm/runtime-threads.wasm": RT_WASM,
  "/wasm/cp3-d3d9-draw.wasm": WASM,
  "/wasm/cp3-d3d9-draw.mem": MEM,
  "/real/wasm/runtime-threads.wasm": RT_WASM,
  "/real/wasm/real.wasm": REAL_WASM,
  "/real/wasm/real.mem": REAL_MEM,
}
function sha(b: Uint8Array): string {
  return createHash("sha256").update(b).digest("hex")
}
async function manifestJson(): Promise<string> {
  const [rt, wasm, mem] = await Promise.all([
    readFile(RT_WASM),
    readFile(WASM),
    readFile(MEM),
  ])
  return JSON.stringify({
    schemaVersion: 1,
    release: "cp3-d3d9-draw",
    wasm: [
      {
        id: "runtime-threads",
        role: "runtime",
        key: "wasm/runtime-threads.wasm",
        size: rt.byteLength,
        sha256: sha(rt),
        priority: "critical",
        abi: "wasm32",
      },
      {
        id: "cp3-d3d9-draw",
        role: "lifted",
        key: "wasm/cp3-d3d9-draw.wasm",
        size: wasm.byteLength,
        sha256: sha(wasm),
        priority: "critical",
        abi: "wasm32",
        initialPages: 128,
        maxPages: 4096,
        dataInit: "host-image-once",
        memoryImage: {
          key: "wasm/cp3-d3d9-draw.mem",
          size: mem.byteLength,
          sha256: sha(mem),
          priority: "critical",
          offset: 0,
        },
      },
    ],
    assets: [],
  })
}

interface RealTls {
  readonly module_id: number
  readonly tp_offset: number
  readonly tdata_hex?: string
  readonly tdata_size?: number
  readonly tbss_size?: number
  readonly tls_align?: number
  readonly tdata_ptr?: string
}
interface RealTlsManifest {
  readonly moduleId: number
  readonly tpOffset: number
  readonly tdata: string
  readonly tdataSize: number
  readonly tbssSize: number
  readonly align: number
  readonly tdataPtr: number
}
interface RealMetaModule {
  readonly name: string
  readonly path: string
  readonly loadBase: number
  readonly imageOffset: number
  readonly imageSize: number
  readonly imageEnd: string
  readonly tlsModuleId?: number
  readonly ctors?: ReadonlyArray<string>
  readonly tls?: RealTls
}
interface RealMeta {
  readonly memory_pages: number
  readonly memory_image_offset: number
  readonly modules: ReadonlyArray<RealMetaModule>
  readonly tls_modules: ReadonlyArray<RealTls>
}
type RawVal =
  | string
  | number
  | boolean
  | null
  | undefined
  | ReadonlyArray<RawVal>
  | RawRec
interface RawRec {
  readonly [key: string]: RawVal
}
function isRec(v: unknown): v is RawRec {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}
function parseRealTls(v: unknown): RealTls {
  if (!isRec(v) || typeof v.module_id !== "number") {
    throw new Error("invalid real TLS metadata")
  }
  return {
    module_id: v.module_id,
    tp_offset: typeof v.tp_offset === "number" ? v.tp_offset : 0,
    tdata_hex: typeof v.tdata_hex === "string" ? v.tdata_hex : undefined,
    tdata_size: typeof v.tdata_size === "number" ? v.tdata_size : undefined,
    tbss_size: typeof v.tbss_size === "number" ? v.tbss_size : undefined,
    tls_align: typeof v.tls_align === "number" ? v.tls_align : undefined,
    tdata_ptr: typeof v.tdata_ptr === "string" ? v.tdata_ptr : undefined,
  }
}
function parseRealMeta(text: string): RealMeta {
  const raw: unknown = JSON.parse(text)
  if (
    !isRec(raw) ||
    typeof raw.memory_pages !== "number" ||
    typeof raw.memory_image_offset !== "number" ||
    !Array.isArray(raw.modules) ||
    !Array.isArray(raw.tls_modules)
  ) {
    throw new Error("invalid real meta")
  }
  const modules = raw.modules.map((v: RawVal): RealMetaModule => {
    if (!isRec(v) || typeof v.name !== "string") {
      throw new Error("invalid real module metadata")
    }
    return {
      name: v.name,
      path: typeof v.path === "string" ? v.path : "",
      loadBase: typeof v.loadBase === "number" ? v.loadBase : 0,
      imageOffset: typeof v.imageOffset === "number" ? v.imageOffset : 0,
      imageSize: typeof v.imageSize === "number" ? v.imageSize : 0,
      imageEnd: typeof v.imageEnd === "string" ? v.imageEnd : "0x0",
      tlsModuleId:
        typeof v.tlsModuleId === "number" ? v.tlsModuleId : undefined,
      ctors: Array.isArray(v.ctors)
        ? v.ctors.map((c: RawVal) => (typeof c === "string" ? c : "0x0"))
        : undefined,
      tls: isRec(v.tls) ? parseRealTls(v.tls) : undefined,
    }
  })
  return {
    memory_pages: raw.memory_pages,
    memory_image_offset: raw.memory_image_offset,
    modules,
    tls_modules: raw.tls_modules.map((t: RawVal) => parseRealTls(t)),
  }
}
function realTls(t: RealTls): RealTlsManifest {
  return {
    moduleId: t.module_id,
    tpOffset: t.tp_offset,
    tdata: t.tdata_hex ?? "",
    tdataSize: t.tdata_size ?? 0,
    tbssSize: t.tbss_size ?? 0,
    align: t.tls_align ?? 4,
    tdataPtr: Number.parseInt(t.tdata_ptr ?? "0x0", 16),
  }
}
async function realManifestJson(): Promise<string> {
  const [rt, wasm, mem, metaText] = await Promise.all([
    readFile(RT_WASM),
    readFile(REAL_WASM),
    readFile(REAL_MEM),
    readFile(REAL_META, "utf8"),
  ])
  const meta = parseRealMeta(metaText)
  const modules = meta.modules.map((m) => ({
    name: m.name,
    path: m.path,
    loadBase: m.loadBase,
    imageOffset: m.imageOffset,
    imageSize: m.imageSize,
    imageEnd: m.imageEnd,
    tlsModuleId: m.tlsModuleId,
    ctors: m.ctors,
    tls: m.tls ? realTls(m.tls) : undefined,
  }))
  return JSON.stringify({
    schemaVersion: 1,
    release: "real",
    wasm: [
      {
        id: "runtime-threads",
        role: "runtime",
        key: "wasm/runtime-threads.wasm",
        size: rt.byteLength,
        sha256: sha(rt),
        priority: "critical",
        abi: "wasm32",
      },
      {
        id: "real",
        role: "lifted",
        key: "wasm/real.wasm",
        size: wasm.byteLength,
        sha256: sha(wasm),
        priority: "critical",
        abi: "wasm32",
        initialPages: meta.memory_pages,
        maxPages: 4096,
        dataInit: "host-image-once",
        memoryImage: {
          key: "wasm/real.mem",
          size: mem.byteLength,
          sha256: sha(mem),
          priority: "critical",
          offset: meta.memory_image_offset,
        },
        modules,
        tlsModules: meta.tls_modules.map(realTls),
      },
    ],
    assets: [],
  })
}

function stagingAssets(): Plugin {
  return {
    name: "portal2web-dev-staging-assets",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        res.setHeader("Cross-Origin-Opener-Policy", "same-origin")
        res.setHeader("Cross-Origin-Embedder-Policy", "require-corp")
        res.setHeader("Cross-Origin-Resource-Policy", "same-origin")

        const path = new URL(req.url ?? "/", "http://localhost").pathname
        const file = FILES[path]
        const isManifest =
          path === "/manifest.json" || path === "/real/manifest.json"
        if (!isManifest && !file) {
          next()
          return
        }

        res.setHeader("Access-Control-Allow-Origin", "*")
        res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
        res.setHeader("Access-Control-Allow-Headers", "*")
        if (req.method === "OPTIONS") {
          res.statusCode = 204
          res.end()
          return
        }
        if (req.method !== "GET" && req.method !== "HEAD") {
          res.statusCode = 405
          res.end("Method Not Allowed")
          return
        }

        void (
          path === "/manifest.json"
            ? manifestJson().then((text) => new TextEncoder().encode(text))
            : path === "/real/manifest.json"
              ? realManifestJson().then((text) =>
                  new TextEncoder().encode(text)
                )
              : file
                ? readFile(file)
                : Promise.reject(new Error("missing staging file"))
        )
          .then((body) => {
            const contentType = isManifest
              ? "application/json; charset=utf-8"
              : path.endsWith(".wasm")
                ? "application/wasm"
                : "application/octet-stream"
            res.statusCode = 200
            res.setHeader("Content-Type", contentType)
            res.setHeader("Content-Length", body.byteLength)
            res.setHeader("Cache-Control", "no-store")
            res.setHeader(
              "ETag",
              `"${createHash("sha256").update(body).digest("hex")}"`
            )
            res.end(req.method === "HEAD" ? undefined : body)
          })
          .catch((error: unknown) => {
            server.config.logger.error(
              `Failed to read local staging artifact: ${String(error)}`
            )
            res.statusCode = 500
            res.end("Local staging artifact unavailable")
          })
      })
    },
  }
}

export default defineConfig({
  devtools: true,
  envPrefix: ["VITE_", "ASSET_BASE_URL"],
  worker: {
    format: "es",
  },
  plugins: [
    react({
      compiler: true,
    }),
    tailwindcss(),
    cloudflare(),
    stagingAssets(),
  ],
  fmt: {
    ignorePatterns: [".cloudflare/**"],
    printWidth: 80,
    semi: false,
    trailingComma: "es5",
  },
  lint: {
    extends: [workersLint],
    env: workersLint.env,
    ignorePatterns: [...workersLint.ignorePatterns, ".cloudflare/"],
    options: { typeAware: true, typeCheck: true },
    rules: {
      "typescript/consistent-type-assertions": [
        "error",
        {
          assertionStyle: "never",
        },
      ],
      "typescript/no-unsafe-function-type": "error",
      "typescript/ban-ts-comment": "error",
      "no-var": "error",
      "func-style": ["error", "declaration"],
      "typescript/consistent-type-definitions": "error",
      "typescript/no-deprecated": "error",
      "no-restricted-globals": ["error", "globalThis", "window"],
      "unicorn/prefer-global-this": "error",
    },
  },
})
