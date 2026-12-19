interface ResizeDrag {
  handle: HTMLElement
  pointerId: number
  initial: number
  valueAt: (pointer: PointerEvent) => number
  preview: (value: number) => void
  finish: (value: number, flushed: boolean) => void
}

/** Preview one value per frame. Only a release of the original pointer commits a change. */
export function trackResizeDrag({ handle, pointerId, initial, valueAt, preview, finish }: ResizeDrag): () => void {
  const drag = new AbortController()
  const options = { signal: drag.signal }
  let frame: number | undefined
  let value = initial
  const move = (pointer: PointerEvent): void => {
    if (pointer.pointerId !== pointerId) return
    const next = valueAt(pointer)
    if (next === value) return
    value = next
    frame ??= requestAnimationFrame(() => {
      frame = undefined
      preview(value)
    })
  }
  const stop = (pointer?: PointerEvent): void => {
    if (drag.signal.aborted || (pointer && pointer.pointerId !== pointerId)) return
    drag.abort()
    if (frame !== undefined) cancelAnimationFrame(frame)
    if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId)
    const final = pointer?.type === 'pointerup' ? valueAt(pointer) : initial
    const flushed = frame !== undefined || final !== value
    if (flushed) preview(final)
    finish(final, flushed)
  }
  const cancel = (): void => stop()
  handle.setPointerCapture(pointerId)
  handle.addEventListener('pointermove', move, options)
  handle.addEventListener('pointerup', stop, options)
  handle.addEventListener('pointercancel', stop, options)
  handle.addEventListener('lostpointercapture', stop, options)
  window.addEventListener('blur', cancel, options)
  return cancel
}
