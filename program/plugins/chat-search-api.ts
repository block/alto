export const CHAT_SEARCH_OPEN_ACTION = 'chat.search.open'
export const CHAT_SEARCH_NEXT_ACTION = 'chat.search.next'
export const CHAT_SEARCH_PREVIOUS_ACTION = 'chat.search.previous'

export interface PaneChatSearchState {
  open: boolean
  query: string
  caseSensitive: boolean
  activeIndex: number
  focusRequest: number
  navigateRequest: number
}

export interface ClientChatSearchService {
  subscribe(listener: () => void): () => void
  snapshot(): number
  paneState(paneId: string): PaneChatSearchState
  open(paneId: string, initialQuery?: string): void
  close(paneId: string): void
  toggle(paneId: string, initialQuery?: string): void
  setQuery(paneId: string, query: string): void
  setCaseSensitive(paneId: string, caseSensitive: boolean): void
  setActiveIndex(paneId: string, index: number): void
  step(paneId: string, delta: 1 | -1): void
  canOpenFocused(): boolean
  isOpenFocused(): boolean
  openFocused(): void
  stepFocused(delta: 1 | -1): void
  syncHighlights(paneId: string, ranges: readonly Range[], activeRange?: Range): void
  clearHighlights(paneId: string): void
}

declare module 'cordis' {
  interface Context {
    clientChatSearch: ClientChatSearchService
  }
}
