import { Context, Effect, Layer, ManagedRuntime, Ref, Result, Schema } from "effect"
import { manifestUrl } from "../shared/asset-url"
import { buildManifestIndex, normalizeLogicalPath, parseManifestJson } from "../shared/manifest"
import type { AssetManifest, ManifestIndex } from "../shared/manifest"
import {
  BOOT_STATE_ERROR,
  BOOT_STATE_READY,
  READ_ERROR_BAD_REQUEST,
  READ_ERROR_DOWNLOAD_FAILED,
  READ_ERROR_IO,
  READ_ERROR_UNKNOWN_PATH,
  SharedReadControl,
  SYNC_IO_CHUNK_BYTES,
} from "../shared/protocol"
import type {
  AssetPortToGameMessage,
  AssetWorkerToMainMessage,
  DownloadStats,
  GamePortToAssetMessage,
  SyncReadKind,
  ToAssetWorkerMessage,
  WorkerInitConfig,
} from "../shared/protocol"
import { createDownloadManager, DownloadError } from "./download-manager"
import type { DownloadEntry } from "./download-manager"
import { OpfsAssetCache, readStorageStats } from "./opfs-cache"

class AssetInitError extends Schema.TaggedError<AssetInitError>()("AssetInitError", {
  message: Schema.String,
}) {}

interface AssetServiceShape {
  readonly readRange: (
    kind: SyncReadKind,
    id: string,
    offset: number,
    length: number
  ) => Effect.Effect<Uint8Array, DownloadError>
}

export class AssetService extends Context.Service<AssetService, AssetServiceShape>()(
  "portal2web/AssetService"
) {}

interface RuntimeState {
  readonly bootState: DownloadStats["bootState"]
  readonly bootError: string | null
  readonly onDemandReads: number
}

function entryForSha(index: ManifestIndex, sha: string): DownloadEntry {
  const obj = index.objectsBySha.get(sha)
  if (!obj) {
    throw new Error(`manifest index missing sha256 ${sha}`)
  }
  return entryFromObject(obj)
}

interface AssetServiceLayerConfig {
  readonly baseUrl: string
  readonly maxConcurrency: number
  readonly assetPort: MessagePort
  readonly control: SharedReadControl
  readonly postToMain: (message: AssetWorkerToMainMessage) => void
}

function toInitError(cause: unknown, context: string): AssetInitError {
  const message = cause instanceof Error ? cause.message : String(cause)
  return new AssetInitError({ message: `${context}: ${message}` })
}

function entryFromObject(obj: {
  readonly sha256: string
  readonly size: number
  readonly key: string
}): DownloadEntry {
  return { sha256: obj.sha256, size: obj.size, key: obj.key }
}

function findMemoryImage(index: ManifestIndex, sha256: string): DownloadEntry | null {
  const wasm = index.manifest.wasm.find((entry) => entry.memoryImage?.sha256 === sha256)
  const image = wasm?.memoryImage
  return image ? entryFromObject(image) : null
}

function classifyReadError(error: unknown): number {
  if (error instanceof DownloadError) {
    if (error.code === "not_found") {
      return READ_ERROR_UNKNOWN_PATH
    }
    if (error.code === "io" || error.code === "hash") {
      return READ_ERROR_IO
    }
    if (error.code === "download" || error.code === "quota") {
      return READ_ERROR_DOWNLOAD_FAILED
    }
    if (error.code === "bad_request") {
      return READ_ERROR_BAD_REQUEST
    }
  }
  return READ_ERROR_IO
}

function fetchManifest(baseUrl: string): Effect.Effect<AssetManifest, AssetInitError> {
  return Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: (signal) => fetch(manifestUrl(baseUrl), { signal, cache: "no-cache" }),
      catch: (cause) => toInitError(cause, "manifest fetch failed"),
    })
    if (!response.ok) {
      return yield* Effect.fail(
        new AssetInitError({ message: `manifest fetch failed: HTTP ${response.status}` })
      )
    }
    const text = yield* Effect.tryPromise({
      try: () => response.text(),
      catch: (cause) => toInitError(cause, "manifest read failed"),
    })
    return yield* Effect.try({
      try: () => parseManifestJson(text),
      catch: (cause) => toInitError(cause, "manifest validation failed"),
    })
  })
}

