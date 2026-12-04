import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

it.skipIf(process.platform !== 'darwin')('recalls closed bookmarked chats in Cmd+K and filters bookmarked chats in History', async () => {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const { stdout } = await promisify(execFile)(
    createRequire(import.meta.url)('electron') as string,
    [path.resolve('tests/fixtures/chat-bookmarks.cjs')],
    { cwd: process.cwd(), env, timeout: 40_000 },
  )
  expect(stdout).toContain('Chat bookmarks browser checks passed at 1100 and 360 pixels')
}, 45_000)
