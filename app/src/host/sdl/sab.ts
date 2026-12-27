import { decodeUtf8, encodeUtf8 } from "./memory.ts"

const MAGIC = 0x53_44_4c_32
export const SDL_EVENT_BYTES = 56
export const SDL_PIXELFORMAT_RGB888 = 0x16_16_18_04
export const SDL_AUDIO_S16LSB = 0x80_10
export const SDL_SAB = {
  eventCap: 64,
  eventOff: 128,
  inputOff: 3712,
  clipBytes: 4096,
  padOff: 8032,
  padMax: 4,
  audioCtrlOff: 8704,
  audioDataOff: 8768,
  audioDataBytes: 65_536,
  totalBytes: 74_304,
} as const

export interface SdlGamepadSnapshot {
  readonly connected: boolean
  readonly instanceId: number
  readonly buttonMask: number
  readonly axes: ReadonlyArray<number>
  readonly guid: Uint8Array
  readonly name: string
}

export type SdlInputState = ReturnType<SdlSharedState["readInputState"]>
export type SdlDisplayState = ReturnType<SdlSharedState["readDisplayState"]>

export function packEvent(
  type: number,
  ts: number,
  winId: number,
  fill: (v: DataView, b: Uint8Array) => void
): Uint8Array {
  const b = new Uint8Array(SDL_EVENT_BYTES)
  const v = new DataView(b.buffer)
  ;[type, ts, winId].forEach((n, i) => v.setUint32(i * 4, n, true))
  fill(v, b)
  return b
}

export function makeWindowEvent(winId: number, ev: number, ts = 0): Uint8Array {
  return packEvent(0x2_00, ts, winId, (v) => v.setUint8(12, ev))
}

export function makeKeyboardEvent(
  down: boolean,
  sc: number,
  sym: number,
  mod = 0,
  ts = 0,
  winId = 0,
  rep = 0
): Uint8Array {
  return packEvent(down ? 0x3_00 : 0x3_01, ts, winId, (v) => {
    v.setUint8(12, down ? 1 : 0)
    v.setUint8(13, rep)
    v.setInt32(16, sc, true)
    v.setInt32(20, sym, true)
    v.setUint16(24, mod, true)
  })
}

export function makeTextInputEvent(
  text: string,
  ts = 0,
  winId = 0
): Uint8Array {
  return packEvent(0x3_03, ts, winId, (v, b) => {
    const enc = encodeUtf8(text)
    const len = Math.min(enc.length, 31)
    b.set(enc.subarray(0, len), 12)
    v.setUint8(12 + len, 0)
  })
}

export function createSdlSharedBuffer(): SharedArrayBuffer {
  const buf = new SharedArrayBuffer(SDL_SAB.totalBytes)
  const s = new SdlSharedState(buf)
  s.input[8] = 6
  s.display.set([1280, 720, 1000, 60, 1])
  s.audioControl[5] = 2
  return buf
}

export class SdlSharedState {
  readonly buffer: SharedArrayBuffer
  readonly header: Int32Array
  readonly events: Uint8Array
  readonly input: Int32Array
  readonly display: Int32Array
  readonly clipboardMeta: Int32Array
  readonly clipboardText: Uint8Array
  readonly gamepadInts: Int32Array
  readonly gamepadBytes: Uint8Array
  readonly audioControl: Int32Array
  readonly audioData: Uint8Array

  constructor(buffer: SharedArrayBuffer) {
    if (buffer.byteLength < SDL_SAB.totalBytes) {
      throw new Error("SDL shared buffer too small")
    }
    this.buffer = buffer
    this.header = new Int32Array(buffer, 0, 32)
    if (this.header[0] === 0) {
      this.header.set([MAGIC, 1])
    } else if (this.header[0] !== MAGIC || this.header[1] !== 1) {
      throw new Error("SDL shared buffer version mismatch")
    }
    this.events = new Uint8Array(buffer, 128, 64 * SDL_EVENT_BYTES)
    this.input = new Int32Array(buffer, 3712, 32)
    this.display = new Int32Array(buffer, 3840, 16)
    this.clipboardMeta = new Int32Array(buffer, 3904, 8)
    this.clipboardText = new Uint8Array(buffer, 3936, 4096)
    this.gamepadBytes = new Uint8Array(buffer, 8032, 672)
    this.gamepadInts = new Int32Array(buffer, 8032, 168)
    this.audioControl = new Int32Array(buffer, 8704, 8)
    this.audioData = new Uint8Array(buffer, 8768, 65_536)
  }

  pushEvent(ev: Uint8Array): boolean {
    const head = Atomics.load(this.header, 2)
    if (
      ev.byteLength !== SDL_EVENT_BYTES ||
      head - Atomics.load(this.header, 3) >= 64
    ) {
      return false
    }
    this.events.set(ev, (head & 63) * SDL_EVENT_BYTES)
    Atomics.store(this.header, 2, head + 1)
    Atomics.notify(this.header, 2)
    return true
  }

  popEvent(): Uint8Array | null {
    const tail = Atomics.load(this.header, 3)
    if (tail === Atomics.load(this.header, 2)) {
      return null
    }
    const off = (tail & 63) * SDL_EVENT_BYTES
    const ev = this.events.slice(off, off + SDL_EVENT_BYTES)
    Atomics.store(this.header, 3, tail + 1)
    return ev
  }

  readInputState() {
    const i = this.input
    return {
      mouseX: i[0],
      mouseY: i[1],
      relX: i[2],
      relY: i[3],
      buttons: i[4] >>> 0,
      wheelX: i[5],
      wheelY: i[6],
      mod: i[7],
      flags: i[8],
      seq: i[11],
    }
  }

