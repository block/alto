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
      sourcefile: 'working-directory-check.tsx',
      loader: 'tsx',
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { flushSync } from 'react-dom';
        import { Context } from 'cordis';
        import { Columns2, Rows2, Maximize2, X, Pencil } from 'lucide-react';
        import workTargets from './program/plugins/work-targets.client';
        import workingDirectory from './program/plugins/working-directory.client';
        import { WORKING_DIRECTORY_STATE } from './program/plugins/working-directory-api';

        const listeners = new Set();
        const addons = [];
        const subscribe = listener => { listeners.add(listener); return () => listeners.delete(listener); };
        const emit = () => listeners.forEach(listener => listener());

        const scratchPath = '/Users/test/.alto/scratch';
        const repoPath = '/Users/test/development/alto';
        const otherPath = '/Users/test/development/sandbox';
        const projects = [{ id: 'alto', name: 'Alto', primaryRoot: repoPath, roots: [repoPath] }];
        const localCheckout = { id: 'local-alto', kind: 'local', projectId: 'alto', branch: 'main', label: 'Alto', location: repoPath, primary: true };

        let scenario = 'scratch-draft';
        let currentWorkspace = scratchPath;
        let threadId = undefined;
        let providerId = 'codex';
        let remoteLocation = undefined;
        let wdState = {
          version: 1,
          revision: 1,
          threadDirectories: {},
          recentDirectories: [otherPath],
          canBrowse: true,
        };
        let sessionState, contextState;
        window.actions = [];

        const rebuild = () => {
          sessionState = {
            ...(threadId ? { threadId } : {}),
            providerId,
            providers: [
              { id: 'codex', label: 'Codex' },
              { id: 'claude', label: 'Claude' },
            ],
            projects,
            connected: true,
            turn: { tag: 'idle' },
            session: { workspace: currentWorkspace, permissionMode: 'full' },
            ...(remoteLocation ? { remoteLocation, remoteWorkspaceName: 'blox-1' } : {}),
            ...(currentWorkspace === repoPath ? { activeProjectId: 'alto' } : {}),
          };
          contextState = {
            version: 1,
            revision: 1,
            workstreams: [{ id: 'ws-alto', projectId: 'alto', name: 'main', branch: 'main', checkouts: [localCheckout] }],
            providers: [],
            threadTargets: {},
            updatedAt: '2026-12-03T00:00:00.000Z',
          };
        };
        rebuild();

        const session = {
          subscribe,
          snapshot: () => sessionState,
          ensureThread: async () => 'codex-1',
          setWorkingDirectory: dir => {
            window.actions.push({ kind: 'setWorkingDirectory', dir });
            currentWorkspace = dir;
            rebuild();
            emit();
            return true;
          },
          newThread: project => {
            window.actions.push({ kind: 'newThread', projectId: project?.id ?? null });
            threadId = undefined;
            currentWorkspace = project?.primaryRoot ?? scratchPath;
            rebuild();
            emit();
          },
          setProvider: id => {
            window.actions.push({ kind: 'setProvider', id });
            providerId = id;
            rebuild();
            emit();
          },
          retargetNewThread: () => true,
        };

        const contexts = {
          subscribe,
          snapshot: () => contextState,
          refresh: async () => {},
          localCheckoutForPath: candidate => candidate === repoPath ? localCheckout : undefined,
          workstreamForPath: () => undefined,
          targetForThread: () => undefined,
          setTarget: async () => {},
          openLocation: async () => {},
          createLocalBranch: async () => {},
          createProviderTarget: async () => {},
          createProviderBranchTarget: async () => {},
        };

        const host = {
          subscribe,
          snapshot: () => ({ connected: true, snapshot: { extensions: { [WORKING_DIRECTORY_STATE]: wdState } } }),
          call: async (method, payload) => {
            window.actions.push({ kind: 'call', method, payload });
            if (method === 'working-directory.validate') return { directory: payload.path };
            if (method === 'working-directory.set') {
              wdState = {
                ...wdState,
                revision: wdState.revision + 1,
                threadDirectories: {
                  ...wdState.threadDirectories,
                  [payload.threadId]: { directory: payload.path, updatedAt: new Date().toISOString() },
                },
              };
              emit();
              return { threadId: payload.threadId, directory: payload.path };
            }
            if (method === 'working-directory.open-pane') {
              return { threadId: 'acp-split', directory: payload.path, pane: { workspaceId: 'ws', paneId: 'p2' } };
            }
            return {};
          },
        };

        const ctx = new Context();
        ctx.provide('clientWorkContexts', contexts);
        ctx.provide('clientHost', host);
        ctx.provide('clientWorkspaceLayout', {
          registerPaneAddon: (_owner, addon) => { addons.push(addon); return { dispose: async () => {} }; },
        });
        ctx.provide('clientUi', {
          subscribe,
          snapshot: () => 0,
          component: () => undefined,
          registerStyle: (owner, _id, css) => owner.effect(() => {
            const style = document.createElement('style');
            style.textContent = css;
            document.head.append(style);
            return () => style.remove();
          }),
        });

        const root = createRoot(document.getElementById('root'));
        const render = () => flushSync(() => root.render(
          <section className="workspace-chat-pane is-focused">
            <header className="workspace-pane-header">
              <div className="workspace-pane-title-control">
                <button className="workspace-pane-title"><span className="workspace-pane-title-text">Chat with a long title for layout verification</span></button>
                <button className="icon-button shell-control workspace-pane-title-rename" aria-label="Rename"><Pencil size={13} /></button>
              </div>
              {addons.slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map(addon => {
                const Addon = addon.renderer;
                return <Addon key={scenario + addon.id} workspaceId="ws-1" paneId="pane-1" focused visible session={session} />;
              })}
              <div className="workspace-pane-actions">
                <div className="workspace-pane-action-group"><button aria-label="Split vertically"><Columns2 size={14} /></button><button aria-label="Split horizontally"><Rows2 size={14} /></button></div>
                <div className="workspace-pane-action-group"><button aria-label="Full screen"><Maximize2 size={14} /></button><button aria-label="Close"><X size={14} /></button></div>
              </div>
            </header>
            <main className="fixture-content"><p>Conversation content</p></main>
          </section>
        ));

        window.setScenario = name => {
          scenario = name;
          window.actions = [];
          remoteLocation = undefined;
          wdState = { ...wdState, revision: wdState.revision + 1, threadDirectories: {} };
          if (name === 'scratch-draft') {
            threadId = undefined; providerId = 'codex'; currentWorkspace = scratchPath;
          } else if (name === 'codex-repo') {
            threadId = 'codex-1'; providerId = 'codex'; currentWorkspace = repoPath;
          } else if (name === 'acp-active') {
            threadId = 'acp-11111111-1111-4111-8111-111111111111'; providerId = 'claude'; currentWorkspace = scratchPath;
          } else if (name === 'remote') {
            threadId = 'acp-22222222-2222-4222-8222-222222222222'; providerId = 'claude'; currentWorkspace = repoPath; remoteLocation = 'Blox';
          }
          rebuild();
          emit();
          render();
        };

        window.observe = () => {
          const header = document.querySelector('.workspace-pane-header');
          const headerBox = header.getBoundingClientRect();
          const actionsBox = document.querySelector('.workspace-pane-actions').getBoundingClientRect();
          const trigger = document.querySelector('.working-directory-trigger');
          const popover = document.querySelector('.working-directory-popover');
          return {
            headerHeight: headerBox.height,
            overflow: document.documentElement.scrollWidth > window.innerWidth,
            actionsInsideHeader: actionsBox.right <= headerBox.right + 1,
            triggerText: trigger?.textContent ?? null,
            triggerTitle: trigger?.getAttribute('title') ?? null,
            popoverText: popover?.innerText ?? null,
            actions: window.actions,
          };
        };

        Promise.all([ctx.plugin(workTargets, {}), ctx.plugin(workingDirectory, {})]).then(() => {
          render();
          window.ready = true;
        });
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

  const css = [
    await fs.readFile('src/client/styles.css', 'utf8'),
    await fs.readFile('program/plugins/ui/appearance-tokens.css', 'utf8'),
    await fs.readFile('program/plugins/ui/controls.css', 'utf8'),
    await fs.readFile('program/plugins/ui/surfaces.css', 'utf8'),
    await fs.readFile('program/plugins/ui/geometry.css', 'utf8'),
    await fs.readFile('program/plugins/ui/focus.css', 'utf8'),
    await fs.readFile('program/plugins/workspace-layout.css', 'utf8'),
    `.workspace-chat-pane{container-type:inline-size;container-name:conversation-column;width:100vw;height:100vh;display:flex;flex-direction:column;background:var(--canvas);}`,
    `.fixture-content{flex:1;padding:24px;}`,
  ].join('\n')

  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><div id="root"></div><script src="/bundle.js"></script></body></html>`
  const server = http.createServer((req, res) => {
    if (req.url === '/bundle.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' })
      res.end(bundle.outputFiles[0].text)
      return
    }
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(html)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const win = new BrowserWindow({ width: 960, height: 640, show: false, webPreferences: { contextIsolation: false, nodeIntegration: false } })
  const run = code => win.webContents.executeJavaScript(code, true)
  const until = async expr => {
    for (let i = 0; i < 80; i++) {
      if (await run(expr)) return
      await new Promise(r => setTimeout(r, 25))
    }
    throw new Error(`Timed out waiting for ${expr}`)
  }

  try {
    await win.loadURL(`http://127.0.0.1:${port}/`)
    await until('window.ready === true')

    // 1. Scratch draft chat shows folder basename even without registered project
    let state = await run('window.observe()')
    assert.equal(state.triggerText, 'scratch')
    assert.match(state.triggerTitle, /\/Users\/test\/\.alto\/scratch/)
    assert.equal(state.overflow, false)
    assert.ok(state.headerHeight <= 38, `Header height ${state.headerHeight} should stay compact`)
    assert.equal(state.actionsInsideHeader, true)

    // Open popover and switch draft chat to saved workspace
    await run("document.querySelector('.working-directory-trigger').click()")
    await until("!!document.querySelector('.working-directory-popover')")
    state = await run('window.observe()')
    assert.match(state.popoverText, /\/Users\/test\/\.alto\/scratch/)
    assert.match(state.popoverText, /Alto/)
    assert.match(state.popoverText, /sandbox/)

    await run("[...document.querySelectorAll('.working-directory-option')].find(b => b.textContent.includes('Alto')).click()")
    await until("!document.querySelector('.working-directory-popover')")
    state = await run('window.observe()')
    assert.equal(state.triggerText, 'alto')
    assert.ok(state.actions.some(a => a.kind === 'setWorkingDirectory' && a.dir === '/Users/test/development/alto'))

    // 2. Codex repo chat at normal (960px) and narrow (420px) width alongside workTargets
    await run("window.setScenario('codex-repo')")
    state = await run('window.observe()')
    assert.equal(state.triggerText, 'alto')
    assert.equal(state.overflow, false)
    assert.ok(state.headerHeight <= 38)
    assert.equal(state.actionsInsideHeader, true)

    win.setContentSize(420, 640)
    await new Promise(r => setTimeout(r, 60))
    state = await run('window.observe()')
    assert.equal(state.overflow, false, 'Narrow pane must not overflow horizontally')
    assert.ok(state.headerHeight <= 38, 'Narrow pane must not enlarge header')
    assert.equal(state.actionsInsideHeader, true, 'Pane actions must remain on screen at narrow width')

    // Switch Codex chat to recent folder via working-directory.set
    win.setContentSize(960, 640)
    await new Promise(r => setTimeout(r, 40))
    await run("document.querySelector('.working-directory-trigger').click()")
    await until("!!document.querySelector('.working-directory-popover')")
    await run("[...document.querySelectorAll('.working-directory-option')].find(b => b.textContent.includes('sandbox')).click()")
    await until("!document.querySelector('.working-directory-popover')")
    state = await run('window.observe()')
    assert.equal(state.triggerText, 'sandbox')
    assert.ok(state.actions.some(a => a.kind === 'call' && a.method === 'working-directory.set' && a.payload.path === '/Users/test/development/sandbox'))

    // 3. Active ACP chat shows Open beside + New here actions
    await run("window.setScenario('acp-active')")
    await run("document.querySelector('.working-directory-trigger').click()")
    await until("!!document.querySelector('.working-directory-popover')")
    state = await run('window.observe()')
    assert.match(state.popoverText, /Open beside/)
    assert.match(state.popoverText, /New here/)
    await run("[...document.querySelectorAll('.working-directory-option')].find(b => b.textContent.includes('Alto')).click()")
    await until("!document.querySelector('.working-directory-popover')")
    state = await run('window.observe()')
    assert.ok(state.actions.some(a => a.kind === 'call' && a.method === 'working-directory.open-pane' && a.payload.path === '/Users/test/development/alto'))

    // 4. Remote chat hides local working directory trigger
    await run("window.setScenario('remote')")
    state = await run('window.observe()')
    assert.equal(state.triggerText, null)

    // A right-hand split keeps all four pane actions even when it is narrower
    // than the media query for a compact window. Exercise the shared title bar.
    const headerStyles = await Promise.all(['workspace-appearance','chat-search','git-support','vertical-tabs-recent']
      .map(name => fs.readFile('program/plugins/' + name + '.css', 'utf8')))
    await run(`
      window.setScenario('codex-repo')
      const style=document.createElement('style')
      style.textContent=${JSON.stringify(headerStyles.join('\n'))}
      document.head.append(style)
      document.getElementById('root').className='workspace-layout-root workspace-view'
      document.querySelector('.work-target-branch').textContent='feature/very-long-branch-in-a-narrow-split'
      document.querySelector('.workspace-pane-actions').insertAdjacentHTML('beforebegin',
        '<div class="git-pane-control"><button class="git-pane-button git-pane-pr"><svg width="12"></svg><span>#12345</span></button></div>'+
        '<button class="alto-icon-button chat-search-trigger" aria-label="Find in chat"></button>')
      document.body.insertAdjacentHTML('beforeend','<nav class="rail-recents"></nav>')
      window.headerGeometry=(width,withPR)=>{
        const pane=document.querySelector('.workspace-chat-pane')
        pane.style.cssText='flex:none;width:'+width+'px'
        document.querySelector('.git-pane-control').style.display=withPR?'':'none'
        return [...document.querySelectorAll('.workspace-pane-header button, .rail-recents')]
          .filter(node=>node.getClientRects().length)
          .map(node=>{
            const box=node.getBoundingClientRect()
            return {name:node.className,left:box.left,right:box.right,width:box.width}
          }).sort((a,b)=>a.left-b.left)
      }
      void 0
    `)
    for (const width of [320,345,360,388,420,480]) {
      for (const withPR of [false,true]) {
        const buttons = await run(`headerGeometry(${width},${withPR})`)
        assert.ok(buttons[0].name.includes('workspace-pane-title'))
        assert.ok(buttons.every((button,index) => button.width >= 24 && button.right <= width
          && (index === 0 || button.left >= buttons[index-1].right - 0.5)),
        'Title, context and recent tabs all have separate targets at ' + width + 'px ' + JSON.stringify(buttons))
      }
    }

    console.log('Working directory browser checks passed')
  } finally {
    win.destroy()
    server.close()
  }
}

check().then(() => app.exit(0), error => {
  console.error(error)
  app.exit(1)
})
