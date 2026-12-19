const { app, BrowserWindow } = require('./background-electron.cjs')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')

// Exercise real Chromium hit testing, transform composition, and layout reads
// during an entrance. Finish transitions explicitly so these tests do not
// depend on a particular frame rate.
async function check() {
  await app.whenReady()
  const win = new BrowserWindow({
    width: 1000, height: 620, show: false,
    webPreferences: { offscreen: true, backgroundThrottling: false, sandbox: true },
  })
  const wc = win.webContents
  const run = source => wc.executeJavaScript(source)
  const command = (method, params) => wc.debugger.sendCommand(method, params)
  try {
    await win.loadURL('data:text/html,<!doctype html><html><body></body></html>')
    const css = ['ui/appearance-tokens', 'ui/default', 'ui/controls', 'ui/surfaces', 'workspace-layout',
      'workspace-tab-groups', 'vertical-tabs', 'workspace-tabs-appearance', 'orchestrator',
      'hotkeys', 'turn-progress', 'diff-viewer', 'interface-motion']
      .map(name => readFileSync('program/plugins/' + name + '.css', 'utf8')).join('\n')
    await wc.insertCSS(css)
    wc.debugger.attach('1.3')
    await run(`
      document.body.innerHTML = '<div class="composer" style="position:fixed;top:80px;left:40px;width:260px">' +
        '<button class="send-button"><svg width="16" height="16"></svg></button></div>' +
        '<div class="alto-toolbar-modes" style="position:fixed;top:240px;left:40px">' +
        '<button class="alto-segment"><svg width="14" height="14"></svg><span>Split</span></button></div>' +
        '<div class="workspace-tabs-with-groups" aria-orientation="vertical"><div class="workspace-tab-group-member"></div></div>' +
        '<button class="vertical-tab-rail-reveal alto-icon-button"></button><div class="agents-panel is-open"></div>'
      window.sample = selector => {
        const button = document.querySelector(selector)
        button.getAnimations({subtree: true}).forEach(animation => animation.finish())
        const { x, y, width, height } = button.getBoundingClientRect()
        const glyph = button.firstElementChild.getBoundingClientRect()
        return { box: [x, y, width, height], glyphY: glyph.y + glyph.height / 2, glyphWidth: glyph.width }
      }
      window.entrance = (name, edge) => {
        const el = document.createElement('div')
        el.className = name
        if (name.endsWith('menu')) el.setAttribute('role', 'menu')
        if (name === 'composer-model-picker') el.dataset.presentation = 'popover'
        el.style.cssText = 'position:fixed;right:8px;bottom:24px;width:240px;height:160px'
        document.body.append(el)
        const animations = el.getAnimations()
        animations.forEach(animation => { animation.pause(); animation.currentTime = 0 })
        const measure = () => edge ? el.getBoundingClientRect()[edge] : el.offsetHeight
        const start = measure()
        animations.forEach(animation => animation.finish())
        const end = measure()
        el.remove()
        return { moved: Math.abs(end - start) > 0.01, animated: animations.length > 0 }
      }
      void 0
    `)
    for (const level of ['subtle', 'expressive', 'off', 'reduced']) {
      const reduced = level === 'reduced'
      const animated = !reduced && level !== 'off'
      await command('Emulation.setEmulatedMedia', { features: [
        { name: 'prefers-reduced-motion', value: reduced ? 'reduce' : 'no-preference' },
      ] })
      await run('document.documentElement.dataset.altoMotion = ' + JSON.stringify(reduced ? 'expressive' : level))
      for (const [name, edge] of [
        ['workspace-tab-group-menu', 'width'], ['workspace-tab-action-menu', 'height'],
        ['history-entry-menu', 'width'], ['composer-model-picker', 'bottom'], ['git-pane-popover', 'width'],
        ['alto-dialog diff-review-overlay-panel', null],
      ]) {
        assert.deepEqual(await run(`entrance('${name}', ${JSON.stringify(edge)})`), { moved: false, animated }, level + ' ' + name)
      }
      if (level === 'off') {
        assert.equal(await run(`(async () => {
          const value = document.createElement('span')
          value.className = 'turn-progress-rolling-in'
          let ended = false
          value.onanimationend = () => { ended = true }
          document.body.append(value)
          const duration = getComputedStyle(value).animationDuration
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
          value.remove()
          return duration === '0s' && ended
        })()`), true, 'Off still notifies the progress pill to remove the previous value')
      }
      for (const selector of ['.workspace-tab-group-member', '.agents-panel']) {
        const transitions = await run(`getComputedStyle(document.querySelector('${selector}')).transitionDuration`)
        assert.equal(transitions.split(',').some(value => parseFloat(value) > 0.001), animated, level + ' ' + selector)
      }
      assert.equal(await run(`(() => {
        const reveal = document.querySelector('.vertical-tab-rail-reveal')
        reveal.style.opacity = '0.25'
        void reveal.offsetWidth
        reveal.style.opacity = '0.75'
        return getComputedStyle(reveal).opacity
      })()`), '0.75', level + ' follows swipe opacity directly')
      for (const selector of ['.send-button', '.alto-segment']) {
        const label = level + ' ' + selector
        const sample = () => run(`sample('${selector}')`)
        const idle = await sample()
        const [x, y, width, height] = idle.box
        const mouse = type => command('Input.dispatchMouseEvent', {
          type, x: x + width / 2, y: y + height / 2,
          button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1,
        })
        await mouse('mouseMoved')
        const hover = await sample()
        await mouse('mousePressed')
        const press = await sample()
        await mouse('mouseReleased')
        await command('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 })
        assert.deepEqual(hover.box, idle.box, label + ' stays still on hover')
        assert.deepEqual(press.box, idle.box, label + ' stays still on press')
        if (selector === '.send-button') assert.equal(hover.glyphY < idle.glyphY, animated, label + ' arrow lift')
        assert.equal(press.glyphWidth < idle.glyphWidth, animated, label + ' press feedback')
        assert.deepEqual(await sample(), idle, label + ' returns to rest')
      }
    }
    console.log('Interface motion browser checks passed')
  } finally {
    win.destroy()
  }
}
check().then(() => app.quit(), error => { console.error(error); app.exit(1) })
