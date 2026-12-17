import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

const require = createRequire(import.meta.url)

it.skipIf(process.platform !== 'darwin')(
  'searches inside a chat pane with highlights, navigation, folded details, earlier history, and responsive layout',
  async () => {
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const { stdout } = await promisify(execFile)(
      require('electron') as string,
      [path.resolve('tests/fixtures/chat-search.cjs')],
      { cwd: process.cwd(), env, timeout: 25_000 },
    )
    expect(stdout).toContain('Chat search browser checks passed')
  },
  30_000,
)
