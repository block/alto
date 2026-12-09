import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { clampRailWidth, parseVerticalTabPreferences, stepRailSpring } from '../program/plugins/vertical-tabs.client.js'
import { RailSwipeTracker, type SwipeStart } from '../program/plugins/vertical-tabs-swipe.client.js'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SquareTerminal } from 'lucide-react'
import { WorkspaceTabIcon } from '../program/plugins/workspace-layout.client.js'

const require = createRequire(import.meta.url)

it('restores bounded vertical tab preferences', () => {
  expect(parseVerticalTabPreferences(undefined)).toEqual({ orientation: 'vertical', width: 232, collapsed: false, hidden: false })
  expect(parseVerticalTabPreferences({ orientation: 'horizontal', width: 9000, collapsed: true, hidden: true }))
    .toEqual({ orientation: 'horizontal', width: 400, collapsed: true, hidden: true })
  expect(parseVerticalTabPreferences({ orientation: 'diagonal', width: 'wide', collapsed: 'yes', hidden: 'yes' }))
    .toEqual({ orientation: 'vertical', width: 232, collapsed: false, hidden: false })
  expect(clampRailWidth(12.4)).toBe(168)
})

it('follows a horizontal trackpad swipe and releases at the start of momentum', () => {
  const tracker = new RailSwipeTracker()
  const open = () => ({ hidden: false, width: 400, progress: 1 })
  const hidden = () => ({ hidden: true, width: 400, progress: 0 })
  const feed = (deltaX: number, time: number, start: () => SwipeStart | undefined = open, deltaY = 0) => tracker.feed({ deltaX, deltaY, time }, start)
  // Fingers moving left report positive deltaX and close the rail one to one.
  expect(feed(20, 0)).toEqual({ kind: 'move', progress: 0.95 })
  expect(feed(40, 8)).toEqual({ kind: 'move', progress: 0.85 })
  // Fingers slowing unevenly are still tracked rather than released.
  for (const [delta, time] of [[36, 16], [30, 24], [31, 32], [26, 40]]) expect(feed(delta!, time!)).toMatchObject({ kind: 'move' })
  // A steady decay means the fingers lifted; the rail is released at the
  // lift's speed instead of following the momentum tail.
  for (const [delta, time] of [[22, 48], [19, 56], [16, 64]]) expect(feed(delta!, time!)).toMatchObject({ kind: 'move' })
  const release = feed(14, 72)
  expect(release).toMatchObject({ kind: 'release', hidden: true })
  expect(release?.kind === 'release' && release.velocity).toBeLessThan(-0.003)
  expect(feed(12, 80)).toBeUndefined()
  expect(feed(10, 88)).toBeUndefined()
  // Reversing during the momentum tail picks the rail up where the spring has it.
  const resumed = feed(-12, 96, () => ({ hidden: true, width: 400, progress: 0.3 }))
  expect(resumed?.kind === 'move' && resumed.progress).toBeCloseTo(0.33)
  expect(tracker.finish()).toEqual({ kind: 'release', hidden: true, velocity: 0 })

  // Momentum that grows again means the fingers came back down.
  expect(feed(-200, 500, hidden)).toMatchObject({ kind: 'move' })
  for (const [delta, time] of [[-20, 508], [-17, 516], [-14, 524], [-12, 532]]) expect(feed(delta!, time!)).toMatchObject({ kind: 'move' })
  expect(feed(-10, 540)).toMatchObject({ kind: 'move' })
  expect(feed(-9, 548)).toMatchObject({ kind: 'release', hidden: false })
  expect(feed(-8, 552)).toBeUndefined()
  expect(feed(-15, 556, () => ({ hidden: false, width: 400, progress: 0.9 }))).toBeUndefined()
  expect(tracker.finish()).toBeUndefined()

  // Fingers that rest before lifting settle by position alone.
  expect(feed(-100, 1000, hidden)).toEqual({ kind: 'move', progress: 0.25 })
  expect(feed(-100, 1016, hidden)).toEqual({ kind: 'move', progress: 0.5 })
  expect(feed(-40, 1032, hidden)).toEqual({ kind: 'move', progress: 0.6 })
  expect(tracker.finish()).toEqual({ kind: 'release', hidden: false, velocity: 0 })

  // The momentum tail of a committed hide is ignored, but fingers coming back
  // down without a pause still reveal the rail.
  for (const [delta, time] of [[30, 1500], [26, 1516], [22, 1532]]) expect(feed(delta!, time!, hidden)).toBeUndefined()
  expect(feed(-6, 1540, hidden)).toEqual({ kind: 'move', progress: 0.015 })
  expect(tracker.finish()).toEqual({ kind: 'release', hidden: true, velocity: 0 })

  // A gentle flick right opens the rail even though it has barely moved.
  expect(feed(-8, 1700, hidden)).toMatchObject({ kind: 'move' })
  for (const [delta, time] of [[-6, 1708], [-5, 1716], [-4, 1724], [-3.5, 1732]]) expect(feed(delta!, time!)).toMatchObject({ kind: 'move' })
  expect(feed(-3, 1740)).toMatchObject({ kind: 'release', hidden: false })
  expect(tracker.finish()).toBeUndefined()

  // Swiping toward the current state, scrolling vertically, or starting over
  // horizontally scrollable content leaves the rail alone.
  expect(feed(-30, 2000)).toBeUndefined()
  expect(tracker.finish()).toBeUndefined()
  expect(feed(2, 3000, open, 15)).toBeUndefined()
  expect(feed(80, 3016)).toBeUndefined()
  expect(tracker.finish()).toBeUndefined()
  expect(feed(60, 4000, () => undefined)).toBeUndefined()
  expect(tracker.finish()).toBeUndefined()
  expect(feed(60, 5000, () => ({ ...open(), scrolls: (deltaX) => deltaX > 0 }))).toBeUndefined()
  expect(tracker.finish()).toBeUndefined()
})

