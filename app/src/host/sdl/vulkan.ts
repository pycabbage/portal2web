import type { SdlHostCallbacks } from "./callbacks.ts"
import type { HostAllocator, WasmMemory } from "./memory.ts"

export const VULKAN_EXTENSIONS: ReadonlyArray<string> = [
  "VK_KHR_surface",
  "VK_KHR_portal2web_surface",
]

export class SdlVulkan {
  private readonly memory: WasmMemory
  private readonly callbacks: SdlHostCallbacks
  private readonly hasWindow: (windowPtr: number) => boolean
  private readonly extensionPtrs: Array<number>
  private nextSurface = 1

  constructor(options: {
    memory: WasmMemory
    allocator: HostAllocator
    callbacks: SdlHostCallbacks
    hasWindow: (windowPtr: number) => boolean
  }) {
    this.memory = options.memory
    this.callbacks = options.callbacks
    this.hasWindow = options.hasWindow
    this.extensionPtrs = VULKAN_EXTENSIONS.map((name) => {
      const bytes = new TextEncoder().encode(name)
      const ptr = options.allocator.alloc(bytes.byteLength + 1)
      this.memory.writeBytes(ptr, bytes)
      this.memory.setU8(ptr + bytes.byteLength, 0)
      return ptr
    })
  }

  getInstanceExtensions(windowPtr: number, countPtr: number, namesPtr: number): number {
    if (!this.hasWindow(windowPtr) || countPtr === 0) {
      this.callbacks.setError("SDL_Vulkan_GetInstanceExtensions: invalid window or count")
      return 0
    }
    if (namesPtr === 0) {
      this.memory.setU32(countPtr, VULKAN_EXTENSIONS.length)
      return 1
    }
    const capacity = this.memory.u32(countPtr)
    const count = Math.min(capacity, VULKAN_EXTENSIONS.length)
    for (let index = 0; index < count; index += 1) {
      this.memory.setU32(namesPtr + index * 4, this.extensionPtrs[index])
    }
    this.memory.setU32(countPtr, VULKAN_EXTENSIONS.length)
    if (capacity < VULKAN_EXTENSIONS.length) {
      this.callbacks.setError("SDL_Vulkan_GetInstanceExtensions: count too small")
      return 0
    }
    return 1
  }

  createSurface(windowPtr: number, _instance: number, surfacePtr: number): number {
    if (!this.hasWindow(windowPtr) || surfacePtr === 0) {
      this.callbacks.setError("SDL_Vulkan_CreateSurface: invalid window or surface pointer")
      return 0
    }
    const token = 0x70_00 + this.nextSurface++
    this.memory.setU32(surfacePtr, token)
    return 1
  }
}
