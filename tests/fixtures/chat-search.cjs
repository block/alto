const { app, BrowserWindow } = require('./background-electron.cjs')
const { build } = require('esbuild')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const http = require('node:http')

async function check() {
  await app.whenReady()
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      sourcefile: 'chat-search-check.tsx',
      loader: 'tsx',
      contents: `
        import React from 'react'
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import layoutPlugin from './program/plugins/workspace-layout.client'
        import uiSurfacesPlugin from './program/plugins/ui-surfaces.client'
        import markdownPlugin from './program/plugins/markdown.client'
        import hotkeysPlugin from './program/plugins/hotkeys.client'
        import chatSearchPlugin from './program/plugins/chat-search.client'
        import { COMPOSER_COMPONENT } from './program/plugins/chat-surfaces-api'
        import chatSearchHotkeysPlugin from './program/plugins/chat-search-hotkeys.client'

        const makeFiller = (prefix, count) => Array.from({ length: count }, (_, index) => (
          prefix + ' line ' + (index + 1) + ' with ordinary discussion text about layout and rendering.'
        )).join('\\n\\n')

        const baseActivities = [
          { id: 'u-old', kind: 'user', title: 'You', content: 'Early turn mentioning **alpha** target in bold.', timestamp: '09:00' },
          { id: 'a-old', kind: 'agent', title: 'Codex', phase: 'final_answer', durationMs: 1200, content: 'Earlier reply.\\n\\n' + makeFiller('Old', 12), timestamp: '09:01' },
          ...Array.from({ length: 24 }, (_, index) => ([
            { id: 'u-mid-' + index, kind: 'user', title: 'You', content: 'Middle prompt ' + index, timestamp: '09:10' },
            ...(index === 0 ? [{ id: 't-old', kind: 'command', title: 'Searched files', command: 'rg older_command_needle', content: '', timestamp: '09:10' }] : []),
            { id: 'a-mid-' + index, kind: 'agent', title: 'Codex', phase: 'final_answer', durationMs: 800, content: 'Middle response ' + index + '.\\n\\n' + makeFiller('Mid ' + index, 3), timestamp: '09:11' },
          ])).flat(),
          { id: 'u-folded', kind: 'user', title: 'You', content: 'Check the hidden trace for details', timestamp: '09:40' },
          { id: 'other-1', kind: 'tool', title: 'Read files', content: 'Another group', timestamp: '09:40' },
          { id: 'other-2', kind: 'tool', title: 'Read files', content: 'Other content', timestamp: '09:40' },
          { id: 'other-reason', kind: 'reasoning', title: 'Thinking', content: 'Checking paths', timestamp: '09:40' },
          { id: 't-cordis', kind: 'tool', title: 'Used cordis', content: '   ', status: 'completed', timestamp: '09:41' },
          { id: 't-folded', kind: 'command', title: 'Ran a command', command: 'rg hidden_path_name', content: 'line\\n'.repeat(40) + 'Matched secretNeedle inside tool output', status: 'completed', timestamp: '09:41' },
          { id: 't-agent', kind: 'tool', title: 'Used subAgentActivity', content: '', status: 'completed', timestamp: '09:41' },
          { id: 'reason', kind: 'reasoning', title: 'Thinking', content: 'Checking again.', timestamp: '09:41' },
          { id: 't-single', kind: 'tool', title: 'Used subAgentActivity', content: JSON.stringify({type:'subAgentActivity',agentPath:'/root/single_tool_result',agentThreadId:'raw-only-id',kind:'started'}), status: 'completed', timestamp: '09:41' },
          { id: 'a-folded', kind: 'agent', title: 'Codex', phase: 'final_answer', durationMs: 1500, content: 'Completed folded turn with **Alpha** uppercase and inline \`alpha\` code.', timestamp: '09:42' },
          { id: 'u-latest', kind: 'user', title: 'You', content: 'Final question with alpha again', timestamp: '09:50' },
          { id: 'a-latest', kind: 'agent', title: 'Codex', phase: 'final_answer', durationMs: 900, content: 'Latest response mentioning alpha at the bottom.\\n\\n' + makeFiller('Latest', 14), timestamp: '09:51' },
        ]

        const thread = { id: 'chat-1', title: 'Search test chat', preview: 'Search test', cwd: '/repo', createdAt: 1, updatedAt: 100 }
        let saved = {
          version: 2,
          activeViewId: 'tab-1',
          views: [{
            id: 'tab-1',
            name: 'Search test',
            workspace: '/repo',
            focusedPaneId: 'pane-1',
            root: { type: 'pane', id: 'pane-1', workspace: '/repo', thread },
          }],
        }
        localStorage.setItem('codex-cordis.workspace-layout', JSON.stringify(saved))

        let overlay
        const overlayListeners = new Set()
        const overlays = {
          subscribe: (fn) => { overlayListeners.add(fn); return () => overlayListeners.delete(fn) },
          snapshot: () => overlay,
          nativeViewsOccluded: () => Boolean(overlay),
          open: (id) => { overlay = id; for (const fn of overlayListeners) fn() },
          close: (id) => { if (overlay === id) { overlay = undefined; for (const fn of overlayListeners) fn() } },
          closeAll: () => { overlay = undefined; for (const fn of overlayListeners) fn() },
          toggle: (id) => { overlay === id ? overlays.close(id) : overlays.open(id) },
        }

        const components = new Map([[COMPOSER_COMPONENT, () => <div className="composer"><textarea aria-label="Chat draft" /></div>]])
        const surfaces = new Map()
        const roots = new Map()
        const uiListeners = new Set()
        let uiRev = 0
        const emitUi = () => { uiRev += 1; for (const fn of uiListeners) fn() }
        const ui = {
          subscribe: (fn) => { uiListeners.add(fn); return () => uiListeners.delete(fn) },
          snapshot: () => uiRev,
          overlays,
          component: (id) => components.get(id),
          renderer: (id) => surfaces.get(id) ?? (() => null),
          contributionRenderer: () => undefined,
          settingsPages: () => [],
          registerComponent: (_owner, id, component) => { components.set(id, component); emitUi() },
          registerContributionRenderer: () => {},
          registerSurface: (_owner, id, component) => { surfaces.set(id, component); emitUi() },
          registerRoot: (_owner, id, component) => { roots.set(id, component); emitUi() },
          registerStyle: (_owner, id, css) => {
            const el = document.createElement('style')
            el.dataset.styleId = id
            el.textContent = css
            document.head.append(el)
            return { dispose: async () => el.remove() }
          },
        }

        const baseState = {
          connected: true,
          threadId: 'chat-1',
          session: { workspace: '/repo', permissionMode: 'full' },
          projects: [],
          threads: [thread],
          skills: [],
          turn: { tag: 'idle' },
          activities: baseActivities,
          hasEarlierActivities: true,
          loadingEarlierActivities: false,
          history: { tag: 'ready', entries: [] },
          harness: {
            extensions: {},
            server: { projectRoot: '/repo' },
            codex: { status: 'ready', models: [] },
            program: { revision: 1, plugins: [], proposals: [] },
            pendingRequests: [],
            ui: { surfaces: [], contributions: [], regions: [] },
          },
        }

        let loadEarlierCalls = 0
        const createSession = () => {
          let snap = { ...baseState, activities: [...baseActivities] }
          const listeners = new Set()
          const emit = () => { for (const fn of listeners) fn() }
          return {
            session: {
              snapshot: () => snap,
              subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn) },
              openThread: async () => { emit() },
              selectProject: () => {},
              loadEarlierActivities: async () => {
                loadEarlierCalls += 1
                snap = {
                  ...snap,
                  hasEarlierActivities: false,
                  activities: [
                    { id: 'u-paged', kind: 'user', title: 'You', content: 'Paged history alpha message', timestamp: '08:00' },
                    ...snap.activities,
                  ],
                }
                emit()
              },
              resolveRequest: async () => {},
              resolveProposal: async () => {},
            },
            dispose: () => listeners.clear(),
          }
        }

        const rootSession = createSession().session
        const host = {
          snapshot: () => ({ connectionEpoch: 1 }),
          subscribe: () => () => {},
          command: async () => ({}),
          call: async (method, payload) => {
            if (method.endsWith('.read')) return saved
            if (method.endsWith('.write')) saved = structuredClone(payload)
          },
        }
        const program = { subscribe: () => () => {}, snapshot: () => ({ plugins: [] }) }

        const services = { clientUi: ui, clientHost: host, clientProgram: program, clientSession: rootSession }
        const effects = []
        const makeCtx = () => ({
          effect: (fn) => { const cleanup = fn(); effects.push(cleanup); return async () => cleanup?.() },
          provide: (name, value) => { services[name] = value },
          get: (name) => services[name],
          on: () => () => {},
          clientUi: ui,
          clientHost: host,
          clientProgram: program,
          clientSession: rootSession,
          clientSessionRouter: { setActive: () => {}, clearActive: () => {} },
          clientSessionFactory: { create: createSession },
          get clientMarkdown() { return services.clientMarkdown },
          get clientWorkspaceLayout() { return services.clientWorkspaceLayout },
          get clientHotkeys() { return services.clientHotkeys },
          get clientChatSearch() { return services.clientChatSearch },
        })

        markdownPlugin(makeCtx())
        uiSurfacesPlugin(makeCtx())
        hotkeysPlugin(makeCtx(), { leader: 'Alt', timeoutMs: 1200 })
        layoutPlugin(makeCtx())
        chatSearchPlugin(makeCtx())
        chatSearchHotkeysPlugin(makeCtx())

        const WorkspaceLayout = surfaces.get('workspace-layout')
        const HotkeysRoot = roots.get('hotkeys')
        const root = createRoot(document.getElementById('root'))
        flushSync(() => root.render(<>
          <WorkspaceLayout surface={{ id: 'workspace-layout', kind: 'workspace-layout' }} />
          {HotkeysRoot ? <HotkeysRoot /> : null}
        </>))

        window.frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        window.shortcut = (key, opts = {}) => flushSync(() => window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...opts })))
        window.inputKey = (key, opts = {}) => flushSync(() => document.querySelector('.chat-search-input').dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...opts })))
        window.setQuery = (value) => flushSync(() => {
          const el = document.querySelector('.chat-search-input')
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value)
          el.dispatchEvent(new Event('input', { bubbles: true }))
        })
        window.inspect = () => {
          const header = document.querySelector('.workspace-pane-header')
          const conv = document.querySelector('.workspace-pane-conversation')
          const feed = document.querySelector('.conversation-feed')
          const bar = document.querySelector('.chat-search-bar')
          const trigger = document.querySelector('.chat-search-trigger')
          const count = document.querySelector('.chat-search-count')
          const extras = [...document.querySelectorAll('.chat-search-extra')].map((el) => el.textContent)
          const matchHl = CSS.highlights.get('alto-chat-search-match')
          const currentHl = CSS.highlights.get('alto-chat-search-current')
          return {
            open: Boolean(bar),
            triggerPressed: trigger?.getAttribute('aria-pressed'),
            focusedInput: document.activeElement === document.querySelector('.chat-search-input'),
            count: count?.textContent ?? '',
            extras,
            matchHighlightSize: matchHl ? matchHl.size : 0,
            currentHighlightSize: currentHl ? currentHl.size : 0,
            scrollTop: feed ? Math.round(feed.scrollTop) : 0,
            scrollHeight: feed ? feed.scrollHeight : 0,
            headerHeight: header ? Math.round(header.getBoundingClientRect().height) : 0,
            barRect: bar ? bar.getBoundingClientRect().toJSON() : null,
            convRect: conv ? conv.getBoundingClientRect().toJSON() : null,
            triggerRect: trigger ? trigger.getBoundingClientRect().toJSON() : null,
            headerRect: header ? header.getBoundingClientRect().toJSON() : null,
            loadEarlierCalls,
          }
        }
        window.teardown = () => {
          flushSync(() => root.unmount())
          for (const cleanup of effects.reverse()) cleanup?.()
        }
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
    'src/client/styles.css',
    'program/plugins/ui/appearance-tokens.css',
    'program/plugins/ui/geometry.css',
    'program/plugins/ui/controls.css',
    'program/plugins/ui/surfaces.css',
    'src/client/pane-toolbar.css',
    'program/plugins/ui/default.css',
  ].map((file) => fs.readFile(file, 'utf8')))).join('\n').replace(/@import[^;]+;/g, '')

  const server = http.createServer((_req, res) => res.end('<!doctype html><style>' + css + '#root{height:100vh}</style><div id="root"></div>'))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const win = new BrowserWindow({
    show: false,
    width: 1100,
    height: 760,
    webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, backgroundThrottling: false },
  })
  win.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    if (level >= 2) console.error(`[renderer:${level}] ${message} (${sourceId}:${line})`)
  })
  const run = (code) => win.webContents.executeJavaScript(code)
  const until = async (expr) => {
    for (let i = 0; i < 120; i += 1) {
      if (await run(expr)) return
      await run('frame()')
    }
    throw new Error('Timed out waiting for: ' + expr)
  }

  try {
    await win.loadURL('http://127.0.0.1:' + server.address().port)
    await run(bundle.outputFiles[0].text)
    await until('Boolean(document.querySelector(".chat-search-trigger"))')

    const before = await run('inspect()')
    assert.equal(before.open, false)
    assert.equal(before.triggerPressed, 'false')
    assert.ok(before.headerHeight <= 38, 'Header height remains compact: ' + before.headerHeight)
    assert.ok(before.triggerRect.right <= before.headerRect.right + 1, 'Search trigger fits inside header')

    // Open with Cmd+F
    await run('shortcut("f", { metaKey: true })')
    await until('inspect().open && inspect().focusedInput')

    // A command may be loaded but outside the initial 24 visible turns.
    assert.equal(await run(`document.querySelector('[data-activity-id="u-mid-0"]') === null`), true)
    await run('setQuery("older_command_needle")')
    await until('inspect().extras.some((text) => text.includes("folded details"))')
    await run('[...document.querySelectorAll(".chat-search-extra-action")].find((b) => b.textContent === "Expand").click()')
    await until('inspect().count === "1 / 1" && inspect().currentHighlightSize === 1')
    assert.equal(await run(`[...CSS.highlights.get('alto-chat-search-current')][0].toString()`), 'older_command_needle')
    assert.equal(await run('inspect().loadEarlierCalls'), 0, 'Revealing a loaded command needs no history request')

    // Search "alpha" — should auto-reveal the older unwindowed turn u-old too!
    await run('setQuery("alpha")')
    await until('inspect().count === "1 / 5"')
    const first = await run('inspect()')
    assert.equal(first.currentHighlightSize, 1, 'Exactly one active match highlighted')
    assert.equal(first.matchHighlightSize, 4, 'Remaining 4 matches highlighted')
    assert.ok(first.extras.some((text) => text.includes('Earlier messages')), 'Shows load-earlier prompt when paginated history exists')

    // Step through matches with Enter and Cmd+G, and backward with Shift+Enter
    await run('inputKey("Enter")')
    await until('inspect().count === "2 / 5"')
    await run('shortcut("g", { metaKey: true })')
    await until('inspect().count === "3 / 5"')
    await run('inputKey("Enter", { shiftKey: true })')
    await until('inspect().count === "2 / 5"')

    // Toggle case sensitivity (Aa): 4 lowercase "alpha", 1 capitalized "Alpha"
    await run('document.querySelector(".chat-search-case").click()')
    await until('inspect().count === "1 / 4"')
    await run('setQuery("Alpha")')
    await until('inspect().count === "1 / 1"')
    // Turn off case sensitivity
    await run('document.querySelector(".chat-search-case").click()')
    await until('inspect().count === "1 / 5"')

    // Load earlier paginated history
    await run('[...document.querySelectorAll(".chat-search-extra-action")].find((b) => b.textContent.includes("Load earlier")).click()')
    await until('inspect().count === "1 / 6" && inspect().loadEarlierCalls === 1')

    // Search inside folded turn details, then click Expand
    await run('setQuery("secretNeedle")')
    await until('inspect().count === "No matches" && inspect().extras.some((text) => text.includes("folded details"))')
    await run('[...document.querySelectorAll(".chat-search-extra-action")].find((b) => b.textContent === "Expand").click()')
    await until('inspect().count === "1 / 1" && inspect().currentHighlightSize === 1')
    await until(`document.querySelector('[aria-label="Output"].activity-detail-scroll')?.scrollTop > 0`)
    assert.equal(await run(`(() => {
      const rect = [...CSS.highlights.get('alto-chat-search-current')][0].getBoundingClientRect()
      const box = document.querySelector('[aria-label="Output"].activity-detail-scroll').getBoundingClientRect()
      return rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1
    })()`), true, 'A hit at the end of long output is visible inside the result')
    assert.equal(await run(`document.querySelectorAll('[data-activity-id="t-cordis"] button, [data-activity-id="t-agent"] button').length`), 0)
    assert.equal(await run(`document.querySelector('[data-activity-id="t-agent"]').textContent`), 'Subagent activity')
    assert.equal(await run(`document.querySelector('[data-activity-id="t-single"] button').ariaExpanded`), 'false')
    assert.equal(await run(`document.querySelector('[data-first-tool="other-1"] button').ariaExpanded`), 'false',
      'Groups in the same turn without a hit remain folded')
    await run(`document.querySelector('[data-activity-id="t-folded"] header button').click()`)
    await run('setQuery("hidden_path_name")')
    await until('inspect().extras.some((text) => text.includes("folded details"))')
    await run('[...document.querySelectorAll(".chat-search-extra-action")].find((b) => b.textContent === "Expand").click()')
    await until('inspect().count === "1 / 1" && inspect().currentHighlightSize === 1')
    await run('setQuery("single_tool_result")')
    await until('inspect().extras.some((text) => text.includes("folded details"))')
    await run('[...document.querySelectorAll(".chat-search-extra-action")].find((b) => b.textContent === "Expand").click()')
    await until('inspect().count === "1 / 1" && inspect().currentHighlightSize === 1')
    assert.equal(await run(`document.querySelectorAll('[data-activity-id="t-single"] .activity-tool-heading').length`), 0,
      'A single call opens directly without a second disclosure')
    assert.equal(await run(`document.querySelector('.activity-detail-format').ariaPressed`), 'false')
    await run('setQuery("raw-only-id")')
    await until('inspect().extras.some((text) => text.includes("folded details"))')
    await run('[...document.querySelectorAll(".chat-search-extra-action")].find((b) => b.textContent === "Expand").click()')
    await until('inspect().count === "1 / 1" && inspect().currentHighlightSize === 1')
    assert.equal(await run(`document.querySelector('.activity-detail-format').ariaPressed`), 'true',
      'Searching for an internal ID can reveal the original payload')

    // Heading hits need the group open, but neither result body.
    await run('setQuery("Read files")')
    await until('inspect().extras.some((text) => text.includes("folded details"))')
    await run('[...document.querySelectorAll(".chat-search-extra-action")].find((b) => b.textContent === "Expand").click()')
    await until('inspect().count === "1 / 2" && inspect().currentHighlightSize === 1')
    assert.equal(await run(`document.querySelectorAll('[data-first-tool="other-1"] .activity-tool-heading[aria-expanded="false"]').length`), 2,
      'The headings are highlighted without mounting their tool results')

    // Verify responsive layout at normal (1100px) and narrow (380px) widths
    for (const width of [1100, 380]) {
      win.setSize(width, 760)
      await run('frame()')
      const layout = await run('inspect()')
      assert.ok(layout.barRect.left >= layout.convRect.left - 1, 'Search bar stays inside left bound at ' + width)
      assert.ok(layout.barRect.right <= layout.convRect.right + 1, 'Search bar stays inside right bound at ' + width)
      assert.ok(layout.headerHeight <= 38, 'Header does not enlarge at ' + width + ': ' + layout.headerHeight)
      const overflow = await run('document.documentElement.scrollWidth <= window.innerWidth')
      assert.equal(overflow, true, 'No horizontal overflow at ' + width)
    }

    // Close with Escape and verify CSS highlights are cleared
    await run('inputKey("Escape")')
    await until('!inspect().open')
    const closed = await run('inspect()')
    assert.equal(closed.matchHighlightSize, 0, 'All match highlights cleared on close')
    assert.equal(closed.currentHighlightSize, 0, 'Active match highlight cleared on close')

    // A narrow split in a larger window must constrain its own picker.
    await run(`
      document.querySelector('.workspace-chat-pane').style.cssText='flex:none;width:280px;height:265px'
      document.querySelector('.workspace-pane-title').click()
    `)
    await until("!!document.querySelector('.workspace-thread-picker')")
    assert.ok(await run(`(()=>{
      const picker=document.querySelector('.workspace-thread-picker')
      const pane=picker.closest('.workspace-chat-pane').getBoundingClientRect()
      const r=picker.getBoundingClientRect()
      return r.left>=pane.left && r.right<=pane.right && r.bottom<=pane.bottom
    })()`), 'The chat menu stays inside its pane')
    await run("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Home',bubbles:true}))")
    assert.ok(await run("document.activeElement.matches('.workspace-thread-new')"))
    await run("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))")
    await until("document.activeElement.matches('.workspace-pane-title') && !document.querySelector('.workspace-thread-picker')")

    await run('teardown()')
    console.log('Chat search browser checks passed')
  } finally {
    win.destroy()
    await new Promise((resolve) => server.close(resolve))
  }
}

check().then(() => app.quit()).catch((error) => {
  console.error(error)
  app.exit(1)
})
