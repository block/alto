import {
  Bookmark,
  Check,
  Search,
} from 'lucide-react'
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import {
  clientStyles,
  type BrowserPlugin,
  type ClientOverlays,
  type ClientHostService,
} from '../../src/client/plugin-api.js'
import { SEARCH_PREVIEW, searchSurface } from './search-api.js'
import { latestSearchPreview } from './search-preview.js'
import { isRecord, threadRecencyAt, type ThreadSummary } from '../../src/shared/protocol.js'
import type { ClientWorkspaceLayoutService, WorkspaceTabTarget } from './workspace-layout-api.js'
import type { ClientSessionService, ClientSessionSnapshot } from './session-api.js'
import type {
  ClientThreadStatusService,
  ClientThreadStatusSnapshot,
  ThreadWorkStatus,
} from './thread-status-api.js'
import {
  OptionalThreadStatusService,
  aggregateThreadWorkStatus,
} from './thread-status-api.js'
import {
  OptionalChatBookmarksService,
  bookmarkedThreadIds,
  type ChatBookmark,
  type ClientChatBookmarksService,
} from './chat-bookmarks-api.js'
import { WORKSPACE_HISTORY_STATE, type NamedConversation } from './workspace-history-api.js'
import { ConversationPaneOverlay } from './ui/conversation-overlay.js'
import { uiStyles } from './ui/appearance.js'
import { threadHistoryTitle } from './ui/history.js'
import { useStoreSelector } from './ui/store-selector.js'
import { ThreadStatusIndicator } from './ui/thread-status.js'
import styles from './search.css'

export interface SearchItem {
  id: string
  label: string
  detail?: string
  preview?: ReactNode
  keywords?: string
  active?: boolean
  bookmarked?: boolean
  status?: ThreadWorkStatus | undefined
  disabled?: boolean
  onSelect: () => void
}

export function isSearchShortcut(event: Pick<globalThis.KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'shiftKey'>): boolean {
  return event.key.toLocaleLowerCase() === 'k'
    && (event.metaKey || event.ctrlKey)
    && !event.shiftKey
}

export function filterSearchItems(
  items: SearchItem[],
  query: string,
): SearchItem[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
  return items.filter((item) => {
    if (!terms.length) return true
    const searchable = `${item.label} ${item.detail ?? ''} ${item.keywords ?? ''}`.toLocaleLowerCase()
    return terms.every((term) => searchable.includes(term))
  })
}

export function searchThreads(
  threads: readonly ThreadSummary[],
  tabs: readonly WorkspaceTabTarget[],
  status: ClientThreadStatusSnapshot,
  currentThreadId?: string,
): ThreadSummary[] {
  const candidates = new Map<string, ThreadSummary>()
  for (const thread of [...tabs.flatMap((tab) => tab.threads ?? []), ...threads]) {
    const previous = candidates.get(thread.id)
    if (!previous || thread.updatedAt >= previous.updatedAt) candidates.set(thread.id, thread)
  }
  const unread = new Map(status.finished.filter((id) => id !== currentThreadId).map((id, index) => [id, index]))
  return [...candidates.values()].sort((left, right) => {
    const leftUnread = unread.get(left.id), rightUnread = unread.get(right.id)
    if (leftUnread !== undefined || rightUnread !== undefined) {
      return (leftUnread ?? Infinity) - (rightUnread ?? Infinity)
    }
    return threadRecencyAt(right) - threadRecencyAt(left) || left.id.localeCompare(right.id)
  })
}

export function openSearchThread(layout: ClientWorkspaceLayoutService, thread: ThreadSummary): void {
  if (!layout.focusThread(thread.id)) layout.newTab(undefined, thread)
}

export function searchTabs(
  tabs: readonly WorkspaceTabTarget[],
  status: ClientThreadStatusSnapshot,
  currentThreadId?: string,
): WorkspaceTabTarget[] {
  const unread = new Map(status.finished.filter((id) => id !== currentThreadId).map((id, index) => [id, index]))
  const unreadRank = (tab: WorkspaceTabTarget): number => Math.min(Infinity, ...tab.threadIds.map((id) => unread.get(id) ?? Infinity))
  const recency = (tab: WorkspaceTabTarget): number => Math.max(0, ...(tab.threads ?? []).map(threadRecencyAt))
  return [...tabs].sort((left, right) => {
    const leftUnread = unreadRank(left), rightUnread = unreadRank(right)
    return leftUnread !== rightUnread ? leftUnread - rightUnread : recency(right) - recency(left)
  })
}

