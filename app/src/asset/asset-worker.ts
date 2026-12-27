import { assetUrl, manifestUrl } from "../shared/asset-url"
import {
  buildManifestIndex,
  normalizeLogicalPath,
  parseManifestJson,
} from "../shared/manifest"
import type { ManifestIndex, ManifestObject } from "../shared/manifest"
import {
  BOOT_STATE_ERROR,
  BOOT_STATE_READY,
  isHigherPriority,
  priorityRank,
  READ_ERROR_BAD_REQUEST,
  READ_ERROR_DOWNLOAD_FAILED,
  READ_ERROR_IO,
  READ_ERROR_UNKNOWN_PATH,
  SharedReadControl,
  SYNC_IO_CHUNK_BYTES,
} from "../shared/protocol"
import type {
  AssetPortToGameMessage,
  DownloadStats,
  FetchPriority,
  GamePortToAssetMessage,
  ToAssetWorkerMessage,
  WorkerInitConfig,
} from "../shared/protocol"
import { Sha256 } from "../shared/sha256"
import { OpfsAssetCache } from "./opfs-cache"

const [STATS_MS, MAX_RETRIES, RETRY_BASE, RETRY_MAX] = [250, 4, 250, 5000]
const EMPTY_QUEUED = { onDemand: 0, boot: 0, background: 0 }
type Entry = Pick<ManifestObject, "sha256" | "size" | "key">
type Waiter = readonly [() => void, (err: Error) => void]
interface Task {
  readonly entry: Entry
  readonly waiters: Array<Waiter>
  priority: FetchPriority
  active: boolean
}

let [gen, concurrency] = [0, 3]
let baseUrl = ""
let index: ManifestIndex | null = null
let cache: OpfsAssetCache | null = null
let assetPort: MessagePort | null = null
let control: SharedReadControl | null = null
let genCtrl = new AbortController()
let statsTimer: ReturnType<typeof setTimeout> | null = null
let bootState: DownloadStats["bootState"] = "loading"
let bootError: string | null = null
const tasks = new Map<string, Task>()
const completed = new Set<string>()
const pendingReads: Array<GamePortToAssetMessage> = []

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function sendGame(msg: AssetPortToGameMessage): void {
  assetPort?.postMessage(msg)
}

function settle(task: Task, err?: Error): void {
  const sha = task.entry.sha256
  tasks.delete(sha)
  if (err) {
    task.waiters.forEach(([, rej]) => rej(err))
    sendGame({ type: "objectError", sha256: sha, message: err.message })
    return
  }
  completed.add(sha)
  task.waiters.forEach(([res]) => res())
  sendGame({ type: "objectReady", sha256: sha })
}

