export const CONVERSATION_FOLLOW_LATEST_EVENT = 'alto:conversation-follow-latest'
const CONVERSATION_NAVIGATE_EVENT = 'alto:conversation-navigate'
type ScrollDestination = () => number | undefined

function scrollBehavior(): ScrollBehavior {
  const reduced = document.documentElement.dataset.altoMotion === 'off'
    || window.matchMedia('(prefers-reduced-motion: reduce)').matches
  return reduced ? 'auto' : 'smooth'
}

/** Keep the destination measurable while older turns acquire their actual heights. */
export function scrollToConversationPosition(feed: HTMLElement, destination: ScrollDestination): void {
  feed.dispatchEvent(new CustomEvent(CONVERSATION_NAVIGATE_EVENT, { detail: destination }))
}

export function requestConversationFollowLatest(origin: HTMLElement): void {
  const feed = origin
    .closest<HTMLElement>('.workspace-chat-pane, main')
    ?.querySelector<HTMLElement>('.conversation-feed')
  feed?.dispatchEvent(new Event(CONVERSATION_FOLLOW_LATEST_EVENT))
}

export interface ConversationScrollPlan {
  target: 'top' | 'bottom'
  behavior: ScrollBehavior
}

export function conversationScrollPlan(
  hasContent: boolean,
  animate: boolean,
): ConversationScrollPlan {
  if (!hasContent) return { target: 'top', behavior: 'auto' }
  return {
    target: 'bottom',
    behavior: animate ? 'smooth' : 'auto',
  }
}

export function conversationAtBottom(
  scrollHeight: number,
  scrollTop: number,
  clientHeight: number,
  threshold = 2,
): boolean {
  return scrollHeight <= clientHeight
    || scrollHeight - scrollTop - clientHeight <= threshold
}

export function conversationAwayFromBottom(
  scrollHeight: number,
  scrollTop: number,
  clientHeight: number,
  threshold = 80,
): boolean {
  return scrollHeight > clientHeight
    && scrollHeight - scrollTop - clientHeight > threshold
}

export function conversationShouldReleaseFollow(
  awayFromBottom: boolean,
  userInitiated: boolean,
): boolean {
  return awayFromBottom && userInitiated
}

export function conversationFollowingAfterScroll(
  following: boolean,
  awayFromBottom: boolean,
  atBottom: boolean,
  userInitiated: boolean,
): boolean {
  if (conversationShouldReleaseFollow(awayFromBottom, userInitiated)) return false
  if (atBottom) return true
  return following
}

export function conversationShouldScrollUpdate(
  threadChanged: boolean,
  turnStarted: boolean,
  turnCompleted: boolean,
  hasContent: boolean,
  followLatest: boolean,
): boolean {
  // The reveal controller drains the last buffered characters. Completing a
  // turn does not create a second, immediate scroll operation.
  return threadChanged || (!turnCompleted && (turnStarted || !hasContent || followLatest))
}

interface PendingScroll {
  target: 'top' | 'bottom'
  behavior: ScrollBehavior
}

/**
 * Sole owner of conversation scroll writes. Transport events, Markdown
 * playback, and ResizeObserver callbacks may request a follow, but only this
 * controller decides whether to write and coalesces requests to one frame.
 */
export class ConversationScrollController {
  private userIntentUntil = 0
  private cancelNavigation: (() => void) | undefined
  private frame: number | undefined
  private pending: PendingScroll | undefined
  private resizeObserver: ResizeObserver | undefined

  constructor(
    private readonly feed: HTMLElement,
    private readonly content: HTMLElement,
    private readonly setJumpVisible: (visible: boolean) => void,
    private following = true,
  ) {}

