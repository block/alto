import { ArrowRight, Bookmark, History, RefreshCw, Search, X } from 'lucide-react'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { clientStyles, type BrowserPlugin, type ClientHostService } from '../../src/client/plugin-api.js'
import { WORKSPACE_HISTORY_STATE, type NamedConversation } from './workspace-history-api.js'
import { errorMessage, threadRecencyAt, type LocalProject, type ThreadSummary } from '../../src/shared/protocol.js'
import { CHAT_HISTORY_LIST, CHAT_HISTORY_SEARCH, type ChatHistoryPage, type ChatHistorySearchPage } from './chat-history-api.js'
import { ChatHistoryStore, groupChatHistory, mergeChatHistory } from './chat-history-model.js'
import {
  EMPTY_CHAT_BOOKMARKS,
  OptionalChatBookmarksService,
  bookmarkedThreadIds,
  type ClientChatBookmarksService,
} from './chat-bookmarks-api.js'
import type { ClientSessionService } from './session-api.js'
import { OptionalThreadStatusService, threadWorkStatus, type ClientThreadStatusService, type ThreadWorkStatus } from './thread-status-api.js'
import type { ClientWorkspaceLayoutService, WorkspacePaneKindProps } from './workspace-layout-api.js'
import { uiStyles } from './ui/appearance.js'
import { threadHistoryTitle } from './ui/history.js'
import { navigateButtonMenu } from './ui/menu-navigation.js'
import { ThreadStatusIndicator } from './ui/thread-status.js'
import { useStoreSelector } from './ui/store-selector.js'
import styles from './chat-history.css'

interface HistoryServices {
  host?: ClientHostService
  store: ChatHistoryStore
  session: ClientSessionService
  layout: ClientWorkspaceLayoutService
  status: ClientThreadStatusService
  bookmarks?: ClientChatBookmarksService & { available?: () => boolean }
  searchMessages: (query: string, cursor?: string, refresh?: boolean) => Promise<ChatHistorySearchPage>
}

const emptyNamedConversations: NamedConversation[] = []
const noSubscription = (): (() => void) => () => undefined
const emptyBookmarksSnapshot = () => EMPTY_CHAT_BOOKMARKS

interface MessageSearch extends ChatHistorySearchPage {
  query: string
  loading: boolean
  error: string
  retryCursor: string | undefined
}

export function historyWorkspace(thread: ThreadSummary, projects: readonly LocalProject[]): string {
  if (!thread.projectId) return 'No workspace'
  return projects.find((project) => project.id === thread.projectId)?.name
    ?? thread.cwd.replaceAll('\\', '/').replace(/\/+$/u, '').split('/').pop()
    ?? 'Workspace'
}

export function openHistoryChat(layout: ClientWorkspaceLayoutService, thread: ThreadSummary): void {
  if (layout.focusThread(thread.id)) return
  layout.openPane({
    kind: 'chat', direction: 'horizontal', thread,
    workspace: thread.cwd,
    ...(thread.projectId ? { projectId: thread.projectId } : {}),
  })
}

interface HistoryMenu {
  thread: ThreadSummary
  trigger: HTMLButtonElement
  x: number
  y: number
}

