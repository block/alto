const { app, BrowserWindow } = require('./background-electron.cjs')
const { build } = require('esbuild')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')

async function check() {
  await app.whenReady()
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), sourcefile: 'hotkeys-check.tsx', loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client'
      import { flushSync } from 'react-dom'
      import { ClientUiRegistry } from './src/client/plugin-runtime'
      import hotkeys from './program/plugins/hotkeys.client'

      const ui = new ClientUiRegistry()
      const ctx = { clientUi: ui, fiber: { name: 'hotkeys' }, effect: fn => fn(), provide: (key, value) => ctx[key] = value }
      hotkeys(ctx, {})
      const service = ctx.clientHotkeys
      const action = service.registerAction(ctx, {
        id: 'example', label: 'Example', category: 'Panels', binding: { kind: 'leader', key: 'x' }, run() {},
      })
      const Root = ui.rootRenderers()[0].renderer
      const root = createRoot(document.getElementById('root'))
      flushSync(() => root.render(<><input id="composer" /><Root /></>))

      window.openKeys = () => {
        document.querySelector('#composer').focus()
        flushSync(() => service.open())
      }
      window.click = selector => flushSync(() => document.querySelector(selector).click())
      window.press = (key, shiftKey = false) => {
        const event = new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true })
        flushSync(() => document.activeElement.dispatchEvent(event))
        return event.defaultPrevented
      }
      window.binding = () => service.snapshot().actions.find(a => a.id === 'hotkeys.open').binding.key
      window.recording = () => service.snapshot().recordingActionId
      window.replace = () => ui.overlays.open('settings')
      window.dropAction = () => action.dispose()
      window.rowHeight = () => document.querySelector('.shortcut-row').getBoundingClientRect().height
    ` },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    loader: { '.css': 'text' }, define: { 'process.env.NODE_ENV': '"production"' },
  })
  const files = ['src/client/styles.css', 'program/plugins/ui/appearance-tokens.css', 'program/plugins/ui/controls.css']
  const css = (await Promise.all(files.map(file => fs.readFile(file, 'utf8')))).join('\n').replace(/@import[^;]+;/g, '')
  const win = new BrowserWindow({
    show: false, width: 360, height: 680,
    webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, backgroundThrottling: false, partition: 'hotkeys-check' },
  })
  const run = code => win.webContents.executeJavaScript(code)
  const change = () => run("click('.shortcut-row > button')")
  try {
    await win.loadURL('data:text/html,<!doctype html><div id="root" class="shell-kernel"></div>')
    win.webContents.debugger.attach('1.3')
    await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    await win.webContents.insertCSS(css)
    await run(bundle.outputFiles[0].text)
    await run('openKeys()')
    assert.equal(await run("document.activeElement.matches('.hotkeys-close')"), true)
    assert.equal(await run("press('Tab', true); document.activeElement.matches('.hotkeys-reset')"), true)
    assert.equal(await run("press('Tab'); document.activeElement.matches('.hotkeys-close')"), true)
    const height = await run('rowHeight()')
    await change()
    assert.equal(await run('rowHeight()'), height, 'recording should not move the row')
    assert.equal(await run('recording()'), 'hotkeys.open')
    await run("click('.hotkeys-close')")
    assert.equal(await run("document.activeElement.id"), 'composer')
    assert.equal(await run("press('q')"), false, 'typing after closing should reach the composer')
    assert.equal(await run('binding()'), '?')

    await run('openKeys()')
    for (const cancel of [
      "click('.shortcut-row > button')",
      "document.querySelector('.hotkeys-dialog select').focus()",
      "window.dispatchEvent(new Event('blur'))",
      "press('Escape')",
    ]) {
      await change()
      assert.equal(await run('recording()'), 'hotkeys.open')
      await run(cancel)
      assert.equal(await run('recording()'), undefined, cancel)
      assert.equal(await run('binding()'), '?')
    }
    await run("click('.shortcut-row:last-child > button')")
    assert.equal(await run('recording()'), 'example')
    await run('dropAction()')
    assert.equal(await run('recording()'), undefined)
    await change()
    assert.equal(await run("replace(); press('q')"), false, 'a replacement overlay stops recording immediately')
    assert.equal(await run('binding()'), '?')
    await run('openKeys()')
    await change()
    await run("document.querySelector('.hotkeys-backdrop').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))")
    assert.equal(await run("document.activeElement.id"), 'composer')
    assert.equal(await run('recording()'), undefined)

    await run('openKeys()')
    await change()
    assert.equal(await run("press('r')"), true)
    assert.equal(await run('binding()'), 'r')
    await run("press('Escape')")
    assert.equal(await run("document.activeElement.id"), 'composer')
    console.log('Hotkeys browser checks passed')
  } finally {
    win.destroy()
  }
}

check().then(() => app.quit()).catch(error => {
  console.error(error)
  app.exit(1)
})
