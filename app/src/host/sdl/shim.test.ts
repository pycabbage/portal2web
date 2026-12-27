import { describe, expect, it } from "vitest"
import { WasmMemory, allocCString, createBumpAllocator } from "./memory.ts"
import {
  AudioRing,
  SDL_EVENT_BYTES,
  SDL_SAB,
  SdlSharedState,
  createSdlSharedBuffer,
  makeWindowEvent,
} from "./sab.ts"
import { SdlShim } from "./shim.ts"

function num(v: number | void): number {
  return typeof v === "number" ? v : 0
}

describe("SDL2 SAB and shim", () => {
  it("pins SAB rings and all 83 SDL symbols", () => {
    expect([
      SDL_SAB.eventOff,
      SDL_SAB.audioDataOff,
      SDL_SAB.totalBytes,
    ]).toEqual([128, 8768, 74_304])
    const memory = new WasmMemory(new WebAssembly.Memory({ initial: 2 }))
    const shared = new SdlSharedState(createSdlSharedBuffer())
    const alloc = createBumpAllocator(memory, 4096, 96 * 1024)
    const ev = makeWindowEvent(1, 3)
    expect([shared.pushEvent(ev), shared.popEvent() !== null]).toEqual([
      true,
      true,
    ])
    const ring = new AudioRing(shared)
    ring.configure(4, 48_000, 2)
    expect([
      ring.write(new Uint8Array(16).fill(1)),
      ring.read(new Uint8Array(16)),
    ]).toEqual([16, 16])

    const rumble: Array<Array<number>> = []
    const shim = new SdlShim({
      memory,
      shared,
      allocator: alloc,
      invokeAudioCallback: (_c, _u, p, len) =>
        memory.writeBytes(p, new Uint8Array(len).fill(7)),
      onRumble: (id, s, ms) => rumble.push([id, s, ms]),
    })
    const imp = shim.imports
    function str(s: string): number {
      return allocCString(memory, alloc, s)
    }
    expect(Object.keys(imp)).toHaveLength(83)
    expect([imp.SDL_Init(0x20), imp.SDL_InitSubSystem(0x10)]).toEqual([0, 0])
    imp.SDL_QuitSubSystem(0x20)
    expect(imp.SDL_WasInit(0)).toBe(0x10)
    const win = num(imp.SDL_CreateWindow(str("P2"), 0, 0, 1280, 720, 8))
    const [wp, hp, cp, evPtr, des] = [4, 4, 4, SDL_EVENT_BYTES, 24].map((n) =>
      alloc.alloc(n)
    )
    imp.SDL_SetWindowSize(win, 800, 600)
    imp.SDL_GetWindowSize(win, wp, hp)
    memory.writeBytes(evPtr, ev)
    expect([
      memory.i32(wp),
      memory.i32(hp),
      imp.SDL_Vulkan_GetInstanceExtensions(win, cp, 0),
      imp.SDL_Vulkan_CreateSurface(win, 1, alloc.alloc(4)),
      imp.SDL_PushEvent(evPtr),
      imp.SDL_PollEvent(evPtr),
      imp.SDL_SetClipboardText(str("hi")),
    ]).toEqual([800, 600, 1, 1, 1, 1, 0])
    expect(memory.readCString(num(imp.SDL_GetClipboardText()))).toBe("hi")
    memory.view.setInt32(des, 48_000, true)
    memory.view.setUint16(des + 4, 0x80_10, true)
    memory.view.setUint8(des + 6, 2)
    memory.view.setUint16(des + 8, 512, true)
    memory.view.setUint32(des + 16, 0x2c_8e_40, true)
    const dev = num(imp.SDL_OpenAudioDevice(0, 0, des, 0, 0))
    imp.SDL_PauseAudioDevice(dev, 0)
    expect(shim.pumpAudio()).toBe(2048)
    shared.writeGamepadSlot(0, {
      connected: true,
      instanceId: 12,
      buttonMask: 1,
      axes: [0],
      guid: new Uint8Array(16),
      name: "Pad",
    })
    const hap = num(
      imp.SDL_HapticOpenFromJoystick(num(imp.SDL_JoystickOpen(0)))
    )
    expect(imp.SDL_HapticRumblePlay(hap, 0.5, 250)).toBe(0)
    expect(rumble).toEqual([[12, 0.5, 250]])
  })
})
