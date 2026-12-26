import { describe, expect, it } from "vitest"
import { Sha256 } from "./sha256"

describe("Sha256", () => {
  it("matches standard vectors", () => {
    expect(new Sha256().update(new TextEncoder().encode("")).digestHex()).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    )
    expect(new Sha256().update(new TextEncoder().encode("abc")).digestHex()).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    )
    expect(
      new Sha256()
        .update(
          new TextEncoder().encode("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")
        )
        .digestHex()
    ).toBe("248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1")
  })

  it("supports incremental updates and non-mutating digests", () => {
    const bytes = new TextEncoder().encode("The quick brown fox jumps over the lazy dog")
    const whole = new Sha256().update(bytes)
    const digest = whole.digestHex()
    expect(digest).toBe("d7a8fbb307d7809469ca9abcb0082e4f8d5651e46d3cdb762d02d0bf37c9e592")
    expect(whole.digestHex()).toBe(digest)
    const chunked = new Sha256()
    for (let i = 0; i < bytes.length; i += 7) {
      chunked.update(bytes.subarray(i, i + 7))
    }
    expect(chunked.digestHex()).toBe(digest)
  })
})
