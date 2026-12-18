import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

const STORAGE_VERSION = 1
const DEFAULT_FLUSH_DELAY_MS = 150
const MAX_TOTAL_BYTES = 10 * 1024 * 1024

interface PersistedClientStorageFile {
  version: number
  entries: Record<string, string>
}

export interface DesktopClientStorageOptions {
  flushDelayMs?: number
}

function sanitizeEntries(input: unknown): Record<string, string> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {}
  const entries: Record<string, string> = {}
  let totalBytes = 0
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (typeof value !== 'string') continue
    const entryBytes = Buffer.byteLength(key, 'utf8') + Buffer.byteLength(value, 'utf8')
    if (totalBytes + entryBytes > MAX_TOTAL_BYTES) continue
    entries[key] = value
    totalBytes += entryBytes
  }
  return entries
}

function entriesEqual(
  left: Readonly<Record<string, string>>,
  right: Readonly<Record<string, string>>,
): boolean {
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  for (const key of leftKeys) {
    if (!Object.hasOwn(right, key) || left[key] !== right[key]) return false
  }
  return true
}

/**
 * Persists renderer localStorage entries on disk across Electron desktop
 * launches, which intentionally bind to a fresh ephemeral loopback port.
 */
export class DesktopClientStorage {
  private readonly flushDelayMs: number
  private entries: Record<string, string> = {}
  private loaded = false
  private loading: Promise<void> | undefined
  private dirty = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private writeChain: Promise<void> = Promise.resolve()
  private pendingMutations: Promise<void> = Promise.resolve()
  private writeSequence = 0
  private inFlightWrites = 0
  private activeMutations = 0

  constructor(
    readonly filePath: string,
    options: DesktopClientStorageOptions = {},
  ) {
    this.flushDelayMs = Math.max(0, options.flushDelayMs ?? DEFAULT_FLUSH_DELAY_MS)
  }

  hasPendingWrites(): boolean {
    return this.dirty || this.timer !== undefined || this.inFlightWrites > 0 || this.activeMutations > 0
  }

  async load(): Promise<Record<string, string>> {
    await this.ensureLoaded()
    return { ...this.entries }
  }

  setItem(key: string, value: string): Promise<void> {
    if (typeof key !== 'string' || typeof value !== 'string') return Promise.resolve()
    return this.mutate(() => {
      if (Object.hasOwn(this.entries, key) && this.entries[key] === value) return
      const next = { ...this.entries, [key]: value }
      const sanitized = sanitizeEntries(next)
      if (entriesEqual(this.entries, sanitized)) return
      this.entries = sanitized
      this.markDirty()
    })
  }

  removeItem(key: string): Promise<void> {
    if (typeof key !== 'string') return Promise.resolve()
    return this.mutate(() => {
      if (!Object.hasOwn(this.entries, key)) return
      delete this.entries[key]
      this.markDirty()
    })
  }

  clear(): Promise<void> {
    return this.mutate(() => {
      if (Object.keys(this.entries).length === 0) return
      this.entries = {}
      this.markDirty()
    })
  }

  sync(entries: Record<string, string>): Promise<void> {
    return this.mutate(() => {
      const sanitized = sanitizeEntries(entries)
      if (entriesEqual(this.entries, sanitized)) return
      this.entries = sanitized
      this.markDirty()
    })
  }

  async flush(): Promise<void> {
    await this.pendingMutations
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (this.loading) {
      await this.loading
    }
    if (this.dirty) {
      this.enqueueWrite()
    }
    await this.writeChain
  }

  private mutate(apply: () => void): Promise<void> {
    if (this.loaded && this.activeMutations === 0) {
      apply()
      return Promise.resolve()
    }
    this.activeMutations += 1
    const run = this.pendingMutations.then(async () => {
      try {
        await this.ensureLoaded()
        apply()
      } finally {
        this.activeMutations -= 1
      }
    })
    this.pendingMutations = run.catch(() => {})
    return run
  }

  private ensureLoaded(): Promise<void> {
    if (this.loaded) return Promise.resolve()
    this.loading ??= this.readFromDisk().finally(() => {
      this.loading = undefined
    })
    return this.loading
  }

  private async readFromDisk(): Promise<void> {
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Partial<PersistedClientStorageFile>
        this.entries = Object.hasOwn(record, 'entries')
          ? sanitizeEntries(record.entries)
          : sanitizeEntries(parsed)
      } else {
        this.entries = {}
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code !== 'ENOENT') {
        console.error(`Could not read desktop client storage at ${this.filePath}`, error)
      }
      this.entries = {}
    }
    this.loaded = true
  }

  private markDirty(): void {
    this.dirty = true
    if (this.flushDelayMs === 0) {
      this.enqueueWrite()
      return
    }
    if (this.timer !== undefined) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (this.dirty) this.enqueueWrite()
    }, this.flushDelayMs)
  }

  private enqueueWrite(): void {
    this.inFlightWrites += 1
    this.writeChain = this.writeChain.then(async () => {
      try {
        while (this.dirty) {
          this.dirty = false
          const payload: PersistedClientStorageFile = {
            version: STORAGE_VERSION,
            entries: { ...this.entries },
          }
          await this.writeAtomically(JSON.stringify(payload, null, 2))
        }
      } catch (error) {
        console.error(`Could not persist desktop client storage to ${this.filePath}`, error)
      } finally {
        this.inFlightWrites -= 1
      }
    })
  }

  private async writeAtomically(contents: string): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true })
    const temporary = `${this.filePath}.tmp-${process.pid}-${++this.writeSequence}`
    try {
      await writeFile(temporary, `${contents}\n`, { encoding: 'utf8', mode: 0o600 })
      await rename(temporary, this.filePath)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {})
      throw error
    }
  }
}
