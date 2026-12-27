import { describe, expect, it } from "vitest"
import {
  SDL_KMOD_LCTRL,
  SDL_KMOD_LSHIFT,
  sdlKeyFromCode,
  sdlModFromEvent,
} from "../sdl/keys.ts"
import {
  AudioRing,
  SDL_AUDIO_S16LSB,
  SdlSharedState,
  createSdlSharedBuffer,
} from "../sdl/sab.ts"
import { mixPcmToFloat } from "./audio-output.ts"
import { gamepadToSnapshot, resolveVideoUrl, webmPathForBik } from "./broker.ts"

describe("host media & SDL bridge", () => {
  it("maps keys, mixes SAB PCM, resolves BIK/WebM and gamepads", () => {
    expect([
      sdlKeyFromCode("KeyW"),
      sdlKeyFromCode("ArrowUp"),
      sdlModFromEvent({ code: "KeyA", shiftKey: true, ctrlKey: true }),
    ]).toEqual([
      { scancode: 26, sym: 119 },
      { scancode: 82, sym: 1_073_741_906 },
      SDL_KMOD_LSHIFT | SDL_KMOD_LCTRL,
    ])
    const shared = new SdlSharedState(createSdlSharedBuffer())
    const ring = new AudioRing(shared)
    ring.configure(4, 48_000, 2)
    ring.setFlags(true, false)
    const pcm = new Int16Array([0, 16_384, -16_384, 32_767])
    expect(ring.write(new Uint8Array(pcm.buffer))).toBe(8)
    const [l, r] = [new Float32Array(4), new Float32Array(4)]
    expect(
      mixPcmToFloat(shared.audioControl, shared.audioData, [l, r], 4)
    ).toBe(2)
    expect([l[0], l[1], r[0], SDL_AUDIO_S16LSB]).toEqual([
      0, -0.5, 0.5, 0x80_10,
    ])
    expect([
      webmPathForBik("a.bik"),
      resolveVideoUrl("/m/a.bik", "https://cdn/x/"),
    ]).toEqual(["a.webm", "https://cdn/x/m/a.webm"])
    const snap = gamepadToSnapshot(
      {
        id: "Pad",
        axes: [0, -1],
        buttons: [{ pressed: true, value: 1 }],
      },
      0
    )
    expect(snap).toMatchObject({
      connected: true,
      instanceId: 1,
      buttonMask: 1,
    })
  })
})
