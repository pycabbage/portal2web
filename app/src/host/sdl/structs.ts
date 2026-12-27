import type { WasmMemory } from "./memory.ts"

export const SDL_EVENT_BYTES = 56
export const SDL_AUDIO_SPEC_BYTES = 24
export const SDL_DISPLAY_MODE_BYTES = 20
export const SDL_RECT_BYTES = 16
export const SDL_JOYSTICK_GUID_BYTES = 16

/** SDL2 2.32.10 i386 offsets (pinned). */
export const SDL_EVENT_TYPE_OFFSET = 0x00
export const SDL_EVENT_WINDOW_ID_OFFSET = 0x08
export const SDL_EVENT_WINDOW_EVENT_OFFSET = 0x0c
export const SDL_EVENT_KEY_SYM_OFFSET = 0x14
export const SDL_EVENT_KEY_SCANCODE_OFFSET = 0x10
export const SDL_EVENT_KEY_MOD_OFFSET = 0x18
export const SDL_EVENT_TEXT_OFFSET = 0x0c
export const SDL_EVENT_MOUSE_X_OFFSET = 0x14
export const SDL_EVENT_MOUSE_Y_OFFSET = 0x18

export const SDL_QUIT = 0x1_00
export const SDL_WINDOWEVENT = 0x2_00
export const SDL_KEYDOWN = 0x3_00
export const SDL_KEYUP = 0x3_01
export const SDL_TEXTINPUT = 0x3_03
export const SDL_MOUSEMOTION = 0x4_00
export const SDL_MOUSEBUTTONDOWN = 0x4_01
export const SDL_MOUSEBUTTONUP = 0x4_02
export const SDL_MOUSEWHEEL = 0x4_03

export const SDL_WINDOWEVENT_EXPOSED = 3

export const SDL_BUTTON_LMASK = 1
export const SDL_BUTTON_MMASK = 2
export const SDL_BUTTON_RMASK = 4

export const SDL_PIXELFORMAT_RGB888 = 0x16_16_18_04

export interface SdlAudioSpec {
  readonly freq: number
  readonly format: number
  readonly channels: number
  readonly silence: number
  readonly samples: number
  readonly padding: number
  readonly size: number
  readonly callback: number
  readonly userdata: number
}

export interface SdlDisplayMode {
  readonly format: number
  readonly w: number
  readonly h: number
  readonly refreshRate: number
  readonly driverData: number
}

