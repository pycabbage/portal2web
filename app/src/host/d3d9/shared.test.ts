import { describe, expect, it } from "vitest"
import {
  D3D9SharedState,
  D3D9_SHARED_HDR_MAGIC,
  D3D9_SHARED_MAGIC,
  createD3D9SharedBuffer,
} from "./shared.ts"

describe("D3D9 shared state", () => {
  it("validates handles and reclaims the final release", () => {
    const state = new D3D9SharedState(createD3D9SharedBuffer())
    expect(state.header[D3D9_SHARED_HDR_MAGIC] >>> 0).toBe(D3D9_SHARED_MAGIC)
    const id = state.allocHandle()
    state.initHandle(id, { interfaceName: "IDirect3DTexture9", wasmPtr: 12 })
    expect([
      state.readHandle(id)?.wasmPtr,
      state.addRefHandle(id),
      state.releaseHandle(id),
      state.releaseHandle(id),
      state.readHandle(id),
    ]).toEqual([12, 2, 1, 0, null])
  })
})
