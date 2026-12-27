// Generate CP2 browser harness manifests for a site directory.
// Usage: bun write-manifests.ts <site-dir>
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const site = process.argv[2]
if (!site) throw new Error("usage: write-manifests.ts <site-dir>")

function entry(name: string) {
  const bytes = readFileSync(join(site, name))
  return {
    key: name,
    size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    priority: "critical",
  }
}

const runtime = entry("runtime-threads.wasm")
const runtimeEntry = { id: "runtime-threads", role: "runtime", abi: "wasm32", ...runtime }
const tier0 = entry("libtier0-tls-passive.wasm")
const passive = {
  schemaVersion: 1,
  release: "cp2-real-passive-browser",
  wasm: [
    runtimeEntry,
    {
      id: "libtier0",
      role: "lifted",
      abi: "wasm32",
      ...tier0,
      initialPages: 128,
      maxPages: 1024,
      dataInit: "passive-once",
      initFlagAddr: 0x70050,
      tls: { moduleId: 0, tpOffset: -32, tdata: "", tdataSize: 0, tbssSize: 20, align: 4 },
    },
  ],
  assets: [],
}

const image = readFileSync(join(site, "libmimalloc-host.mem"))
image.fill(0, 0x30508, 0x3050c)
writeFileSync(join(site, "libmimalloc-host-zeroed.mem"), image)
const zero = entry("libmimalloc-host-zeroed.mem")
const mimalloc = entry("libmimalloc-tls-host.wasm")
const mimallocManifest = {
  schemaVersion: 1,
  release: "cp2-real-mimalloc-browser",
  wasm: [
    runtimeEntry,
    {
      id: "libmimalloc",
      role: "lifted",
      abi: "wasm32",
      ...mimalloc,
      initialPages: 128,
      maxPages: 1024,
      dataInit: "host-image-once",
      memoryImage: {
        key: zero.key,
        size: zero.size,
        sha256: zero.sha256,
        priority: "critical",
        offset: 0,
      },
      tls: { moduleId: 0, tpOffset: -16, tdata: "00130200", tdataSize: 4, tbssSize: 12, align: 4 },
    },
  ],
  assets: [],
}

writeFileSync(join(site, "manifest-passive.json"), JSON.stringify(passive))
writeFileSync(join(site, "manifest-mimalloc.json"), JSON.stringify(mimallocManifest))
console.log("manifests written", passive.wasm.length, mimallocManifest.wasm.length)
