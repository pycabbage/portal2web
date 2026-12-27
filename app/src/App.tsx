import { useEffect, useRef, useState } from "react"
import { normalizeBaseUrl } from "./shared/asset-url"
import { createGpuCommandBuffer } from "./shared/gpu-command"
import { createSharedControlBuffer } from "./shared/protocol"
import { createSdlSharedBuffer, SdlSharedState } from "./host/sdl/sab"
import { createSdlBroker } from "./host/media/broker"
import type {
  SdlBrokerState,
  VideoOverlayState,
  VideoPlayOptions,
} from "./host/media/broker"
import type {
  AssetWorkerToMainMessage,
  DownloadStats,
  GameState,
  GameWorkerToMainMessage,
  PerfStats,
  RenderWorkerToMainMessage,
} from "./shared/protocol"

interface StateInfo {
  readonly state: GameState
  readonly message?: string
}

interface DebugSnapshot {
  readonly gameState: StateInfo
  readonly renderInfo: StateInfo | null
  readonly perf: PerfStats | null
}

declare global {
  interface Window {
    __PORTAL2WEB_ASSET_BASE_URL__?: string
    __p2w?: {
      readonly media: {
        play(path: string, options?: VideoPlayOptions): VideoOverlayState
        stop(): void
      }
      rumble(instanceId: number, strength: number, ms: number): boolean
      key(code: string, down: boolean, key?: string): boolean
      console(command: string): void
      state(): SdlBrokerState & DebugSnapshot
    }
    __p2wDebug?: DebugSnapshot
  }
}

