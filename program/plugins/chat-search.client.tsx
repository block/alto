import {
  ChevronDown,
  ChevronUp,
  Search,
  X,
} from 'lucide-react'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import type {
  BrowserPlugin,
  ClientUiService,
} from '../../src/client/plugin-api.js'
import {
  type ClientChatSearchService,
  type PaneChatSearchState,
} from './chat-search-api.js'
import {
  clampMatchIndex,
  findDomMatches,
  findUnrenderedMatches,
  hasTextMatch,
  nextMatchIndex,
  searchableActivityText,
  scrollTargetForMatch,
  selectedSearchSeed,
  type ChatSearchDomMatch,
  type FoldedTurnMatch,
} from './chat-search-model.js'
import { ACTIVITY_REVEAL_EVENT } from './ui/activity.js'
import { uiStyles } from './ui/appearance.js'
import { scrollToConversationPosition } from './ui/conversation-scroll.js'
import type {
  ClientWorkspaceLayoutService,
  WorkspacePaneAddonProps,
} from './workspace-layout-api.js'
import styles from './chat-search.css'

const MATCH_HIGHLIGHT_NAME = 'alto-chat-search-match'
const CURRENT_HIGHLIGHT_NAME = 'alto-chat-search-current'
const FOLDED_TOOL = 'button:is(.activity-tool-heading, .activity-tool-group-summary)[aria-expanded="false"]'

function hiddenToolDetails(article: HTMLElement, query: string, caseSensitive: boolean): HTMLButtonElement | null {
  const toggle = article.querySelector<HTMLButtonElement>(FOLDED_TOOL)
  if (toggle) return toggle
  // A readable tool summary may omit an ID or other metadata. Reveal the
  // original JSON for such a search, leaving visible summary hits alone.
  const raw = article.querySelector<HTMLButtonElement>('.activity-detail-format[aria-pressed="false"]')
  if (!raw) return null
  const summary = article.querySelector('.activity-detail-fields')
  return hasTextMatch(summary?.textContent ?? '', query, caseSensitive) ? null : raw
}

const EMPTY_PANE_STATE: PaneChatSearchState = {
  open: false,
  query: '',
  caseSensitive: false,
  activeIndex: -1,
  focusRequest: 0,
  navigateRequest: 0,
}

interface PaneHighlightEntry {
  ranges: readonly Range[]
  activeRange?: Range | undefined
}

function cssHighlightRegistry(): HighlightRegistry | undefined {
  if (typeof CSS === 'undefined' || typeof Highlight === 'undefined') return undefined
  return 'highlights' in CSS ? CSS.highlights : undefined
}

function paneElement(paneId: string): HTMLElement | undefined {
  if (typeof document === 'undefined') return undefined
  return [...document.querySelectorAll<HTMLElement>('[data-workspace-pane-id]')]
    .find((candidate) => candidate.dataset.workspacePaneId === paneId)
}

function paneFeed(paneId: string): HTMLElement | null {
  return paneElement(paneId)?.querySelector<HTMLElement>('.conversation-feed') ?? null
}

export class ChatSearchService implements ClientChatSearchService {
  private readonly states = new Map<string, PaneChatSearchState>()
  private readonly highlights = new Map<string, PaneHighlightEntry>()
  private readonly listeners = new Set<() => void>()
  private revision = 0
  private disposed = false

  constructor(private readonly layout: ClientWorkspaceLayoutService) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  snapshot = (): number => this.revision

  paneState(paneId: string): PaneChatSearchState {
    return this.states.get(paneId) ?? EMPTY_PANE_STATE
  }

  open(paneId: string, initialQuery?: string): void {
    const current = this.paneState(paneId)
    const nextQuery = initialQuery !== undefined && initialQuery !== ''
      ? initialQuery
      : current.query
    const queryChanged = nextQuery !== current.query
    this.updatePane(paneId, {
      ...current,
      open: true,
      query: nextQuery,
      activeIndex: queryChanged ? 0 : current.activeIndex,
      focusRequest: current.focusRequest + 1,
      navigateRequest: queryChanged ? current.navigateRequest + 1 : current.navigateRequest,
    })
  }

