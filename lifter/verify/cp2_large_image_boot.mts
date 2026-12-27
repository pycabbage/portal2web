import { readFileSync, writeFileSync } from "node:fs"
import { parseManifest } from "../../app/src/shared/manifest.ts"
import { bootWasmFromManifest } from "../../app/src/runtime/wasm-boot.ts"
import { createNodeWorkerAdapter } from "../../app/src/runtime/node-adapter.ts"
import type { WasmAssetSource } from "../../app/src/runtime/wasm-loader.ts"

const cfg = JSON.parse(readFileSync(process.argv[2], "utf8"))
const runtimeBytes = new Uint8Array(readFileSync(cfg.runtimeWasm))
const targetBytes = new Uint8Array(readFileSync(cfg.targetWasm))
const imageBytes = new Uint8Array(readFileSync(cfg.image))
const source: WasmAssetSource = {
  readWasmSync(id: string, offset = 0, length?: number): Uint8Array {
    const bytes = id === "runtime-threads" ? runtimeBytes : targetBytes
    const end = length === undefined ? bytes.byteLength : offset + length
    return bytes.slice(offset, end)
  },
  wasmSize(id: string): number {
    return id === "runtime-threads"
      ? runtimeBytes.byteLength : targetBytes.byteLength
  },
  readMemoryImageSync(_id: string, offset = 0, length?: number): Uint8Array {
    const end = length === undefined ? imageBytes.byteLength : offset + length
    return imageBytes.slice(offset, end)
  },
  memoryImageSize(): number { return imageBytes.byteLength },
}
const manifest = parseManifest(cfg.manifest)
const adapter = await createNodeWorkerAdapter()
const report: Record<string, unknown> = {
  imageBytes: imageBytes.byteLength,
  loadBase: cfg.meta.loadBase,
  funcAddr: cfg.meta.funcAddr,
  pass: false,
}
try {
  const result = await bootWasmFromManifest({
    manifest, assetFS: source, runtimeWasm: runtimeBytes,
    poolSize: 2, workerAdapter: adapter, workerScript: cfg.workerScript,
    maxThreads: 4, stackSize: 64 * 1024, serviceStackSize: 16 * 1024,
    userAreaSize: 4096, hostHeapBytes: 0,
  })
  const boot = result.bootEvents
  const layout = result.layout
  const call = result.host?.callLiftedEntry("run")
  report.staticImageBytes = layout?.staticImageBytes
  report.configPtr = layout?.configPtr
  report.magicAddr = cfg.magicAddr
  report.magicInMemory = layout
    ? new DataView(layout.buffer).getUint32(cfg.magicAddr, true) : null
  report.memoryBytes = layout?.memory.buffer.byteLength
  report.bootEvents = boot
  report.unresolvedImports = result.unresolvedImports.map((u) => u.name)
  report.workerErrors = result.host?.workerErrors.map((e) => e.message) ?? []
  report.workerSlots = result.host?.workerSlotCount
  report.eax = call?.eax
  report.pass =
    result.status === "ready" &&
    (layout?.staticImageBytes ?? 0) > 16 * 1024 * 1024 &&
    (layout?.configPtr ?? 0) > (layout?.staticImageBytes ?? 0) &&
    cfg.magicAddr > 16 * 1024 * 1024 && report.magicInMemory === 0x1234abcd &&
    (layout?.memory.buffer.byteLength ?? 0) >= 1024 * 65536 &&
    report.eax === 0x1234abcd &&
    report.unresolvedImports.length === 0 &&
    report.workerErrors.length === 0 &&
    report.workerSlots === 2
  await result.host?.shutdown()
} catch (e) {
  report.error = String(e && e.stack ? e.stack : e)
}
writeFileSync(cfg.out, JSON.stringify(report, null, 2))
console.log(JSON.stringify(report, null, 2))
if (!report.pass) process.exit(1)