function App() {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const gameWorkerRef = useRef<Worker | null>(null)
  const [stats, setStats] = useState<DownloadStats | null>(null)
  const [perf, setPerf] = useState<PerfStats | null>(null)
  const [renderInfo, setRenderInfo] = useState<StateInfo | null>(null)
  const [gameState, setGameState] = useState<StateInfo>({ state: "booting" })
  const [probe, setProbe] = useState("")
  const [fatal, setFatal] = useState<string | null>(null)

  useEffect(() => {
    const container = containerRef.current
    if (!container) {
      return
    }
    const canvas = document.createElement("canvas")
    canvas.style.cssText = "width:100%;height:100%;display:block"
    container.append(canvas)

    const q = new URLSearchParams(location.search)
    const env = import.meta.env
    const view = document.defaultView
    const assetBaseUrl = normalizeBaseUrl(
      q.get("assetBaseUrl") ??
        view?.__PORTAL2WEB_ASSET_BASE_URL__ ??
        env.ASSET_BASE_URL ??
        env.VITE_ASSET_BASE_URL ??
        "/"
    )
    const control = createSharedControlBuffer()
    const sdlShared = createSdlSharedBuffer()
    const broker = createSdlBroker({
      container,
      canvas,
      shared: new SdlSharedState(sdlShared),
      assetBaseUrl,
    })
    const debug: NonNullable<Window["__p2w"]> = {
      media: {
        play: (p, o) => broker.playVideo(p, o),
        stop: () => broker.stopVideo(),
      },
      rumble: (id, s, ms) => broker.rumble(id, s, ms),
      key: (c, d, k) => broker.key(c, d, k),
      console: (cmd) => broker.console(cmd),
      state: () => ({
        ...broker.state(),
        ...(view?.__p2wDebug ?? {
          gameState: { state: "booting" },
          renderInfo: null,
          perf: null,
        }),
      }),
    }
    if (view) {
      view.__p2w = debug
    }
    const video = q.get("video")
    if (video) {
      broker.playVideo(video, { loop: q.has("loop"), muted: q.has("muted") })
    }

    const gpuCommands = createGpuCommandBuffer()
    const ch = new MessageChannel()
    const assetW = new Worker(
      new URL("./asset/asset-worker.ts", import.meta.url),
      { type: "module" }
    )
    const renderW = new Worker(
      new URL("./render/render-worker.ts", import.meta.url),
      { type: "module" }
    )
    const gameW = new Worker(
      new URL("./game/game-worker.ts", import.meta.url),
      { type: "module" }
    )
    gameWorkerRef.current = gameW

    const host = container
    function measure() {
      const r = host.getBoundingClientRect()
      const dpr = Math.min(devicePixelRatio || 1, 2)
      return {
        width: Math.max(1, Math.floor((r.width || innerWidth) * dpr)),
        height: Math.max(1, Math.floor((r.height || innerHeight) * dpr)),
      }
    }
    function resize(): void {
      gameW.postMessage({ type: "resize", ...measure() })
    }
    function fail(msg: string, isRender = false): void {
      setFatal(msg)
      ;(isRender ? setRenderInfo : setGameState)({
        state: "error",
        message: msg,
      })
    }

    const initial = measure()
    canvas.width = initial.width
    canvas.height = initial.height

    assetW.onmessage = (e: MessageEvent<AssetWorkerToMainMessage>) => {
      if (e.data.type === "stats") {
        setStats(e.data.stats)
      } else if (e.data.type === "fatal") {
        fail(e.data.message)
      }
    }
    renderW.onmessage = (e: MessageEvent<RenderWorkerToMainMessage>) => {
      if (e.data.type === "perf") {
        setPerf(e.data.perf)
      } else if (e.data.type === "state") {
        setRenderInfo(e.data)
        if (e.data.state === "error") {
          setFatal(e.data.message ?? "render error")
        }
      }
    }
    gameW.onmessage = (e: MessageEvent<GameWorkerToMainMessage>) => {
      const m = e.data
      if (m.type === "state") {
        setGameState({ state: m.state, message: m.message })
      } else if (m.type === "perf") {
        setPerf(m.perf)
      } else if (m.type === "wasmMemory") {
        renderW.postMessage({ type: "attachMemory", memory: m.memory })
      } else if (m.type === "probeResult") {
        setProbe(`${m.logicalPath}: ${m.error ?? `${m.bytes}B ${m.preview}`}`)
      }
    }
    assetW.onerror = (e) => fail(e.message || "asset error")
    renderW.onerror = (e) => fail(e.message || "render error", true)
    gameW.onerror = (e) => fail(e.message || "game error")

    const offscreen = canvas.transferControlToOffscreen()
    const config = {
      assetBaseUrl,
      maxConcurrency: 3,
      readTimeoutMs: 600_000,
      autorun: q.get("autorun") === "1",
    }
    assetW.postMessage({ type: "init", config, control, assetPort: ch.port1 }, [
      ch.port1,
    ])
    renderW.postMessage(
      { type: "init", canvas: offscreen, gpuCommands, ...initial },
      [offscreen]
    )
    gameW.postMessage(
      {
        type: "init",
        config,
        control,
        gpuCommands,
        ...initial,
        sdlShared,
        assetPort: ch.port2,
      },
      [ch.port2]
    )
    resize()

    const observer = new ResizeObserver(resize)
    observer.observe(container)
    addEventListener("resize", resize)
    return () => {
      observer.disconnect()
      removeEventListener("resize", resize)
      for (const w of [assetW, renderW, gameW]) {
        w.postMessage({ type: "destroy" })
        w.terminate()
      }
      gameWorkerRef.current = null
      broker.dispose()
      if (view?.__p2w === debug) {
        delete view.__p2w
      }
      canvas.remove()
    }
  }, [])

  useEffect(() => {
    if (document.defaultView) {
      document.defaultView.__p2wDebug = { gameState, renderInfo, perf }
    }
  }, [gameState, renderInfo, perf])

  return (
    <div className="relative h-screen w-screen overflow-hidden bg-black text-slate-100">
      <div ref={containerRef} className="absolute inset-0" />
      <aside className="absolute top-3 left-3 flex w-[380px] flex-col gap-1.5 rounded bg-slate-950/85 p-3 font-mono text-[11px] text-slate-300">
        <div className="flex justify-between">
          <span className="font-semibold">Portal2Web</span>
          <span className="uppercase">{gameState.state}</span>
        </div>
        {fatal ? <div className="text-rose-300">{fatal}</div> : null}
        {gameState.message ? <div>{gameState.message}</div> : null}
        <div>
          {stats
            ? `${stats.release} (${stats.bootState}) ${stats.criticalCompleted}/${stats.criticalTotal} · ${Math.round(stats.bytesCompleted / 1e6)}/${Math.round(stats.bytesTotal / 1e6)}MB`
            : "waiting for manifest…"}
        </div>
        <div>
          {perf
            ? `${perf.backend} ${perf.fps}fps ${perf.frameMs}ms ${perf.width}×${perf.height}`
            : (renderInfo?.message ?? "initializing…")}
        </div>
        <div className="flex justify-between">
          <span className="truncate">{probe || "AssetFS"}</span>
          <button
            type="button"
            onClick={() =>
              gameWorkerRef.current?.postMessage({
                type: "probeOnDemand",
                length: 32,
              })
            }
            disabled={!stats || stats.bootState === "error"}
          >
            probe
          </button>
        </div>
      </aside>
    </div>
  )
}

export default App
