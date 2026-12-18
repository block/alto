import type { DesktopStorageBridge } from '../shared/desktop.js'

export type StorageEventTarget = Pick<Window, 'addEventListener' | 'removeEventListener'>

export function readStorageSnapshot(storage: Storage): Record<string, string> {
  const entries: Record<string, string> = {}
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index)
    if (key === null) continue
    const value = storage.getItem(key)
    if (value !== null) entries[key] = value
  }
  return entries
}

function snapshotsEqual(
  left: Readonly<Record<string, string>>,
  right: Readonly<Record<string, string>>,
): boolean {
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  for (const key of leftKeys) {
    if (!Object.hasOwn(right, key) || left[key] !== right[key]) return false
  }
  return true
}

function reportPersistenceError(operation: string, error: unknown): void {
  console.error(`Could not persist desktop localStorage (${operation})`, error)
}

/**
 * Hydrates window.localStorage from Alto Desktop's disk-backed store before the
 * application mounts, then mirrors subsequent localStorage mutations back to
 * disk so settings survive port changes across desktop restarts.
 */
export async function installPersistentStorage(
  bridge: DesktopStorageBridge,
  storage: Storage,
  targetWindow?: StorageEventTarget,
): Promise<() => void> {
  const proto = Object.getPrototypeOf(storage) as Partial<Storage> | null
  const patchTarget = (
    proto
    && proto !== Object.prototype
    && typeof proto.setItem === 'function'
    && typeof proto.removeItem === 'function'
    && typeof proto.clear === 'function'
  )
    ? proto as Storage
    : storage

  const originalSetItem = patchTarget.setItem
  const originalRemoveItem = patchTarget.removeItem
  const originalClear = patchTarget.clear

  const persisted = await bridge.load()
  const existing = readStorageSnapshot(storage)
  const existingKeys = Object.keys(existing)

  if (existingKeys.length === 0) {
    for (const [key, value] of Object.entries(persisted)) {
      if (typeof value !== 'string') continue
      try {
        originalSetItem.call(storage, key, value)
      } catch (error) {
        reportPersistenceError('hydrate', error)
      }
    }
  } else {
    for (const [key, value] of Object.entries(persisted)) {
      if (typeof value !== 'string' || Object.hasOwn(existing, key)) continue
      try {
        originalSetItem.call(storage, key, value)
      } catch (error) {
        reportPersistenceError('hydrate', error)
      }
    }
    const merged = readStorageSnapshot(storage)
    if (!snapshotsEqual(merged, persisted)) {
      void bridge.sync(merged).catch((error: unknown) => reportPersistenceError('sync', error))
    }
  }

  patchTarget.setItem = function setItem(this: Storage, key: string, value: string): void {
    originalSetItem.call(this, key, value)
    if (this === storage) {
      void bridge.setItem(String(key), String(value)).catch((error: unknown) => (
        reportPersistenceError('setItem', error)
      ))
    }
  }

  patchTarget.removeItem = function removeItem(this: Storage, key: string): void {
    originalRemoveItem.call(this, key)
    if (this === storage) {
      void bridge.removeItem(String(key)).catch((error: unknown) => (
        reportPersistenceError('removeItem', error)
      ))
    }
  }

  patchTarget.clear = function clear(this: Storage): void {
    originalClear.call(this)
    if (this === storage) {
      void bridge.clear().catch((error: unknown) => (
        reportPersistenceError('clear', error)
      ))
    }
  }

  const handlePageHide = (): void => {
    void bridge.sync(readStorageSnapshot(storage)).catch((error: unknown) => (
      reportPersistenceError('pagehide', error)
    ))
  }
  targetWindow?.addEventListener('pagehide', handlePageHide)

  return () => {
    patchTarget.setItem = originalSetItem
    patchTarget.removeItem = originalRemoveItem
    patchTarget.clear = originalClear
    targetWindow?.removeEventListener('pagehide', handlePageHide)
  }
}