const HistoryRow = memo(function HistoryRow({
  thread, tabTitles, snippet, workspace, provider, workStatus, bookmarked, bookmarksAvailable, timeFormat, open, setMenu,
}: {
  thread: ThreadSummary
  tabTitles: readonly string[] | undefined
  snippet: string | undefined
  workspace: string
  provider: string | undefined
  workStatus: ThreadWorkStatus | undefined
  bookmarked: boolean
  bookmarksAvailable: boolean
  timeFormat: Intl.DateTimeFormat
  open: (thread: ThreadSummary) => void
  setMenu: (menu: HistoryMenu) => void
}): ReactNode {
  const title = threadHistoryTitle(thread)
  const aliases = tabTitles?.filter(alias => alias !== title).join(' · ')
  const timestamp = threadRecencyAt(thread)
  const date = new Date(timestamp * 1000)
  const validDate = timestamp > 0 && Number.isFinite(date.getTime())
  const canToggleRead = workStatus !== 'running' && workStatus !== 'blocked'
  return <li>
    <button
      type="button"
      className={clientStyles.button + ' chat-history-row'}
      onClick={() => open(thread)}
      onContextMenu={(event) => {
        if (!bookmarksAvailable && !canToggleRead) return
        event.preventDefault()
        setMenu({ thread, trigger: event.currentTarget, x: event.clientX, y: event.clientY })
      }}
      onKeyDown={(event) => {
        if (!bookmarksAvailable && !canToggleRead) return
        if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
        event.preventDefault()
        event.stopPropagation()
        const rect = event.currentTarget.getBoundingClientRect()
        setMenu({ thread, trigger: event.currentTarget, x: rect.left, y: rect.bottom })
      }}
      title={title}
      aria-label={'Open chat: ' + title}
    >
      <span className="chat-history-row-content">
        <span className="chat-history-row-title">{title}</span>
        {aliases && <span className="chat-history-row-tab" title={aliases}>Tab: {aliases}</span>}
        {snippet && <span className="chat-history-row-snippet">{snippet}</span>}
        <span className="chat-history-row-detail" title={[workspace, provider, thread.gitInfo?.branch].filter(Boolean).join(' · ')}>
          <span>{workspace}</span>{provider && <><span aria-hidden="true">·</span><span>{provider}</span></>}{thread.gitInfo?.branch && <><span aria-hidden="true">·</span><span>{thread.gitInfo.branch}</span></>}
        </span>
      </span>
      <span className="chat-history-row-end">
        {bookmarked && <Bookmark size={14} className="chat-history-row-bookmark" aria-label="Bookmarked" />}
        <ThreadStatusIndicator status={workStatus} />
        {validDate && <time dateTime={date.toISOString()} title={date.toLocaleString()}>{timeFormat.format(date)}</time>}
      </span>
    </button>
  </li>
})

