import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentSessionService } from '../program/plugins/agent-session.client.js'
import { initialAgentConfig } from '../program/plugins/agent-model-options.js'
import { agentChatStateKey, type AgentChat, type AgentChatCatalog } from '../program/plugins/agent-chats-api.js'
import type { ClientSessionService, ClientSessionSnapshot } from '../program/plugins/session-api.js'
import type { ClientHostService } from '../src/client/plugin-api.js'
import type { HarnessSnapshot, JsonValue } from '../src/shared/protocol.js'
import type { AgentConfigOption } from '../src/server/services/agent-registry.js'

const id = 'acp-11111111-1111-1111-1111-111111111111'
const chat: AgentChat = { summary: { id, providerId: 'pi', providerSessionId: 'pi-session', cwd: '/tmp/project',
  title: 'Pi chat', preview: '', createdAt: 1, updatedAt: 1 }, permissionMode: 'ask', turn: 'idle', activities: [], requests: [] }
const draft = { text: 'Hello', images: [], attachments: [], skills: [] }

function deferredReply() {
  let resolve!: (value: JsonValue) => void
  let reject!: (error: Error) => void
  const promise = new Promise<JsonValue>((accept, fail) => { resolve = accept; reject = fail })
  return { promise, resolve, reject }
}

function fixture() {
  const listeners = new Set<() => void>()
  const extensions: Record<string, JsonValue> = { 'agent-chats': { providers: [{ id: 'pi', label: 'Pi', capabilities: { images: true } }, { id: 'claude', label: 'Claude', capabilities: { images: true, steering: true } }], threads: [chat.summary as unknown as JsonValue] } }
  const harness = { codex: { status: 'failed', models: [] }, extensions, pendingRequests: [] } as unknown as HarnessSnapshot
  const snapshot = { revision: 0, connected: true, harness, session: { workspace: '/tmp/project', permissionMode: 'ask' },
    turn: { tag: 'idle' }, agentStatus: { state: 'idle', label: 'Ready' }, activities: [],
    hasEarlierActivities: false, loadingEarlierActivities: false, history: { tag: 'ready', entries: [] },
    threads: [], projects: [], skills: [] } as ClientSessionSnapshot
  const native = { subscribe: () => () => {}, snapshot: () => snapshot, send: vi.fn(), openThread: vi.fn(),
    newThread: vi.fn(), setPermissionMode: vi.fn(), refreshHistory: vi.fn() } as unknown as ClientSessionService
  const call = vi.fn(async (method: string, payload?: unknown): Promise<JsonValue> => {
    if (method === 'agent-chats.send') {
      // Like the server, publish the running chat as state and acknowledge.
      const { id: sent, messageId } = payload as { id: string; messageId?: string }
      extensions[agentChatStateKey(sent)] = { ...structuredClone(chat), summary: { ...chat.summary, id: sent }, turn: 'running',
        activities: [{ id: messageId ?? 'user', kind: 'user', title: 'You', content: 'Hello', timestamp: '' }] } as unknown as JsonValue
      listeners.forEach((listener) => listener())
      return { ok: true }
    }
    if (method === 'agent-chats.create' || method === 'agent-chats.open') {
      const providerId = (payload as { providerId?: string })?.providerId ?? 'pi'
      return { ...structuredClone(chat), summary: { ...chat.summary, providerId, id: providerId === 'pi' ? id : 'acp-22222222-2222-2222-2222-222222222222' } } as unknown as JsonValue
    }
    return { ok: true }
  })
  let connectionEpoch = 1
  const host = { call, snapshot: () => ({ connected: snapshot.connected, connectionEpoch, snapshot: harness }), subscribe: (listener: () => void) => {
    listeners.add(listener); return () => listeners.delete(listener)
  } } as unknown as ClientHostService
  const session = new AgentSessionService(native, host)
  const update = (epoch = connectionEpoch) => { connectionEpoch = epoch; listeners.forEach((listener) => listener()) }
  return { session, native, host, call, extensions, update }
}

describe('saved ACP transcript restoration', () => {
  const revisionMismatch = 'browser program revision unknown is incompatible with server revision 4'
  const saved: AgentChat = { ...structuredClone(chat), summary: { ...chat.summary, providerId: 'claude', title: 'Saved Claude chat' }, activities: [
    { id: 'saved-user', kind: 'user', title: 'You', content: 'Saved question', timestamp: '' },
    { id: 'saved-answer', kind: 'agent', title: 'Assistant', content: 'Saved answer', status: 'completed', timestamp: '' },
  ] }

  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('keeps the draft editable and blocks submission under the prior chat’s permissions during a cold open', async () => {
    const f = fixture()
    const next = { ...saved, summary: { ...saved.summary, id: 'acp-22222222-2222-2222-2222-222222222222', cwd: '/tmp/other' } }
    const response = deferredReply()
    try {
      await f.session.openThread(chat.summary)
      f.session.setPermissionMode('full')
      f.native.snapshot().session.permissionMode = 'full'
      f.call.mockImplementationOnce(() => response.promise)
      const opening = f.session.openThread(next.summary)
      const repeated = f.session.openThread(next.summary)
      expect(f.session.snapshot()).toMatchObject({ connected: false, canAcceptDirectInput: true,
        session: { workspace: '/tmp/other', permissionMode: 'ask' } })
      await expect(f.session.send(draft)).rejects.toThrow('connect')
      f.extensions[agentChatStateKey(next.summary.id)] = next as unknown as JsonValue
      f.update()
      expect(f.session.snapshot()).toMatchObject({ connected: true, session: { permissionMode: 'ask' }, activities: next.activities })
      f.session.setPermissionMode('auto')
      response.resolve({ summary: next.summary, permissionMode: 'ask' } as unknown as JsonValue)
      await Promise.all([opening, repeated])
      await f.session.openThread(next.summary)
      expect(f.session.snapshot().session.permissionMode).toBe('auto')
      expect(f.call.mock.calls.map(([method]) => method)).toEqual(['agent-chats.open', 'agent-chats.open'])
    } finally { f.session.dispose() }
  })

  it.each([true, false])('waits for a fresh snapshot after a dropped open (published chat present: %s)', async (published) => {
    const f = fixture()
    const dropped = deferredReply()
    f.extensions[agentChatStateKey(id)] = saved as unknown as JsonValue
    f.call.mockImplementationOnce(() => dropped.promise).mockResolvedValueOnce(saved as unknown as JsonValue)
    try {
      const opening = f.session.openThread(saved.summary)
      dropped.reject(new Error('connection lost before the harness replied'))
      f.native.snapshot().connected = false
      f.update()
      await opening
      if (!published) delete f.extensions[agentChatStateKey(id)]
      f.native.snapshot().connected = true
      f.update()
      expect(f.session.snapshot()).toMatchObject({ connected: false, activities: saved.activities })
      expect(f.call).toHaveBeenCalledTimes(1)
      f.update(2)
      await vi.advanceTimersByTimeAsync(0)
      expect(f.session.snapshot()).toMatchObject({ connected: true, activities: saved.activities })
      expect(f.call).toHaveBeenCalledTimes(published ? 1 : 2)
      expect(vi.getTimerCount()).toBe(0)
    } finally { f.session.dispose() }
  })

  it('keeps the saved transcript visible while a remote connection replays partial history', async () => {
    const f = fixture()
    const publish = (replaying: boolean, activities: AgentChat['activities']) => {
      f.extensions[agentChatStateKey(id)] = { ...saved, activities, remote: { state: 'connected', replaying } } as unknown as JsonValue
      f.update()
    }
    try {
      publish(false, saved.activities)
      await f.session.openThread(saved.summary)
      for (const partial of [[], saved.activities.slice(0, 1)]) {
        publish(true, partial)
        expect(f.session.snapshot().activities).toBe(saved.activities)
      }
      const complete = [...saved.activities, { ...saved.activities[1]!, id: 'another-answer' }]
      publish(false, complete)
      expect(f.session.snapshot().activities).toBe(complete)
    } finally { f.session.dispose() }
  })

  it('retries cold-start revision gates and hydrates saved messages from delayed extension state', async () => {
    const f = fixture()
    f.session.dispose()
    f.extensions['agent-chats'] = { providers: [{ id: 'claude', label: 'Claude', capabilities: {} }], threads: [saved.summary] } as unknown as JsonValue
    f.call.mockRejectedValueOnce(new Error(revisionMismatch))
      .mockRejectedValueOnce(new Error('browser program revision 3 is incompatible with server revision 4'))
      .mockResolvedValue({ summary: saved.summary, permissionMode: 'ask' } as unknown as JsonValue)
    const persist = vi.fn()
    const session = new AgentSessionService(f.native, f.host, { restoreThreadId: id, persist })
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(f.call).toHaveBeenCalledExactlyOnceWith('agent-chats.open', { id })
      await vi.advanceTimersByTimeAsync(99)
      expect(f.call).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(f.call).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(199)
      expect(f.call).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(f.call).toHaveBeenCalledTimes(3)
      expect(persist).toHaveBeenCalledExactlyOnceWith(id)
      expect(session.snapshot()).toMatchObject({ threadId: id, providerId: 'claude', activities: [] })

      f.extensions[agentChatStateKey(id)] = saved as unknown as JsonValue
      f.update()
      expect(session.snapshot().activities).toEqual(saved.activities)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(f.call.mock.calls).toEqual(Array.from({ length: 3 }, () => ['agent-chats.open', { id }]))
      expect(vi.getTimerCount()).toBe(0)
      expect(f.native.openThread).not.toHaveBeenCalled()
      expect(f.native.send).not.toHaveBeenCalled()
    } finally { session.dispose() }
  })

  it('uses the same retry path to republish a transcript after server reconnect', async () => {
    const f = fixture()
    f.extensions[agentChatStateKey(id)] = saved as unknown as JsonValue
    f.call.mockResolvedValue({ summary: saved.summary, permissionMode: 'ask' } as unknown as JsonValue)
    try {
      await f.session.openThread(saved.summary)
      expect(f.session.snapshot().activities).toEqual(saved.activities)
      delete f.extensions[agentChatStateKey(id)]
      f.call.mockRejectedValueOnce(new Error(revisionMismatch))
      f.update()
      await vi.advanceTimersByTimeAsync(0)
      expect(f.call).toHaveBeenCalledTimes(2)
      expect(f.session.snapshot().activities).toEqual(saved.activities)
      await vi.advanceTimersByTimeAsync(100)
      expect(f.call).toHaveBeenCalledTimes(3)
      expect(f.session.snapshot().activities).toEqual(saved.activities)
      f.extensions[agentChatStateKey(id)] = saved as unknown as JsonValue
      f.update()
      expect(f.session.snapshot().activities).toEqual(saved.activities)
      expect(f.native.send).not.toHaveBeenCalled()
    } finally { f.session.dispose() }
  })

  it('leaves room for controls while many ACP panes reconnect and skips panes closed in the meantime', async () => {
    const f = fixture()
    const sessions = Array.from({ length: 48 }, () => new AgentSessionService(f.native, f.host))
    const release = deferredReply()
    let active = 0
    let peak = 0
    f.call.mockImplementation(async (_method, payload) => {
      const id = (payload as { id: string }).id
      if (active >= 32) throw new Error('too many in-flight browser commands')
      active++
      peak = Math.max(peak, active)
      await release.promise
      active--
      return { ...saved, summary: { ...saved.summary, id } } as unknown as JsonValue
    })
    try {
      const opening = sessions.map(session => session.openThread({ ...saved.summary, id: `acp-${crypto.randomUUID()}` }))
      sessions.at(-1)!.dispose()
      release.resolve(null)
      await Promise.all(opening)
      expect(peak).toBeLessThan(32)
      expect(f.call).toHaveBeenCalledTimes(sessions.length - 1)
      expect(sessions.slice(0, -1).every(session => session.snapshot().activities === saved.activities)).toBe(true)
    } finally { sessions.forEach(session => session.dispose()); f.session.dispose() }
  })

  it('recovers when other commands briefly occupy all harness slots during a saved chat open', async () => {
    const f = fixture()
    f.call.mockRejectedValueOnce(new Error('too many in-flight browser commands')).mockResolvedValueOnce(saved as unknown as JsonValue)
    try {
      const opening = f.session.openThread(saved.summary)
      await vi.advanceTimersByTimeAsync(100)
      await opening
      expect(f.session.snapshot().activities).toEqual(saved.activities)
      expect(f.call).toHaveBeenCalledTimes(2)
    } finally { f.session.dispose() }
  })

  it.each(['Agent chat was not found', 'Authentication required', 'the harness is not connected'])(
    'shows permanent open failures without retrying: %s', async (message) => {
      const f = fixture()
      f.call.mockRejectedValue(new Error(message))
      try {
        await f.session.openThread(saved.summary)
        expect(f.session.snapshot().activities).toEqual([expect.objectContaining({
          kind: 'status', title: 'Agent error', content: message, status: 'failed',
        })])
        f.update()
        await vi.advanceTimersByTimeAsync(60_000)
        expect(f.call).toHaveBeenCalledExactlyOnceWith('agent-chats.open', { id })
        expect(vi.getTimerCount()).toBe(0)
      } finally { f.session.dispose() }
    },
  )

  it('stops retrying revision gates after a bounded delay and shows the failure', async () => {
    const f = fixture()
    f.call.mockRejectedValue(new Error(revisionMismatch))
    try {
      const opening = f.session.openThread(saved.summary)
      await vi.advanceTimersByTimeAsync(9_499)
      expect(f.call).toHaveBeenCalledTimes(7)
      expect(f.session.snapshot().activities).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      await opening
      expect(f.call).toHaveBeenCalledTimes(8)
      expect(f.session.snapshot().activities).toEqual([expect.objectContaining({ title: 'Agent error', content: revisionMismatch })])
      f.update()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(f.call).toHaveBeenCalledTimes(8)
      expect(vi.getTimerCount()).toBe(0)
    } finally { f.session.dispose() }
  })

  it.each(['new chat', 'provider selection', 'disposal'] as const)('cancels pending retry timers on %s', async (action) => {
    const f = fixture()
    f.call.mockRejectedValue(new Error(revisionMismatch))
    const changed = vi.fn()
    f.session.subscribe(changed)
    try {
      const opening = f.session.openThread(chat.summary)
      await vi.advanceTimersByTimeAsync(0)
      expect(vi.getTimerCount()).toBe(1)
      if (action === 'new chat') f.session.newThread()
      else if (action === 'provider selection') f.session.setProvider('claude')
      else f.session.dispose()
      const state = f.session.snapshot()
      const changes = changed.mock.calls.length
      expect(vi.getTimerCount()).toBe(0)
      await opening
      await vi.advanceTimersByTimeAsync(30_000)
      expect(f.call).toHaveBeenCalledExactlyOnceWith('agent-chats.open', { id })
      expect(f.session.snapshot()).toBe(state)
      expect(changed).toHaveBeenCalledTimes(changes)
      expect(state.activities).toEqual([])
      if (action !== 'disposal') expect(state.threadId).toBeUndefined()
    } finally { f.session.dispose() }
  })

  it('ignores an older open response after another chat is selected', async () => {
    const f = fixture()
    let release!: (value: JsonValue) => void
    const second = { ...structuredClone(saved), summary: { ...saved.summary, id: 'acp-22222222-2222-2222-2222-222222222222' } }
    f.call.mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
      .mockResolvedValueOnce(second as unknown as JsonValue)
    try {
      const firstOpening = f.session.openThread(saved.summary)
      await f.session.openThread(second.summary)
      const selected = f.session.snapshot()
      release(saved as unknown as JsonValue)
      await firstOpening
      expect(f.session.snapshot()).toBe(selected)
      expect(f.session.snapshot()).toMatchObject({ threadId: second.summary.id, activities: saved.activities })
      expect(vi.getTimerCount()).toBe(0)
    } finally { f.session.dispose() }
  })
})

