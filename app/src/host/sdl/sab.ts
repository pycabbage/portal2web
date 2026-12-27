import { decodeUtf8, encodeUtf8 } from "./memory.ts"
import { SDL_EVENT_BYTES, SDL_JOYSTICK_GUID_BYTES } from "./structs.ts"

export const SDL_SAB_MAGIC = 0x53_44_4c_32
export const SDL_SAB_VERSION = 1

const align16 = (value: number): number => (value + 15) & ~15
const align64 = (value: number): number => (value + 63) & ~63

export const SDL_SAB_HEADER_INTS = 32
export const SDL_SAB_HEADER_BYTES = align16(SDL_SAB_HEADER_INTS * 4)
export const SDL_EVENT_CAPACITY = 64
export const SDL_SAB_EVENT_RING_OFFSET = SDL_SAB_HEADER_BYTES
export const SDL_SAB_EVENT_RING_BYTES = SDL_EVENT_CAPACITY * SDL_EVENT_BYTES
export const SDL_SAB_INPUT_OFFSET = align16(SDL_SAB_EVENT_RING_OFFSET + SDL_SAB_EVENT_RING_BYTES)
export const SDL_SAB_INPUT_INTS = 32
export const SDL_SAB_INPUT_BYTES = SDL_SAB_INPUT_INTS * 4
export const SDL_SAB_DISPLAY_OFFSET = align16(SDL_SAB_INPUT_OFFSET + SDL_SAB_INPUT_BYTES)
export const SDL_SAB_DISPLAY_INTS = 16
export const SDL_SAB_DISPLAY_BYTES = SDL_SAB_DISPLAY_INTS * 4
export const SDL_SAB_CLIPBOARD_META_OFFSET = align16(SDL_SAB_DISPLAY_OFFSET + SDL_SAB_DISPLAY_BYTES)
export const SDL_SAB_CLIPBOARD_META_INTS = 8
export const SDL_SAB_CLIPBOARD_META_BYTES = SDL_SAB_CLIPBOARD_META_INTS * 4
export const SDL_SAB_CLIPBOARD_TEXT_OFFSET = align16(
  SDL_SAB_CLIPBOARD_META_OFFSET + SDL_SAB_CLIPBOARD_META_BYTES
)
export const SDL_SAB_CLIPBOARD_TEXT_BYTES = 4096
export const SDL_SAB_GAMEPAD_OFFSET = align16(
  SDL_SAB_CLIPBOARD_TEXT_OFFSET + SDL_SAB_CLIPBOARD_TEXT_BYTES
)
export const SDL_SAB_GAMEPAD_MAX = 4
export const SDL_SAB_GAMEPAD_HEADER_INTS = 8
export const SDL_SAB_GAMEPAD_HEADER_BYTES = SDL_SAB_GAMEPAD_HEADER_INTS * 4
export const SDL_SAB_GAMEPAD_SLOT_BYTES = 160
export const SDL_SAB_GAMEPAD_GUID_OFFSET = 48
export const SDL_SAB_GAMEPAD_NAME_OFFSET = 64
export const SDL_SAB_GAMEPAD_NAME_BYTES = 96
export const SDL_SAB_AUDIO_CONTROL_OFFSET = align16(
  SDL_SAB_GAMEPAD_OFFSET +
    SDL_SAB_GAMEPAD_HEADER_BYTES +
    SDL_SAB_GAMEPAD_MAX * SDL_SAB_GAMEPAD_SLOT_BYTES
)
export const SDL_SAB_AUDIO_CONTROL_INTS = 8
export const SDL_SAB_AUDIO_CONTROL_BYTES = SDL_SAB_AUDIO_CONTROL_INTS * 4
export const SDL_SAB_AUDIO_DATA_OFFSET = align64(
  SDL_SAB_AUDIO_CONTROL_OFFSET + SDL_SAB_AUDIO_CONTROL_BYTES
)
export const SDL_SAB_AUDIO_DATA_BYTES = 65_536
export const SDL_SAB_BYTES = SDL_SAB_AUDIO_DATA_OFFSET + SDL_SAB_AUDIO_DATA_BYTES

