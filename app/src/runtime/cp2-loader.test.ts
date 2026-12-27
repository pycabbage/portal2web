import { describe, expect, it } from "vitest"
import { WasmIntegrityError, WasmModuleLoader } from "./wasm-loader"
import { makeManifest, makeSource, wasmMeta } from "./test-utils"

describe("CP2 wasm loader", () => {
  it("validates bytes and reuses cached compilation", async () => {
    const bytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])
    const source = makeSource()
    source.putWasm("engine", bytes)
    const manifest = makeManifest("loader", [await wasmMeta("engine", bytes)])
    const entry = manifest.wasm[0]
    if (!entry) {
      throw new Error("missing engine")
    }
    const loader = new WasmModuleLoader(source)
    const first = await loader.loadModule(entry)
    const second = await loader.loadModule(entry)
    expect([
      first.fromCache,
      second.fromCache,
      first.module === second.module,
    ]).toEqual([false, true, true])
    source.putWasm("engine", new Uint8Array([...bytes, 0]))
    await expect(
      new WasmModuleLoader(source).loadModule(entry)
    ).rejects.toBeInstanceOf(WasmIntegrityError)
  })
})
