import type { SdlHostCallbacks } from "./callbacks.ts"
import type { WasmMemory } from "./memory.ts"
import { decodeBmp } from "./image.ts"
import type { DecodedSurface } from "./image.ts"

interface RwOpsEntry {
  readonly path: string
  readonly data: Uint8Array
}

export class SdlSurfaces {
  private readonly memory: WasmMemory
  private readonly callbacks: SdlHostCallbacks
  private readonly readFile?: (path: string) => Uint8Array | null
  private readonly rwops = new Map<number, RwOpsEntry>()
  private readonly surfaces = new Map<number, DecodedSurface>()
  private nextToken = 1

  constructor(options: {
    memory: WasmMemory
    callbacks: SdlHostCallbacks
    readFile?: (path: string) => Uint8Array | null
  }) {
    this.memory = options.memory
    this.callbacks = options.callbacks
    this.readFile = options.readFile
  }

  rwFromFile(filePtr: number, modePtr: number): number {
    if (filePtr === 0) {
      this.callbacks.setError("SDL_RWFromFile: NULL file")
      return 0
    }
    const path = this.memory.readCString(filePtr)
    const mode = modePtr === 0 ? "rb" : this.memory.readCString(modePtr, 16)
    if (!mode.includes("r")) {
      this.callbacks.setError("SDL_RWFromFile: only read mode is supported")
      return 0
    }
    const data = this.readFile?.(path) ?? null
    if (!data) {
      this.callbacks.setError(`SDL_RWFromFile: cannot open ${path}`)
      return 0
    }
    const token = 0x50_00_00 + this.nextToken++
    this.rwops.set(token, { path, data })
    return token
  }

  loadBmpRw(srcPtr: number, freesrc: number): number {
    if (srcPtr === 0) {
      this.callbacks.setError("SDL_LoadBMP_RW: NULL RWops")
      return 0
    }
    const rw = this.rwops.get(srcPtr)
    if (!rw) {
      this.callbacks.setError("SDL_LoadBMP_RW: unknown RWops")
      return 0
    }
    if (freesrc !== 0) {
      this.rwops.delete(srcPtr)
    }
    const decoded = decodeBmp(rw.data)
    if (!decoded) {
      this.callbacks.setError(`SDL_LoadBMP_RW: unsupported BMP ${rw.path}`)
      return 0
    }
    const token = 0x60_00_00 + this.nextToken++
    this.surfaces.set(token, decoded)
    return token
  }

  freeSurface(surfacePtr: number): void {
    this.surfaces.delete(surfacePtr)
  }

  getSurface(surfacePtr: number): DecodedSurface | undefined {
    return this.surfaces.get(surfacePtr)
  }

  hasSurface(surfacePtr: number): boolean {
    return this.surfaces.has(surfacePtr)
  }
}
