const { app, BrowserWindow } = require('./background-electron.cjs')
const { build } = require('esbuild')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
app.on('window-all-closed', () => {})

async function check() {
  await app.whenReady()
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      sourcefile: 'chat-bookmarks-check.tsx',
      loader: 'tsx',
      contents: `
        import React from 'react'
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import searchPlugin from './program/plugins/search.client'
        import historyPlugin from './program/plugins/chat-history.client'
        import bookmarksPlugin from './program/plugins/chat-bookmarks.client'
        import { OverlayStore } from './src/client/plugin-runtime'

        const overlays = new OverlayStore()
        const now = Math.floor(Date.now() / 1000)
        const openThread = { id: 'open-1', title: 'Active work', preview: 'Editing components', cwd: '/repo/alto', projectId: 'alto', providerId: 'Gemini', gitInfo: { branch: 'feature/' + 'long-branch-'.repeat(18) }, createdAt: now - 60, updatedAt: now - 30 }
        const closedBookmarked = { id: 'saved-1', title: 'Deployment checklist', preview: 'Steps for releasing v2', cwd: '/repo/alto', projectId: 'alto', createdAt: now - 86400 * 3, updatedAt: now - 86400 * 3, gitInfo: { branch: 'release/v2' } }
        const unbookmarkedHistory = { id: 'old-2', title: 'Quick question', preview: 'What is a mutex', cwd: '/repo/alto', projectId: 'alto', createdAt: now - 3600, updatedAt: now - 3600 }

        const hostListeners = new Set()
        let bookmarksState = [{ thread: closedBookmarked, tabTitle: 'Release notes', bookmarkedAt: Date.now() }]
        let hostSnapshot = { snapshot: { extensions: { 'chat-bookmarks.state': bookmarksState } } }
        const sessionState = { threadId: 'open-1', projects: [{ id: 'alto', name: 'Alto' }] }
        const host = {
          subscribe: (fn) => { hostListeners.add(fn); return () => hostListeners.delete(fn) },
          snapshot: () => hostSnapshot,
          call: async (method, payload) => {
            if (method === 'chat-bookmarks.set') {
              if (payload.bookmarked && payload.thread) {
                bookmarksState = [{ thread: payload.thread, ...(payload.tabTitle ? { tabTitle: payload.tabTitle } : {}), bookmarkedAt: Date.now() }, ...bookmarksState.filter((b) => b.thread.id !== payload.thread.id)]
              } else {
                const id = payload.threadId ?? payload.thread?.id
                bookmarksState = bookmarksState.filter((b) => b.thread.id !== id)
              }
              hostSnapshot = { snapshot: { extensions: { 'chat-bookmarks.state': bookmarksState } } }
              for (const fn of hostListeners) fn()
              return { bookmarks: bookmarksState }
            }
            if (method === 'chat-history.list') {
              if (window.failList) throw new Error('Failed to load /repo/' + 'x'.repeat(250))
              return { threads: [openThread, unbookmarkedHistory], nextCursor: null }
            }
            if (method === 'chat-history.search') {
              return { threads: [closedBookmarked, unbookmarkedHistory], snippets: { 'saved-1': 'Matched inside bookmarked chat' }, nextCursor: null }
            }
            return {}
          },
        }

        const services = {}
        const serviceListeners = new Set()
        const openedThreads = []
        window.openedThreads = openedThreads
        const tabs = [{ id: 'tab-open', title: 'Active work', active: true, threadIds: ['open-1'], threads: [openThread] }]
        let SearchRoot, HistoryPane
        const layout = {
          subscribe: () => () => {},
          snapshot: () => 0,
          tabs: () => tabs,
          paneTargets: () => [],
          selectTab: () => {},
          closeTab: () => {},
          focusThread: () => false,
          newTab: (_kind, thread) => openedThreads.push(thread?.id),
          openPane: (request) => openedThreads.push(request.thread?.id),
          registerTabAddon: () => {},
          registerTabAction: () => {},
          registerPaneKind: (_owner, kind) => { HistoryPane = kind.renderer },
          available: () => true,
        }
        const ctx = {
          clientHost: host,
          clientSession: { snapshot: () => sessionState, subscribe: () => () => {} },
          clientWorkspaceLayout: layout,
          clientUi: {
            overlays,
            registerRoot: (_owner, _id, Component) => { SearchRoot = Component },
            registerStyle: (_owner, _id, css) => {
              const style = document.createElement('style')
              style.textContent = css
              document.head.append(style)
            },
          },
          provide: (name, service) => {
            services[name] = service
            for (const fn of serviceListeners) fn(name)
          },
          get: (name) => services[name],
          on: (event, fn) => {
            if (event === 'internal/service') serviceListeners.add(fn)
            return () => serviceListeners.delete(fn)
          },
          effect: (fn) => fn(),
        }

        bookmarksPlugin(ctx, {})
        searchPlugin(ctx, {})
        historyPlugin(ctx, {})

        const root = createRoot(document.getElementById('root'))
        flushSync(() => root.render(
          <div style={{ height: '100vh', display: 'flex', minWidth: 0 }}>
            <HistoryPane visible={true} focused={true} workspaceId="w" pane={{ id: 'history', kind: 'history', type: 'pane', workspace: '/repo/alto' }} />
            <SearchRoot />
          </div>,
        ))
        window.openSearch = () => flushSync(() => overlays.open('search'))
        window.closeSearch = () => flushSync(() => overlays.close('search'))
        window.typeIn = (selector, value) => {
          const input = document.querySelector(selector)
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
          input.dispatchEvent(new Event('input', { bubbles: true }))
        }
        window.frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      `,
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    jsx: 'automatic',
    loader: { '.css': 'text' },
    define: { 'process.env.NODE_ENV': '"production"' },
  })

  const css = (await Promise.all([
    'src/client/pane-toolbar.css',
    'src/client/styles.css',
    'program/plugins/ui/appearance-tokens.css',
    'program/plugins/ui/controls.css',
    'program/plugins/ui/surfaces.css',
    'program/plugins/theme.css',
  ].map((file) => fs.readFile(file, 'utf8')))).join('\n').replace(/@import[^;]+;/g, '')

  const win = new BrowserWindow({
    show: false,
    width: 1100,
    height: 760,
    webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, backgroundThrottling: false },
  })
  const run = (code) => win.webContents.executeJavaScript(code).catch((error) => {
    throw new Error('Renderer check failed: ' + code, { cause: error })
  })
  const frames = () => run('frame()')
  const until = async (expression) => {
    for (let i = 0; i < 80; i++) {
      if (await run(expression)) return
      await frames()
    }
    throw new Error('Timed out: ' + expression)
  }

  try {
    await win.loadURL('data:text/html,' + encodeURIComponent(
      '<!doctype html><html data-alto-theme="light" data-alto-theme-plugin="active"><style>'
      + css
      + 'body{margin:0;background:var(--canvas)}.shell-kernel{height:100vh}</style>'
      + '<div class="shell-kernel"><div id="root"></div></div>',
    ))
    await run(bundle.outputFiles[0].text)
    await until('document.querySelectorAll(".chat-history-row").length === 2')

    // Verify History filter switches to Bookmarked and surfaces closed bookmarked chat even if not in loaded History page
    await run('document.querySelectorAll(".chat-history-filter")[1].click()')
    await frames()
    assert.equal(await run('document.querySelectorAll(".chat-history-row").length'), 1)
    assert.ok(await run('document.querySelector(".chat-history-row-title").textContent.includes("Deployment checklist")'))
    assert.equal(await run('document.querySelectorAll(".chat-history-row-bookmark").length'), 1)

    // Switch back to All and bookmark unbookmarkedHistory via right-click context menu
    await run('document.querySelectorAll(".chat-history-filter")[0].click()')
    await frames()
    await run('document.querySelectorAll(".chat-history-row")[1].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 120, clientY: 160 }))')
    await frames()
    assert.equal(await run('document.querySelector("[role=menuitem]").textContent'), 'Bookmark')
    await run('document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }))')
    assert.equal(await run('document.activeElement.textContent'), 'Mark as unread')
    await run('document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }))')
    assert.equal(await run('document.activeElement.textContent'), 'Bookmark')
    await run('document.querySelector("[role=menuitem]").click()')
    await frames()
    await until('document.querySelector(".chat-history-filter-count").textContent === "2"')

    // Verify History filter layout at 1100px and 360px in light & dark themes
    for (const theme of ['light', 'dark']) {
      for (const width of [1100, 360, 272]) {
        win.setContentSize(width, 760)
        await run(`document.documentElement.dataset.altoTheme = '${theme}'`)
        await frames()
        const metrics = await run(`(() => {
          const scroll = document.querySelector('.chat-history-scroll')
          const filters = document.querySelector('.chat-history-filters').getBoundingClientRect()
          const fields = [...document.querySelector('.chat-history-row-detail').children]
          const clipped = fields.slice(0, -1).filter(field => field.scrollWidth > field.clientWidth).map(field => field.textContent)
          return { overflow: scroll.scrollWidth > scroll.clientWidth, clipped, filtersRight: filters.right, innerWidth: window.innerWidth }
        })()`)
        assert.equal(metrics.overflow, false, JSON.stringify(metrics))
        assert.deepEqual(metrics.clipped, [], 'a long branch should leave the workspace and provider readable')
        assert.ok(metrics.filtersRight <= width + 1, JSON.stringify(metrics))
      }
    }

    await run('typeIn(".chat-history-search input", "Active work")')
    await frames()
    assert.equal(await run('document.querySelectorAll(".chat-history-row-tab").length'), 0, 'matching tab and chat titles are shown only once')
    await run('typeIn(".chat-history-search input", ""); window.failList = true; document.querySelector(".chat-history-toolbar button").click()')
    await until('!!document.querySelector(".chat-history-more [role=alert]")')
    assert.equal(await run('(() => { const area = document.querySelector(".chat-history-scroll"); return area.scrollWidth > area.clientWidth })()'), false, 'unbroken error paths must wrap within the pane')

    // Verify Cmd+K Quick Search includes closed bookmarked chats and reopens on click
    win.setContentSize(1100, 760)
    await frames()
    await run('openSearch()')
    await frames()
    await until('document.querySelectorAll(".search-result").length === 3')
    assert.equal(await run('document.querySelector(".search-palette-input input").placeholder'), 'Search tabs and bookmarks…')

    // Filter Cmd+K by custom tab title of closed bookmarked chat
    await run('typeIn(".search-palette-input input", "Release notes")')
    await frames()
    assert.equal(await run('document.querySelectorAll(".search-result").length'), 1)
    assert.equal(await run('document.querySelector(".search-result strong").textContent'), 'Release notes')
    assert.equal(await run('document.querySelectorAll(".search-result-bookmark").length'), 1)

    // Verify Cmd+K at narrow 360px width
    win.setContentSize(360, 760)
    await frames()
    const palette = await run('(() => { const r = document.querySelector(".search-palette").getBoundingClientRect(); return { left: r.left, right: r.right, scroll: document.documentElement.scrollWidth } })()')
    assert.ok(palette.left >= 0 && palette.right <= 361 && palette.scroll <= 360, JSON.stringify(palette))

    // Selecting the closed bookmarked chat opens it
    await run('document.querySelector(".search-result").click()')
    await frames()
    assert.deepEqual(await run('openedThreads'), ['saved-1'])

    await run('document.querySelectorAll(".chat-history-filter")[1].click()')
    await until('document.querySelectorAll(".chat-history-row").length === 2')
    await run('document.querySelector(".chat-history-row").dispatchEvent(new KeyboardEvent("keydown",{key:"ContextMenu",bubbles:true,cancelable:true}))')
    await until('document.activeElement.getAttribute("role") === "menuitem"')
    await run('document.activeElement.click()')
    await until('document.querySelectorAll(".chat-history-row").length === 1')
    assert.equal(await run('document.activeElement === document.querySelector(".chat-history-row")'), true, 'removing a filtered bookmark keeps focus in the result list')

    console.log('Chat bookmarks browser checks passed at 1100 and 360 pixels')
  } finally {
    win.destroy()
  }
}

check().then(() => app.quit()).catch((error) => {
  console.error(error)
  app.exit(1)
})
