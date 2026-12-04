import path from 'node:path'
import type { HarnessPlugin } from '../../src/server/plugin-api.js'
import { isRecord, type JsonValue, type ThreadSummary } from '../../src/shared/protocol.js'
import {
  CHAT_BOOKMARKS_SET,
  CHAT_BOOKMARKS_STATE,
} from './chat-bookmarks-api.js'
import { ChatBookmarksStore } from './chat-bookmarks-model.js'

function parseThreadSummary(value: unknown): ThreadSummary | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.id !== 'string' || !value.id) return undefined
  if (typeof value.title !== 'string' || typeof value.cwd !== 'string') return undefined
  return value as unknown as ThreadSummary
}

const chatBookmarksServer: HarnessPlugin = async (ctx) => {
  let active = true
  const state = ctx.clientExtensions.registerState(ctx, CHAT_BOOKMARKS_STATE, [])
  const store = new ChatBookmarksStore(
    path.join(ctx.program.projectRoot, '.codex-cordis', 'chat-bookmarks.json'),
    (bookmarks) => {
      if (active) state.update(bookmarks as unknown as JsonValue)
    },
  )
  ctx.effect(() => () => {
    active = false
    return store.dispose()
  }, 'chatBookmarks.lifetime')

  await store.load()
  if (!active) return

  ctx.clientExtensions.registerMethod(ctx, CHAT_BOOKMARKS_SET, async (payload) => {
    if (!isRecord(payload) || typeof payload.bookmarked !== 'boolean') {
      throw new Error('A bookmark status is required')
    }
    const tabTitle = typeof payload.tabTitle === 'string' ? payload.tabTitle : undefined
    if (payload.bookmarked) {
      const thread = parseThreadSummary(payload.thread)
      if (!thread) throw new Error('A chat summary is required to bookmark')
      const bookmarks = await store.set(thread, true, tabTitle)
      return { bookmarks: bookmarks as unknown as JsonValue }
    }
    const thread = parseThreadSummary(payload.thread)
    const threadId = thread?.id ?? (typeof payload.threadId === 'string' && payload.threadId ? payload.threadId : undefined)
    if (!threadId) throw new Error('A chat identifier is required to remove a bookmark')
    const bookmarks = await store.remove(threadId)
    return { bookmarks: bookmarks as unknown as JsonValue }
  })
}

chatBookmarksServer.inject = ['clientExtensions', 'program']
export default chatBookmarksServer
