import { ChevronDown, CornerUpLeft, MessageSquare, PanelsTopLeft } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { BrowserPlugin } from '../../src/client/plugin-api.js'
import { OptionalThreadStatusService, aggregateThreadWorkStatus } from './thread-status-api.js'
import { uiStyles } from './ui/appearance.js'
import { navigateButtonMenu } from './ui/menu-navigation.js'
import { ThreadStatusIndicator } from './ui/thread-status.js'
import type {} from './vertical-tabs-api.js'
import type { TabSwitcherSnapshot } from './workspace-tab-switcher.js'
import styles from './vertical-tabs-recent.css'

const ID = 'vertical-tabs-recent'

const verticalTabsRecent: BrowserPlugin = (ctx) => {
  const { clientVerticalTabs: rail, clientRecentTabs: recent, clientUi: ui, clientWorkspaceLayout: layout } = ctx
  const status = new OptionalThreadStatusService(ctx)
  ctx.effect(() => () => status.dispose(), 'vertical-tabs-recent.status')

  function RecentTabs({ tabs }: TabSwitcherSnapshot) {
    const work = useSyncExternalStore(status.subscribe, status.snapshot)
    const choices = tabs.filter(tab => !tab.active).slice(0, 4)
    const previous = choices[0]
    const nativePane = tabs.find(tab => tab.active)?.paneKinds?.some(kind => kind !== 'chat')
    const nav = useRef<HTMLElement>(null)
    const toggle = useRef<HTMLButtonElement>(null)
    const timer = useRef<number | undefined>(undefined)
    const [mode, setMode] = useState<'closed' | 'hover' | 'pinned'>('closed')
    const open = mode !== 'closed'
    const close = () => {
      window.clearTimeout(timer.current)
      setMode('closed')
    }
    const select = (id: string) => {
      close()
      recent.commit(id)
    }
    useEffect(() => () => window.clearTimeout(timer.current), [])
    useLayoutEffect(() => {
      // Hover previews leave the composer and its selection alone.
      if (mode === 'pinned') nav.current?.querySelector<HTMLButtonElement>('.rail-recents-panel button')?.focus({ preventScroll: true })
    }, [mode])
    useEffect(() => {
      if (!open) return
      // Native views otherwise paint over the menu. Leave chat-only tabs
      // alone so hovering does not interrupt Option+Tab.
      if (nativePane) ui.overlays.open(ID)
      const outside = (event: PointerEvent) => {
        if (!nav.current?.contains(event.target as Node)) close()
      }
      const escape = (event: KeyboardEvent) => {
        if (event.key !== 'Escape' || event.isComposing) return
        event.preventDefault()
        event.stopPropagation()
        if (nav.current?.contains(document.activeElement)) toggle.current?.focus()
        close()
      }
      window.addEventListener('pointerdown', outside, true)
      window.addEventListener('keydown', escape, true)
      window.addEventListener('blur', close)
      return () => {
        if (nativePane) ui.overlays.close(ID)
        window.removeEventListener('pointerdown', outside, true)
        window.removeEventListener('keydown', escape, true)
        window.removeEventListener('blur', close)
      }
    }, [open, nativePane])

    if (!previous) return null
    const kinds = layout.paneKinds()
    return <nav className="rail-recents" ref={nav} aria-label="Recent tabs"
      onPointerEnter={event => {
        window.clearTimeout(timer.current)
        if (!open && event.pointerType === 'mouse') timer.current = window.setTimeout(() => setMode('hover'), 160)
      }}
      onPointerLeave={() => {
        window.clearTimeout(timer.current)
        if (mode === 'hover') timer.current = window.setTimeout(close, 140)
      }}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) close() }}>
      <div className="rail-recents-pill">
        <button type="button" className={uiStyles.button + ' rail-recents-back'}
          aria-label={'Return to ' + previous.title} title={'Return to ' + previous.title}
          onClick={() => select(previous.id)}>
          <CornerUpLeft size={14} aria-hidden="true" />
          <span className="rail-recents-title">{previous.title}</span>
        </button>
        <button type="button" className={uiStyles.button + ' rail-recents-toggle'} ref={toggle}
          aria-label="Recent tabs" aria-haspopup="menu" aria-expanded={open} aria-controls={ID}
          onKeyDown={event => {
            if (event.key !== 'ArrowDown') return
            event.preventDefault()
            window.clearTimeout(timer.current)
            setMode('pinned')
          }}
          onClick={() => {
            window.clearTimeout(timer.current)
            setMode(mode === 'pinned' ? 'closed' : 'pinned')
          }}>
          <ChevronDown size={14} aria-hidden="true" />
        </button>
      </div>
      <div id={ID} className="rail-recents-flyout" data-native-overlay={ID} hidden={!open}>
        <div className={uiStyles.panel + ' rail-recents-panel'} role="menu" aria-label="Recent tabs"
          onKeyDown={event => navigateButtonMenu(event, toggle.current, close)}>
          <div className="rail-recents-label">Recent tabs</div>
          {choices.map(tab => {
            const panes = tab.paneKinds ?? []
            const Icon = panes.length > 1 ? PanelsTopLeft : panes[0] === 'chat' ? MessageSquare
              : kinds.find(kind => kind.id === panes[0])?.icon ?? PanelsTopLeft
            return <button key={tab.id} type="button" role="menuitem" tabIndex={-1} title={tab.title} className={uiStyles.row}
              onClick={() => select(tab.id)}>
              <span className="rail-recents-icon" aria-hidden="true"><Icon size={14} /></span>
              <span className="rail-recents-title">{tab.title}</span>
              <ThreadStatusIndicator status={aggregateThreadWorkStatus(work, tab.threadIds)} />
            </button>
          })}
        </div>
      </div>
    </nav>
  }

  function Preview() {
    const { orientation, hidden } = useSyncExternalStore(rail.subscribe, rail.snapshot)
    const dragging = useSyncExternalStore(rail.subscribePreview, () => rail.preview() !== undefined)
    const overlay = useSyncExternalStore(ui.overlays.subscribe, ui.overlays.snapshot)
    const { tabs } = useSyncExternalStore(recent.subscribe, recent.snapshot)
    const active = tabs.find(tab => tab.active)
    return orientation === 'vertical' && hidden && !dragging && (!overlay || overlay === ID)
      ? <RecentTabs key={active?.id} tabs={tabs} /> : null
  }

  ui.registerRoot(ctx, ID, Preview)
  ui.registerStyle(ctx, ID, String(styles))
}

verticalTabsRecent.inject = ['clientVerticalTabs', 'clientRecentTabs', 'clientWorkspaceLayout', 'clientUi']
export default verticalTabsRecent
