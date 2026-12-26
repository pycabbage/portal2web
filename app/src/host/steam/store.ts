export interface SteamPersistentState {
  achievements: Record<string, boolean>
  stats: Record<string, number>
}

export interface SteamStoreBackend {
  read(): Promise<string | null>
  write(value: string): Promise<void>
}

export class MemorySteamBackend implements SteamStoreBackend {
  value: string | null = null

  async read(): Promise<string | null> {
    return this.value
  }

  async write(value: string): Promise<void> {
    this.value = value
  }
}

/** Optional OPFS persistence for local achievements/stats (Worker only). */
export class OpfsSteamBackend implements SteamStoreBackend {
  readonly fileName: string

  constructor(fileName = "portal2web-steam.json") {
    this.fileName = fileName
  }

  async read(): Promise<string | null> {
    if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) {
      return null
    }
    try {
      const root = await navigator.storage.getDirectory()
      const handle = await root.getFileHandle(this.fileName)
      const file = await handle.getFile()
      return await file.text()
    } catch {
      return null
    }
  }

  async write(value: string): Promise<void> {
    if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) {
      return
    }
    const root = await navigator.storage.getDirectory()
    const handle = await root.getFileHandle(this.fileName, { create: true })
    const writable = await handle.createWritable()
    await writable.write(value)
    await writable.close()
  }
}

type JsonValue = string | number | boolean | null | Array<JsonValue> | { [key: string]: JsonValue }

function isRecord(value: unknown): value is { [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseState(raw: string): SteamPersistentState {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { achievements: {}, stats: {} }
  }
  if (!isRecord(parsed)) {
    return { achievements: {}, stats: {} }
  }
  const achievements: Record<string, boolean> = {}
  if (isRecord(parsed.achievements)) {
    for (const [key, value] of Object.entries(parsed.achievements)) {
      if (typeof value === "boolean") {
        achievements[key] = value
      }
    }
  }
  const stats: Record<string, number> = {}
  if (isRecord(parsed.stats)) {
    for (const [key, value] of Object.entries(parsed.stats)) {
      if (typeof value === "number") {
        stats[key] = value
      }
    }
  }
  return { achievements, stats }
}

export class SteamLocalStore {
  private readonly backend: SteamStoreBackend
  private state: SteamPersistentState = { achievements: {}, stats: {} }
  private loaded = false
  private dirty = false

  constructor(backend: SteamStoreBackend = new MemorySteamBackend()) {
    this.backend = backend
  }

  async load(): Promise<void> {
    const raw = await this.backend.read()
    if (raw) {
      this.state = parseState(raw)
    }
    this.loaded = true
    this.dirty = false
  }

  snapshot(): SteamPersistentState {
    return {
      achievements: { ...this.state.achievements },
      stats: { ...this.state.stats },
    }
  }

  setAchievement(name: string, unlocked = true): void {
    this.state.achievements[name] = unlocked
    this.dirty = true
  }

  hasAchievement(name: string): boolean {
    return this.state.achievements[name] === true
  }

  setStat(name: string, value: number): void {
    this.state.stats[name] = value
    this.dirty = true
  }

  getStat(name: string): number {
    return this.state.stats[name] ?? 0
  }

  achievementCount(): number {
    return Object.keys(this.state.achievements).length
  }

  achievementName(index: number): string | undefined {
    return Object.keys(this.state.achievements)[index]
  }

  isLoaded(): boolean {
    return this.loaded
  }

  isDirty(): boolean {
    return this.dirty
  }

  async flush(): Promise<void> {
    if (!this.dirty) {
      return
    }
    await this.backend.write(JSON.stringify(this.state))
    this.dirty = false
  }
}
