import { describe, expect, it } from "vitest"
import {
  SDL_SAB_AUDIO_DATA_OFFSET,
  SDL_SAB_BYTES,
  SDL_SAB_CLIPBOARD_TEXT_BYTES,
  SDL_EVENT_CAPACITY,
  SDL_SAB_EVENT_RING_OFFSET,
  SDL_SAB_GAMEPAD_OFFSET,
  SDL_SAB_INPUT_OFFSET,
  SdlSharedState,
  createSdlSharedBuffer,
} from "./sab.ts"
import { AudioRing } from "./audio.ts"
import { makeWindowEvent, eventWindowID } from "./structs.ts"

describe("SDL shared memory layout", () => {
  it("has stable non-overlapping offsets", () => {
    expect(SDL_SAB_EVENT_RING_OFFSET).toBe(128)
    expect(SDL_SAB_INPUT_OFFSET).toBe(3712)
    expect(SDL_SAB_GAMEPAD_OFFSET).toBe(8032)
    expect(SDL_SAB_AUDIO_DATA_OFFSET).toBe(8768)
    expect(SDL_SAB_BYTES).toBe(74_304)
    expect(SDL_EVENT_CAPACITY * 56).toBe(3584)
    expect(SDL_SAB_CLIPBOARD_TEXT_BYTES).toBe(4096)
  })

  it("exchanges events through the SAB ring", () => {
    const shared = new SdlSharedState(createSdlSharedBuffer())
    const event = makeWindowEvent({ windowID: 42, event: 3 })
    expect(shared.pushEvent(event)).toBe(true)
    const popped = shared.popEvent()
    expect(popped?.byteLength).toBe(56)
    if (!popped) {
      throw new Error("expected event")
    }
    expect(eventWindowID(popped)).toBe(42)
    expect(shared.popEvent()).toBeNull()
    for (let index = 0; index < SDL_EVENT_CAPACITY; index += 1) {
      expect(shared.pushEvent(event)).toBe(true)
    }
    expect(shared.pushEvent(event)).toBe(false)
    for (let index = 0; index < SDL_EVENT_CAPACITY; index += 1) {
      expect(shared.popEvent()).not.toBeNull()
    }
    expect(shared.pushEvent(event)).toBe(true)
  })

  it("round-trips input/display/clipboard/gamepad state", () => {
    const shared = new SdlSharedState(createSdlSharedBuffer())
    shared.publishInputState({ mouseX: 12, mouseY: 34, buttons: 5, mod: 0x1_00 })
    expect(shared.readInputState()).toMatchObject({
      mouseX: 12,
      mouseY: 34,
      buttons: 5,
      mod: 0x1_00,
    })
    shared.publishDisplay({ width: 1920, height: 1080, refreshRate: 144 })
    expect(shared.readDisplayState()).toMatchObject({
      width: 1920,
      height: 1080,
      refreshRate: 144,
      count: 1,
    })
    shared.publishClipboard("clip ✓")
    expect(shared.readClipboardMirror()).toBe("clip ✓")
    const guid = new Uint8Array(16).fill(0xab)
    shared.writeGamepadSlot(0, {
      connected: true,
      instanceId: 7,
      buttonMask: 0x10_01,
      axes: [-32_768, 0, 32_767],
      guid,
      name: "Test Pad",
    })
    shared.notifyGamepadHotplug()
    const slot = shared.readGamepadSlot(0)
    expect(slot).toMatchObject({
      connected: true,
      instanceId: 7,
      buttonMask: 0x10_01,
      axes: [-32_768, 0, 32_767],
      name: "Test Pad",
    })
    expect([...(slot?.guid ?? [])]).toEqual([...guid])
    expect(shared.readGamepadSlots().filter((item) => item.connected)).toHaveLength(1)
    shared.writeGamepadSlot(0, {
      connected: false,
      instanceId: 0,
      buttonMask: 0,
      axes: [],
      guid: new Uint8Array(16),
      name: "",
    })
    expect(shared.readGamepadSlots().filter((item) => item.connected)).toHaveLength(0)
  })

  it("writes/reads PCM frames through the audio ring with wraparound", () => {
    const shared = new SdlSharedState(createSdlSharedBuffer())
    const ring = new AudioRing(shared)
    ring.configure(4, 48_000, 2)
    expect(ring.capacity).toBe(65_536)
    const chunk = new Uint8Array(ring.capacity - 8).fill(1)
    expect(ring.write(chunk)).toBe(ring.capacity - 8)
    expect(ring.availableToWrite()).toBe(8)
    expect(ring.write(new Uint8Array(12).fill(2))).toBe(8)
    expect(ring.write(new Uint8Array(4).fill(3))).toBe(0)
    const out = new Uint8Array(ring.capacity)
    expect(ring.read(out)).toBe(ring.capacity)
    expect(out[0]).toBe(1)
    expect(out[ring.capacity - 1]).toBe(2)
    ring.setPaused(false)
    ring.setPlaying(true)
    expect(ring.isPaused()).toBe(false)
    expect(ring.write(new Uint8Array([9, 8, 7, 6]))).toBe(4)
    const small = new Uint8Array(4)
    expect(ring.read(small)).toBe(4)
    expect([...small]).toEqual([9, 8, 7, 6])
  })
})