describe('local ACP draft selections', () => {
  it('shares model discovery across pickers and ignores a late result from the previous workspace', async () => {
    const f = fixture()
    const stale = deferredReply()
    const models = (id: string) => ({ configOptions: [{ id: 'model', category: 'model', name: 'Model',
      currentValue: id, options: [{ value: id, name: id }] }] })
    f.extensions['agent-chats'] = { providers: [{ id: 'pi', label: 'Pi', protocol: 'acp', capabilities: {} }], threads: [] }
    f.update()
    f.session.setProvider('pi')
    f.call.mockImplementationOnce(() => stale.promise).mockResolvedValueOnce(models('new'))
    try {
      const old = Promise.all([f.session.loadModels(), f.session.loadModels()])
      expect(f.call).toHaveBeenCalledExactlyOnceWith('model-defaults.discover', { providerId: 'pi', cwd: '/tmp/project' })
      f.native.snapshot().session.workspace = '/tmp/other'
      f.update()
      await f.session.loadModels()
      stale.resolve(models('old'))
      await old
      expect(f.session.snapshot().session.model).toBe('new')
      expect(f.call).toHaveBeenCalledTimes(2)
    } finally { f.session.dispose() }
  })

  function localDraft() {
    const f = fixture()
    const config: AgentConfigOption[] = [
      { id: 'model', name: 'Model', category: 'model', currentValue: 'cached', options: [
        { value: 'default', name: 'Agent default' }, { value: 'cached', name: 'Cached model' },
        { value: 'chosen', name: 'Chosen model' }, { value: 'cli-default', name: 'CLI default model' },
      ] },
      { id: 'effort', name: 'Reasoning', category: 'thought_level', currentValue: 'xhigh',
        options: ['low', 'medium', 'xhigh'].map(value => ({ value, name: value })) },
    ]
    const created = { ...structuredClone(chat), configOptions: structuredClone(config) }
    created.configOptions[0]!.currentValue = 'cli-default'
    created.configOptions[1]!.currentValue = 'low'
    f.extensions['agent-chats'] = { providers: [{ id: 'pi', label: 'Pi', capabilities: {},
      configOptions: config as unknown as JsonValue }], threads: [] }
    f.call.mockImplementation(async (method, payload) => {
      if (method === 'agent-chats.configure') {
        const { configId, value } = payload as { configId: string; value: string }
        created.configOptions.find(option => option.id === configId)!.currentValue = value
        return { configOptions: structuredClone(created.configOptions) } as unknown as JsonValue
      }
      return structuredClone(created) as unknown as JsonValue
    })
    f.update()
    f.session.setProvider('pi')
    return { ...f, created }
  }

  it('applies untouched displayed model and reasoning before the first prompt', async () => {
    const f = localDraft()
    try {
      expect(f.session.snapshot().session).toMatchObject({ model: 'cached', effort: 'xhigh' })
      expect(f.call).not.toHaveBeenCalled()
      await f.session.send(draft)
      expect(f.call.mock.calls.map(([method]) => method)).toEqual([
        'agent-chats.create', 'agent-chats.configure', 'agent-chats.configure', 'agent-chats.send',
      ])
      expect(f.call.mock.calls[1]).toEqual(['agent-chats.configure', { id, configId: 'model', value: 'cached' }])
      expect(f.call.mock.calls[2]).toEqual(['agent-chats.configure', { id, configId: 'effort', value: 'xhigh' }])
    } finally { f.session.dispose() }
  })

  it('applies explicit choices instead of the cached displayed values', async () => {
    const f = localDraft()
    try {
      f.session.setModel('chosen')
      f.session.setEffort('medium')
      await f.session.send(draft)
      expect(f.call.mock.calls[1]).toEqual(['agent-chats.configure', { id, configId: 'model', value: 'chosen' }])
      expect(f.call.mock.calls[2]).toEqual(['agent-chats.configure', { id, configId: 'effort', value: 'medium' }])
      expect(f.session.snapshot().session).toMatchObject({ model: 'chosen', effort: 'medium' })
    } finally { f.session.dispose() }
  })

  it('leaves CLI model and reasoning unchanged when Agent default is chosen', async () => {
    const f = localDraft()
    try {
      f.session.setModel('default')
      await f.session.send(draft)
      expect(f.call.mock.calls.map(([method]) => method)).toEqual(['agent-chats.create', 'agent-chats.send'])
      expect(f.session.snapshot().session).toMatchObject({ model: 'cli-default', effort: 'low' })
    } finally { f.session.dispose() }
  })

  it('does not silently send with a CLI default when the displayed model is unavailable', async () => {
    const f = localDraft()
    f.created.configOptions[0]!.options = [{ value: 'cli-default', name: 'CLI default model' }]
    try {
      await expect(f.session.send(draft)).rejects.toThrow('Model "Cached model" is unavailable')
      expect(f.call.mock.calls.map(([method]) => method)).toEqual(['agent-chats.create'])
    } finally { f.session.dispose() }
  })
})

