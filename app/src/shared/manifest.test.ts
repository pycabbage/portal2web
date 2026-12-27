import { describe, expect, it } from "vitest"
import { buildManifestIndex, normalizeLogicalPath, parseManifest } from "./manifest"

const shaA = "a".repeat(64)
const shaB = "b".repeat(64)

interface TestWasmEntry {
  id: string
  key: string
  size: number
  sha256: string
  priority: "critical" | "background"
  abi: string
  role?: "runtime" | "lifted"
  initialPages?: number
  maxPages?: number
  dataInit?: "active" | "host-image-once" | "passive-once"
  initFlagAddr?: number
  memoryImage?: {
    key: string
    size: number
    sha256: string
    priority: "critical" | "background"
    offset?: number
  }
  tls?: {
    moduleId: number
    tpOffset: number
    tdata?: string
    tdataSize?: number
    tbssSize?: number
    align?: number
  }
}

interface TestAssetEntry {
  logicalPath: string
  key: string
  size: number
  sha256: string
  priority: "critical" | "background"
}

interface TestManifest {
  schemaVersion: number
  release: string
  wasm: Array<TestWasmEntry>
  assets: Array<TestAssetEntry>
}

function validManifest(): TestManifest {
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

  it("accepts optional CP2 memory/data-init fields and indexes memoryImage", () => {
    const shaImage = "c".repeat(64)
    const manifest = validManifest()
    const entry = manifest.wasm[0]
    if (!entry) {
      throw new Error("test manifest missing wasm entry")
    }
    entry.role = "lifted"
    entry.initialPages = 32
    entry.maxPages = 128
    entry.dataInit = "host-image-once"
    entry.memoryImage = {
      key: "wasm/engine.mem",
      size: 64,
      sha256: shaImage,
      priority: "critical",
      offset: 0,
    }
    const parsed = parseManifest(manifest)
    const index = buildManifestIndex(parsed)
    expect(index.wasmById.get("engine")?.maxPages).toBe(128)
    expect(index.criticalShas).toContain(shaImage)
    expect(index.objectsBySha.get(shaImage)?.memoryImageIds).toEqual(["engine"])

    const passive = validManifest()
    Object.assign(passive.wasm[0] ?? {}, {
      dataInit: "passive-once",
      initFlagAddr: 0x1_40_40,
    })
    expect(parseManifest(passive).wasm[0]?.initFlagAddr).toBe(0x1_40_40)

    const withTls = validManifest()
    Object.assign(withTls.wasm[0] ?? {}, {
      tls: {
        moduleId: 0,
        tpOffset: -32,
        tdata: "00130200",
        tdataSize: 4,
        tbssSize: 12,
        align: 4,
      },
    })
    expect(parseManifest(withTls).wasm[0]?.tls?.tpOffset).toBe(-32)
  })

  it("validates CP2 memory/data-init constraints", () => {
    const badRange = validManifest()
    Object.assign(badRange.wasm[0], { initialPages: 64, maxPages: 32 })
    expect(() => parseManifest(badRange)).toThrow(/initialPages exceeds maxPages/)

    const badMax = validManifest()
    Object.assign(badMax.wasm[0], { maxPages: 70_000 })
    expect(() => parseManifest(badMax)).toThrow(/maxPages must be/)

    const missingFlag = validManifest()
    Object.assign(missingFlag.wasm[0], { dataInit: "passive-once" })
    expect(() => parseManifest(missingFlag)).toThrow(/initFlagAddr/)

    const misaligned = validManifest()
    Object.assign(misaligned.wasm[0], { dataInit: "passive-once", initFlagAddr: 2 })
    expect(() => parseManifest(misaligned)).toThrow(/4-byte aligned/)

    const flagWrongMode = validManifest()
    Object.assign(flagWrongMode.wasm[0], { dataInit: "host-image-once", initFlagAddr: 16 })
    expect(() => parseManifest(flagWrongMode)).toThrow(/requires passive-once/)

    const imageWrongMode = validManifest()
    Object.assign(imageWrongMode.wasm[0], {
      dataInit: "active",
      memoryImage: { key: "wasm/a.mem", size: 8, sha256: "d".repeat(64), priority: "critical" },
    })
    expect(() => parseManifest(imageWrongMode)).toThrow(/memoryImage requires/)

    const conflictImage = validManifest()
    conflictImage.assets.push({
      logicalPath: "portal2/other.bin",
      key: "assets/other.bin",
      size: 999,
      sha256: "e".repeat(64),
      priority: "background",
    })
    Object.assign(conflictImage.wasm[0], {
      dataInit: "host-image-once",
      memoryImage: { key: "wasm/a.mem", size: 8, sha256: "e".repeat(64), priority: "critical" },
    })
    expect(() => parseManifest(conflictImage)).toThrow(/conflicting size/)

    const badTlsOffset = validManifest()
    Object.assign(badTlsOffset.wasm[0] ?? {}, {
      tls: { moduleId: 0, tpOffset: 4, tbssSize: 4, align: 16 },
    })
    expect(() => parseManifest(badTlsOffset)).toThrow(/tpOffset must be <= 0/)

    const badTlsAlign = validManifest()
    Object.assign(badTlsAlign.wasm[0] ?? {}, {
      tls: { moduleId: 0, tpOffset: -32, tbssSize: 4, align: 24 },
    })
    expect(() => parseManifest(badTlsAlign)).toThrow(/tls.align must be/)

    const badTlsSize = validManifest()
    Object.assign(badTlsSize.wasm[0] ?? {}, {
      tls: { moduleId: 0, tpOffset: -32, tdata: "00130200", tdataSize: 8, align: 16 },
    })
    expect(() => parseManifest(badTlsSize)).toThrow(/tdataSize does not match/)

    const nonContiguous = validManifest()
    nonContiguous.wasm.push({
      id: "other",
      key: "wasm/other.wasm",
      size: 10,
      sha256: "f".repeat(64),
      priority: "critical",
      abi: "wasm32",
      tls: { moduleId: 2, tpOffset: -32, tbssSize: 4, align: 16 },
    })
    expect(() => parseManifest(nonContiguous)).toThrow(/contiguous 0/)

    const duplicateTls = validManifest()
    Object.assign(duplicateTls.wasm[0] ?? {}, {
      tls: { moduleId: 0, tpOffset: -32, tbssSize: 4, align: 16 },
    })
    duplicateTls.wasm.push({
      id: "other",
      key: "wasm/other.wasm",
      size: 10,
      sha256: "f".repeat(64),
      priority: "critical",
      abi: "wasm32",
      tls: { moduleId: 0, tpOffset: -32, tbssSize: 4, align: 16 },
    })
    expect(() => parseManifest(duplicateTls)).toThrow(/duplicate TLS moduleId/)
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
