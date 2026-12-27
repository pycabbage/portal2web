import type { DecodedSurface } from "./image.ts"

export interface SdlCursorDescriptor {
  readonly css?: string
  readonly hotX?: number
  readonly hotY?: number
  readonly surface?: DecodedSurface
}

export interface SdlHostCallbacks {
  setError(message: string): void
  onTitle?(title: string): void
  onWindowUpdate?(windowId: number, width: number, height: number): void
  onFullscreen?(windowId: number, enabled: boolean): void
  onCursorChanged?(cursor: SdlCursorDescriptor): void
  onIcon?(surface: DecodedSurface): void
  onClipboardText?(text: string): void
  onRelativeMouseMode?(enabled: boolean): void
  onWarpMouse?(x: number, y: number): void
  onRumble?(instanceId: number, strength: number, durationMs: number): void
  onSwapWindow?(windowPtr: number): void
  onGLContext?(windowPtr: number): void
  onAudioState?(playing: boolean): void
}