export function openSearchTab(layout: ClientWorkspaceLayoutService, tabId: string): boolean {
  // Resolve the current index at selection time: tabs can move or close while
  // the palette is open. Preserve the tab's focused pane and unsent drafts.
  const index = layout.tabs().findIndex((tab) => tab.id === tabId)
  if (index < 0) return false
  layout.selectTab(index)
  return true
}

export function searchClosedBookmarks(
  bookmarks: readonly ChatBookmark[],
  tabs: readonly WorkspaceTabTarget[],
  named: readonly NamedConversation[] = [],
): Array<{ thread: ThreadSummary; label: string; titles: string[] }> {
  const openThreadIds = new Set(tabs.flatMap((tab) => tab.threadIds))
  const namedById = new Map(named.map((record) => [record.thread.id, record]))
  const closed: Array<{ thread: ThreadSummary; label: string; titles: string[] }> = []
  for (const bookmark of bookmarks) {
    if (openThreadIds.has(bookmark.thread.id)) continue
    const history = namedById.get(bookmark.thread.id)
    const thread = history && history.thread.updatedAt > bookmark.thread.updatedAt
      ? history.thread
      : bookmark.thread
    const titles = [...new Set([
      ...(bookmark.tabTitle ? [bookmark.tabTitle] : []),
      ...(history?.titles ?? []),
    ])]
    const label = bookmark.tabTitle ?? history?.titles.at(-1) ?? threadHistoryTitle(thread)
    closed.push({ thread, label, titles })
  }
  return closed
}

const emptyNamedConversations: NamedConversation[] = []
const noSubscription = (): (() => void) => () => {}

function ChatPreview({ thread, session, host }: {
  thread: ThreadSummary
  session: ClientSessionService | undefined
  host: ClientHostService
}): ReactNode {
  const live = useSyncExternalStore(session?.subscribe ?? noSubscription, () => {
    const state = session?.snapshot()
    return state?.threadId === thread.id ? latestSearchPreview(state.activities) : ''
  })
  const [saved, setSaved] = useState<{ id: string; updatedAt: number; text: string }>()
  useEffect(() => {
    if (live) return
    let active = true
    void host.call(SEARCH_PREVIEW, { threadId: thread.id }).then((value) => {
      if (active && isRecord(value) && typeof value.preview === 'string') {
        setSaved({ id: thread.id, updatedAt: thread.updatedAt, text: value.preview })
      }
    }).catch(() => {})
    return () => { active = false }
  }, [host, thread.id, thread.updatedAt, live])
  const stored = saved?.id === thread.id && saved.updatedAt === thread.updatedAt ? saved.text : ''
  return <span>{live || stored || thread.cwd}</span>
}