export function ChatHistoryPane({ visible, services }: WorkspacePaneKindProps & { services: HistoryServices }): ReactNode {
  const { store, session, layout, status, bookmarks } = services
  const state = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot)
  const projects = useStoreSelector(session, (snapshot) => snapshot.projects)
  const providers = useStoreSelector(session, (snapshot) => snapshot.providers)
  // The hidden pane stays mounted. Read the latest badges on return without
  // waking the entire list for each background turn.
  const statuses = useSyncExternalStore(visible ? status.subscribe : noSubscription, status.snapshot, status.snapshot)
  const bookmarkState = useSyncExternalStore(
    bookmarks?.subscribe ?? noSubscription,
    bookmarks?.snapshot ?? emptyBookmarksSnapshot,
    bookmarks?.snapshot ?? emptyBookmarksSnapshot,
  )
  const bookmarksAvailable = bookmarks !== undefined && (bookmarks.available ? bookmarks.available() : true)
  const bookmarkedIds = bookmarkedThreadIds(bookmarkState)
  const [openError, setOpenError] = useState('')
  const [filter, setFilter] = useState<'all' | 'bookmarked'>('all')
  const [query, setQuery] = useState('')
  const [messageSearch, setMessageSearch] = useState<MessageSearch | null>(null)
  const [menu, setMenu] = useState<HistoryMenu>()
  const menuRef = useRef<HTMLDivElement>(null)
  const searchRequest = useRef(0)
  const search = useRef<HTMLInputElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const more = useRef<HTMLDivElement>(null)
  const activeFilter = bookmarksAvailable ? filter : 'all'
  const searching = Boolean(query.trim())
  // Ordinary browsing needs only the history pages. Tab names and open chats
  // are additional sources for search and the Bookmarked filter.
  const tabSource = searching || activeFilter === 'bookmarked' ? layout : undefined
  const layoutRevision = useSyncExternalStore(visible && tabSource ? tabSource.subscribe : noSubscription, () => tabSource?.snapshot())
  const host = tabSource ? services.host : undefined
  const named = useSyncExternalStore(visible && host ? host.subscribe : noSubscription,
    () => host?.snapshot().snapshot?.extensions[WORKSPACE_HISTORY_STATE] as unknown as NamedConversation[] | undefined ?? emptyNamedConversations)
  const tabTitles = useMemo(() => {
    const titles = new Map(named.map((record) => [record.thread.id, record.titles]))
    for (const bookmark of bookmarkState.bookmarks) {
      if (bookmark.tabTitle) {
        titles.set(bookmark.thread.id, [...new Set([...(titles.get(bookmark.thread.id) ?? []), bookmark.tabTitle])])
      }
    }
    for (const tab of tabSource?.tabs() ?? []) {
      for (const id of tab.threadIds) titles.set(id, [...new Set([...(titles.get(id) ?? []), tab.title])])
    }
    return titles
  }, [tabSource, layoutRevision, named, bookmarkState])
  const filteredThreads = useMemo(() => {
    if (!tabSource) return state.threads
    const terms = query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean)
    // Thread summaries can change without a new tab name or layout revision.
    const threads = mergeChatHistory(state.threads, [
      ...bookmarkState.bookmarks.map((entry) => entry.thread),
      ...named.map((record) => record.thread),
      ...tabSource.tabs().flatMap((tab) => tab.threads ?? []),
    ])
    const base = activeFilter === 'bookmarked' ? threads.filter((thread) => bookmarkedIds.has(thread.id)) : threads
    if (!terms.length) return base
    return base.filter((thread) => {
      const text = [thread.title, thread.preview, ...(tabTitles.get(thread.id) ?? []), historyWorkspace(thread, projects), thread.cwd, thread.gitInfo?.branch]
        .filter(Boolean).join(' ').toLocaleLowerCase()
      return terms.every((term) => text.includes(term))
    })
  }, [state.threads, bookmarkState, activeFilter, bookmarkedIds, projects, query, tabSource, tabTitles, named])
  const scopedMessageMatches = useMemo(() => (
    activeFilter === 'bookmarked'
      ? (messageSearch?.threads ?? []).filter((thread) => bookmarkedIds.has(thread.id))
      : (messageSearch?.threads ?? [])
  ), [activeFilter, bookmarkedIds, messageSearch])
  const matches = useMemo(() => mergeChatHistory(filteredThreads, scopedMessageMatches), [filteredThreads, scopedMessageMatches])
  // Refresh local date boundaries and formatting when a pane comes back
  // after midnight, a language change or a change of time zone.
  const today = new Date().toDateString()
  const { locale, timeZone } = Intl.DateTimeFormat().resolvedOptions()
  const timeFormat = useMemo(() => new Intl.DateTimeFormat(locale, {
    timeZone, hour: 'numeric', minute: '2-digit',
  }), [locale, timeZone])
  const groups = useMemo(() => groupChatHistory(matches), [matches, today, timeFormat])

  useEffect(() => () => { searchRequest.current++ }, [])

  const menuStatus = menu && (threadWorkStatus(statuses, menu.thread.id) ?? (menu.thread.status?.type === 'active' ? 'running' : undefined))
  const menuCanToggleRead = menuStatus !== 'running' && menuStatus !== 'blocked'
  useLayoutEffect(() => {
    if (!menu) return
    const panel = menuRef.current
    if (!visible || !panel || !menu.trigger.isConnected || (!bookmarksAvailable && !menuCanToggleRead)) {
      setMenu(undefined)
      return
    }
    // Measure the final box, independent of the popover's entrance transform.
    const place = (cursor: number, size: number, viewport: number) =>
      Math.max(8, Math.min(cursor + size + 8 <= viewport ? cursor : cursor - size, viewport - size - 8))
    panel.style.left = place(menu.x, panel.offsetWidth, window.innerWidth) + 'px'
    panel.style.top = place(menu.y, panel.offsetHeight, window.innerHeight) + 'px'
    if (!panel.contains(document.activeElement)) panel.querySelector('button')?.focus({ preventScroll: true })
  }, [menu, visible, matches, bookmarksAvailable, menuCanToggleRead])

  useEffect(() => {
    if (!menu) return
    const dismiss = (event: PointerEvent): void => {
      if (!menuRef.current?.contains(event.target as Node)) setMenu(undefined)
    }
    const close = (): void => setMenu(undefined)
    window.addEventListener('pointerdown', dismiss)
    window.addEventListener('blur', close)
    window.addEventListener('resize', close)
    const scroller = scroll.current
    scroller?.addEventListener('scroll', close, { passive: true })
    return () => {
      window.removeEventListener('pointerdown', dismiss)
      window.removeEventListener('blur', close)
      window.removeEventListener('resize', close)
      scroller?.removeEventListener('scroll', close)
    }
  }, [menu])

  const changeQuery = (value: string): void => {
    searchRequest.current++
    setQuery(value)
    setMessageSearch(null)
    if (scroll.current) scroll.current.scrollTop = 0
  }
  const searchMessages = async (cursor?: string, refresh = false): Promise<void> => {
    const term = query.trim()
    if (!term) return
    const request = ++searchRequest.current
    const previous = cursor && messageSearch?.query === term ? messageSearch : null
    const current: MessageSearch = {
      query: term, threads: previous?.threads ?? [], snippets: previous?.snippets ?? {},
      nextCursor: previous?.nextCursor ?? null, loading: true, error: '', retryCursor: cursor,
    }
    setMessageSearch(current)
    try {
      const page = await services.searchMessages(term, cursor, refresh)
      if (request !== searchRequest.current) return
      setMessageSearch({
        ...current, threads: mergeChatHistory(current.threads, page.threads),
        snippets: { ...current.snippets, ...page.snippets }, nextCursor: page.nextCursor, loading: false,
      })
    } catch (failure) {
      if (request === searchRequest.current) setMessageSearch({ ...current, loading: false, error: errorMessage(failure) })
    }
  }

  useEffect(() => {
    if (visible && !store.snapshot().loaded && !store.snapshot().error) void store.load()
  }, [store, visible])
  useEffect(() => {
    // Search every page, even when the current matches fill the viewport.
    // The shared store caches pages and stops concurrent or repeated requests.
    if (visible && searching && state.loaded && !state.loading && !state.error && state.nextCursor) void store.load()
  }, [store, visible, searching, state.loaded, state.loading, state.error, state.nextCursor])
  useEffect(() => {
    if (!visible || !state.loaded || state.loading || state.error || !state.nextCursor || !more.current) return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void store.load()
    }, { root: scroll.current, rootMargin: '400px' })
    observer.observe(more.current)
    return () => observer.disconnect()
  }, [store, visible, state.loaded, state.loading, state.error, state.nextCursor])

  const open = useCallback((thread: ThreadSummary): void => {
    try { openHistoryChat(layout, thread); status.acknowledge(thread.id); setOpenError('') }
    catch (failure) { setOpenError(errorMessage(failure)) }
  }, [layout, status])
  return <section className={clientStyles.pane + ' chat-history'} aria-label="Chat history">
    <header className={clientStyles.paneHeader + ' ' + clientStyles.paneToolbar + ' chat-history-toolbar'}>
      <h1 className={clientStyles.toolbarTitle}>History</h1>
      <button type="button" className={clientStyles.iconButton} title="Refresh history" aria-label="Refresh history"
        disabled={state.loading || messageSearch?.loading} onClick={() => {
          void store.load(true)
          if (messageSearch) void searchMessages(undefined, true)
        }}><RefreshCw size={16} /></button>
    </header>
    <div className="chat-history-search-area">
      <form className="chat-history-search" role="search" aria-label="Chat history"
        onSubmit={(event) => { event.preventDefault(); if (!messageSearch?.loading) void searchMessages() }}>
        <Search size={16} aria-hidden="true" />
        <input ref={search} type="search" aria-label="Search history" placeholder="Search chats and messages…" maxLength={2000}
          title="Filter chat and tab titles, first messages, workspaces, and branches as you type. Press Enter to search messages."
          value={query} onChange={(event) => changeQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && query && !event.nativeEvent.isComposing) {
              event.preventDefault()
              event.stopPropagation()
              changeQuery('')
            }
          }} />
        {query && <button type="button" className={clientStyles.iconButton} aria-label="Clear history search" title="Clear search"
          onClick={() => { changeQuery(''); search.current?.focus() }}><X size={14} /></button>}
        <button type="submit" className={clientStyles.iconButton} aria-label="Search messages" title="Search messages (Enter)"
          disabled={!searching || messageSearch?.loading}><ArrowRight size={16} /></button>
      </form>
    </div>
    <div ref={scroll} className="chat-history-scroll" tabIndex={0} aria-label="Chat history, most recent first">
      <div className="chat-history-content">
        <div className="chat-history-scope">
          <div className="chat-history-scope-leading">
            {bookmarksAvailable && (
              <div className="chat-history-filters" role="group" aria-label="Filter chat history">
                <button
                  type="button"
                  className={uiStyles.segment + ' chat-history-filter'}
                  aria-pressed={activeFilter === 'all'}
                  onClick={() => setFilter('all')}
                >
                  All
                </button>
                <button
                  type="button"
                  className={uiStyles.segment + ' chat-history-filter'}
                  aria-pressed={activeFilter === 'bookmarked'}
                  onClick={() => setFilter('bookmarked')}
                >
                  <Bookmark size={13} aria-hidden="true" />
                  <span>Bookmarked</span>
                  {bookmarkState.bookmarks.length > 0 && (
                    <span className="chat-history-filter-count">{bookmarkState.bookmarks.length}</span>
                  )}
                </button>
              </div>
            )}
            <span role="status">{searching
              ? `${matches.length} ${matches.length === 1 ? 'match' : 'matches'}${!state.loaded || state.loading || state.nextCursor || messageSearch?.loading || messageSearch?.nextCursor ? ' so far' : ''}`
              : activeFilter === 'bookmarked'
                ? `${matches.length} ${matches.length === 1 ? 'bookmarked chat' : 'bookmarked chats'}`
                : 'All workspaces'}</span>
          </div>
          <span role="status">{messageSearch?.loading ? 'Searching messages…' : searching && !messageSearch ? 'Enter to search messages' : 'Most recent first'}</span>
        </div>
        {state.warnings.map((warning) => <p key={warning} className="chat-history-notice" role="status">{warning.split('\n')[0]?.slice(0, 200)}. Try Refresh.</p>)}
        {openError && <p className="chat-history-notice" role="alert">{openError}</p>}
        {messageSearch?.error && <div className="chat-history-search-error" role="alert">
          <span>Message search failed: {messageSearch.error}</span>
          <button type="button" className={clientStyles.button} onClick={() => { void searchMessages(messageSearch.retryCursor) }}>Retry message search</button>
        </div>}
        {groups.map((group) => <section className="chat-history-day" key={group.key} aria-label={group.label}>
          <h2>{group.label}</h2>
          <ul>
            {group.threads.map((thread) => <HistoryRow
              key={thread.id}
              thread={thread}
              tabTitles={searching ? tabTitles.get(thread.id) : undefined}
              snippet={messageSearch?.snippets[thread.id]}
              workspace={historyWorkspace(thread, projects)}
              provider={providers?.find((provider) => provider.id === thread.providerId)?.label ?? thread.providerId}
              workStatus={threadWorkStatus(statuses, thread.id) ?? (thread.status?.type === 'active' ? 'running' : undefined)}
              bookmarked={bookmarkedIds.has(thread.id)}
              bookmarksAvailable={bookmarksAvailable}
              timeFormat={timeFormat}
              open={open}
              setMenu={setMenu}
            />)}
          </ul>
        </section>)}
        <div ref={more} className="chat-history-more" aria-live="polite">
          {state.error
            ? <><p role="alert">{state.error}</p><button className={clientStyles.button} type="button" onClick={() => { void store.retry() }}>Retry</button></>
            : state.loading ? <span>{searching ? 'Searching history…' : 'Loading history…'}</span>
            : !state.loaded ? null
            : activeFilter === 'bookmarked' && !matches.length && !searching ? <span>No bookmarked chats yet. Right-click a tab or chat to bookmark it.</span>
            : !state.threads.length && !searching ? <span>No chats yet.</span>
            : activeFilter === 'all' && state.nextCursor ? <button className={clientStyles.button} type="button" onClick={() => { void store.load() }}>Load older chats</button>
            : searching ? (!matches.length && !messageSearch?.loading && !messageSearch?.error
              ? <span>{messageSearch ? (activeFilter === 'bookmarked' ? 'No bookmarked chats match your search.' : 'No chats match your search.') : 'No chat or tab matches.'}</span> : null)
            : activeFilter === 'bookmarked' ? null
            : <span>Beginning of your history</span>}
          {messageSearch?.nextCursor && !messageSearch.error && <button className={clientStyles.button} type="button"
            disabled={messageSearch.loading} onClick={() => { void searchMessages(messageSearch.nextCursor!) }}>Load more message matches</button>}
        </div>
      </div>
    </div>
    {menu && visible && typeof document !== 'undefined' && (() => {
      const unread = menuStatus === 'finished' || menuStatus === 'failed'
      const bookmarked = bookmarkedIds.has(menu.thread.id)
      return createPortal(
        <div
          ref={menuRef}
          className={clientStyles.floatingPanel + ' chat-history-context-menu'}
          role="menu"
          aria-label="Chat options"
          onContextMenu={(event) => event.preventDefault()}
          onKeyDown={event => navigateButtonMenu(event, menu.trigger, () => setMenu(undefined))}
        >
          {bookmarksAvailable && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const title = tabTitles.get(menu.thread.id)?.at(-1)
                if (bookmarked && activeFilter === 'bookmarked') {
                  const rows = [...(scroll.current?.querySelectorAll<HTMLButtonElement>('.chat-history-row') ?? [])]
                  const index = rows.indexOf(menu.trigger)
                  const target = rows[index + 1] ?? rows[index - 1] ?? scroll.current?.querySelector<HTMLButtonElement>('.chat-history-filter[aria-pressed="true"]')
                  target?.focus({ preventScroll: true })
                } else menu.trigger.focus({ preventScroll: true })
                setOpenError('')
                void bookmarks?.setBookmarked(menu.thread, !bookmarked, title).catch(error => setOpenError(errorMessage(error)))
                setMenu(undefined)
              }}
            >
              {bookmarked ? 'Remove bookmark' : 'Bookmark'}
            </button>
          )}
          {menuCanToggleRead && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                menu.trigger.focus({ preventScroll: true })
                if (unread) status.acknowledge(menu.thread.id)
                else status.markUnread?.(menu.thread.id)
                setMenu(undefined)
              }}
            >
              {unread ? 'Mark as read' : 'Mark as unread'}
            </button>
          )}
        </div>,
        document.body,
      )
    })()}
  </section>
}