  close(paneId: string): void {
    const current = this.states.get(paneId)
    this.clearHighlights(paneId)
    if (!current?.open) return
    this.updatePane(paneId, {
      ...current,
      open: false,
    })
  }

  toggle(paneId: string, initialQuery?: string): void {
    if (this.paneState(paneId).open) this.close(paneId)
    else this.open(paneId, initialQuery)
  }

  setQuery(paneId: string, query: string): void {
    const current = this.paneState(paneId)
    if (current.query === query) return
    this.updatePane(paneId, {
      ...current,
      query,
      activeIndex: query ? 0 : -1,
      navigateRequest: query ? current.navigateRequest + 1 : current.navigateRequest,
    })
  }

  setCaseSensitive(paneId: string, caseSensitive: boolean): void {
    const current = this.paneState(paneId)
    if (current.caseSensitive === caseSensitive) return
    this.updatePane(paneId, {
      ...current,
      caseSensitive,
      activeIndex: current.query ? 0 : -1,
      navigateRequest: current.query ? current.navigateRequest + 1 : current.navigateRequest,
    })
  }

  setActiveIndex(paneId: string, index: number): void {
    const current = this.paneState(paneId)
    if (current.activeIndex === index) return
    this.updatePane(paneId, {
      ...current,
      activeIndex: index,
    })
  }

  step(paneId: string, delta: 1 | -1): void {
    const current = this.paneState(paneId)
    if (!current.open || !current.query) return
    const total = this.highlights.get(paneId)?.ranges.length ?? 0
    if (total <= 0) return
    this.updatePane(paneId, {
      ...current,
      activeIndex: nextMatchIndex(current.activeIndex, total, delta),
      navigateRequest: current.navigateRequest + 1,
    })
  }

  canOpenFocused(): boolean {
    return this.focusedChatPaneId() !== undefined
  }

  isOpenFocused(): boolean {
    const paneId = this.focusedChatPaneId()
    return paneId !== undefined && this.paneState(paneId).open
  }

  openFocused(): void {
    const paneId = this.focusedChatPaneId()
    if (!paneId) return
    const current = this.paneState(paneId)
    const seed = !current.open ? selectedSearchSeed(paneFeed(paneId)) : undefined
    this.open(paneId, seed)
  }

  stepFocused(delta: 1 | -1): void {
    const paneId = this.focusedChatPaneId()
    if (!paneId) return
    this.step(paneId, delta)
  }

  syncHighlights(paneId: string, ranges: readonly Range[], activeRange?: Range): void {
    if (this.disposed) return
    if (ranges.length === 0) {
      this.clearHighlights(paneId)
      return
    }
    this.highlights.set(paneId, { ranges, activeRange })
    this.applyHighlights()
  }

  clearHighlights(paneId: string): void {
    if (!this.highlights.delete(paneId)) return
    this.applyHighlights()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.highlights.clear()
    this.states.clear()
    const registry = cssHighlightRegistry()
    registry?.delete(MATCH_HIGHLIGHT_NAME)
    registry?.delete(CURRENT_HIGHLIGHT_NAME)
    this.listeners.clear()
  }

  private focusedChatPaneId(): string | undefined {
    if (this.layout.activePage()) return undefined
    const targets = this.layout.paneTargets()
    const focused = targets.find((target) => target.focused)
    return focused?.paneId
  }

  private updatePane(paneId: string, next: PaneChatSearchState): void {
    if (this.disposed) return
    this.states.set(paneId, next)
    this.revision += 1
    for (const listener of this.listeners) listener()
  }

