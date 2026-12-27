import { Cause, Deferred, Effect, Exit, Fiber, Queue, Ref, Schedule, Schema } from "effect"
import type { Scope } from "effect"
import type { OpfsAssetCache } from "./opfs-cache"
import { assetUrl } from "../shared/asset-url"
import { isHigherPriority, PRIORITY_ORDER, priorityRank } from "../shared/protocol"
import type { FetchPriority } from "../shared/protocol"
import { Sha256 } from "../shared/sha256"

export type DownloadErrorCode = "not_found" | "download" | "io" | "quota" | "hash"

export class DownloadError extends Schema.TaggedError<DownloadError>()("DownloadError", {
  message: Schema.String,
  retryable: Schema.Boolean,
  code: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.Int),
}) {}

export interface DownloadEntry {
  readonly sha256: string
  readonly size: number
  readonly key: string
}

interface DownloadProgress {
  written: number
  hash: Sha256
  attempts: number
}

interface TaskRecord {
  readonly entry: DownloadEntry
  priority: FetchPriority
  readonly seq: number
  readonly waiters: Array<Deferred.Deferred<void, DownloadError>>
  readonly progress: DownloadProgress
  queued: boolean
  running: boolean
  preempted: boolean
}

interface QueueItem {
  readonly task: TaskRecord
  readonly priority: FetchPriority
  readonly seq: number
}

interface RunningTask {
  readonly task: TaskRecord
  readonly fiber: Fiber.Fiber<void, DownloadError> | null
}

interface SchedulerState {
  readonly tasks: Map<string, TaskRecord>
  readonly running: Map<string, RunningTask>
  readonly completed: Set<string>
  readonly failed: Map<string, string>
  readonly queues: Record<FetchPriority, Array<QueueItem>>
  readonly heads: Record<FetchPriority, number>
  nextSeq: number
}

export interface RunningDownloadSnapshot {
  readonly sha256: string
  readonly key: string
  readonly priority: FetchPriority
  readonly size: number
  readonly written: number
  readonly attempts: number
}

export interface ManagerSnapshot {
  readonly completed: ReadonlyArray<string>
  readonly running: ReadonlyArray<RunningDownloadSnapshot>
  readonly failed: ReadonlyArray<{ readonly sha256: string; readonly message: string }>
  readonly queued: Record<FetchPriority, number>
}

export interface DownloadManagerOptions {
  readonly baseUrl: string
  readonly cache: OpfsAssetCache
  readonly maxConcurrency: number
  readonly initialReady: Iterable<string>
  readonly onObjectReady?: (sha256: string) => void
  readonly onObjectError?: (sha256: string, error: DownloadError) => void
}

export interface DownloadManagerShape {
  readonly ensure: (
    entry: DownloadEntry,
    priority: FetchPriority
  ) => Effect.Effect<void, DownloadError>
  readonly submit: (entry: DownloadEntry, priority: FetchPriority) => Effect.Effect<void>
  readonly isReady: (sha256: string) => Effect.Effect<boolean>
  readonly snapshot: () => Effect.Effect<ManagerSnapshot>
}

function toDownloadError(cause: unknown, context: string): DownloadError {
  if (cause instanceof DownloadError) {
    return cause
  }
  if (cause instanceof DOMException && cause.name === "QuotaExceededError") {
    return new DownloadError({
      message: `${context}: storage quota exceeded`,
      retryable: false,
      code: "quota",
    })
  }
  const message = cause instanceof Error ? cause.message : String(cause)
  return new DownloadError({ message: `${context}: ${message}`, retryable: true, code: "download" })
}

function emptyQueues(): Record<FetchPriority, Array<QueueItem>> {
  return { onDemand: [], boot: [], background: [] }
}

function emptyHeads(): Record<FetchPriority, number> {
  return { onDemand: 0, boot: 0, background: 0 }
}

function makeRetrySchedule(task: TaskRecord) {
  return Schedule.min([Schedule.exponential("250 millis"), Schedule.spaced("5 seconds")]).pipe(
    Schedule.jittered,
    Schedule.upTo({ times: 4 }),
    Schedule.setInputType<DownloadError>(),
    Schedule.while(({ input }) => input.retryable && !task.preempted)
  )
}

