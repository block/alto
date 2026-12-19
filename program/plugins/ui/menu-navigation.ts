import type { KeyboardEvent } from 'react'

/** Move focus without selecting an item. Native buttons handle Enter and Space. */
export function navigateButtonMenu(
  event: KeyboardEvent<HTMLElement>,
  trigger: HTMLElement | null | undefined,
  close: () => void,
): void {
  if (event.defaultPrevented || event.nativeEvent.isComposing) return
  if (event.key === 'Escape' || event.key === 'Tab') {
    if (event.key === 'Escape') event.preventDefault()
    event.stopPropagation()
    close()
    trigger?.focus({ preventScroll: true })
    return
  }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  event.preventDefault()
  event.stopPropagation()
  const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
  if (!items.length) return
  const index = items.indexOf(event.target as HTMLButtonElement)
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
    : (index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length
  items[next]?.focus()
}
