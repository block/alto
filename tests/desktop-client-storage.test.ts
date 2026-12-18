import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DesktopClientStorage } from '../src/desktop/client-storage.js'
import { installPersistentStorage, type StorageEventTarget } from '../src/client/persistent-storage.js'

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>()

  get length(): number {
    return this.values.size
  }

  clear(): void {
    this.values.clear()
  }

  getItem(key: string): string | null {
    return this.values.get(String(key)) ?? null
  }

  key(index: number): string | null {
    return [...this.values.keys()][index] ?? null
  }

  removeItem(key: string): void {
    this.values.delete(String(key))
  }

  setItem(key: string, value: string): void {
    this.values.set(String(key), String(value))
  }
}

function fakeWindow(): { target: StorageEventTarget; emit(type: string): void } {
  const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>()
  return {
    target: {
      addEventListener(type: string, listener: EventListenerOrEventListenerObject | null) {
        if (!listener) return
        const group = listeners.get(type) ?? new Set()
        group.add(listener)
        listeners.set(type, group)
      },
      removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null) {
        if (!listener) return
        listeners.get(type)?.delete(listener)
      },
    } as StorageEventTarget,
    emit(type: string) {
      for (const listener of listeners.get(type) ?? []) {
        if (typeof listener === 'function') listener(new Event(type))
        else listener.handleEvent(new Event(type))
      }
    },
  }
}

const tempDirs: string[] = []

async function makeStoragePath(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), 'alto-client-storage-'))
  tempDirs.push(directory)
  return path.join(directory, '.codex-cordis', 'client-storage.json')
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

describe('DesktopClientStorage', () => {
  it('persists entries across fresh store instances and removes deleted keys', async () => {
    const filePath = await makeStoragePath()
    const first = new DesktopClientStorage(filePath, { flushDelayMs: 10 })

    expect(await first.load()).toEqual({})
    await first.setItem('alto.theme.v1', '{"mode":"dark"}')
    await first.setItem('codex-cordis.sidebar-pinned', 'true')
    await first.flush()

    const info = await stat(filePath)
    expect(info.mode & 0o777).toBe(0o600)

    const second = new DesktopClientStorage(filePath, { flushDelayMs: 10 })
    expect(await second.load()).toEqual({
      'alto.theme.v1': '{"mode":"dark"}',
      'codex-cordis.sidebar-pinned': 'true',
    })

    await second.removeItem('codex-cordis.sidebar-pinned')
    await second.flush()

    const third = new DesktopClientStorage(filePath, { flushDelayMs: 10 })
    expect(await third.load()).toEqual({
      'alto.theme.v1': '{"mode":"dark"}',
    })

    await third.clear()
    await third.flush()

    const fourth = new DesktopClientStorage(filePath, { flushDelayMs: 10 })
    expect(await fourth.load()).toEqual({})
  })

  it('recovers gracefully from corrupt or non-string JSON on disk', async () => {
    const filePath = await makeStoragePath()
    const initial = new DesktopClientStorage(filePath, { flushDelayMs: 0 })
    await initial.setItem('seed', '1')
    await initial.flush()

    const warn = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await writeFile(filePath, '{not valid json', 'utf8')
      const corrupt = new DesktopClientStorage(filePath, { flushDelayMs: 0 })
      expect(await corrupt.load()).toEqual({})

      await writeFile(filePath, JSON.stringify({
        version: 1,
        entries: {
          valid: 'ok',
          invalidNumber: 42,
          invalidObject: { nested: true },
        },
      }), 'utf8')
      const filtered = new DesktopClientStorage(filePath, { flushDelayMs: 0 })
      expect(await filtered.load()).toEqual({ valid: 'ok' })
    } finally {
      warn.mockRestore()
    }
  })

  it('loads existing disk entries before applying a write on a fresh instance', async () => {
    const filePath = await makeStoragePath()
    const first = new DesktopClientStorage(filePath, { flushDelayMs: 0 })
    await first.setItem('alto.theme.v1', '{"accent":"#7c3aed"}')
    await first.flush()

    const second = new DesktopClientStorage(filePath, { flushDelayMs: 0 })
    await second.setItem('alto.chat-notifications', '{"enabled":true}')
    await second.flush()

    const raw = JSON.parse(await readFile(filePath, 'utf8')) as {
      version: number
      entries: Record<string, string>
    }
    expect(raw.version).toBe(1)
    expect(raw.entries).toEqual({
      'alto.theme.v1': '{"accent":"#7c3aed"}',
      'alto.chat-notifications': '{"enabled":true}',
    })
  })
})

describe('installPersistentStorage', () => {
  it('hydrates an empty origin storage across restarts and isolates other Storage instances', async () => {
    const filePath = await makeStoragePath()
    const backend = new DesktopClientStorage(filePath, { flushDelayMs: 0 })
    await backend.setItem('alto.theme.v1', '{"mode":"system","accent":"#7c3aed"}')
    await backend.setItem('codex-cordis.sidebar-pinned', 'true')
    await backend.flush()

    const localStorage = new MemoryStorage()
    const sessionStorage = new MemoryStorage()
    const win = fakeWindow()

    const dispose = await installPersistentStorage(backend, localStorage, win.target)
    try {
      expect(localStorage.getItem('alto.theme.v1')).toBe('{"mode":"system","accent":"#7c3aed"}')
      expect(localStorage.getItem('codex-cordis.sidebar-pinned')).toBe('true')

      localStorage.setItem('alto.chat-notifications', '{"enabled":true}')
      sessionStorage.setItem('ephemeral-only', 'ignore-me')
      localStorage.removeItem('codex-cordis.sidebar-pinned')
      await backend.flush()

      const reloaded = new DesktopClientStorage(filePath, { flushDelayMs: 0 })
      expect(await reloaded.load()).toEqual({
        'alto.theme.v1': '{"mode":"system","accent":"#7c3aed"}',
        'alto.chat-notifications': '{"enabled":true}',
      })
    } finally {
      dispose()
    }

    localStorage.setItem('after-dispose', '1')
    await backend.flush()
    const afterDispose = new DesktopClientStorage(filePath, { flushDelayMs: 0 })
    expect(await afterDispose.load()).not.toHaveProperty('after-dispose')
  })

  it('seeds disk storage from pre-existing localStorage values on first upgrade and syncs on pagehide', async () => {
    const filePath = await makeStoragePath()
    const backend = new DesktopClientStorage(filePath, { flushDelayMs: 0 })
    const localStorage = new MemoryStorage()
    localStorage.setItem('alto.theme.v1', '{"mode":"dark"}')
    const win = fakeWindow()

    const dispose = await installPersistentStorage(backend, localStorage, win.target)
    try {
      await backend.flush()
      expect(await new DesktopClientStorage(filePath, { flushDelayMs: 0 }).load()).toEqual({
        'alto.theme.v1': '{"mode":"dark"}',
      })

      localStorage.clear()
      win.emit('pagehide')
      await backend.flush()
      expect(await new DesktopClientStorage(filePath, { flushDelayMs: 0 }).load()).toEqual({})
    } finally {
      dispose()
    }
  })
})