  private applyHighlights(): void {
    const registry = cssHighlightRegistry()
    if (!registry) return
    const allRanges: Range[] = []
    const activeRanges: Range[] = []
    for (const entry of this.highlights.values()) {
      for (const range of entry.ranges) {
        if (range === entry.activeRange) activeRanges.push(range)
        else allRanges.push(range)
      }
    }
    if (allRanges.length) registry.set(MATCH_HIGHLIGHT_NAME, new Highlight(...allRanges))
    else registry.delete(MATCH_HIGHLIGHT_NAME)
    if (activeRanges.length) registry.set(CURRENT_HIGHLIGHT_NAME, new Highlight(...activeRanges))
    else registry.delete(CURRENT_HIGHLIGHT_NAME)
  }
}

function ChatSearchTrigger({
  paneId,
  visible,
  service,
}: WorkspacePaneAddonProps & {
  service: ClientChatSearchService
}): ReactNode {
  useSyncExternalStore(service.subscribe, service.snapshot, service.snapshot)
  if (!visible) return null
  const open = service.paneState(paneId).open
  return (
    <button
      className={`${uiStyles.iconButton} chat-search-trigger`}
      type="button"
      aria-label="Find in chat"
      aria-pressed={open}
      title="Find in chat (⌘F)"
      onClick={(event) => {
        event.stopPropagation()
        const seed = !open ? selectedSearchSeed(paneFeed(paneId)) : undefined
        service.toggle(paneId, seed)
      }}
    >
      <Search size={13} strokeWidth={1.75} />
    </button>
  )
}

