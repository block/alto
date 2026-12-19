import { Bookmark } from 'lucide-react'
import { memo, useCallback } from 'react'
import type { BrowserPlugin, ClientHostService } from '../../src/client/plugin-api.js'
import { isRecord, type JsonValue, type ThreadSummary } from '../../src/shared/protocol.js'
import {
  CHAT_BOOKMARKS_SET,
  CHAT_BOOKMARKS_STATE,
  bookmarkedThreadIds,
  normalizeBookmarkTabTitle,
  parseChatBookmarksList,
  sanitizeBookmarkThread,
  type ChatBookmark,
  type ClientChatBookmarksService,
  type ClientChatBookmarksSnapshot,
} from './chat-bookmarks-api.js'
import { useStoreSelector } from './ui/store-selector.js'
import type { WorkspaceTabAddonProps } from './workspace-layout-api.js'
import { workspaceViewThreads } from './workspace-tab-data.js'
import styles from './chat-bookmarks.css'

export class ChatBookmarksClientService implements ClientChatBookmarksService {
  private readonly listeners = new Set<() => void>()
  private readonly pending = new Map<string, { value: ChatBookmark | null }>()
  private lastHostBookmarks: JsonValue | undefined
  private serverBookmarks: ChatBookmark[] = []
  private state: ClientChatBookmarksSnapshot = { revision: 0, bookmarks: [] }
  private readonly unsubscribeHost: () => void
  private disposed = false