  publishInputState(p: Partial<SdlInputState>): void {
    ;[
      p.mouseX,
      p.mouseY,
      p.relX,
      p.relY,
      p.buttons,
      p.wheelX,
      p.wheelY,
      p.mod,
      p.flags,
    ].forEach((v, i) => {
      if (v !== undefined) {
        Atomics.store(this.input, i, v | 0)
      }
    })
    Atomics.add(this.input, 11, 1)
  }

  publishDisplay(s: Partial<SdlDisplayState>): void {
    ;[s.width, s.height, s.dprMilli, s.refreshRate, s.count, s.x, s.y].forEach(
      (v, i) => {
        if (v !== undefined) {
          Atomics.store(this.display, i, i < 5 ? Math.max(1, v | 0) : v | 0)
        }
      }
    )
    Atomics.add(this.display, 7, 1)
  }

  readDisplayState() {
    const d = this.display
    return {
      width: Math.max(1, d[0]),
      height: Math.max(1, d[1]),
      dprMilli: Math.max(1, d[2]),
      refreshRate: Math.max(1, d[3]),
      count: Math.max(1, d[4]),
      x: d[5],
      y: d[6],
    }
  }

  publishClipboard(text: string): void {
    const enc = encodeUtf8(text)
    const len = Math.min(enc.length, 4095)
    this.clipboardText.set(enc.subarray(0, len))
    this.clipboardText[len] = 0
    Atomics.store(this.clipboardMeta, 0, len)
    Atomics.add(this.clipboardMeta, 1, 1)
  }

  readClipboardMirror(): string {
    const len = Math.max(0, Math.min(Atomics.load(this.clipboardMeta, 0), 4095))
    return decodeUtf8(this.clipboardText.subarray(0, len))
  }

  writeGamepadSlot(index: number, s: SdlGamepadSnapshot): boolean {
    if (index < 0 || index >= 4) {
      return false
    }
    const bOff = 32 + index * 160
    const iOff = bOff / 4
    ;[
      s.connected ? 1 : 0,
      s.instanceId | 0,
      s.buttonMask | 0,
      ...Array.from({ length: 6 }, (_, a) => s.axes[a] ?? 0),
      s.axes.length,
    ].forEach((v, i) => Atomics.store(this.gamepadInts, iOff + i, v))
    this.gamepadBytes.fill(0, bOff + 48, bOff + 160)
    this.gamepadBytes.set(s.guid.subarray(0, 16), bOff + 48)
    this.gamepadBytes.set(encodeUtf8(s.name).subarray(0, 95), bOff + 64)
    return true
  }

  readGamepadSlot(index: number): SdlGamepadSnapshot | null {
    if (index < 0 || index >= 4) {
      return null
    }
    const bOff = 32 + index * 160
    const iOff = bOff / 4
    const ac = Math.min(
      6,
      Math.max(0, Atomics.load(this.gamepadInts, iOff + 9))
    )
    const ns = this.gamepadBytes.subarray(bOff + 64, bOff + 160)
    const nul = ns.indexOf(0)
    return {
      connected: Atomics.load(this.gamepadInts, iOff) !== 0,
      instanceId: Atomics.load(this.gamepadInts, iOff + 1),
      buttonMask: Atomics.load(this.gamepadInts, iOff + 2) >>> 0,
      axes: Array.from({ length: ac }, (_, a) =>
        Atomics.load(this.gamepadInts, iOff + 3 + a)
      ),
      guid: this.gamepadBytes.slice(bOff + 48, bOff + 64),
      name: decodeUtf8(ns.subarray(0, nul === -1 ? ns.length : nul)),
    }
  }
}

/** SAB PCM ring shared between Game Worker and AudioWorklet. */
export class AudioRing {
  private readonly c: Int32Array
  private readonly d: Uint8Array

  constructor(shared: SdlSharedState) {
    this.c = shared.audioControl
    this.d = shared.audioData
  }

  configure(fb: number, rate: number, ch: number): void {
    ;[
      0,
      0,
      Math.max(1, fb | 0),
      Math.max(8000, rate | 0),
      Math.max(1, ch | 0),
      Atomics.load(this.c, 5),
      0,
      0,
    ].forEach((n, i) => Atomics.store(this.c, i, n))
  }

  private xfer(buf: Uint8Array, wr: boolean): number {
    const cap = this.d.byteLength
    const used = Atomics.load(this.c, 0) - Atomics.load(this.c, 1)
    const avail = wr
      ? Math.max(0, cap - used)
      : Math.min(cap, Math.max(0, used))
    const fb = Math.max(1, Atomics.load(this.c, 2) || 4)
    const n = Math.floor(Math.min(buf.byteLength, avail) / fb) * fb
    if (n <= 0) {
      return 0
    }
    const slot = wr ? 0 : 1
    const pos = Atomics.load(this.c, slot)
    const start = pos % cap
    const first = Math.min(n, cap - start)
    if (wr) {
      this.d.set(buf.subarray(0, first), start)
      this.d.set(buf.subarray(first, n), 0)
    } else {
      buf.set(this.d.subarray(start, start + first), 0)
      buf.set(this.d.subarray(0, n - first), first)
    }
    Atomics.store(this.c, slot, pos + n)
    Atomics.notify(this.c, slot)
    return n
  }

  write(pcm: Uint8Array): number {
    return this.xfer(pcm, true)
  }

  read(out: Uint8Array): number {
    return this.xfer(out, false)
  }

  setFlags(playing: boolean, paused: boolean): void {
    Atomics.store(this.c, 5, (playing ? 1 : 0) | (paused ? 2 : 0))
  }
}