describe('managed agent draft selections', () => {
  function managedDraft() {
    const f = fixture()
    const config: AgentConfigOption[] = [
      { id: 'reasoning', name: 'Reasoning', category: 'thought_level', currentValue: 'low',
        options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
      { id: 'model', name: 'Model', category: 'model', currentValue: 'fast',
        options: [{ value: 'fast', name: 'Fast' }, { value: 'balanced', name: 'Balanced' }] },
      { id: 'worker', name: 'Agent', category: 'agent', currentValue: 'first', options: [
        { value: 'first', name: 'First worker' }, { value: 'second', name: 'Second worker' }, { value: 'high', name: 'High worker' },
      ] },
    ]
    const created = { ...structuredClone(chat), summary: { ...chat.summary, providerId: 'managed' }, configOptions: structuredClone(config) }
    created.configOptions[0]!.options = [{ value: 'low', name: 'Low' }]
    created.configOptions[1]!.options = [{ value: 'fast', name: 'Fast' }]
    f.extensions['agent-chats'] = { providers: [{ id: 'managed', label: 'Managed agent', capabilities: {},
      configOptions: config as unknown as JsonValue }], threads: [] }
    f.call.mockImplementation(async (method, payload) => {
      if (method === 'agent-chats.configure') {
        const { configId, value } = payload as { configId: string; value: string }
        const option = created.configOptions.find((option) => option.id === configId)!
        if (!option.options.some((candidate) => candidate.value === value)) throw new Error('Choice is not available yet')
        option.currentValue = value
        if (configId === 'worker') created.configOptions[1]!.options = structuredClone(config[1]!.options)
        if (configId === 'model') created.configOptions[0]!.options = structuredClone(config[0]!.options)
        return { configOptions: structuredClone(created.configOptions) } as unknown as JsonValue
      }
      return structuredClone(created) as unknown as JsonValue
    })
    f.update()
    f.session.setProvider('managed')
    return { ...f, created, config }
  }

  it('keeps an explicit current-agent choice when saved defaults arrive later', () => {
    const f = fixture()
    try {
      f.session.setProvider('codex')
      f.extensions['model-defaults'] = { providerId: 'pi', choices: {} }
      f.update()
      expect(f.session.snapshot().providerId).toBe('codex')
      expect(f.call).not.toHaveBeenCalled()
    } finally { f.session.dispose() }
  })

  it('publishes named agents before provider selection without projecting model and permission controls', () => {
    const f = managedDraft()
    try {
      f.session.setProvider('codex')
      const providers = f.session.snapshot().providers!
      expect(providers.find((provider) => provider.id === 'managed')?.configOptions).toEqual([f.config[2]])
      const catalog = f.extensions['agent-chats'] as unknown as AgentChatCatalog
      const publish = (configOptions: AgentConfigOption[]): void => {
        f.extensions['agent-chats'] = { ...catalog, providers: catalog.providers.map((provider) => ({ ...provider, configOptions })) } as unknown as JsonValue
        f.update()
      }
      publish(f.config.map((option) => option.category === 'model' ? { ...option, currentValue: 'balanced' } : option))
      expect(f.session.snapshot().providers).toBe(providers)
      publish(f.config.map((option) => option.category === 'agent'
        ? { ...option, options: option.options.map((choice) => choice.value === 'second' ? { ...choice, name: 'Renamed worker' } : choice) } : option))
      expect(f.session.snapshot().providers).not.toBe(providers)
      expect(f.session.snapshot().providers?.find((provider) => provider.id === 'managed')?.configOptions?.[0]?.options)
        .toContainEqual({ value: 'second', name: 'Renamed worker' })
      expect(f.session.snapshot().providerId).toBe('codex')
      expect(f.call).not.toHaveBeenCalled()
    } finally { f.session.dispose() }
  })

  it('publishes provider availability while keeping picker metadata stable across model-only changes', () => {
    const f = managedDraft()
    try {
      f.session.setProvider('codex')
      const catalog = f.extensions['agent-chats'] as unknown as AgentChatCatalog
      const publish = (status: 'stopped' | 'failed' | 'ready', error: string | undefined, configOptions: AgentConfigOption[]): void => {
        f.extensions['agent-chats'] = { ...catalog, providers: catalog.providers.map((provider) => ({ ...provider, status,
          ...(error === undefined ? {} : { error }), configOptions })) } as unknown as JsonValue
        f.update()
      }
      publish('stopped', 'Sign in in Settings first.', [])
      expect(f.session.snapshot().providers?.find((provider) => provider.id === 'managed')).toEqual({
        id: 'managed', label: 'Managed agent', status: 'stopped', error: 'Sign in in Settings first.',
      })
      const unavailable = f.session.snapshot().providers
      publish('stopped', 'Sign in in Settings first.', [f.config[1]!])
      expect(f.session.snapshot().providers).toBe(unavailable)
      publish('failed', 'Agent is unavailable.', [])
      expect(f.session.snapshot().providers?.find((provider) => provider.id === 'managed')).toMatchObject({
        status: 'failed', error: 'Agent is unavailable.',
      })
      publish('ready', undefined, f.config)
      const ready = f.session.snapshot().providers
      expect(ready?.find((provider) => provider.id === 'managed')).toMatchObject({ status: 'ready', configOptions: [f.config[2]] })
      expect(ready?.find((provider) => provider.id === 'managed')).not.toHaveProperty('error')
      publish('ready', undefined, f.config.map((option) => option.category === 'model' ? { ...option, currentValue: 'balanced' } : option))
      expect(f.session.snapshot().providers).toBe(ready)
      expect(f.call).not.toHaveBeenCalled()
    } finally { f.session.dispose() }
  })

  it('selects the provider and named agent atomically before configuring its first prompt', async () => {
    const f = managedDraft()
    try {
      f.session.setProvider('codex')
      const selected: Array<{ providerId: string | undefined; agent: string | undefined }> = []
      const unsubscribe = f.session.subscribe(() => selected.push({ providerId: f.session.snapshot().providerId,
        agent: f.session.snapshot().agentConfig?.find((option) => option.category === 'agent')?.currentValue }))
      f.session.setProvider('managed', { configId: 'worker', value: 'second' })
      unsubscribe()
      expect(selected).toEqual([{ providerId: 'managed', agent: 'second' }])
      expect(f.session.snapshot().threadId).toBeUndefined()
      expect(f.call).not.toHaveBeenCalled()
      f.session.setModel('balanced')
      f.session.setEffort('high')
      await f.session.send(draft)
      expect(f.call.mock.calls.map(([method]) => method)).toEqual([
        'agent-chats.create', 'agent-chats.configure', 'agent-chats.configure', 'agent-chats.configure', 'agent-chats.send',
      ])
      expect(f.call.mock.calls.slice(1, 4)).toEqual([
        ['agent-chats.configure', { id, configId: 'worker', value: 'second' }],
        ['agent-chats.configure', { id, configId: 'model', value: 'balanced' }],
        ['agent-chats.configure', { id, configId: 'reasoning', value: 'high' }],
      ])
    } finally { f.session.dispose() }
  })

  it('preserves the model and reasoning when choosing another named agent on the same provider', () => {
    const f = managedDraft()
    try {
      f.session.setModel('balanced')
      f.session.setEffort('high')
      const initial = f.session.snapshot()
      f.session.setProvider('managed', { configId: 'worker', value: 'first' })
      expect(f.session.snapshot()).toBe(initial)
      f.session.setProvider('managed', { configId: 'worker', value: 'second' })
      expect(f.session.snapshot().session).toMatchObject({ model: 'balanced', effort: 'high' })
      expect(f.session.snapshot().agentConfig?.find((option) => option.category === 'agent')?.currentValue).toBe('second')
      const selected = f.session.snapshot()
      f.session.setProvider('managed', { configId: 'worker', value: 'second' })
      f.session.setProvider('managed')
      expect(f.session.snapshot()).toBe(selected)
      expect(f.call).not.toHaveBeenCalled()
    } finally { f.session.dispose() }
  })

  it('keeps named-agent choices when remote Codex projects its native model catalog', async () => {
    const f = managedDraft()
    try {
      f.session.setProvider('codex')
      f.native.snapshot().harness!.codex.models = [{ id: 'balanced', displayName: 'Balanced', isDefault: true,
        defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] }]
      const catalog = f.extensions['agent-chats'] as unknown as AgentChatCatalog
      f.extensions['agent-chats'] = { ...catalog, providers: catalog.providers.map((provider) => ({ ...provider, agentId: 'codex' })) } as unknown as JsonValue
      f.update()
      f.session.setProvider('managed', { configId: 'worker', value: 'second' })
      expect(f.session.snapshot().agentConfig?.find((option) => option.category === 'agent')?.currentValue).toBe('second')
      expect(f.session.snapshot().session).toMatchObject({ model: 'balanced', effort: 'high' })
      expect(f.call).not.toHaveBeenCalled()
      await f.session.send(draft)
      expect(f.call.mock.calls.slice(1, 4)).toEqual([
        ['agent-chats.configure', { id, configId: 'worker', value: 'second' }],
        ['agent-chats.configure', { id, configId: 'model', value: 'balanced' }],
        ['agent-chats.configure', { id, configId: 'reasoning', value: 'high' }],
      ])
    } finally { f.session.dispose() }
  })

  it.each([
    { providerId: 'managed', configId: 'worker', value: 'removed' },
    { providerId: 'managed', configId: 'model', value: 'balanced' },
    { providerId: 'managed', configId: 'missing', value: 'second' },
    { providerId: 'claude', configId: 'worker', value: 'second' },
    { providerId: 'missing', configId: 'worker', value: 'second' },
  ])('leaves the current selection unchanged when a picker choice is invalid: $providerId/$configId/$value', ({ providerId, configId, value }) => {
    const f = managedDraft()
    try {
      f.session.setModel('balanced')
      f.session.setEffort('high')
      const previous = f.session.snapshot()
      expect(() => f.session.setProvider(providerId, { configId, value })).toThrow('no longer available')
      expect(f.session.snapshot()).toBe(previous)
      expect(f.call).not.toHaveBeenCalled()
    } finally { f.session.dispose() }
  })

  it('configures an existing pristine binding without creating another session', async () => {
    const f = managedDraft()
    try {
      await f.session.ensureThread()
      f.call.mockClear()
      const selection = f.session.setProvider('managed', { configId: 'worker', value: 'second' })
      expect(selection).toBeInstanceOf(Promise)
      await selection
      expect(f.call).toHaveBeenCalledExactlyOnceWith('agent-chats.configure', { id, configId: 'worker', value: 'second' })
      expect(f.session.snapshot().threadId).toBe(id)
    } finally { f.session.dispose() }
  })

  it.each(['creating', 'sending'])('reports a retryable error for a different named agent while the chat is %s', async (phase) => {
    const f = managedDraft()
    let acknowledge!: (value: JsonValue) => void
    const original = f.call.getMockImplementation()!
    f.call.mockImplementation((method, payload) => method === 'agent-chats.create'
      ? new Promise((resolve) => { acknowledge = resolve }) : original(method, payload))
    const starting = phase === 'creating' ? f.session.ensureThread() : f.session.send(draft)
    try {
      const previous = f.session.snapshot()
      expect(() => f.session.setProvider('managed', { configId: 'worker', value: 'second' })).toThrow('Wait for this chat to finish starting')
      expect(f.session.snapshot()).toBe(previous)
      expect(() => f.session.setProvider('managed', { configId: 'worker', value: 'first' })).not.toThrow()
      expect(f.call).toHaveBeenCalledExactlyOnceWith('agent-chats.create', { providerId: 'managed', cwd: '/tmp/project', permissionMode: 'ask' })
    } finally {
      acknowledge(structuredClone(f.created) as unknown as JsonValue)
      await starting
      f.session.dispose()
    }
  })

  it('keeps established chats bound to their agent while allowing the current choice to be reselected', async () => {
    const f = managedDraft()
    try {
      await f.session.ensureThread()
      f.extensions[agentChatStateKey(id)] = { ...f.created, activities: [{ id: 'saved-user', kind: 'user', title: 'You', content: 'Saved prompt' }] } as unknown as JsonValue
      f.update()
      f.call.mockClear()
      const previous = f.session.snapshot()
      expect(() => f.session.setProvider('managed', { configId: 'worker', value: 'second' })).toThrow('Start a new chat')
      expect(() => f.session.setProvider('managed', { configId: 'worker', value: 'first' })).not.toThrow()
      expect(f.session.snapshot()).toBe(previous)
      expect(f.call).not.toHaveBeenCalled()
    } finally { f.session.dispose() }
  })

  it('preserves a draft agent choice without treating reasoning defaults as agent choices', () => {
    const f = managedDraft()
    try {
      f.extensions['model-defaults'] = { providerId: 'managed', choices: { managed: { effort: 'high' } } }
      f.update()
      const selectedAgent = (): AgentConfigOption | undefined => f.session.snapshot().agentConfig?.find((option) => option.category === 'agent')
      expect(selectedAgent()?.currentValue).toBe('first')
      expect(f.session.snapshot().session.effort).toBe('high')
      f.session.setAgentConfig('worker', 'second')
      expect(selectedAgent()?.currentValue).toBe('second')
      f.extensions['model-defaults'] = { providerId: 'managed', choices: { managed: { effort: 'low' } } }
      f.update()
      expect(selectedAgent()?.currentValue).toBe('second')
      expect(f.session.snapshot().session.effort).toBe('low')
      expect(f.session.snapshot().threadId).toBeUndefined()
      expect(f.call).not.toHaveBeenCalled()
    } finally { f.session.dispose() }
  })

  it('waits for the agent choice before configuring model and reasoning and sending the first prompt', async () => {
    const f = managedDraft()
    let acknowledge!: () => void
    const acknowledged = new Promise<void>((resolve) => { acknowledge = resolve })
    const configure = f.call.getMockImplementation()!
    f.call.mockImplementation(async (method, payload) => {
      if (method === 'agent-chats.configure' && (payload as { configId: string }).configId === 'worker') await acknowledged
      return configure(method, payload)
    })
    try {
      f.session.setAgentConfig('worker', 'second')
      f.session.setModel('balanced')
      f.session.setEffort('high')
      const sending = f.session.send(draft)
      void sending.catch(() => {})
      await vi.waitFor(() => expect(f.call).toHaveBeenCalledTimes(2))
      expect(f.call.mock.calls).toEqual([
        ['agent-chats.create', { providerId: 'managed', cwd: '/tmp/project', permissionMode: 'ask' }],
        ['agent-chats.configure', { id, configId: 'worker', value: 'second' }],
      ])
      acknowledge()
      await sending
      expect(f.call.mock.calls.slice(2, 4)).toEqual([
        ['agent-chats.configure', { id, configId: 'model', value: 'balanced' }],
        ['agent-chats.configure', { id, configId: 'reasoning', value: 'high' }],
      ])
      expect(f.call.mock.calls.map(([method]) => method)).toEqual([
        'agent-chats.create', 'agent-chats.configure', 'agent-chats.configure', 'agent-chats.configure', 'agent-chats.send',
      ])
      expect(f.session.snapshot().agentConfig?.find((option) => option.category === 'agent')?.currentValue).toBe('second')
      expect(f.session.snapshot().session).toMatchObject({ model: 'balanced', effort: 'high' })
    } finally { acknowledge(); f.session.dispose() }
  })

  it.each(['unavailable', 'rejected'])('keeps model writes and the prompt unsent when the agent choice is %s', async (failure) => {
    const f = managedDraft()
    try {
      f.session.setAgentConfig('worker', 'second')
      f.session.setModel('balanced')
      f.session.setEffort('high')
      if (failure === 'unavailable') f.created.configOptions.find((option) => option.category === 'agent')!.options = [{ value: 'first', name: 'First worker' }]
      else {
        const configure = f.call.getMockImplementation()!
        f.call.mockImplementation(async (method, payload) => {
          if (method === 'agent-chats.configure' && (payload as { configId: string }).configId === 'worker') throw new Error('Agent access denied')
          return configure(method, payload)
        })
      }
      await expect(f.session.send(draft)).rejects.toThrow(failure === 'unavailable'
        ? 'Agent "Second worker" is unavailable' : 'Agent access denied')
      expect(f.call.mock.calls.map(([method]) => method)).toEqual(failure === 'unavailable'
        ? ['agent-chats.create'] : ['agent-chats.create', 'agent-chats.configure'])
      if (failure === 'rejected') expect(f.call.mock.calls[1]).toEqual(['agent-chats.configure', { id, configId: 'worker', value: 'second' }])
      expect(f.session.snapshot().turn.tag).toBe('idle')
    } finally { f.session.dispose() }
  })
})

