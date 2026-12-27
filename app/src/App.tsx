import { useEffect, useRef, useState } from "react"
import { createGpuCommandBuffer } from "./shared/gpu-command"
import { createSharedControlBuffer } from "./shared/protocol"
import { createSdlSharedBuffer } from "./host/sdl/sab"
import type {
  AssetWorkerToMainMessage,
  DownloadStats,
  GameState,
  GameWorkerToMainMessage,
  PerfStats,
  RenderWorkerToMainMessage,
} from "./shared/protocol"
import { resolveAssetBaseUrl, resolveAutorunEnabled } from "./config"

interface ProbeResult {
  readonly logicalPath: string
  readonly bytes: number
  readonly elapsedMs: number
  readonly preview: string
  readonly error?: string
}

function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) {
    return "0 B"
  }
  const units = ["B", "KiB", "MiB", "GiB", "TiB"]
  let amount = value
  let unit = 0
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024
    unit += 1
  }
  return `${amount.toFixed(unit === 0 ? 0 : 2)} ${units[unit]}`
}

function percent(done: number, total: number): number {
  if (total <= 0) {
    return 100
  }
  return Math.max(0, Math.min(100, (done / total) * 100))
}

function ProgressBar({
  done,
  total,
  className,
}: {
  done: number
  total: number
  className: string
}) {
  const value = percent(done, total)
  return (
    <div className="h-1.5 w-full overflow-hidden rounded bg-slate-800">
      <div
        className={`h-full transition-[width] duration-200 ${className}`}
        style={{ width: `${value}%` }}
      />
    </div>
  )
}

