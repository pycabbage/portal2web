import { describe, expect, it } from "vitest"
import { buildManifestIndex, normalizeLogicalPath, parseManifest } from "./manifest"

const shaA = "a".repeat(64)
const shaB = "b".repeat(64)

function validManifest() {
  return {
    schemaVersion: 1,
    release: "test-release",
    wasm: [
      {
        id: "engine",
        key: "wasm/engine.wasm",
        size: 10,
        sha256: shaA,
        priority: "critical",
        abi: "wasm32",
      },
    ],
    assets: [
      {
        logicalPath: "portal2/maps/sp_a1_intro1.bsp",
        key: "assets/maps/intro1.bsp",
        size: 100,
        sha256: shaB,
        priority: "background",
      },
    ],
  }
}

describe("manifest", () => {
  it("normalizes game paths", () => {
    expect(normalizeLogicalPath(String.raw`C:\Portal2\maps\sp_a1_intro1.bsp`)).toBe(
      "portal2/maps/sp_a1_intro1.bsp"
    )
    expect(normalizeLogicalPath("/Portal2//maps/./a.bsp")).toBe("portal2/maps/a.bsp")
  })

  it("parses a valid manifest and indexes priority objects", () => {
    const manifest = parseManifest(validManifest())
    const index = buildManifestIndex(manifest)
    expect(index.criticalShas).toEqual([shaA])
    expect(index.backgroundShas).toEqual([shaB])
    expect(index.assetByPath.get("portal2/maps/sp_a1_intro1.bsp")?.key).toBe(
      "assets/maps/intro1.bsp"
    )
  })

  it("rejects malicious or duplicate entries", () => {
    const traversal = validManifest()
    traversal.assets[0].logicalPath = "../secret.txt"
    expect(() => parseManifest(traversal)).toThrow()

    const duplicate = validManifest()
    duplicate.assets.push({
      ...duplicate.assets[0],
      logicalPath: "PORTAL2/maps/SP_A1_INTRO1.BSP",
    })
    expect(() => parseManifest(duplicate)).toThrow(/duplicate logicalPath/)

    const badHash = validManifest()
    badHash.assets[0].sha256 = "not-a-hash"
    expect(() => parseManifest(badHash)).toThrow()

    const conflictingSize = validManifest()
    conflictingSize.assets.push({
      ...conflictingSize.assets[0],
      logicalPath: "portal2/other.bin",
      size: 999,
    })
    expect(() => parseManifest(conflictingSize)).toThrow(/conflicting size/)
  })
})