describe('provider-aware browser sessions', () => {
  it('offers local workspace skills to ACP chats and forwards the selected skill', async () => {
    const f = fixture()
    const skill = { name: 'canvas', description: 'Build a Canvas page.', path: '/tmp/project/.agents/skills/canvas/SKILL.md', scope: 'repo' as const }
    f.native.snapshot().skills = [skill]
    try {
      f.session.setProvider('claude')
      expect(f.session.snapshot().skills).toEqual([skill])
      await f.session.send({ ...draft, skills: [skill] })
      expect(f.call).toHaveBeenCalledWith('agent-chats.send', expect.objectContaining({
        input: expect.arrayContaining([{ type: 'text', text: `Use the canvas skill at ${skill.path}.` }]),
      }))
      f.native.snapshot().session.workspace = '/tmp/different-project'
      f.update()
      expect(f.session.snapshot().skills).toEqual([])
    } finally { f.session.dispose() }
  })

  it('keeps the first remote prompt and startup state visible until the journal accepts it', async () => {
    const f = fixture()
    f.extensions['agent-chats'] = { providers: [{ id: 'cloud', label: 'Claude', remoteLocation: 'Cloud', capabilities: {} }], threads: [] }
    f.update()
    let created!: (value: JsonValue) => void
    let sent!: (value: JsonValue) => void
    f.call.mockImplementation(async (method) => {
      if (method === 'agent-chats.create') return new Promise((resolve) => { created = resolve })
      if (method === 'agent-chats.send') return new Promise((resolve) => { sent = resolve })
      return {}
    })
    const remoteChat = { ...structuredClone(chat), summary: { ...chat.summary, providerId: 'cloud' }, remote: { state: 'connected' as const } }
    try {
      f.session.setProvider('cloud')
      const pending = f.session.send(draft)
      const initial = f.session.snapshot()
      expect(initial.remoteStarting).toBe(true)
      expect(initial.activities).toHaveLength(1)
      expect(initial.activities[0]).toMatchObject({ kind: 'user', content: 'Hello' })
      created(remoteChat as unknown as JsonValue)
      await vi.waitFor(() => expect(sent).toBeTypeOf('function'))
      expect(f.session.snapshot()).toMatchObject({ threadId: id, remoteStarting: true, activities: initial.activities })

      f.extensions[`agent-chats.${id}`] = { ...remoteChat, turn: 'sending' } as unknown as JsonValue
      f.update()
      expect(f.session.snapshot().activities).toEqual(initial.activities)
      const accepted = { ...remoteChat, turn: 'running', activities: [
        { id: 'user:recorded-input', turnId: 'remote-turn', kind: 'user', title: 'You', content: 'Hello', timestamp: 'later' },
      ] }
      f.extensions[`agent-chats.${id}`] = accepted as unknown as JsonValue
      f.update()
      expect(f.session.snapshot().remoteStarting).toBeFalsy()
      expect(f.session.snapshot().activities).toHaveLength(1)
      expect(f.session.snapshot().activities[0]).toMatchObject({ ...initial.activities[0], turnId: 'remote-turn' })
      sent(accepted as unknown as JsonValue)
      await pending
      expect(f.session.snapshot().activities[0]?.id).toBe(initial.activities[0]?.id)
      f.extensions[`agent-chats.${id}`] = { ...accepted, activities: [...accepted.activities,
        { ...accepted.activities[0], id: 'user:second-input', turnId: 'second-turn' },
      ] } as unknown as JsonValue
      f.update()
      expect(f.session.snapshot().activities.map((item) => item.id)).toEqual([initial.activities[0]?.id, 'user:second-input'])
    } finally { f.session.dispose() }
  })

  it('clears an unaccepted remote prompt after failure so retry does not duplicate it', async () => {
    const f = fixture()
    f.extensions['agent-chats'] = { providers: [{ id: 'cloud', label: 'Claude', remoteLocation: 'Cloud', capabilities: {} }], threads: [] }
    f.update()
    f.session.setProvider('cloud')
    f.call.mockRejectedValueOnce(new Error('Could not start workstation'))
    try {
      await expect(f.session.send(draft)).rejects.toThrow('Could not start workstation')
      expect(f.session.snapshot().remoteStarting).toBeFalsy()
      expect(f.session.snapshot().activities.some((item) => item.kind === 'user')).toBe(false)
      await f.session.send(draft)
      expect(f.session.snapshot().activities.filter((item) => item.kind === 'user')).toHaveLength(1)
      f.session.newThread()
      expect(f.session.snapshot().activities).toEqual([])
      expect(f.session.snapshot().remoteStarting).toBeFalsy()
    } finally { f.session.dispose() }
  })

  function codexDefaultsFixture() {
    const f = fixture()
    f.native.snapshot().harness!.codex.models = [
      { id: 'first', displayName: 'First', isDefault: true, defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
      { id: 'second', displayName: 'Second', defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'xhigh' }] },
    ]
    f.native.snapshot().harness!.codex.defaults = { model: 'first', effort: 'low', permissionMode: 'ask' }
    f.extensions['session.defaults'] = { model: 'second', effort: 'xhigh', permissionMode: 'full' }
    const configOptions: AgentConfigOption[] = [
      { id: 'model', name: 'Model', category: 'model', currentValue: 'first', options: [{ value: 'first', name: 'First' }, { value: 'second', name: 'Second' }] },
      { id: 'effort', name: 'Reasoning', category: 'thought_level', currentValue: 'low', options: [{ value: 'low', name: 'Low' }, { value: 'xhigh', name: 'Extra high' }] },
    ]
    f.extensions['agent-chats'] = { providers: [{ id: 'cloud-codex', agentId: 'codex', label: 'Codex', capabilities: {}, configOptions: configOptions as unknown as JsonValue }], threads: [] }
    const created = { ...structuredClone(chat), summary: { ...chat.summary, providerId: 'cloud-codex' }, configOptions: structuredClone(configOptions) }
    f.call.mockImplementation(async (method, payload) => {
      if (method === 'agent-chats.configure') {
        const { configId, value } = payload as { configId: string; value: string }
        created.configOptions.find((option) => option.id === configId)!.currentValue = value
        return { configOptions: structuredClone(created.configOptions) } as unknown as JsonValue
      }
      return structuredClone(created) as unknown as JsonValue
    })
    f.update()
    f.session.setProvider('cloud-codex')
    return { ...f, created }
  }

  it('applies Alto defaults before the first remote Codex prompt without requiring picker changes', async () => {
    const f = codexDefaultsFixture()
    try {
      expect(f.session.snapshot().session).toMatchObject({ model: 'second', effort: 'xhigh' })
      expect(f.call).not.toHaveBeenCalled()
      await f.session.send(draft)
      expect(f.call.mock.calls.map(([method]) => method)).toEqual([
        'agent-chats.create', 'agent-chats.configure', 'agent-chats.configure', 'agent-chats.send',
      ])
      expect(f.call.mock.calls[1]).toEqual(['agent-chats.configure', { id, configId: 'model', value: 'second' }])
      expect(f.call.mock.calls[2]).toEqual(['agent-chats.configure', { id, configId: 'effort', value: 'xhigh' }])
      f.extensions['session.defaults'] = { model: 'first', effort: 'low', permissionMode: 'ask' }
      f.update()
      expect(f.session.snapshot().session).toMatchObject({ model: 'second', effort: 'xhigh' })
    } finally { f.session.dispose() }
  })

  it('updates inherited defaults in a draft while preserving explicit choices', () => {
    const f = codexDefaultsFixture()
    try {
      delete f.extensions['session.defaults']
      f.update()
      expect(f.session.snapshot().session).toMatchObject({ model: 'first', effort: 'low' })
      f.extensions['session.defaults'] = { model: 'second', effort: 'xhigh', permissionMode: 'full' }
      f.update()
      expect(f.session.snapshot().session).toMatchObject({ model: 'second', effort: 'xhigh' })
      f.session.setModel('second')
      f.session.setEffort('low')
      f.extensions['session.defaults'] = { model: 'first', effort: 'xhigh', permissionMode: 'full' }
      f.update()
      expect(f.session.snapshot().session).toMatchObject({ model: 'second', effort: 'low' })
      expect(f.call).not.toHaveBeenCalled()
    } finally { f.session.dispose() }
  })

  it('uses the selected model default when Alto\'s reasoning default is unsupported', () => {
    const f = codexDefaultsFixture()
    try {
      f.session.setModel('first')
      expect(f.session.snapshot().session).toMatchObject({ model: 'first', effort: 'low' })
      expect(f.session.snapshot().models?.[0]?.supportedReasoningEfforts).toEqual([{ reasoningEffort: 'low', description: 'low' }])
    } finally { f.session.dispose() }
  })

  const modelConfig: AgentConfigOption[] = [{ id: 'model', name: 'Model', category: 'model', currentValue: 'default',
    options: [{ value: 'default', name: 'Agent default' }, { value: 'opus', name: 'Opus' }, { value: 'sonnet', name: 'Sonnet' }] },
  { id: 'effort', name: 'Reasoning', category: 'thought_level', currentValue: 'medium',
    options: [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] }]

  function draftFixture() {
    const f = fixture()
    f.extensions['agent-chats'] = { providers: [{ id: 'cloud-claude', agentId: 'claude', label: 'Claude',
      capabilities: {}, configOptions: modelConfig as unknown as JsonValue }], threads: [] }
    const created = { ...structuredClone(chat), summary: { ...chat.summary, providerId: 'cloud-claude' }, configOptions: structuredClone(modelConfig) }
    f.call.mockImplementation(async (method, payload) => {
      if (method === 'agent-chats.create') return structuredClone(created) as unknown as JsonValue
      if (method === 'agent-chats.configure') {
        const { configId, value } = payload as { configId: string; value: string }
        created.configOptions.find((option) => option.id === configId)!.currentValue = value
        return { configOptions: structuredClone(created.configOptions) } as unknown as JsonValue
      }
      return created as unknown as JsonValue
    })
    f.update()
    f.session.setProvider('cloud-claude')
    return { ...f, created }
  }

  it('applies draft model and reasoning choices before sending the first prompt', async () => {
    const f = draftFixture()
    try {
      f.session.setModel('opus')
      f.session.setEffort('high')
      expect(f.session.snapshot().session).toMatchObject({ model: 'opus', effort: 'high' })
      expect(f.session.snapshot().threadId).toBeUndefined()
      expect(f.call).not.toHaveBeenCalled()
      const models = f.session.snapshot().models
      f.update()
      expect(f.session.snapshot().models).toBe(models)
      await f.session.send(draft)
      expect(f.call.mock.calls.map(([method]) => method)).toEqual([
        'agent-chats.create', 'agent-chats.configure', 'agent-chats.configure', 'agent-chats.send',
      ])
      expect(f.call.mock.calls[1]).toEqual(['agent-chats.configure', { id, configId: 'model', value: 'opus' }])
      expect(f.call.mock.calls[2]).toEqual(['agent-chats.configure', { id, configId: 'effort', value: 'high' }])
    } finally { f.session.dispose() }
  })

  it.each(['claude', 'cloud-claude'])('applies Opus 5.5 and its effort before sending with %s', async (providerId) => {
    const f = fixture()
    f.extensions['agent-chats'] = { providers: [{ id: providerId, agentId: 'claude', label: 'Claude', capabilities: {},
      configOptions: initialAgentConfig('claude') as unknown as JsonValue }], threads: [] }
    const config: AgentConfigOption[] = [
      { id: 'model', name: 'Model', category: 'model', currentValue: 'sonnet', options: [
        { value: 'opus[1m]', name: 'Opus 5.5' }, { value: 'sonnet', name: 'Sonnet 5' },
      ] },
      { id: 'effort', name: 'Effort', category: 'thought_level', currentValue: 'medium', options: [{ value: 'medium', name: 'Medium' }] },
    ]
    const created = { ...structuredClone(chat), summary: { ...chat.summary, providerId }, configOptions: config }
    f.call.mockImplementation(async (method, payload) => {
      if (method === 'agent-chats.configure') {
        const { configId, value } = payload as { configId: string; value: string }
        config.find(option => option.id === configId)!.currentValue = value
        if (configId === 'model') config[1]!.options.push({ value: 'max', name: 'Max' })
      }
      return structuredClone(created) as unknown as JsonValue
    })
    f.update()
    try {
      f.session.setProvider(providerId)
      f.session.setModel('claude-opus-5-5')
      f.session.setEffort('max')
      expect(f.session.snapshot().session).toMatchObject({ model: 'claude-opus-5-5', effort: 'max' })
      expect(f.call).not.toHaveBeenCalled()
      await f.session.send(draft)
      expect(f.call.mock.calls.map(([method]) => method)).toEqual([
        'agent-chats.create', 'agent-chats.configure', 'agent-chats.configure', 'agent-chats.send',
      ])
      expect(f.call.mock.calls[1]).toEqual(['agent-chats.configure', { id, configId: 'model', value: 'opus[1m]' }])
      expect(f.call.mock.calls[2]).toEqual(['agent-chats.configure', { id, configId: 'effort', value: 'max' }])
      expect(f.session.snapshot().session).toMatchObject({ model: 'opus[1m]', effort: 'max' })
    } finally { f.session.dispose() }
  })

  it('does not send with an older Opus when the draft explicitly selected Opus 5.5', async () => {
    const f = draftFixture()
    f.extensions['agent-chats'] = { providers: [{ id: 'cloud-claude', agentId: 'claude', label: 'Claude', capabilities: {},
      configOptions: initialAgentConfig('claude') as unknown as JsonValue }], threads: [] }
    f.created.configOptions[0]!.options = [{ value: 'opus[1m]', name: 'Opus 4.6' }]
    f.created.configOptions[0]!.currentValue = 'opus[1m]'
    f.update()
    try {
      f.session.setModel('claude-opus-5-5')
      await expect(f.session.send(draft)).rejects.toThrow('Model "Opus 5.5" is unavailable')
      expect(f.call.mock.calls.map(([method]) => method)).toEqual(['agent-chats.create'])
    } finally { f.session.dispose() }
  })

  it('keeps the prompt unsent when the actual remote catalog rejects the draft model', async () => {
    const f = draftFixture()
    try {
      f.session.setModel('opus')
      f.created.configOptions[0]!.options = [{ value: 'sonnet', name: 'Sonnet' }]
      f.created.configOptions[0]!.currentValue = 'sonnet'
      await expect(f.session.send(draft)).rejects.toThrow('Model "Opus" is unavailable')
      expect(f.call.mock.calls.map(([method]) => method)).toEqual(['agent-chats.create'])
      expect(f.session.snapshot().threadId).toBe(id)
      expect(f.session.snapshot().models?.map((option) => option.id)).toEqual(['sonnet'])
      expect(f.session.snapshot().turn.tag).toBe('idle')
      await f.session.send(draft)
      expect(f.call).toHaveBeenLastCalledWith('agent-chats.send', expect.objectContaining({ id }))
    } finally { f.session.dispose() }
  })

  it('waits for configuration acknowledgement and does not send on a configuration error', async () => {
    const f = draftFixture()
    let reject!: (reason: Error) => void
    try {
      f.session.setModel('opus')
      f.call.mockImplementation(async (method) => {
        if (method === 'agent-chats.create') return f.created as unknown as JsonValue
        return new Promise((_, fail) => { reject = fail })
      })
      const sent = f.session.send(draft)
      const rejected = expect(sent).rejects.toThrow('Model access denied')
      await vi.waitFor(() => expect(f.call).toHaveBeenCalledTimes(2))
      expect(f.call.mock.calls.map(([method]) => method)).toEqual(['agent-chats.create', 'agent-chats.configure'])
      reject(new Error('Model access denied'))
      await rejected
      expect(f.session.snapshot().turn.tag).toBe('idle')
    } finally { f.session.dispose() }
  })

  it('clears draft model choices when changing provider or starting a different chat', async () => {
    const f = draftFixture()
    try {
      f.session.setModel('opus')
      f.session.setProvider('codex')
      f.session.setProvider('cloud-claude')
      expect(f.session.snapshot().session.model).toBe('default')
      f.session.setModel('sonnet')
      f.session.newThread()
      expect(f.session.snapshot().session.model).toBe('default')
      expect(f.call).not.toHaveBeenCalled()
    } finally { f.session.dispose() }
  })

  it.each(['models', 'harness'] as const)('uses known Codex models from %s without inheriting the local chat selection', async (source) => {
    const f = fixture()
    const models = [
      { id: 'first', displayName: 'First', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Medium' }] },
      { id: 'second', displayName: 'Second', isDefault: false, defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'High' }] },
    ]
    if (source === 'models') f.native.snapshot().models = models
    else f.native.snapshot().harness!.codex.models = models
    f.native.snapshot().session.model = 'second'
    f.extensions['agent-chats'] = { providers: [{ id: 'cloud-codex', agentId: 'codex', label: 'Codex', capabilities: {} }], threads: [] }
    f.update()
    try {
      f.session.setProvider('cloud-codex')
      expect(f.session.snapshot().session.model).toBe('first')
      f.session.setEffort('medium')
      f.session.setModel('second')
      expect(f.session.snapshot().session).toMatchObject({ model: 'second', effort: 'high' })
      expect(f.session.snapshot().models?.[1]?.supportedReasoningEfforts).toEqual([{ reasoningEffort: 'high', description: 'High' }])
      expect(f.call).not.toHaveBeenCalled()
    } finally { f.session.dispose() }
  })

  it('ignores stale workspace-name lookups without starting an agent', async () => {
    const f = fixture()
    const pending = new Map<string, (value: JsonValue) => void>()
    f.extensions['agent-chats'] = { providers: [
      { id: 'cloud-claude', label: 'Claude', remoteLocation: 'Cloud', capabilities: {} },
    ], threads: [] }
    f.call.mockImplementation(async (method, payload) => {
      if (method !== 'agent-chats.workspace-name') throw new Error('Unexpected agent startup')
      return new Promise((resolve) => pending.set((payload as { cwd: string }).cwd, resolve))
    })
    f.update()
    try {
      f.session.setProvider('cloud-claude')
      f.native.snapshot().session.workspace = '/tmp/other'
      f.update()
      pending.get('/tmp/project')!({ name: 'old-workstation' })
      await Promise.resolve()
      expect(f.session.snapshot().remoteWorkspaceName).toBeUndefined()
      pending.get('/tmp/other')!({ name: 'new-workstation' })
      await vi.waitFor(() => expect(f.session.snapshot().remoteWorkspaceName).toBe('new-workstation'))
      expect(f.session.snapshot().turn.tag).toBe('idle')
      expect(f.session.snapshot().threadId).toBeUndefined()
      f.update()
      expect(f.call).toHaveBeenCalledTimes(2)
      f.session.setProvider('codex')
      expect(f.session.snapshot().remoteWorkspaceName).toBeUndefined()
    } finally { f.session.dispose() }
  })

  it('shows the saved remote workspace instead of deriving it from the current local checkout', async () => {
    const f = fixture()
    const remoteChat: AgentChat = { ...structuredClone(chat),
      summary: { ...chat.summary, providerId: 'cloud-claude' },
      remote: { state: 'connected', workspaceName: 'original-workstation', workspace: {
        name: 'original-workstation', url: 'https://remote.example/terminal', cwd: '/remote/repo',
        branch: 'feature/remote', repository: 'https://github.com/example/remote',
      } },
    }
    f.extensions['agent-chats'] = { providers: [
      { id: 'cloud-claude', label: 'Claude', remoteLocation: 'Cloud', capabilities: {} },
    ], threads: [remoteChat.summary as unknown as JsonValue] }
    f.call.mockResolvedValue(remoteChat as unknown as JsonValue)
    f.update()
    try {
      await f.session.openThread(remoteChat.summary)
      expect(f.session.snapshot().remoteWorkspaceName).toBe('original-workstation')
      expect(f.session.snapshot().remoteWorkspace).toEqual(remoteChat.remote?.workspace)
      expect(f.call).not.toHaveBeenCalledWith('agent-chats.workspace-name', expect.anything())
      f.session.setProvider('codex')
      expect(f.session.snapshot().remoteWorkspace).toBeUndefined()
    } finally { f.session.dispose() }
  })

  it('keeps remote setup editable and creates only the final selection on first send', async () => {
    const f = fixture()
    f.extensions['agent-chats'] = { providers: [
      { id: 'cloud-codex', label: 'Codex', agentId: 'codex', location: { id: 'cloud', label: 'Cloud' }, remoteLocation: 'Cloud', capabilities: {} },
      { id: 'cloud-claude', label: 'Claude', agentId: 'claude', location: { id: 'cloud', label: 'Cloud' }, remoteLocation: 'Cloud', capabilities: {} },
    ], threads: [] }
    f.native.retargetNewThread = vi.fn((project) => {
      f.native.snapshot().session.workspace = project.primaryRoot
      return true
    })
    f.update()
    try {
      f.session.setProvider('cloud-codex')
      expect(f.session.snapshot()).toMatchObject({ providerId: 'cloud-codex', turn: { tag: 'idle' }, connected: true })
      expect(f.session.snapshot().threadId).toBeUndefined()
      f.session.setProvider('cloud-claude')
      f.session.setPermissionMode('full')
      expect(f.session.retargetNewThread({ id: 'other', name: 'Other', primaryRoot: '/tmp/other', roots: ['/tmp/other'] })).toBe(true)
      f.update()
      f.session.setProvider('codex')
      f.session.setProvider('cloud-claude')
      expect(f.call.mock.calls.every(([method]) => method === 'agent-chats.workspace-name')).toBe(true)
      expect(f.session.snapshot()).toMatchObject({ providerId: 'cloud-claude', turn: { tag: 'idle' }, session: { workspace: '/tmp/other', permissionMode: 'full' } })

      await f.session.send(draft)
      expect(f.call.mock.calls.filter(([method]) => method === 'agent-chats.create')).toEqual([
        ['agent-chats.create', { providerId: 'cloud-claude', cwd: '/tmp/other', permissionMode: 'full' }],
      ])
      expect(f.call).toHaveBeenLastCalledWith('agent-chats.send', {
        id: 'acp-22222222-2222-2222-2222-222222222222', input: [{ type: 'text', text: 'Hello' }], permissionMode: 'full',
      })
    } finally { f.session.dispose() }
  })

  it('does not start an agent for an empty prompt and allows setup changes after startup fails', async () => {
    const f = fixture()
    try {
      f.session.setProvider('pi')
      await f.session.send({ ...draft, text: ' ' })
      expect(f.call).not.toHaveBeenCalled()
      f.call.mockRejectedValueOnce(new Error('Remote workstation unavailable'))
      await expect(f.session.send(draft)).rejects.toThrow('Remote workstation unavailable')
      expect(f.session.snapshot().turn.tag).toBe('idle')
      f.session.setProvider('claude')
      expect(f.session.snapshot().providerId).toBe('claude')
      expect(f.session.snapshot().threadId).toBeUndefined()
      expect(f.call).toHaveBeenCalledTimes(1)
      await f.session.send(draft)
      expect(f.call).toHaveBeenCalledWith('agent-chats.create', { providerId: 'claude', cwd: '/tmp/project', permissionMode: 'ask' })
    } finally { f.session.dispose() }
  })

  it('publishes separate agent and location choices without recreating them on every update', () => {
    const f = fixture()
    try {
      f.extensions['agent-chats'] = { providers: [
        { id: 'cloud-claude', label: 'Claude', agentId: 'claude', location: { id: 'cloud', label: 'Cloud' }, capabilities: {} },
      ], threads: [] }
      f.update()
      const providers = f.session.snapshot().providers
      expect(providers).toEqual([
        { id: 'codex', label: 'Codex' },
        { id: 'cloud-claude', label: 'Claude', agentId: 'claude', location: { id: 'cloud', label: 'Cloud' } },
      ])
      f.update()
      expect(f.session.snapshot().providers).toBe(providers)
      f.extensions['agent-chats'] = { providers: [
        { id: 'cloud-claude', label: 'Claude', agentId: 'claude', location: { id: 'cloud', label: 'Renamed cloud' }, capabilities: {} },
      ], threads: [] }
      f.update()
      expect(f.session.snapshot().providers?.[1]?.location?.label).toBe('Renamed cloud')
    } finally { f.session.dispose() }
  })

  it('publishes permission mode support and preserves choices across unrelated provider updates', () => {
    const f = fixture()
    const publish = (capabilities: Record<string, JsonValue>): void => {
      f.extensions['agent-chats'] = { providers: [{ id: 'managed', label: 'Managed agent', capabilities }], threads: [] }
      f.update()
    }
    try {
      publish({ permissionModes: false, images: true })
      const managed = f.session.snapshot().providers
      expect(managed).toEqual([
        { id: 'codex', label: 'Codex' },
        { id: 'managed', label: 'Managed agent', capabilities: { permissionModes: false } },
      ])
      publish({ permissionModes: false, images: false, steering: true })
      expect(f.session.snapshot().providers).toBe(managed)
      publish({ permissionModes: true })
      const supported = f.session.snapshot().providers
      expect(supported).not.toBe(managed)
      expect(supported?.[1]?.capabilities?.permissionModes).toBe(true)
      publish({})
      const omitted = f.session.snapshot().providers
      expect(omitted).not.toBe(supported)
      expect(omitted).toEqual([{ id: 'codex', label: 'Codex' }, { id: 'managed', label: 'Managed agent' }])
      publish({ images: true })
      expect(f.session.snapshot().providers).toBe(omitted)
    } finally { f.session.dispose() }
  })

  it('sends a Pi chat through ACP even when Codex is unavailable', async () => {
    const f = fixture()
    try {
      f.session.setProvider('pi')
      expect(f.session.snapshot()).toMatchObject({ providerId: 'pi', models: [], connected: true })
      await f.session.send(draft)
      expect(f.call).toHaveBeenCalledWith('agent-chats.create', { providerId: 'pi', cwd: '/tmp/project', permissionMode: 'ask' })
      expect(f.call).toHaveBeenCalledWith('agent-chats.send', { id, input: [{ type: 'text', text: 'Hello' }], permissionMode: 'ask', messageId: expect.stringMatching(/^user:local:/) })
      expect(f.native.send).not.toHaveBeenCalled()
      expect(f.session.snapshot().threadId).toBe(id)
      f.session.setProvider('claude')
      expect(f.session.snapshot().providerId).toBe('pi')
    } finally { f.session.dispose() }
  })

  it('shows an ACP prompt at once and keeps its id once the server records it', async () => {
    const f = fixture()
    try {
      f.session.setProvider('pi')
      let release!: () => void
      const original = f.call.getMockImplementation()!
      f.call.mockImplementation(async (method, payload) => {
        if (method === 'agent-chats.send') await new Promise<void>((resolve) => { release = resolve })
        return original(method, payload)
      })
      const sending = f.session.send(draft)
      await vi.waitFor(() => expect(f.session.snapshot().activities.at(-1)).toMatchObject({ kind: 'user', content: 'Hello' }))
      const local = f.session.snapshot().activities.at(-1)!.id
      expect(local).toMatch(/^user:local:/)
      await vi.waitFor(() => expect(f.call).toHaveBeenCalledWith('agent-chats.send', expect.anything()))
      expect(f.session.snapshot().activities.at(-1)?.id).toBe(local)
      release()
      await sending
      expect(f.session.snapshot().activities.filter((item) => item.kind === 'user').map((item) => item.id)).toEqual([local])
    } finally { f.session.dispose() }
  })

  it.each(['new', 'saved', 'warm'])('describes a %s Gemini connection only while the worker is starting', async (kind) => {
    const f = fixture()
    const next = { ...chat, summary: { ...chat.summary, providerId: 'gemini', providerSessionId: 'neon' } }
    f.extensions['agent-chats'] = { providers: [{ id: 'gemini', label: 'Gemini', protocol: 'acp',
      capabilities: {}, activeSessionIds: kind === 'warm' ? ['neon'] : [] }], threads: [next.summary] } as unknown as JsonValue
    f.update()
    const reply = deferredReply()
    try {
      if (kind === 'new') f.session.setProvider('gemini')
      else {
        f.call.mockResolvedValueOnce(next as unknown as JsonValue)
        await f.session.openThread(next.summary)
      }
      f.call.mockImplementationOnce(() => reply.promise)
      const sending = f.session.send(draft)
      expect(f.session.snapshot().agentStatus.label).toBe(kind === 'new' ? 'Connecting to Gemini…' : kind === 'saved' ? 'Resuming Gemini…' : 'Working')
      const prompt = f.session.snapshot().activities.at(-1)!
      reply.resolve(next as unknown as JsonValue)
      await sending
      f.extensions[agentChatStateKey(id)] = { ...next, turn: 'running', activities: [prompt] } as unknown as JsonValue
      f.update()
      expect(f.session.snapshot().agentStatus.label).toBe('Working')
    } finally { f.session.dispose() }
  })

  it.each(['state first', 'ack first', 'missing state', 'drop before publication', 'drop after publication', 'drop before completion'])('keeps ACP submission stable with %s', async (order) => {
    vi.useFakeTimers()
    const f = fixture()
    const reply = deferredReply()
    try {
      await f.session.openThread(chat.summary)
      f.call.mockClear().mockImplementationOnce(() => reply.promise)
      const sending = f.session.send(draft)
      const prompt = f.session.snapshot().activities[0]!
      const completed = order === 'drop before completion'
      const publish = (epoch = 1) => {
        f.extensions[agentChatStateKey(id)] = { ...chat, activities: [{ ...prompt, turnId: 'accepted' }],
          turn: completed ? 'idle' : 'running', turnId: 'accepted' } as unknown as JsonValue
        f.update(epoch)
      }
      await vi.advanceTimersByTimeAsync(0)
      if (order === 'state first' || order === 'drop after publication') {
        publish()
        expect(f.session.snapshot().turn.tag).toBe('running')
      }
      if (order.startsWith('drop')) {
        f.native.snapshot().connected = false
        f.update()
        reply.reject(new Error('connection lost before the harness replied'))
        await vi.advanceTimersByTimeAsync(300)
        f.native.snapshot().connected = true
        publish(2)
        await expect(sending).resolves.toBeUndefined()
      } else {
        reply.resolve({ ok: true })
        await sending
      }
      if (order === 'ack first') {
        expect(f.session.snapshot().turn.tag).toBe('sending')
        await expect(f.session.send(draft)).rejects.toThrow('Wait')
        publish()
      }
      await vi.advanceTimersByTimeAsync(5_000)
      expect(f.session.snapshot().turn.tag).toBe(order === 'missing state' || completed ? 'idle' : 'running')
      expect(f.session.snapshot().activities.map(item => item.id)).toEqual([prompt.id])
      expect(f.call).toHaveBeenCalledExactlyOnceWith('agent-chats.send', expect.objectContaining({ id, messageId: prompt.id }))
      expect(vi.getTimerCount()).toBe(0)
    } finally { f.session.dispose(); vi.useRealTimers() }
  })

  it.each(['sending', 'running'])('keeps an unconfirmed send error through a cached reopen (%s) without retrying', async (turn) => {
    vi.useFakeTimers()
    const f = fixture()
    const reply = deferredReply(), reopened = deferredReply()
    try {
      await f.session.openThread(chat.summary)
      f.call.mockClear().mockImplementationOnce(() => reply.promise).mockImplementationOnce(() => reopened.promise)
      const sending = f.session.send(draft)
      const rejected = expect(sending).rejects.toThrow('connection lost')
      await vi.advanceTimersByTimeAsync(0)
      const prompt = f.session.snapshot().activities[0]!
      f.extensions[agentChatStateKey(id)] = { ...chat, activities: [prompt], turn, turnId: 'unrelated' } as unknown as JsonValue
      f.native.snapshot().connected = false
      f.update()
      reply.reject(new Error('connection lost before the harness replied'))
      await vi.advanceTimersByTimeAsync(300)
      delete f.extensions[agentChatStateKey(id)]
      f.native.snapshot().connected = true
      f.update(2)
      expect(f.session.snapshot().connected).toBe(false)
      await vi.advanceTimersByTimeAsync(2_000)
      await rejected
      reopened.resolve(chat as unknown as JsonValue)
      await vi.advanceTimersByTimeAsync(0)
      expect(f.session.snapshot()).toMatchObject({ connected: true, turn: { tag: 'idle' },
        activities: [{ kind: 'status', content: 'connection lost before the harness replied' }] })
      expect(f.call.mock.calls.map(([method]) => method)).toEqual(['agent-chats.send', 'agent-chats.open'])
      expect(vi.getTimerCount()).toBe(0)
    } finally { f.session.dispose(); vi.useRealTimers() }
  })

  it('shows a retry over the previous error and keeps an explicit rejection even with a published turn', async () => {
    const f = fixture()
    const reply = deferredReply()
    try {
      f.extensions[agentChatStateKey(id)] = { ...chat, problem: 'Previous failure' } as unknown as JsonValue
      await f.session.openThread(chat.summary)
      f.call.mockImplementationOnce(() => reply.promise)
      const sending = f.session.send(draft)
      expect(f.session.snapshot().activities).toMatchObject([{ kind: 'user', content: draft.text }])
      await vi.waitFor(() => expect(f.call).toHaveBeenCalledTimes(2))
      f.extensions[agentChatStateKey(id)] = { ...chat, turn: 'running',
        activities: [{ ...f.session.snapshot().activities[0], turnId: 'started' }] } as unknown as JsonValue
      f.update()
      reply.reject(new Error('Provider rejected this request'))
      await expect(sending).rejects.toThrow('Provider rejected')
      expect(f.session.snapshot().activities.at(-1)?.content).toBe('Provider rejected this request')
    } finally { f.session.dispose() }
  })

  it('keeps an in-flight new chat bound to its provider after navigation', async () => {
    const f = fixture()
    let created!: (value: JsonValue) => void
    f.call.mockImplementationOnce(() => new Promise((resolve) => { created = resolve }))
    try {
      f.session.setProvider('pi')
      const pending = f.session.send(draft)
      f.session.newThread()
      f.session.setProvider('claude')
      created(chat as unknown as JsonValue)
      await pending
      expect(f.session.snapshot().providerId).toBe('claude')
      expect(f.session.snapshot().threadId).toBeUndefined()
      expect(f.call.mock.calls.filter(([method]) => method === 'agent-chats.create')).toHaveLength(1)
      expect(f.call).toHaveBeenLastCalledWith('agent-chats.send', { id, input: [{ type: 'text', text: 'Hello' }], permissionMode: 'ask' })
    } finally { f.session.dispose() }
  })

  it('reopens saved ACP history and scopes approvals to the pane-owned chat', async () => {
    const f = fixture()
    try {
      await f.session.openThread(chat.summary)
      f.extensions[`agent-chats.${id}`] = { ...chat, turn: 'running', requests: [{ id: 'request', method: 'agent/requestApproval', receivedAt: '', params: { threadId: id } }] } as unknown as JsonValue
      f.update()
      expect(f.session.snapshot().agentStatus.label).toBe('Waiting for approval')
      await f.session.resolveRequest('request', { optionId: 'allow' })
      expect(f.call).toHaveBeenLastCalledWith('agent-chats.approve', { id, requestId: 'request', optionId: 'allow' })
      expect(f.native.openThread).not.toHaveBeenCalled()
    } finally { f.session.dispose() }
  })

  it('leaves native Codex sends on the existing transport', async () => {
    const f = fixture()
    try {
      await f.session.send(draft)
      expect(f.native.send).toHaveBeenCalledWith(draft)
      expect(f.call).not.toHaveBeenCalled()
    } finally { f.session.dispose() }
  })
  it('keeps ACP approval policy independent of late Codex defaults', async () => {
    const f = fixture()
    try {
      await f.session.openThread(chat.summary)
      f.native.snapshot().session.permissionMode = 'full'
      f.update()
      expect(f.session.snapshot().session.permissionMode).toBe('ask')
      f.session.setPermissionMode('auto')
      f.update()
      expect(f.session.snapshot().session.permissionMode).toBe('auto')
      expect(f.native.setPermissionMode).not.toHaveBeenCalled()
    } finally { f.session.dispose() }
  })

})

