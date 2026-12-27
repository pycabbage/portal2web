import type { SdlHostCallbacks } from "./callbacks.ts"
import type { HostAllocator, WasmMemory } from "./memory.ts"
import type { SdlAudioSpec } from "./structs.ts"
import { readAudioSpec, writeAudioSpec } from "./structs.ts"
import type { SdlSharedState } from "./sab.ts"
import {
  SDL_AUDIO_CHANNELS,
  SDL_AUDIO_FLAG_PAUSED,
  SDL_AUDIO_FLAG_PLAYING,
  SDL_AUDIO_FLAGS,
  SDL_AUDIO_FRAME_BYTES,
  SDL_AUDIO_OVERRUNS,
  SDL_AUDIO_READ,
  SDL_AUDIO_SAMPLE_RATE,
  SDL_AUDIO_UNDERRUNS,
  SDL_AUDIO_WRITE,
} from "./sab.ts"

export const SDL_AUDIO_S16LSB = 0x80_10
export const SDL_AUDIO_SCRATCH_BYTES = 16_384

export function audioFormatBytes(format: number): number {
  const bits = format & 0xff
  if (bits === 8) {
    return 1
  }
  if (bits === 16) {
    return 2
  }
  if (bits === 32) {
    return 4
  }
  return 2
}

/** SAB PCM ring shared between the Game Worker producer and the AudioWorklet. */
export class AudioRing {
  private readonly control: Int32Array
  private readonly data: Uint8Array

  constructor(shared: SdlSharedState) {
    this.control = shared.audioControl
    this.data = shared.audioData
  }

  get capacity(): number {
    return this.data.byteLength
  }

  get frameBytes(): number {
    return Math.max(1, Atomics.load(this.control, SDL_AUDIO_FRAME_BYTES) || 4)
  }

  configure(frameBytes: number, sampleRate: number, channels: number): void {
    Atomics.store(this.control, SDL_AUDIO_WRITE, 0)
    Atomics.store(this.control, SDL_AUDIO_READ, 0)
    Atomics.store(this.control, SDL_AUDIO_FRAME_BYTES, Math.max(1, frameBytes | 0))
    Atomics.store(this.control, SDL_AUDIO_SAMPLE_RATE, Math.max(8000, sampleRate | 0))
    Atomics.store(this.control, SDL_AUDIO_CHANNELS, Math.max(1, channels | 0))
    Atomics.store(this.control, SDL_AUDIO_UNDERRUNS, 0)
    Atomics.store(this.control, SDL_AUDIO_OVERRUNS, 0)
  }

  availableToRead(): number {
    const head = Atomics.load(this.control, SDL_AUDIO_WRITE)
    const tail = Atomics.load(this.control, SDL_AUDIO_READ)
    return Math.min(this.capacity, Math.max(0, head - tail))
  }

  availableToWrite(): number {
    const head = Atomics.load(this.control, SDL_AUDIO_WRITE)
    const tail = Atomics.load(this.control, SDL_AUDIO_READ)
    return Math.max(0, this.capacity - (head - tail))
  }

  write(pcm: Uint8Array): number {
    const frameBytes = this.frameBytes
    const writable =
      Math.floor(Math.min(pcm.byteLength, this.availableToWrite()) / frameBytes) * frameBytes
    if (writable <= 0) {
      Atomics.add(this.control, SDL_AUDIO_OVERRUNS, 1)
      return 0
    }
    const head = Atomics.load(this.control, SDL_AUDIO_WRITE)
    const start = head % this.capacity
    const first = Math.min(writable, this.capacity - start)
    this.data.set(pcm.subarray(0, first), start)
    if (first < writable) {
      this.data.set(pcm.subarray(first, writable), 0)
    }
    Atomics.store(this.control, SDL_AUDIO_WRITE, head + writable)
    Atomics.notify(this.control, SDL_AUDIO_WRITE)
    return writable
  }

  read(out: Uint8Array): number {
    const frameBytes = this.frameBytes
    const readable =
      Math.floor(Math.min(out.byteLength, this.availableToRead()) / frameBytes) * frameBytes
    if (readable <= 0) {
      return 0
    }
    const tail = Atomics.load(this.control, SDL_AUDIO_READ)
    const start = tail % this.capacity
    const first = Math.min(readable, this.capacity - start)
    out.set(this.data.subarray(start, start + first), 0)
    if (first < readable) {
      out.set(this.data.subarray(0, readable - first), first)
    }
    Atomics.store(this.control, SDL_AUDIO_READ, tail + readable)
    Atomics.notify(this.control, SDL_AUDIO_READ)
    return readable
  }

  setPlaying(playing: boolean): void {
    const flags = Atomics.load(this.control, SDL_AUDIO_FLAGS)
    const next = playing ? flags | SDL_AUDIO_FLAG_PLAYING : flags & ~SDL_AUDIO_FLAG_PLAYING
    Atomics.store(this.control, SDL_AUDIO_FLAGS, next)
  }

  setPaused(paused: boolean): void {
    const flags = Atomics.load(this.control, SDL_AUDIO_FLAGS)
    const next = paused ? flags | SDL_AUDIO_FLAG_PAUSED : flags & ~SDL_AUDIO_FLAG_PAUSED
    Atomics.store(this.control, SDL_AUDIO_FLAGS, next)
  }

