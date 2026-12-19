import { PanelLeft, PanelLeftClose, PanelLeftOpen } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { clientStyles, type BrowserPlugin } from '../../src/client/plugin-api.js'
import type { ClientVerticalTabsService, VerticalTabPreferences } from './vertical-tabs-api.js'
import { trackResizeDrag } from './ui/resize-drag.js'
import {
  WORKSPACE_TOOLS_RAIL_ATTRIBUTE,
  type WorkspaceTabAddonRegistration,
  type WorkspaceTabOrientation,
  type WorkspaceTabRailProps,
} from './workspace-layout-api.js'
import styles from './vertical-tabs.css'

const STORAGE_KEY = 'codex-cordis.vertical-tabs'
const DEFAULT_WIDTH = 232
const MIN_WIDTH = 168
const MAX_WIDTH = 400
/** Below this workspace width the rail shows only tab icons. */
const COMPACT_WORKSPACE_WIDTH = 720
/** Icon-only rail widths; on macOS the window buttons set it. */
const COLLAPSED_WIDTH = 48
const DARWIN_COLLAPSED_WIDTH = 76
/** Spring stiffness per square millisecond; critical damping settles in about 200ms. */
const SPRING_STIFFNESS = 0.0006
const SPRING_DAMPING = 2 * Math.sqrt(SPRING_STIFFNESS)
/** Where the top-left pane title starts while the rail is hidden: past the window buttons and reveal control. */
const HIDDEN_TITLE_INSET = 44
const DARWIN_HIDDEN_TITLE_INSET = 120
const TITLE_CLEARANCE_PROPERTY = '--vertical-tab-title-clearance'

export interface RailMotion {
  /** Visible fraction of the rail, from 0 hidden to 1 shown. */
  progress: number
  /** Change in progress per millisecond. */
  velocity: number
}

/**
 * Advances a critically damped spring toward the target. The rail cannot pass
 * its open or closed edge, so a fast release stops there rather than bouncing.
 */
export function stepRailSpring(motion: RailMotion, target: number, dt: number): RailMotion & { settled: boolean } {
  let { progress, velocity } = motion
  for (let remaining = Math.min(dt, 64); remaining > 0; remaining -= 4) {
    const step = Math.min(4, remaining)
    velocity += (-SPRING_STIFFNESS * (progress - target) - SPRING_DAMPING * velocity) * step
    progress += velocity * step
    if (progress <= 0 || progress >= 1) {
      progress = Math.min(1, Math.max(0, progress))
      velocity = 0
    }
  }
  const settled = Math.abs(progress - target) < 0.002 && Math.abs(velocity) < 0.0005
  return settled ? { progress: target, velocity: 0, settled } : { progress, velocity, settled }
}

/** The pane title in the top-left corner, which the window buttons would otherwise cover. */
function leadingPaneHeader(rail: HTMLElement): HTMLElement | undefined {
  const view = rail.parentElement?.querySelector<HTMLElement>(':scope > .workspace-views > .workspace-view:not([hidden])')
  if (!view) return undefined
  const top = view.getBoundingClientRect().top
  let best: { header: HTMLElement; left: number } | undefined
  for (const header of view.querySelectorAll<HTMLElement>('.workspace-pane-header, .alto-pane-header')) {
    const bounds = header.getBoundingClientRect()
    if (bounds.width === 0 || Math.abs(bounds.top - top) > 2) continue
    if (!best || bounds.left < best.left) best = { header, left: bounds.left }
  }
  return best?.header
}

export function clampRailWidth(width: number): number {
  return Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width)))
}

export function parseVerticalTabPreferences(value: unknown): VerticalTabPreferences {
  const record = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  return {
    // Enabling the plugin opts into the side rail, so vertical is the default.
    orientation: record.orientation === 'horizontal' ? 'horizontal' : 'vertical',
    width: typeof record.width === 'number' && Number.isFinite(record.width) ? clampRailWidth(record.width) : DEFAULT_WIDTH,
    collapsed: record.collapsed === true,
    hidden: record.hidden === true,
  }
}

function readPreferences(): VerticalTabPreferences {
  try {
    return parseVerticalTabPreferences(JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null'))
  } catch {
    return parseVerticalTabPreferences(undefined)
  }
}

function writePreferences(preferences: VerticalTabPreferences): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(preferences))
  } catch {
    // Storage can be unavailable; the rail still works for this session.
  }
}