it('enables and routes live steering only for an agent that advertises it', async () => {
  const f = fixture()
  try {
    f.session.setProvider('pi')
    await f.session.send(draft)
    expect(f.session.snapshot().canSteer).toBe(false)
    f.session.newThread()
    f.session.setProvider('claude')
    await f.session.send(draft)
    expect(f.session.snapshot().canSteer).toBe(true)
    await f.session.steer({ ...draft, text: 'Change direction' })
    expect(f.call).toHaveBeenLastCalledWith('agent-chats.steer', { id: 'acp-22222222-2222-2222-2222-222222222222', input: [{ type: 'text', text: 'Change direction' }] })
  } finally { f.session.dispose() }
})

it('enables interrupt steering when an ACP provider advertises interruptSteering without live steering', async () => {
  const f = fixture()
  try {
    f.extensions['agent-chats'] = {
      providers: [{ id: 'gemini', label: 'Gemini', capabilities: { images: true, steering: false, interruptSteering: true } }],
      threads: [],
    } as unknown as JsonValue
    f.update()
    f.session.setProvider('gemini')
    await f.session.send(draft)
    expect(f.session.snapshot().canSteer).toBe(true)
    expect(f.session.snapshot().steerMode).toBe('interrupt')
    await f.session.steer({ ...draft, text: 'Interrupt and pivot' })
    expect(f.call).toHaveBeenLastCalledWith('agent-chats.steer', {
      id: 'acp-22222222-2222-2222-2222-222222222222',
      input: [{ type: 'text', text: 'Interrupt and pivot' }],
    })
  } finally { f.session.dispose() }
})

