import { describe, expect, it } from "vitest"
import { buildManifestIndex, parseManifest } from "./manifest"

function sha(c: string): string {
  return c.repeat(64)
}
function base(extra: object = {}) {
  return {
    schemaVersion: 1,
    release: "test",
    wasm: [
      {
        id: "engine",
        key: "engine.wasm",
        size: 1,
        sha256: sha("a"),
        priority: "critical",
        abi: "wasm32",
        ...extra,
      },
    ],
    assets: [
      {
        logicalPath: "portal2/a.bsp",
        key: "a.bsp",
        size: 1,
        sha256: sha("b"),
        priority: "background",
      },
    ],
  }
}

describe("manifest", () => {
  it("normalizes paths and indexes objects by priority", () => {
    const parsed = parseManifest(base())
    const index = buildManifestIndex(parsed)
    expect([index.criticalShas, index.backgroundShas]).toEqual([
      [sha("a")],
      [sha("b")],
    ])
  })
  it("rejects invalid memory and unsafe paths", () => {
    for (const value of [
      { initialPages: 8, maxPages: 4 },
      { dataInit: "passive-once" },
    ]) {
      expect(() => parseManifest(base(value))).toThrow()
    }
    const unsafe = base()
    unsafe.assets[0].logicalPath = "../secret"
    expect(() => parseManifest(unsafe)).toThrow()
  })
})
