import type { SdlHostCallbacks } from "./callbacks.ts"
import type { HostAllocator, WasmMemory } from "./memory.ts"
import type { SdlGamepadSnapshot, SdlSharedState } from "./sab.ts"
import { SDL_SAB_GAMEPAD_MAX } from "./sab.ts"

const ZERO_GUID = new Uint8Array(16)

export class SdlGamepads {
  private readonly memory: WasmMemory
  private readonly shared: SdlSharedState
  private readonly callbacks: SdlHostCallbacks
  private readonly allocator: HostAllocator
  private readonly joysticks = new Map<number, { index: number; instanceId: number }>()
  private readonly controllers = new Map<number, number>()
  private readonly haptics = new Map<number, number>()
  private readonly namePointers = new Map<string, number>()
  private nextJoystick = 1
  private nextController = 1
  private nextHaptic = 1

  constructor(options: {
    memory: WasmMemory
    shared: SdlSharedState
    callbacks: SdlHostCallbacks
    allocator: HostAllocator
  }) {
    this.memory = options.memory
    this.shared = options.shared
    this.callbacks = options.callbacks
    this.allocator = options.allocator
  }

  private connected(): Array<SdlGamepadSnapshot> {
    return this.shared
      .readGamepadSlots()
      .filter((slot) => slot.connected)
      .slice(0, SDL_SAB_GAMEPAD_MAX)
  }

  private snapshotAt(index: number): SdlGamepadSnapshot | undefined {
    return this.connected()[index]
  }

  private stringPtr(text: string): number {
    const existing = this.namePointers.get(text)
    if (existing !== undefined) {
      return existing
    }
    const bytes = new TextEncoder().encode(text)
    const ptr = this.allocator.alloc(bytes.byteLength + 1)
    this.memory.writeBytes(ptr, bytes)
    this.memory.setU8(ptr + bytes.byteLength, 0)
    this.namePointers.set(text, ptr)
    return ptr
  }

  numJoysticks(): number {
    return this.connected().length
  }

  isGameController(index: number): number {
    return this.snapshotAt(index) ? 1 : 0
  }

  joystickNameForIndex(index: number): number {
    const slot = this.snapshotAt(index)
    if (!slot) {
      return 0
    }
    return this.stringPtr(slot.name || "Web Gamepad")
  }

  joystickOpen(index: number): number {
    const slot = this.snapshotAt(index)
    if (!slot) {
      this.callbacks.setError("SDL_JoystickOpen: invalid device index")
      return 0
    }
    const ptr = 0x30_00_00 + this.nextJoystick++ * 16
    this.joysticks.set(ptr, { index, instanceId: slot.instanceId })
    return ptr
  }

  joystickClose(joystickPtr: number): void {
    this.joysticks.delete(joystickPtr)
  }

  joystickInstanceID(joystickPtr: number): number {
    return this.joysticks.get(joystickPtr)?.instanceId ?? -1
  }

  joystickGetDeviceGUID(sretPtr: number, deviceIndex: number): number {
    const guid = this.snapshotAt(deviceIndex)?.guid ?? ZERO_GUID
    this.memory.writeBytes(sretPtr, guid.subarray(0, 16))
    return sretPtr
  }

  joystickGetGUIDString(
    word0: number,
    word1: number,
    word2: number,
    word3: number,
    bufferPtr: number,
    bufferSize: number
  ): void {
    if (bufferPtr === 0 || bufferSize <= 0) {
      return
    }
    const guid = new Uint8Array(16)
    const view = new DataView(guid.buffer)
    view.setUint32(0, word0 >>> 0, true)
    view.setUint32(4, word1 >>> 0, true)
    view.setUint32(8, word2 >>> 0, true)
    view.setUint32(12, word3 >>> 0, true)
    const hex = [...guid].map((byte) => byte.toString(16).padStart(2, "0")).join("")
    this.memory.writeCString(bufferPtr, hex, Math.max(1, bufferSize))
  }

  gameControllerOpen(index: number): number {
    const slot = this.snapshotAt(index)
    if (!slot) {
      this.callbacks.setError("SDL_GameControllerOpen: invalid device index")
      return 0
    }
    const controllerPtr = 0x32_00_00 + this.nextController++ * 16
    const joystickPtr = 0x30_00_00 + this.nextJoystick++ * 16
    this.joysticks.set(joystickPtr, { index, instanceId: slot.instanceId })
    this.controllers.set(controllerPtr, joystickPtr)
    return controllerPtr
  }

  gameControllerClose(controllerPtr: number): void {
    const joystickPtr = this.controllers.get(controllerPtr)
    if (joystickPtr !== undefined) {
      this.joysticks.delete(joystickPtr)
      this.controllers.delete(controllerPtr)
    }
  }

  gameControllerGetJoystick(controllerPtr: number): number {
    return this.controllers.get(controllerPtr) ?? 0
  }

  hapticOpenFromJoystick(joystickPtr: number): number {
    const joystick = this.joysticks.get(joystickPtr)
    if (!joystick) {
      this.callbacks.setError("SDL_HapticOpenFromJoystick: invalid joystick")
      return 0
    }
    const ptr = 0x34_00_00 + this.nextHaptic++ * 16
    this.haptics.set(ptr, joystick.instanceId)
    return ptr
  }

  hapticRumbleInit(hapticPtr: number): number {
    return this.haptics.has(hapticPtr) ? 0 : -1
  }

  hapticRumblePlay(hapticPtr: number, strength: number, lengthMs: number): number {
    const instanceId = this.haptics.get(hapticPtr)
    if (instanceId === undefined) {
      return -1
    }
    const clamped = Math.max(0, Math.min(1, Number.isFinite(strength) ? strength : 0))
    this.callbacks.onRumble?.(instanceId, clamped, Math.max(0, lengthMs >>> 0))
    return 0
  }

  hapticClose(hapticPtr: number): void {
    this.haptics.delete(hapticPtr)
  }
}