const chatHistory: BrowserPlugin = (ctx) => {
  const store = new ChatHistoryStore(async (cursor) => (
    await ctx.clientHost.call(CHAT_HISTORY_LIST, cursor ? { cursor } : {}) as unknown as ChatHistoryPage
  ))
  const status = new OptionalThreadStatusService(ctx)
  const bookmarks = new OptionalChatBookmarksService(ctx)
  ctx.effect(() => () => { store.dispose(); status.dispose(); bookmarks.dispose() }, 'chat-history.store')
  const services: HistoryServices = {
    store, status, bookmarks, session: ctx.clientSession, layout: ctx.clientWorkspaceLayout, host: ctx.clientHost,
    searchMessages: async (query, cursor, refresh) => await ctx.clientHost.call(CHAT_HISTORY_SEARCH, {
      query, ...(cursor ? { cursor } : {}), ...(refresh ? { refresh } : {}),
    }) as unknown as ChatHistorySearchPage,
  }
  ctx.clientWorkspaceLayout.registerPaneKind(ctx, {
    id: 'history', label: 'History', description: 'Browse all chats by date',
    shortcut: 'h', icon: History,
    renderer: (props) => <ChatHistoryPane {...props} services={services} />,
  })
  ctx.clientUi.registerStyle(ctx, 'chat-history', String(styles))
}
chatHistory.inject = ['clientHost', 'clientSession', 'clientUi', 'clientWorkspaceLayout']
export default chatHistory