export const SDL_HDR_MAGIC = 0
export const SDL_HDR_VERSION = 1
export const SDL_HDR_EVENT_HEAD = 2
export const SDL_HDR_EVENT_TAIL = 3
export const SDL_HDR_EVENT_DROPPED = 4
export const SDL_HDR_CONTROL_SEQ = 5

export const SDL_INPUT_MOUSE_X = 0
export const SDL_INPUT_MOUSE_Y = 1
export const SDL_INPUT_REL_X = 2
export const SDL_INPUT_REL_Y = 3
export const SDL_INPUT_BUTTONS = 4
export const SDL_INPUT_WHEEL_X = 5
export const SDL_INPUT_WHEEL_Y = 6
export const SDL_INPUT_MOD = 7
export const SDL_INPUT_FLAGS = 8
export const SDL_INPUT_SEQ = 11

export const SDL_INPUT_FLAG_RELATIVE_MOUSE = 1
export const SDL_INPUT_FLAG_CURSOR_VISIBLE = 2
export const SDL_INPUT_FLAG_FOCUSED = 4
export const SDL_INPUT_FLAG_POINTER_LOCKED = 8

export const SDL_DISPLAY_WIDTH = 0
export const SDL_DISPLAY_HEIGHT = 1
export const SDL_DISPLAY_DPR_MILLI = 2
export const SDL_DISPLAY_REFRESH = 3
export const SDL_DISPLAY_COUNT = 4
export const SDL_DISPLAY_X = 5
export const SDL_DISPLAY_Y = 6
export const SDL_DISPLAY_SEQ = 7

export const SDL_CLIPBOARD_LENGTH = 0
export const SDL_CLIPBOARD_SEQ = 1

export const SDL_GAMEPAD_COUNT = 0
export const SDL_GAMEPAD_SEQ = 1
export const SDL_GAMEPAD_CONNECTED_MASK = 2
export const SDL_GAMEPAD_HOTPLUG_COUNTER = 3

export const SDL_AUDIO_WRITE = 0
export const SDL_AUDIO_READ = 1
export const SDL_AUDIO_FRAME_BYTES = 2
export const SDL_AUDIO_SAMPLE_RATE = 3
export const SDL_AUDIO_CHANNELS = 4
export const SDL_AUDIO_FLAGS = 5
export const SDL_AUDIO_UNDERRUNS = 6
export const SDL_AUDIO_OVERRUNS = 7

export const SDL_AUDIO_FLAG_PLAYING = 1
export const SDL_AUDIO_FLAG_PAUSED = 2

export interface SdlInputState {
  readonly mouseX: number
  readonly mouseY: number
  readonly relX: number
  readonly relY: number
  readonly buttons: number
  readonly wheelX: number
  readonly wheelY: number
  readonly mod: number
  readonly flags: number
  readonly seq: number
}

export interface SdlDisplayState {
  readonly width: number
  readonly height: number
  readonly dprMilli: number
  readonly refreshRate: number
  readonly count: number
  readonly x: number
  readonly y: number
}

export interface SdlGamepadSnapshot {
  readonly connected: boolean
  readonly instanceId: number
  readonly buttonMask: number
  readonly axes: ReadonlyArray<number>
  readonly guid: Uint8Array
  readonly name: string
}

export function createSdlSharedBuffer(): SharedArrayBuffer {
  const buffer = new SharedArrayBuffer(SDL_SAB_BYTES)
  const header = new Int32Array(buffer, 0, SDL_SAB_HEADER_INTS)
  header[SDL_HDR_MAGIC] = SDL_SAB_MAGIC
  header[SDL_HDR_VERSION] = SDL_SAB_VERSION
  const input = new Int32Array(buffer, SDL_SAB_INPUT_OFFSET, SDL_SAB_INPUT_INTS)
  input[SDL_INPUT_FLAGS] = SDL_INPUT_FLAG_CURSOR_VISIBLE | SDL_INPUT_FLAG_FOCUSED
  const display = new Int32Array(buffer, SDL_SAB_DISPLAY_OFFSET, SDL_SAB_DISPLAY_INTS)
  display[SDL_DISPLAY_WIDTH] = 1280
  display[SDL_DISPLAY_HEIGHT] = 720
  display[SDL_DISPLAY_DPR_MILLI] = 1000
  display[SDL_DISPLAY_REFRESH] = 60
  display[SDL_DISPLAY_COUNT] = 1
  const audio = new Int32Array(buffer, SDL_SAB_AUDIO_CONTROL_OFFSET, SDL_SAB_AUDIO_CONTROL_INTS)
  audio[SDL_AUDIO_FLAGS] = SDL_AUDIO_FLAG_PAUSED
  return buffer
}