  start(): void {
    this.feed.addEventListener('scroll', this.onScroll, { passive: true })
    this.feed.addEventListener('wheel', this.onWheel, { passive: true })
    this.feed.addEventListener('touchstart', this.onUserIntent, { passive: true })
    this.feed.addEventListener('pointerdown', this.onUserIntent, { passive: true })
    this.feed.addEventListener('keydown', this.onKeyDown)
    this.feed.addEventListener(CONVERSATION_FOLLOW_LATEST_EVENT, this.onFollowLatest)
    this.feed.addEventListener(CONVERSATION_NAVIGATE_EVENT, this.onNavigate)
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(this.onResize)
      this.resizeObserver.observe(this.content)
      // A growing composer shrinks the feed without resizing its content.
      this.resizeObserver.observe(this.feed)
    } else {
      this.refresh()
    }
  }

  dispose(): void {
    this.feed.removeEventListener('scroll', this.onScroll)
    this.feed.removeEventListener('wheel', this.onWheel)
    this.feed.removeEventListener('touchstart', this.onUserIntent)
    this.feed.removeEventListener('pointerdown', this.onUserIntent)
    this.feed.removeEventListener('keydown', this.onKeyDown)
    this.feed.removeEventListener(CONVERSATION_FOLLOW_LATEST_EVENT, this.onFollowLatest)
    this.feed.removeEventListener(CONVERSATION_NAVIGATE_EVENT, this.onNavigate)
    this.cancelNavigation?.()
    this.resizeObserver?.disconnect()
    if (this.frame !== undefined) window.cancelAnimationFrame(this.frame)
  }

  isFollowing(): boolean {
    return this.following
  }

  refresh(): void {
    this.setJumpVisible(!this.following && this.awayFromBottom())
  }

  follow(
    target: PendingScroll['target'] = 'bottom',
    behavior: ScrollBehavior = 'auto',
    force = false,
  ): void {
    if (force) {
      this.userIntentUntil = 0
      this.cancelNavigation?.()
      this.following = true
      this.setJumpVisible(false)
    } else if (!this.following) {
      this.refresh()
      return
    }
    // A streaming update in the same frame must not replace a deliberate jump.
    if (!force && this.pending?.behavior === 'smooth') return
    this.pending = { target, behavior: behavior === 'smooth' ? scrollBehavior() : behavior }
    if (this.frame !== undefined) return
    this.frame = window.requestAnimationFrame(() => {
      this.frame = undefined
      const pending = this.pending
      this.pending = undefined
      if (!pending || !this.following) return
      const top = pending.target === 'top' ? 0 : this.feed.scrollHeight
      this.feed.scrollTo({ top, behavior: pending.behavior })
      if (pending.behavior === 'auto') this.refresh()
    })
  }

  jumpToLatest(): void {
    this.follow('bottom', 'smooth', true)
  }

  private atBottom(): boolean {
    return conversationAtBottom(
      this.feed.scrollHeight,
      this.feed.scrollTop,
      this.feed.clientHeight,
    )
  }

  private awayFromBottom(): boolean {
    return conversationAwayFromBottom(
      this.feed.scrollHeight,
      this.feed.scrollTop,
      this.feed.clientHeight,
    )
  }

  private readonly onFollowLatest = (): void => {
    this.jumpToLatest()
  }

  private releaseFollow(): void {
    this.following = false
    this.pending = undefined
  }

  private readonly onNavigate = (event: Event): void => {
    const destination = (event as CustomEvent<ScrollDestination>).detail
    if (typeof destination !== 'function') return
    this.cancelNavigation?.()
    this.releaseFollow()
    let frame: number | undefined
    const cancel = (): void => {
      this.feed.removeEventListener('scrollend', align)
      if (frame !== undefined) window.cancelAnimationFrame(frame)
      this.cancelNavigation = undefined
    }
    // Offscreen turns start with estimated heights. Measure only the chosen
    // target after the native scroll, allowing a few frames for newly visible
    // turns to lay out. A wheel, click, or newer jump always takes priority.
    let frames = 0
    const align = (): void => {
      const top = destination()
      if (top !== undefined && ++frames <= 6) {
        const inPlace = Math.abs(top - this.feed.scrollTop) <= 1
        if (!inPlace) this.feed.scrollTop = top
        // With content-visibility, the first two frames can still report
        // the same placeholder heights even after an instant jump.
        if (!inPlace || frames < 3) {
          frame = window.requestAnimationFrame(align)
          return
        }
      }
      cancel()
      this.following = this.atBottom()
      this.refresh()
    }
    const start = (attempts: number): void => {
      const top = destination()
      if (top === undefined) {
        // A windowed turn may still be mounting in response to a reveal.
        if (attempts > 0) frame = window.requestAnimationFrame(() => start(attempts - 1))
        else align()
        return
      }
      const behavior = scrollBehavior()
      if (behavior === 'smooth' && Math.abs(top - this.feed.scrollTop) > 1) {
        this.feed.addEventListener('scrollend', align, { once: true })
      } else {
        frame = window.requestAnimationFrame(align)
      }
      this.feed.scrollTo({ top, behavior })
    }
    this.cancelNavigation = cancel
    start(12)
  }

  private readonly onUserIntent = (): void => {
    this.cancelNavigation?.()
    this.userIntentUntil = window.performance.now() + 1_000
  }

  private readonly onWheel = (event: WheelEvent): void => {
    if (event.ctrlKey || !event.deltaY) return
    this.onUserIntent()
    if (event.deltaY < 0) this.releaseFollow()
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) {
      this.onUserIntent()
      if (event.key === 'ArrowUp' || event.key === 'PageUp' || event.key === 'Home' || (event.key === ' ' && event.shiftKey)) {
        this.releaseFollow()
      }
    }
  }

  private readonly onScroll = (): void => {
    // Chromium can move only one or two pixels on the first smooth-scroll
    // frame. Crossing that tolerance on the way out is not a return to live.
    if (this.cancelNavigation) {
      this.refresh()
      return
    }
    const away = this.awayFromBottom()
    const userInitiated = window.performance.now() <= this.userIntentUntil
    this.following = conversationFollowingAfterScroll(
      this.following,
      away,
      this.atBottom(),
      userInitiated,
    )
    this.setJumpVisible(away && !this.following)
  }

  private readonly onResize = (): void => {
    if (!this.following) {
      this.refresh()
      return
    }
    // ResizeObserver runs after layout and before paint. Scrolling here keeps
    // new lines from painting for one frame below the fold or under the fade.
    // A pending smooth scroll, such as Jump to latest, still runs in its frame.
    if (this.pending?.behavior === 'smooth') return
    this.feed.scrollTop = this.feed.scrollHeight
    this.refresh()
  }
}