function makeAssetServiceLayer(
  config: AssetServiceLayerConfig
): Layer.Layer<AssetService, AssetInitError> {
  return Layer.effect(
    AssetService,
    Effect.gen(function* () {
      const manifest = yield* fetchManifest(config.baseUrl)
      const index: ManifestIndex = buildManifestIndex(manifest)

      const cache = new OpfsAssetCache()
      const cacheResult = yield* Effect.tryPromise({
        try: async () => {
          await cache.open()
          return cache.initialize(manifest)
        },
        catch: (cause) => toInitError(cause, "OPFS cache initialization failed"),
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => cache.closeAllReadHandles()))

      const runtimeRef = yield* Ref.make<RuntimeState>({
        bootState: "downloading-critical",
        bootError: null,
        onDemandReads: 0,
      })

      const manager = yield* createDownloadManager({
        baseUrl: config.baseUrl,
        cache,
        maxConcurrency: config.maxConcurrency,
        initialReady: cacheResult.readyShas,
        onObjectReady: (sha256) => {
          config.assetPort.postMessage({
            type: "objectReady",
            sha256,
          } satisfies AssetPortToGameMessage)
        },
        onObjectError: (sha256, error) => {
          config.assetPort.postMessage({
            type: "objectError",
            sha256,
            message: error.message,
          } satisfies AssetPortToGameMessage)
        },
      })

      config.assetPort.postMessage({
        type: "manifest",
        manifest,
        readyShas: cacheResult.readyShas,
      } satisfies AssetPortToGameMessage)
      config.postToMain({ type: "ready", release: manifest.release })

      yield* Effect.logInfo(
        `manifest loaded release=${manifest.release} objects=${index.objectsBySha.size} critical=${index.criticalShas.length} background=${index.backgroundShas.length} cacheHits=${cacheResult.cacheHits} removed=${cacheResult.removedEntries}`
      )

      const totalBytes = [...index.objectsBySha.values()].reduce((sum, obj) => sum + obj.size, 0)

      const computeStats = (): Effect.Effect<DownloadStats> =>
        Effect.gen(function* () {
          const snapshot = yield* manager.snapshot()
          const storage = yield* Effect.promise(() =>
            readStorageStats().catch(() => ({ usageBytes: 0, quotaBytes: 0 }))
          )
          const runtimeState = yield* Ref.get(runtimeRef)
          const completed = new Set(snapshot.completed)
          let criticalCompleted = 0
          let bytesCompleted = 0
          for (const sha of index.objectsBySha.keys()) {
            if (completed.has(sha)) {
              const size = index.objectsBySha.get(sha)?.size ?? 0
              bytesCompleted += size
              if (index.criticalShas.includes(sha)) {
                criticalCompleted += 1
              }
            }
          }
          let backgroundCompleted = 0
          for (const sha of index.backgroundShas) {
            if (completed.has(sha)) {
              backgroundCompleted += 1
            }
          }
          let objectsCompleted = 0
          for (const sha of index.objectsBySha.keys()) {
            if (completed.has(sha)) {
              objectsCompleted += 1
            }
          }
          let bytesInFlight = 0
          for (const running of snapshot.running) {
            bytesInFlight += Math.min(running.written, running.size)
          }
          const failed = snapshot.failed.map((item) => ({
            sha256: item.sha256,
            key: index.objectsBySha.get(item.sha256)?.key ?? "unknown",
            message: item.message,
          }))
          return {
            release: manifest.release,
            bootState: runtimeState.bootState,
            bootError: runtimeState.bootError,
            objectsTotal: index.objectsBySha.size,
            objectsCompleted,
            criticalTotal: index.criticalShas.length,
            criticalCompleted,
            backgroundTotal: index.backgroundShas.length,
            backgroundCompleted,
            bytesTotal: totalBytes,
            bytesCompleted,
            bytesInFlight,
            cacheHits: cacheResult.cacheHits,
            onDemandReads: runtimeState.onDemandReads,
            active: snapshot.running.map((running) => ({
              ...running,
              logicalPath: index.shaToLogicalPaths.get(running.sha256)?.[0],
            })),
            failed,
            queued: snapshot.queued,
            storageUsageBytes: storage.usageBytes,
            storageQuotaBytes: storage.quotaBytes,
            updatedAt: Date.now(),
          }
        })

      const readRange = (
        kind: SyncReadKind,
        id: string,
        offset: number,
        length: number
      ): Effect.Effect<Uint8Array, DownloadError> =>
        Effect.gen(function* () {
          if (
            !Number.isInteger(offset) ||
            offset < 0 ||
            !Number.isInteger(length) ||
            length < 0 ||
            length > SYNC_IO_CHUNK_BYTES
          ) {
            return yield* Effect.fail(
              new DownloadError({
                message: `invalid read request: offset=${offset} length=${length}`,
                retryable: false,
                code: "bad_request",
              })
            )
          }
          const entry =
            kind === "asset"
              ? index.assetByPath.get(normalizeLogicalPath(id))
              : kind === "wasm"
                ? index.wasmById.get(id)
                : findMemoryImage(index, id)
          if (!entry) {
            return yield* Effect.fail(
              new DownloadError({
                message: `not in manifest: ${kind}:${id}`,
                retryable: false,
                code: "not_found",
              })
            )
          }
          yield* Ref.update(runtimeRef, (state) => ({
            ...state,
            onDemandReads: state.onDemandReads + 1,
          }))
          yield* manager.ensure(entryFromObject(entry), "onDemand")
          if (offset >= entry.size || length === 0) {
            return new Uint8Array(0)
          }
          const actualLength = Math.min(length, entry.size - offset)
          return yield* Effect.tryPromise({
            try: () => cache.readRange(entry.sha256, offset, actualLength),
            catch: (cause) =>
              new DownloadError({
                message: `OPFS read failed for ${entry.key}: ${cause instanceof Error ? cause.message : String(cause)}`,
                retryable: false,
                code: "io",
              }),
          })
        })

      yield* Effect.forkScoped(
        Effect.gen(function* () {
          const criticalEntries = index.criticalShas.map((sha) => entryForSha(index, sha))
          if (criticalEntries.length > 0) {
            const results = yield* Effect.all(
              criticalEntries.map((entry) => manager.ensure(entry, "boot")),
              { concurrency: "unbounded", mode: "result" }
            )
            const firstFailure = results.find(Result.isFailure)
            if (firstFailure) {
              const message = firstFailure.failure.message
              yield* Ref.update(runtimeRef, (state): RuntimeState => ({
                ...state,
                bootState: "error",
                bootError: message,
              }))
              config.control.setBootState(BOOT_STATE_ERROR)
              config.assetPort.postMessage({
                type: "bootError",
                message,
              } satisfies AssetPortToGameMessage)
              yield* Effect.logWarning(`critical asset download failed: ${message}`)
              return
            }
          }
          yield* Ref.update(runtimeRef, (state): RuntimeState => ({
            ...state,
            bootState: "ready",
          }))
          config.control.setBootState(BOOT_STATE_READY)
          config.assetPort.postMessage({ type: "bootReady" } satisfies AssetPortToGameMessage)
          yield* Effect.logInfo("critical assets ready; starting background downloads")

          const backgroundEntries = index.backgroundShas.map((sha) => entryForSha(index, sha))
          yield* Effect.forEach(backgroundEntries, (entry) => manager.submit(entry, "background"), {
            discard: true,
          })
        })
      )

      yield* Effect.forkScoped(
        Effect.gen(function* () {
          while (true) {
            const stats = yield* computeStats()
            config.postToMain({ type: "stats", stats })
            yield* Effect.sleep("250 millis")
          }
        })
      )

      return AssetService.of({ readRange })
    })
  )
}