it('keeps native turn and project state out of ACP while retaining shared history', async () => {
  const f = fixture()
  try {
    const native = f.native.snapshot()
    native.threadId = 'native-thread'
    native.activeProjectId = 'native-project'
    native.projectScope = 'workspace'
    native.models = [{ id: 'native-model', displayName: 'Native model', isDefault: true }]
    native.agentPlan = [{ content: 'Native plan', status: 'pending' }]
    native.turn = { tag: 'sending' }
    native.activities = [{ id: 'native-message', kind: 'agent', title: 'Assistant', content: 'Native message', timestamp: '' }]
    native.threads = [{ ...chat.summary, id: 'native-thread' }]
    await f.session.openThread(chat.summary)
    expect(f.session.snapshot()).toMatchObject({ providerId: 'pi', threadId: id, turn: { tag: 'idle' },
      activities: [], models: [], projectScope: 'unscoped', activeProjectId: undefined })
    expect(f.session.snapshot().agentPlan).toBeUndefined()
    expect(f.session.snapshot().threads.map((thread) => thread.id)).toEqual(expect.arrayContaining([id, 'native-thread']))
    await f.session.openThread(native.threads[0]!)
    expect(f.session.snapshot()).toMatchObject({ providerId: 'codex', threadId: 'native-thread',
      activeProjectId: 'native-project', activities: native.activities, models: native.models, turn: { tag: 'sending' } })
  } finally { f.session.dispose() }
})

