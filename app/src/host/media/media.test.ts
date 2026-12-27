import { describe, expect, it } from "vitest"
import {
  sdlKeyFromCode,
  sdlModFromEvent,
  SDL_KMOD_LCTRL,
  SDL_KMOD_LSHIFT,
} from "../sdl/keys.ts"
import { AudioRing, SdlSharedState, createSdlSharedBuffer } from "../sdl/sab.ts"
import { mixPcmToFloat } from "./audio-output.ts"
import { resolveVideoUrl, webmPathForBik } from "./broker.ts"

describe("host media bridge", () => {
  it("maps keys, mixes PCM and adapts video/gamepad data", () => {
    expect([
      sdlKeyFromCode("KeyW").sym,
      sdlModFromEvent({ code: "KeyA", shiftKey: true, ctrlKey: true }),
    ]).toEqual([119, SDL_KMOD_LSHIFT | SDL_KMOD_LCTRL])
    const shared = new SdlSharedState(createSdlSharedBuffer())
    const ring = new AudioRing(shared)
    ring.configure(4, 48_000, 2)
    ring.setFlags(true, false)
    const pcm = new Int16Array([0, 16_384, -16_384, 32_767])
    ring.write(new Uint8Array(pcm.buffer))
    const channels = [new Float32Array(4), new Float32Array(4)]
    expect(
      mixPcmToFloat(shared.audioControl, shared.audioData, channels, 4)
    ).toBe(2)
    expect([
      channels[0]?.[1],
      channels[1]?.[0],
      webmPathForBik("a.bik"),
      resolveVideoUrl("/a.bik", "https://cdn/"),
    ]).toEqual([-0.5, 0.5, "a.webm", "https://cdn/a.webm"])
  })
})
