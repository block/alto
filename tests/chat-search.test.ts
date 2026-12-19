import { Context, type Plugin } from 'cordis'
import { describe, expect, it } from 'vitest'
import {
  CHAT_SEARCH_NEXT_ACTION,
  CHAT_SEARCH_OPEN_ACTION,
  CHAT_SEARCH_PREVIOUS_ACTION,
} from '../program/plugins/chat-search-api.js'
import {
  clampMatchIndex,
  countTextMatches,
  findTextOffsets,
  findUnrenderedMatches,
  nextMatchIndex,
  scrollTargetForMatch,
  searchableActivityText,
  stripMarkdownForSearch,
} from '../program/plugins/chat-search-model.js'
import { ChatSearchService } from '../program/plugins/chat-search.client.js'
import chatSearchHotkeys from '../program/plugins/chat-search-hotkeys.client.js'
import type { HotkeyAction } from '../program/plugins/hotkeys-api.js'
import type { ActivityItem } from '../program/plugins/ui/transcript.js'
import type { ClientWorkspaceLayoutService, WorkspacePaneTarget } from '../program/plugins/workspace-layout-api.js'

function activity(partial: Partial<ActivityItem> & Pick<ActivityItem, 'id' | 'kind'>): ActivityItem {
  return {
    title: partial.kind === 'user' ? 'You' : 'Codex',
    content: '',
    timestamp: '10:00',
    ...partial,
  }
}

describe('chat search model', () => {
  it('strips Markdown syntax for unrendered activity matching', () => {
    const plain = stripMarkdownForSearch(
      '## Heading\nCheck **important** `token` in [the guide](https://example.com) and ~~old~~ text.',
    )
    expect(plain).toContain('Heading')
    expect(plain).toContain('Check important token in the guide and old text.')
    expect(plain).not.toContain('**')
    expect(plain).not.toContain('https://example.com')
  })

  it('extracts searchable text across content, files, attachments, and questions', () => {
    const item = activity({
      id: 'item-1',
      kind: 'file',
      title: 'Edited files',
      content: 'Applied patch',
      files: [{ path: 'src/search.ts', kind: 'update', diff: '+const needle = 1', additions: 1, deletions: 0 }],
      attachments: [{ name: 'spec.md', path: '/repo/spec.md', size: 12 }],
      questions: [{
        title: 'Which mode?',
        options: ['Fast', 'Skip extra checks'],
      }],
    })
    const text = searchableActivityText(item)
    expect(text).toContain('Applied patch')
    expect(text).toContain('src/search.ts')
    expect(text).toContain('needle')
    expect(text).toContain('spec.md')
    expect(text).toContain('Which mode?')
    expect(text).toContain('Skip extra checks')
  })

  it('finds non-overlapping offsets with case sensitivity control', () => {
    expect(findTextOffsets('Alpha alpha ALPHA', 'alpha', false)).toEqual([
      { start: 0, end: 5 },
      { start: 6, end: 11 },
      { start: 12, end: 17 },
    ])
    expect(findTextOffsets('Alpha alpha ALPHA', 'alpha', true)).toEqual([
      { start: 6, end: 11 },
    ])
    expect(findTextOffsets('aaaa', 'aa', false)).toEqual([
      { start: 0, end: 2 },
      { start: 2, end: 4 },
    ])
    expect(countTextMatches('hello', '', false)).toBe(0)
    expect(countTextMatches('aaaA'.repeat(10_000), 'aa', false)).toBe(20_000)
    expect(countTextMatches('aaaA'.repeat(10_000), 'aa', true)).toBe(10_000)
  })

  it('wraps and clamps match indices cleanly', () => {
    expect(nextMatchIndex(0, 3, 1)).toBe(1)
    expect(nextMatchIndex(2, 3, 1)).toBe(0)
    expect(nextMatchIndex(0, 3, -1)).toBe(2)
    expect(nextMatchIndex(-1, 3, 1)).toBe(0)
    expect(nextMatchIndex(-1, 3, -1)).toBe(2)
    expect(nextMatchIndex(0, 0, 1)).toBe(-1)

    expect(clampMatchIndex(-1, 4)).toBe(0)
    expect(clampMatchIndex(5, 4)).toBe(3)
    expect(clampMatchIndex(2, 0)).toBe(-1)
  })

  it('identifies both unwindowed older turns and folded turn work matches', () => {
    const items: ActivityItem[] = [
      activity({ id: 'u1', kind: 'user', content: 'Earlier alpha question' }),
      activity({ id: 'a1', kind: 'agent', content: 'Earlier reply' }),
      activity({ id: 'u2', kind: 'user', content: 'Recent question' }),
      activity({ id: 't2', kind: 'tool', title: 'grep', content: 'alpha in tool output' }),
      activity({ id: 'r2', kind: 'reasoning', title: 'Thinking', content: 'considering alpha' }),
      activity({ id: 'a2', kind: 'agent', content: 'Final answer' }),
    ]
    const rendered = new Set(['u2', 'a2'])
    const result = findUnrenderedMatches(items, rendered, 'alpha', false)
    expect(result.earliestUnwindowedActivityId).toBe('u1')
    expect(result.foldedMatchCount).toBe(2)
    expect(result.foldedTurns).toEqual([
      { anchorActivityId: 'u2', activityIds: ['t2', 'r2'], matchCount: 2 },
    ])
  })

  it('computes clamped scroll targets in the upper-middle of the feed', () => {
    expect(scrollTargetForMatch(100, 500, 2000, 500, 900, 20)).toBe(1130)
    expect(scrollTargetForMatch(100, 0, 2000, 500, 110, 20)).toBe(0)
    expect(scrollTargetForMatch(100, 1400, 2000, 500, 900, 20)).toBe(1500)
  })
})

