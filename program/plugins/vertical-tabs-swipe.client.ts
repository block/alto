import type { Plugin } from 'cordis'
import './vertical-tabs-api.js'

/**
 * Browsers report trackpad scrolling without touch phases. A pause this long
 * means the fingers rested before lifting; a smoothly decaying run of deltas
 * means they lifted and macOS is sending momentum.
 */
const GESTURE_GAP_MS = 70
/**
 * Consecutive smoothly shrinking deltas that identify momentum after the
 * fingers lift. Fingers slowing down are noisier than this, so a long run
 * avoids releasing a swipe that is still in progress.
 */
const MOMENTUM_RUN = 5
/** Momentum shrinks by a steady ratio per event, within these bounds. */
const MOMENTUM_DECAY_MIN = 0.7
const MOMENTUM_DECAY_MAX = 0.98
/** Smallest delta that can begin a momentum run. */
const MOMENTUM_MIN_DELTA = 2
/** Content must be able to scroll at least this far in the swipe's direction to keep the gesture. */
const SCROLL_SLACK = 8
/** Horizontal travel, in CSS pixels, before the rail starts to follow. */
const START_DISTANCE = 4
/** Vertical travel that marks a gesture as an ordinary scroll before it starts. */
const VERTICAL_LOCK = 10
/** Recent samples used to measure release velocity. */
const VELOCITY_WINDOW_MS = 64
/** How far ahead the release velocity projects the rail when choosing where it settles. */
const PROJECTION_MS = 180

export interface WheelSample {
  deltaX: number
  deltaY: number
  time: number
}

export interface SwipeStart {
  hidden: boolean
  /** Visible fraction when the gesture begins, which may be mid-animation. */
  progress: number
  /** Rail width when shown, which maps finger travel one to one onto rail travel. */
  width: number
  /** Whether content under the pointer will scroll instead, given the swipe's direction. */
  scrolls?: (deltaX: number) => boolean
}

export type SwipeUpdate =
  | { kind: 'move'; progress: number }
  /** Velocity is in progress per millisecond, positive while opening. */
  | { kind: 'release'; hidden: boolean; velocity: number }

/** Coasting ignores the momentum tail of a released swipe, but not new finger movement. */
type Phase = 'idle' | 'pending' | 'tracking' | 'coasting' | 'ignored'

/**
 * Follows a two-finger horizontal trackpad gesture as the rail's visible
 * fraction. With natural scrolling, fingers moving left report a positive
 * deltaX, which closes the rail.
 */
export class RailSwipeTracker {
  private phase: Phase = 'idle'
  private last = Number.NEGATIVE_INFINITY
  private dx = 0
  private dy = 0
  private origin = 1
  /** Whether the gesture may only open the rail, which it may when the rail is hidden or hiding. */
  private opening = false
  private width = 1
  private progress = 1
  private samples: { delta: number; time: number }[] = []
  private coastDelta = 0
  /**
   * Direction of a horizontal gesture that was ignored, such as the momentum
   * tail of a swipe that already committed. Fingers coming back down cut that
   * tail off without a pause, so a reversal must start a new gesture.
   */
  private ignoredSign = 0
  private scrolls: ((deltaX: number) => boolean) | undefined

  get active(): boolean {
    return this.phase === 'tracking'
  }

  feed(sample: WheelSample, start: () => SwipeStart | undefined): SwipeUpdate | undefined {
    if (sample.time - this.last > GESTURE_GAP_MS && this.phase !== 'tracking') this.phase = 'idle'
    this.last = sample.time
    if (this.phase === 'coasting') {
      // Momentum only decays in its own direction. A reversal or any growth
      // means the fingers are down again, so a new gesture starts at once.
      const magnitude = Math.abs(sample.deltaX)
      const reversed = magnitude >= 1 && Math.sign(sample.deltaX) !== Math.sign(this.coastDelta)
      if (reversed || magnitude > Math.abs(this.coastDelta) + 0.5) this.phase = 'idle'
      else {
        if (magnitude > 0) this.coastDelta = sample.deltaX
        return undefined
      }
    }
    if (this.phase === 'ignored' && this.ignoredSign !== 0 && Math.abs(sample.deltaX) >= 1 && Math.sign(sample.deltaX) !== this.ignoredSign) {
      this.phase = 'idle'
    }
    if (this.phase === 'idle') {
      const begin = start()
      if (!begin) return this.ignore(0)
      this.phase = 'pending'
      this.origin = Math.min(1, Math.max(0, begin.progress))
      this.opening = begin.hidden
      this.width = Math.max(1, begin.width)
      this.scrolls = begin.scrolls
      this.dx = 0
      this.dy = 0
      this.samples = []
    }
    if (this.phase === 'ignored') return undefined
    this.dx += sample.deltaX
    this.dy += sample.deltaY
    if (this.phase === 'pending') {
      const x = Math.abs(this.dx)
      const y = Math.abs(this.dy)
      if (y > VERTICAL_LOCK && y >= x) return this.ignore(0)
      if (x < START_DISTANCE || x < 1.5 * y) return undefined
      // Only a swipe toward the other state moves the rail.
      if ((this.dx < 0) !== this.opening || this.scrolls?.(this.dx)) return this.ignore(Math.sign(this.dx))
      this.phase = 'tracking'
    }
    this.samples.push({ delta: sample.deltaX, time: sample.time })
    if (this.samples.length > 12) this.samples.shift()
    this.progress = Math.min(1, Math.max(0, this.origin - this.dx / this.width))
    if (this.momentumStarted()) {
      // Settle now, at the speed of the lift, instead of waiting out the tail.
      // Momentum only follows a flick, so the rail goes where it was flicked.
      const release: SwipeUpdate = { kind: 'release', hidden: sample.deltaX > 0, velocity: this.velocity() }
      this.phase = 'coasting'
      this.coastDelta = sample.deltaX
      return release
    }
    return { kind: 'move', progress: this.progress }
  }