/** Keeps the rail's width, collapsed, and hidden state outside React so shortcuts and gestures can change them. */
export class VerticalTabsController implements ClientVerticalTabsService {
  private state = readPreferences()
  private readonly listeners = new Set<() => void>()
  private readonly previewListeners = new Set<() => void>()
  private previewValue: number | undefined
  private releaseVelocityValue = 0
  private visibleFractionValue = this.state.hidden ? 0 : 1

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  snapshot = (): VerticalTabPreferences => this.state

  setOrientation(orientation: WorkspaceTabOrientation): void {
    this.update({ orientation })
  }

  toggleOrientation(): void {
    this.update({ orientation: this.state.orientation === 'vertical' ? 'horizontal' : 'vertical' })
  }

  setWidth(width: number): void {
    this.update({ width: clampRailWidth(width) })
  }

  setCollapsed(collapsed: boolean): void {
    this.update({ collapsed })
  }

  toggleCollapsed(): void {
    this.update({ collapsed: !this.state.collapsed })
  }

  setHidden(hidden: boolean): void {
    this.update({ hidden })
  }

  toggleHidden(): void {
    this.update({ hidden: !this.state.hidden })
  }

  preview = (): number | undefined => this.previewValue

  subscribePreview = (listener: () => void): (() => void) => {
    this.previewListeners.add(listener)
    return () => this.previewListeners.delete(listener)
  }

  releaseVelocity = (): number => this.releaseVelocityValue

  visibleFraction = (): number => this.visibleFractionValue

  /** The rail reports where it is on screen so a new gesture can pick it up mid-motion. */
  reportVisibleFraction(fraction: number): void {
    this.visibleFractionValue = fraction
  }

  setPreview(progress: number): void {
    const next = Math.min(1, Math.max(0, progress))
    if (next === this.previewValue) return
    this.previewValue = next
    for (const listener of this.previewListeners) listener()
  }

  endPreview(velocity = 0): void {
    if (this.previewValue === undefined) return
    this.previewValue = undefined
    this.releaseVelocityValue = Number.isFinite(velocity) ? velocity : 0
    for (const listener of this.previewListeners) listener()
  }

  private update(patch: Partial<VerticalTabPreferences>): void {
    const next = { ...this.state, ...patch }
    if (
      next.orientation === this.state.orientation
      && next.width === this.state.width
      && next.collapsed === this.state.collapsed
      && next.hidden === this.state.hidden
    ) return
    this.state = next
    writePreferences(next)
    for (const listener of this.listeners) listener()
  }
}

