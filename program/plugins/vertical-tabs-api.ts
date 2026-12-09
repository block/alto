import type { WorkspaceTabOrientation } from './workspace-layout-api.js'

export interface VerticalTabPreferences {
  /** Horizontal shows the compositor's top tabs; vertical moves them into the side rail. */
  orientation: WorkspaceTabOrientation
  width: number
  collapsed: boolean
  /** Hidden removes the rail entirely, leaving a reveal control beside the window buttons. */
  hidden: boolean
}

export interface ClientVerticalTabsService {
  subscribe(listener: () => void): () => void
  snapshot(): VerticalTabPreferences
  setOrientation(orientation: WorkspaceTabOrientation): void
  toggleOrientation(): void
  setWidth(width: number): void
  setCollapsed(collapsed: boolean): void
  toggleCollapsed(): void
  setHidden(hidden: boolean): void
  toggleHidden(): void
  /** The rail's visible fraction while a gesture drags it, from 0 hidden to 1 shown. */
  preview(): number | undefined
  subscribePreview(listener: () => void): () => void
  /** Moves the rail without committing while a gesture holds it. */
  setPreview(progress: number): void
  /**
   * Releases the rail to spring toward the current hidden state, starting at
   * the gesture's velocity in progress per millisecond (positive opens).
   */
  endPreview(velocity?: number): void
  releaseVelocity(): number
  /** How much of the rail is on screen right now, including mid-animation. */
  visibleFraction(): number
}

declare module 'cordis' {
  interface Context {
    clientVerticalTabs: ClientVerticalTabsService
  }
}