it('keeps model choices stable during streaming and updates them when configuration changes', async () => {
  const f = fixture()
  try {
    const state = { ...structuredClone(chat), configurationRevision: 1, configOptions: [{ id: 'model', name: 'Model', category: 'model',
      currentValue: 'one', options: [{ value: 'one', name: 'One' }, { value: 'two', name: 'Two' }] }] }
    f.extensions[`agent-chats.${id}`] = state as unknown as JsonValue
    await f.session.openThread(chat.summary)
    const models = f.session.snapshot().models
    expect(f.session.snapshot().session.model).toBe('one')
    f.extensions[`agent-chats.${id}`] = { ...structuredClone(state), turn: 'running' } as unknown as JsonValue
    f.update()
    expect(f.session.snapshot().models).toBe(models)
    state.configOptions[0]!.currentValue = 'two'
    state.configurationRevision++
    f.extensions[`agent-chats.${id}`] = state as unknown as JsonValue
    f.update()
    expect(f.session.snapshot().session.model).toBe('two')
    expect(f.session.snapshot().models).not.toBe(models)
  } finally { f.session.dispose() }
})

it('retains unaffected ACP projections while another chat streams and refreshes changed history inputs', async () => {
  const f = fixture()
  const state: AgentChat = { ...structuredClone(chat), turn: 'running', activities: [
    { id: 'answer', kind: 'agent', title: 'Assistant', content: 'First', status: 'streaming', timestamp: '' },
  ] }
  f.extensions[agentChatStateKey(id)] = state as unknown as JsonValue
  try {
    await f.session.openThread(chat.summary)
    const original = f.session.snapshot()
    const other = { ...structuredClone(state), summary: { ...state.summary, id: 'acp-22222222-2222-2222-2222-222222222222' } }
    for (let index = 0; index < 20; index++) {
      f.extensions[agentChatStateKey(other.summary.id)] = { ...other, activities: [{ ...other.activities[0]!, content: 'chunk '.repeat(index + 1) }] } as unknown as JsonValue
      f.update()
      expect(f.session.snapshot().activities).toBe(original.activities)
      expect(f.session.snapshot().threads).toBe(original.threads)
      expect(f.session.snapshot().history).toBe(original.history)
      expect(f.session.snapshot().history.entries).toBe(original.history.entries)
      expect(f.session.snapshot().models).toBe(original.models)
    }

    const requests = [{ id: 'approval', method: 'agent/requestApproval', receivedAt: '', params: { threadId: id } }]
    f.extensions[agentChatStateKey(id)] = { ...state, requests } as unknown as JsonValue
    f.update()
    expect(f.session.snapshot().activities).toBe(original.activities)
    expect(f.session.snapshot().agentStatus.state).toBe('waiting')
    expect(f.session.snapshot().harness?.pendingRequests).toEqual(requests)
    const completed = [{ ...state.activities[0]!, content: 'First, final', status: 'completed', phase: 'final_answer' as const }]
    f.extensions[agentChatStateKey(id)] = { ...state, turn: 'idle', activities: completed } as unknown as JsonValue
    f.update()
    expect(f.session.snapshot().activities).toBe(completed)
    expect(f.session.snapshot().turn.tag).toBe('idle')
    expect(f.session.snapshot().harness?.pendingRequests).toEqual([])

    // An unrelated extension is still observable through the session harness.
    const native = f.native.snapshot()
    native.harness = { ...native.harness!, extensions: { ...f.extensions, monitor: { revision: 2 } } }
    f.update()
    expect(f.session.snapshot().harness?.extensions.monitor).toEqual({ revision: 2 })
    expect(f.session.snapshot().activities).toBe(completed)
    expect(f.session.snapshot().threads).toBe(original.threads)

    native.projects = [{ id: 'project', name: 'Project', primaryRoot: '/tmp/project', roots: ['/tmp/project'] }]
    f.update()
    const projected = f.session.snapshot().threads
    expect(projected).not.toBe(original.threads)
    expect(projected.find(thread => thread.id === id)?.projectId).toBe('project')
    const catalog = f.extensions['agent-chats'] as unknown as { providers: JsonValue[]; threads: AgentChat['summary'][] }
    f.extensions['agent-chats'] = { ...catalog, threads: [{ ...chat.summary, title: 'Renamed', updatedAt: 3 }] } as unknown as JsonValue
    f.update()
    expect(f.session.snapshot().threads[0]).toMatchObject({ id, title: 'Renamed', projectId: 'project' })
    native.threads = [{ ...chat.summary, id: 'native-newest', updatedAt: 4 }]
    f.update()
    expect(f.session.snapshot().threads.map(thread => thread.id)).toEqual(['native-newest', id])
  } finally { f.session.dispose() }
})

