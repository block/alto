import { isRecord } from '../../../src/shared/protocol.js'

let lastTimestamp: { minute: number; offset: number; label: string } | undefined

// A stream can deliver hundreds of events with the same clock label. Reuse
// just that minute, checking the local offset in case the time zone changes.
export function activityTimestamp(date: Date): string {
  const minute = Math.floor(date.getTime() / 60_000)
  const offset = date.getTimezoneOffset()
  if (lastTimestamp?.minute === minute && lastTimestamp.offset === offset) return lastTimestamp.label
  const label = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  lastTimestamp = { minute, offset, label }
  return label
}

export function now(): string {
  return activityTimestamp(new Date())
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function pretty(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

export function recordAt(value: unknown, key: string): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined
  return isRecord(value[key]) ? value[key] : undefined
}