function workerPostToMain(message: AssetWorkerToMainMessage): void {
  self.postMessage(message)
}

function installAssetWorker(): void {
  let runtime: ManagedRuntime.ManagedRuntime<AssetService, AssetInitError> | null = null
  let service: AssetServiceShape | null = null
  let control: SharedReadControl | null = null
  let port: MessagePort | null = null
  const pendingReads: Array<GamePortToAssetMessage> = []

  const processRead = async (message: GamePortToAssetMessage): Promise<void> => {
    if (!runtime || !service || !control) {
      pendingReads.push(message)
      return
    }
    try {
      const bytes = await runtime.runPromise(
        service.readRange(message.kind, message.id, message.offset, message.length)
      )
      if (bytes.byteLength > SYNC_IO_CHUNK_BYTES) {
        throw new Error("read chunk exceeded SAB transfer buffer")
      }
      control.dataBytes.set(bytes)
      control.completeRequest(message.requestId, { status: "ready", bytes: bytes.byteLength })
    } catch (error) {
      control.completeRequest(message.requestId, {
        status: "error",
        errorCode: classifyReadError(error),
      })
    }
  }

  self.addEventListener("message", (event: MessageEvent<ToAssetWorkerMessage>) => {
    const message = event.data
    if (message.type === "destroy") {
      control?.setBootState(BOOT_STATE_ERROR)
      void runtime?.dispose()
      return
    }
    if (message.type !== "init") {
      return
    }
    const init: { config: WorkerInitConfig } = { config: message.config }
    control = new SharedReadControl(message.control)
    port = message.assetPort
    const currentPort = port
    const currentControl = control
    currentPort.onmessage = (event: MessageEvent<GamePortToAssetMessage>) => {
      void processRead(event.data)
    }
    currentPort.start()

    const layer = makeAssetServiceLayer({
      baseUrl: init.config.assetBaseUrl,
      maxConcurrency: init.config.maxConcurrency ?? 3,
      assetPort: currentPort,
      control: currentControl,
      postToMain: workerPostToMain,
    })
    const rt = ManagedRuntime.make(layer)
    runtime = rt
    rt.runPromise(
      Effect.gen(function* () {
        return yield* AssetService
      })
    )
      .then((svc) => {
        service = svc
        for (const pending of pendingReads.splice(0)) {
          void processRead(pending)
        }
      })
      .catch((error: unknown) => {
        const messageText = error instanceof Error ? error.message : String(error)
        currentControl.setBootState(BOOT_STATE_ERROR)
        currentPort.postMessage({
          type: "bootError",
          message: messageText,
        } satisfies AssetPortToGameMessage)
        currentPort.postMessage({
          type: "fatal",
          message: messageText,
        } satisfies AssetPortToGameMessage)
        workerPostToMain({ type: "fatal", message: messageText })
      })
  })
}

installAssetWorker()