export class SdlSharedState {
  readonly buffer: SharedArrayBuffer
  readonly header: Int32Array
  readonly events: Uint8Array
  readonly input: Int32Array
  readonly display: Int32Array
  readonly clipboardMeta: Int32Array
  readonly clipboardText: Uint8Array
  readonly gamepadHeader: Int32Array
  readonly gamepadInts: Int32Array
  readonly gamepadBytes: Uint8Array
  readonly audioControl: Int32Array
  readonly audioData: Uint8Array

  constructor(buffer: SharedArrayBuffer) {
    if (buffer.byteLength < SDL_SAB_BYTES) {
      throw new Error("SDL shared buffer is too small")
    }
    this.buffer = buffer
    this.header = new Int32Array(buffer, 0, SDL_SAB_HEADER_INTS)
    if (this.header[SDL_HDR_MAGIC] === 0) {
      this.header[SDL_HDR_MAGIC] = SDL_SAB_MAGIC
      this.header[SDL_HDR_VERSION] = SDL_SAB_VERSION
    } else if (
      this.header[SDL_HDR_MAGIC] !== SDL_SAB_MAGIC ||
      this.header[SDL_HDR_VERSION] !== SDL_SAB_VERSION
    ) {
      throw new Error("SDL shared buffer version mismatch")
    }
    this.events = new Uint8Array(buffer, SDL_SAB_EVENT_RING_OFFSET, SDL_SAB_EVENT_RING_BYTES)
    this.input = new Int32Array(buffer, SDL_SAB_INPUT_OFFSET, SDL_SAB_INPUT_INTS)
    this.display = new Int32Array(buffer, SDL_SAB_DISPLAY_OFFSET, SDL_SAB_DISPLAY_INTS)
    this.clipboardMeta = new Int32Array(
      buffer,
      SDL_SAB_CLIPBOARD_META_OFFSET,
      SDL_SAB_CLIPBOARD_META_INTS
    )
    this.clipboardText = new Uint8Array(
      buffer,
      SDL_SAB_CLIPBOARD_TEXT_OFFSET,
      SDL_SAB_CLIPBOARD_TEXT_BYTES
    )
    this.gamepadHeader = new Int32Array(buffer, SDL_SAB_GAMEPAD_OFFSET, SDL_SAB_GAMEPAD_HEADER_INTS)
    const gamepadBytes =
      SDL_SAB_GAMEPAD_HEADER_BYTES + SDL_SAB_GAMEPAD_MAX * SDL_SAB_GAMEPAD_SLOT_BYTES
    this.gamepadBytes = new Uint8Array(buffer, SDL_SAB_GAMEPAD_OFFSET, gamepadBytes)
    this.gamepadInts = new Int32Array(buffer, SDL_SAB_GAMEPAD_OFFSET, gamepadBytes / 4)
    this.audioControl = new Int32Array(
      buffer,
      SDL_SAB_AUDIO_CONTROL_OFFSET,
      SDL_SAB_AUDIO_CONTROL_INTS
    )
    this.audioData = new Uint8Array(buffer, SDL_SAB_AUDIO_DATA_OFFSET, SDL_SAB_AUDIO_DATA_BYTES)
  }