async function streamResponseToOpfs(
  response: Response,
  handle: FileSystemSyncAccessHandle,
  progress: DownloadProgress,
  entry: DownloadEntry,
  signal: AbortSignal
): Promise<void> {
  const body = response.body
  if (body) {
    const reader = body.getReader()
    try {
      while (true) {
        if (signal.aborted) {
          throw new DOMException("aborted", "AbortError")
        }
        const { done, value } = await reader.read()
        if (done) {
          break
        }
        if (!value || value.byteLength === 0) {
          continue
        }
        if (progress.written + value.byteLength > entry.size) {
          throw new DownloadError({
            message: `response for ${entry.key} exceeds manifest size ${entry.size}`,
            retryable: false,
            code: "download",
          })
        }
        let offset = 0
        while (offset < value.byteLength) {
          const chunk = value.subarray(offset)
          const written = handle.write(chunk, { at: progress.written })
          if (written <= 0) {
            throw new Error("OPFS write returned 0 bytes")
          }
          progress.hash.update(chunk.subarray(0, written))
          progress.written += written
          offset += written
        }
      }
    } finally {
      try {
        reader.releaseLock()
      } catch {
        // Reader already released.
      }
    }
  }
  if (progress.written !== entry.size) {
    throw new DownloadError({
      message: `short response for ${entry.key}: ${progress.written}/${entry.size}`,
      retryable: true,
      code: "download",
    })
  }
}

function downloadAttempt(
  task: TaskRecord,
  baseUrl: string,
  cache: OpfsAssetCache
): Effect.Effect<void, DownloadError, Scope.Scope> {
  return Effect.gen(function* () {
    const entry = task.entry
    const progress = task.progress
    const handle = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => cache.openWriteHandle(entry.sha256),
        catch: (cause) => toDownloadError(cause, "OPFS open failed"),
      }),
      (openHandle) =>
        Effect.sync(() => {
          try {
            openHandle.flush()
          } catch {
            // Best effort.
          }
          try {
            openHandle.close()
          } catch {
            // Already closed.
          }
        })
    )

    yield* Effect.sync(() => {
      const size = handle.getSize()
      if (size < progress.written) {
        progress.written = 0
        progress.hash = new Sha256()
      }
      if (size !== progress.written) {
        handle.truncate(progress.written)
      }
      progress.attempts += 1
    })

    const startOffset = progress.written
    const requestInit: RequestInit = {
      headers: startOffset > 0 ? { Range: `bytes=${startOffset}-` } : undefined,
    }
    const response = yield* Effect.tryPromise({
      try: (signal) =>
        fetch(assetUrl(baseUrl, entry.key), {
          ...requestInit,
          signal,
        }),
      catch: (cause) => toDownloadError(cause, `fetch ${entry.key} failed`),
    })

    const status = response.status
    if (status === 200) {
      if (progress.written > 0) {
        yield* Effect.sync(() => {
          progress.written = 0
          progress.hash = new Sha256()
          handle.truncate(0)
        })
      }
    } else if (status === 206) {
      const contentRange = response.headers.get("content-range")
      const match = contentRange ? /^bytes (\d+)-/.exec(contentRange) : null
      if (match && Number(match[1]) !== progress.written) {
        yield* Effect.sync(() => {
          progress.written = 0
          progress.hash = new Sha256()
          handle.truncate(0)
        })
        return yield* Effect.fail(
          new DownloadError({
            message: `unexpected Content-Range for ${entry.key}: ${contentRange}`,
            retryable: true,
            code: "download",
          })
        )
      }
    } else if (status === 416) {
      if (progress.written !== entry.size) {
        yield* Effect.sync(() => {
          progress.written = 0
          progress.hash = new Sha256()
          handle.truncate(0)
        })
        return yield* Effect.fail(
          new DownloadError({
            message: `HTTP 416 for ${entry.key} at offset ${progress.written}`,
            retryable: true,
            status,
            code: "download",
          })
        )
      }
    } else {
      const retryable = status === 408 || status === 429 || status >= 500
      return yield* Effect.fail(
        new DownloadError({
          message: `HTTP ${status} for ${entry.key}`,
          retryable,
          status,
          code: "download",
        })
      )
    }

    if (status !== 416) {
      yield* Effect.tryPromise({
        try: (signal) => streamResponseToOpfs(response, handle, progress, entry, signal),
        catch: (cause) => toDownloadError(cause, `stream ${entry.key} failed`),
      })
    }

    yield* Effect.sync(() => {
      handle.flush()
    })
    const digest = yield* Effect.sync(() => progress.hash.digestHex())
    if (digest !== entry.sha256) {
      yield* Effect.sync(() => {
        progress.written = 0
        progress.hash = new Sha256()
        handle.truncate(0)
      })
      return yield* Effect.fail(
        new DownloadError({
          message: `sha256 mismatch for ${entry.key}: expected ${entry.sha256}, got ${digest}`,
          retryable: true,
          code: "hash",
        })
      )
    }
  })
}

