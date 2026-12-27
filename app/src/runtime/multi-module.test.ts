import { describe, expect, it } from "vitest"
import { makeManifest } from "./test-utils"
import { resolveManifestMemoryConfig } from "./multi-module"

describe("multi-module memory", () => {
  it("covers each linked image range", () => {
    const sha = "a".repeat(64)
    const manifest = makeManifest("multi", [
      {
        id: "engine",
        key: "engine.wasm",
        size: 1,
        sha256: sha,
        priority: "critical",
        abi: "wasm32",
        initialPages: 16,
        maxPages: 64,
        dataInit: "host-image-once",
        memoryImage: {
          key: "engine.mem",
          size: 0x20_00,
          sha256: "b".repeat(64),
          priority: "critical",
          offset: 0x10_00,
        },
        modules: [
          { name: "a", loadBase: 0x10_00, imageOffset: 0, imageSize: 0x10_00 },
          {
            name: "b",
            loadBase: 0x20_00,
            imageOffset: 0x10_00,
            imageSize: 0x10_00,
          },
        ],
      },
    ])
    expect(resolveManifestMemoryConfig(manifest.wasm).staticImageBytes).toBe(
      0x30_00
    )
  })
})