describe('chat search service and hotkeys', () => {
  function mockLayout(
    targets: WorkspacePaneTarget[],
    activePage?: { id: string; label: string; renderer: () => null },
  ): ClientWorkspaceLayoutService {
    return {
      paneTargets: () => targets,
      activePage: () => activePage,
    } as unknown as ClientWorkspaceLayoutService
  }

  it('tracks independent per-pane search state and respects focused pane and active page', () => {
    let activePage: { id: string; label: string; renderer: () => null } | undefined
    const targets: WorkspacePaneTarget[] = [
      { workspaceId: 'w1', paneId: 'pane-a', focused: true, session: {} as never },
      { workspaceId: 'w1', paneId: 'pane-b', focused: false, session: {} as never },
    ]
    const service = new ChatSearchService({
      paneTargets: () => targets,
      activePage: () => activePage,
    } as unknown as ClientWorkspaceLayoutService)

    expect(service.canOpenFocused()).toBe(true)
    expect(service.isOpenFocused()).toBe(false)

    service.openFocused()
    expect(service.paneState('pane-a').open).toBe(true)
    expect(service.paneState('pane-b').open).toBe(false)
    expect(service.isOpenFocused()).toBe(true)

    service.setQuery('pane-a', 'needle')
    service.setCaseSensitive('pane-a', true)
    expect(service.paneState('pane-a')).toMatchObject({
      open: true,
      query: 'needle',
      caseSensitive: true,
      activeIndex: 0,
    })

    const fakeRanges = [{} as Range, {} as Range, {} as Range]
    service.syncHighlights('pane-a', fakeRanges, fakeRanges[0])
    service.stepFocused(1)
    expect(service.paneState('pane-a').activeIndex).toBe(1)
    service.stepFocused(-1)
    expect(service.paneState('pane-a').activeIndex).toBe(0)
    service.stepFocused(-1)
    expect(service.paneState('pane-a').activeIndex).toBe(2)

    activePage = { id: 'history', label: 'History', renderer: () => null }
    expect(service.canOpenFocused()).toBe(false)
    expect(service.isOpenFocused()).toBe(false)

    activePage = undefined
    service.close('pane-a')
    expect(service.paneState('pane-a').open).toBe(false)
    service.dispose()
  })

  it('registers and disposes chat search hotkey actions cleanly', async () => {
    const actions = new Map<string, HotkeyAction>()
    const targets: WorkspacePaneTarget[] = [
      { workspaceId: 'w1', paneId: 'pane-a', focused: true, session: {} as never },
    ]
    const service = new ChatSearchService(mockLayout(targets))
    const root = new Context()
    const searchProvider: Plugin = (ctx) => ctx.provide('clientChatSearch', service)
    searchProvider.provide = 'clientChatSearch'
    const hotkeysProvider: Plugin = (ctx) => ctx.provide('clientHotkeys', {
      registerAction: (owner: Context, action: HotkeyAction) => {
        const dispose = owner.effect(() => {
          actions.set(action.id, action)
          return () => { actions.delete(action.id) }
        })
        return { dispose }
      },
    } as never)
    hotkeysProvider.provide = 'clientHotkeys'

    const fiber = root.plugin(chatSearchHotkeys, {})
    const searchFiber = await root.plugin(searchProvider, {})
    const hotkeysFiber = await root.plugin(hotkeysProvider, {})
    await fiber.await()

    expect(actions.get(CHAT_SEARCH_OPEN_ACTION)).toMatchObject({
      binding: { kind: 'leader', key: '/' },
      aliases: [{ kind: 'global', key: 'f', meta: true }],
    })
    expect(actions.get(CHAT_SEARCH_NEXT_ACTION)).toMatchObject({
      binding: { kind: 'global', key: 'g', meta: true },
    })
    expect(actions.get(CHAT_SEARCH_PREVIOUS_ACTION)).toMatchObject({
      binding: { kind: 'global', key: 'g', meta: true, shift: true },
    })

    expect(actions.get(CHAT_SEARCH_OPEN_ACTION)?.enabled?.()).toBe(true)
    expect(actions.get(CHAT_SEARCH_NEXT_ACTION)?.enabled?.()).toBe(false)

    actions.get(CHAT_SEARCH_OPEN_ACTION)?.run()
    expect(service.paneState('pane-a').open).toBe(true)
    expect(actions.get(CHAT_SEARCH_NEXT_ACTION)?.enabled?.()).toBe(true)

    const fakeRanges = [{} as Range, {} as Range]
    service.setQuery('pane-a', 'test')
    service.syncHighlights('pane-a', fakeRanges, fakeRanges[0])
    actions.get(CHAT_SEARCH_NEXT_ACTION)?.run()
    expect(service.paneState('pane-a').activeIndex).toBe(1)
    actions.get(CHAT_SEARCH_PREVIOUS_ACTION)?.run()
    expect(service.paneState('pane-a').activeIndex).toBe(0)

    await fiber.dispose()
    expect(actions.size).toBe(0)
    await searchFiber.dispose()
    await hotkeysFiber.dispose()
    service.dispose()
  })
})