function ActiveChatSearchBar({
  paneId,
  session,
  service,
  ui,
  paneState,
}: WorkspacePaneAddonProps & {
  service: ClientChatSearchService
  ui: ClientUiService
  paneState: PaneChatSearchState
}): ReactNode {
  const sessionState = useSyncExternalStore(session.subscribe, session.snapshot, session.snapshot)
  const inputRef = useRef<HTMLInputElement>(null)
  const revealedRef = useRef<string | undefined>(undefined)
  const lastNavigateRef = useRef<number>(0)
  const [matchState, setMatchState] = useState<{
    query: string
    caseSensitive: boolean
    items: ChatSearchDomMatch[]
  }>({
    query: '',
    caseSensitive: false,
    items: [],
  })
  const [foldedTurns, setFoldedTurns] = useState<FoldedTurnMatch[]>([])
  const [foldedMatchCount, setFoldedMatchCount] = useState(0)
  const matchesReady = matchState.query === paneState.query
    && matchState.caseSensitive === paneState.caseSensitive
  const matches = matchesReady ? matchState.items : []

  const closeAndRestoreFocus = useCallback((): void => {
    service.close(paneId)
    paneFeed(paneId)?.focus({ preventScroll: true })
  }, [paneId, service])

  useLayoutEffect(() => {
    const input = inputRef.current
    if (!input) return
    input.focus({ preventScroll: true })
    input.select()
  }, [paneState.focusRequest])

  useEffect(() => {
    revealedRef.current = undefined
  }, [paneState.query, paneState.caseSensitive, sessionState.threadId])

  useEffect(() => {
    const feed = paneFeed(paneId)
    if (!feed) {
      setMatchState({
        query: paneState.query,
        caseSensitive: paneState.caseSensitive,
        items: [],
      })
      setFoldedTurns([])
      setFoldedMatchCount(0)
      service.clearHighlights(paneId)
      return
    }

    let frame: number | undefined
    const scan = (): void => {
      frame = undefined
      const query = paneState.query
      if (!query) {
        setMatchState({
          query: '',
          caseSensitive: paneState.caseSensitive,
          items: [],
        })
        setFoldedTurns([])
        setFoldedMatchCount(0)
        service.clearHighlights(paneId)
        return
      }

      const found = findDomMatches(feed, query, paneState.caseSensitive)
      setMatchState({
        query,
        caseSensitive: paneState.caseSensitive,
        items: found,
      })

      const renderedIds = new Set<string>()
      const collapsedIds = new Set<string>()
      for (const article of feed.querySelectorAll<HTMLElement>('[data-activity-id]')) {
        const id = article.dataset.activityId
        if (!id) continue
        renderedIds.add(id)
        if (hiddenToolDetails(article, query, paneState.caseSensitive)) {
          collapsedIds.add(id)
        }
      }
      const unrendered = findUnrenderedMatches(
        sessionState.activities,
        renderedIds,
        query,
        paneState.caseSensitive,
        collapsedIds,
      )
      setFoldedTurns(unrendered.foldedTurns)
      setFoldedMatchCount(unrendered.foldedMatchCount)

      if (
        unrendered.earliestUnwindowedActivityId
        && revealedRef.current !== unrendered.earliestUnwindowedActivityId
      ) {
        revealedRef.current = unrendered.earliestUnwindowedActivityId
        document.dispatchEvent(new CustomEvent(ACTIVITY_REVEAL_EVENT, {
          detail: { activityId: unrendered.earliestUnwindowedActivityId },
        }))
      }
    }

    const schedule = (): void => {
      if (frame === undefined) frame = window.requestAnimationFrame(scan)
    }

    const content = feed.querySelector<HTMLElement>('.conversation-feed-content') ?? feed
    const observer = new MutationObserver(schedule)
    observer.observe(content, { childList: true, subtree: true, characterData: true })
    scan()

    return () => {
      if (frame !== undefined) window.cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [
    paneId,
    paneState.query,
    paneState.caseSensitive,
    sessionState.activities,
    sessionState.threadId,
    service,
  ])

  const effectiveIndex = useMemo(
    () => clampMatchIndex(paneState.activeIndex, matches.length),
    [paneState.activeIndex, matches.length],
  )

  useEffect(() => {
    if (!matchesReady) return
    if (effectiveIndex !== paneState.activeIndex) {
      service.setActiveIndex(paneId, effectiveIndex)
    }
  }, [effectiveIndex, matchesReady, paneId, paneState.activeIndex, service])

  useEffect(() => {
    if (!matchesReady) return
    const ranges = matches.map((match) => match.range)
    const activeRange = effectiveIndex >= 0 ? matches[effectiveIndex]?.range : undefined
    service.syncHighlights(paneId, ranges, activeRange)
  }, [effectiveIndex, matches, matchesReady, paneId, service])

  useEffect(() => {
    return () => service.clearHighlights(paneId)
  }, [paneId, service])

  useEffect(() => {
    if (
      !matchesReady
      || !paneState.query
      || effectiveIndex < 0
      || lastNavigateRef.current === paneState.navigateRequest
    ) return
    const match = matches[effectiveIndex]
    const feed = paneFeed(paneId)
    if (!match || !feed) return
    lastNavigateRef.current = paneState.navigateRequest

    scrollToConversationPosition(feed, () => {
      if (!feed.contains(match.range.startContainer)) return undefined
      let rect = match.range.getBoundingClientRect()
      const output = match.range.startContainer.parentElement?.closest<HTMLElement>('.activity-detail-scroll')
      if (output && output.scrollHeight > output.clientHeight) {
        const viewport = output.getBoundingClientRect()
        if (rect.top < viewport.top || rect.bottom > viewport.bottom) {
          output.scrollTop += rect.top - viewport.top + (rect.height - viewport.height) / 2
          rect = match.range.getBoundingClientRect()
        }
      }
      if (rect.width === 0 && rect.height === 0) {
        const article = [...feed.querySelectorAll<HTMLElement>('[data-activity-id]')]
          .find((candidate) => candidate.dataset.activityId === match.activityId)
        if (!article) return undefined
        rect = article.getBoundingClientRect()
      }
      return scrollTargetForMatch(
        feed.getBoundingClientRect().top,
        feed.scrollTop,
        feed.scrollHeight,
        feed.clientHeight,
        rect.top,
        rect.height,
      )
    })
  }, [effectiveIndex, matches, paneId, paneState.navigateRequest, paneState.query])

  useEffect(() => {
    const onEscape = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (ui.overlays.snapshot()) return
      const scope = paneElement(paneId)
      const target = event.target as HTMLElement | null
      if (!scope || !target || !scope.contains(target)) return
      if (target.closest('.composer')) return
      event.preventDefault()
      event.stopPropagation()
      closeAndRestoreFocus()
    }
    window.addEventListener('keydown', onEscape)
    return () => window.removeEventListener('keydown', onEscape)
  }, [closeAndRestoreFocus, paneId, ui.overlays])

  const expandFoldedMatches = (): void => {
    const feed = paneFeed(paneId)
    if (!feed || !foldedTurns.length) return
    const anchors = new Set(foldedTurns.map((entry) => entry.anchorActivityId))
    const targetIds = new Set(foldedTurns.flatMap((entry) => entry.activityIds))
    // Only reveal groups containing a result. Keep the count through each
    // tool so we can check a whole interval without mounting its children.
    const hits = new Map<string, number>()
    const detailIds = new Set<string>()
    let count = 0
    for (const item of sessionState.activities) {
      if (item.kind !== 'tool' && item.kind !== 'command') continue
      if (targetIds.has(item.id)) {
        count++
        // A heading match needs the group open, but can leave its output folded.
        if (hasTextMatch(searchableActivityText(item, 'details'), paneState.query, paneState.caseSensitive)) {
          detailIds.add(item.id)
        }
      }
      hits.set(item.id, count)
    }
    const turns = new Set<HTMLElement>()
    for (const article of feed.querySelectorAll<HTMLElement>('[data-activity-id]')) {
      const id = article.dataset.activityId
      if (!id || !anchors.has(id)) continue
      const turn = article.closest<HTMLElement>('.activity-turn')
      if (turn) turns.add(turn)
    }

    const expandNested = (remainingAttempts: number): void => {
      if (!feed.isConnected) return
      let expandedAny = false
      for (const turn of turns) {
        for (const groupSummary of turn.querySelectorAll<HTMLButtonElement>(
          '[data-first-tool] > .activity-tool-group-summary[aria-expanded="false"]',
        )) {
          const { firstTool, lastTool } = groupSummary.parentElement!.dataset
          if (firstTool && lastTool && !targetIds.has(firstTool) && hits.get(firstTool) === hits.get(lastTool)) continue
          groupSummary.click()
          expandedAny = true
        }
      }
      for (const article of feed.querySelectorAll<HTMLElement>('[data-activity-id]')) {
        const id = article.dataset.activityId
        if (!id || !detailIds.has(id)) continue
        const toggle = hiddenToolDetails(article, paneState.query, paneState.caseSensitive)
        if (toggle) {
          toggle.click()
          expandedAny = true
        }
      }
      if (expandedAny && remainingAttempts > 0) {
        window.requestAnimationFrame(() => expandNested(remainingAttempts - 1))
      }
    }

    let openedTurn = false
    for (const turn of turns) {
      const summary = turn.querySelector<HTMLButtonElement>('.activity-turn-summary[aria-expanded="false"]')
      if (summary) {
        summary.click()
        openedTurn = true
      }
    }
    if (openedTurn) {
      window.requestAnimationFrame(() => expandNested(3))
    } else {
      expandNested(2)
    }
  }

  const onInputKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeAndRestoreFocus()
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      service.step(paneId, event.shiftKey ? -1 : 1)
    }
  }

  const hasQuery = paneState.query.length > 0
  const hasMatches = matches.length > 0
  const statusText = hasQuery
    ? hasMatches ? `${effectiveIndex + 1} / ${matches.length}` : 'No matches'
    : ''
  const showFoldedRow = hasQuery && foldedMatchCount > 0
  const showEarlierRow = hasQuery && sessionState.hasEarlierActivities

  return (
    <div
      className={`${uiStyles.panel} chat-search-bar`}
      role="search"
      aria-label="Find in chat"
    >
      <div className="chat-search-row">
        <div className={`${uiStyles.field} chat-search-field`}>
          <Search size={14} strokeWidth={1.75} className="chat-search-icon" aria-hidden="true" />
          <input
            ref={inputRef}
            className={`${uiStyles.input} chat-search-input`}
            type="text"
            autoComplete="off"
            spellCheck={false}
            value={paneState.query}
            placeholder="Find in chat…"
            aria-label="Find in chat"
            onChange={(event) => service.setQuery(paneId, event.target.value)}
            onKeyDown={onInputKeyDown}
          />
          {statusText && (
            <span
              className={`chat-search-count${hasMatches ? '' : ' is-empty'}`}
              role="status"
              aria-live="polite"
            >
              {statusText}
            </span>
          )}
        </div>
        <div className="chat-search-controls">
          <button
            className={`${uiStyles.iconButton} chat-search-control chat-search-case`}
            type="button"
            aria-label="Match case"
            aria-pressed={paneState.caseSensitive}
            title="Match case"
            onClick={() => service.setCaseSensitive(paneId, !paneState.caseSensitive)}
          >
            Aa
          </button>
          <button
            className={`${uiStyles.iconButton} chat-search-control`}
            type="button"
            aria-label="Previous match"
            title="Previous match (⇧↵)"
            disabled={!hasMatches}
            onClick={() => service.step(paneId, -1)}
          >
            <ChevronUp size={14} strokeWidth={1.75} />
          </button>
          <button
            className={`${uiStyles.iconButton} chat-search-control`}
            type="button"
            aria-label="Next match"
            title="Next match (↵)"
            disabled={!hasMatches}
            onClick={() => service.step(paneId, 1)}
          >
            <ChevronDown size={14} strokeWidth={1.75} />
          </button>
          <button
            className={`${uiStyles.iconButton} chat-search-control`}
            type="button"
            aria-label="Close find in chat"
            title="Close (Esc)"
            onClick={closeAndRestoreFocus}
          >
            <X size={14} strokeWidth={1.75} />
          </button>
        </div>
      </div>
      {showFoldedRow && (
        <div className="chat-search-extra">
          <span>
            {foldedMatchCount} {foldedMatchCount === 1 ? 'match' : 'matches'} in folded details
          </span>
          <button
            className={`${uiStyles.button} ghost chat-search-extra-action`}
            type="button"
            onClick={expandFoldedMatches}
          >
            Expand
          </button>
        </div>
      )}
      {showEarlierRow && (
        <div className="chat-search-extra">
          <span>Earlier messages are not loaded yet</span>
          <button
            className={`${uiStyles.button} ghost chat-search-extra-action`}
            type="button"
            disabled={sessionState.loadingEarlierActivities}
            onClick={() => void session.loadEarlierActivities()}
          >
            {sessionState.loadingEarlierActivities ? 'Loading…' : 'Load earlier'}
          </button>
        </div>
      )}
    </div>
  )
}

