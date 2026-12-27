import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const dir =
  process.env.P2W_ENGINE_FIXTURES ??
  fileURLToPath(new URL("../../../dist/fixtures/engine/", import.meta.url))
function fixture(name: string): string {
  return `${dir}/${name}`
}
const ready = [
  "shaderapivk.wasm",
  "shaderapivk.mem",
  "shaderapivk.meta.json",
].every((name) => existsSync(fixture(name)))

describe.skipIf(!ready)("real shaderapivk fixture", () => {
  it("contains valid Wasm and image metadata", () => {
    const wasm = new Uint8Array(readFileSync(fixture("shaderapivk.wasm")))
    expect(WebAssembly.validate(wasm)).toBe(true)
    const meta: unknown = JSON.parse(
      readFileSync(fixture("shaderapivk.meta.json"), "utf8")
    )
    expect(meta).toMatchObject({
      memory_pages: expect.any(Number),
      memory_image_offset: expect.any(Number),
    })
  })
})