  pushEvent(event: Uint8Array): boolean {
    if (event.byteLength !== SDL_EVENT_BYTES) {
      return false
    }
    const head = Atomics.load(this.header, SDL_HDR_EVENT_HEAD)
    const tail = Atomics.load(this.header, SDL_HDR_EVENT_TAIL)
    if (head - tail >= SDL_EVENT_CAPACITY) {
      Atomics.add(this.header, SDL_HDR_EVENT_DROPPED, 1)
      return false
    }
    const slot = head & (SDL_EVENT_CAPACITY - 1)
    this.events.set(event, slot * SDL_EVENT_BYTES)
    Atomics.store(this.header, SDL_HDR_EVENT_HEAD, head + 1)
    Atomics.notify(this.header, SDL_HDR_EVENT_HEAD)
    return true
  }

  popEvent(): Uint8Array | null {
    const tail = Atomics.load(this.header, SDL_HDR_EVENT_TAIL)
    const head = Atomics.load(this.header, SDL_HDR_EVENT_HEAD)
    if (tail === head) {
      return null
    }
    const slot = tail & (SDL_EVENT_CAPACITY - 1)
    const event = this.events.slice(slot * SDL_EVENT_BYTES, (slot + 1) * SDL_EVENT_BYTES)
    Atomics.store(this.header, SDL_HDR_EVENT_TAIL, tail + 1)
    return event
  }

  waitForEventChange(observedHead: number, timeoutMs: number): string {
    if (this.header[SDL_HDR_EVENT_HEAD] !== observedHead) {
      return "not-equal"
    }
    if (timeoutMs <= 0) {
      return "timed-out"
    }
    try {
      return Atomics.wait(this.header, SDL_HDR_EVENT_HEAD, observedHead, timeoutMs)
    } catch {
      return "timed-out"
    }
  }

  readInputState(): SdlInputState {
    return {
      mouseX: this.input[SDL_INPUT_MOUSE_X],
      mouseY: this.input[SDL_INPUT_MOUSE_Y],
      relX: this.input[SDL_INPUT_REL_X],
      relY: this.input[SDL_INPUT_REL_Y],
      buttons: this.input[SDL_INPUT_BUTTONS] >>> 0,
      wheelX: this.input[SDL_INPUT_WHEEL_X],
      wheelY: this.input[SDL_INPUT_WHEEL_Y],
      mod: this.input[SDL_INPUT_MOD],
      flags: this.input[SDL_INPUT_FLAGS],
      seq: this.input[SDL_INPUT_SEQ],
    }
  }

  publishInputState(patch: Partial<SdlInputState>): void {
    if (patch.mouseX !== undefined) {
      Atomics.store(this.input, SDL_INPUT_MOUSE_X, patch.mouseX | 0)
    }
    if (patch.mouseY !== undefined) {
      Atomics.store(this.input, SDL_INPUT_MOUSE_Y, patch.mouseY | 0)
    }
    if (patch.relX !== undefined) {
      Atomics.store(this.input, SDL_INPUT_REL_X, patch.relX | 0)
    }
    if (patch.relY !== undefined) {
      Atomics.store(this.input, SDL_INPUT_REL_Y, patch.relY | 0)
    }
    if (patch.buttons !== undefined) {
      Atomics.store(this.input, SDL_INPUT_BUTTONS, patch.buttons | 0)
    }
    if (patch.wheelX !== undefined) {
      Atomics.store(this.input, SDL_INPUT_WHEEL_X, patch.wheelX | 0)
    }
    if (patch.wheelY !== undefined) {
      Atomics.store(this.input, SDL_INPUT_WHEEL_Y, patch.wheelY | 0)
    }
    if (patch.mod !== undefined) {
      Atomics.store(this.input, SDL_INPUT_MOD, patch.mod | 0)
    }
    if (patch.flags !== undefined) {
      Atomics.store(this.input, SDL_INPUT_FLAGS, patch.flags | 0)
    }
    Atomics.add(this.input, SDL_INPUT_SEQ, 1)
  }