export interface SdlRect {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

export type EventTarget = Uint8Array | DataView

function viewOf(target: EventTarget, offset = 0): DataView {
  return new DataView(target.buffer, target.byteOffset + offset, target.byteLength - offset)
}

function bytesOf(target: EventTarget, offset = 0, length?: number): Uint8Array {
  return new Uint8Array(
    target.buffer,
    target.byteOffset + offset,
    length ?? target.byteLength - offset
  )
}

export function encodeEvent(target: EventTarget, offset: number, event: Uint8Array): void {
  if (event.byteLength !== SDL_EVENT_BYTES) {
    throw new RangeError("SDL_Event must be 56 bytes")
  }
  bytesOf(target, offset, SDL_EVENT_BYTES).set(event)
}

export function readEventBytes(memory: WasmMemory, ptr: number): Uint8Array {
  return memory.readBytes(ptr, SDL_EVENT_BYTES)
}

export function writeEventBytes(memory: WasmMemory, ptr: number, event: Uint8Array): void {
  memory.writeBytes(ptr, event)
}

export function eventType(event: EventTarget, offset = 0): number {
  return viewOf(event, offset).getUint32(SDL_EVENT_TYPE_OFFSET, true)
}

export function eventWindowID(event: EventTarget, offset = 0): number {
  return viewOf(event, offset).getUint32(SDL_EVENT_WINDOW_ID_OFFSET, true)
}

export function eventWindowEvent(event: EventTarget, offset = 0): number {
  return viewOf(event, offset).getUint8(SDL_EVENT_WINDOW_EVENT_OFFSET)
}

export function eventKeySym(event: EventTarget, offset = 0): number {
  return viewOf(event, offset).getInt32(SDL_EVENT_KEY_SYM_OFFSET, true)
}

export function eventKeyScancode(event: EventTarget, offset = 0): number {
  return viewOf(event, offset).getInt32(SDL_EVENT_KEY_SCANCODE_OFFSET, true)
}

export function eventKeyMod(event: EventTarget, offset = 0): number {
  return viewOf(event, offset).getUint16(SDL_EVENT_KEY_MOD_OFFSET, true)
}

export function eventMouseX(event: EventTarget, offset = 0): number {
  return viewOf(event, offset).getInt32(SDL_EVENT_MOUSE_X_OFFSET, true)
}

export function eventMouseY(event: EventTarget, offset = 0): number {
  return viewOf(event, offset).getInt32(SDL_EVENT_MOUSE_Y_OFFSET, true)
}

export function eventText(event: EventTarget, offset = 0): string {
  const bytes = bytesOf(event, offset + SDL_EVENT_TEXT_OFFSET, 32)
  let end = 0
  while (end < bytes.length && bytes[end] !== 0) {
    end += 1
  }
  return new TextDecoder().decode(bytes.subarray(0, end))
}

function makeEvent(type: number, timestamp: number): Uint8Array {
  const event = new Uint8Array(SDL_EVENT_BYTES)
  const view = new DataView(event.buffer)
  view.setUint32(0, type, true)
  view.setUint32(4, timestamp, true)
  return event
}

export function makeQuitEvent(timestamp: number): Uint8Array {
  return makeEvent(SDL_QUIT, timestamp)
}

export function makeWindowEvent(init: {
  readonly windowID: number
  readonly event: number
  readonly timestamp?: number
  readonly data1?: number
  readonly data2?: number
}): Uint8Array {
  const event = makeEvent(SDL_WINDOWEVENT, init.timestamp ?? 0)
  const view = new DataView(event.buffer)
  view.setUint32(8, init.windowID, true)
  view.setUint8(12, init.event)
  view.setInt32(16, init.data1 ?? 0, true)
  view.setInt32(20, init.data2 ?? 0, true)
  return event
}

export function makeKeyboardEvent(init: {
  readonly type: typeof SDL_KEYDOWN | typeof SDL_KEYUP
  readonly timestamp?: number
  readonly windowID?: number
  readonly state?: number
  readonly repeat?: number
  readonly scancode: number
  readonly sym: number
  readonly mod?: number
}): Uint8Array {
  const event = makeEvent(init.type, init.timestamp ?? 0)
  const view = new DataView(event.buffer)
  view.setUint32(8, init.windowID ?? 0, true)
  view.setUint8(12, init.state ?? (init.type === SDL_KEYDOWN ? 1 : 0))
  view.setUint8(13, init.repeat ?? 0)
  view.setInt32(16, init.scancode, true)
  view.setInt32(20, init.sym, true)
  view.setUint16(24, init.mod ?? 0, true)
  return event
}

export function makeTextInputEvent(init: {
  readonly windowID?: number
  readonly timestamp?: number
  readonly text: string
}): Uint8Array {
  const event = makeEvent(SDL_TEXTINPUT, init.timestamp ?? 0)
  const view = new DataView(event.buffer)
  view.setUint32(8, init.windowID ?? 0, true)
  const encoded = new TextEncoder().encode(init.text)
  const length = Math.min(encoded.length, 31)
  new Uint8Array(event.buffer, 12, 32).set(encoded.subarray(0, length))
  view.setUint8(12 + length, 0)
  return event
}

export function makeMouseMotionEvent(init: {
  readonly timestamp?: number
  readonly windowID?: number
  readonly which?: number
  readonly state?: number
  readonly x: number
  readonly y: number
  readonly xrel?: number
  readonly yrel?: number
}): Uint8Array {
  const event = makeEvent(SDL_MOUSEMOTION, init.timestamp ?? 0)
  const view = new DataView(event.buffer)
  view.setUint32(8, init.windowID ?? 0, true)
  view.setUint32(12, init.which ?? 0, true)
  view.setUint32(16, init.state ?? 0, true)
  view.setInt32(20, init.x, true)
  view.setInt32(24, init.y, true)
  view.setInt32(28, init.xrel ?? 0, true)
  view.setInt32(32, init.yrel ?? 0, true)
  return event
}

export function makeMouseButtonEvent(init: {
  readonly type: typeof SDL_MOUSEBUTTONDOWN | typeof SDL_MOUSEBUTTONUP
  readonly timestamp?: number
  readonly windowID?: number
  readonly which?: number
  readonly button: number
  readonly state: number
  readonly clicks?: number
  readonly x: number
  readonly y: number
}): Uint8Array {
  const event = makeEvent(init.type, init.timestamp ?? 0)
  const view = new DataView(event.buffer)
  view.setUint32(8, init.windowID ?? 0, true)
  view.setUint32(12, init.which ?? 0, true)
  view.setUint8(16, init.button)
  view.setUint8(17, init.state)
  view.setUint8(18, init.clicks ?? 1)
  view.setInt32(20, init.x, true)
  view.setInt32(24, init.y, true)
  return event
}

export function makeMouseWheelEvent(init: {
  readonly timestamp?: number
  readonly windowID?: number
  readonly which?: number
  readonly x?: number
  readonly y: number
  readonly direction?: number
  readonly preciseX?: number
  readonly preciseY?: number
}): Uint8Array {
  const event = makeEvent(SDL_MOUSEWHEEL, init.timestamp ?? 0)
  const view = new DataView(event.buffer)
  view.setUint32(8, init.windowID ?? 0, true)
  view.setUint32(12, init.which ?? 0, true)
  view.setInt32(16, init.x ?? 0, true)
  view.setInt32(20, init.y, true)
  view.setUint32(24, init.direction ?? 0, true)
  view.setFloat32(28, init.preciseX ?? init.x ?? 0, true)
  view.setFloat32(32, init.preciseY ?? init.y, true)
  return event
}

export function readAudioSpec(view: DataView, offset = 0): SdlAudioSpec {
  return {
    freq: view.getInt32(offset, true),
    format: view.getUint16(offset + 4, true),
    channels: view.getUint8(offset + 6),
    silence: view.getUint8(offset + 7),
    samples: view.getUint16(offset + 8, true),
    padding: view.getUint16(offset + 10, true),
    size: view.getUint32(offset + 12, true),
    callback: view.getUint32(offset + 16, true),
    userdata: view.getUint32(offset + 20, true),
  }
}

export function writeAudioSpec(view: DataView, offset: number, spec: SdlAudioSpec): void {
  view.setInt32(offset, spec.freq, true)
  view.setUint16(offset + 4, spec.format, true)
  view.setUint8(offset + 6, spec.channels)
  view.setUint8(offset + 7, spec.silence)
  view.setUint16(offset + 8, spec.samples, true)
  view.setUint16(offset + 10, spec.padding, true)
  view.setUint32(offset + 12, spec.size, true)
  view.setUint32(offset + 16, spec.callback, true)
  view.setUint32(offset + 20, spec.userdata, true)
}

export function readDisplayMode(view: DataView, offset = 0): SdlDisplayMode {
  return {
    format: view.getUint32(offset, true),
    w: view.getInt32(offset + 4, true),
    h: view.getInt32(offset + 8, true),
    refreshRate: view.getInt32(offset + 12, true),
    driverData: view.getUint32(offset + 16, true),
  }
}

export function writeDisplayMode(view: DataView, offset: number, mode: SdlDisplayMode): void {
  view.setUint32(offset, mode.format, true)
  view.setInt32(offset + 4, mode.w, true)
  view.setInt32(offset + 8, mode.h, true)
  view.setInt32(offset + 12, mode.refreshRate, true)
  view.setUint32(offset + 16, mode.driverData, true)
}

export function readRect(view: DataView, offset = 0): SdlRect {
  return {
    x: view.getInt32(offset, true),
    y: view.getInt32(offset + 4, true),
    w: view.getInt32(offset + 8, true),
    h: view.getInt32(offset + 12, true),
  }
}

export function writeRect(view: DataView, offset: number, rect: SdlRect): void {
  view.setInt32(offset, rect.x, true)
  view.setInt32(offset + 4, rect.y, true)
  view.setInt32(offset + 8, rect.w, true)
  view.setInt32(offset + 12, rect.h, true)
}

export function readGuid(view: DataView, offset = 0): Uint8Array {
  return new Uint8Array(view.buffer, view.byteOffset + offset, SDL_JOYSTICK_GUID_BYTES).slice()
}

export function writeGuid(view: DataView, offset: number, guid: Uint8Array): void {
  const target = new Uint8Array(view.buffer, view.byteOffset + offset, SDL_JOYSTICK_GUID_BYTES)
  target.fill(0)
  target.set(guid.subarray(0, SDL_JOYSTICK_GUID_BYTES))
}

export function writeRectToMemory(memory: WasmMemory, ptr: number, rect: SdlRect): void {
  writeRect(memory.view, ptr, rect)
}