function SearchPalette({
  open,
  label,
  placeholder,
  emptyMessage = 'No matching tabs.',
  items,
  onClose,
}: {
  open: boolean
  label: string
  placeholder: string
  emptyMessage?: string
  items: SearchItem[]
  onClose: () => void
}): ReactNode {
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const resultRefs = useRef<Array<HTMLButtonElement | null>>([])
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const results = useMemo(
    () => filterSearchItems(items, query),
    [items, query],
  )

  useEffect(() => {
    if (!open) return
    setQuery('')
    setActiveIndex(0)
    const frame = window.requestAnimationFrame(() => inputRef.current?.focus())
    return () => window.cancelAnimationFrame(frame)
  }, [open])

  useEffect(() => setActiveIndex(0), [query])

  useEffect(() => {
    if (!open) return
    const list = listRef.current
    const active = resultRefs.current[activeIndex]
    if (!list || !active) return
    const listRect = list.getBoundingClientRect()
    const itemRect = active.getBoundingClientRect()
    if (itemRect.top < listRect.top) {
      list.scrollTop -= listRect.top - itemRect.top
    } else if (itemRect.bottom > listRect.bottom) {
      list.scrollTop += itemRect.bottom - listRect.bottom
    }
  }, [activeIndex, open, results])

  if (!open) return null

  const select = (item: SearchItem | undefined): void => {
    if (!item || item.disabled) return
    onClose()
    item.onSelect()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveIndex((current) => results.length ? (current + 1) % results.length : 0)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIndex((current) => results.length
        ? (current - 1 + results.length) % results.length
        : 0)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      select(results[activeIndex])
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      onClose()
    }
  }

  return (
    <ConversationPaneOverlay className={`${clientStyles.overlayLayer} search-backdrop`} onMouseDown={onClose}>
      <section
        className={`${clientStyles.floatingPanel} ${uiStyles.dialog} search-palette`}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className={`${uiStyles.field} search-palette-input`}>
          <Search size={18} aria-hidden="true" />
          <input
            className={uiStyles.input}
            ref={inputRef}
            value={query}
            aria-label={label}
            placeholder={placeholder}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onKeyDown}
          />
        </div>
        <div ref={listRef} className="search-results" role="listbox" aria-label="Search results">
          {results.map((item, index) => (
            <button
              ref={(node) => { resultRefs.current[index] = node }}
              className={`${uiStyles.row} search-result ${index === activeIndex ? 'active' : ''}`}
              type="button"
              role="option"
              aria-selected={index === activeIndex}
              disabled={item.disabled}
              onMouseMove={() => { if (index !== activeIndex) setActiveIndex(index) }}
              onClick={() => select(item)}
              key={item.id}
            >
              <span className="search-result-copy">
                <strong className={uiStyles.title}>{item.label}</strong>
                {(item.preview || item.detail) && <span className={uiStyles.description}>{item.preview ?? item.detail}</span>}
              </span>
              <span className="search-result-meta">
                {item.bookmarked && <Bookmark className="search-result-bookmark" size={14} aria-label="Bookmarked" />}
                <ThreadStatusIndicator status={item.status} />
                {item.active && <Check className="search-result-check" size={15} />}
              </span>
            </button>
          ))}
          {!results.length && <div className="search-empty">{emptyMessage}</div>}
        </div>
      </section>
    </ConversationPaneOverlay>
  )
}

interface SearchSessionSnapshot {
  threadId?: string
}

function searchSessionSnapshot(
  state: ClientSessionSnapshot,
): SearchSessionSnapshot {
  return {
    ...(state.threadId ? { threadId: state.threadId } : {}),
  }
}

function searchSessionSnapshotEqual(
  left: SearchSessionSnapshot,
  right: SearchSessionSnapshot,
): boolean {
  return left.threadId === right.threadId
}

