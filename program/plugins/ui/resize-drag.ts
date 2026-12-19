interface ResizeDrag {
  handle: HTMLElement
  pointer: Pick<PointerEvent, 'pointerId' | 'clientX' | 'clientY'>
  axis: 'clientX' | 'clientY'
  initial: number
  rendered: number
  resizeBy: (start: number, delta: number) => number
  preview: (value: number) => void
  finish: (value: number, flushed: boolean) => void
}

/** Preview one value per frame. Only a release of the original pointer commits a change. */
export function trackResizeDrag({ handle, pointer, axis, initial, rendered, resizeBy, preview, finish }: ResizeDrag): () => void {
  const { pointerId } = pointer
  const origin = pointer[axis]
  const drag = new AbortController()
  const options = { signal: drag.signal }
  let frame: number | undefined
  // An interrupted animation can be partway to the saved size. Freeze its
  // visible position for dragging, but keep the saved size on click or cancel.
  let value = rendered
  const valueAt = (event: PointerEvent): number => {
    const delta = event[axis] - origin
    if (!delta) return event.type === 'pointerup' ? initial : rendered
    return resizeBy(rendered, delta)
  }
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
  if (rendered !== initial) preview(rendered)
  handle.addEventListener('pointermove', move, options)
  handle.addEventListener('pointerup', stop, options)
  handle.addEventListener('pointercancel', stop, options)
  handle.addEventListener('lostpointercapture', stop, options)
  window.addEventListener('blur', cancel, options)
  return cancel
}
