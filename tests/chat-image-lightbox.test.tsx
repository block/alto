import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ActivityTimeline, type ActivityItem } from '../program/plugins/ui/activity.js'
import { zoomedImageDimensions } from '../program/plugins/ui/image-lightbox.js'

describe('chat image lightbox', () => {
  it('renders sent images as accessible buttons that can enlarge them', () => {
    const items: ActivityItem[] = [{
      id: 'user:1',
      kind: 'user',
      title: 'You',
      content: 'Look at this screenshot',
      timestamp: 'now',
      images: [
        { name: 'layout.png', mediaType: 'image/png', url: 'data:image/png;base64,AA==' },
        { name: '   ', mediaType: 'image/png', url: 'data:image/png;base64,BB==' },
      ],
    }]

    const html = renderToStaticMarkup(<ActivityTimeline items={items} markdown={false} />)

    expect(html).toContain('class="activity-image-trigger"')
    expect(html).toContain('aria-label="Enlarge layout.png"')
    expect(html).toContain('aria-label="Enlarge Sent image"')
  })

  it('chooses actual pixels for oversized images and 2x for small images when zooming', () => {
    expect(zoomedImageDimensions(1600, 900, 1000, 600)).toEqual({ width: 1600, height: 900 })
    expect(zoomedImageDimensions(220, 180, 1000, 600)).toEqual({ width: 440, height: 360 })
    expect(zoomedImageDimensions(0, 100, 1000, 600)).toBeUndefined()
  })
})