  constructor(private readonly host: ClientHostService) {
    this.syncFromHost(false)
    this.unsubscribeHost = host.subscribe(() => this.syncFromHost(true))
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  snapshot = (): ClientChatBookmarksSnapshot => this.state

  isBookmarked(threadId: string): boolean {
    return bookmarkedThreadIds(this.state).has(threadId)
  }

  async setBookmarked(thread: ThreadSummary, bookmarked: boolean, tabTitle?: string): Promise<void> {
    if (this.disposed) return
    const clean = sanitizeBookmarkThread(thread)
    const normalizedTitle = normalizeBookmarkTabTitle(tabTitle)
    const existing = this.state.bookmarks.find((entry) => entry.thread.id === clean.id)
    const nextTabTitle = normalizedTitle ?? existing?.tabTitle
    const pending = { value: bookmarked ? {
      thread: clean,
      ...(nextTabTitle ? { tabTitle: nextTabTitle } : {}),
      bookmarkedAt: existing?.bookmarkedAt ?? Date.now(),
    } : null }
    this.pending.set(clean.id, pending)
    this.rebuild(true)
    try {
      const response = await this.host.call(CHAT_BOOKMARKS_SET, {
        bookmarked,
        threadId: clean.id,
        thread: clean as unknown as JsonValue,
        ...(normalizedTitle ? { tabTitle: normalizedTitle } : {}),
      })
      // A fast second toggle can already have replaced this optimistic edit.
      if (this.disposed || this.pending.get(clean.id) !== pending) return
      if (isRecord(response) && Array.isArray(response.bookmarks)) {
        // Acknowledgements and host snapshots can arrive in either order.
        // Commit only this edit, leaving concurrent changes to other chats intact.
        const saved = response.bookmarks.find(entry =>
          isRecord(entry) && isRecord(entry.thread) && entry.thread.id === clean.id)
        const confirmed = saved && parseChatBookmarksList([saved])[0]
        this.serverBookmarks = this.serverBookmarks.filter(entry => entry.thread.id !== clean.id)
        if (confirmed) this.serverBookmarks.push(confirmed)
      }
      this.pending.delete(clean.id)
      this.rebuild(true)
    } catch (error) {
      if (!this.disposed && this.pending.get(clean.id) === pending) {
        this.pending.delete(clean.id)
        this.rebuild(true)
        this.syncFromHost(true)
      }
      throw error
    }
  }

  async toggle(thread: ThreadSummary, tabTitle?: string): Promise<boolean> {
    const next = !this.isBookmarked(thread.id)
    await this.setBookmarked(thread, next, tabTitle)
    return next
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribeHost()
    this.pending.clear()
    this.listeners.clear()
  }

  private syncFromHost(notify: boolean): void {
    if (this.disposed) return
    const raw = this.host.snapshot().snapshot?.extensions[CHAT_BOOKMARKS_STATE]
    // Unrelated streaming updates retain the same immutable extension value.
    if (this.lastHostBookmarks === raw) return
    this.lastHostBookmarks = raw
    const next = parseChatBookmarksList(raw)
    if (sameBookmarks(this.serverBookmarks, next) && !this.pending.size) return
    this.serverBookmarks = next
    this.rebuild(notify)
  }

  private rebuild(notify: boolean): void {
    const merged = new Map(this.serverBookmarks.map((entry) => [entry.thread.id, entry]))
    for (const [threadId, { value: override }] of this.pending) {
      if (override === null) merged.delete(threadId)
      else merged.set(threadId, override)
    }
    const bookmarks = parseChatBookmarksList([...merged.values()])
    if (sameBookmarks(this.state.bookmarks, bookmarks)) return
    this.state = { revision: this.state.revision + 1, bookmarks }
    if (notify) {
      for (const listener of this.listeners) listener()
    }
  }
}

function sameBookmarks(left: readonly ChatBookmark[], right: readonly ChatBookmark[]): boolean {
  if (left.length !== right.length) return false
  return left.every((entry, index) => {
    const other = right[index]
    return other !== undefined
      && entry.thread.id === other.thread.id
      && entry.thread.title === other.thread.title
      && entry.thread.updatedAt === other.thread.updatedAt
      && entry.thread.preview === other.thread.preview
      && entry.thread.cwd === other.thread.cwd
      && entry.thread.projectId === other.thread.projectId
      && entry.thread.providerId === other.thread.providerId
      && entry.thread.gitInfo?.branch === other.thread.gitInfo?.branch
      && entry.tabTitle === other.tabTitle
      && entry.bookmarkedAt === other.bookmarkedAt
  })
}

function sameThreadIds(left: WorkspaceTabAddonProps, right: WorkspaceTabAddonProps): boolean {
  return left.threadIds.length === right.threadIds.length
    && left.threadIds.every((id, index) => id === right.threadIds[index])
}

const chatBookmarksClient: BrowserPlugin = (ctx) => {
  const service = new ChatBookmarksClientService(ctx.clientHost)
  const layout = ctx.clientWorkspaceLayout
  ctx.provide('clientChatBookmarks', service)
  ctx.clientUi.registerStyle(ctx, 'chat-bookmarks', String(styles))

  const TabBookmark = memo(({ threadIds }: WorkspaceTabAddonProps) => {
    const bookmarked = useStoreSelector(
      service,
      useCallback((snapshot: ClientChatBookmarksSnapshot) => {
        const ids = bookmarkedThreadIds(snapshot)
        return threadIds.some((id) => ids.has(id))
      }, [threadIds]),
    )
    if (!bookmarked) return null
    return (
      <span className="workspace-tab-bookmark" title="Bookmarked" aria-label="Bookmarked">
        <Bookmark size={12} aria-hidden="true" />
      </span>
    )
  }, sameThreadIds)

  layout.registerTabAddon(ctx, {
    id: 'chat-bookmarks',
    order: 8,
    renderer: TabBookmark,
  })

  layout.registerTabAction(ctx, {
    id: 'chat-bookmarks.bookmark',
    label: 'Bookmark',
    order: 7,
    available: (view) => {
      const threads = workspaceViewThreads(view)
      return threads.length > 0 && threads.some((thread) => !service.isBookmarked(thread.id))
    },
    run: (view) => {
      const tabTitle = normalizeBookmarkTabTitle(view.name)
      for (const thread of workspaceViewThreads(view)) {
        if (!service.isBookmarked(thread.id)) {
          void service.setBookmarked(thread, true, tabTitle).catch(() => undefined)
        }
      }
    },
  })

  layout.registerTabAction(ctx, {
    id: 'chat-bookmarks.unbookmark',
    label: 'Remove bookmark',
    order: 7,
    available: (view) => workspaceViewThreads(view).some((thread) => service.isBookmarked(thread.id)),
    run: (view) => {
      for (const thread of workspaceViewThreads(view)) {
        if (service.isBookmarked(thread.id)) {
          void service.setBookmarked(thread, false).catch(() => undefined)
        }
      }
    },
  })

  return () => service.dispose()
}

chatBookmarksClient.inject = ['clientHost', 'clientUi', 'clientWorkspaceLayout']
chatBookmarksClient.provide = 'clientChatBookmarks'

export default chatBookmarksClient