it('springs the rail to rest without passing its edges', () => {
  let motion = { progress: 0.4, velocity: -0.02 }
  let frames = 0
  for (let settled = false; !settled && frames < 60; frames++) {
    const next = stepRailSpring(motion, 0, 16)
    expect(next.progress).toBeGreaterThanOrEqual(0)
    motion = next
    settled = next.settled
  }
  expect([motion.progress, motion.velocity]).toEqual([0, 0])
  expect(frames).toBeLessThan(20)
  motion = { progress: 0.3, velocity: 0 }
  for (frames = 0; motion.progress !== 1 && frames < 60; frames++) motion = stepRailSpring(motion, 1, 16)
  expect(frames).toBeGreaterThan(5)
  expect(frames).toBeLessThan(30)
})

it('marks only non-chat tabs with a pane icon', () => {
  const view = (kind: string, name = 'alto review') => ({
    id: 'a', name, workspace: '/repo', focusedPaneId: 'p',
    root: { type: 'pane' as const, id: 'p', workspace: '/repo', kind },
  })
  const kinds = [{ id: 'terminal', label: 'Terminal', icon: SquareTerminal, renderer: () => null }]
  const chat = renderToStaticMarkup(createElement(WorkspaceTabIcon, { view: view('chat'), kinds }))
  expect(chat).not.toContain('<svg')
  expect(chat).toContain('workspace-tab-monogram')
  expect(chat).toContain('>A</i>')
  expect(renderToStaticMarkup(createElement(WorkspaceTabIcon, { view: view('chat', ' 🦀 crab'), kinds }))).toContain('>🦀</i>')
  expect(renderToStaticMarkup(createElement(WorkspaceTabIcon, { view: view('terminal'), kinds }))).toContain('lucide-square-terminal')
  expect(renderToStaticMarkup(createElement(WorkspaceTabIcon, { view: view('unknown'), kinds }))).toContain('<svg')
})

it.skipIf(process.platform !== 'darwin')('moves workspace tabs into a side rail without remounting panes', async () => {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const { stdout } = await promisify(execFile)(require('electron') as string, [
    path.resolve('tests/fixtures/vertical-tabs.cjs'),
  ], { cwd: process.cwd(), env, timeout: 25_000 })
  expect(stdout).toContain('Vertical tab browser checks passed')
}, 30_000)
