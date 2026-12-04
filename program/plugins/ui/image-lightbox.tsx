import { ChevronLeft, ChevronRight, X, ZoomIn, ZoomOut } from 'lucide-react'
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { clientStyles, type ClientOverlays } from '../../../src/client/plugin-api.js'
import type { ChatImage } from '../../../src/shared/protocol.js'
import { uiStyles } from './appearance.js'

export interface ImageLightboxProps {
  images: readonly ChatImage[]
  index: number
  onIndexChange: (index: number) => void
  overlays?: ClientOverlays | undefined
  returnFocusTo?: HTMLElement | null | undefined
  onClose: () => void
}

export function zoomedImageDimensions(
  naturalWidth: number,
  naturalHeight: number,
  availableWidth: number,
  availableHeight: number,
): { width: number; height: number } | undefined {
  if (naturalWidth <= 0 || naturalHeight <= 0) return undefined
  if (naturalWidth > availableWidth || naturalHeight > availableHeight) {
    return { width: naturalWidth, height: naturalHeight }
  }
  return {
    width: Math.round(naturalWidth * 2),
    height: Math.round(naturalHeight * 2),
  }
}

export function ImageLightbox({
  images,
  index,
  onIndexChange,
  overlays,
  returnFocusTo,
  onClose,
}: ImageLightboxProps): ReactNode {
  const overlayId = `alto-image-lightbox-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
  const dialogRef = useRef<HTMLElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const imageRef = useRef<HTMLImageElement>(null)
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const returnFocusRef = useRef(returnFocusTo)
  returnFocusRef.current = returnFocusTo

  const activeIndex = Math.max(0, Math.min(index, images.length - 1))
  const image = images[activeIndex]
  const [zoomed, setZoomed] = useState(false)
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | undefined>(undefined)

  useEffect(() => {
    setZoomed(false)
    setNaturalSize(undefined)
  }, [activeIndex, image?.url])

  useLayoutEffect(() => {
    const img = imageRef.current
    if (img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      setNaturalSize({ width: img.naturalWidth, height: img.naturalHeight })
    }
  }, [image?.url])

  useLayoutEffect(() => {
    const previous = returnFocusRef.current ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    const panel = dialogRef.current
    overlays?.open(overlayId)
    const unsubscribe = overlays?.subscribe(() => {
      if (overlays.snapshot() !== overlayId) closeRef.current()
    })
    closeButtonRef.current?.focus({ preventScroll: true })
    return () => {
      unsubscribe?.()
      const restore = !overlays?.snapshot() || overlays.snapshot() === overlayId
      overlays?.close(overlayId)
      if (
        restore
        && previous
        && previous.isConnected
        && (document.activeElement === document.body || panel?.contains(document.activeElement))
      ) {
        previous.focus({ preventScroll: true })
      }
    }
  }, [overlayId, overlays])

  useLayoutEffect(() => {
    const stage = stageRef.current
    if (!stage || !zoomed) return
    stage.scrollLeft = Math.max(0, (stage.scrollWidth - stage.clientWidth) / 2)
    stage.scrollTop = Math.max(0, (stage.scrollHeight - stage.clientHeight) / 2)
  }, [zoomed, naturalSize])

  if (!image || typeof document === 'undefined') return null

  const label = image.name.trim() || 'Sent image'
  const multiple = images.length > 1
  const hasPrevious = activeIndex > 0
  const hasNext = activeIndex < images.length - 1

  const stage = stageRef.current
  const zoomedDimensions = zoomed && naturalSize
    ? zoomedImageDimensions(
        naturalSize.width,
        naturalSize.height,
        stage ? Math.max(1, stage.clientWidth - 24) : window.innerWidth,
        stage ? Math.max(1, stage.clientHeight - 24) : window.innerHeight,
      )
    : undefined
  const zoomedStyle: CSSProperties | undefined = zoomed
    ? zoomedDimensions
      ? { width: zoomedDimensions.width, height: zoomedDimensions.height }
      : { width: '150%' }
    : undefined

  return createPortal(
    <div
      className={`${clientStyles.overlayLayer} activity-image-lightbox-overlay`}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) closeRef.current()
      }}
    >
      <section
        ref={dialogRef}
        className={`${clientStyles.floatingPanel} ${uiStyles.dialog} activity-image-lightbox${zoomed ? ' is-zoomed' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        data-native-overlay={overlayId}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            closeRef.current()
            return
          }
          if (multiple && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
            const panning = zoomed
              && stageRef.current !== null
              && stageRef.current === document.activeElement
              && stageRef.current.scrollWidth > stageRef.current.clientWidth
            if (!panning) {
              event.preventDefault()
              if (event.key === 'ArrowLeft' && hasPrevious) onIndexChange(activeIndex - 1)
              else if (event.key === 'ArrowRight' && hasNext) onIndexChange(activeIndex + 1)
              return
            }
          }
          if (event.key === 'Tab' && !event.altKey && !event.ctrlKey && !event.metaKey) {
            const stops = [...event.currentTarget.querySelectorAll<HTMLElement>(
              'button:not(:disabled), [tabindex="0"]',
            )]
            const first = stops[0]
            const last = stops.at(-1)
            if (event.shiftKey && document.activeElement === first) {
              event.preventDefault()
              last?.focus()
            } else if (!event.shiftKey && document.activeElement === last) {
              event.preventDefault()
              first?.focus()
            }
          }
        }}
      >
        <header className="activity-image-lightbox-header">
          <span className="activity-image-lightbox-title" title={label}>{label}</span>
          <div className="activity-image-lightbox-controls">
            {multiple && (
              <>
                <button
                  className={clientStyles.iconButton}
                  type="button"
                  title="Previous image (Left arrow)"
                  aria-label="Previous image"
                  disabled={!hasPrevious}
                  onClick={() => { if (hasPrevious) onIndexChange(activeIndex - 1) }}
                >
                  <ChevronLeft size={16} />
                </button>
                <span className="activity-image-lightbox-count" aria-live="polite">
                  {activeIndex + 1} / {images.length}
                </span>
                <button
                  className={clientStyles.iconButton}
                  type="button"
                  title="Next image (Right arrow)"
                  aria-label="Next image"
                  disabled={!hasNext}
                  onClick={() => { if (hasNext) onIndexChange(activeIndex + 1) }}
                >
                  <ChevronRight size={16} />
                </button>
              </>
            )}
            <button
              className={clientStyles.iconButton}
              type="button"
              title={zoomed ? 'Fit image to window' : 'Zoom in'}
              aria-label={zoomed ? 'Fit image to window' : 'Zoom in'}
              aria-pressed={zoomed}
              onClick={() => setZoomed((value) => !value)}
            >
              {zoomed ? <ZoomOut size={16} /> : <ZoomIn size={16} />}
            </button>
            <button
              ref={closeButtonRef}
              className={clientStyles.iconButton}
              type="button"
              title="Close image (Esc)"
              aria-label="Close enlarged image"
              onClick={() => closeRef.current()}
            >
              <X size={16} />
            </button>
          </div>
        </header>
        <div
          ref={stageRef}
          className="activity-image-lightbox-stage"
          tabIndex={0}
          role="region"
          aria-label={zoomed ? `${label}, zoomed; scroll to pan` : label}
        >
          <img
            ref={imageRef}
            className="activity-image-lightbox-image"
            src={image.url}
            alt={label}
            style={zoomedStyle}
            onLoad={(event) => {
              const target = event.currentTarget
              if (target.naturalWidth > 0 && target.naturalHeight > 0) {
                setNaturalSize({ width: target.naturalWidth, height: target.naturalHeight })
              }
            }}
            onClick={() => setZoomed((value) => !value)}
          />
        </div>
      </section>
    </div>,
    document.querySelector('.shell-kernel') ?? document.body,
  )
}
