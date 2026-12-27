import { describe, expect, it } from "vitest"
import { Sha256 } from "./sha256"

const enc = new TextEncoder()

describe("Sha256", () => {
  it("matches standard vectors and incremental updates", () => {
    expect(new Sha256().update(enc.encode("")).digestHex()).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    )
    expect(new Sha256().update(enc.encode("abc")).digestHex()).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    )
    const bytes = enc.encode("The quick brown fox jumps over the lazy dog")
    const whole = new Sha256().update(bytes)
    const digest = whole.digestHex()
    expect(whole.digestHex()).toBe(digest)
    const chunked = new Sha256()
    for (let i = 0; i < bytes.length; i += 7) {
      chunked.update(bytes.subarray(i, i + 7))
    }
    expect(chunked.digestHex()).toBe(digest)
  })
})