  isPaused(): boolean {
    return (Atomics.load(this.control, SDL_AUDIO_FLAGS) & SDL_AUDIO_FLAG_PAUSED) !== 0
  }

  static flagsOf(shared: SdlSharedState): number {
    return Atomics.load(shared.audioControl, SDL_AUDIO_FLAGS)
  }
}

export interface AudioDevice {
  readonly id: number
  readonly spec: SdlAudioSpec
  readonly callback: number
  readonly userdata: number
  paused: boolean
}

export type AudioCallbackInvoker = (
  callback: number,
  userdata: number,
  pcmPtr: number,
  length: number
) => void

export class SdlAudio {
  private readonly memory: WasmMemory
  private readonly shared: SdlSharedState
  private readonly callbacks: SdlHostCallbacks
  private readonly invokeAudioCallback?: AudioCallbackInvoker
  private readonly driverPtr: number
  private readonly scratchPtr: number
  private readonly ring: AudioRing
  private readonly devices = new Map<number, AudioDevice>()
  private nextId = 1
  private activeDeviceId = 0

  constructor(options: {
    memory: WasmMemory
    shared: SdlSharedState
    allocator: HostAllocator
    callbacks: SdlHostCallbacks
    driverPtr: number
    invokeAudioCallback?: AudioCallbackInvoker
  }) {
    this.memory = options.memory
    this.shared = options.shared
    this.callbacks = options.callbacks
    this.invokeAudioCallback = options.invokeAudioCallback
    this.driverPtr = options.driverPtr
    this.scratchPtr = options.allocator.alloc(SDL_AUDIO_SCRATCH_BYTES)
    this.ring = new AudioRing(options.shared)
  }

  open(
    devicePtr: number,
    isCapture: number,
    desiredPtr: number,
    obtainedPtr: number,
    _allowedChanges: number
  ): number {
    void devicePtr
    if (isCapture !== 0) {
      this.callbacks.setError("SDL_OpenAudioDevice: capture is not supported")
      return 0
    }
    if (desiredPtr === 0) {
      this.callbacks.setError("SDL_OpenAudioDevice: NULL desired spec")
      return 0
    }
    const desired = readAudioSpec(this.memory.view, desiredPtr)
    const freq = desired.freq > 0 ? desired.freq : 48_000
    const channels = desired.channels === 2 ? 2 : 1
    const format = desired.format === 0 ? SDL_AUDIO_S16LSB : desired.format
    const samples = desired.samples > 0 ? desired.samples : 1024
    const frameBytes = audioFormatBytes(format) * channels
    const spec: SdlAudioSpec = {
      freq,
      format,
      channels,
      silence: 0,
      samples,
      padding: 0,
      size: samples * frameBytes,
      callback: desired.callback,
      userdata: desired.userdata,
    }
    const id = this.nextId++
    const device: AudioDevice = {
      id,
      spec,
      callback: desired.callback,
      userdata: desired.userdata,
      paused: true,
    }
    this.devices.set(id, device)
    this.activeDeviceId = id
    this.ring.configure(frameBytes, freq, channels)
    this.ring.setPlaying(false)
    if (obtainedPtr !== 0) {
      writeAudioSpec(this.memory.view, obtainedPtr, spec)
    }
    return id
  }

  close(deviceId: number): void {
    const device = this.devices.get(deviceId)
    if (!device) {
      return
    }
    this.devices.delete(deviceId)
    if (this.activeDeviceId === deviceId) {
      this.activeDeviceId = 0
      this.ring.setPlaying(false)
      this.callbacks.onAudioState?.(false)
    }
  }

  pause(deviceId: number, pauseOn: number): void {
    const device = this.devices.get(deviceId)
    if (!device) {
      return
    }
    device.paused = pauseOn !== 0
    const active = this.activeDeviceId === deviceId
    if (active) {
      this.ring.setPaused(device.paused)
      this.ring.setPlaying(!device.paused)
      this.callbacks.onAudioState?.(!device.paused)
    }
  }

  currentDriver(): number {
    return this.driverPtr
  }

  device(deviceId: number): AudioDevice | undefined {
    return this.devices.get(deviceId)
  }

  /** Pulls one chunk from the wasm audio callback into the lock-free PCM ring. */
  pump(deviceId = this.activeDeviceId): number {
    const device = this.devices.get(deviceId)
    if (!device || device.paused || device.callback === 0 || !this.invokeAudioCallback) {
      return 0
    }
    const frameBytes = audioFormatBytes(device.spec.format) * device.spec.channels
    const free = this.ring.availableToWrite()
    const periodBytes = device.spec.size > 0 ? device.spec.size : SDL_AUDIO_SCRATCH_BYTES
    const chunk = Math.min(
      Math.floor(free / frameBytes) * frameBytes,
      Math.floor(Math.min(periodBytes, SDL_AUDIO_SCRATCH_BYTES) / frameBytes) * frameBytes
    )
    if (chunk <= 0) {
      return 0
    }
    this.invokeAudioCallback(device.callback, device.userdata, this.scratchPtr, chunk)
    const pcm = this.memory.readBytes(this.scratchPtr, chunk)
    const written = this.ring.write(pcm)
    if (written > 0) {
      this.ring.setPlaying(true)
      this.ring.setPaused(false)
    }
    return written
  }

  ringState(): AudioRing {
    return this.ring
  }

  sharedState(): SdlSharedState {
    return this.shared
  }
}