  publishDisplay(state: Partial<SdlDisplayState>): void {
    if (state.width !== undefined) {
      Atomics.store(this.display, SDL_DISPLAY_WIDTH, Math.max(1, state.width | 0))
    }
    if (state.height !== undefined) {
      Atomics.store(this.display, SDL_DISPLAY_HEIGHT, Math.max(1, state.height | 0))
    }
    if (state.dprMilli !== undefined) {
      Atomics.store(this.display, SDL_DISPLAY_DPR_MILLI, Math.max(1, state.dprMilli | 0))
    }
    if (state.refreshRate !== undefined) {
      Atomics.store(this.display, SDL_DISPLAY_REFRESH, Math.max(1, state.refreshRate | 0))
    }
    if (state.count !== undefined) {
      Atomics.store(this.display, SDL_DISPLAY_COUNT, Math.max(1, state.count | 0))
    }
    if (state.x !== undefined) {
      Atomics.store(this.display, SDL_DISPLAY_X, state.x | 0)
    }
    if (state.y !== undefined) {
      Atomics.store(this.display, SDL_DISPLAY_Y, state.y | 0)
    }
    Atomics.store(this.display, SDL_DISPLAY_SEQ, Atomics.load(this.display, SDL_DISPLAY_SEQ) + 1)
  }

  readDisplayState(): SdlDisplayState {
    return {
      width: Math.max(1, this.display[SDL_DISPLAY_WIDTH]),
      height: Math.max(1, this.display[SDL_DISPLAY_HEIGHT]),
      dprMilli: Math.max(1, this.display[SDL_DISPLAY_DPR_MILLI]),
      refreshRate: Math.max(1, this.display[SDL_DISPLAY_REFRESH]),
      count: Math.max(1, this.display[SDL_DISPLAY_COUNT]),
      x: this.display[SDL_DISPLAY_X],
      y: this.display[SDL_DISPLAY_Y],
    }
  }

  publishClipboard(text: string): void {
    const encoded = encodeUtf8(text)
    const length = Math.min(encoded.length, SDL_SAB_CLIPBOARD_TEXT_BYTES - 1)
    this.clipboardText.set(encoded.subarray(0, length))
    this.clipboardText[length] = 0
    Atomics.store(this.clipboardMeta, SDL_CLIPBOARD_LENGTH, length)
    Atomics.store(
      this.clipboardMeta,
      SDL_CLIPBOARD_SEQ,
      Atomics.load(this.clipboardMeta, SDL_CLIPBOARD_SEQ) + 1
    )
  }

  readClipboardMirror(): string {
    const length = Math.max(
      0,
      Math.min(
        Atomics.load(this.clipboardMeta, SDL_CLIPBOARD_LENGTH),
        SDL_SAB_CLIPBOARD_TEXT_BYTES - 1
      )
    )
    return decodeUtf8(this.clipboardText.subarray(0, length))
  }

