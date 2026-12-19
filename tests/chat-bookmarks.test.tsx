import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CHAT_BOOKMARKS_SET,
  CHAT_BOOKMARKS_STATE,
  normalizeBookmarkTabTitle,
  type ChatBookmark,
} from '../program/plugins/chat-bookmarks-api.js'
import { ChatBookmarksStore } from '../program/plugins/chat-bookmarks-model.js'
import chatBookmarksPlugin, { ChatBookmarksClientService } from '../program/plugins/chat-bookmarks.client.js'
import { searchClosedBookmarks } from '../program/plugins/search.client.js'
import type { ClientHostService } from '../src/client/plugin-api.js'
import type { JsonValue, ThreadSummary } from '../src/shared/protocol.js'
import type { WorkspaceTabAction, WorkspaceTabTarget } from '../program/plugins/workspace-layout-api.js'
import type { WorkspaceView } from '../program/plugins/workspace-layout-state.js'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

function thread(id: string, overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id,
    title: `Chat ${id}`,
    preview: `Preview for ${id}`,
    cwd: '/repo/alto',
    createdAt: 100,
    updatedAt: 200,
    ...overrides,
  }
}

describe('ChatBookmarksStore persistence', () => {
  it('persists bookmarks across reloads, strips transient fields, and ignores placeholder tab names', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'alto-bookmarks-'))
    tempDirs.push(dir)
    const file = path.join(dir, 'chat-bookmarks.json')
    const published: ChatBookmark[][] = []
    let clock = 1_000

    const store = new ChatBookmarksStore(file, (list) => published.push(list), () => (clock += 10))
    await store.load()
    expect(store.list()).toEqual([])

    const raw = thread('t1', {
      status: { type: 'active', activeFlags: [] },
      canAcceptDirectInput: true,
    })
    await store.set(raw, true, 'Design notes')
    await store.set(thread('t2'), true, 'New chat 2')

    const reloaded = new ChatBookmarksStore(file, () => undefined)
    await reloaded.load()
    const entries = reloaded.list()
    expect(entries.map((entry) => entry.thread.id)).toEqual(['t2', 't1'])
    expect(entries[0]?.tabTitle).toBeUndefined()
    expect(entries[1]?.tabTitle).toBe('Design notes')
    expect(entries[1]?.thread.status).toBeUndefined()
    expect(entries[1]?.thread.canAcceptDirectInput).toBeUndefined()

    // Updating a bookmarked thread preserves original bookmarkedAt and tabTitle
    const originalTimestamp = entries[1]!.bookmarkedAt
    await reloaded.set(thread('t1', { title: 'Updated title', updatedAt: 500 }), true)
    const updated = reloaded.list().find((entry) => entry.thread.id === 't1')
    expect(updated?.bookmarkedAt).toBe(originalTimestamp)
    expect(updated?.tabTitle).toBe('Design notes')
    expect(updated?.thread.title).toBe('Updated title')

    await reloaded.remove('t1')
    expect(reloaded.list().map((entry) => entry.thread.id)).toEqual(['t2'])
    await store.dispose()
    await reloaded.dispose()
  })

  it('normalizes default placeholder tab names to undefined', () => {
    expect(normalizeBookmarkTabTitle('New chat')).toBeUndefined()
    expect(normalizeBookmarkTabTitle('New chat 3')).toBeUndefined()
    expect(normalizeBookmarkTabTitle('Untitled conversation')).toBeUndefined()
    expect(normalizeBookmarkTabTitle('  Release checklist  ')).toBe('Release checklist')
  })
})

