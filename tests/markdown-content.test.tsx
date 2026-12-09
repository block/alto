import { Context } from 'cordis'
import { renderToStaticMarkup } from 'react-dom/server'
import remarkMath from 'remark-math'
import { expect, it } from 'vitest'
import { createMarkdownContentRenderer } from '../program/plugins/markdown-content.js'
import { MarkdownRendererRegistry } from '../program/plugins/markdown.client.js'

it('shares active code and math renderers with externally registered panes', async () => {
  const context = new Context()
  const markdown = new MarkdownRendererRegistry()
  const Content = createMarkdownContentRenderer(markdown)
  const fiber = await context.plugin((ctx) => {
    markdown.registerCodeBlock(ctx, {
      id: 'diagram',
      languages: ['diagram'],
      component: ({ code }) => <figure>{code}</figure>,
    })
    markdown.registerMath(ctx, {
      id: 'math',
      remarkPlugins: [remarkMath],
      component: ({ formula }) => <span data-formula={formula} />,
    })
  })
  const source = '**Shared** $x_1$\n\n```diagram\nA -> B\n```\n\n```text\nplain\n```'
  const render = () => renderToStaticMarkup(<Content source={source} className="external-markdown" label="External message" />)
  try {
    const html = render()
    expect(html).toContain('class="external-markdown"')
    expect(html).toContain('aria-label="External message"')
    expect(html).toContain('<strong>Shared</strong>')
    expect(html).toContain('data-formula="x_1"')
    expect(html).toContain('<figure>A -&gt; B</figure>')
    expect(html).toContain('<pre><code class="language-text">plain</code></pre>')

    await fiber.dispose()
    const withoutExtensions = render()
    expect(withoutExtensions).not.toContain('data-formula')
    expect(withoutExtensions).not.toContain('<figure>')
    expect(withoutExtensions).toContain('$x_1$')
    expect(withoutExtensions).toContain('language-diagram')
  } finally {
    await fiber.dispose()
    markdown.dispose()
  }
})

it('autolinks, renders, and cleans up custom-scheme Markdown link handlers', async () => {
  const context = new Context()
  const markdown = new MarkdownRendererRegistry()
  const Content = createMarkdownContentRenderer(markdown)
  const fiber = await context.plugin((ctx) => {
    markdown.registerLink(ctx, {
      id: 'acme-links',
      schemes: ['acme'],
      priority: 100,
      matches: (href) => /^acme:\/\/item\/[a-z0-9-]+$/iu.test(href),
      present: ({ href, text }) => {
        const id = href.slice('acme://item/'.length)
        const bare = !text || text.trim() === href
        return {
          ...(bare ? { label: `Item ${id}` } : {}),
          icon: <span data-acme-icon="true" />,
          className: 'smart-link-acme',
          preview: href,
        }
      },
    })
  })
  const source = [
    'See (acme://item/42).',
    'Explicit [custom title](acme://item/99) and invalid acme://bad/path.',
    'Code `acme://item/7` and prefix foo_acme://item/8 stay literal.',
    '',
    '```text',
    'acme://item/10',
    '```',
  ].join('\n')
  const render = (urlTransform?: (url: string, key: string) => string) => renderToStaticMarkup(
    <Content source={source} className="activity-markdown" {...(urlTransform ? { urlTransform } : {})} />,
  )

  try {
    const html = render()
    expect(html).toContain('href="acme://item/42"')
    expect(html).toContain('data-link-handler="acme-links"')
    expect(html).toContain('smart-link-acme')
    expect(html).toContain('data-acme-icon="true"')
    expect(html).toContain('<span>Item 42</span></a>).')
    expect(html).toContain('href="acme://item/99"')
    expect(html).toContain('<span>custom title</span>')
    expect(html).not.toContain('href="acme://bad/path"')
    expect(html).not.toContain('href="acme://item/7"')
    expect(html).not.toContain('href="acme://item/8"')
    expect(html).not.toContain('href="acme://item/10"')

    // Untrusted Markdown callers that strip non-HTTP schemes continue to strip custom links.
    const restricted = render((url) => (url.startsWith('https://') ? url : ''))
    expect(restricted).not.toContain('href="acme://item/42"')
    expect(restricted).not.toContain('data-link-handler="acme-links"')

    await fiber.dispose()
    const afterDispose = render()
    expect(afterDispose).not.toContain('href="acme://item/42"')
    expect(afterDispose).not.toContain('href="acme://item/99"')
    expect(afterDispose).not.toContain('data-link-handler="acme-links"')
    expect(afterDispose).toContain('See (acme://item/42).')
  } finally {
    await fiber.dispose()
    markdown.dispose()
  }
})