  /** Ends a gesture whose fingers rested before lifting. */
  finish(): SwipeUpdate | undefined {
    const tracking = this.phase === 'tracking'
    this.phase = 'idle'
    return tracking ? this.release(0) : undefined
  }

  private ignore(sign: number): undefined {
    this.phase = 'ignored'
    this.ignoredSign = sign
    return undefined
  }

  private release(velocity: number): SwipeUpdate {
    const projected = this.progress + velocity * PROJECTION_MS
    return { kind: 'release', hidden: projected < 0.5, velocity }
  }

  private momentumStarted(): boolean {
    if (this.samples.length < MOMENTUM_RUN + 1) return false
    const recent = this.samples.slice(-(MOMENTUM_RUN + 1)).map(({ delta }) => delta)
    const sign = Math.sign(recent[0]!)
    if (sign === 0 || Math.abs(recent[0]!) < MOMENTUM_MIN_DELTA) return false
    for (let index = 1; index < recent.length; index++) {
      const previous = Math.abs(recent[index - 1]!)
      const current = Math.abs(recent[index]!)
      const ratio = current / previous
      if (Math.sign(recent[index]!) !== sign || ratio < MOMENTUM_DECAY_MIN || ratio > MOMENTUM_DECAY_MAX) return false
    }
    return true
  }

  private velocity(): number {
    const newest = this.samples.at(-1)
    if (!newest) return 0
    const window = this.samples.filter(({ time }) => newest.time - time <= VELOCITY_WINDOW_MS)
    if (window.length < 2) return 0
    const span = Math.max(8, newest.time - window[0]!.time)
    const travel = window.slice(1).reduce((sum, { delta }) => sum + delta, 0)
    return -travel / span / this.width
  }
}

/**
 * The transcript sets only overflow-y, which makes overflow-x compute as auto
 * too. Its sideways overflow is incidental, such as a long unbroken path, and
 * must not claim every swipe over the chat.
 */
const INCIDENTAL_SCROLLERS = '.conversation-feed'

/**
 * Whether an element under the pointer can scroll meaningfully further in the
 * swipe's direction. Code blocks, tables, and diffs that really scroll keep
 * the gesture until they reach their edge.
 */
function contentScrolls(target: EventTarget | null, deltaX: number): boolean {
  for (let node = target instanceof Element ? target : null; node && node !== document.body; node = node.parentElement) {
    if (node.scrollWidth <= node.clientWidth + SCROLL_SLACK || node.matches(INCIDENTAL_SCROLLERS)) continue
    const overflow = getComputedStyle(node).overflowX
    if (overflow !== 'auto' && overflow !== 'scroll' && overflow !== 'overlay') continue
    const room = deltaX > 0 ? node.scrollWidth - node.clientWidth - node.scrollLeft : node.scrollLeft
    if (room > SCROLL_SLACK) return true
  }
  return false
}

function railOpenWidth(): number {
  const rail = document.querySelector<HTMLElement>('.vertical-tab-rail')
  return rail ? parseFloat(getComputedStyle(rail).getPropertyValue('--vertical-tab-rail-open-width')) || 0 : 0
}

const verticalTabsSwipe: Plugin = (ctx) => {
  ctx.effect(() => {
    const tabs = ctx.clientVerticalTabs
    const tracker = new RailSwipeTracker()
    let endTimer: ReturnType<typeof setTimeout> | undefined
    const apply = (update: SwipeUpdate | undefined): void => {
      if (!update) return
      if (update.kind === 'move') {
        tabs.setPreview(update.progress)
        return
      }
      tabs.setHidden(update.hidden)
      tabs.endPreview(update.velocity)
    }
    const end = (): void => {
      endTimer = undefined
      apply(tracker.finish())
    }
    const onWheel = (event: WheelEvent): void => {
      apply(tracker.feed(
        { deltaX: event.deltaX, deltaY: event.deltaY, time: event.timeStamp },
        () => {
          const state = tabs.snapshot()
          if (state.orientation !== 'vertical' || event.ctrlKey || event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL) return undefined
          const width = railOpenWidth()
          const target = event.target
          return width > 0
            ? { hidden: state.hidden, width, progress: tabs.visibleFraction(), scrolls: (deltaX: number) => contentScrolls(target, deltaX) }
            : undefined
        },
      ))
      clearTimeout(endTimer)
      endTimer = setTimeout(end, GESTURE_GAP_MS)
    }
    window.addEventListener('wheel', onWheel, { capture: true, passive: true })
    return () => {
      window.removeEventListener('wheel', onWheel, { capture: true })
      clearTimeout(endTimer)
      if (tracker.active) tabs.endPreview(0)
    }
  }, 'vertical-tabs-swipe.wheel')
}

verticalTabsSwipe.inject = ['clientVerticalTabs']

export default verticalTabsSwipe
