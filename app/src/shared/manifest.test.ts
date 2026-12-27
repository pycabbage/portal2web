import { describe, expect, it } from "vitest"
import {
  buildManifestIndex,
  normalizeLogicalPath,
  parseManifest,
} from "./manifest"

function sha(c: string): string {
  return c.repeat(64)
}

function base(wasmExtra: object = {}) {
  return {
    schemaVersion: 1,
    release: "test",
    wasm: [
      {
        id: "engine",
        key: "wasm/engine.wasm",
        size: 10,
        sha256: sha("a"),
        priority: "critical",
        abi: "wasm32",
        ...wasmExtra,
      },
    ],
    assets: [
      {
        logicalPath: "portal2/maps/intro.bsp",
        key: "assets/maps/intro.bsp",
        size: 100,
        sha256: sha("b"),
        priority: "background",
      },
    ],
  }
}

describe("manifest", () => {
  it("normalizes paths, parses valid manifests and indexes objects", () => {
    expect(normalizeLogicalPath(String.raw`C:\Portal2\maps\a.bsp`)).toBe(
      "portal2/maps/a.bsp"
    )
    expect(normalizeLogicalPath("/Portal2//maps/./a.bsp")).toBe(
      "portal2/maps/a.bsp"
    )
    const imgSha = sha("c")
    const parsed = parseManifest(
      base({
        role: "lifted",
        initialPages: 32,
        maxPages: 128,
        dataInit: "host-image-once",
        memoryImage: {
          key: "wasm/engine.mem",
          size: 64,
          sha256: imgSha,
          priority: "critical",
          offset: 0,
        },
        tls: {
          moduleId: 0,
          tpOffset: -32,
          tdata: "00130200",
          tdataSize: 4,
          tbssSize: 12,
          align: 4,
        },
      })
    )
    const idx = buildManifestIndex(parsed)
    expect(idx.criticalShas).toEqual([sha("a"), imgSha])
    expect(idx.backgroundShas).toEqual([sha("b")])
    expect(idx.objectsBySha.get(imgSha)?.memoryImageIds).toEqual(["engine"])
    expect(
      parseManifest(base({ dataInit: "passive-once", initFlagAddr: 0x1_00 }))
        .wasm[0]?.initFlagAddr
    ).toBe(0x1_00)
  })

  it("rejects invalid constraints and malicious entries", () => {
    const cases: ReadonlyArray<readonly [object, RegExp]> = [
      [{ initialPages: 64, maxPages: 32 }, /initialPages exceeds maxPages/],
      [{ maxPages: 70_000 }, /maxPages must be/],
      [{ dataInit: "passive-once" }, /initFlagAddr/],
      [{ dataInit: "passive-once", initFlagAddr: 2 }, /4-byte aligned/],
      [{ dataInit: "host-image-once", initFlagAddr: 16 }, /passive-once/],
      [
        {
          dataInit: "active",
          memoryImage: {
            key: "wasm/a.mem",
            size: 8,
            sha256: sha("d"),
            priority: "critical",
          },
        },
        /memoryImage requires/,
      ],
      [{ tls: { moduleId: 0, tpOffset: 4 } }, /tpOffset must be <= 0/],
      [{ tls: { moduleId: 0, tpOffset: -32, align: 24 } }, /tls.align/],
      [
        { tls: { moduleId: 0, tpOffset: -32, tdata: "0013", tdataSize: 8 } },
        /tdataSize/,
      ],
      [{ tls: { moduleId: 2, tpOffset: -32 } }, /contiguous 0/],
    ]
    for (const [patch, re] of cases) {
      expect(() => parseManifest(base(patch))).toThrow(re)
    }

    const dup = base()
    dup.assets.push({
      ...dup.assets[0],
      logicalPath: "PORTAL2/maps/INTRO.BSP",
    })
    expect(() => parseManifest(dup)).toThrow(/duplicate logicalPath/)

    const bad = base()
    bad.assets[0].logicalPath = "../secret.txt"
    expect(() => parseManifest(bad)).toThrow()
  })
})
