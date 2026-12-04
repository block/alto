import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { isRecord, type ThreadSummary } from '../../src/shared/protocol.js'
import {
  normalizeBookmarkTabTitle,
  parseChatBookmarksList,
  sanitizeBookmarkThread,
  type ChatBookmark,
} from './chat-bookmarks-api.js'

/** Persists bookmarked chats independently of open workspace tabs. */
export class ChatBookmarksStore {
  private readonly bookmarks = new Map<string, ChatBookmark>()
  private writeQueue: Promise<void> = Promise.resolve()
  private saved = ''
  private disposed = false

  constructor(
    private readonly file: string,
    private readonly publish: (bookmarks: ChatBookmark[]) => void,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async load(): Promise<void> {
    try {
      const value: unknown = JSON.parse(await readFile(this.file, 'utf8'))
      if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.bookmarks)) {
        throw new Error('Invalid saved chat bookmarks')
      }
      this.bookmarks.clear()
      for (const entry of parseChatBookmarksList(value.bookmarks)) {
        this.bookmarks.set(entry.thread.id, entry)
      }
      this.saved = this.serialize()
      if (!this.disposed) this.publish(this.list())
    } catch (error) {
      if (!isRecord(error) || error.code !== 'ENOENT') throw error
    }
  }

  list(): ChatBookmark[] {
    return structuredClone(parseChatBookmarksList([...this.bookmarks.values()]))
  }

  has(threadId: string): boolean {
    return this.bookmarks.has(threadId)
  }

  async set(thread: ThreadSummary, bookmarked: boolean, tabTitle?: string): Promise<ChatBookmark[]> {
    const clean = sanitizeBookmarkThread(thread)
    if (bookmarked) {
      const existing = this.bookmarks.get(clean.id)
      const normalizedTitle = normalizeBookmarkTabTitle(tabTitle) ?? existing?.tabTitle
      this.bookmarks.set(clean.id, {
        thread: clean,
        ...(normalizedTitle ? { tabTitle: normalizedTitle } : {}),
        bookmarkedAt: existing?.bookmarkedAt ?? this.now(),
      })
    } else {
      this.bookmarks.delete(clean.id)
    }
    const snapshot = this.list()
    if (!this.disposed) this.publish(snapshot)
    await this.enqueueSave()
    return snapshot
  }

  async remove(threadId: string): Promise<ChatBookmark[]> {
    this.bookmarks.delete(threadId)
    const snapshot = this.list()
    if (!this.disposed) this.publish(snapshot)
    await this.enqueueSave()
    return snapshot
  }

  async dispose(): Promise<void> {
    this.disposed = true
    await this.writeQueue.catch(() => undefined)
  }

  private serialize(): string {
    return JSON.stringify({
      version: 1,
      bookmarks: parseChatBookmarksList([...this.bookmarks.values()]),
    })
  }

  private enqueueSave(): Promise<void> {
    const next = this.writeQueue.then(() => this.save())
    this.writeQueue = next.catch(() => undefined)
    return next
  }

  private async save(): Promise<void> {
    const content = this.serialize()
    if (content === this.saved) return
    await mkdir(path.dirname(this.file), { recursive: true })
    const temporary = `${this.file}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, content + '\n', { mode: 0o600 })
      await rename(temporary, this.file)
      this.saved = content
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined)
    }
  }
}