async function runTask(
  g: number,
  task: Task,
  opfs: OpfsAssetCache
): Promise<void> {
  const { sha256: sha, key, size } = task.entry
  const { signal } = genCtrl
  try {
    for (let retry = 0; ; retry += 1) {
      try {
        const hash = new Sha256()
        const res = await fetch(assetUrl(baseUrl, key), { signal })
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} ${key}`)
        }
        const got = await opfs.writeStream(sha, size, res.body, (sl) => {
          hash.update(sl)
        })
        if (got !== size || hash.digestHex() !== sha) {
          throw new Error(`corrupt ${key}: ${got}/${size}`)
        }
        break
      } catch (error) {
        if (g !== gen || signal.aborted) {
          return
        }
        const msg = errMsg(error)
        const quota =
          error instanceof DOMException && error.name === "QuotaExceededError"
        if (quota || /^HTTP 4(?!08|29)/.test(msg) || retry >= MAX_RETRIES) {
          settle(task, new Error(`download ${key}: ${msg}`))
          await opfs.removeObject(sha).catch(() => undefined)
          return
        }
        const delay = Math.min(RETRY_BASE * 2 ** retry, RETRY_MAX)
        await new Promise<void>((r) => {
          setTimeout(r, delay)
        })
      }
    }
    if (g === gen) {
      settle(task)
    }
  } finally {
    task.active = false
    if (g === gen) {
      pump()
    }
  }
}

function pump(): void {
  const [g, opfs] = [gen, cache]
  while (g === gen && opfs) {
    let running = 0
    let next: Task | null = null
    for (const t of tasks.values()) {
      if (t.active) {
        running += 1
      } else if (
        !next ||
        priorityRank(t.priority) < priorityRank(next.priority)
      ) {
        next = t
      }
    }
    if (!next || (running >= concurrency && next.priority !== "onDemand")) {
      return
    }
    next.active = true
    void runTask(g, next, opfs)
  }
}

function enqueue(entry: Entry, priority: FetchPriority): Promise<void> {
  if (completed.has(entry.sha256)) {
    return Promise.resolve()
  }
  let task = tasks.get(entry.sha256)
  if (!task) {
    task = { entry, priority, waiters: [], active: false }
    tasks.set(entry.sha256, task)
  } else if (isHigherPriority(priority, task.priority)) {
    task.priority = priority
  }
  const p = new Promise<void>((res, rej) => {
    task.waiters.push([res, rej])
  })
  pump()
  return p
}

async function processRead(msg: GamePortToAssetMessage): Promise<void> {
  const [idx, opfs, ctrl] = [index, cache, control]
  if (!idx || !opfs || !ctrl) {
    pendingReads.push(msg)
    return
  }
  const { requestId, kind, id, offset, length } = msg
  function failRead(errorCode: number): void {
    ctrl?.completeRequest(requestId, { status: "error", errorCode })
  }
  const bad =
    !Number.isInteger(offset) ||
    offset < 0 ||
    !Number.isInteger(length) ||
    length < 0 ||
    length > SYNC_IO_CHUNK_BYTES
  const entry = bad
    ? undefined
    : kind === "asset"
      ? idx.assetByPath.get(normalizeLogicalPath(id))
      : kind === "wasm"
        ? idx.wasmById.get(id)
        : idx.manifest.wasm.find((w) => w.memoryImage?.sha256 === id)
            ?.memoryImage
  if (bad || !entry) {
    failRead(bad ? READ_ERROR_BAD_REQUEST : READ_ERROR_UNKNOWN_PATH)
    return
  }
  let stage = READ_ERROR_DOWNLOAD_FAILED
  try {
    await enqueue(entry, "onDemand")
    stage = READ_ERROR_IO
    const len = Math.min(length, Math.max(0, entry.size - offset))
    const bytes = await opfs.readRange(entry.sha256, offset, len)
    ctrl.dataBytes.set(bytes)
    ctrl.completeRequest(requestId, {
      status: "ready",
      bytes: bytes.byteLength,
    })
  } catch {
    failRead(stage)
  }
}

function emitStats(g: number): void {
  const idx = index
  if (g !== gen || !idx) {
    return
  }
  let [done, critDone, bytesTotal, bytesDone] = [0, 0, 0, 0]
  for (const [sha, o] of idx.objectsBySha) {
    bytesTotal += o.size
    if (completed.has(sha)) {
      done += 1
      bytesDone += o.size
      critDone += o.priority === "critical" ? 1 : 0
    }
  }
  const stats: DownloadStats = {
    release: idx.manifest.release,
    bootState,
    bootError,
    objectsTotal: idx.objectsBySha.size,
    objectsCompleted: done,
    criticalTotal: idx.criticalShas.length,
    criticalCompleted: critDone,
    backgroundTotal: idx.backgroundShas.length,
    backgroundCompleted: done - critDone,
    bytesTotal,
    bytesCompleted: bytesDone,
    bytesInFlight: 0,
    cacheHits: 0,
    onDemandReads: 0,
    active: [],
    failed: [],
    queued: EMPTY_QUEUED,
    storageUsageBytes: 0,
    storageQuotaBytes: 0,
    updatedAt: Date.now(),
  }
  postMessage({ type: "stats", stats })
  statsTimer = setTimeout(() => emitStats(g), STATS_MS)
}

function resetWorker(): void {
  gen += 1
  genCtrl.abort()
  genCtrl = new AbortController()
  clearTimeout(statsTimer ?? undefined)
  statsTimer = null
  tasks.clear()
  completed.clear()
  pendingReads.length = 0
  cache?.closeAllReadHandles()
  ;[cache, index] = [null, null]
}

async function initService(g: number, cfg: WorkerInitConfig): Promise<void> {
  const res = await fetch(manifestUrl(cfg.assetBaseUrl), { cache: "no-cache" })
  if (!res.ok) {
    throw new Error(`manifest load failed: HTTP ${res.status}`)
  }
  const manifest = parseManifestJson(await res.text())
  const idx = buildManifestIndex(manifest)
  const opfs = new OpfsAssetCache()
  const readyShas = await opfs.initialize(idx.objectsBySha)
  if (g !== gen) {
    opfs.closeAllReadHandles()
    return
  }
  baseUrl = cfg.assetBaseUrl
  concurrency = Math.max(1, Math.floor(cfg.maxConcurrency ?? 3) || 1)
  ;[index, cache, bootState, bootError] = [
    idx,
    opfs,
    "downloading-critical",
    null,
  ]
  readyShas.forEach((sha) => completed.add(sha))
  sendGame({ type: "manifest", manifest, readyShas })
  postMessage({ type: "ready", release: manifest.release })
  pendingReads.splice(0).forEach((m) => {
    void processRead(m)
  })
  emitStats(g)
  const objects = [...idx.objectsBySha.values()]
  const crit = objects.flatMap((o) =>
    o.priority === "critical" ? [enqueue(o, "boot")] : []
  )
  const bad = (await Promise.allSettled(crit)).find(
    (r) => r.status === "rejected"
  )
  if (g !== gen) {
    return
  }
  if (bad) {
    ;[bootState, bootError] = ["error", errMsg(bad.reason)]
    control?.setBootState(BOOT_STATE_ERROR)
    sendGame({ type: "bootError", message: bootError })
    return
  }
  bootState = "ready"
  control?.setBootState(BOOT_STATE_READY)
  sendGame({ type: "bootReady" })
  for (const o of objects) {
    if (o.priority === "background") {
      void enqueue(o, "background").catch(() => undefined)
    }
  }
}

addEventListener("message", (event: MessageEvent<ToAssetWorkerMessage>) => {
  const msg = event.data
  if (msg.type === "destroy") {
    control?.setBootState(BOOT_STATE_ERROR)
    resetWorker()
    return
  }
  if (msg.type !== "init") {
    return
  }
  resetWorker()
  const g = gen
  control = new SharedReadControl(msg.control)
  assetPort = msg.assetPort
  assetPort.onmessage = (ev: MessageEvent<GamePortToAssetMessage>) => {
    void processRead(ev.data)
  }
  assetPort.start()
  void initService(g, msg.config).catch((error: unknown) => {
    if (g !== gen) {
      return
    }
    const text = errMsg(error)
    control?.setBootState(BOOT_STATE_ERROR)
    sendGame({ type: "bootError", message: text })
    sendGame({ type: "fatal", message: text })
    postMessage({ type: "fatal", message: text })
  })
})
