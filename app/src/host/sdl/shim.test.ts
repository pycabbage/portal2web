import { describe, expect, it } from "vitest"
import { WasmMemory, createBumpAllocator } from "./memory.ts"
import {
  AudioRing,
  SdlSharedState,
  createSdlSharedBuffer,
  makeWindowEvent,
} from "./sab.ts"
import { SdlShim } from "./shim.ts"

describe("SDL shared bridge", () => {
  it("exchanges events/audio and exposes SDL imports", () => {
    const shared = new SdlSharedState(createSdlSharedBuffer())
    const event = makeWindowEvent(1, 3)
    expect([shared.pushEvent(event), shared.popEvent() !== null]).toEqual([
      true,
      true,
    ])
    const ring = new AudioRing(shared)
    ring.configure(4, 48_000, 2)
    expect([
      ring.write(new Uint8Array(8)),
      ring.read(new Uint8Array(8)),
    ]).toEqual([8, 8])
    const memory = new WasmMemory(new WebAssembly.Memory({ initial: 2 }))
    const imports = new SdlShim({
      memory,
      shared,
      allocator: createBumpAllocator(memory, 4096, 96 * 1024),
    }).imports
    expect([Object.keys(imports).length, imports.SDL_Init(0x20)]).toEqual([
      83, 0,
    ])
  })
})