describe('ChatBookmarksClientService & tab actions', () => {
  function mockHost(initial: ChatBookmark[] = []) {
    const listeners = new Set<() => void>()
    let state: ChatBookmark[] = initial
    const calls: Array<{ method: string; payload: unknown }> = []
    let nextReject: Error | undefined
    const host = {
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      snapshot: () => ({
        snapshot: {
          extensions: {
            [CHAT_BOOKMARKS_STATE]: state,
          },
        },
      }),
      call: vi.fn(async (method: string, payload: unknown) => {
        calls.push({ method, payload })
        if (nextReject) {
          const error = nextReject
          nextReject = undefined
          throw error
        }
        const record = payload as { bookmarked: boolean; thread?: ThreadSummary; threadId?: string; tabTitle?: string }
        if (record.bookmarked && record.thread) {
          state = [
            { thread: record.thread, ...(record.tabTitle ? { tabTitle: record.tabTitle } : {}), bookmarkedAt: 5_000 },
            ...state.filter((entry) => entry.thread.id !== record.thread!.id),
          ]
        } else {
          const id = record.threadId ?? record.thread?.id
          state = state.filter((entry) => entry.thread.id !== id)
        }
        for (const listener of listeners) listener()
        return { bookmarks: state }
      }),
    }
    return {
      host: host as unknown as ClientHostService,
      calls,
      publish(next = state) {
        state = next
        for (const listener of listeners) listener()
      },
      failNext(message: string) { nextReject = new Error(message) },
    }
  }

  it('applies optimistic updates and rolls back on failure', async () => {
    const { host, failNext } = mockHost()
    const service = new ChatBookmarksClientService(host)

    const chat = thread('t1')
    const promise = service.setBookmarked(chat, true, 'Research')
    expect(service.isBookmarked('t1')).toBe(true)
    await promise
    expect(service.snapshot().bookmarks[0]?.tabTitle).toBe('Research')

    failNext('Disk full')
    await expect(service.setBookmarked(chat, false)).rejects.toThrow('Disk full')
    expect(service.isBookmarked('t1')).toBe(true)
    service.dispose()
  })

  it('skips unchanged bookmark data during streaming and accepts refreshed workspace metadata', () => {
    const saved = thread('saved')
    const read = vi.fn(() => saved)
    const { host, publish } = mockHost([{ get thread() { return read() }, bookmarkedAt: 42 }])
    const service = new ChatBookmarksClientService(host)
    const snapshot = service.snapshot()
    read.mockClear()
    publish()
    publish()
    expect(read).not.toHaveBeenCalled()
    expect(service.snapshot()).toBe(snapshot)
    publish([{ thread: { ...saved, cwd: '/repo/another-worktree' }, bookmarkedAt: 42 }])
    expect(service.snapshot().bookmarks[0]?.thread.cwd).toBe('/repo/another-worktree')
    service.dispose()
  })

  it('keeps a rapid unbookmark visible while the earlier save is acknowledged', async () => {
    const { host, publish } = mockHost()
    const service = new ChatBookmarksClientService(host)
    const saved = thread('saved')
    const entry = { thread: saved, bookmarkedAt: 42 }
    let savedResponse!: () => void
    let removedResponse!: () => void
    vi.mocked(host.call)
      .mockImplementationOnce(() => new Promise(resolve => { savedResponse = () => resolve({ bookmarks: [entry] } as unknown as JsonValue) }))
      .mockImplementationOnce(() => new Promise(resolve => { removedResponse = () => resolve({ bookmarks: [] }) }))
    const saving = service.setBookmarked(saved, true)
    const removing = service.setBookmarked(saved, false)
    publish([entry])
    savedResponse()
    await saving
    expect(service.isBookmarked(saved.id)).toBe(false)
    removedResponse()
    await removing
    expect(service.isBookmarked(saved.id)).toBe(false)
    publish([])
    expect(service.isBookmarked(saved.id)).toBe(false)
    service.dispose()
  })

  it('does not restore another chat from an older save response', async () => {
    const saved = thread('saved')
    const other = thread('other')
    const { host, publish } = mockHost([{ thread: other, bookmarkedAt: 40 }])
    const service = new ChatBookmarksClientService(host)
    let finish!: () => void
    vi.mocked(host.call).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ bookmarks: [
        { thread: saved, bookmarkedAt: 42 }, { thread: other, bookmarkedAt: 40 },
      ] } as unknown as JsonValue)
    }))
    const saving = service.setBookmarked(saved, true)
    publish([])
    finish()
    await saving
    expect(service.snapshot().bookmarks.map(entry => entry.thread.id)).toEqual(['saved'])
    service.dispose()
  })

  it('registers Bookmark and Remove bookmark tab actions', async () => {
    const { host, calls } = mockHost()
    const actions: WorkspaceTabAction[] = []

    const ctx = {
      clientHost: host,
      clientUi: { registerStyle: vi.fn() },
      clientWorkspaceLayout: {
        registerTabAddon: vi.fn(),
        registerTabAction: (_owner: unknown, action: WorkspaceTabAction) => actions.push(action),
      },
      provide: vi.fn(),
    }

    const dispose = (chatBookmarksPlugin as (ctx: never, config: never) => () => void)(ctx as never, {} as never)
    const view: WorkspaceView = {
      id: 'tab-0',
      name: 'Auth investigation',
      workspace: '/repo/alto',
      focusedPaneId: 'pane-1',
      root: {
        type: 'pane',
        id: 'pane-1',
        kind: 'chat',
        workspace: '/repo/alto',
        thread: thread('auth-1'),
      },
    }

    expect(actions.map((action) => action.id)).toEqual([
      'chat-bookmarks.bookmark',
      'chat-bookmarks.unbookmark',
    ])
    const bookmarkAction = actions.find((action) => action.id === 'chat-bookmarks.bookmark')!
    const unbookmark = actions.find((action) => action.id === 'chat-bookmarks.unbookmark')!

    expect(bookmarkAction.available(view)).toBe(true)
    expect(unbookmark.available(view)).toBe(false)

    // Bookmark saves the chat with the tab's custom title
    bookmarkAction.run(view)
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0]?.method).toBe(CHAT_BOOKMARKS_SET)
    expect(bookmarkAction.available(view)).toBe(false)
    expect(unbookmark.available(view)).toBe(true)

    // Remove bookmark clears it
    unbookmark.run(view)
    await vi.waitFor(() => expect(calls).toHaveLength(2))
    expect(bookmarkAction.available(view)).toBe(true)

    dispose()
  })
})

describe('searchClosedBookmarks', () => {
  it('excludes open tabs and enriches closed bookmarks with newer workspace history metadata', () => {
    const open = thread('open-1', { updatedAt: 100 })
    const closed = thread('closed-1', { title: 'Initial title', updatedAt: 100 })
    const bookmarks: ChatBookmark[] = [
      { thread: open, tabTitle: 'Open tab', bookmarkedAt: 2_000 },
      { thread: closed, tabTitle: 'Saved custom tab', bookmarkedAt: 1_000 },
    ]
    const tabs: WorkspaceTabTarget[] = [
      { id: 't-open', title: 'Open tab', active: true, threadIds: ['open-1'], threads: [open] },
    ]
    const named = [
      { thread: thread('closed-1', { title: 'Fresher title', updatedAt: 300 }), titles: ['Earlier alias'] },
    ]

    const results = searchClosedBookmarks(bookmarks, tabs, named)
    expect(results).toHaveLength(1)
    expect(results[0]?.thread.id).toBe('closed-1')
    expect(results[0]?.thread.title).toBe('Fresher title')
    expect(results[0]?.label).toBe('Saved custom tab')
    expect(results[0]?.titles).toEqual(['Saved custom tab', 'Earlier alias'])
  })
})