function VerticalTabRail({ strip, navigation, tools, controller }: WorkspaceTabRailProps & { controller: VerticalTabsController }): ReactNode {
  const rail = useRef<HTMLElement>(null)
  const preferences = useSyncExternalStore(controller.subscribe, controller.snapshot)
  const [compact, setCompact] = useState(false)
  const [resizing, setResizing] = useState(false)

  // Follow the workspace's own width so a pinned sidebar or split window also compacts the rail.
  useLayoutEffect(() => {
    const container = rail.current?.parentElement
    if (!container) return
    const measure = (): void => setCompact(container.getBoundingClientRect().width < COMPACT_WORKSPACE_WIDTH)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(container)
    return () => observer.disconnect()
  }, [])

  // Drags preview the width locally and publish it only on release.
  useLayoutEffect(() => {
    rail.current?.style.setProperty('--vertical-tab-rail-width', preferences.width + 'px')
  }, [preferences.width])

  const hidden = preferences.hidden
  const collapsed = compact || preferences.collapsed
  const openWidth = collapsed
    ? (document.documentElement.dataset.desktopPlatform === 'darwin' ? DARWIN_COLLAPSED_WIDTH : COLLAPSED_WIDTH)
    : preferences.width
  const openWidthRef = useRef(openWidth)
  openWidthRef.current = openWidth

  useLayoutEffect(() => {
    rail.current?.style.setProperty('--vertical-tab-rail-open-width', openWidth + 'px')
  }, [openWidth])

  // The rail's motion runs outside React. A swipe moves it with the fingers;
  // after release, or when a control changes the hidden state, a spring
  // carries it to rest from its current position and speed. Each animation
  // frame writes one width, so the panes beside the rail lay out with it.
  useLayoutEffect(() => {
    const element = rail.current
    if (!element || resizing) return
    const darwin = document.documentElement.dataset.desktopPlatform === 'darwin'
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
    const titleInset = darwin ? DARWIN_HIDDEN_TITLE_INSET : HIDDEN_TITLE_INSET
    let motion: RailMotion = { progress: controller.snapshot().hidden ? 0 : 1, velocity: 0 }
    let tracking = false
    let moving = false
    let frame: number | undefined
    let lastTime: number | undefined
    let header: HTMLElement | undefined
    const target = (): number => (controller.snapshot().hidden ? 0 : 1)

    const begin = (): void => {
      if (moving) return
      moving = true
      element.dataset.swiping = ''
      header = leadingPaneHeader(element)
    }
    const write = (): void => {
      const width = openWidthRef.current
      element.style.width = (motion.progress * width) + 'px'
      // Set on the header alone so only its subtree restyles each frame.
      // An icon-only rail is narrower than the clearance, so it ramps down to
      // nothing as the rail opens rather than dropping away at rest.
      header?.style.setProperty(TITLE_CLEARANCE_PROPERTY, (titleInset - motion.progress * Math.max(width, titleInset)) + 'px')
      controller.reportVisibleFraction(motion.progress)
      const reveal = document.querySelector<HTMLElement>('.vertical-tab-rail-reveal')
      if (reveal) {
        reveal.style.visibility = 'visible'
        reveal.style.opacity = String(1 - motion.progress)
      }
    }
    const rest = (): void => {
      moving = false
      // Hand the width back to the stylesheet without replaying its transition.
      element.style.transition = 'none'
      delete element.dataset.swiping
      element.style.removeProperty('width')
      void getComputedStyle(element).width
      element.style.removeProperty('transition')
      header?.style.removeProperty(TITLE_CLEARANCE_PROPERTY)
      header = undefined
      const reveal = document.querySelector<HTMLElement>('.vertical-tab-rail-reveal')
      reveal?.style.removeProperty('visibility')
      reveal?.style.removeProperty('opacity')
    }
    const tick = (time: number): void => {
      frame = undefined
      const dt = lastTime === undefined ? 16 : time - lastTime
      lastTime = time
      if (!tracking) {
        const next = reducedMotion.matches || document.documentElement.dataset.altoMotion === 'off'
          ? { progress: target(), velocity: 0, settled: true }
          : stepRailSpring(motion, target(), dt)
        motion = next
        if (next.settled) {
          write()
          rest()
          lastTime = undefined
          return
        }
      }
      write()
      if (!tracking) frame = requestAnimationFrame(tick)
    }
    const schedule = (): void => {
      begin()
      if (frame === undefined) frame = requestAnimationFrame(tick)
    }
    const onPreview = (): void => {
      const progress = controller.preview()
      if (progress !== undefined) {
        tracking = true
        lastTime = undefined
        motion = { progress, velocity: 0 }
      } else {
        tracking = false
        motion = { progress: motion.progress, velocity: controller.releaseVelocity() }
      }
      schedule()
    }
    let wasHidden = controller.snapshot().hidden
    const onPreferences = (): void => {
      const next = controller.snapshot().hidden
      if (next === wasHidden) return
      wasHidden = next
      if (!tracking) schedule()
    }
    const unsubscribePreview = controller.subscribePreview(onPreview)
    const unsubscribe = controller.subscribe(onPreferences)
    return () => {
      unsubscribePreview()
      unsubscribe()
      if (frame !== undefined) cancelAnimationFrame(frame)
      // A pointer resize can take over between spring frames. The drag
      // already captured the visible width, so release the inline override.
      if (moving) {
        controller.reportVisibleFraction(target())
        rest()
      }
    }
  }, [controller, resizing])

  // Tool flyouts open beside the rail while it hosts the top bar's tools. The
  // edge is skipped while the rail moves, since a document-wide property
  // would restyle the whole window on every frame.
  useEffect(() => {
    const element = rail.current
    if (!element) return
    const root = document.documentElement
    root.setAttribute(WORKSPACE_TOOLS_RAIL_ATTRIBUTE, 'rail')
    const measure = (): void => {
      if (element.dataset.swiping !== undefined) return
      root.style.setProperty('--workspace-tools-rail-end', Math.round(element.getBoundingClientRect().right) + 'px')
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    window.addEventListener('resize', measure)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', measure)
      root.removeAttribute(WORKSPACE_TOOLS_RAIL_ATTRIBUTE)
      root.style.removeProperty('--workspace-tools-rail-end')
    }
  }, [])

  const cancelResize = useRef<(() => void) | undefined>(undefined)
  useLayoutEffect(() => () => cancelResize.current?.(), [controller, collapsed, hidden, preferences.width])
  const beginResize = (event: PointerEvent<HTMLDivElement>): void => {
    const element = rail.current
    if (!element || event.button !== 0 || cancelResize.current || controller.preview() !== undefined) return
    event.preventDefault()
    const handle = event.currentTarget
    cancelResize.current = trackResizeDrag({
      handle,
      pointer: event,
      axis: 'clientX',
      initial: preferences.width,
      rendered: element.offsetWidth,
      resizeBy: (start, delta) => clampRailWidth(start + delta),
      preview: width => {
        element.style.setProperty('--vertical-tab-rail-width', width + 'px')
        handle.setAttribute('aria-valuenow', String(width))
      },
      finish: (width, flushed) => {
        cancelResize.current = undefined
        if (flushed) void getComputedStyle(element).width
        setResizing(false)
        if (width !== preferences.width) controller.setWidth(width)
      },
    })
    setResizing(true)
  }
  const resizeWithKeys = (event: KeyboardEvent<HTMLDivElement>): void => {
    const step = event.shiftKey ? 48 : 16
    const width = event.key === 'ArrowLeft' ? preferences.width - step
      : event.key === 'ArrowRight' ? preferences.width + step
      : event.key === 'Home' ? MIN_WIDTH
      : event.key === 'End' ? MAX_WIDTH
      : undefined
    if (width === undefined) return
    event.preventDefault()
    controller.setWidth(width)
  }

  return (
    <aside
      ref={rail}
      className={'vertical-tab-rail' + (collapsed ? ' is-collapsed' : '') + (hidden ? ' is-hidden' : '') + (resizing ? ' is-resizing' : '')}
      aria-label="Tabs"
      inert={hidden}
    >
      <div className="vertical-tab-rail-header">{navigation}</div>
      {strip}
      <div className="vertical-tab-rail-footer">
        {tools}
        {!compact && (
          <button
            type="button"
            className={clientStyles.iconButton + ' vertical-tab-rail-toggle'}
            data-hotkey-action="panel.vertical-tabs.toggle"
            aria-expanded={!collapsed}
            aria-label={collapsed ? 'Expand tabs' : 'Collapse tabs'}
            title={collapsed ? 'Expand tabs' : 'Collapse tabs'}
            onClick={() => controller.toggleCollapsed()}
          >
            {collapsed ? <PanelLeftOpen size={15} strokeWidth={1.7} /> : <PanelLeftClose size={15} strokeWidth={1.7} />}
          </button>
        )}
      </div>
      {!collapsed && !hidden && (
        <div
          className="vertical-tab-rail-resize"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize tabs"
          aria-valuemin={MIN_WIDTH}
          aria-valuemax={MAX_WIDTH}
          aria-valuenow={preferences.width}
          tabIndex={0}
          onPointerDown={beginResize}
          onDoubleClick={() => controller.setWidth(DEFAULT_WIDTH)}
          onKeyDown={resizeWithKeys}
        />
      )}
      {/* Fixed beside the window buttons, outside the rail's inert subtree. It
          stays mounted so it can fade with the rail instead of popping. */}
      {createPortal(
        <button
          type="button"
          className={clientStyles.iconButton + ' vertical-tab-rail-reveal' + (hidden ? ' is-active' : '')}
          aria-label="Show tabs"
          title="Show tabs"
          inert={!hidden}
          onClick={() => controller.setHidden(false)}
        >
          <PanelLeft size={15} strokeWidth={1.7} />
        </button>,
        document.body,
      )}
    </aside>
  )
}

const verticalTabs: BrowserPlugin = (ctx) => {
  const controller = new VerticalTabsController()
  ctx.provide('clientVerticalTabs', controller)
  const Rail = (props: WorkspaceTabRailProps): ReactNode => <VerticalTabRail {...props} controller={controller} />
  // The rail is registered only while vertical; the compositor restores the top
  // bar when it is removed, and panes stay mounted either way.
  ctx.effect(() => {
    let registration: WorkspaceTabAddonRegistration | undefined
    const sync = (): void => {
      const vertical = controller.snapshot().orientation === 'vertical'
      if (vertical && !registration) {
        registration = ctx.clientWorkspaceLayout.registerTabRail(ctx, { id: 'vertical-tabs', renderer: Rail })
      } else if (!vertical && registration) {
        void registration.dispose()
        registration = undefined
      }
    }
    sync()
    const unsubscribe = controller.subscribe(sync)
    return () => {
      unsubscribe()
      void registration?.dispose()
    }
  }, 'vertical-tabs.orientation')
  ctx.clientUi.registerStyle(ctx, 'vertical-tabs', String(styles))
}

verticalTabs.inject = ['clientWorkspaceLayout', 'clientUi']
verticalTabs.provide = 'clientVerticalTabs'
export default verticalTabs
