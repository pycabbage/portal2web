import { SDL_SAB } from "../sdl/sab.ts"
import type { SdlSharedState } from "../sdl/sab.ts"

const WORKLET_NAME = "p2w-audio"

/** Consumer-side PCM conversion shared by the AudioWorklet and Node tests. */
export function mixPcmToFloat(
  c: Int32Array,
  d: Uint8Array,
  out: ReadonlyArray<Float32Array>,
  frames: number
): number {
  for (const ch of out) {
    ch.fill(0, 0, frames)
  }
  const flags = Atomics.load(c, 5)
  if ((flags & 1) === 0 || (flags & 2) !== 0) {
    return 0
  }
  const cap = d.byteLength
  const fb = Math.max(1, Atomics.load(c, 2) || 4)
  const chans = Math.max(1, Atomics.load(c, 4) || 2)
  const bps = fb / chans
  const tail = Atomics.load(c, 1)
  const avail = Math.max(0, Math.min(cap, Atomics.load(c, 0) - tail))
  const v = new DataView(d.buffer, d.byteOffset, cap)
  let read = 0
  for (let f = 0; f < frames && (f + 1) * fb <= avail; f += 1) {
    const off = ((tail % cap) + f * fb) % cap
    for (let ch = 0; ch < out.length; ch += 1) {
      const pos =
        (off + (chans === 1 ? 0 : Math.min(ch, chans - 1)) * bps) % cap
      out[ch][f] =
        bps >= 4
          ? v.getFloat32(pos, true)
          : bps >= 2
            ? v.getInt16(pos, true) / 32_768
            : (d[pos] - 128) / 128
    }
    read += 1
  }
  if (read > 0) {
    Atomics.store(c, 1, tail + read * fb)
    Atomics.notify(c, 1)
  }
  if (read < frames) {
    Atomics.add(c, 6, 1)
  }
  return read
}

/** Main-thread AudioWorklet sink for the SAB PCM ring. */
export function createAudioOutput(shared: SdlSharedState) {
  let ctx: AudioContext | null = null
  let node: AudioWorkletNode | null = null
  let busy = false
  let status = "idle"
  let message = ""

  async function start(): Promise<void> {
    if (ctx || busy || typeof AudioContext === "undefined") {
      if (!ctx && !busy) {
        status = "unsupported"
      }
      return
    }
    busy = true
    status = "starting"
    const rate = Math.max(
      8000,
      Math.min(96_000, Atomics.load(shared.audioControl, 3) || 48_000)
    )
    try {
      ctx = new AudioContext({ sampleRate: rate, latencyHint: "interactive" })
    } catch {
      ctx = new AudioContext()
    }
    const src =
      `${mixPcmToFloat.toString()}\n` +
      `class P extends AudioWorkletProcessor{constructor(o){super();` +
      `const p=o.processorOptions||{};` +
      `this.c=new Int32Array(p.sab,p.controlOffset,8);` +
      `this.d=new Uint8Array(p.sab,p.dataOffset,p.dataBytes)}` +
      `process(_i,o){mixPcmToFloat(this.c,this.d,o[0],o[0][0].length);` +
      `return true}}\nregisterProcessor("${WORKLET_NAME}",P)`
    const url = URL.createObjectURL(
      new Blob([src], { type: "text/javascript" })
    )
    try {
      await ctx.audioWorklet.addModule(url)
      node = new AudioWorkletNode(ctx, WORKLET_NAME, {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        processorOptions: {
          sab: shared.buffer,
          controlOffset: SDL_SAB.audioCtrlOff,
          dataOffset: SDL_SAB.audioDataOff,
          dataBytes: SDL_SAB.audioDataBytes,
        },
      })
      node.connect(ctx.destination)
      status = ctx.state
    } catch (error) {
      status = "error"
      message = error instanceof Error ? error.message : String(error)
    } finally {
      URL.revokeObjectURL(url)
      busy = false
    }
  }

  function resume(): void {
    void start()
    if (ctx?.state === "suspended") {
      void ctx.resume().catch(() => {})
    }
  }

  return {
    sync() {
      const f = Atomics.load(shared.audioControl, 5)
      if ((f & 1) !== 0 && (f & 2) === 0) {
        resume()
      }
    },
    resume,
    state: () => ({
      status,
      contextState: ctx?.state ?? "none",
      sampleRate: Atomics.load(shared.audioControl, 3),
      channels: Atomics.load(shared.audioControl, 4),
      available: Math.max(
        0,
        Atomics.load(shared.audioControl, 0) -
          Atomics.load(shared.audioControl, 1)
      ),
      message,
    }),
    dispose() {
      node?.disconnect()
      node = null
      void ctx?.close().catch(() => {})
      ctx = null
      status = "idle"
    },
  }
}