export function createDownloadManager(
  options: DownloadManagerOptions
): Effect.Effect<DownloadManagerShape, never, Scope.Scope> {
  const { baseUrl, cache, maxConcurrency } = options
  const concurrency = Math.max(1, Math.floor(maxConcurrency) || 1)

  return Effect.gen(function* () {
    const events = yield* Queue.unbounded<void>()
    const stateRef = yield* Ref.make<SchedulerState>({
      tasks: new Map(),
      running: new Map(),
      completed: new Set(options.initialReady),
      failed: new Map(),
      queues: emptyQueues(),
      heads: emptyHeads(),
      nextSeq: 0,
    })

    const signalPump = Effect.gen(function* () {
      yield* Queue.offer(events, undefined)
    })

    const register = (
      entry: DownloadEntry,
      priority: FetchPriority,
      waiter: Deferred.Deferred<void, DownloadError> | null
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        const result = yield* Ref.modify(stateRef, (state) => {
          if (state.completed.has(entry.sha256)) {
            return ["completed" as const, state] as const
          }
          const existing = state.tasks.get(entry.sha256)
          if (existing) {
            if (waiter) {
              existing.waiters.push(waiter)
            }
            if (isHigherPriority(priority, existing.priority)) {
              existing.priority = priority
              if (existing.queued) {
                const queues: Record<FetchPriority, Array<QueueItem>> = {
                  ...state.queues,
                  [priority]: [
                    ...state.queues[priority],
                    { task: existing, priority, seq: existing.seq },
                  ],
                }
                const failed = new Map(state.failed)
                failed.delete(entry.sha256)
                return ["queued" as const, { ...state, queues, failed }] as const
              }
              const failed = new Map(state.failed)
              failed.delete(entry.sha256)
              return ["queued" as const, { ...state, failed }] as const
            }
            return ["queued" as const, state] as const
          }
          const task: TaskRecord = {
            entry,
            priority,
            seq: state.nextSeq,
            waiters: waiter ? [waiter] : [],
            progress: { written: 0, hash: new Sha256(), attempts: 0 },
            queued: true,
            running: false,
            preempted: false,
          }
          const tasks = new Map(state.tasks)
          tasks.set(entry.sha256, task)
          const queues: Record<FetchPriority, Array<QueueItem>> = {
            ...state.queues,
            [priority]: [...state.queues[priority], { task, priority, seq: task.seq }],
          }
          const failed = new Map(state.failed)
          failed.delete(entry.sha256)
          return [
            "queued" as const,
            { ...state, tasks, queues, failed, nextSeq: state.nextSeq + 1 },
          ] as const
        })
        if (result === "completed") {
          if (waiter) {
            yield* Deferred.succeed(waiter, undefined)
          }
          return
        }
        yield* signalPump
      })

    const ensure = (
      entry: DownloadEntry,
      priority: FetchPriority
    ): Effect.Effect<void, DownloadError> =>
      Effect.gen(function* () {
        const waiter = yield* Deferred.make<void, DownloadError>()
        yield* register(entry, priority, waiter)
        yield* Deferred.await(waiter)
      })

    const submit = (entry: DownloadEntry, priority: FetchPriority): Effect.Effect<void> =>
      register(entry, priority, null)

    const onTaskSuccess = (task: TaskRecord): Effect.Effect<void> =>
      Effect.gen(function* () {
        const sha = task.entry.sha256
        yield* Effect.tryPromise({
          try: () => cache.markVerified(sha, task.entry.size),
          catch: (cause) => toDownloadError(cause, "cache metadata write failed"),
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning(`asset cache metadata update failed: ${error.message}`)
          )
        )
        const waiters = yield* Ref.modify(stateRef, (state) => {
          const running = new Map(state.running)
          running.delete(sha)
          const tasks = new Map(state.tasks)
          const finished = tasks.get(sha)
          tasks.delete(sha)
          const completed = new Set(state.completed)
          completed.add(sha)
          const failed = new Map(state.failed)
          failed.delete(sha)
          return [finished?.waiters ?? [], { ...state, running, tasks, completed, failed }] as const
        })
        for (const waiter of waiters) {
          yield* Deferred.succeed(waiter, undefined)
        }
        options.onObjectReady?.(sha)
        yield* Effect.logDebug(`asset ready: ${task.entry.key}`)
        yield* signalPump
      })

    const onTaskFailure = (task: TaskRecord, error: DownloadError): Effect.Effect<void> =>
      Effect.gen(function* () {
        const sha = task.entry.sha256
        const waiters = yield* Ref.modify(stateRef, (state) => {
          const running = new Map(state.running)
          running.delete(sha)
          const tasks = new Map(state.tasks)
          const finished = tasks.get(sha)
          tasks.delete(sha)
          const failed = new Map(state.failed)
          failed.set(sha, error.message)
          return [finished?.waiters ?? [], { ...state, running, tasks, failed }] as const
        })
        for (const waiter of waiters) {
          yield* Deferred.fail(waiter, error)
        }
        yield* Effect.tryPromise({
          try: () => cache.removeObject(sha),
          catch: (cause) => toDownloadError(cause, "cache cleanup failed"),
        }).pipe(
          Effect.catch((cleanupError) =>
            Effect.logWarning(`asset cache cleanup failed: ${cleanupError.message}`)
          )
        )
        options.onObjectError?.(sha, error)
        yield* Effect.logWarning(`asset download failed: ${task.entry.key}: ${error.message}`)
        yield* signalPump
      })

    const requeueTask = (task: TaskRecord): Effect.Effect<void> =>
      Effect.gen(function* () {
        const sha = task.entry.sha256
        yield* Ref.update(stateRef, (state) => {
          const running = new Map(state.running)
          running.delete(sha)
          task.running = false
          task.queued = true
          const queues: Record<FetchPriority, Array<QueueItem>> = {
            ...state.queues,
            [task.priority]: [
              ...state.queues[task.priority],
              { task, priority: task.priority, seq: task.seq },
            ],
          }
          return { ...state, running, queues }
        })
        yield* signalPump
      })

    const runTask = (task: TaskRecord): Effect.Effect<void, DownloadError, Scope.Scope> => {
      const download = Effect.retry(
        downloadAttempt(task, baseUrl, cache).pipe(
          // Close the OPFS write handle before onExit notifies waiters; an
          // open write handle holds the file's sync-access lock, so the next
          // sync read (e.g. memory image during boot) would fail.
          Effect.scoped,
          Effect.tapError((error) =>
            Effect.logWarning(`download attempt failed ${task.entry.key}: ${error.message}`)
          )
        ),
        makeRetrySchedule(task)
      )
      return Effect.onExit(download, (exit) =>
        Effect.gen(function* () {
          if (Exit.isSuccess(exit)) {
            yield* onTaskSuccess(task)
            return
          }
          if (task.preempted || Exit.hasInterrupts(exit)) {
            task.preempted = false
            yield* requeueTask(task)
            return
          }
          const squashed = Cause.squash(exit.cause)
          const error =
            squashed instanceof DownloadError
              ? squashed
              : new DownloadError({
                  message: squashed instanceof Error ? squashed.message : String(squashed),
                  retryable: false,
                  code: "download",
                })
          yield* onTaskFailure(task, error)
        })
      ).pipe(Effect.ignore)
    }

    type RefillDecision =
      | { readonly kind: "idle" }
      | { readonly kind: "preempt"; readonly victim: TaskRecord }
      | { readonly kind: "start"; readonly task: TaskRecord }

    const refill: Effect.Effect<void, never, Scope.Scope> = Effect.gen(function* () {
      while (true) {
        const decision = yield* Ref.modify(
          stateRef,
          (state): readonly [RefillDecision, SchedulerState] => {
            const newHeads: Record<FetchPriority, number> = { ...state.heads }
            let top: TaskRecord | null = null
            for (const priority of PRIORITY_ORDER) {
              const queue = state.queues[priority]
              let head = newHeads[priority]
              while (head < queue.length) {
                const item = queue[head]
                const candidate = item.task
                if (
                  candidate.queued &&
                  !candidate.running &&
                  candidate.priority === priority &&
                  !state.completed.has(candidate.entry.sha256)
                ) {
                  top = candidate
                  break
                }
                head++
              }
              newHeads[priority] = head
              if (top) {
                break
              }
            }
            const stateWithHeads: SchedulerState = { ...state, heads: newHeads }
            if (!top) {
              return [{ kind: "idle" as const }, stateWithHeads] as const
            }

            const topPriority = top.priority
            if (state.running.size >= concurrency) {
              let victim: TaskRecord | null = null
              for (const { task } of state.running.values()) {
                if (
                  !victim ||
                  priorityRank(task.priority) > priorityRank(victim.priority) ||
                  (priorityRank(task.priority) === priorityRank(victim.priority) &&
                    task.seq > victim.seq)
                ) {
                  victim = task
                }
              }
              if (victim && isHigherPriority(topPriority, victim.priority)) {
                victim.preempted = true
                return [{ kind: "preempt", victim }, stateWithHeads]
              }
              return [{ kind: "idle" }, stateWithHeads]
            }

            newHeads[topPriority] = newHeads[topPriority] + 1
            top.queued = false
            top.running = true
            const running = new Map(state.running)
            running.set(top.entry.sha256, { task: top, fiber: null })
            return [
              { kind: "start", task: top },
              { ...stateWithHeads, heads: newHeads, running },
            ]
          }
        )

        if (decision.kind === "idle") {
          return
        }

        if (decision.kind === "preempt") {
          const fiber = yield* Ref.get(stateRef).pipe(
            Effect.map((state) => state.running.get(decision.victim.entry.sha256)?.fiber ?? null)
          )
          if (fiber) {
            yield* Fiber.interrupt(fiber)
            continue
          }
          decision.victim.preempted = false
          return
        }

        const fiber = yield* Effect.forkScoped(runTask(decision.task))
        yield* Ref.update(stateRef, (state) => {
          const current = state.running.get(decision.task.entry.sha256)
          if (!current || current.task !== decision.task) {
            return state
          }
          const running = new Map(state.running)
          running.set(decision.task.entry.sha256, { task: decision.task, fiber })
          return { ...state, running }
        })
      }
    })

    const pump = Effect.gen(function* () {
      while (true) {
        yield* refill
        yield* Queue.take(events)
      }
    })
    yield* Effect.forkScoped(pump)

    const snapshot = (): Effect.Effect<ManagerSnapshot> =>
      Effect.sync(() => {
        const state = Ref.getUnsafe(stateRef)
        const queued: Record<FetchPriority, number> = { onDemand: 0, boot: 0, background: 0 }
        for (const task of state.tasks.values()) {
          if (task.queued && !task.running && !state.completed.has(task.entry.sha256)) {
            queued[task.priority] += 1
          }
        }
        return {
          completed: [...state.completed],
          running: [...state.running.values()].map(({ task }) => ({
            sha256: task.entry.sha256,
            key: task.entry.key,
            priority: task.priority,
            size: task.entry.size,
            written: task.progress.written,
            attempts: task.progress.attempts,
          })),
          failed: [...state.failed.entries()].slice(-50).map(([sha256, message]) => ({
            sha256,
            message,
          })),
          queued,
        }
      })

    const isReady = (sha256: string): Effect.Effect<boolean> =>
      Effect.sync(() => Ref.getUnsafe(stateRef).completed.has(sha256))

    return {
      ensure,
      submit,
      isReady,
      snapshot,
    }
  })
}
