const { app, BrowserWindow } = require('./background-electron.cjs')
const { build } = require('esbuild')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
app.on('window-all-closed', () => {})

function svgDataUrl(width, height, fill, label) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="${fill}"/><text x="50%" y="50%" text-anchor="middle" dominant-baseline="middle" fill="#ffffff" font-size="48" font-family="sans-serif">${label}</text></svg>`
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}

async function check() {
  await app.whenReady()
  const wideUrl = svgDataUrl(1600, 900, '#2563eb', 'Wide Screenshot')
  const smallUrl = svgDataUrl(220, 180, '#16a34a', 'Small')
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      sourcefile: 'chat-image-lightbox.tsx',
      loader: 'tsx',
      contents: `
        import React from 'react'
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import { ActivityTimeline } from './program/plugins/ui/activity'
        import { OverlayStore } from './src/client/plugin-runtime'
        const overlays = new OverlayStore()
        window.overlays = overlays
        const items = [{
          id: 'user:1',
          kind: 'user',
          title: 'You',
          content: 'Checking these two screenshots',
          timestamp: 'now',
          images: [
            { name: 'wide-dashboard-screenshot.png', mediaType: 'image/svg+xml', url: ${JSON.stringify(wideUrl)} },
            { name: 'small-badge.png', mediaType: 'image/svg+xml', url: ${JSON.stringify(smallUrl)} },
          ],
        }]
        const root = createRoot(document.getElementById('root'))
        flushSync(() => root.render(<ActivityTimeline items={items} overlays={overlays} markdown={false} />))
        window.frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        window.teardown = () => flushSync(() => root.unmount())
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
    'program/plugins/ui/controls.css',
    'program/plugins/ui/surfaces.css',
    'program/plugins/theme.css',
    'program/plugins/ui/default.css',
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
      + 'body{margin:0;background:var(--canvas)}.shell-kernel{height:100vh}#root{max-width:720px;margin:40px auto;padding:0 16px}</style>'
      + '<div class="shell-kernel"><div id="root"></div></div>',
    ))
    await run(bundle.outputFiles[0].text)
    await until('document.querySelectorAll(".activity-image-trigger img").length === 2 && document.querySelector(".activity-image-trigger img").complete')

    const thumbMetrics = await run(`(() => {
      const btn = document.querySelector('.activity-image-trigger')
      const img = btn.querySelector('img')
      const rect = img.getBoundingClientRect()
      const cardRect = document.querySelector('.activity-user').getBoundingClientRect()
      return { width: rect.width, height: rect.height, cursor: getComputedStyle(btn).cursor, cardHeight: cardRect.height }
    })()`)
    assert.ok(thumbMetrics.width <= 241, JSON.stringify(thumbMetrics))
    assert.equal(thumbMetrics.cursor, 'zoom-in')

    // Click first sent image to enlarge it
    await run('document.querySelectorAll(".activity-image-trigger")[0].click()')
    await frames()
    await until('!!document.querySelector("[role=dialog] .activity-image-lightbox-image") && document.querySelector("[role=dialog] .activity-image-lightbox-image").complete')

    assert.equal(await run('document.activeElement.getAttribute("aria-label")'), 'Close enlarged image')
    assert.ok(await run('overlays.nativeViewsOccluded()'), 'Lightbox coordinates native view occlusion')
    assert.equal(
      await run('document.querySelector(".activity-user").getBoundingClientRect().height'),
      thumbMetrics.cardHeight,
      'Opening the lightbox preserves chat layout geometry',
    )

    // Verify enlarged layout at normal (1100px) and narrow (360px) widths
    for (const width of [1100, 360]) {
      win.setContentSize(width, 760)
      await frames()
      const metrics = await run(`(() => {
        const dialog = document.querySelector('[role=dialog]')
        const rect = dialog.getBoundingClientRect()
        const img = dialog.querySelector('.activity-image-lightbox-image').getBoundingClientRect()
        const close = dialog.querySelector('[aria-label="Close enlarged image"]').getBoundingClientRect()
        return {
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          imgWidth: img.width,
          imgHeight: img.height,
          closeRight: close.right,
          scrollWidth: document.documentElement.scrollWidth,
        }
      })()`)
      assert.ok(metrics.left >= 0 && metrics.right <= width + 1 && metrics.top >= 0 && metrics.bottom <= metrics.innerHeight + 1, JSON.stringify(metrics))
      assert.ok(metrics.closeRight <= width + 1 && metrics.scrollWidth <= width, JSON.stringify(metrics))
      if (width === 1100) {
        assert.ok(metrics.imgWidth > thumbMetrics.width * 2.5, 'Enlarged image is substantially larger than the inline thumbnail: ' + JSON.stringify(metrics))
      }
    }

    // Back to normal width and test click-to-zoom on oversized image
    win.setContentSize(1100, 760)
    await frames()
    await run('document.querySelector(".activity-image-lightbox-image").click()')
    await frames()
    const zoomed = await run(`(() => {
      const dialog = document.querySelector('[role=dialog]')
      const stage = dialog.querySelector('.activity-image-lightbox-stage')
      const img = dialog.querySelector('.activity-image-lightbox-image').getBoundingClientRect()
      return {
        isZoomed: dialog.classList.contains('is-zoomed'),
        imgWidth: img.width,
        canScroll: stage.scrollWidth > stage.clientWidth,
      }
    })()`)
    assert.equal(zoomed.isZoomed, true)
    assert.ok(zoomed.imgWidth >= 1590, JSON.stringify(zoomed))
    assert.equal(zoomed.canScroll, true)

    // Navigate to second image via Next button -> resets zoom and updates count
    await run('document.querySelector("[aria-label=\\"Next image\\"]").click()')
    await frames()
    assert.equal(await run('document.querySelector(".activity-image-lightbox-count").textContent.trim()'), '2 / 2')
    assert.equal(await run('document.querySelector(".activity-image-lightbox-title").textContent'), 'small-badge.png')
    assert.equal(await run('document.querySelector("[role=dialog]").classList.contains("is-zoomed")'), false)

    // Navigate back with ArrowLeft
    await run('document.querySelector("[role=dialog]").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }))')
    await frames()
    assert.equal(await run('document.querySelector(".activity-image-lightbox-count").textContent.trim()'), '1 / 2')

    // Tab focus trap keeps focus inside dialog
    await run('document.querySelector(".activity-image-lightbox-stage").focus(); document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }))')
    assert.equal(await run('document.querySelector("[role=dialog]").contains(document.activeElement)'), true)

    // Escape closes and restores focus to clicked thumbnail
    await run('document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))')
    await frames()
    assert.equal(await run('!!document.querySelector("[role=dialog]")'), false)
    assert.equal(await run('overlays.snapshot()'), undefined)
    assert.equal(await run('document.activeElement.getAttribute("aria-label")'), 'Enlarge wide-dashboard-screenshot.png')

    // Backdrop click closes the lightbox
    await run('document.querySelectorAll(".activity-image-trigger")[1].click()')
    await frames()
    assert.equal(await run('!!document.querySelector("[role=dialog]")'), true)
    await run('document.querySelector(".activity-image-lightbox-overlay").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))')
    await frames()
    assert.equal(await run('!!document.querySelector("[role=dialog]")'), false)

    // Another overlay taking over dismisses the lightbox
    await run('document.querySelectorAll(".activity-image-trigger")[0].click()')
    await frames()
    await run('overlays.open("settings")')
    await frames()
    assert.equal(await run('!!document.querySelector("[role=dialog]")'), false)
    assert.equal(await run('overlays.snapshot()'), 'settings')
    await run('overlays.closeAll()')

    // Dark theme sanity check + teardown cleanup
    await run('document.documentElement.dataset.altoTheme = "dark"; document.querySelectorAll(".activity-image-trigger")[0].click()')
    await frames()
    assert.equal(await run('getComputedStyle(document.querySelector(".activity-image-lightbox-stage")).colorScheme'), 'dark')
    await run('teardown()')
    await frames()
    assert.equal(await run('!!document.querySelector("[role=dialog]")'), false)
    assert.equal(await run('overlays.snapshot()'), undefined)

    console.log('Chat image lightbox browser checks passed at 1100 and 360 pixels')
  } finally {
    win.destroy()
  }
}

check().then(() => app.quit()).catch((error) => {
  console.error(error)
  app.exit(1)
})
