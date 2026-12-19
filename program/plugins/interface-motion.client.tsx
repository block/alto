import { useSyncExternalStore, type ReactNode } from 'react'
import type { BrowserPlugin } from '../../src/client/plugin-api.js'
import { uiStyles } from './ui/appearance.js'
import { SettingsRow } from './ui/settings.js'
import styles from './interface-motion.css'

export type InterfaceMotionLevel = 'off' | 'subtle' | 'expressive'

const MOTION_STORAGE_KEY = 'alto.interface-motion.v1'
const DEFAULT_LEVEL: InterfaceMotionLevel = 'subtle'
const SPLIT_SELECTOR = '.workspace-split[data-workspace-split-id]'
const SPLIT_ENTER_FALLBACK_MS = 420

const levels: ReadonlyArray<Readonly<{
  id: InterfaceMotionLevel
  label: string
}>> = [
  { id: 'off', label: 'Off' },
  { id: 'subtle', label: 'Subtle' },
  { id: 'expressive', label: 'Expressive' },
]

function parseMotionLevel(value: unknown): InterfaceMotionLevel {
  return value === 'off' || value === 'subtle' || value === 'expressive'
    ? value
    : DEFAULT_LEVEL
}

function collectSplits(node: Node, target: HTMLElement[]): void {
  if (!(node instanceof HTMLElement)) return
  if (node.matches(SPLIT_SELECTOR)) target.push(node)
  if (node.childElementCount > 0) {
    for (const child of node.querySelectorAll<HTMLElement>(SPLIT_SELECTOR)) {
      target.push(child)
    }
  }
}

class MotionController {
  private readonly listeners = new Set<() => void>()
  private level: InterfaceMotionLevel
  private active = false

  constructor(defaultLevel: InterfaceMotionLevel = DEFAULT_LEVEL) {
    this.level = this.read(defaultLevel)
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  snapshot = (): InterfaceMotionLevel => this.level

  activate(): () => void {
    this.active = true
    this.apply()
    const stopSplits = this.observeSplits()
    return () => {
      this.active = false
      stopSplits()
      if (typeof document !== 'undefined') {
        delete document.documentElement.dataset.altoMotion
      }
    }
  }

  setLevel(level: InterfaceMotionLevel): void {
    if (this.level === level) return
    this.level = level
    this.write(level)
    this.apply()
    for (const listener of this.listeners) listener()
  }

  private apply(): void {
    if (!this.active || typeof document === 'undefined') return
    document.documentElement.dataset.altoMotion = this.level
  }

  private observeSplits(): () => void {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined' || !document.body) {
      return () => {}
    }

    const knownSplits = new Set<string>()
    const activeCleanups = new Set<() => void>()

    for (const split of document.querySelectorAll<HTMLElement>(SPLIT_SELECTOR)) {
      const id = split.dataset.workspaceSplitId
      if (id) knownSplits.add(id)
    }

    const prefersReducedMotion = (): boolean => (
      typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    )

    const animateSplit = (split: HTMLElement): void => {
      if (this.level === 'off' || prefersReducedMotion()) return
      if (split.closest('.workspace-view[hidden]')) return
      if (split.classList.contains('is-fullscreen-first') || split.classList.contains('is-fullscreen-second')) return

      split.dataset.motionSplitEnter = 'true'
      const firstBranch = split.firstElementChild

      const cleanup = (): void => {
        activeCleanups.delete(cleanup)
        window.clearTimeout(timer)
        split.removeEventListener('animationend', onAnimationEnd)
        split.removeEventListener('animationcancel', onAnimationEnd)
        delete split.dataset.motionSplitEnter
      }

      const onAnimationEnd = (event: AnimationEvent): void => {
        if (event.target === firstBranch && event.animationName === 'alto-motion-split-unfold') {
          cleanup()
        }
      }

      const timer = window.setTimeout(cleanup, SPLIT_ENTER_FALLBACK_MS)
      split.addEventListener('animationend', onAnimationEnd)
      split.addEventListener('animationcancel', onAnimationEnd)
      activeCleanups.add(cleanup)
    }

    const observer = new MutationObserver((records) => {
      const added: HTMLElement[] = []
      const removedIds = new Set<string>()

      for (const record of records) {
        for (const node of record.addedNodes) collectSplits(node, added)
        for (const node of record.removedNodes) {
          const removed: HTMLElement[] = []
          collectSplits(node, removed)
          for (const split of removed) {
            const id = split.dataset.workspaceSplitId
            if (id) removedIds.add(id)
          }
        }
      }

      const addedIds = new Set<string>()
      for (const split of added) {
        const id = split.dataset.workspaceSplitId
        if (!id) continue
        addedIds.add(id)
        if (!knownSplits.has(id)) {
          knownSplits.add(id)
          animateSplit(split)
        }
      }

      for (const id of removedIds) {
        if (!addedIds.has(id)) knownSplits.delete(id)
      }
    })

    observer.observe(document.body, { childList: true, subtree: true })

    return () => {
      observer.disconnect()
      for (const cleanup of [...activeCleanups]) cleanup()
    }
  }

  private read(fallback: InterfaceMotionLevel): InterfaceMotionLevel {
    try {
      const stored = window.localStorage.getItem(MOTION_STORAGE_KEY)
      return stored === null ? fallback : parseMotionLevel(stored)
    } catch {
      return fallback
    }
  }

  private write(level: InterfaceMotionLevel): void {
    try {
      window.localStorage.setItem(MOTION_STORAGE_KEY, level)
    } catch {
      // Ignore storage errors in restricted contexts.
    }
  }
}

function MotionSettings({ controller }: { controller: MotionController }): ReactNode {
  const level = useSyncExternalStore(controller.subscribe, controller.snapshot, controller.snapshot)

  return (
    <section className="settings-section">
      <h2>Motion</h2>
      <div className="settings-card">
        <SettingsRow
          label="Interface animations"
          description="Adds subtle transitions and surface entrances. Always respects macOS Reduce Motion."
        >
          <div
            className="interface-motion-picker"
            role="radiogroup"
            aria-label="Interface animations"
          >
            {levels.map((option) => {
              const selected = level === option.id
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className={`${uiStyles.segment}${selected ? ' is-selected' : ''}`}
                  onClick={() => controller.setLevel(option.id)}
                >
                  {option.label}
                </button>
              )
            })}
          </div>
        </SettingsRow>
      </div>
    </section>
  )
}

interface InterfaceMotionConfig {
  defaultLevel?: InterfaceMotionLevel
}

const interfaceMotion: BrowserPlugin<InterfaceMotionConfig> = (ctx, config) => {
  const controller = new MotionController(parseMotionLevel(config?.defaultLevel))

  ctx.clientUi.registerStyle(ctx, 'interface-motion', String(styles))
  ctx.effect(() => controller.activate(), 'interface-motion.activate')
  ctx.clientUi.registerSettingsPage(ctx, {
    id: 'interface-motion',
    label: 'Motion',
    placement: 'general',
    order: 30,
    keywords: ['motion', 'animation', 'animations', 'transitions', 'polish', 'juice', 'reduced motion'],
    renderer: () => <MotionSettings controller={controller} />,
  })
}

interfaceMotion.inject = ['clientUi']

export default interfaceMotion