  writeGamepadSlot(index: number, snapshot: SdlGamepadSnapshot): boolean {
    if (index < 0 || index >= SDL_SAB_GAMEPAD_MAX) {
      return false
    }
    const intOffset = SDL_SAB_GAMEPAD_HEADER_INTS + (index * SDL_SAB_GAMEPAD_SLOT_BYTES) / 4
    const byteOffset = SDL_SAB_GAMEPAD_HEADER_BYTES + index * SDL_SAB_GAMEPAD_SLOT_BYTES
    Atomics.store(this.gamepadInts, intOffset, 0)
    Atomics.store(this.gamepadInts, intOffset + 1, snapshot.instanceId | 0)
    Atomics.store(this.gamepadInts, intOffset + 2, snapshot.buttonMask | 0)
    for (let axis = 0; axis < 6; axis += 1) {
      Atomics.store(this.gamepadInts, intOffset + 3 + axis, snapshot.axes[axis] ?? 0)
    }
    Atomics.store(this.gamepadInts, intOffset + 9, snapshot.axes.length)
    Atomics.store(this.gamepadInts, intOffset + 10, snapshot.buttonMask === 0 ? 0 : 17)
    Atomics.store(
      this.gamepadInts,
      intOffset + 11,
      Atomics.load(this.gamepadInts, intOffset + 11) + 1
    )
    this.gamepadBytes.fill(
      0,
      byteOffset + SDL_SAB_GAMEPAD_GUID_OFFSET,
      byteOffset + SDL_SAB_GAMEPAD_SLOT_BYTES
    )
    this.gamepadBytes.set(
      snapshot.guid.subarray(0, SDL_JOYSTICK_GUID_BYTES),
      byteOffset + SDL_SAB_GAMEPAD_GUID_OFFSET
    )
    const nameBytes = encodeUtf8(snapshot.name)
    const nameLength = Math.min(nameBytes.length, SDL_SAB_GAMEPAD_NAME_BYTES - 1)
    this.gamepadBytes.set(
      nameBytes.subarray(0, nameLength),
      byteOffset + SDL_SAB_GAMEPAD_NAME_OFFSET
    )
    this.gamepadBytes[byteOffset + SDL_SAB_GAMEPAD_NAME_OFFSET + nameLength] = 0
    Atomics.store(this.gamepadInts, intOffset, snapshot.connected ? 1 : 0)
    const slotBit = 1 << index
    if (snapshot.connected) {
      Atomics.or(this.gamepadHeader, SDL_GAMEPAD_CONNECTED_MASK, slotBit)
    } else {
      Atomics.and(this.gamepadHeader, SDL_GAMEPAD_CONNECTED_MASK, ~slotBit)
    }
    Atomics.store(
      this.gamepadHeader,
      SDL_GAMEPAD_COUNT,
      this.readGamepadSlots().filter((slot) => slot.connected).length
    )
    Atomics.add(this.gamepadHeader, SDL_GAMEPAD_SEQ, 1)
    return true
  }

  notifyGamepadHotplug(): void {
    Atomics.add(this.gamepadHeader, SDL_GAMEPAD_HOTPLUG_COUNTER, 1)
    Atomics.notify(this.gamepadHeader, SDL_GAMEPAD_HOTPLUG_COUNTER)
  }

  readGamepadSlot(index: number): SdlGamepadSnapshot | null {
    if (index < 0 || index >= SDL_SAB_GAMEPAD_MAX) {
      return null
    }
    const intOffset = SDL_SAB_GAMEPAD_HEADER_INTS + (index * SDL_SAB_GAMEPAD_SLOT_BYTES) / 4
    const byteOffset = SDL_SAB_GAMEPAD_HEADER_BYTES + index * SDL_SAB_GAMEPAD_SLOT_BYTES
    const connected = Atomics.load(this.gamepadInts, intOffset) !== 0
    const axesCount = Math.min(6, Math.max(0, Atomics.load(this.gamepadInts, intOffset + 9)))
    const axes: Array<number> = []
    for (let axis = 0; axis < axesCount; axis += 1) {
      axes.push(Atomics.load(this.gamepadInts, intOffset + 3 + axis))
    }
    const guid = this.gamepadBytes.slice(
      byteOffset + SDL_SAB_GAMEPAD_GUID_OFFSET,
      byteOffset + SDL_SAB_GAMEPAD_GUID_OFFSET + SDL_JOYSTICK_GUID_BYTES
    )
    const nameSlice = this.gamepadBytes.subarray(
      byteOffset + SDL_SAB_GAMEPAD_NAME_OFFSET,
      byteOffset + SDL_SAB_GAMEPAD_NAME_OFFSET + SDL_SAB_GAMEPAD_NAME_BYTES
    )
    let nameEnd = 0
    while (nameEnd < nameSlice.length && nameSlice[nameEnd] !== 0) {
      nameEnd += 1
    }
    return {
      connected,
      instanceId: Atomics.load(this.gamepadInts, intOffset + 1),
      buttonMask: Atomics.load(this.gamepadInts, intOffset + 2) >>> 0,
      axes,
      guid,
      name: decodeUtf8(nameSlice.subarray(0, nameEnd)),
    }
  }

  readGamepadSlots(): Array<SdlGamepadSnapshot> {
    const slots: Array<SdlGamepadSnapshot> = []
    for (let index = 0; index < SDL_SAB_GAMEPAD_MAX; index += 1) {
      const slot = this.readGamepadSlot(index)
      if (slot) {
        slots.push(slot)
      }
    }
    return slots
  }
}
