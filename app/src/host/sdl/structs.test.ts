import { describe, expect, it } from "vitest"
import {
  SDL_AUDIO_SPEC_BYTES,
  SDL_DISPLAY_MODE_BYTES,
  SDL_EVENT_BYTES,
  SDL_EVENT_KEY_SYM_OFFSET,
  SDL_EVENT_WINDOW_EVENT_OFFSET,
  SDL_EVENT_WINDOW_ID_OFFSET,
  SDL_JOYSTICK_GUID_BYTES,
  SDL_KEYDOWN,
  SDL_MOUSEBUTTONDOWN,
  SDL_PIXELFORMAT_RGB888,
  SDL_RECT_BYTES,
  SDL_WINDOWEVENT,
  SDL_WINDOWEVENT_EXPOSED,
  eventKeySym,
  eventMouseX,
  eventMouseY,
  eventType,
  eventWindowEvent,
  eventWindowID,
  makeKeyboardEvent,
  makeMouseButtonEvent,
  makeMouseWheelEvent,
  makeMouseMotionEvent,
  makeTextInputEvent,
  makeWindowEvent,
  readAudioSpec,
  readDisplayMode,
  readRect,
  writeAudioSpec,
  writeDisplayMode,
  writeRect,
} from "./structs.ts"
import { decodeBmp, SYSTEM_CURSOR_CSS } from "./image.ts"

describe("SDL2 2.32.10 i386 struct layouts", () => {
  it("pins sizes", () => {
    expect(SDL_EVENT_BYTES).toBe(56)
    expect(SDL_AUDIO_SPEC_BYTES).toBe(24)
    expect(SDL_DISPLAY_MODE_BYTES).toBe(20)
    expect(SDL_RECT_BYTES).toBe(16)
    expect(SDL_JOYSTICK_GUID_BYTES).toBe(16)
  })

  it("encodes SDL_Event fields at engine-observed offsets", () => {
    const windowEvent = makeWindowEvent({
      windowID: 0x12_34,
      event: SDL_WINDOWEVENT_EXPOSED,
      timestamp: 77,
    })
    expect(windowEvent.byteLength).toBe(56)
    expect(eventType(windowEvent)).toBe(SDL_WINDOWEVENT)
    expect(eventWindowID(windowEvent)).toBe(0x12_34)
    expect(eventWindowEvent(windowEvent)).toBe(SDL_WINDOWEVENT_EXPOSED)
    expect(SDL_EVENT_WINDOW_ID_OFFSET).toBe(0x08)
    expect(SDL_EVENT_WINDOW_EVENT_OFFSET).toBe(0x0c)

    const key = makeKeyboardEvent({
      type: SDL_KEYDOWN,
      windowID: 1,
      scancode: 4,
      sym: 0x61,
      mod: 0x01_00,
    })
    expect(SDL_EVENT_KEY_SYM_OFFSET).toBe(0x14)
    expect(eventKeySym(key)).toBe(0x61)
    expect(new DataView(key.buffer).getInt32(0x14, true)).toBe(0x61)

    const motion = makeMouseMotionEvent({ x: 10, y: 20, xrel: 1, yrel: -2 })
    expect(eventMouseX(motion)).toBe(10)
    expect(eventMouseY(motion)).toBe(20)
    const button = makeMouseButtonEvent({
      type: SDL_MOUSEBUTTONDOWN,
      button: 1,
      state: 1,
      x: 3,
      y: 4,
    })
    expect(eventType(button)).toBe(SDL_MOUSEBUTTONDOWN)
    expect(eventMouseX(button)).toBe(3)
    expect(eventMouseY(button)).toBe(4)
    const wheel = makeMouseWheelEvent({ y: -1, preciseY: -1.5 })
    expect(eventType(wheel)).toBe(0x4_03)
    expect(makeTextInputEvent({ text: "ab" }).byteLength).toBe(56)
  })

  it("reads and writes SDL_AudioSpec / DisplayMode / Rect", () => {
    const buffer = new ArrayBuffer(64)
    const view = new DataView(buffer)
    writeAudioSpec(view, 0, {
      freq: 48_000,
      format: 0x80_10,
      channels: 2,
      silence: 0,
      samples: 1024,
      padding: 0,
      size: 4096,
      callback: 0x12_34,
      userdata: 0x56_78,
    })
    const spec = readAudioSpec(view)
    expect(spec.freq).toBe(48_000)
    expect(spec.format).toBe(0x80_10)
    expect(spec.callback).toBe(0x12_34)
    expect(spec.userdata).toBe(0x56_78)
    expect(new DataView(buffer).getUint32(16, true)).toBe(0x12_34)

    writeDisplayMode(view, 24, {
      format: SDL_PIXELFORMAT_RGB888,
      w: 1280,
      h: 720,
      refreshRate: 60,
      driverData: 0,
    })
    const mode = readDisplayMode(view, 24)
    expect(mode).toEqual({
      format: SDL_PIXELFORMAT_RGB888,
      w: 1280,
      h: 720,
      refreshRate: 60,
      driverData: 0,
    })

    writeRect(view, 48, { x: -2, y: 3, w: 100, h: 200 })
    expect(readRect(view, 48)).toEqual({ x: -2, y: 3, w: 100, h: 200 })
  })

  it("decodes 24-bit BMP and maps 12 system cursors", () => {
    const bmp = new Uint8Array(58)
    const view = new DataView(bmp.buffer)
    bmp[0] = 0x42
    bmp[1] = 0x4d
    view.setUint32(10, 54, true)
    view.setUint32(14, 40, true)
    view.setInt32(18, 1, true)
    view.setInt32(22, 1, true)
    view.setUint16(26, 1, true)
    view.setUint16(28, 24, true)
    bmp.set([10, 20, 30], 54)
    const surface = decodeBmp(bmp)
    expect(surface).not.toBeNull()
    expect(surface?.width).toBe(1)
    expect([...(surface?.pixels ?? [])]).toEqual([30, 20, 10, 255])
    expect(SYSTEM_CURSOR_CSS).toHaveLength(12)
    expect(SYSTEM_CURSOR_CSS[0]).toBe("default")
    expect(SYSTEM_CURSOR_CSS[11]).toBe("pointer")
  })
})