it('reuses unchanged projected summaries until the project registry changes', () => {
  const f = fixture()
  try {
    const native = f.native.snapshot()
    native.projects = [{ id: 'project', name: 'Project', primaryRoot: '/tmp/project', roots: ['/tmp/project'] }]
    const catalog = f.extensions['agent-chats'] as unknown as AgentChatCatalog
    const second = { ...chat.summary, id: 'other', updatedAt: 2 }
    f.extensions['agent-chats'] = { ...catalog, threads: [second, chat.summary] } as unknown as JsonValue
    f.update()
    const original = f.session.snapshot().threads
    expect(original[1]).toMatchObject({ id, projectId: 'project' })

    const renamed = { ...second, title: 'Renamed', updatedAt: 3 }
    f.extensions['agent-chats'] = { ...catalog, threads: [renamed, chat.summary] } as unknown as JsonValue
    f.update()
    expect(f.session.snapshot().threads[0]).toMatchObject({ title: 'Renamed', projectId: 'project' })
    expect(f.session.snapshot().threads[1]).toBe(original[1])
    native.projects = []
    f.update()
    expect(f.session.snapshot().threads[1]?.projectId).toBeUndefined()
    expect(chat.summary.projectId).toBeUndefined()
  } finally { f.session.dispose() }
})

it('publishes a host change once when native and host subscriptions deliver the same inputs', () => {
  const f = fixture()
  const nativeListeners = new Set<() => void>(), hostListeners = new Set<() => void>()
  let nativeState = f.native.snapshot(), hostState = { ...f.host.snapshot(), revision: 0 }
  const native = { ...f.native, snapshot: () => nativeState, subscribe: (listener: () => void) => {
    nativeListeners.add(listener); return () => nativeListeners.delete(listener)
  } }
  const host = { ...f.host, snapshot: () => hostState, subscribe: (listener: () => void) => {
    hostListeners.add(listener); return () => hostListeners.delete(listener)
  } }
  const session = new AgentSessionService(native, host)
  const changed = vi.fn()
  session.subscribe(changed)
  try {
    nativeState = { ...nativeState, revision: nativeState.revision + 1 }
    hostState = { ...hostState, revision: hostState.revision + 1 }
    nativeListeners.forEach(listener => listener())
    const published = session.snapshot()
    hostListeners.forEach(listener => listener())
    expect(changed).toHaveBeenCalledOnce()
    expect(session.snapshot()).toBe(published)
    // Local selections must still update even when external inputs are stable.
    session.setProvider('pi')
    expect(session.snapshot().providerId).toBe('pi')
    expect(changed).toHaveBeenCalledTimes(2)
  } finally { session.dispose(); f.session.dispose() }
  expect(nativeListeners.size).toBe(0)
  expect(hostListeners.size).toBe(0)
})