function App() {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const gameWorkerRef = useRef<Worker | null>(null)
  const [stats, setStats] = useState<DownloadStats | null>(null)
  const [perf, setPerf] = useState<PerfStats | null>(null)
  const [renderInfo, setRenderInfo] = useState<{
    state: GameState
    backend?: PerfStats["backend"]
    deviceLabel?: string | null
    uploadMode?: "shared" | "copy" | "n/a"
    message?: string
  } | null>(null)
  const [gameState, setGameState] = useState<{ state: GameState; message?: string }>({
    state: "booting",
  })
  const [probe, setProbe] = useState<ProbeResult | null>(null)
  const [fatal, setFatal] = useState<string | null>(null)

  useEffect(() => {
    const container = containerRef.current
    if (!container) {
      return
    }

    const canvas = document.createElement("canvas")
    canvas.style.width = "100%"
    canvas.style.height = "100%"
    canvas.style.display = "block"
    container.append(canvas)

    const assetBaseUrl = resolveAssetBaseUrl()
    const control = createSharedControlBuffer()
    const sdlShared = createSdlSharedBuffer()
    const gpuCommands = createGpuCommandBuffer()
    const channel = new MessageChannel()

    const assetWorker = new Worker(new URL("./asset/asset-worker.ts", import.meta.url), {
      type: "module",
      name: "portal2web-asset",
    })
    const renderWorker = new Worker(new URL("./render/render-worker.ts", import.meta.url), {
      type: "module",
      name: "portal2web-render",
    })
    const gameWorker = new Worker(new URL("./game/game-worker.ts", import.meta.url), {
      type: "module",
      name: "portal2web-game",
    })
    gameWorkerRef.current = gameWorker

    const measureCanvas = () => {
      const rect = container.getBoundingClientRect()
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      return {
        width: Math.max(1, Math.floor((rect.width || window.innerWidth) * dpr)),
        height: Math.max(1, Math.floor((rect.height || window.innerHeight) * dpr)),
      }
    }
    const resizeCanvas = () => {
      const { width, height } = measureCanvas()
      // The OffscreenCanvas resolution is owned by the Render Worker; main
      // sends a control message and the Game Worker records a RESIZE command.
      gameWorker.postMessage({ type: "resize", width, height })
    }
    const initialSize = measureCanvas()
    canvas.width = initialSize.width
    canvas.height = initialSize.height

    assetWorker.onmessage = (event: MessageEvent<AssetWorkerToMainMessage>) => {
      const message = event.data
      if (message.type === "stats") {
        setStats(message.stats)
      } else if (message.type === "fatal") {
        setFatal(message.message)
        setGameState({ state: "error", message: message.message })
      }
    }
    assetWorker.onerror = (event) => {
      const message = event.message || "asset worker error"
      setFatal(message)
      setGameState({ state: "error", message })
    }
    renderWorker.onmessage = (event: MessageEvent<RenderWorkerToMainMessage>) => {
      const message = event.data
      if (message.type === "perf") {
        setPerf(message.perf)
      } else if (message.type === "state") {
        setRenderInfo({
          state: message.state,
          backend: message.backend,
          deviceLabel: message.deviceLabel,
          uploadMode: message.uploadMode,
          message: message.message,
        })
        if (message.state === "error") {
          setFatal(message.message ?? "render worker error")
        }
      }
    }
    renderWorker.onerror = (event) => {
      const message = event.message || "render worker error"
      setFatal(message)
      setRenderInfo({ state: "error", message })
    }
    gameWorker.onmessage = (event: MessageEvent<GameWorkerToMainMessage>) => {
      const message = event.data
      if (message.type === "state") {
        setGameState({ state: message.state, message: message.message })
      } else if (message.type === "perf") {
        setPerf(message.perf)
      } else if (message.type === "wasmMemory") {
        // Control-plane forward only: the shared wasm Memory is passed to the
        // Render Worker for GPU_SPACE_WASM_MEMORY descriptors. Main reads no
        // pixels.
        renderWorker.postMessage({ type: "attachMemory", memory: message.memory })
      } else if (message.type === "probeResult") {
        setProbe({
          logicalPath: message.logicalPath,
          bytes: message.bytes,
          elapsedMs: message.elapsedMs,
          preview: message.preview,
          error: message.error,
        })
      }
    }
    gameWorker.onerror = (event) => {
      const message = event.message || "game worker error"
      setFatal(message)
      setGameState({ state: "error", message })
    }

    const offscreen = canvas.transferControlToOffscreen()
    const initConfig = {
      assetBaseUrl,
      maxConcurrency: 3,
      readTimeoutMs: 600_000,
      autorun: resolveAutorunEnabled(),
    }
    assetWorker.postMessage(
      { type: "init", config: initConfig, control, assetPort: channel.port1 },
      [channel.port1]
    )
    renderWorker.postMessage(
      {
        type: "init",
        canvas: offscreen,
        gpuCommands,
        width: initialSize.width,
        height: initialSize.height,
      },
      [offscreen]
    )
    gameWorker.postMessage(
      {
        type: "init",
        config: initConfig,
        control,
        gpuCommands,
        width: initialSize.width,
        height: initialSize.height,
        sdlShared,
        assetPort: channel.port2,
      },
      [channel.port2]
    )

    resizeCanvas()

    const observer = new ResizeObserver(resizeCanvas)
    observer.observe(container)
    window.addEventListener("resize", resizeCanvas)

    return () => {
      observer.disconnect()
      window.removeEventListener("resize", resizeCanvas)
      assetWorker.postMessage({ type: "destroy" })
      renderWorker.postMessage({ type: "destroy" })
      gameWorker.postMessage({ type: "destroy" })
      assetWorker.terminate()
      renderWorker.terminate()
      gameWorker.terminate()
      gameWorkerRef.current = null
      canvas.remove()
    }
  }, [])

  const probeOnDemand = () => {
    gameWorkerRef.current?.postMessage({ type: "probeOnDemand", length: 32 })
  }

  const criticalPct = stats ? percent(stats.criticalCompleted, stats.criticalTotal) : 0
  const backgroundPct = stats ? percent(stats.backgroundCompleted, stats.backgroundTotal) : 0
  const bytesPct = stats ? percent(stats.bytesCompleted, stats.bytesTotal) : 0

  return (
    <div className="relative h-screen w-screen overflow-hidden bg-black text-slate-100">
      <div ref={containerRef} className="absolute inset-0" />

      <aside className="pointer-events-auto absolute top-3 left-3 flex max-h-[calc(100vh-1.5rem)] w-[430px] max-w-[calc(100vw-1.5rem)] flex-col gap-3 overflow-y-auto rounded-lg border border-slate-700/80 bg-slate-950/85 p-3 font-mono text-[11px] leading-relaxed text-slate-300 shadow-2xl backdrop-blur">
        <header className="flex items-center justify-between gap-2 border-b border-slate-800 pb-2">
          <div>
            <div className="text-[12px] font-semibold tracking-wide text-slate-100">
              Portal2Web · P0 debug overlay
            </div>
            <div className="text-slate-500">
              Render Worker / Game Worker / OPFS slow-HDD / Effect queue
            </div>
          </div>
          <span
            className={`rounded px-2 py-0.5 text-[10px] uppercase ${
              gameState.state === "running"
                ? "bg-emerald-900/60 text-emerald-300"
                : gameState.state === "error"
                  ? "bg-rose-900/60 text-rose-300"
                  : "bg-amber-900/60 text-amber-300"
            }`}
          >
            {gameState.state}
          </span>
        </header>

        {fatal ? (
          <div className="rounded border border-rose-800 bg-rose-950/50 p-2 text-rose-300">
            {fatal}
          </div>
        ) : null}
        {gameState.message ? (
          <div className="break-all text-slate-400">{gameState.message}</div>
        ) : null}

        <section className="space-y-2">
          <div className="flex items-center justify-between text-slate-100">
            <span>AssetFS / download queue</span>
            <span className="text-slate-500">{stats?.release ?? "manifest loading…"}</span>
          </div>
          {stats ? (
            <>
              <div className="flex items-center justify-between">
                <span>boot: {stats.bootState}</span>
                <span>
                  on-demand reads: <span className="text-sky-300">{stats.onDemandReads}</span>
                </span>
              </div>
              {stats.bootError ? (
                <div className="break-all text-rose-300">{stats.bootError}</div>
              ) : null}

              <div>
                <div className="flex justify-between">
                  <span>critical (boot)</span>
                  <span>
                    {stats.criticalCompleted}/{stats.criticalTotal} · {criticalPct.toFixed(0)}%
                  </span>
                </div>
                <ProgressBar
                  done={stats.criticalCompleted}
                  total={stats.criticalTotal}
                  className="bg-amber-400"
                />
              </div>
              <div>
                <div className="flex justify-between">
                  <span>background</span>
                  <span>
                    {stats.backgroundCompleted}/{stats.backgroundTotal} · {backgroundPct.toFixed(0)}
                    %
                  </span>
                </div>
                <ProgressBar
                  done={stats.backgroundCompleted}
                  total={stats.backgroundTotal}
                  className="bg-sky-400"
                />
              </div>
              <div>
                <div className="flex justify-between">
                  <span>bytes</span>
                  <span>
                    {formatBytes(stats.bytesCompleted)} / {formatBytes(stats.bytesTotal)} ·{" "}
                    {bytesPct.toFixed(1)}%
                  </span>
                </div>
                <ProgressBar
                  done={stats.bytesCompleted}
                  total={stats.bytesTotal}
                  className="bg-emerald-400"
                />
              </div>

              <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 text-slate-400">
                <span>
                  objects: {stats.objectsCompleted}/{stats.objectsTotal}
                </span>
                <span>in flight: {formatBytes(stats.bytesInFlight)}</span>
                <span>cache hits: {stats.cacheHits}</span>
                <span>
                  queued: OD {stats.queued.onDemand} / boot {stats.queued.boot} / bg{" "}
                  {stats.queued.background}
                </span>
                <span>opfs usage: {formatBytes(stats.storageUsageBytes)}</span>
                <span>quota: {formatBytes(stats.storageQuotaBytes)}</span>
              </div>

              {stats.active.length > 0 ? (
                <div className="space-y-1 border-t border-slate-800 pt-2">
                  <div className="text-slate-100">active downloads</div>
                  {stats.active.map((item) => (
                    <div key={item.sha256} className="space-y-0.5">
                      <div className="flex justify-between gap-2">
                        <span className="truncate" title={item.logicalPath ?? item.key}>
                          {item.logicalPath ?? item.key}
                        </span>
                        <span
                          className={
                            item.priority === "onDemand"
                              ? "text-sky-300"
                              : item.priority === "boot"
                                ? "text-amber-300"
                                : "text-slate-500"
                          }
                        >
                          {item.priority}
                        </span>
                      </div>
                      <ProgressBar
                        done={item.written}
                        total={item.size}
                        className="bg-fuchsia-400"
                      />
                      <div className="flex justify-between text-slate-500">
                        <span>
                          {formatBytes(item.written)} / {formatBytes(item.size)}
                        </span>
                        <span>attempt {item.attempts}</span>
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}

              {stats.failed.length > 0 ? (
                <div className="space-y-1 border-t border-slate-800 pt-2">
                  <div className="text-rose-300">failed ({stats.failed.length})</div>
                  {stats.failed.slice(-5).map((item) => (
                    <div key={item.sha256} className="break-all text-rose-300/80">
                      {item.key}: {item.message}
                    </div>
                  ))}
                </div>
              ) : null}
            </>
          ) : (
            <div className="text-slate-500">waiting for manifest.json from ASSET_BASE_URL…</div>
          )}
        </section>

        <section className="space-y-1 border-t border-slate-800 pt-2">
          <div className="text-slate-100">
            Render Worker (OffscreenCanvas owner, no pixels on main)
          </div>
          {perf ? (
            <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 text-slate-400">
              <span>backend: {perf.backend}</span>
              <span>upload: {perf.uploadMode ?? "n/a"}</span>
              <span>fps: {perf.fps}</span>
              <span>frame: {perf.frameMs} ms</span>
              <span>frames: {perf.frames}</span>
              <span>
                size: {perf.width}×{perf.height}
              </span>
              <span className="col-span-2 truncate" title={perf.deviceLabel ?? "n/a"}>
                device: {perf.deviceLabel ?? "n/a"}
              </span>
            </div>
          ) : (
            <div className="text-slate-500">
              {renderInfo?.state === "error"
                ? `render worker error: ${renderInfo.message ?? "unknown"}`
                : "render worker initializing…"}
            </div>
          )}
          {renderInfo?.state === "error" ? (
            <div className="break-all text-rose-300">{renderInfo.message}</div>
          ) : null}
        </section>

        <section className="space-y-1 border-t border-slate-800 pt-2">
          <div className="flex items-center justify-between">
            <span className="text-slate-100">AssetFS sync read probe</span>
            <button
              type="button"
              onClick={probeOnDemand}
              disabled={!stats || stats.bootState === "error"}
              className="rounded border border-sky-700 bg-sky-900/50 px-2 py-0.5 text-sky-200 hover:bg-sky-800/60 disabled:cursor-not-allowed disabled:opacity-40"
            >
              probe on-demand (background)
            </button>
          </div>
          {probe ? (
            <div className="space-y-0.5 text-slate-400">
              <div className="truncate" title={probe.logicalPath}>
                path: {probe.logicalPath || "(none)"}
              </div>
              <div>
                bytes: {probe.bytes} · elapsed: {probe.elapsedMs} ms
              </div>
              {probe.error ? (
                <div className="break-all text-rose-300">{probe.error}</div>
              ) : (
                <div className="break-all rounded bg-slate-900 p-1 text-emerald-300">
                  {probe.preview}
                </div>
              )}
            </div>
          ) : (
            <div className="text-slate-500">waiting for boot probe…</div>
          )}
        </section>
      </aside>
    </div>
  )
}

export default App
