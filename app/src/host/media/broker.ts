import { sdlKeyFromCode, sdlModFromEvent } from "../sdl/keys.ts"
import {
  SDL_SAB,
  makeKeyboardEvent,
  makeTextInputEvent,
  packEvent,
} from "../sdl/sab.ts"
import type { SdlGamepadSnapshot, SdlSharedState } from "../sdl/sab.ts"
import { createAudioOutput } from "./audio-output.ts"

const WIN_ID = 1

export function webmPathForBik(path: string): string {
  return path.replace(/\.bik(?=$|[?#])/i, ".webm")
}

export function resolveVideoUrl(pathOrUrl: string, baseUrl: string): string {
  if (/^(https?:|blob:|data:)/i.test(pathOrUrl)) {
    return pathOrUrl
  }
  const rel = webmPathForBik(pathOrUrl.replace(/^\/+/, ""))
  return `${baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`}${rel}`
}

export interface VideoPlayOptions {
  readonly loop?: boolean
  readonly muted?: boolean
  readonly volume?: number
  readonly logicalPath?: string
}

export interface VideoOverlayState {
  readonly state: "idle" | "loading" | "playing" | "paused" | "ended" | "error"
  readonly src: string
  readonly logicalPath: string
  readonly currentTime: number
  readonly duration: number
  readonly error: string
}

export interface GamepadLike {
  readonly id: string
  readonly axes: ReadonlyArray<number>
  readonly buttons: ReadonlyArray<{
    readonly pressed: boolean
    readonly value: number
  }>
}

function stamp(): number {
  return Math.floor(performance.now()) >>> 0
}

export function gamepadToSnapshot(
  pad: GamepadLike,
  index: number
): SdlGamepadSnapshot {
  let hash = 0x81_1c_9d_c5
  for (let i = 0; i < pad.id.length; i += 1) {
    hash = Math.imul(hash ^ pad.id.charCodeAt(i), 0x01_00_01_93)
  }
  let mask = 0
  pad.buttons.slice(0, 32).forEach((b, i) => {
    if (b && (b.pressed || b.value > 0.5)) {
      mask = (mask | (1 << i)) >>> 0
    }
  })
  return {
    connected: true,
    instanceId: index + 1,
    buttonMask: mask,
    axes: Array.from({ length: 6 }, (_, i) =>
      Math.max(
        -32_768,
        Math.min(32_767, Math.round((pad.axes[i] ?? 0) * 32_767))
      )
    ),
    guid: Uint8Array.from(
      { length: 16 },
      (_, i) => ((hash >>> ((i & 3) * 8)) ^ (i * 17)) & 0xff
    ),
    name: pad.id.slice(0, 95),
  }
}

export type SdlBrokerState = ReturnType<
  ReturnType<typeof createSdlBroker>["state"]
>

/** Main-thread DOM/input/audio/video broker (never touches game pixels). */
export function createSdlBroker(options: {
  readonly container: HTMLElement
  readonly canvas: HTMLCanvasElement
  readonly shared: SdlSharedState
  readonly assetBaseUrl: string
}) {
  const { container, canvas, shared, assetBaseUrl } = options
  const audioOut = createAudioOutput(shared)
  const ac = new AbortController()
  const video = document.createElement("video")
  video.playsInline = true
  video.muted = true
  video.style.cssText =
    "position:absolute;inset:0;width:100%;height:100%;object-fit:contain;" +
    "background:#000;display:none;z-index:1;pointer-events:none"
  container.append(video)

  let vActive = false
  let vSrc = ""
  let vPath = ""
  let vErr = ""
  let w = 1280
  let h = 720
  let dpr = 1
  let buttons = 0
  let lastX = 0
  let lastY = 0

  function isLocked(): boolean {
    return (
      document.pointerLockElement === (canvas.isConnected ? canvas : container)
    )
  }
  function videoState(): VideoOverlayState {
    const error = vErr || video.error?.message || ""
    const st: VideoOverlayState["state"] = error
      ? "error"
      : !vActive
        ? "idle"
        : video.ended
          ? "ended"
          : video.paused
            ? "loading"
            : "playing"
    return {
      state: st,
      src: vSrc,
      logicalPath: vPath,
      currentTime: video.currentTime || 0,
      duration: video.duration || 0,
      error,
    }
  }
  function stopVideo(): void {
    vActive = false
    vErr = ""
    video.pause()
    video.removeAttribute("src")
    video.style.display = "none"
  }
  function syncDisplay(): void {
    const r = container.getBoundingClientRect()
    dpr = Math.min(devicePixelRatio || 1, 2)
    w = Math.max(1, Math.floor((r.width || innerWidth) * dpr))
    h = Math.max(1, Math.floor((r.height || innerHeight) * dpr))
    shared.publishDisplay({
      width: w,
      height: h,
      dprMilli: Math.round(dpr * 1000),
      refreshRate: 60,
      count: 1,
    })
  }
  function emitKey(
    code: string,
    down: boolean,
    key = "",
    mod = 0,
    rep = 0
  ): number {
    const k = sdlKeyFromCode(code, key)
    if (!k.scancode && !k.sym) {
      return -1
    }
    shared.pushEvent(
      makeKeyboardEvent(down, k.scancode, k.sym, mod, stamp(), WIN_ID, rep)
    )
    if (down && key.length === 1) {
      shared.pushEvent(makeTextInputEvent(key, stamp(), WIN_ID))
    }
    return k.scancode
  }
  function onKey(e: KeyboardEvent, down: boolean): void {
    audioOut.resume()
    const mod = sdlModFromEvent(e)
    if (emitKey(e.code, down, e.key, mod, e.repeat ? 1 : 0) >= 0) {
      shared.publishInputState({ mod })
    }
  }
  function onBtn(e: MouseEvent, down: boolean): void {
    audioOut.resume()
    const btn = e.button === 1 ? 2 : e.button === 2 ? 3 : 1
    buttons = down ? buttons | (1 << (btn - 1)) : buttons & ~(1 << (btn - 1))
    const r = container.getBoundingClientRect()
    lastX = Math.round(((e.clientX - r.left) / Math.max(1, r.width)) * w)
    lastY = Math.round(((e.clientY - r.top) / Math.max(1, r.height)) * h)
    shared.publishInputState({ mouseX: lastX, mouseY: lastY, buttons })
    shared.pushEvent(
      packEvent(down ? 0x4_01 : 0x4_02, stamp(), WIN_ID, (v) => {
        v.setUint8(16, btn)
        v.setUint8(17, down ? 1 : 0)
        v.setInt32(20, lastX, true)
        v.setInt32(24, lastY, true)
      })
    )
  }
  function onWin<K extends keyof WindowEventMap>(
    type: K,
    fn: (ev: WindowEventMap[K]) => void
  ): void {
    addEventListener(type, fn, { signal: ac.signal })
  }

  onWin("keydown", (e) => onKey(e, true))
  onWin("keyup", (e) => onKey(e, false))
  onWin("mousedown", (e) => onBtn(e, true))
  onWin("mouseup", (e) => onBtn(e, false))
  onWin("resize", syncDisplay)
  onWin("mousemove", (e) => {
    const locked = isLocked()
    const r = container.getBoundingClientRect()
    const px = Math.round(((e.clientX - r.left) / Math.max(1, r.width)) * w)
    const py = Math.round(((e.clientY - r.top) / Math.max(1, r.height)) * h)
    const [x, y] = locked
      ? [lastX + e.movementX, lastY + e.movementY]
      : [px, py]
    const [xr, yr] = locked
      ? [e.movementX, e.movementY]
      : [x - lastX, y - lastY]
    lastX = x
    lastY = y
    shared.publishInputState({ mouseX: x, mouseY: y, relX: xr, relY: yr })
    shared.pushEvent(
      packEvent(0x4_00, stamp(), WIN_ID, (v) =>
        [buttons, x, y, xr, yr].forEach((n, i) =>
          v.setInt32(16 + i * 4, n, true)
        )
      )
    )
  })
  syncDisplay()
  const timer = setInterval(() => {
    audioOut.sync()
    const pads = navigator.getGamepads?.() ?? []
    for (let s = 0; s < SDL_SAB.padMax; s += 1) {
      const pad = pads[s]
      if (pad) {
        shared.writeGamepadSlot(s, gamepadToSnapshot(pad, s))
      }
    }
  }, 50)

  return {
    key: (code: string, down: boolean, key = "") =>
      emitKey(code, down, key) >= 0,
    console(cmd: string) {
      emitKey("Backquote", true)
      emitKey("Backquote", false)
      for (const ch of cmd) {
        shared.pushEvent(makeTextInputEvent(ch, stamp(), WIN_ID))
      }
      emitKey("Enter", true)
      emitKey("Enter", false)
    },
    playVideo(
      pathOrUrl: string,
      opts: VideoPlayOptions = {}
    ): VideoOverlayState {
      vSrc = resolveVideoUrl(pathOrUrl, assetBaseUrl)
      vPath = opts.logicalPath ?? webmPathForBik(pathOrUrl)
      vErr = ""
      vActive = true
      video.loop = opts.loop === true
      video.muted = opts.muted !== false
      video.volume = Math.max(0, Math.min(1, opts.volume ?? 1))
      video.style.display = "block"
      video.src = vSrc
      void video.play().catch((error: unknown) => {
        vErr = error instanceof Error ? error.message : String(error)
      })
      return videoState()
    },
    stopVideo,
    rumble(instanceId: number, strength: number, durationMs: number): boolean {
      const pads = Array.from(navigator.getGamepads?.() ?? [])
      const pad =
        pads.find((p) => p && p.index + 1 === instanceId) ??
        pads.find((p) => p !== null)
      if (!pad?.vibrationActuator) {
        return false
      }
      const mag = Math.max(0, Math.min(1, strength))
      void pad.vibrationActuator
        .playEffect("dual-rumble", {
          duration: Math.max(0, durationMs),
          strongMagnitude: mag,
          weakMagnitude: mag,
        })
        .catch(() => {})
      return true
    },
    state: () => ({
      width: w,
      height: h,
      dpr,
      pointerLocked: isLocked(),
      fullscreen: document.fullscreenElement !== null,
      input: shared.readInputState(),
      audio: audioOut.state(),
      video: videoState(),
    }),
    dispose() {
      clearInterval(timer)
      ac.abort()
      audioOut.dispose()
      stopVideo()
      video.remove()
    },
  }
}
