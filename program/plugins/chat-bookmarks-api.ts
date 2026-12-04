import type { Context } from 'cordis'
import { isRecord, type ThreadSummary } from '../../src/shared/protocol.js'

export const CHAT_BOOKMARKS_STATE = 'chat-bookmarks.state'
export const CHAT_BOOKMARKS_SET = 'chat-bookmarks.set'

export interface ChatBookmark {
  thread: ThreadSummary
  tabTitle?: string
  bookmarkedAt: number
}

export interface ClientChatBookmarksSnapshot {
  revision: number
  bookmarks: readonly ChatBookmark[]
}

export interface ClientChatBookmarksService {
  subscribe(listener: () => void): () => void
  snapshot(): ClientChatBookmarksSnapshot
  isBookmarked(threadId: string): boolean
  setBookmarked(thread: ThreadSummary, bookmarked: boolean, tabTitle?: string): Promise<void>
  toggle(thread: ThreadSummary, tabTitle?: string): Promise<boolean>
}

export function normalizeBookmarkTabTitle(title: string | undefined): string | undefined {
  const trimmed = title?.trim()
  if (!trimmed || /^(New chat(?: \d+)?|Untitled conversation)$/iu.test(trimmed)) return undefined
  return trimmed
}

export function sanitizeBookmarkThread(thread: ThreadSummary): ThreadSummary {
  const { status: _status, canAcceptDirectInput: _input, ...clean } = thread
  return structuredClone(clean)
}

export function parseChatBookmarksList(value: unknown): ChatBookmark[] {
  if (!Array.isArray(value)) return []
  const byId = new Map<string, ChatBookmark>()
  for (const entry of value) {
    if (!isRecord(entry) || !isRecord(entry.thread)) continue
    if (typeof entry.thread.id !== 'string' || !entry.thread.id) continue
    if (typeof entry.thread.title !== 'string') continue
    if (typeof entry.thread.cwd !== 'string') continue
    const thread = sanitizeBookmarkThread(entry.thread as unknown as ThreadSummary)
    const tabTitle = normalizeBookmarkTabTitle(typeof entry.tabTitle === 'string' ? entry.tabTitle : undefined)
    const bookmarkedAt = typeof entry.bookmarkedAt === 'number' && Number.isFinite(entry.bookmarkedAt)
      ? entry.bookmarkedAt
      : 0
    byId.set(thread.id, {
      thread,
      ...(tabTitle ? { tabTitle } : {}),
      bookmarkedAt,
    })
  }
  return [...byId.values()].sort((left, right) => (
    right.bookmarkedAt - left.bookmarkedAt
    || right.thread.updatedAt - left.thread.updatedAt
    || left.thread.id.localeCompare(right.thread.id)
  ))
}

const bookmarkIndexes = new WeakMap<ClientChatBookmarksSnapshot, ReadonlySet<string>>()

export function bookmarkedThreadIds(snapshot: ClientChatBookmarksSnapshot): ReadonlySet<string> {
  let index = bookmarkIndexes.get(snapshot)
  if (!index) {
    index = new Set(snapshot.bookmarks.map((entry) => entry.thread.id))
    bookmarkIndexes.set(snapshot, index)
  }
  return index
}

export function isThreadBookmarked(snapshot: ClientChatBookmarksSnapshot, threadId: string): boolean {
  return bookmarkedThreadIds(snapshot).has(threadId)
}

export const EMPTY_CHAT_BOOKMARKS: ClientChatBookmarksSnapshot = Object.freeze({
  revision: 0,
  bookmarks: Object.freeze([]),
})

/**
 * Search and History stay functional when the optional bookmarks plugin is
 * disabled. This adapter follows the live service across reloads.
 */
export class OptionalChatBookmarksService implements ClientChatBookmarksService {
  private readonly listeners = new Set<() => void>()
  private current: ClientChatBookmarksService | undefined
  private currentSnapshot: ClientChatBookmarksSnapshot = EMPTY_CHAT_BOOKMARKS
  private disposeCurrent: (() => void) | undefined
  private readonly disposeServiceEvents: () => unknown
  private disposed = false

  constructor(private readonly ctx: Context) {
    this.rebind()
    this.disposeServiceEvents = ctx.on('internal/service', (name) => {
      if (name === 'clientChatBookmarks') this.rebind()
    })
  }

  available(): boolean {
    return this.current !== undefined
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  snapshot = (): ClientChatBookmarksSnapshot => this.currentSnapshot

  isBookmarked(threadId: string): boolean {
    return isThreadBookmarked(this.currentSnapshot, threadId)
  }

  async setBookmarked(thread: ThreadSummary, bookmarked: boolean, tabTitle?: string): Promise<void> {
    await this.current?.setBookmarked(thread, bookmarked, tabTitle)
  }

  async toggle(thread: ThreadSummary, tabTitle?: string): Promise<boolean> {
    if (!this.current) return false
    return this.current.toggle(thread, tabTitle)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.disposeServiceEvents()
    this.disposeCurrent?.()
    this.listeners.clear()
  }

  private rebind(): void {
    if (this.disposed) return
    const next = this.ctx.get('clientChatBookmarks', false) as ClientChatBookmarksService | undefined
    const availabilityChanged = (next !== undefined) !== (this.current !== undefined)
    if (next !== this.current) {
      this.disposeCurrent?.()
      this.current = next
      this.disposeCurrent = next?.subscribe(() => this.syncSnapshot())
    }
    this.syncSnapshot(availabilityChanged)
  }

  private syncSnapshot(force = false): void {
    const next = this.current?.snapshot() ?? EMPTY_CHAT_BOOKMARKS
    if (!force && next === this.currentSnapshot) return
    this.currentSnapshot = next
    for (const listener of this.listeners) listener()
  }
}

declare module 'cordis' {
  interface Context {
    clientChatBookmarks: ClientChatBookmarksService
  }
}