function ChatSearchBar(
  props: WorkspacePaneAddonProps & {
    service: ClientChatSearchService
    ui: ClientUiService
  },
): ReactNode {
  useSyncExternalStore(props.service.subscribe, props.service.snapshot, props.service.snapshot)
  const paneState = props.service.paneState(props.paneId)
  if (!props.visible || !paneState.open) return null
  return <ActiveChatSearchBar {...props} paneState={paneState} />
}

const chatSearchClient: BrowserPlugin = (ctx) => {
  const ui = ctx.clientUi
  const layout = ctx.clientWorkspaceLayout
  const service = new ChatSearchService(layout)
  ctx.provide('clientChatSearch', service)

  layout.registerPaneAddon(ctx, {
    id: 'chat-search-trigger',
    placement: 'pane-title',
    order: 90,
    renderer: (props) => <ChatSearchTrigger {...props} service={service} />,
  })

  layout.registerPaneAddon(ctx, {
    id: 'chat-search-bar',
    placement: 'conversation-overlay',
    order: 10,
    renderer: (props) => <ChatSearchBar {...props} service={service} ui={ui} />,
  })

  ui.registerStyle(ctx, 'chat-search', String(styles))

  return () => service.dispose()
}

chatSearchClient.inject = ['clientUi', 'clientWorkspaceLayout']
chatSearchClient.provide = 'clientChatSearch'

export default chatSearchClient