function OpenSearchSurface({
  surface,
  session,
  threadStatus,
  bookmarks,
  overlays,
  layout,
  host,
}: {
  surface: typeof searchSurface
  session: ClientSessionService
  threadStatus: ClientThreadStatusService
  bookmarks: ClientChatBookmarksService
  overlays: ClientOverlays
  layout: ClientWorkspaceLayoutService
  host: ClientHostService
}): ReactNode {
  const state = useStoreSelector(session, searchSessionSnapshot, searchSessionSnapshotEqual)
  const statusState = useSyncExternalStore(threadStatus.subscribe, threadStatus.snapshot)
  const bookmarkState = useSyncExternalStore(bookmarks.subscribe, bookmarks.snapshot)
  const named = useSyncExternalStore(
    host.subscribe,
    () => host.snapshot().snapshot?.extensions[WORKSPACE_HISTORY_STATE] as unknown as NamedConversation[] | undefined ?? emptyNamedConversations,
  )
  useSyncExternalStore(layout.subscribe, layout.snapshot)
  const tabs = layout.tabs()
  const panes = layout.paneTargets()
  const bookmarkedIds = bookmarkedThreadIds(bookmarkState)
  const tabItems = searchTabs(tabs, statusState, state.threadId).map((tab): SearchItem => {
    const thread = searchThreads([], [tab], statusState, state.threadId)[0]
    const isBookmarked = tab.threadIds.some((id) => bookmarkedIds.has(id))
    return {
      id: `tab:${tab.id}`,
      label: tab.title,
      ...(thread ? { detail: thread.preview || thread.cwd, preview: <ChatPreview thread={thread} host={host} session={panes.find((pane) => pane.session.snapshot().threadId === thread.id)?.session} /> } : {}),
      keywords: [
        isBookmarked ? 'bookmarked' : '',
        ...(tab.threads ?? []).map((thread) => `${thread.cwd} ${thread.title}`),
      ].filter(Boolean).join(' '),
      active: tab.active,
      ...(isBookmarked ? { bookmarked: true } : {}),
      status: aggregateThreadWorkStatus(statusState, tab.threadIds),
      onSelect: () => { openSearchTab(layout, tab.id) },
    }
  })
  const closedBookmarkItems = searchClosedBookmarks(bookmarkState.bookmarks, tabs, named).map(({ thread, label, titles }): SearchItem => ({
    id: `bookmark:${thread.id}`,
    label,
    detail: ['Bookmarked', thread.preview || thread.cwd].filter(Boolean).join(' · '),
    keywords: [
      'bookmarked',
      ...titles,
      thread.title,
      thread.preview,
      thread.cwd,
      thread.gitInfo?.branch,
    ].filter(Boolean).join(' '),
    bookmarked: true,
    status: aggregateThreadWorkStatus(statusState, [thread.id]),
    onSelect: () => { openSearchThread(layout, thread) },
  }))
  // Tabs with chats waiting, failed, or finished unseen are listed first.
  const unread = (item: SearchItem): boolean => (
    item.status === 'finished' || item.status === 'failed' || item.status === 'blocked'
  ) && !item.active
  const label = surface.label ?? 'Search'
  const hasClosedBookmarks = closedBookmarkItems.length > 0
  const placeholder = hasClosedBookmarks
    ? 'Search tabs and bookmarks…'
    : surface.kind === 'search'
      ? surface.placeholder ?? 'Search tabs…'
      : 'Search tabs…'
  const emptyMessage = hasClosedBookmarks
    ? 'No matching tabs or bookmarks.'
    : 'No matching tabs.'
  const items: SearchItem[] = [
    ...tabItems.filter(unread),
    ...tabItems.filter((item) => !unread(item)),
    ...closedBookmarkItems,
  ]

  return (
    <SearchPalette
      open
      label={label}
      placeholder={placeholder}
      emptyMessage={emptyMessage}
      items={items}
      onClose={() => overlays.close('search')}
    />
  )
}

function SearchSurface({
  surface,
  session,
  threadStatus,
  bookmarks,
  overlays,
  layout,
  host,
}: {
  surface: typeof searchSurface
  session: ClientSessionService
  threadStatus: ClientThreadStatusService
  bookmarks: ClientChatBookmarksService
  overlays: ClientOverlays
  layout: ClientWorkspaceLayoutService
  host: ClientHostService
}): ReactNode {
  const activeOverlay = useSyncExternalStore(overlays.subscribe, overlays.snapshot)
  if (activeOverlay !== 'search') return null
  return (
    <OpenSearchSurface
      surface={surface}
      session={session}
      threadStatus={threadStatus}
      bookmarks={bookmarks}
      overlays={overlays}
      layout={layout}
      host={host}
    />
  )
}

const searchClient: BrowserPlugin = (ctx) => {
  const session = ctx.clientSession
  const threadStatus = new OptionalThreadStatusService(ctx)
  const bookmarks = new OptionalChatBookmarksService(ctx)
  const overlays = ctx.clientUi.overlays
  ctx.effect(() => {
    const shortcut = (event: globalThis.KeyboardEvent): void => {
      if (!isSearchShortcut(event)) return
      event.preventDefault()
      if (!event.repeat) overlays.toggle('search')
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, 'search.shortcut')
  const BoundSearchRoot = () => (
    <SearchSurface
      surface={searchSurface}
      session={session}
      threadStatus={threadStatus}
      bookmarks={bookmarks}
      overlays={overlays}
      layout={ctx.clientWorkspaceLayout}
      host={ctx.clientHost}
    />
  )
  ctx.clientUi.registerRoot(ctx, 'default-search', BoundSearchRoot)
  ctx.clientUi.registerStyle(ctx, 'default-search', String(styles))
  return () => {
    threadStatus.dispose()
    bookmarks.dispose()
  }
}

searchClient.inject = ['clientUi', 'clientSession', 'clientWorkspaceLayout', 'clientHost']
searchClient.resources = { provides: { roots: ['default-search'] } }

export default searchClient
